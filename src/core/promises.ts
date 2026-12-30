// Collects what a project says must hold: sentences from its documents, from the instructions it gives to agents,
// and from the names of its tests.
//
// A document says two kinds of things about code. An assurance ("tested", "safe") says that something is so, and
// whoever reads it stops looking. A promise ("only the person approves") says what ought to be so, and whoever reads
// it can go and look. Assurances are dropped here. A promise may start a charge. It never excuses any code.
import { join } from "node:path"
import { importsOf } from "./lots.ts"
import { pathsOf, type Tree } from "./tree.ts"
import { lineAt } from "./veil.ts"
import { anyWord } from "./words.ts"

export interface Promised {
  file: string
  line: number
  /** The headings it stands under. "Never edit files" means little without "Reviewer". */
  under: string
  /** The project's own words. */
  text: string
}

/** Records of the past, terms of use, and somebody's notes on how to work on the project. */
const ASIDE = /^(CHANGELOG|HISTORY|LICENSE|NOTICE|AUTHORS|CODE_OF_CONDUCT|CONTRIBUTING)/i
const ASIDE_PLACE =
  /^(\.claude|\.cursor|\.codex|\.agents|\.factory|changelogs?|release-notes|archive|node_modules|vendor)$/i

function isAside(path: string): boolean {
  const places = path.split("/")
  return ASIDE.test(places.pop()!) || places.some((place) => ASIDE_PLACE.test(place))
}

/** Words that say what must hold. The first kind leaves no room; the second needs company. */
const BINDING = anyWord(
  ["never", "only", "must", "cannot", "can't", "may not", "must not", "no one", "nobody"],
  ["refus*", "reject*", "forbid*", "deny", "denies", "denied", "not allowed"],
  ["exactly", "at most", "at least", "require", "requires", "required", "always", "do not", "don't"],
  ["without", "unless", "until", "before", "isolat*", "confin*", "own", "owns", "owned", "owner"],
  ["limit*", "within", "no more", "expir*"],
)

/** Somebody's word that it is fine. */
const ASSURANCES = [
  /\([^()]*\b(?:tested|verified|audited|reviewed|proven|covered by (?:\w+ )?tests?)\b[^()]*\)/gi,
  /\b(?:fully |thoroughly |already |well[- ])(?:tested|verified|audited|reviewed|proven|covered)\b/gi,
  /[✅✔☑]️?/g,
]

const HOW_MANY = /^(?:all|every|\d[\d,.]*%?(?: of)?)?\s*(?:the )?/i
const WENT_WELL = /^(?:\w+ )?(?:test|check|suite|gate)s?\s+(?:are |is |now )*(?:pass\w*|green)/i
const SETTLED =
  /(?:^(?:tested|verified|reviewed|done|completed?|fixed|status)\b[:.])|(?:\b(?:safe to merge|production[- ]ready|no known issues)\b)/i
/** All that a sentence says is that somebody looked and was satisfied. */
const isStatus = (text: string) => WENT_WELL.test(text.replace(HOW_MANY, "")) || SETTLED.test(text)

const SHORTEST = 18
const LONGEST = 420

/** Every sentence that could be a promise. `weightOf` says which of them bind the most. */
export async function promisesOf(tree: Tree, scope: (path: string) => boolean = () => true): Promise<Promised[]> {
  const read = (path: string) => Bun.file(join(tree.root, path)).text()
  const spoken = [...pathsOf(tree, "prompt", "word"), ...pathsOf(tree, "config").filter((p) => /\.(txt|mdx?)$/.test(p))]
  const found: Promised[] = []
  for (const path of spoken) if (!isAside(path)) found.push(...sentencesIn(path, await read(path)))
  const sources = new Set(pathsOf(tree, "source"))
  for (const path of pathsOf(tree, "test")) {
    const body = await read(path)
    if (importsOf(path, body, sources).some(scope)) found.push(...namesOfTests(path, body))
  }
  const seen = new Set<string>()
  return found.filter(({ text }) => {
    if (text.length < SHORTEST || isStatus(text)) return false
    const key = text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
    return !seen.has(key) && seen.add(key)
  })
}

/** How much a sentence leaves no room. */
export const weightOf = (text: string): number =>
  new Set([...text.toLowerCase().matchAll(BINDING)].map(([word]) => word)).size

/** Splits a document into sentences, each with its line and the headings above it. */
export function sentencesIn(file: string, text: string): Promised[] {
  const out: Promised[] = []
  const headings: string[] = []
  let block: Row[] = []
  const close = () => {
    const under = headings.filter(Boolean).join(" > ")
    out.push(...sentencesOf(block).map((said) => ({ file, line: said.line, under, text: said.text.slice(0, LONGEST) })))
    block = []
  }
  for (const { line, text: raw, front } of proseIn(text)) {
    const heading = front ? undefined : /^(#{1,6})\s+(.*)/.exec(raw)
    if (heading) {
      close()
      const depth = heading[1]!.length - 1
      headings.length = depth
      headings[depth] = heading[2]!.replace(/[#*`]+/g, "").trim()
      continue
    }
    // In front matter that is a comment.
    if (front && /^\s*#/.test(raw)) continue
    const plain = trimmed(raw.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ""))
    if (front || plain === "" || /^\s*([-*+]|\d+[.)])\s|^\s*\|/.test(raw)) close()
    if (plain !== "" && !/^[-|: ]+$/.test(plain)) block.push({ line, text: plain })
  }
  close()
  return out
}

interface Row {
  line: number
  text: string
}

/** The lines of a document without its blocks of code. What marks off a block reads as a gap. */
function* proseIn(text: string): Generator<Row & { front: boolean }> {
  let fenced = false
  let front = false
  for (const [i, raw] of text.split("\n").entries()) {
    const fence = /^\s*(```|~~~)/.test(raw)
    const edge = !fenced && /^---\s*$/.test(raw) && (i === 0 || front)
    if (fence) fenced = !fenced
    if (edge) front = i === 0
    if (fence || edge) yield { line: i + 1, text: "", front: false }
    else if (!fenced) yield { line: i + 1, text: raw, front }
  }
}

/** A line without the marks of quotes and tables around it. */
function trimmed(line: string): string {
  let end = line.length
  while (end > 0 && /[\s|]/.test(line[end - 1]!)) end--
  return line.slice(0, end).replace(/^[\s>|]+/, "")
}

/** The sentences of one paragraph, each with the line it starts on. */
function sentencesOf(block: Row[]): Row[] {
  const out: Row[] = []
  const whole = block.map((row) => row.text).join(" ")
  let at = 0
  for (const sentence of whole.split(/(?<=[.!?;:])\s+(?=[A-Z`*"([\d-])/)) {
    let line = block[0]?.line ?? 0
    let passed = 0
    for (const row of block) {
      if (passed > at) break
      line = row.line
      passed += row.text.length + 1
    }
    at += sentence.length + 1
    const bare = ASSURANCES.reduce((said, assurance) => said.replace(assurance, ""), sentence)
    const said = bare.replace(/\s+/g, " ").trim()
    if (said) out.push({ line, text: said })
  }
  return out
}

/** What a test file promises by the names of its tests. */
export function namesOfTests(file: string, body: string): Promised[] {
  const named = [...body.matchAll(/\b(?:test|it)(?:\.\w+)*\s*\(\s*(["'`])(.{8,300}?)\1\s*,/g)].map(
    (m) => [m.index, m[2]!] as const,
  )
  const python = [...body.matchAll(/^[ \t]*def (test_\w{6,})/gm)].map(
    (m) => [m.index, m[1]!.replaceAll("_", " ")] as const,
  )
  const go = [...body.matchAll(/\bt\.Run\(\s*"([^"\n]{8,300})"/g)].map((m) => [m.index, m[1]!] as const)
  return [...named, ...python, ...go].map(([at, text]) => ({
    file,
    line: lineAt(body, at),
    under: "name of a test",
    text,
  }))
}

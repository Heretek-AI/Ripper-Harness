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

export interface Promised {
  file: string
  line: number
  /** The headings it stands under. "Never edit files" means little without "Reviewer". */
  under: string
  /** The project's own words. */
  text: string
}

/** Records of the past, terms of use, and somebody's notes on how to work on the project. */
const ASIDE =
  /(^|\/)(CHANGELOG|HISTORY|LICENSE|NOTICE|AUTHORS|CODE_OF_CONDUCT|CONTRIBUTING)[^/]*$|(^|\/)(\.claude|\.cursor|\.codex|\.agents|\.factory|changelogs?|release-notes|archive|node_modules|vendor)\//i

/** Words that say what must hold. The first kind leaves no room; the second needs company. */
const BINDING =
  /\b(never|only|must|cannot|can't|may not|must not|no one|nobody|refus\w+|reject\w*|forbid\w*|forbidden|den(?:y|ies|ied)|not allowed|exactly|at most|at least|requires?|required|always|do not|don't|without|unless|until|before|isolat\w+|confin\w+|own(?:s|ed|er)?|limit\w*|within|no more|expir\w+)\b/gi

/** Somebody's word that it is fine. */
const ASSURANCE =
  /\((?:[^()]*\b(?:tested|verified|audited|reviewed|proven|covered by (?:\w+ )?tests?)\b[^()]*)\)|\b(?:fully |thoroughly |already |well[- ])(?:tested|verified|audited|reviewed|proven|covered)\b|[✅✔☑]️?/gi
/** All that a sentence says is that somebody looked and was satisfied. */
const STATUS =
  /^(?:all|every|\d[\d,.]*%?(?: of)?)?\s*(?:the )?(?:\w+ )?(?:tests?|checks?|suite|gates?)\s+(?:are |is |now )*(?:pass\w*|green)|^(?:tested|verified|reviewed|done|complete[d]?|fixed|status)\b[:.]|\b(?:safe to merge|production[- ]ready|no known issues)\b/i

const SHORTEST = 18
const LONGEST = 420

/** Every sentence that could be a promise. `weightOf` says which of them bind the most. */
export async function promisesOf(tree: Tree, scope: (path: string) => boolean = () => true): Promise<Promised[]> {
  const read = (path: string) => Bun.file(join(tree.root, path)).text()
  const spoken = [...pathsOf(tree, "prompt", "word"), ...pathsOf(tree, "config").filter((p) => /\.(txt|mdx?)$/.test(p))]
  const found: Promised[] = []
  for (const path of spoken) if (!ASIDE.test(path)) found.push(...sentencesIn(path, await read(path)))
  const sources = new Set(pathsOf(tree, "source"))
  for (const path of pathsOf(tree, "test")) {
    const body = await read(path)
    if (importsOf(path, body, sources).some(scope)) found.push(...namesOfTests(path, body))
  }
  const seen = new Set<string>()
  return found.filter(({ text }) => {
    if (text.length < SHORTEST || STATUS.test(text)) return false
    const key = text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
    return !seen.has(key) && seen.add(key)
  })
}

/** How much a sentence leaves no room. */
export const weightOf = (text: string): number => new Set(text.toLowerCase().match(BINDING)).size

/** Splits a document into sentences, each with its line and the headings above it. */
export function sentencesIn(file: string, text: string): Promised[] {
  const out: Promised[] = []
  const headings: string[] = []
  let block: { line: number; text: string }[] = []
  const close = () => {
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
      const said = sentence.replace(ASSURANCE, "").replace(/\s+/g, " ").trim()
      if (said) out.push({ file, line, under: headings.filter(Boolean).join(" > "), text: said.slice(0, LONGEST) })
    }
    block = []
  }
  let fenced = false
  let front = false
  for (const [i, raw] of text.split("\n").entries()) {
    if (/^\s*(```|~~~)/.test(raw)) {
      close()
      fenced = !fenced
      continue
    }
    if (fenced) continue
    if (/^---\s*$/.test(raw) && (i === 0 || front)) {
      front = i === 0
      close()
      continue
    }
    const heading = front ? undefined : /^(#{1,6})\s+(.*)/.exec(raw)
    if (heading) {
      close()
      const depth = heading[1]!.length - 1
      headings.length = depth
      headings[depth] = heading[2]!.replace(/[#*`]+/g, "").trim()
      continue
    }
    if (front && /^\s*#/.test(raw)) continue
    const starts = front || /^\s*([-*+]|\d+[.)])\s|^\s*\|/.test(raw)
    const plain = raw.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/^[\s>|]+|[\s|]+$/g, "")
    if (starts || plain === "") close()
    if (plain !== "" && !/^[-|: ]+$/.test(plain)) block.push({ line: i + 1, text: plain })
  }
  close()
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

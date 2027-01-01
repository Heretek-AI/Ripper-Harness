// Small, plausible defects, planted on purpose.
//
// One engine, three jobs: seed the auditors' tree so a "looks clean" can be
// graded, find out whether a test can fail at all, and find out whether a
// memory's probe can.
import { CODE, type Family, familyOf, lex } from "./lex.ts"
import { compile } from "./program.ts"
import { lineAt } from "./veil.ts"

/** altered: a line says something else. dropped: a statement is gone. unchecked: what refused bad input is gone. */
export type DefectKind = "altered" | "dropped" | "unchecked"

export interface Defect {
  kind: DefectKind
  file: string
  line: number
  /** What stood there. */
  was: string
  /** What changed, in words a report can print. */
  change: string
  /** The whole file with exactly this change in it. No line moves, and no odd spacing gives it away. */
  text: string
}

interface Operator {
  match: RegExp
  to: string
  /** Subtle ones make better planted defects: a reader must reason to see them. */
  subtle: boolean
  python?: boolean
  /** What stands there is taken out whole. */
  hole?: true
}

const LEAVES = /^(?:throw|return|raise|panic|abort|exit|process\.exit|continue|break)\b/
/** Handing the work to another function is a turning, not a refusal. */
const TURNS = /^return (?:await )?(?!\w*(?:err|den|refus|reject|fail|forbid|invalid)\w*\()[\w.]+\(/i
const refuses = (statement: string) => LEAVES.test(statement) && !TURNS.test(statement)
/** A refusal longer than this does more than refuse. */
const REFUSAL_LINES = 8

const indentOf = (line: string) => /^[ \t]*/.exec(line)![0].length

/** Where something is refused: an `if` whose last act is to leave. */
function* refusalsIn(text: string): Generator<{ index: number; text: string }> {
  const lines = text.split("\n")
  let index = 0
  for (const [i, line] of lines.entries()) {
    const refusal = refusalAt(lines, i)
    if (refusal) yield { index, text: refusal }
    index += line.length + 1
  }
}

/** The refusal that starts on this line, whole. */
function refusalAt(lines: string[], i: number): string | undefined {
  const line = lines[i]!
  const opening = /^[ \t]+if\b(.*)$/.exec(line)?.[1]
  if (opening === undefined) return undefined
  const oneLine = /^ ?\(.*\) (\w.*)$/.exec(opening)?.[1]
  if (oneLine && !/[{(,]$/.test(line)) return refuses(oneLine) ? line : undefined
  const braces = line.trimEnd().endsWith("{")
  if (!braces && !line.trimEnd().endsWith(":")) return undefined
  const inside = (l: string) => !l.trim() || indentOf(l) > indentOf(line)
  const after = lines.slice(i + 1, i + REFUSAL_LINES + 1).findIndex((l) => !inside(l))
  // Either it is too long, or it is what the file ends with.
  if (after === -1 && lines.length > i + REFUSAL_LINES) return undefined
  const end = after === -1 ? lines.length : i + 1 + after
  if (braces && lines[end]?.trim() !== "}") return undefined
  const body = lines.slice(i + 1, end).filter((l) => l.trim())
  const margin = Math.min(...body.map(indentOf))
  const last = body.findLast((l) => indentOf(l) === margin && !/^\s*[)\]}]/.test(l))
  if (!last || !refuses(last.trim())) return undefined
  return lines
    .slice(i, braces ? end + 1 : end)
    .join("\n")
    .trimEnd()
}

/** A call by one of these names is a check, whether or not its result is used. */
const CHECKS =
  /^\s*(?:await )?(?:\w+\.)*(?:assert|require|check|ensure|validate|verify|guard|must|authori[sz]e|deny|refuse|reject|forbid)\w*\(/i

const OPERATORS: Operator[] = [
  { match: / <= /g, to: " < ", subtle: true },
  { match: / >= /g, to: " > ", subtle: true },
  { match: / < (?=[\w($])/g, to: " <= ", subtle: true },
  { match: / > (?=[\w($])/g, to: " >= ", subtle: true },
  { match: / === /g, to: " !== ", subtle: false },
  { match: / !== /g, to: " === ", subtle: false },
  { match: / == /g, to: " != ", subtle: false },
  { match: / != /g, to: " == ", subtle: false },
  { match: / && /g, to: " || ", subtle: true },
  { match: / \|\| /g, to: " && ", subtle: true },
  { match: / and /g, to: " or ", subtle: true, python: true },
  { match: / or /g, to: " and ", subtle: true, python: true },
  { match: / \+ 1\b/g, to: "", subtle: true },
  { match: / - 1\b/g, to: "", subtle: true },
  { match: / \+ /g, to: " - ", subtle: false },
  { match: / \* /g, to: " / ", subtle: false },
  { match: / \/ /g, to: " * ", subtle: false },
  { match: /\bif \(!(?=[\w(])/g, to: "if (", subtle: false },
  { match: /\bif not /g, to: "if ", subtle: false, python: true },
  { match: /\bawait (?=[\w(])/g, to: "", subtle: true },
  { match: /\.some\(/g, to: ".every(", subtle: true },
  { match: /\.every\(/g, to: ".some(", subtle: true },
  { match: /\bMath\.min\(/g, to: "Math.max(", subtle: true },
  { match: /\bMath\.max\(/g, to: "Math.min(", subtle: true },
  { match: /\bmin\(/g, to: "max(", subtle: true, python: true },
  { match: /\breturn true\b/g, to: "return false", subtle: false },
  { match: /\breturn false\b/g, to: "return true", subtle: false },
  { match: /\breturn True\b/g, to: "return False", subtle: false, python: true },
  { match: /\breturn False\b/g, to: "return True", subtle: false, python: true },
  // A call whose result nobody uses, dropped: the release that never happens.
  { match: /^[ \t]+(?:await )?[a-z_$][\w$.]*\([^\n;]*\);?$/gm, to: "", subtle: true, hole: true },
]

interface Site {
  index: number
  was: string
  to: string
  kind: DefectKind
}

/** Every place where something could be changed or taken out. */
function sitesIn(text: string, family: Family, subtleOnly: boolean): Site[] {
  /** Python needs a statement where one was. No line may move, so a hole keeps its line ends. */
  const hole = (was: string) => (family === "python" ? `${/^\s*/.exec(was)![0]}pass` : "") + was.replace(/[^\n]/g, "")
  const changes = OPERATORS.filter((o) => (!o.python || family === "python") && (!subtleOnly || o.subtle)).flatMap(
    (o) =>
      [...text.matchAll(o.match)].map(({ index, 0: was }): Site => {
        if (!o.hole) return { index, was, to: o.to, kind: "altered" }
        return { index, was, to: hole(was), kind: CHECKS.test(was) ? "unchecked" : "dropped" }
      }),
  )
  const refusals = [...refusalsIn(text)].map(
    ({ index, text: was }): Site => ({ index, was, to: hole(was), kind: "unchecked" }),
  )
  return [...changes, ...refusals]
}

/** Compilers of these languages reject a name that nothing uses, and then the hole gives itself away. */
const STRICT: ReadonlySet<Family> = new Set(["c", "nested", "php"])

/** Whether every name in what is taken out is still used nearby. */
function stillUsed(text: string, start: number, end: number): boolean {
  const around = `${text.slice(Math.max(0, start - 1500), start)} ${text.slice(end, end + 1500)}`
  const names = text.slice(start, end).match(/\b[a-z]\w*\b/g) ?? []
  const uses = (name: string) => [...around.matchAll(new RegExp(String.raw`\b${name}\b`, "g"))].length
  return names.every((name) => uses(name) !== 1)
}

interface Wish {
  limit: number
  seed: string
  /** For readers: only what takes thought to see. */
  subtleOnly?: boolean
  /** Only in these lines, first and last. */
  within?: [from: number, to: number][]
  kinds?: DefectKind[]
}

interface Ground {
  family: Family
  zones: Uint8Array
  lines: string[]
  /** What it compiles to, where something here can compile it. */
  program: string | undefined
}

/** The last file that was looked at. Many readers can get a stretch of the same one, and it can be long. */
let latest: { path: string; text: string; ground: Ground | undefined } | undefined

function groundOf(path: string, text: string): Ground | undefined {
  if (latest?.path !== path || latest.text !== text) latest = { path, text, ground: prepared(path, text) }
  return latest.ground
}

function prepared(path: string, text: string): Ground | undefined {
  const family = familyOf(path)
  if (!family || family === "markup" || family === "css") return undefined
  const program = family === "js" ? compile(path, text) : undefined
  if (family === "js" && program === undefined) return undefined
  return { family, zones: lex(text, family).zones, lines: text.split("\n"), program }
}

/** Up to `limit` defects that still parse and really change the program, in an order fixed by `seed`. */
export function defectsIn(path: string, text: string, wish: Wish): Defect[] {
  const { limit, seed, subtleOnly = false, within, kinds } = wish
  const ground = groundOf(path, text)
  if (!ground) return []
  const found: Defect[] = []
  const sites = sitesIn(text, ground.family, subtleOnly).filter((site) => !kinds || kinds.includes(site.kind))
  for (const site of shuffled(sites, `${seed}:${path}`)) {
    if (found.length >= limit) break
    const defect = plantAt(site, path, text, ground, within)
    if (defect) found.push(defect)
  }
  return found
}

/** The defect at one place, unless it lies elsewhere, breaks the file or changes nothing. */
function plantAt(site: Site, path: string, text: string, ground: Ground, within: Wish["within"]): Defect | undefined {
  const { index: start, was, to, kind } = site
  const { family, zones, lines, program: original } = ground
  const end = start + was.length
  const first = end - was.trimStart().length
  const hole = kind !== "altered"
  if (zones[hole ? first : start] !== CODE || zones[end - 1] !== CODE) return undefined
  if (hole && givesItselfAway(text, start, end, ground)) return undefined
  const line = lineAt(text, first)
  if (within && !within.some(([from, last]) => line >= from && line <= last)) return undefined
  const before = lines[line - 1]!.trim()
  if (/^(import|export \* |package |use |from |type |interface )/.test(before)) return undefined
  const mutated = text.slice(0, start) + to + text.slice(end)
  if (family === "js") {
    const program = compile(path, mutated)
    if (program === undefined || program === original) return undefined
  }
  const after = hole ? "(removed)" : mutated.split("\n")[line - 1]!.trim()
  const more = was.trim().includes("\n") ? " ..." : ""
  return {
    kind,
    file: path,
    line,
    was: hole ? was.trim() : before,
    change: `${before}${more}  =>  ${after}`,
    text: mutated,
  }
}

/** Whether what stands around a hole would no longer compile. Where nothing here can compile, that has to be seen from outside. */
function givesItselfAway(text: string, start: number, end: number, { family, zones }: Ground): boolean {
  if (family === "python" && continued(text, zones, start)) return true
  // Without its `if`, an `else` hangs in the air.
  if (/^\s*(else|elif|catch|except|finally)\b/.test(text.slice(end))) return true
  const first = end - text.slice(start, end).trimStart().length
  return STRICT.has(family) && !stillUsed(text, first, end)
}

/** The rest of an expression, on a line of its own, looks like a call that is a statement. */
function continued(text: string, zones: Uint8Array, at: number): boolean {
  if (text[at - 2] === "\\") return true
  let depth = 0
  for (let i = 0; i < at; i++) {
    if (zones[i] !== CODE) continue
    if ("([{".includes(text[i]!)) depth++
    else if (")]}".includes(text[i]!)) depth--
  }
  return depth > 0
}

/** A deterministic shuffle, so a run can be repeated from its seed. */
export function shuffled<T>(items: T[], seed: string): T[] {
  let state = Number(Bun.hash.xxHash32(seed)) || 1
  const next = () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 2 ** 32
  }
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1))
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}

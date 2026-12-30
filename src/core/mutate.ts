// Small, plausible defects, planted on purpose.
//
// One engine, three jobs: seed the auditors' tree so a "looks clean" can be
// graded, find out whether a test can fail at all, and find out whether a
// memory's probe can.
import { CODE, type Family, familyOf, lex } from "./lex.ts"
import { compile } from "./program.ts"
import { lineAt } from "./veil.ts"

export interface Defect {
  file: string
  line: number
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
  /** Leaves a hole that some compilers reject. A test that fails because nothing compiles has noticed nothing. */
  leavesHole?: boolean
}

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
  // A call whose result nobody uses, dropped: the release that never happens, the check that is never made.
  { match: /^[ \t]+[a-z_$][\w$.]*\([^\n;]*\);?$/gm, to: "", subtle: true, leavesHole: true },
]

interface Site {
  match: RegExpExecArray
  to: string
  /** The whole statement goes. */
  whole: boolean
}

/** Every place where an operator could change something. */
function sitesIn(text: string, family: Family, subtleOnly: boolean): Site[] {
  const compiled = family === "c" || family === "nested"
  return OPERATORS.filter(
    (o) => (!o.python || family === "python") && (!subtleOnly || o.subtle) && !(o.leavesHole && compiled),
  ).flatMap((o) =>
    [...text.matchAll(o.match)].map((match) => ({
      match,
      // Python needs a statement where the call was.
      to: o.leavesHole && family === "python" ? `${/^\s*/.exec(match[0])![0]}pass` : o.to,
      whole: o.leavesHole === true,
    })),
  )
}

/** Up to `limit` defects that still parse and really change the program, in an order fixed by `seed`. */
export function defectsIn(
  path: string,
  text: string,
  limit: number,
  seed: string,
  subtleOnly = false,
  /** Only in these lines, first and last. */
  within: [number, number] = [1, Number.POSITIVE_INFINITY],
): Defect[] {
  const family = familyOf(path)
  if (!family || family === "markup" || family === "css") return []
  const { zones } = lex(text, family)
  const original = family === "js" ? compile(path, text) : undefined
  if (family === "js" && original === undefined) return []
  const lines = text.split("\n")
  /** The defect at one place, unless it lies elsewhere, breaks the file or changes nothing. */
  const plantAt = ({ match, to, whole }: Site): Defect | undefined => {
    const start = match.index
    const end = start + match[0].length
    if (zones[start] !== CODE || zones[end - 1] !== CODE) return undefined
    if (whole && family === "python" && continued(text, zones, start)) return undefined
    const line = lineAt(text, start + match[0].length - match[0].trimStart().length)
    if (line < within[0] || line > within[1]) return undefined
    const before = lines[line - 1]!.trim()
    if (/^(import|export \* |package |use |from |type |interface )/.test(before)) return undefined
    const mutated = text.slice(0, start) + to + text.slice(end)
    if (family === "js") {
      const program = compile(path, mutated)
      if (program === undefined || program === original) return undefined
    }
    const after = mutated.split("\n")[line - 1]!.trim()
    return { file: path, line, change: `${before}  =>  ${after || "(removed)"}`, text: mutated }
  }
  const found: Defect[] = []
  for (const site of shuffled(sitesIn(text, family, subtleOnly), `${seed}:${path}`)) {
    if (found.length >= limit) break
    const defect = plantAt(site)
    if (defect) found.push(defect)
  }
  return found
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

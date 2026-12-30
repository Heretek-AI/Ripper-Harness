// The veil: source with its commentary blanked out, every line and column kept.
//
// An auditor that reads "// validated upstream" stops checking. The veil makes
// sure it never reads it, and hands the removed text back as testimony so a
// later stage can put each statement on trial.
import { blank, familyOf, lex } from "./lex.ts"
import { sameProgram } from "./program.ts"

export interface Testimony {
  file: string
  line: number
  text: string
}

export interface Veiled {
  text: string
  withheld: Testimony[]
}

/** Comments addressed to a tool, not a reader. They change what the program does, so they stay. */
const PRAGMA =
  /^(?:\/\/+|\/\*+|#+|--|<!--)?\s*(?:!|@jsx|go:|\+build|type:|coding[:=]|[@#]__PURE__|@vite-ignore|webpack|<reference|syntax=)/
/** A check somebody switched off. That it is off stays visible; why they thought it was fine is testimony. */
const SUPPRESSION =
  /^(?:\/\/+|\/\*+|#+|--|<!--)?\s*(?:@ts-|eslint|biome-|oxlint|prettier-|istanbul|c8 |v8 |nolint|noqa|pylint|pyright|mypy|flake8|ruff|fmt:|NOSONAR|nosec|shellcheck)[\w-]*/

/** Switches a whole file off. The colon belongs to the name. */
const FILE_NOQA = /^#+\s*(?:ruff|flake8):\s*noqa/

/** Rule codes, which need nothing but a space between them. */
const CODES = /^[A-Z]+\d+(?:[\s,]+[A-Z]+\d+)*(?!\w)/

/** These take a reason and nothing else. */
const NAMELESS = /@ts-|NOSONAR/

/** What switches a check off: the directive, and the checks it names. Words after them are not part of it. */
function switchOf(comment: string): string {
  const kept = (FILE_NOQA.exec(comment) ?? SUPPRESSION.exec(comment))?.[0] ?? ""
  if (kept === "" || NAMELESS.test(kept)) return kept
  const after = comment.slice(kept.length)
  const lead = /^[=:\s([]*/.exec(after)![0]
  const rest = after.slice(lead.length)
  const codes = CODES.exec(rest)
  if (codes) return kept + lead + codes[0]
  const named = rest.slice(0, rest.search(/--|\/\/|\*\/|#|:\s|$/)).trimEnd()
  const checks = named.split(",").map((check) => check.trim())
  return checks.every((check) => /^[^\s]+$/.test(check)) ? kept + lead + named : kept
}

export function veil(path: string, text: string): Veiled {
  const family = familyOf(path)
  if (!family) return { text, withheld: [] }
  let { comments } = lex(text, family)
  // A lexer can be fooled (JSX text holding `//`). Behaviour is the referee: what moves it was not a comment.
  if (family === "js" && !sameProgram(path, text, blank(text, comments)))
    comments = comments.filter((one) => sameProgram(path, text, blank(text, [one])))
  const withheld: Testimony[] = []
  let out = ""
  let last = 0
  for (const { start, end } of comments) {
    const body = text.slice(start, end)
    if (PRAGMA.test(body)) continue
    const kept = switchOf(body)
    const close = kept ? (/(?:\*\/|--!?>)$/.exec(body)?.[0] ?? "") : ""
    const said = body.slice(kept.length, body.length - close.length)
    out += text.slice(last, start) + kept + said.replace(/[^\n\r]/g, " ") + close
    last = end
    const words = said.replace(/^[\s/*#<!:-]+|[\s/*#>-]+$/g, "").trim()
    if (/\w{2}/.test(words)) withheld.push({ file: path, line: lineAt(text, start), text: words })
  }
  out += text.slice(last)
  if (family === "js" && withheld.length > 0 && !sameProgram(path, text, out)) return { text, withheld: [] }
  return { text: out, withheld: mergeRuns(withheld) }
}

export function lineAt(text: string, offset: number): number {
  let line = 1
  for (let i = text.indexOf("\n"); i !== -1 && i < offset; i = text.indexOf("\n", i + 1)) line++
  return line
}

/** Consecutive `//` lines are one statement, not many. */
function mergeRuns(items: Testimony[]): Testimony[] {
  const merged: (Testimony & { until: number })[] = []
  for (const item of items) {
    const previous = merged.at(-1)
    if (previous && previous.until + 1 === item.line) {
      previous.text += ` ${item.text}`
      previous.until = item.line
    } else merged.push({ ...item, until: item.line + item.text.split("\n").length - 1 })
  }
  return merged.map(({ file, line, text }) => ({ file, line, text: text.replace(/\s*\n\s*\*?\s*/g, " ") }))
}

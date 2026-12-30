// The veil: source with its commentary blanked out, every line and column kept.
//
// An auditor that reads "// validated upstream" stops checking. The veil makes
// sure it never reads it, and hands the removed text back as testimony so a
// later stage can put each statement on trial.
import { familyOf, lex } from "./lex.ts"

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
  /^(?:\/\/+|\/\*+|#+|--|<!--)?\s*(?:@ts-|eslint|biome-|oxlint|prettier-|istanbul|c8 |v8 |nolint|noqa|pylint|pyright|mypy|ruff|fmt:|NOSONAR|nosec|shellcheck)[\w-]*/

export function veil(path: string, text: string): Veiled {
  const family = familyOf(path)
  if (!family) return { text, withheld: [] }
  const { comments } = lex(text, family)
  const withheld: Testimony[] = []
  let out = ""
  let last = 0
  for (const { start, end } of comments) {
    const body = text.slice(start, end)
    if (PRAGMA.test(body)) continue
    const kept = SUPPRESSION.exec(body)?.[0] ?? ""
    const close = kept ? (/(?:\*\/|--!?>)$/.exec(body)?.[0] ?? "") : ""
    const said = body.slice(kept.length, body.length - close.length)
    out += text.slice(last, start) + kept + said.replace(/[^\n\r]/g, " ") + close
    last = end
    const words = said.replace(/^[\s/*#<!:-]+|[\s/*#>-]+$/g, "").trim()
    if (/\w{2}/.test(words)) withheld.push({ file: path, line: lineAt(text, start), text: words })
  }
  out += text.slice(last)
  // A lexer can be fooled (JSX text holding `//`). Behaviour is the referee: if it moved, show the original.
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

function sameProgram(path: string, a: string, b: string): boolean {
  const before = compile(path, a)
  return before === undefined || before === compile(path, b)
}

/** The program a JS or TS file compiles to, or undefined when it does not parse. */
export function compile(path: string, text: string): string | undefined {
  const ext = path.slice(path.lastIndexOf(".") + 1).replace(/^[cm]/, "")
  try {
    return new Bun.Transpiler({ loader: ext as "ts", minifyWhitespace: true }).transformSync(text)
  } catch {
    return undefined
  }
}

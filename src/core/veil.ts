// The veil: source with its commentary blanked out, every line and column kept.
//
// An auditor that reads "// validated upstream" stops checking. The veil makes
// sure it never reads it, and hands the removed text back as testimony so a
// later stage can put each statement on trial.
import { sameData } from "./data.ts"
import { blank, familyOf, lex, type Span } from "./lex.ts"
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

/**
 * Comments addressed to a tool, not a reader. They change what the program does, so they stay. Each is matched as its
 * tool reads it, because whatever passes here is shown to the auditors whole.
 */
const PRAGMAS = [
  /^\/\/(?:go:[a-z]+\b| ?\+build )/,
  /^\/\/\/\s*<reference\s/,
  /^\/[/*]+\s*(?:@jsx\w*\s+[\w.@/-]+\s*(?:\*\/)?$|[@#]__PURE__|@vite-ignore|webpack[A-Z]\w*:)/,
  /^#\s*(?:-\*-\s*)?(?:en)?coding[:=]\s*[-\w.]+/,
  /^#\s*syntax=\S+$/,
  /^#!\s*nix-shell\s/,
  // MySQL and Oracle run what stands in these.
  /^\/\*(?:M?!\d|\+)/,
]
const isPragma = (body: string, start: number, path: string): boolean =>
  (start === 0 && body.startsWith("#!")) ||
  PRAGMAS.some((one, i) => one.test(body) && (i < PRAGMAS.length - 1 || path.endsWith(".sql")))

/** A check somebody switched off. That it is off stays visible; why they thought it was fine is testimony. */
const SWITCHES = [
  "@ts-",
  "eslint",
  "biome-",
  "oxlint",
  "prettier-",
  "istanbul",
  "c8 ",
  "v8 ",
  "nolint",
  "noqa",
  "pylint",
  "pyright",
  "mypy",
  "type: ignore",
  "flake8",
  "ruff",
  "fmt:",
  "NOSONAR",
  "nosec",
  "shellcheck",
]

/** Switches a whole file off. The colon belongs to the name. */
const FILE_NOQA = /^(?:ruff|flake8):\s*noqa/

/** Rule codes, which need nothing but a space between them. */
const CODES = /^[A-Z]+\d+(?:[\s,]+[A-Z]+\d+)*(?!\w)/

/** These take a reason and nothing else. */
const NAMELESS = /@ts-|NOSONAR/

/** What switches a check off: the directive, and the checks it names. Words after them are not part of it. */
function switchOf(comment: string): string {
  const opening = /^(?:\/\/+|\/\*+|#+|--|<!--)?\s*/.exec(comment)![0]
  const words = comment.slice(opening.length)
  const name = SWITCHES.find((one) => words.startsWith(one))
  if (!name) return ""
  const whole = FILE_NOQA.exec(words)?.[0] ?? name + /^[\w-]*/.exec(words.slice(name.length))![0]
  const kept = opening + whole
  if (NAMELESS.test(kept)) return kept
  const after = comment.slice(kept.length)
  const listed = /^\[[\w-]+(?:,\s*[\w-]+)*\]/.exec(after)
  if (listed) return kept + listed[0]
  const lead = /^[=:\s([]*/.exec(after)![0]
  const rest = after.slice(lead.length)
  const codes = CODES.exec(rest)
  if (codes) return kept + lead + codes[0]
  const named = rest.slice(0, rest.search(/--|\/\/|\*\/|#|:\s|$/)).trimEnd()
  const checks = named.split(",").map((check) => check.trim())
  return checks.every((check) => /^[^\s]+$/.test(check)) ? kept + lead + named : kept
}

/** What each file came to last time. Every bench asks for all of them, and a long one takes half a second. */
const seen = new Map<string, { text: string; veiled: Veiled }>()

export function veil(path: string, text: string): Readonly<Veiled> {
  const last = seen.get(path)
  if (last?.text === text) return last.veiled
  const veiled = drawn(path, text)
  seen.set(path, { text, veiled })
  return veiled
}

function drawn(path: string, text: string): Veiled {
  const family = familyOf(path)
  let comments = family ? lex(text, family).comments : dataComments(path, text)
  if (comments.length === 0) return { text, withheld: [] }
  // A lexer can be fooled (JSX text holding `//`). Behaviour is the referee: what moves it was not a comment.
  if (family === "js" && !sameProgram(path, text, blank(text, comments)))
    comments = comments.filter((one) => sameProgram(path, text, blank(text, [one])))
  const withheld: Testimony[] = []
  let out = ""
  let last = 0
  for (const { start, end } of comments) {
    const body = text.slice(start, end)
    if (isPragma(body, start, path)) continue
    const kept = switchOf(body)
    const close = kept ? (/(?:\*\/|--!?>)$/.exec(body)?.[0] ?? "") : ""
    const said = body.slice(kept.length, body.length - close.length)
    // Spaces at the end of a block of text in YAML would be part of it.
    out += text.slice(last, start) + kept + (family ? said.replace(/[^\n\r]/g, " ") : "") + close
    last = end
    const words = said.replace(/^[\s/*#<!:-]+|[\s/*#>-]+$/g, "").trim()
    if (/\w{2}/.test(words)) withheld.push({ file: path, line: lineAt(text, start), text: words })
  }
  out += text.slice(last)
  if (family === "js" && withheld.length > 0 && !sameProgram(path, text, out)) return { text, withheld: [] }
  return { text: out, withheld: mergeRuns(withheld) }
}

/** What can be taken out of YAML or TOML without changing what a parser reads. Strings there need no quotes, so nothing else can tell. */
function dataComments(path: string, text: string): Span[] {
  if (!/\.(?:ya?ml|toml)$/.test(path) || sameData(path, text, text) !== true) return []
  const without = (spans: Span[]) =>
    spans.toReversed().reduce((rest, { start, end }) => rest.slice(0, start) + rest.slice(end), text)
  /** From the first mark at or after this on its line to the end of it. */
  const from = (at: number): Span[] => {
    const found = /(?<=^|[ \t])#.*/.exec(text.slice(at).split("\n", 1)[0]!)
    return found ? [{ start: at + found.index, end: at + found.index + found[0].length }] : []
  }
  const harmless = (spans: Span[]): Span[] => {
    if (spans.length === 0 || sameData(path, text, without(spans)) === true) return spans
    const half = spans.length >> 1
    // That mark was part of a string. The comment may come after it.
    if (half === 0) return harmless(from(spans[0]!.start + 1))
    return [...harmless(spans.slice(0, half)), ...harmless(spans.slice(half))]
  }
  return harmless([...text.matchAll(/^/gm)].flatMap((line) => from(line.index)))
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

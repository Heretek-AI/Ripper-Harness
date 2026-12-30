// Splits source text into code, comments and strings without parsing it.
//
// Two features rest on this: the veil (blank every comment, move no line) and
// mutation (change an operator, never the text of a string). Both need offsets
// that stay true to the original file, so nothing here rewrites text.
import { sameProgram } from "./program.ts"

export const CODE = 0
export const COMMENT = 1
export const STRING = 2

/** `nested` is C whose block comments may contain each other. */
export type Family = "js" | "c" | "nested" | "python" | "shell" | "hash" | "css" | "dash" | "markup"

// biome-ignore format: a table reads better than fifty lines
const FAMILY_BY_EXT: Record<string, Family> = {
  ts: "js", tsx: "js", js: "js", jsx: "js", mjs: "js", cjs: "js", mts: "js", cts: "js",
  go: "c", java: "c", c: "c", h: "c", cc: "c", cpp: "c", hpp: "c", cs: "c", php: "c", zig: "c", proto: "c",
  rs: "nested", kt: "nested", kts: "nested", swift: "nested", scala: "nested", dart: "nested",
  py: "python", pyi: "python",
  sh: "shell", bash: "shell", zsh: "shell", rb: "hash", pl: "hash", ex: "hash", exs: "hash", nix: "hash",
  css: "css", scss: "css", less: "css",
  sql: "dash", lua: "dash",
  html: "markup", vue: "markup", svelte: "markup",
}

export function familyOf(path: string): Family | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1)
  if (name === "Makefile" || name === "Dockerfile") return "hash"
  const dot = name.lastIndexOf(".")
  return dot < 1 ? undefined : FAMILY_BY_EXT[name.slice(dot + 1).toLowerCase()]
}

export interface Span {
  start: number
  end: number
}

export interface Lexed {
  /** One zone per UTF-16 unit of the text. */
  zones: Uint8Array
  comments: Span[]
}

export function lex(text: string, family: Family): Lexed {
  const zones = new Uint8Array(text.length)
  const comments: Span[] = []
  const comment = (start: number, end: number) => {
    zones.fill(COMMENT, start, end)
    comments.push({ start, end })
    return end
  }
  const string = (start: number, end: number) => {
    zones.fill(STRING, start, end)
    return end
  }
  const lineEnd = (from: number) => {
    const at = text.indexOf("\n", from)
    return at === -1 ? text.length : at
  }
  const upTo = (needle: string, from: number) => {
    const at = text.indexOf(needle, from)
    return at === -1 ? text.length : at + needle.length
  }
  const quoted = (from: number, quote: string, multiline: boolean) => {
    let i = from + 1
    while (i < text.length) {
      const ch = text[i]
      if (ch === "\\") i += 2
      else if (ch === quote) return i + 1
      else if (ch === "\n" && !multiline) return i
      else i++
    }
    return text.length
  }

  /** Scripts and styles have comments of their own, and nothing in them is markup. */
  const embedded = (name: string, from: number): number => {
    const length = text.slice(from).search(new RegExp(String.raw`</${name}[\s/>]`, "i"))
    const end = length === -1 ? text.length : from + length
    if (name === "script" || name === "style") {
      const inner = lex(text.slice(from, end), name === "script" ? "js" : "css")
      const blanked = blank(text.slice(from, end), inner.comments)
      if (name === "style" || sameProgram("x.ts", text.slice(from, end), blanked)) {
        zones.set(inner.zones, from)
        for (const span of inner.comments) comments.push({ start: from + span.start, end: from + span.end })
      }
    }
    return end
  }

  if (family === "markup") {
    zones.fill(STRING)
    let i = text.indexOf("<")
    while (i !== -1) {
      if (text.startsWith("<!--", i)) {
        // Browsers also end a comment at `-->` straight away and at `--!>`. Missing that would hide live code.
        const [found] = /^<!--(?:-?>|.*?(?:--!?>|$))/s.exec(text.slice(i))!
        i = comment(i, i + found.length)
      } else {
        const name = /^<([a-zA-Z][\w:-]*)/.exec(text.slice(i, i + 40))?.[1]?.toLowerCase()
        i = name ? tagEnd(text, i) : i + 1
        if (name && RAW.has(name) && text[i - 2] !== "/") i = embedded(name, i)
      }
      i = text.indexOf("<", i)
    }
    return { zones, comments }
  }

  if (family === "js") {
    // Each entry is the brace depth at which a `${` opened; reaching it again resumes the template.
    const templates: number[] = []
    let depth = 0
    const template = (from: number) => {
      let i = from
      while (i < text.length) {
        if (text[i] === "\\") i += 2
        else if (text[i] === "`") return string(from, i + 1)
        else if (text[i] === "$" && text[i + 1] === "{") {
          templates.push(depth++)
          return string(from, i + 2)
        } else i++
      }
      return string(from, text.length)
    }
    let i = 0
    while (i < text.length) {
      const ch = text[i]!
      const next = text[i + 1]
      if (ch === "/" && next === "/") i = comment(i, lineEnd(i))
      else if (ch === "/" && next === "*") i = comment(i, upTo("*/", i + 2))
      else if (ch === '"' || ch === "'") i = string(i, quoted(i, ch, false))
      else if (ch === "`") {
        zones[i] = STRING
        i = template(i + 1)
      } else if (ch === "{") {
        depth++
        i++
      } else if (ch === "}") {
        depth--
        if (templates.at(-1) === depth) {
          templates.pop()
          zones[i] = STRING
          i = template(i + 1)
        } else i++
      } else if (ch === "/" && regexAllowed(text, zones, i)) i = string(i, regexEnd(text, i))
      else i++
    }
    return { zones, comments }
  }

  if (family === "python") {
    let i = 0
    let depth = 0
    let statement = true
    while (i < text.length) {
      const ch = text[i]!
      if (ch === "#") {
        i = comment(i, lineEnd(i))
        continue
      }
      const quote = text.startsWith('"""', i) ? '"""' : text.startsWith("'''", i) ? "'''" : undefined
      if (quote) {
        const end = upTo(quote, i + 3)
        // A string that is a whole statement is documentation. Its quotes stay so the body still parses.
        if (statement) {
          zones.fill(STRING, i, i + 3)
          comment(i + 3, Math.max(i + 3, end - 3))
          zones.fill(STRING, Math.max(i + 3, end - 3), end)
        } else string(i, end)
        i = end
        statement = false
        continue
      }
      if (ch === '"' || ch === "'") {
        i = string(i, quoted(i, ch, false))
        statement = false
        continue
      }
      if (ch === "\n") statement = depth === 0
      else if (!/\s/.test(ch)) statement = false
      if (ch === "(" || ch === "[" || ch === "{") depth++
      else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1)
      i++
    }
    return { zones, comments }
  }

  if (family === "shell" || family === "hash") return HashReader.read(text, family === "shell")

  const c = family === "c" || family === "nested"
  const line = LINE_COMMENT[family]
  const blockEnd = (from: number) => {
    if (family !== "nested") return upTo("*/", from + 2)
    let depth = 0
    for (const { index, 0: mark } of text.slice(from).matchAll(/\/\*|\*\//g)) {
      depth += mark === "/*" ? 1 : -1
      if (depth === 0) return from + index + 2
    }
    return text.length
  }
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if ((c || family === "css") && ch === "/" && text[i + 1] === "*") i = comment(i, blockEnd(i))
    else if (line && text.startsWith(line, i)) i = comment(i, lineEnd(i))
    else if (ch === '"') i = string(i, quoted(i, ch, false))
    else if (ch === "`" && c) i = string(i, upTo("`", i + 1))
    else if (ch === "'") {
      // Rust lifetimes ('a) look like an unterminated char literal, so only a closed one counts.
      const literal = /^'(?:\\.[^'\n]*|[^'\\\n]+)'/.exec(text.slice(i, i + 200))
      i = literal && (!c || literal[0].length <= 12) ? string(i, i + literal[0].length) : i + 1
    } else i++
  }
  return { zones, comments }
}

/** The same text with these spans blanked. No line moves and no offset changes. */
export function blank(text: string, spans: Span[]): string {
  let out = ""
  let last = 0
  for (const { start, end } of spans) {
    out += text.slice(last, start) + text.slice(start, end).replace(/[^\n\r]/g, " ")
    last = end
  }
  return out + text.slice(last)
}

const LINE_COMMENT: Partial<Record<Family, string>> = { c: "//", nested: "//", dash: "--" }

const RAW = new Set(["script", "style", "textarea", "title"])

/** Where a tag ends. A `>` inside a quoted attribute does not end it. */
function tagEnd(text: string, from: number): number {
  let i = from
  while (i < text.length && text[i] !== ">") {
    const opens = (text[i] === '"' || text[i] === "'") && /=\s*$/.test(text.slice(Math.max(from, i - 20), i))
    const close = opens ? text.indexOf(text[i]!, i + 1) : i
    if (close === -1) return text.length
    i = close + 1
  }
  return Math.min(i + 1, text.length)
}

/** The start of a here-document. Ruby's has to be in capitals, or `list <<item` would look like one. */
const HEREDOC = { shell: /^<<-?\s*(["']?)([A-Za-z_]\w*)\1/, other: /^<<[~-]?(["']?)([A-Z_]\w*)\1/ }

/**
 * Reads languages where `#` starts a comment. Quotes are followed across lines, because a
 * line of a string can start with `#`. When they do not add up at the end, the reading
 * was wrong somewhere, and only lines that are plainly comments are taken for them.
 */
class HashReader {
  private readonly zones: Uint8Array
  private readonly comments: Span[] = []
  /** What will close the open double quotes, parentheses and braces. `"$(echo "x")"` nests one inside the other. */
  private readonly open: ('"' | ")" | "}")[] = []
  private readonly heredocs: string[] = []
  private at = 0

  private constructor(
    private readonly text: string,
    private readonly shell: boolean,
    private readonly quotes: boolean,
  ) {
    this.zones = new Uint8Array(text.length)
  }

  static read(text: string, shell: boolean): Lexed {
    return new HashReader(text, shell, true).read() ?? new HashReader(text, shell, false).read()!
  }

  private read(): Lexed | undefined {
    while (this.at < this.text.length) if (!this.step()) return undefined
    const unclosed = this.open.some((close) => close !== ")")
    return this.quotes && unclosed ? undefined : { zones: this.zones, comments: this.comments }
  }

  /** Returns false once the quotes cannot be right. */
  private step(): boolean {
    const ch = this.text[this.at]!
    if (this.open.at(-1) === '"') this.inQuotes(ch)
    else if (this.open.at(-1) === "}") return this.inBraces(ch)
    else if (ch === "\n" && this.heredocs.length > 0) this.heredoc(this.heredocs.shift()!)
    else if (ch === "\\") this.at += 2
    else if (ch === "#") this.hash()
    else if (ch === "'" && this.quotes) return this.single()
    else if (ch === '"' && this.quotes) {
      this.open.push('"')
      this.string(1)
    } else this.code(ch)
    return true
  }

  private string(length: number): void {
    this.zones.fill(STRING, this.at, this.at + length)
    this.at += length
  }

  private inQuotes(ch: string): void {
    if (ch === '"') this.open.pop()
    if (!this.nests()) this.string(ch === "\\" ? 2 : 1)
  }

  /** What a shell puts in place of a missing variable is text, `#` and spaces too. */
  private inBraces(ch: string): boolean {
    // Between double quotes, a single one in here is an apostrophe.
    if (ch === "'" && this.open.at(-2) !== '"') return this.single()
    if (ch === "}") this.open.pop()
    if (ch === '"') this.open.push('"')
    if (!this.nests()) this.string(ch === "\\" ? 2 : 1)
    return true
  }

  /** Enters `$(` or `${`, which start over inside whatever they are in. */
  private nests(): boolean {
    const opener = this.text.slice(this.at, this.at + 2)
    if (!this.shell || !this.quotes || (opener !== "$(" && opener !== "${")) return false
    this.open.push(opener === "$(" ? ")" : "}")
    this.string(2)
    return true
  }

  private single(): boolean {
    const escapes = !this.shell || this.text[this.at - 1] === "$"
    const whole = escapes ? /'(?:\\[\s\S]|[^'\\])*'/y : /'[^']*'/y
    whole.lastIndex = this.at
    const found = whole.exec(this.text)
    if (found) this.string(found[0].length)
    return found !== null
  }

  private hash(): void {
    const { text, at } = this
    const before = text[at - 1] ?? "\n"
    const next = text.indexOf("\n", at)
    const end = next === -1 ? text.length : next
    const alone = text.slice(text.lastIndexOf("\n", at - 1) + 1, at).trim() === "" || at === 0
    if (alone || (this.quotes && this.shell && /[\s;]/.test(before))) {
      this.comments.push({ start: at, end })
      this.zones.fill(COMMENT, at, end)
      this.at = end
    } else if (!this.shell && /\s/.test(before) && text[at + 1] !== "{") {
      // Probably a comment, but a regular expression or a word list can hold this too. It stays, and is not read for quotes.
      this.at = end
    } else this.at++
  }

  /** The whole text between here and the closing word is a string. */
  private heredoc(word: string): void {
    this.at++
    const close = closing(word).exec(this.text.slice(this.at))
    if (close) this.string(close.index)
    this.at += close?.[0].length ?? 0
  }

  private code(ch: string): void {
    if (this.text[this.at + 1] === "{" && this.nests()) return
    if (this.shell && ch === "(") this.open.push(")")
    if (this.shell && ch === ")" && this.open.at(-1) === ")") this.open.pop()
    this.at += ch === "<" ? this.redirect() : 1
  }

  private redirect(): number {
    const { text, at } = this
    const start = (this.shell ? HEREDOC.shell : HEREDOC.other).exec(text.slice(at, at + 80))
    if (!start || text[at - 1] === "<" || !closing(start[2]!).test(text.slice(at))) return 1
    this.heredocs.push(start[2]!)
    return start[0].length
  }
}

const closing = (word: string) => new RegExp(String.raw`^[ \t]*${word}[ \t]*$`, "m")

const BEFORE_REGEX = new Set([
  "return",
  "typeof",
  "case",
  "in",
  "of",
  "delete",
  "void",
  "throw",
  "new",
  "else",
  "do",
  "yield",
  "await",
])

function regexAllowed(text: string, zones: Uint8Array, at: number): boolean {
  let i = at - 1
  while (i >= 0 && (/\s/.test(text[i]!) || zones[i] === COMMENT)) i--
  if (i < 0) return true
  if (zones[i] === STRING) return false
  const ch = text[i]!
  if (/[\w$]/.test(ch)) {
    let start = i
    while (start > 0 && /[\w$]/.test(text[start - 1]!)) start--
    const word = text.slice(start, i + 1)
    const before = text.slice(0, start).trimEnd().at(-1) ?? ""
    // `of` is a word like any other outside `for (x of ...)`, and so is every keyword after a dot.
    if (before === "." || (word === "of" && !/[\w$\]}]/.test(before))) return false
    return BEFORE_REGEX.has(word)
  }
  return ch !== ")" && ch !== "]" && ch !== "}"
}

function regexEnd(text: string, at: number): number {
  let inClass = false
  for (let i = at + 1; i < text.length; i++) {
    const ch = text[i]
    if (ch === "\n") return at + 1
    if (ch === "\\") i++
    else if (ch === "[") inClass = true
    else if (ch === "]") inClass = false
    else if (ch === "/" && !inClass) {
      while (/[a-z]/.test(text[i + 1] ?? "")) i++
      return i + 1
    }
  }
  return at + 1
}

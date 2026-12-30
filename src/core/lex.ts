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

  if (family === "shell" || family === "hash") return hashed(text, family === "shell")

  const c = family === "c" || family === "nested"
  const line = family === "dash" ? "--" : c ? "//" : undefined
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

const RAW = new Set(["script", "style", "textarea", "title"])

/** Where a tag ends. A `>` inside a quoted attribute does not end it. */
function tagEnd(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === ">") return i + 1
    if ((text[i] === '"' || text[i] === "'") && /=\s*$/.test(text.slice(Math.max(from, i - 20), i))) {
      const close = text.indexOf(text[i]!, i + 1)
      if (close === -1) return text.length
      i = close
    }
  }
  return text.length
}

/**
 * Languages where `#` starts a comment. Quotes are followed across lines, because a
 * line of a string can start with `#`. When they do not add up at the end, the reading
 * was wrong somewhere, and only lines that are plainly comments are taken for them.
 */
function hashed(text: string, shell: boolean): Lexed {
  const careful = hashScan(text, shell, true)
  return careful ?? hashScan(text, shell, false)!
}

function hashScan(text: string, shell: boolean, quotes: boolean): Lexed | undefined {
  const zones = new Uint8Array(text.length)
  const comments: Span[] = []
  // Open double quotes and parentheses. `"$(echo "x")"` nests one inside the other.
  const open: ('"' | ")")[] = []
  const heredocs: string[] = []
  const startsLine = (at: number) => /(^|\n)[ \t]*$/.test(text.slice(Math.max(0, text.lastIndexOf("\n", at - 1)), at))
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (ch === "\n" && heredocs.length > 0 && open.at(-1) !== '"') {
      const word = heredocs.shift()!
      const close = new RegExp(String.raw`^[ \t]*${word}[ \t]*$`, "m").exec(text.slice(i + 1))
      const end = close ? i + 1 + close.index : i + 1
      zones.fill(STRING, i + 1, end)
      i = close ? end + close[0].length : end
    } else if (open.at(-1) === '"') {
      zones[i] = STRING
      if (ch === "\\") zones[++i] = STRING
      else if (ch === '"') open.pop()
      else if (shell && ch === "$" && text[i + 1] === "(") {
        zones[++i] = STRING
        open.push(")")
      }
      i++
    } else if (ch === "\\") i += 2
    else if (ch === "#" && (startsLine(i) || (quotes && shell && /[\s;]/.test(text[i - 1]!)))) {
      const end = text.indexOf("\n", i)
      comments.push({ start: i, end: end === -1 ? text.length : end })
      i = end === -1 ? text.length : end
      zones.fill(COMMENT, comments.at(-1)!.start, i)
    } else if (ch === "#" && !shell && /\s/.test(text[i - 1] ?? "") && text[i + 1] !== "{") {
      // Probably a comment, but a regular expression or a word list can hold this too. It stays, and is not read for quotes.
      const end = text.indexOf("\n", i)
      i = end === -1 ? text.length : end
    } else if (quotes && ch === "'") {
      let end = i + 1
      while (end < text.length && text[end] !== "'")
        end += text[end] === "\\" && (!shell || text[i - 1] === "$") ? 2 : 1
      if (end >= text.length) return undefined
      zones.fill(STRING, i, end + 1)
      i = end + 1
    } else if (quotes && ch === '"') {
      zones[i++] = STRING
      open.push('"')
    } else {
      if (shell && ch === "(") open.push(")")
      else if (shell && ch === ")" && open.at(-1) === ")") open.pop()
      else if (ch === "<" && text[i + 1] === "<" && text[i + 2] !== "<" && text[i - 1] !== "<") {
        const word = (shell ? /^<<-?\s*["']?([A-Za-z_]\w*)/ : /^<<[~-]?["']?([A-Z_]\w*)/).exec(text.slice(i, i + 80))
        if (word && new RegExp(String.raw`^[ \t]*${word[1]}[ \t]*$`, "m").test(text.slice(i))) {
          heredocs.push(word[1]!)
          i += word[0].length + (/["']/.test(word[0]) ? 1 : 0)
          continue
        }
      }
      i++
    }
  }
  return quotes && open.includes('"') ? undefined : { zones, comments }
}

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

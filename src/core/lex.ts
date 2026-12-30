// Splits source text into code, comments and strings without parsing it.
//
// Two features rest on this: the veil (blank every comment, move no line) and
// mutation (change an operator, never the text of a string). Both need offsets
// that stay true to the original file, so nothing here rewrites text.

export const CODE = 0
export const COMMENT = 1
export const STRING = 2

export type Family = "js" | "c" | "python" | "hash" | "css" | "dash" | "markup"

// biome-ignore format: a table reads better than fifty lines
const FAMILY_BY_EXT: Record<string, Family> = {
  ts: "js", tsx: "js", js: "js", jsx: "js", mjs: "js", cjs: "js", mts: "js", cts: "js",
  go: "c", rs: "c", java: "c", c: "c", h: "c", cc: "c", cpp: "c", hpp: "c", cs: "c", kt: "c",
  kts: "c", swift: "c", scala: "c", php: "c", dart: "c", zig: "c", proto: "c",
  py: "python", pyi: "python",
  sh: "hash", bash: "hash", zsh: "hash", rb: "hash", pl: "hash", ex: "hash", exs: "hash", nix: "hash",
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

  if (family === "markup") {
    // Browsers also end a comment at `--!>`. Missing that would blank live code out of a reader's copy.
    for (const { index, 0: found } of text.matchAll(/<!--(?:-?>|.*?(?:--!?>|$))/gs))
      comment(index, index + found.length)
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

  if (family === "hash") {
    let heredoc: string | undefined
    for (let start = 0; start < text.length; ) {
      const end = lineEnd(start)
      const line = text.slice(start, end)
      if (heredoc) {
        zones.fill(STRING, start, end)
        if (line.trim() === heredoc) heredoc = undefined
      } else {
        const lead = line.search(/\S/)
        // Only whole-line comments: a trailing `#` in shell can be an expansion or a fragment.
        if (lead !== -1 && line[lead] === "#") comment(start + lead, end)
        else heredoc = /<<[-~]?\s*["']?(\w+)["']?/.exec(line)?.[1]
      }
      start = end + 1
    }
    return { zones, comments }
  }

  const block = family === "c" || family === "css"
  const line = family === "dash" ? "--" : family === "c" ? "//" : undefined
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (block && ch === "/" && text[i + 1] === "*") i = comment(i, upTo("*/", i + 2))
    else if (line && text.startsWith(line, i)) i = comment(i, lineEnd(i))
    else if (ch === '"') i = string(i, quoted(i, ch, false))
    else if (ch === "`" && family === "c") i = string(i, upTo("`", i + 1))
    else if (ch === "'") {
      // Rust lifetimes ('a) look like an unterminated char literal, so only a closed one counts.
      const literal = /^'(?:\\.[^'\n]*|[^'\\\n]+)'/.exec(text.slice(i, i + 200))
      i = literal && (family !== "c" || literal[0].length <= 12) ? string(i, i + literal[0].length) : i + 1
    } else i++
  }
  return { zones, comments }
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
    return BEFORE_REGEX.has(text.slice(start, i + 1))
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

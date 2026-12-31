// Model-free analysis of unified diffs for removed refusals, check calls, and identity parameters (#16).
//
// A clean-up commit that deletes an unused `callCtx` parameter or strips an `if (...) throw` guard
// leaves code that looks spotless when read alone. Listing these removals from the diff hands the
// gatekeeper concrete questions to settle rather than guessing from clean-looking code.
import { IDENTITY_TYPE, isIdentityParamName, refusalAt } from "./guards.ts"
import { CODE, COMMENT, type Family, familyOf, lex } from "./lex.ts"

export type RemovedCheckKind = "refusal" | "check-call" | "identity-param"

export interface RemovedCheck {
  file: string
  baseLine: number
  headLine: number
  kind: RemovedCheckKind
  removed: string
}

interface OldLine {
  baseLine: number
  headLine: number
  text: string
  removed: boolean
}

interface NewLine {
  headLine: number
  text: string
  added: boolean
}

interface DiffHunk {
  file: string
  family: Family
  oldLines: OldLine[]
  newLines: NewLine[]
}

const HUNK_HEAD = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/
const CHECK_CALL_START =
  /\b((?:[A-Za-z_$]\w*\.)*(?:assert|require|check|ensure|validate|verify|guard|must|authori[sz]e|deny|refuse|reject|forbid)\w*)\s*\(/gi
const DECL_BEFORE = /\b(?:function\*?|def|func|fn)\s*$/
const CONTROL_WORDS = new Set(["if", "for", "while", "switch", "catch", "return", "else", "with", "match"])
const LEADING_MODIFIERS = /^(?:export|default|public|private|protected|static|readonly|async)\s+/
const NAMED_DECL = /^(?:function\*?|def|func|fn)\s+(?:\([^)]*\)\s*)?([A-Za-z_$]\w*)\s*\(/
const ARROW_DECL = /^(?:const|let|var)\s+([A-Za-z_$]\w*)\s*=\s*(?:async\s*)?\(/
const METHOD_DECL = /^([A-Za-z_$]\w*)\s*\(/

const C_ESCAPES: Record<string, number> = {
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
  "\\": 0x5c,
  '"': 0x22,
}

function decodeQuotedPath(quoted: string): string {
  const inner = quoted.slice(1, -1)
  const encoder = new TextEncoder()
  const bytes: number[] = []
  let i = 0
  while (i < inner.length) {
    if (inner[i] !== "\\") {
      const ch = String.fromCodePoint(inner.codePointAt(i)!)
      bytes.push(...encoder.encode(ch))
      i += ch.length
      continue
    }
    const octal = /^[0-7]{3}/.exec(inner.slice(i + 1, i + 4))
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8))
      i += 4
      continue
    }
    const esc = inner[i + 1]
    if (esc !== undefined && esc in C_ESCAPES) {
      bytes.push(C_ESCAPES[esc]!)
      i += 2
      continue
    }
    bytes.push(0x5c)
    i++
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}

function decodeDiffPath(rawHeader: string): string {
  // Git quotes non-ASCII or special paths in C-style octal escapes; timestamps follow an unescaped tab.
  const token = rawHeader.slice(4).split("\t")[0]!.trim()
  if (!token || token === "/dev/null") return ""
  const decoded = token.startsWith('"') && token.endsWith('"') && token.length >= 2 ? decodeQuotedPath(token) : token
  return decoded.replace(/^b\//, "")
}

function stripModifiers(line: string): string {
  let out = line.trimStart()
  while (LEADING_MODIFIERS.test(out)) out = out.replace(LEADING_MODIFIERS, "")
  return out
}

function sourceFamilyOf(path: string): Family | undefined {
  const family = familyOf(path)
  return family && family !== "markup" && family !== "css" ? family : undefined
}

function appendHunkLine(hunk: DiffHunk, raw: string, state: { oldLine: number; newLine: number }): void {
  if (raw.startsWith(String.raw`\ No newline`)) return
  if (raw.startsWith("-")) {
    hunk.oldLines.push({ baseLine: state.oldLine++, headLine: state.newLine, text: raw.slice(1), removed: true })
  } else if (raw.startsWith("+")) {
    hunk.newLines.push({ headLine: state.newLine++, text: raw.slice(1), added: true })
  } else if (raw.startsWith(" ") || raw === "") {
    const text = raw.slice(1)
    hunk.oldLines.push({ baseLine: state.oldLine++, headLine: state.newLine, text, removed: false })
    hunk.newLines.push({ headLine: state.newLine++, text, added: false })
  }
}

function openHunk(
  head: RegExpExecArray,
  file: string,
  state: { oldLine: number; newLine: number },
): DiffHunk | undefined {
  state.oldLine = Number(head[1])
  state.newLine = Number(head[2])
  const family = file ? sourceFamilyOf(file) : undefined
  return family ? { file, family, oldLines: [], newLines: [] } : undefined
}

function parseHunks(diffText: string): DiffHunk[] {
  const hunks: DiffHunk[] = []
  let file = ""
  let current: DiffHunk | undefined
  const state = { oldLine: 0, newLine: 0 }

  for (const raw of diffText.split("\n")) {
    if (raw.startsWith("+++ ")) {
      file = decodeDiffPath(raw)
      current = undefined
      continue
    }
    const head = HUNK_HEAD.exec(raw)
    if (head) {
      current = openHunk(head, file, state)
      if (current) hunks.push(current)
      continue
    }
    if (current) appendHunkLine(current, raw, state)
  }
  return hunks
}

const compact = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 140)
const normalized = (text: string) => text.replace(/\s+/g, " ").trim()

/** Normalizes a refusal block's `if` condition so re-indentation matches only when the new block still refuses. */
function refusalKey(block: string): string {
  const first = block.split("\n")[0]!.trim()
  const open = first.indexOf("(")
  if (open !== -1 && /^if\s*\(/.test(first)) {
    let depth = 0
    for (let i = open; i < first.length; i++) {
      if (first[i] === "(") depth++
      else if (first[i] === ")" && --depth === 0) return normalized(first.slice(0, i + 1))
    }
  }
  const stop = first.search(/[{:]/)
  return normalized(stop === -1 ? first : first.slice(0, stop))
}

function collectRemovedRefusals(hunk: DiffHunk, coveredBaseLines: Set<number>): RemovedCheck[] {
  // Pad by one space so `refusalAt` matches column-0 guards in diffs without altering relative indentation.
  const pad = (line: { text: string }) => (line.text ? ` ${line.text}` : "")
  const oldTexts = hunk.oldLines.map(pad)
  const newTexts = hunk.newLines.map(pad)
  const remainingNew = new Map<string, number>()
  for (let j = 0; j < newTexts.length; j++) {
    const block = refusalAt(newTexts, j)
    if (!block) continue
    const key = refusalKey(block)
    remainingNew.set(key, (remainingNew.get(key) ?? 0) + 1)
  }

  const touched: { index: number; span: number; block: string; key: string }[] = []
  for (let i = 0; i < hunk.oldLines.length; i++) {
    const block = refusalAt(oldTexts, i)
    if (!block) continue
    const span = block.split("\n").length
    const key = refusalKey(block)
    const hasRemoved = hunk.oldLines.slice(i, i + span).some((l) => l.removed)
    if (hasRemoved) touched.push({ index: i, span, block, key })
    else remainingNew.set(key, (remainingNew.get(key) ?? 0) - 1)
  }

  const out: RemovedCheck[] = []
  for (const { index, span, block, key } of touched) {
    const available = remainingNew.get(key) ?? 0
    if (available > 0) {
      remainingNew.set(key, available - 1)
      continue
    }
    for (let k = 0; k < span; k++) {
      const covered = hunk.oldLines[index + k]
      if (covered) coveredBaseLines.add(covered.baseLine)
    }
    const header = hunk.oldLines[index]!
    out.push({
      file: hunk.file,
      baseLine: header.baseLine,
      headLine: header.headLine,
      kind: "refusal",
      removed: compact(block),
    })
  }
  return out
}

function normalizeCallSlice(line: string, zones: Uint8Array, lineStart: number, from: number, to: number): string {
  let raw = ""
  for (let k = from; k <= to && k < line.length; k++) {
    if (zones[lineStart + k] !== COMMENT) raw += line[k]
  }
  return raw
    .replace(/\s+/g, " ")
    .replace(/\s*([(),.])\s*/g, "$1")
    .trim()
}

function closingParenOnLine(line: string, zones: Uint8Array, lineStart: number, openPos: number): number {
  let depth = 1
  for (let pos = openPos + 1; pos < line.length; pos++) {
    if (zones[lineStart + pos] !== CODE) continue
    if (line[pos] === "(") depth++
    else if (line[pos] === ")" && --depth === 0) return pos
  }
  return line.length - 1
}

function callsOnLine(line: string, zones: Uint8Array, lineStart: number): string[] {
  const found: string[] = []
  for (const m of line.matchAll(CHECK_CALL_START)) {
    const start = m.index
    if (zones[lineStart + start] !== CODE) continue
    if (DECL_BEFORE.test(line.slice(0, start))) continue
    const openPos = start + m[0].length - 1
    const endPos = closingParenOnLine(line, zones, lineStart, openPos)
    found.push(normalizeCallSlice(line, zones, lineStart, start, endPos))
  }
  return found
}

function lineOffsets(lines: readonly { text: string }[]): { full: string; offsets: number[] } {
  const offsets: number[] = []
  let pos = 0
  for (const entry of lines) {
    offsets.push(pos)
    pos += entry.text.length + 1
  }
  return { full: lines.map((l) => l.text).join("\n"), offsets }
}

function collectRemovedCheckCalls(hunk: DiffHunk, coveredBaseLines: Set<number>): RemovedCheck[] {
  const newBlock = lineOffsets(hunk.newLines)
  const newZones = lex(newBlock.full, hunk.family).zones
  const addedCalls = new Map<string, number>()
  for (const [i, entry] of hunk.newLines.entries()) {
    if (!entry.added) continue
    for (const call of callsOnLine(entry.text, newZones, newBlock.offsets[i]!)) {
      addedCalls.set(call, (addedCalls.get(call) ?? 0) + 1)
    }
  }

  const oldBlock = lineOffsets(hunk.oldLines)
  const oldZones = lex(oldBlock.full, hunk.family).zones
  const out: RemovedCheck[] = []
  for (const [i, entry] of hunk.oldLines.entries()) {
    if (!entry.removed || coveredBaseLines.has(entry.baseLine)) continue
    let reported = false
    for (const call of callsOnLine(entry.text, oldZones, oldBlock.offsets[i]!)) {
      const kept = addedCalls.get(call) ?? 0
      if (kept > 0) {
        addedCalls.set(call, kept - 1)
        continue
      }
      if (!reported) {
        reported = true
        out.push({
          file: hunk.file,
          baseLine: entry.baseLine,
          headLine: entry.headLine,
          kind: "check-call",
          removed: compact(entry.text),
        })
      }
    }
  }
  return out
}

interface ParsedParam {
  name: string
  type: string
}

function splitTopLevelCommas(raw: string): string[] {
  const parts: string[] = []
  let start = 0
  let depth = 0
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (ch === "(" || ch === "{" || ch === "[" || ch === "<") depth++
    else if ((ch === ")" || ch === "}" || ch === "]" || ch === ">") && depth > 0) depth--
    else if (ch === "," && depth === 0) {
      parts.push(raw.slice(start, i))
      start = i + 1
    }
  }
  parts.push(raw.slice(start))
  return parts
}

function parseParams(rawParams: string): ParsedParam[] {
  const out: ParsedParam[] = []
  for (const part of splitTopLevelCommas(rawParams)) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const withoutDefault = trimmed.split("=")[0]!.trim()
    const colon = withoutDefault.indexOf(":")
    const left = (colon === -1 ? withoutDefault : withoutDefault.slice(0, colon)).trim()
    const type = colon === -1 ? "" : withoutDefault.slice(colon + 1).trim()
    // Handles JS/TS/Python (`name: Type`), Go (`ctx context.Context`), and rest params (`...args`).
    const tokens = left.replace(/^\.{3}|^\*{1,2}/, "").split(/\s+/)
    const name = tokens[0]?.replace(/\?$/, "") ?? ""
    const inferredType = type || tokens.slice(1).join(" ")
    if (/^[A-Za-z_$]\w*$/.test(name)) out.push({ name, type: inferredType })
  }
  return out
}

interface SigLine {
  text: string
  baseLine?: number
  headLine: number
  changed: boolean
}

interface ReconstructedSig {
  fn: string
  params: ParsedParam[]
  baseLine: number
  headLine: number
  hasChanged: boolean
}

function matchSigStart(line: string): { fn: string; openCol: number; kind: "named" | "arrow" | "method" } | undefined {
  const trimmed = stripModifiers(line)
  const lead = line.length - trimmed.length
  const named = NAMED_DECL.exec(trimmed)
  if (named) return { fn: named[1]!, openCol: lead + named[0].length - 1, kind: "named" }
  const arrow = ARROW_DECL.exec(trimmed)
  if (arrow) return { fn: arrow[1]!, openCol: lead + arrow[0].length - 1, kind: "arrow" }
  const method = METHOD_DECL.exec(trimmed)
  if (method && !CONTROL_WORDS.has(method[1]!)) {
    return { fn: method[1]!, openCol: lead + method[0].length - 1, kind: "method" }
  }
  return undefined
}

function readParenSpan(
  lines: readonly SigLine[],
  startIdx: number,
  openCol: number,
): { paramsText: string; endIdx: number; tail: string } | undefined {
  const limit = Math.min(lines.length, startIdx + 25)
  const chunks: string[] = []
  let depth = 0
  for (let i = startIdx; i < limit; i++) {
    const row = lines[i]!.text
    const from = i === startIdx ? openCol : 0
    for (let c = from; c < row.length; c++) {
      if (row[c] === "(") depth++
      else if (row[c] === ")" && --depth === 0) {
        const piece = i === startIdx ? row.slice(openCol + 1, c) : row.slice(0, c)
        chunks.push(piece)
        return { paramsText: chunks.join(" "), endIdx: i, tail: row.slice(c + 1) }
      }
    }
    chunks.push(i === startIdx ? row.slice(openCol + 1) : row)
  }
  return undefined
}

function validSigTail(kind: "named" | "arrow" | "method", tail: string, nextLine: string | undefined): boolean {
  if (kind === "named") return true
  const trimmed = tail.trim()
  if (kind === "arrow") return trimmed.includes("=>")
  return /^(?:=>|\{|:[^{=]*(?:\{|=>))/.test(trimmed) || (trimmed === "" && Boolean(nextLine?.trim().startsWith("{")))
}

function extractSignatures(lines: readonly SigLine[]): ReconstructedSig[] {
  const out: ReconstructedSig[] = []
  for (let i = 0; i < lines.length; i++) {
    const head = matchSigStart(lines[i]!.text)
    if (!head) continue
    const span = readParenSpan(lines, i, head.openCol)
    if (!span || !validSigTail(head.kind, span.tail, lines[span.endIdx + 1]?.text)) continue
    const slice = lines.slice(i, span.endIdx + 1)
    const anchor = slice.find((l) => l.changed) ?? slice[0]!
    out.push({
      fn: head.fn,
      params: parseParams(span.paramsText),
      baseLine: anchor.baseLine ?? anchor.headLine,
      headLine: anchor.headLine,
      hasChanged: slice.some((l) => l.changed),
    })
  }
  return out
}

const isIdentityParam = (param: ParsedParam) => isIdentityParamName(param.name) || IDENTITY_TYPE.test(param.type)

function collectRemovedIdentityParams(hunk: DiffHunk): RemovedCheck[] {
  const newSigs = extractSignatures(hunk.newLines.map((l) => ({ ...l, changed: l.added })))
  const newByFn = new Map<string, Set<string>>()
  for (const sig of newSigs) {
    const names = newByFn.get(sig.fn) ?? new Set<string>()
    for (const param of sig.params) names.add(param.name.replace(/^_/, "").toLowerCase())
    newByFn.set(sig.fn, names)
  }

  const oldSigs = extractSignatures(hunk.oldLines.map((l) => ({ ...l, changed: l.removed })))
  const out: RemovedCheck[] = []
  for (const sig of oldSigs) {
    if (!sig.hasChanged) continue
    const kept = newByFn.get(sig.fn)
    if (!kept) continue
    for (const param of sig.params) {
      if (!isIdentityParam(param) || kept.has(param.name.replace(/^_/, "").toLowerCase())) continue
      out.push({
        file: hunk.file,
        baseLine: sig.baseLine,
        headLine: sig.headLine,
        kind: "identity-param",
        removed: `${sig.fn}(..., ${param.name})`,
      })
    }
  }
  return out
}

/** Lists refusals, check calls, and identity parameters removed in a unified diff without replacement. */
export function removedChecksIn(diffText: string): RemovedCheck[] {
  const found: RemovedCheck[] = []
  for (const hunk of parseHunks(diffText)) {
    const coveredBaseLines = new Set<number>()
    found.push(
      ...collectRemovedRefusals(hunk, coveredBaseLines),
      ...collectRemovedCheckCalls(hunk, coveredBaseLines),
      ...collectRemovedIdentityParams(hunk),
    )
  }
  return found
}

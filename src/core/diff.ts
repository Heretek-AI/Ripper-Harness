// Model-free analysis of unified diffs for removed refusals, check calls, and identity parameters (#16).
//
// A clean-up commit that deletes an unused `callCtx` parameter or strips an `if (...) throw` guard
// leaves code that looks spotless when read alone. Listing these removals from the diff hands the
// gatekeeper concrete questions to settle rather than guessing from clean-looking code.
import { CHECKS, IDENTITY_PARAM, IDENTITY_TYPE, refusalAt } from "./guards.ts"
import { familyOf } from "./lex.ts"

export type RemovedCheckKind = "refusal" | "check-call" | "identity-param"

export interface RemovedCheck {
  file: string
  baseLine: number
  headLine: number
  kind: RemovedCheckKind
  removed: string
}

interface HunkLine {
  baseLine: number
  headLine: number
  text: string
  removed: boolean
}

interface DiffHunk {
  file: string
  oldLines: HunkLine[]
  addedLines: { headLine: number; text: string }[]
}

const HUNK_HEAD = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/
const CHECK_CALLEE =
  /\b((?:assert|require|check|ensure|validate|verify|guard|must|authori[sz]e|deny|refuse|reject|forbid)\w*)\s*\(/i
const CONTROL_WORDS = new Set(["if", "for", "while", "switch", "catch", "return", "else", "with", "match"])

const SIG_PATTERNS = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|def|func|fn)\s+(?:\([^)]*\)\s*)?([A-Za-z_$]\w*)\s*\(([^)]*)\)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$]\w*)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*(?::[^=]+)?=>/,
  /^\s*(?:(?:public|private|protected|static|readonly|async)\s+)*([A-Za-z_$]\w*)\s*\(([^)]*)\)\s*(?::[^{=]+)?\{/,
]

function isSourcePath(path: string): boolean {
  const family = familyOf(path)
  return Boolean(family && family !== "markup" && family !== "css")
}

function appendHunkLine(hunk: DiffHunk, raw: string, state: { oldLine: number; newLine: number }): void {
  if (raw.startsWith("\\ No newline")) return
  if (raw.startsWith("-")) {
    hunk.oldLines.push({ baseLine: state.oldLine++, headLine: state.newLine, text: raw.slice(1), removed: true })
  } else if (raw.startsWith("+")) {
    hunk.addedLines.push({ headLine: state.newLine++, text: raw.slice(1) })
  } else if (raw.startsWith(" ") || raw === "") {
    hunk.oldLines.push({ baseLine: state.oldLine++, headLine: state.newLine++, text: raw.slice(1), removed: false })
  }
}

function parseHunks(diffText: string): DiffHunk[] {
  const hunks: DiffHunk[] = []
  let file = ""
  let current: DiffHunk | undefined
  const state = { oldLine: 0, newLine: 0 }

  for (const raw of diffText.split("\n")) {
    if (raw.startsWith("+++ ")) {
      const next = raw.slice(4).trim()
      file = next === "/dev/null" ? "" : next.replace(/^b\//, "")
      current = undefined
      continue
    }
    const head = HUNK_HEAD.exec(raw)
    if (head) {
      state.oldLine = Number(head[1])
      state.newLine = Number(head[2])
      current = file && isSourcePath(file) ? { file, oldLines: [], addedLines: [] } : undefined
      if (current) hunks.push(current)
      continue
    }
    if (current) appendHunkLine(current, raw, state)
  }
  return hunks
}

const compact = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 140)
const normalized = (text: string) => text.replace(/\s+/g, " ").trim()

function collectRemovedRefusals(hunk: DiffHunk, coveredBaseLines: Set<number>): RemovedCheck[] {
  const out: RemovedCheck[] = []
  const oldTexts = hunk.oldLines.map((l) => l.text)
  const addedNorms = new Set(hunk.addedLines.map((l) => normalized(l.text)))

  for (let i = 0; i < hunk.oldLines.length; i++) {
    const entry = hunk.oldLines[i]!
    if (!entry.removed) continue
    const block = refusalAt(oldTexts, i)
    if (!block) continue
    const firstLine = normalized(block.split("\n")[0]!)
    // Skip pure re-indentation or edits that keep the exact same guard condition in added lines.
    if (addedNorms.has(firstLine)) continue
    const span = block.split("\n").length
    for (let k = 0; k < span; k++) {
      const covered = hunk.oldLines[i + k]
      if (covered) coveredBaseLines.add(covered.baseLine)
    }
    out.push({
      file: hunk.file,
      baseLine: entry.baseLine,
      headLine: entry.headLine,
      kind: "refusal",
      removed: compact(block),
    })
  }
  return out
}

function collectRemovedCheckCalls(hunk: DiffHunk, coveredBaseLines: Set<number>): RemovedCheck[] {
  const out: RemovedCheck[] = []
  const addedText = hunk.addedLines.map((l) => l.text).join("\n")

  for (const entry of hunk.oldLines) {
    if (!entry.removed || coveredBaseLines.has(entry.baseLine) || !CHECKS.test(entry.text)) continue
    const callee = CHECK_CALLEE.exec(entry.text)?.[1]
    if (callee && new RegExp(`\\b${callee}\\s*\\(`).test(addedText)) continue
    out.push({
      file: hunk.file,
      baseLine: entry.baseLine,
      headLine: entry.headLine,
      kind: "check-call",
      removed: compact(entry.text),
    })
  }
  return out
}

interface ParsedParam {
  name: string
  type: string
}

function parseParams(rawParams: string): ParsedParam[] {
  const out: ParsedParam[] = []
  for (const part of rawParams.split(",")) {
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

function matchSignature(line: string): { fn: string; params: ParsedParam[] } | undefined {
  for (const pattern of SIG_PATTERNS) {
    const m = pattern.exec(line)
    if (!m) continue
    const fn = m[1]!
    if (CONTROL_WORDS.has(fn)) continue
    return { fn, params: parseParams(m[2] ?? "") }
  }
  return undefined
}

const isIdentityParam = (param: ParsedParam) => IDENTITY_PARAM.test(param.name) || IDENTITY_TYPE.test(param.type)

function indexAddedSignatures(addedLines: { text: string }[]): Map<string, Set<string>> {
  const byFn = new Map<string, Set<string>>()
  for (const line of addedLines) {
    const sig = matchSignature(line.text)
    if (!sig) continue
    const names = byFn.get(sig.fn) ?? new Set<string>()
    for (const param of sig.params) names.add(param.name.replace(/^_/, "").toLowerCase())
    byFn.set(sig.fn, names)
  }
  return byFn
}

function droppedParamsFor(
  file: string,
  entry: HunkLine,
  sig: { fn: string; params: ParsedParam[] },
  kept: ReadonlySet<string>,
): RemovedCheck[] {
  return sig.params
    .filter((param) => isIdentityParam(param) && !kept.has(param.name.replace(/^_/, "").toLowerCase()))
    .map((param) => ({
      file,
      baseLine: entry.baseLine,
      headLine: entry.headLine,
      kind: "identity-param",
      removed: `${sig.fn}(..., ${param.name})`,
    }))
}

function collectRemovedIdentityParams(hunk: DiffHunk): RemovedCheck[] {
  const addedByFn = indexAddedSignatures(hunk.addedLines)
  const out: RemovedCheck[] = []
  for (const entry of hunk.oldLines) {
    if (!entry.removed) continue
    const sig = matchSignature(entry.text)
    const kept = sig ? addedByFn.get(sig.fn) : undefined
    if (sig && kept) out.push(...droppedParamsFor(hunk.file, entry, sig, kept))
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

// Shared model-free definitions of refusals, check calls, and identity parameters (#16).
//
// Mutation planting (`mutate.ts`), entry-point inspection (`doors.ts`), and diff removal
// analysis (`diff.ts`) all share these rules so "what counts as a check" stays consistent.

const LEAVES = /^(?:throw|return|raise|panic|abort|exit|process\.exit|continue|break)\b/
/** Handing the work to another function is a turning, not a refusal. */
const TURNS = /^return (?:await )?(?!\w*(?:err|den|refus|reject|fail|forbid|invalid)\w*\()[\w.]+\(/i
const refuses = (statement: string) => LEAVES.test(statement) && !TURNS.test(statement)
/** A refusal longer than this does more than refuse. */
const REFUSAL_LINES = 8

const indentOf = (line: string) => /^[ \t]*/.exec(line)![0].length

/** A call by one of these names is a check, whether or not its result is used. */
export const CHECKS =
  /^\s*(?:await )?(?:\w+\.)*(?:assert|require|check|ensure|validate|verify|guard|must|authori[sz]e|deny|refuse|reject|forbid)\w*\(/i

const IDENTITY_EXACT = new Set([
  "ctx",
  "context",
  "auth",
  "req",
  "request",
  "user",
  "caller",
  "session",
  "actor",
  "principal",
  "tenant",
  "owner",
  "client",
  "subject",
  "member",
  "sender",
  "account",
  "perm",
  "permission",
  "permissions",
  "role",
  "token",
  "identity",
])

const IDENTITY_PREFIXES = new Set([...IDENTITY_EXACT, "call"])

const IDENTITY_SUFFIXES = new Set([
  "id",
  "ids",
  "ctx",
  "context",
  "info",
  "data",
  "state",
  "token",
  "role",
  "auth",
  "name",
  "key",
])

/** Whether a parameter name represents caller, session, permission, or tenant identity. */
export function isIdentityParamName(raw: string): boolean {
  const clean = raw.replace(/^_+/, "")
  if (!clean) return false
  const lower = clean.toLowerCase()
  if (IDENTITY_EXACT.has(lower)) return true
  const parts = clean
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split("_")
  return parts.length === 2 && IDENTITY_PREFIXES.has(parts[0]!) && IDENTITY_SUFFIXES.has(parts[1]!)
}

/** Type names that say who is asking or on whose behalf. */
export const IDENTITY_TYPE =
  /\b(?:Depends|Header|State|Extension|Principal|User|Caller|Session|Auth\w*|CallContext|CallCtx|Permission\w*|Identity|Actor|Tenant)\b/

/** Where something is refused: an `if` whose last act is to leave. */
export function* refusalsIn(text: string): Generator<{ index: number; text: string }> {
  const lines = text.split("\n")
  let index = 0
  for (const [i, line] of lines.entries()) {
    const refusal = refusalAt(lines, i)
    if (refusal) yield { index, text: refusal }
    index += line.length + 1
  }
}

function singleLineRefusal(trimmedOpen: string): boolean {
  const oneLine = /^ ?\(.*\) (\w.*)$/.exec(trimmedOpen)?.[1]
  if (oneLine) return refuses(oneLine)
  const brace = trimmedOpen.indexOf("{")
  if (brace === -1 || !trimmedOpen.endsWith("}")) return false
  const inner = trimmedOpen.slice(brace + 1, -1).trim()
  const stmt = inner.endsWith(";") ? inner.slice(0, -1).trim() : inner
  return Boolean(stmt && !/[{};]/.test(stmt) && refuses(stmt))
}

/** The refusal that starts on this line, whole. */
export function refusalAt(lines: string[], i: number): string | undefined {
  const line = lines[i]!
  const opening = /^[ \t]+if\b(.*)$/.exec(line)?.[1]
  if (opening === undefined) return undefined
  const trimmedOpen = opening.trimEnd()
  if (!/[{(,]$/.test(trimmedOpen)) return singleLineRefusal(trimmedOpen) ? line : undefined
  const braces = trimmedOpen.endsWith("{")
  if (!braces && !trimmedOpen.endsWith(":")) return undefined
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

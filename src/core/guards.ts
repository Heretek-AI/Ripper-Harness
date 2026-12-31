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

/** Parameter names that carry caller, session, permission, or tenant identity. */
export const IDENTITY_PARAM =
  /^_?(?:(?:call|auth|req(?:uest)?|user|caller|session|actor|principal|tenant|owner|client|subject|member|sender|account|perm(?:ission)?|role|token|identity)(?:_?(?:id|ids|ctx|context|info|data|state|token|role|auth|name|key))?|ctx|context|req|request)$/i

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

/** The refusal that starts on this line, whole. */
export function refusalAt(lines: string[], i: number): string | undefined {
  const line = lines[i]!
  const opening = /^[ \t]+if\b(.*)$/.exec(line)?.[1]
  if (opening === undefined) return undefined
  const oneLine = /^ ?\(.*\) (\w.*)$/.exec(opening)?.[1]
  if (oneLine && !/[{(,]$/.test(line)) return refuses(oneLine) ? line : undefined
  const braces = line.trimEnd().endsWith("{")
  if (!braces && !line.trimEnd().endsWith(":")) return undefined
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

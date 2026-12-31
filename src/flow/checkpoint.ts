// Sealed audit checkpoints, so a stopped audit can go on where it left off without paying twice.
//
// Checkpoints are bound to the exact tree fingerprint (`tree.print`) and HMAC-sealed with this
// machine's key, so edited, foreign, or stale checkpoints are refused before any seat opens.
import { mkdir, readdir, rename } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { SeatName, Settings } from "../config.ts"
import type { Lie } from "../core/docs.ts"
import { intact, seal } from "../core/seal.ts"
import type { Tree } from "../core/tree.ts"
import type { Bill, SeatEnd, SeatMetrics } from "../seats/run.ts"
import type { SaltSummary } from "./docket.ts"
import type { Duty } from "./duties.ts"
import type { Finding, Stage, StageTiming } from "./events.ts"

export interface ShiftRecord {
  key: string
  lotId: string
  end: SeatEnd
  planted: SaltSummary[]
}

export interface ErrandsSnapshot {
  errands: { seat: string; duties: Duty[] }[]
  left: number
}

export interface AuditCheckpoint {
  version: 1
  runId: string
  at: string
  /** Exact fingerprint of the repository when the audit started. */
  tree: string
  scope: string[]
  lotsLimit?: number
  diff?: string
  accusers: string[]
  settings: Pick<Settings, "salt" | "lot" | "orders" | "promises" | "doors">
  completedStages: Stage[]
  lies: Lie[]
  doneShifts: ShiftRecord[]
  doneConfronts: string[]
  oaths?: ErrandsSnapshot
  doors?: ErrandsSnapshot
  doneErrands: string[]
  doorSalt: Record<string, SaltSummary[]>
  findings: Finding[]
  bills: Partial<Record<SeatName, Bill>>
  seatMetrics: SeatMetrics[]
  stages: StageTiming[]
}

const RUN_ID = /^[A-Za-z0-9._-]+$/

export const checkpointPath = (root: string, runId: string) => join(root, ".ripper", "runs", runId, "checkpoint.json")

/** Finds the newest run directory that has a checkpoint on disk. */
export async function latestCheckpointId(root: string): Promise<string | undefined> {
  const dir = join(root, ".ripper", "runs")
  const runs = (await readdir(dir).catch(() => [])).sort().reverse()
  for (const runId of runs) if (await Bun.file(checkpointPath(root, runId)).exists()) return runId
  return undefined
}

/**
 * Loads and verifies a sealed checkpoint before resuming.
 * Refuses tampered, foreign, stale (changed tree), or incompatible-scope checkpoints.
 */
export async function loadCheckpoint(
  root: string,
  ref: string,
  tree: Tree,
  scope: string[],
  accusers: readonly string[],
  settings: Pick<Settings, "salt" | "lot" | "orders" | "promises" | "doors">,
  lotsLimit?: number,
  diff?: string,
): Promise<AuditCheckpoint> {
  const runId = ref === "latest" ? await latestCheckpointId(root) : ref
  if (!runId) throw new Error("No checkpoint was found in .ripper/runs to resume.")
  if (!RUN_ID.test(runId) || runId.includes("..")) throw new Error(`Invalid run ID "${ref}".`)
  const path = checkpointPath(root, runId)
  const file = Bun.file(path)
  if (!(await file.exists())) throw new Error(`No checkpoint exists for run "${runId}".`)
  let raw: unknown
  try {
    raw = await file.json()
  } catch {
    throw new Error(`Checkpoint ${path} is not valid JSON.`)
  }
  if (!raw || typeof raw !== "object" || !intact(raw as { seal?: unknown }))
    throw new Error("Checkpoint is not sealed by this machine or was edited, so it cannot be resumed.")
  const cp = raw as AuditCheckpoint
  if (cp.version !== 1) throw new Error(`Unsupported checkpoint version ${String(cp.version)}.`)
  if (cp.tree !== tree.print)
    throw new Error("The repository has changed since this checkpoint was written. Start a fresh audit instead.")
  if (JSON.stringify(cp.scope) !== JSON.stringify(scope))
    throw new Error("Scope differs from the checkpoint. Pass the same paths when resuming.")
  if (cp.lotsLimit !== lotsLimit)
    throw new Error("The --lots limit differs from the checkpoint. Pass the same --lots value when resuming.")
  if (diff !== undefined && cp.diff !== diff)
    throw new Error("The diff or --range differs from the checkpoint. Pass the same range or omit it when resuming.")
  if (JSON.stringify(cp.accusers) !== JSON.stringify([...accusers]))
    throw new Error("The --seats selection differs from the checkpoint. Pass the same --seats when resuming.")
  if (cp.settings.salt !== settings.salt || cp.settings.lot !== settings.lot)
    throw new Error("The salt or lot setting differs from the checkpoint. Keep them the same when resuming.")
  // Anything that was mid-trial when the previous attempt stopped goes back to accused so it is tried cleanly.
  const findings = cp.findings.map((f) => (f.state === "on-trial" ? { ...f, state: "accused" as const } : { ...f }))
  return { ...cp, findings }
}

/** Adds current session bills onto bills already recorded in an earlier attempt of the same audit. */
export function mergeBills(
  prior: Partial<Record<SeatName, Bill>>,
  current: ReadonlyMap<SeatName, Bill>,
): Partial<Record<SeatName, Bill>> {
  const out: Partial<Record<SeatName, Bill>> = {}
  for (const [role, bill] of Object.entries(prior) as [SeatName, Bill][]) out[role] = { ...bill }
  for (const [role, bill] of current) {
    const prev = out[role]
    if (!prev) out[role] = { ...bill }
    else {
      const effort = bill.effort ?? prev.effort
      out[role] = {
        model: bill.model,
        ...(effort && { effort }),
        turns: prev.turns + bill.turns,
        input: prev.input + bill.input,
        cached: prev.cached + bill.cached,
        output: prev.output + bill.output,
        ...((prev.cost !== undefined || bill.cost !== undefined) && {
          cost: (prev.cost ?? 0) + (bill.cost ?? 0),
        }),
      }
    }
  }
  return out
}

/** Serializes atomic sealed checkpoint writes so parallel seats never race on the file. */
export class CheckpointStore {
  private queue: Promise<void> = Promise.resolve()
  private readonly path: string
  constructor(
    root: string,
    readonly runId: string,
  ) {
    this.path = checkpointPath(root, runId)
  }

  save(snapshot: AuditCheckpoint): Promise<void> {
    // Deep-clone mutable arrays/objects at call time and never persist transient "on-trial" state.
    const clean: AuditCheckpoint = {
      ...snapshot,
      completedStages: [...snapshot.completedStages],
      lies: [...snapshot.lies],
      doneShifts: snapshot.doneShifts.map((s) => ({ ...s, planted: s.planted.map((p) => ({ ...p })) })),
      doneConfronts: [...snapshot.doneConfronts],
      ...(snapshot.oaths && {
        oaths: {
          left: snapshot.oaths.left,
          errands: snapshot.oaths.errands.map((e) => ({ seat: e.seat, duties: e.duties.map((d) => ({ ...d })) })),
        },
      }),
      ...(snapshot.doors && {
        doors: {
          left: snapshot.doors.left,
          errands: snapshot.doors.errands.map((e) => ({ seat: e.seat, duties: e.duties.map((d) => ({ ...d })) })),
        },
      }),
      doneErrands: [...snapshot.doneErrands],
      doorSalt: Object.fromEntries(Object.entries(snapshot.doorSalt).map(([k, v]) => [k, v.map((p) => ({ ...p }))])),
      findings: snapshot.findings.map((f) => (f.state === "on-trial" ? { ...f, state: "accused" } : { ...f })),
      bills: Object.fromEntries(Object.entries(snapshot.bills).map(([k, v]) => [k, { ...v }])),
      seatMetrics: [...snapshot.seatMetrics],
      stages: [...snapshot.stages],
    }
    const payload = JSON.stringify(seal(clean), null, 2)
    this.queue = this.queue.then(async () => {
      await mkdir(dirname(this.path), { recursive: true })
      const tmp = `${this.path}.tmp`
      await Bun.write(tmp, payload)
      await rename(tmp, this.path)
    })
    return this.queue
  }

  flush(): Promise<void> {
    return this.queue
  }
}

// The audit. Plain code decides every step; models only accuse.
//
//   two blind readers for every lot, and one who checks its comments
//   ->  seats that hold a list: what the project promises, and every way into it
//   ->  proof on the clean tree  ->  arbitration by a seat that saw none of it
//   ->  a verdict that counts only if the planted defects were found
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import type { SeatName, Settings } from "../config.ts"
import { crossExamine, type Lie } from "../core/docs.ts"
import { type Holding, Ledger } from "../core/ledger.ts"
import { cutLots } from "../core/lots.ts"
import type { DefectKind } from "../core/mutate.ts"
import { intact, seal } from "../core/seal.ts"
import { survey, type Tree } from "../core/tree.ts"
import type { Bill, SeatMetrics } from "../seats/run.ts"
import { arbitrate } from "./arbitrate.ts"
import { CheckpointStore, type ErrandsSnapshot, loadCheckpoint, mergeBills, type ShiftRecord } from "./checkpoint.ts"
import type { RunContext } from "./context.ts"
import { Docket, gradesOf, type SaltSummary } from "./docket.ts"
import {
  carryOut,
  type Duty,
  doorErrands,
  type Errands,
  oathErrands,
  restoreDoorDuties,
  restoreOathErrands,
  snapshotErrands,
} from "./duties.ts"
import { type Finding, PLANTED, type Reckoning, type Stage, type StageTiming, type Tried } from "./events.ts"
import { prosecute } from "./prosecute.ts"
import { confront, hunt } from "./readers.ts"

/** The seats that bring charges. Each can be left out, to see what the others find without it. */
export const ACCUSERS = ["hunter", "confronter", "oathbreaker", "gatekeeper"] as const
export type Accuser = (typeof ACCUSERS)[number]

export interface AuditOptions {
  scope?: string[]
  /** Read at most this many lots, riskiest first. */
  lots?: number
  seats?: readonly Accuser[]
  /** Run ID in .ripper/runs to continue from, or "latest". */
  resume?: string
}

export interface AuditReport {
  runId: string
  tree: string
  at: string
  /** Who sat where, with which model and effort, and what it cost. */
  seats: Partial<Record<SeatName, Bill>>
  settings: Pick<Settings, (typeof RECORDED)[number]> & { accusers: readonly Accuser[] }
  reckoning: Reckoning
  findings: Finding[]
  lies: Lie[]
  /** What was planted and whether it was seen. Printed so the grade can be checked. */
  salt: SaltSummary[]
  /** Every promise and every question at a door, with what the seats made of it. */
  duties: Duty[]
  /** Wall-clock time and seat-tail summary for each stage. */
  stages: StageTiming[]
  /** Per-seat latency, turns, and exhaustion counts for measuring slow seats. */
  seatMetrics: SeatMetrics[]
}

/** What two runs must have in common before their results can be compared. */
const RECORDED = [
  "tokens",
  "spend",
  "reserve",
  "parallel",
  "salt",
  "forewarn",
  "orders",
  "promises",
  "doors",
  "place",
  "lot",
] as const

/**
 * What each kind of stage leaves of the budget for those after it. The promise breakers and gatekeepers come after the
 * readers and notice more for the money, and a charge that nobody tries shows nothing.
 */
const KEPT = { reading: 0.55, lists: 0.3 }

const sharing = (ctx: RunContext, kept: number): RunContext =>
  kept > 0 ? { ...ctx, budget: ctx.budget.holdBack(kept) } : ctx

function buildStageTiming(stage: Stage, ms: number, own: SeatMetrics[]): StageTiming {
  const active = own
    .filter((s) => s.turns > 0)
    .map((s) => s.ms)
    .sort((a, b) => a - b)
  return {
    stage,
    ms,
    seats: active.length,
    exhausted: own.filter((s) => s.exhausted).length,
    maxSeatMs: active.at(-1) ?? 0,
    medianSeatMs: active.length === 0 ? 0 : active[Math.floor(active.length / 2)]!,
  }
}

function markCompleted(ctx: RunContext, completed: Set<Stage>, stage: Stage): void {
  if (!ctx.signal.aborted && !ctx.budget.gone) completed.add(stage)
}

interface DutyStageArgs {
  ctx: RunContext
  tree: Tree
  scope: string[]
  docket: Docket
  doneErrands: Set<string>
  doorSalt: Record<string, SaltSummary[]>
  saved: ErrandsSnapshot | undefined
  onSnapshot: (snap: ErrandsSnapshot) => Promise<void>
}

async function runOathsStage({
  ctx,
  tree,
  scope,
  docket,
  doneErrands,
  doorSalt,
  saved,
  onSnapshot,
}: DutyStageArgs): Promise<Errands> {
  ctx.emit({ type: "stage", stage: "oaths", note: "trying to break what the project promises" })
  const list = saved ? restoreOathErrands(saved) : await oathErrands(ctx, tree, scope)
  await onSnapshot(snapshotErrands(list))
  await carryOut(ctx, tree, list.errands, docket, {
    done: doneErrands,
    doorSalt,
    onDone: async (passKey) => {
      doneErrands.add(passKey)
      await onSnapshot(snapshotErrands(list))
    },
  })
  return list
}

async function runDoorsStage({
  ctx,
  tree,
  scope,
  docket,
  doneErrands,
  doorSalt,
  saved,
  onSnapshot,
}: DutyStageArgs): Promise<Errands> {
  ctx.emit({ type: "stage", stage: "doors", note: "asking at every way in who is let through" })
  const list = await doorErrands(ctx, tree, scope, ctx.settings.doors)
  if (saved) restoreDoorDuties(list, saved, doorSalt)
  await onSnapshot(snapshotErrands(list))
  await carryOut(ctx, tree, list.errands, docket, {
    done: doneErrands,
    doorSalt,
    onDone: async (passKey, salt) => {
      doneErrands.add(passKey)
      if (salt) doorSalt[salt.seat] = salt.records
      await onSnapshot(snapshotErrands(list))
    },
  })
  return list
}

export async function audit(ctx: RunContext, options: AuditOptions = {}): Promise<AuditReport> {
  const { emit, settings } = ctx
  const seated = options.seats ?? ACCUSERS
  const stages: StageTiming[] = []
  const timedStage = async <T>(stage: Stage, work: () => Promise<T>): Promise<T> => {
    const startMs = performance.now()
    const seatFrom = ctx.budget.seats.length
    const out = await work()
    stages.push(buildStageTiming(stage, Math.round(performance.now() - startMs), ctx.budget.seats.slice(seatFrom)))
    return out
  }

  const { tree, all, lots, scope } = await timedStage("survey", async () => {
    emit({ type: "stage", stage: "survey", note: "reading the tree" })
    const tree = await survey(ctx.root)
    const all = await cutLots(tree, options.scope, settings.lot)
    const lots = all.slice(0, options.lots ?? all.length)
    const scope = [...new Set(all.flatMap((lot) => lot.files.map((f) => f.path)))]
    return { tree, all, lots, scope }
  })

  const prior = options.resume
    ? await loadCheckpoint(ctx.root, options.resume, tree, scope, seated, settings, options.lots)
    : undefined
  const at = prior?.at ?? new Date().toISOString()
  const runId = prior?.runId ?? at.replace(/[:.]/g, "-")
  const store = new CheckpointStore(ctx.root, runId)
  const completedStages = new Set<Stage>(prior?.completedStages)
  const doneShifts = new Map<string, ShiftRecord>((prior?.doneShifts ?? []).map((s) => [s.key, s]))
  const doneConfronts = new Set<string>(prior?.doneConfronts)
  const doneErrands = new Set<string>(prior?.doneErrands)
  const doorSalt: Record<string, SaltSummary[]> = { ...prior?.doorSalt }
  const priorBills = prior?.bills ?? {}
  const priorSeatMetrics = prior?.seatMetrics ?? []
  if (prior?.stages.length) stages.unshift(...prior.stages)

  let oathsSnapshot: ErrandsSnapshot | undefined = prior?.oaths
  let doorsSnapshot: ErrandsSnapshot | undefined = prior?.doors
  const lies = await timedStage("docs", async () => {
    emit({ type: "stage", stage: "docs", note: "checking what the documents say" })
    const found = prior ? [...prior.lies] : await crossExamine(tree)
    emit({ type: "lies", lies: found })
    return found
  })

  const docket = new Docket(tree, emit, prior?.findings)
  let oaths: Errands = { errands: [], left: 0 }
  let doors: Errands = { errands: [], left: 0 }

  const persist = () =>
    store.save({
      version: 1,
      runId,
      at,
      tree: tree.print,
      scope,
      ...(options.lots !== undefined && { lotsLimit: options.lots }),
      accusers: [...seated],
      settings: pick(settings, ["salt", "lot", "orders", "promises", "doors"]),
      completedStages: [...completedStages],
      lies,
      doneShifts: [...doneShifts.values()],
      doneConfronts: [...doneConfronts],
      ...(oathsSnapshot && { oaths: oathsSnapshot }),
      ...(doorsSnapshot && { doors: doorsSnapshot }),
      doneErrands: [...doneErrands],
      doorSalt,
      findings: docket.findings,
      bills: mergeBills(priorBills, ctx.budget.bills),
      seatMetrics: [...priorSeatMetrics, ...ctx.budget.seats],
      stages,
    })

  if (prior) {
    emit({
      type: "note",
      tone: "plain",
      text: `Resuming run ${runId} (${docket.findings.length} recorded charges, ${doneShifts.size} finished shifts).`,
    })
  }

  const reading = sharing(ctx, KEPT.reading)
  const read = seated.includes("hunter")
    ? await timedStage("hunt", () =>
        hunt(reading, tree, lots, docket, {
          done: doneShifts,
          onDone: async (record) => {
            doneShifts.set(record.key, record)
            await persist()
          },
        }),
      )
    : 0
  markCompleted(reading, completedStages, "hunt")

  const unheard = seated.includes("confronter")
    ? await timedStage("confront", () =>
        confront(reading, tree, lots, docket, lies, {
          done: doneConfronts,
          onDone: async (lotId) => {
            doneConfronts.add(lotId)
            await persist()
          },
        }),
      )
    : 0
  markCompleted(reading, completedStages, "confront")

  const lists = sharing(ctx, KEPT.lists)

  if (seated.includes("oathbreaker")) {
    oaths = await timedStage("oaths", () =>
      runOathsStage({
        ctx: lists,
        tree,
        scope,
        docket,
        doneErrands,
        doorSalt,
        saved: oathsSnapshot,
        onSnapshot: async (snap) => {
          oathsSnapshot = snap
          await persist()
        },
      }),
    )
    markCompleted(lists, completedStages, "oaths")
  }

  if (seated.includes("gatekeeper")) {
    doors = await timedStage("doors", () =>
      runDoorsStage({
        ctx: lists,
        tree,
        scope,
        docket,
        doneErrands,
        doorSalt,
        saved: doorsSnapshot,
        onSnapshot: async (snap) => {
          doorsSnapshot = snap
          await persist()
        },
      }),
    )
    markCompleted(lists, completedStages, "doors")
  }

  const { findings } = docket
  await timedStage("prove", () => {
    // Keep a share of the budget back so arbitration still runs when proving hits its cap.
    return prosecute(sharing(ctx, settings.reserve), tree, findings, persist)
  })
  markCompleted(ctx, completedStages, "prove")

  await timedStage("arbitrate", () => arbitrate(ctx, tree, findings, persist))
  markCompleted(ctx, completedStages, "arbitrate")

  emit({ type: "stage", stage: "reckon", note: "grading the auditors" })
  const dutiesOf = ({ errands }: Errands) => errands.flatMap((errand) => errand.duties)
  const salt = docket.allSalt()
  const reckoning = reckon({
    findings,
    salt,
    lots: { read, total: all.length, unheard },
    promises: tried(dutiesOf(oaths), findings, oaths.left),
    doors: tried(dutiesOf(doors), findings, doors.left),
    absent: ACCUSERS.filter((seat) => !seated.includes(seat)),
    lies: lies.length,
  })
  await persist()
  await store.flush()
  const report: AuditReport = {
    runId,
    tree: tree.print,
    at,
    seats: mergeBills(priorBills, ctx.budget.bills),
    settings: { ...pick(settings, RECORDED), accusers: seated },
    reckoning,
    findings,
    lies,
    salt,
    duties: [...dutiesOf(oaths), ...dutiesOf(doors)],
    stages,
    seatMetrics: [...priorSeatMetrics, ...ctx.budget.seats],
  }
  for (const holding of await save(tree, report)) emit({ type: "holding", holding, aside: true })
  emit({ type: "reckoning", reckoning })
  return report
}

const pick = <T extends object, K extends keyof T>(from: T, keys: readonly K[]): Pick<T, K> =>
  Object.fromEntries(keys.filter((key) => key in from).map((key) => [key, from[key]])) as Pick<T, K>

const stands = ({ state }: Finding) => state === "proven" || state === "disputed"

/** Counts promises, or doors with all of their questions. */
function tried(duties: Duty[], findings: Finding[], left: number): Tried {
  const items = [...Map.groupBy(duties, (d) => `${d.file}:${d.line} ${d.kind === "door" ? d.under : d.text}`).values()]
  const found = new Map(findings.map((f) => [f.id, f]))
  const broken = ({ finding }: Duty) => {
    const own = finding === undefined ? undefined : found.get(finding)
    const first = own?.sameAs === undefined ? own : found.get(own.sameAs)
    return first !== undefined && stands(first)
  }
  return {
    total: items.length,
    settled: items.filter((own) => own.every((duty) => duty.ruling !== "open")).length,
    broken: items.filter((own) => own.some(broken)).length,
    left,
  }
}

/** Silence counts as evidence only from auditors that found at least this share of the planted defects. */
const SIGHTED = 0.5

interface Evidence {
  findings: Finding[]
  salt: { kind: DefectKind; caught: boolean }[]
  /** `unheard` have comments to check, and nobody finished doing so. */
  lots: { read: number; total: number; unheard: number }
  promises: Tried
  doors: Tried
  /** Seats that were left out of this run. */
  absent: Accuser[]
  lies: number
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export function reckon({ findings, salt, lots, promises, doors, absent, lies }: Evidence): Reckoning {
  const of = (state: Finding["state"]) => findings.filter((f) => f.state === state && !f.aside).length
  const proven = of("proven")
  const disputed = of("disputed")
  const untried = of("accused") + of("on-trial")
  const aside = findings.filter((f) => f.aside).length
  const caught = salt.filter((s) => s.caught).length
  const grades = gradesOf(salt)
  const base = {
    proven,
    disputed,
    planted: salt.length,
    caught,
    grades,
    lotsRead: lots.read,
    lotsTotal: lots.total,
    promises,
    doors,
    aside,
    lies,
  }

  const perKind = grades.map((g) => `${g.caught} of ${g.planted} ${PLANTED[g.kind]}`).join(", ")
  const byKind = perKind && ` (${perKind})`
  const share = `The readers found ${caught} of ${salt.length} planted defects${byKind}, and ${lots.read} of ${lots.total} lots were read by someone who found at least one.`
  const lists = [listed(promises, "promise"), listed(doors, "door")].filter(Boolean).join(" ")
  const deliberate =
    disputed > 0 ? `${disputed} more behaved as charged, but the arbiter calls it deliberate. You decide.` : ""
  const open = untried > 0 ? `${count(untried, "accusation")} never went to trial.` : ""
  const were = aside === 1 ? "was" : "were"
  const spared = aside > 0 ? `${count(aside, "accusation")} ${were} set aside where enough was shown already.` : ""
  const missing =
    absent.length > 0 ? `This run had no ${absent.join(" and no ")}, so nobody looked for what they look for.` : ""
  const words = (...parts: string[]) => parts.filter(Boolean).join(" ")

  if (proven + disputed > 0) {
    const verdict = `${count(proven, "defect")} proven by running the code.`
    return { ...base, verdict: "guilty", because: words(verdict, deliberate, open, spared, missing, lists, share) }
  }
  const blind = (why: string): Reckoning => ({ ...base, verdict: "blind", because: words(why, lists, share) })
  if (open) return blind(open)
  if (missing) return blind(missing)
  if (lots.unheard > 0)
    return blind(`Nobody finished checking what the comments say about ${lots.unheard} of ${lots.total} lots.`)
  const unasked = [
    promises.total === 0 && promises.left > 0 && "promises",
    doors.total === 0 && doors.left > 0 && "doors",
  ].filter(Boolean)
  if (unasked.length > 0) return blind(`The settings left out all ${unasked.join(" and all ")}.`)
  if (promises.settled < promises.total || doors.settled < doors.total) return blind("A list was not finished.")
  if (salt.length === 0)
    return {
      ...base,
      verdict: "blind",
      because: "No defect could be planted here, so nothing shows that a reader would have noticed one.",
    }
  // Lines that are wrong and checks that are gone take a different eye, and being good at one must not hide the other.
  const eyes = [grades.filter((g) => g.kind !== "unchecked"), grades.filter((g) => g.kind === "unchecked")]
  const sum = (own: typeof grades, what: "planted" | "caught") => own.reduce((total, g) => total + g[what], 0)
  const dim = eyes.some((own) => sum(own, "caught") < sum(own, "planted") * SIGHTED)
  if (dim || lots.read < lots.total) return blind("Nothing was proven, and that means little.")
  return { ...base, verdict: "clean", because: words("Nothing was proven.", lists, share) }
}

function listed({ total, settled, broken, left }: Tried, one: string): string {
  if (total === 0) return ""
  const open = settled < total ? ` ${total - settled} got no answer.` : ""
  const over = left > 0 ? ` ${left} more were left out, because of the limit on ${one}s.` : ""
  return `Of ${count(total, one)}, ${broken} turned out broken.${open}${over}`
}

/** Findings are kept as their repros, so a later session can ask the code again instead of trusting a report. */
async function save(tree: Tree, report: AuditReport): Promise<Holding[]> {
  await Bun.write(
    join(tree.root, ".ripper", "runs", report.runId, "report.json"),
    JSON.stringify(seal(report), null, 2),
  )
  const ledger = await Ledger.open(tree.root)
  for (const { state, accusation: a, receipt } of report.findings) {
    if ((state !== "proven" && state !== "disputed") || !receipt || !a.repro) continue
    const claim = await ledger.record({
      question: `Is this still wrong in ${a.file}: ${a.title}?`,
      deps: [a.file],
      probe: { command: a.repro.command, files: a.repro.files, expect: a.repro.bug },
      by: "audit",
    })
    await ledger.witness(claim, tree, receipt, "the auditor's cure")
  }
  return ledger.holdings(tree)
}

/** The report of the latest audit this machine ran here. Edited or foreign reports are not returned. */
export async function lastReport(root: string): Promise<AuditReport | undefined> {
  const dir = join(root, ".ripper", "runs")
  const runs = (await readdir(dir).catch(() => [])).sort().reverse()
  for (const run of runs) {
    const report = await Bun.file(join(dir, run, "report.json"))
      .json()
      .catch(() => undefined)
    if (report && intact(report)) return report
  }
  return undefined
}

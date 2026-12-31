// The seats that go through the code line by line: two blind readers for each lot, and one who checks its comments.
import { inBatches } from "../core/bench.ts"
import type { Lie } from "../core/docs.ts"
import type { Lot, Part } from "../core/lots.ts"
import { PRODUCT, pathsOf, type Tree } from "../core/tree.ts"
import { CONFRONTER, hunter, LENSES } from "../seats/prompts.ts"
import { runSeat, type SeatEnd } from "../seats/run.ts"
import { accuse, Eyes, list, look, rest, run, search } from "../seats/tools.ts"
import type { ShiftRecord } from "./checkpoint.ts"
import { commentsIn, numbered, settle } from "./confront.ts"
import { blindBench, decrees, type RunContext } from "./context.ts"
import type { Docket, SaltSummary } from "./docket.ts"
import { type Bed, type Planted, plant } from "./plant.ts"

const MAX_ACCUSATIONS = 10

type Lens = keyof typeof LENSES

export interface HuntCheckpoint {
  done: ReadonlyMap<string, ShiftRecord>
  onDone: (record: ShiftRecord) => Promise<void>
}

export interface ConfrontCheckpoint {
  done: ReadonlySet<string>
  onDone: (lotId: string) => Promise<void>
}

/** One reader's turn at one lot. Each gets planted defects of its own, so one reader's cannot hide a real defect from the other. */
interface Shift {
  key: string
  lot: Lot
  lens: Lens
  planted: Planted[]
  /** Present when this shift was restored from a sealed checkpoint and must not run again. */
  restored?: SaltSummary[]
  end?: SeatEnd
}

const saltOf = (shift: Shift): readonly Pick<SaltSummary, "file" | "line" | "caught">[] =>
  shift.restored ?? shift.planted

/** Has every lot read twice, blind. Returns how many were read by somebody who was demonstrably awake. */
export async function hunt(
  ctx: RunContext,
  tree: Tree,
  lots: Lot[],
  docket: Docket,
  checkpoint?: HuntCheckpoint,
): Promise<number> {
  const { emit, settings } = ctx
  const code = pathsOf(tree, ...PRODUCT)
  const decreed = await decrees(ctx.root)
  const shifts: Shift[] = []
  emit({ type: "lots", lots })
  emit({ type: "stage", stage: "hunt", note: `${lots.length} lots, two blind readers each` })
  const enlist = async (lot: Lot, lens: Lens, attempt = ""): Promise<Shift> => {
    const key = attempt ? `${lot.id}:${lens}:${attempt}` : `${lot.id}:${lens}`
    const saved = checkpoint?.done.get(key)
    if (saved) {
      docket.restoreSalt(saved.planted)
      const shift: Shift = { key, lot, lens, planted: [], restored: saved.planted, end: saved.end }
      shifts.push(shift)
      return shift
    }
    const seed = `${tree.print}${lens}${attempt}${lot.id}`
    const sibling = shifts.filter((s) => s.lot.id === lot.id && s.lens !== lens).flatMap((s) => saltOf(s))
    const shift: Shift = {
      key,
      lot,
      lens,
      planted: await plant(ctx.root, bedsOf(lot), settings.salt, seed, undefined, sibling),
    }
    docket.sow(shift.planted)
    shifts.push(shift)
    return shift
  }
  const read = async (shift: Shift): Promise<void> => {
    if (shift.restored !== undefined || ctx.signal.aborted || ctx.budget.gone) return
    const { lot, lens, planted } = shift
    const bench = await blindBench(ctx, tree, { planted })
    const eyes = new Eyes((path, from, to) => emit({ type: "read", path, from, to }))
    const seat = `${lot.id} ${lens}`
    try {
      shift.end = await runSeat({
        seat,
        role: "hunter",
        model: ctx.model("hunter"),
        system: hunter(lens, settings.forewarn && planted.length > 0),
        brief: `Your lot, ${lot.lines} lines:\n${filesOf(lot)}\n\nThe rest of the repository is here to read, and a defect that you meet there counts as well.${decreed}`,
        tools: [
          look(bench, eyes),
          search(bench, code),
          list(code),
          run(bench),
          accuse(docket.hear({ seat, role: "hunter", most: MAX_ACCUSATIONS, planted })),
          rest("Close your case. Refused until you have looked at all of your lot.", () => {
            const unread = eyes.unread(lot.files)
            return unread.length > 0
              ? `You have not read: ${unread.map(placeOf).join(", ")}. Look at all of it first.`
              : undefined
          }),
        ],
        budget: ctx.budget,
        signal: ctx.signal,
        emit,
      })
      // Whoever ran out of turns after reading the whole lot has read it. The planted defects say whether he was awake.
      if (shift.end === "spent" && eyes.unread(lot.files).length === 0) shift.end = "closed"
      if (shift.end === "closed" || (!ctx.signal.aborted && !ctx.budget.gone && shift.end && shift.end !== "failed")) {
        await checkpoint?.onDone({
          key: shift.key,
          lotId: lot.id,
          end: shift.end,
          planted: planted.map(({ kind, file, line, change, caught }) => ({ kind, file, line, change, caught })),
        })
      }
    } finally {
      await bench.dispose()
    }
  }

  for (const lot of lots) for (const lens of Object.keys(LENSES) as Lens[]) await enlist(lot, lens)
  let done = 0
  await inBatches([...shifts], settings.parallel, async (shift) => {
    await read(shift)
    emit({ type: "progress", done: ++done, total: shifts.length, what: "blind readings" })
  })
  const asleep = shifts.filter((s) => s.end && saltOf(s).length > 0 && saltOf(s).every((d) => !d.caught))
  await inBatches(asleep, settings.parallel, async ({ lot, lens }) => {
    const retry = await enlist(lot, lens, "again")
    if (retry.restored !== undefined) return
    emit({
      type: "note",
      tone: "warn",
      text: `${lot.id} ${lens} missed every defect planted in its copy. Sending a fresh reader.`,
    })
    await read(retry)
  })
  const salted = new Set(shifts.filter((s) => saltOf(s).length > 0).map((s) => s.lot.id))
  const awake = shifts.filter((s) => s.end === "closed" && (!salted.has(s.lot.id) || saltOf(s).some((d) => d.caught)))
  return new Set(awake.map((s) => s.lot.id)).size
}

/** Has the comments of every lot checked against its code. Returns how many lots have comments that nobody finished checking. */
export async function confront(
  ctx: RunContext,
  tree: Tree,
  lots: Lot[],
  docket: Docket,
  lies: Lie[],
  checkpoint?: ConfrontCheckpoint,
): Promise<number> {
  const { emit } = ctx
  const code = pathsOf(tree, ...PRODUCT)
  emit({ type: "stage", stage: "confront", note: "putting the comments on trial" })
  let unheard = 0
  await inBatches(lots, ctx.settings.parallel, async (lot) => {
    const statements = await commentsIn(ctx.root, lot)
    if (statements.length === 0 || checkpoint?.done.has(lot.id)) return
    unheard++
    if (ctx.signal.aborted || ctx.budget.gone) return
    const bench = await blindBench(ctx, tree)
    const seat = `${lot.id} confronter`
    try {
      const end = await runSeat({
        seat,
        role: "confronter",
        model: ctx.model("confronter"),
        system: CONFRONTER,
        brief: `Files:\n${filesOf(lot)}\n\nStatements:\n${numbered(statements)}`,
        tools: [
          look(bench),
          search(bench, code),
          list(code),
          run(bench),
          settle(statements, lies, emit),
          accuse(docket.hear({ seat, role: "confronter", most: statements.length })),
          rest("Close your case when you have checked every statement.", () => undefined),
        ],
        budget: ctx.budget,
        signal: ctx.signal,
        emit,
      })
      if (end === "closed") {
        unheard--
        await checkpoint?.onDone(lot.id)
      }
    } finally {
      await bench.dispose()
    }
  })
  return unheard
}

/** One bed for each file, because a defect is planted in a whole file at a time. */
const bedsOf = (lot: Lot): Bed[] =>
  [...Map.groupBy(lot.files, (part) => part.path)].map(([path, parts]) => ({
    path,
    lines: parts.map(({ from, lines }) => [from, from + lines - 1]),
  }))

const filesOf = (lot: Lot) => lot.files.map((f) => `- ${placeOf(f)}`).join("\n")

const placeOf = ({ path, from, lines, whole }: Part): string =>
  whole ? `${path} (${lines} lines)` : `${path}, lines ${from}-${from + lines - 1} (${lines} lines)`

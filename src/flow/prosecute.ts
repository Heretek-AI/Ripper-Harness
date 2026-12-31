// Turns charges into proven defects, or throws them out.
//
// Whoever read the code only says what is wrong. Showing it takes many turns, mostly to find a way in from
// the outside, and a reader who has to do both stops reading. So each charge goes to a seat of its own.
// That seat may be wrong as well: only `prove` in core/proof.ts decides.
import { join } from "node:path"
import { Bench, inBatches } from "../core/bench.ts"
import { fire, saidOnly, shown, timed } from "../core/probe.ts"
import { type Accusation, applyCure, prove, type Raise, stillHolds, type Verdict } from "../core/proof.ts"
import { PRODUCT, pathsOf, type Tree } from "../core/tree.ts"
import { PROSECUTOR } from "../seats/prompts.ts"
import { runSeat, type SeatTool, text } from "../seats/run.ts"
import { look, prove as proveTool, run, search } from "../seats/tools.ts"
import { inOrder, placesOf } from "./calendar.ts"
import { blindBench, ground, type RunContext } from "./context.ts"
import type { Finding } from "./events.ts"

export async function prosecute(
  ctx: RunContext,
  tree: Tree,
  findings: Finding[],
  onStep?: () => Promise<void>,
): Promise<void> {
  const { emit, settings } = ctx
  emit({ type: "stage", stage: "prove", note: `${findings.length} accusations have to be shown by running the code` })
  if (findings.length === 0) return
  const paths = tree.files.map((f) => f.path)
  const raise: Raise = (rewrite) => Bench.raise({ ...ground(ctx), paths, ...(rewrite && { rewrite }) })
  const places = placesOf(findings)
  const placeOf = new Map(places.flatMap((place) => place.map((finding) => [finding, place] as const)))
  /** One at a time, or two that say the same could each be taken for the copy of the other. */
  let comparing: Promise<void> = Promise.resolve()
  const settled = (f: Finding) => f.state !== "accused" || f.aside === true
  let done = findings.filter(settled).length
  /** False when the charge should wait until all others had their turn. */
  const hold = async (finding: Finding, last: boolean): Promise<boolean> => {
    if (ctx.signal.aborted || ctx.budget.gone) return true
    const standing = placeOf.get(finding)!.filter((f) => f.state === "proven" || f.state === "disputed")
    if (standing.length >= settings.place) {
      finding.aside = true
      finding.reason = `Set aside: ${standing.length} defects are already shown in the same lines.`
      return true
    }
    const known = provenIn(findings, finding)
    const same = known.find((earlier) => sameCure(earlier, finding))
    if (same) {
      fold(finding, same)
      return true
    }
    // Most of these turn out to be repeats, but not all, so they are tried last and not thrown out.
    if (
      !last &&
      (await firstOf(standing, settings.parallel, (one) => unlessStopped(ctx, () => cures(finding, one, raise))))
    )
      return false
    finding.state = "on-trial"
    emit({ type: "finding", finding })
    if (!(await tryOne(ctx, tree, finding, known[0], raise))) return true
    comparing = comparing.then(async () => {
      const near = provenIn(findings, finding).filter((one) => apart(one, finding) <= NEAR)
      const twin = await firstOf(near, settings.parallel, (one) =>
        unlessStopped(ctx, async () => (await cures(one, finding, raise)) && (await cures(finding, one, raise))),
      )
      if (twin) fold(finding, twin)
      else finding.state = "proven"
    })
    await comparing
    return true
  }
  const waiting: Finding[] = []
  const take = (queue: Finding[], last: boolean) =>
    inBatches(queue, settings.parallel, async (finding) => {
      if (settled(finding)) return
      if (!(await hold(finding, last))) {
        waiting.push(finding)
        return
      }
      emit({ type: "finding", finding })
      if (settled(finding)) {
        emit({ type: "progress", done: ++done, total: findings.length, what: "trials" })
        if (!ctx.signal.aborted) await onStep?.()
      }
    })
  await take(await inOrder(tree, places, settings.lot), false)
  await take(waiting, true)
  await askAgain(ctx, findings, raise)
  if (!ctx.signal.aborted) await onStep?.()
}

/** A proof stands without what comes after it, so being told to stop costs only that. */
async function unlessStopped(ctx: RunContext, ask: () => Promise<boolean>): Promise<boolean> {
  try {
    return await ask()
  } catch (error) {
    if (ctx.signal.aborted) return false
    throw error
  }
}

/**
 * Asks the proofs that look at a clock once more, one at a time. They were made while many commands ran at once, and
 * then everything takes long.
 */
async function askAgain(ctx: RunContext, findings: Finding[], raise: Raise): Promise<void> {
  const asked = findings.filter((f) => f.state === "proven" && timed(f.accusation.repro!))
  for (const finding of asked) {
    if (await unlessStopped(ctx, () => stillHolds(finding.accusation as Accusation, raise))) continue
    if (ctx.signal.aborted) return
    finding.state = "dismissed"
    finding.ruling = "flaky"
    finding.reason = "It measures time, and gave another answer when nothing else was running."
    ctx.emit({ type: "finding", finding })
    // Whatever was taken for a copy of it has to stand on its own now.
    for (const copy of findings.filter((f) => f.sameAs === finding.id)) {
      copy.sameAs = undefined
      copy.reason = undefined
      copy.state = copy.accusation.repro ? "proven" : "accused"
      if (copy.accusation.repro && timed(copy.accusation.repro)) asked.push(copy)
      ctx.emit({ type: "finding", finding: copy })
    }
  }
}

/** Defects further apart than this many lines are never taken for one. */
const NEAR = 40

const apart = ({ accusation: { lines: a } }: Finding, { accusation: { lines: b } }: Finding): number =>
  Math.max(0, a[0] - b[1], b[0] - a[1])

/** Proven findings in the same file, the closest first. */
const provenIn = (findings: Finding[], { accusation: { file, lines } }: Finding): Finding[] =>
  findings
    .filter((f) => f.state === "proven" && f.accusation.file === file)
    .sort((a, b) => Math.abs(a.accusation.lines[0] - lines[0]) - Math.abs(b.accusation.lines[0] - lines[0]))

const sameCure = ({ accusation: { cure: a } }: Finding, { accusation: { cure: b } }: Finding): boolean =>
  a.start === b.start && a.end === b.end && a.text.trimEnd() === b.text.trimEnd()

/**
 * Whether the cure of one also satisfies the repro of the other. When that holds both ways they are one defect,
 * reported twice. One way is not enough: a cure that refuses everybody mends whatever was behind that door.
 */
async function cures({ accusation: { file, cure } }: Finding, { accusation }: Finding, raise: Raise): Promise<boolean> {
  const repro = accusation.repro!
  const echo = await fire(repro, () => raise((path, body) => (path === file ? applyCure(body, cure) : body)))
  return saidOnly(echo, repro.fixed, repro.bug)
}

function fold(finding: Finding, into: Finding): void {
  finding.state = "dismissed"
  finding.sameAs = into.id
  finding.reason = `Same defect as ${into.id}: curing either cures the other.`
}

/** The first that holds, asking several at once. Every question runs a repro, and there can be thousands. */
async function firstOf<T>(items: T[], atOnce: number, holds: (item: T) => Promise<boolean>): Promise<T | undefined> {
  const held = new Set<T>()
  await inBatches(items, atOnce, async (item) => {
    if (held.size === 0 && (await holds(item))) held.add(item)
  })
  return items.find((item) => held.has(item))
}

/** Has one charge shown or dropped. True when it was shown. */
async function tryOne(
  ctx: RunContext,
  tree: Tree,
  finding: Finding,
  example: Finding | undefined,
  raise: Raise,
): Promise<boolean> {
  const charge = finding.accusation
  const original = await Bun.file(join(ctx.root, charge.file))
    .text()
    .catch(() => undefined)
  let verdict: Verdict | undefined
  let dropped: string | undefined
  const drop: SeatTool = {
    name: "drop",
    description: "Give the charge up, because the code is right or nobody could reach the state it needs.",
    schema: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"] },
    brief: (i) => (typeof i.reason === "string" ? i.reason.slice(0, 160) : ""),
    async run(input) {
      dropped = text(input, "reason")
      return { content: "Dropped.", ends: true }
    },
  }
  const bench = await blindBench(ctx, tree)
  try {
    await runSeat({
      seat: `prosecutor ${finding.id}`,
      role: "prosecutor",
      model: ctx.model("prosecutor"),
      system: PROSECUTOR,
      brief: [
        `The charge: ${charge.title}`,
        `Where: ${charge.file}:${charge.lines.join("-")}\n${charge.excerpt}`,
        `Why: ${charge.why}`,
        `The cure replaces lines ${charge.cure.start}-${charge.cure.end} with:\n${charge.cure.text}`,
        ...(example?.accusation.repro
          ? [
              `This repro was written for another charge. The harness has run it, so it shows one way to reach ${charge.file} from outside:\n${example.accusation.repro.command}`,
              ...example.accusation.repro.files.map((f) => `${f.path}:\n${f.content}`),
            ]
          : []),
      ].join("\n\n"),
      tools: [
        look(bench),
        search(bench, pathsOf(tree, ...PRODUCT)),
        run(bench),
        proveTool(async (repro, cure) => {
          const accusation = { ...charge, repro, ...(cure && { cure }) }
          verdict = await prove(accusation, original, raise)
          if (verdict.ruling === "proven") {
            finding.accusation = accusation
            return { content: "Proven.", ends: true }
          }
          const last = verdict.receipts.at(-1)
          const seen = last ? `\nThe last run: ${shown(last)}` : ""
          return { content: verdict.reason + seen, failed: true }
        }),
        drop,
      ],
      budget: ctx.budget,
      signal: ctx.signal,
      emit: ctx.emit,
      maxTurns: 30,
    })
  } finally {
    await bench.dispose()
  }
  // Nobody tried it and nobody dropped it, so it is still open, and the verdict has to say so.
  if (!verdict && !dropped) {
    finding.state = "accused"
    return false
  }
  const upheld = verdict?.ruling === "proven"
  if (!upheld) finding.state = "dismissed"
  finding.reason = dropped ? `Dropped: ${dropped}` : verdict!.reason
  if (verdict) finding.ruling = verdict.ruling
  if (verdict?.receipts[0]) finding.receipt = verdict.receipts[0]
  return upheld
}

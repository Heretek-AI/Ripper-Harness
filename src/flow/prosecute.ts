// Turns charges into proven defects, or throws them out.
//
// Whoever read the code only says what is wrong. Showing it takes many turns, mostly to find a way in from
// the outside, and a reader who has to do both stops reading. So each charge goes to a seat of its own.
// That seat may be wrong as well: only `prove` in core/proof.ts decides.
import { join } from "node:path"
import { Bench, inBatches } from "../core/bench.ts"
import { fire, saidOnly, shown } from "../core/probe.ts"
import { applyCure, prove, type Raise, type Verdict } from "../core/proof.ts"
import { pathsOf, type Tree } from "../core/tree.ts"
import { PROSECUTOR } from "../seats/prompts.ts"
import { runSeat, type SeatTool, text } from "../seats/run.ts"
import { look, prove as proveTool, run, search } from "../seats/tools.ts"
import { blindBench, ground, type RunContext } from "./context.ts"
import type { Finding } from "./events.ts"

export async function prosecute(ctx: RunContext, tree: Tree, findings: Finding[]): Promise<void> {
  const { emit } = ctx
  emit({ type: "stage", stage: "prove", note: `${findings.length} accusations have to be shown by running the code` })
  const paths = tree.files.map((f) => f.path)
  const raise: Raise = (rewrite) => Bench.raise({ ...ground(ctx), paths, ...(rewrite && { rewrite }) })
  let done = 0
  await inBatches(findings, ctx.settings.parallel, async (finding) => {
    if (ctx.signal.aborted || ctx.budget.gone) return
    finding.state = "on-trial"
    emit({ type: "finding", finding })
    const known = provenIn(findings, finding)
    // Only the same cure settles it without a trial. This cure passing an earlier repro would not: it may mend more.
    const same = known.find((earlier) => sameCure(earlier, finding))
    if (same) fold(finding, same)
    else await tryOne(ctx, tree, finding, known[0], raise)
    emit({ type: "finding", finding })
    emit({ type: "progress", done: ++done, total: findings.length, what: "trials" })
  })
  // With a repro of its own, each can be asked whether an earlier cure already mends it.
  const proven = findings.filter((f) => f.state === "proven")
  for (const [i, later] of proven.entries()) {
    emit({ type: "progress", done: i, total: proven.length, what: "proven defects compared" })
    const earlier = provenIn(proven.slice(0, i), later)
    const same = await firstOf(earlier, ctx.settings.parallel, (one) => cures(one, later, raise))
    if (!same) continue
    fold(later, same)
    emit({ type: "finding", finding: later })
  }
}

/** Proven findings in the same file, the closest first. */
const provenIn = (findings: Finding[], { accusation: { file, lines } }: Finding): Finding[] =>
  findings
    .filter((f) => f.state === "proven" && f.accusation.file === file)
    .sort((a, b) => Math.abs(a.accusation.lines[0] - lines[0]) - Math.abs(b.accusation.lines[0] - lines[0]))

const sameCure = ({ accusation: { cure: a } }: Finding, { accusation: { cure: b } }: Finding): boolean =>
  a.start === b.start && a.end === b.end && a.text.trimEnd() === b.text.trimEnd()

/** Whether the cure of one also satisfies the repro of the other. Then they are one defect, reported twice. */
async function cures({ accusation: { file, cure } }: Finding, { accusation }: Finding, raise: Raise): Promise<boolean> {
  const repro = accusation.repro!
  const echo = await fire(repro, () => raise((path, body) => (path === file ? applyCure(body, cure) : body)))
  return saidOnly(echo, repro.fixed, repro.bug)
}

function fold(finding: Finding, into: Finding): void {
  finding.state = "dismissed"
  finding.reason = `Same defect as ${into.id}: curing one cures the other.`
}

/** The first that holds, asking several at once. Every question runs a repro, and there can be thousands. */
async function firstOf<T>(items: T[], atOnce: number, holds: (item: T) => Promise<boolean>): Promise<T | undefined> {
  const held = new Set<T>()
  await inBatches(items, atOnce, async (item) => {
    if (held.size === 0 && (await holds(item))) held.add(item)
  })
  return items.find((item) => held.has(item))
}

async function tryOne(
  ctx: RunContext,
  tree: Tree,
  finding: Finding,
  example: Finding | undefined,
  raise: Raise,
): Promise<void> {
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
        search(bench, pathsOf(tree, "source", "config")),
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
    return
  }
  finding.state = verdict?.ruling === "proven" ? "proven" : "dismissed"
  finding.reason = dropped ? `Dropped: ${dropped}` : verdict!.reason
  if (verdict) finding.ruling = verdict.ruling
  if (verdict?.receipts[0]) finding.receipt = verdict.receipts[0]
}

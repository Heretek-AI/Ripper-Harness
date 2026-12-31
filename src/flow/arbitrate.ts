// The second opinion: a seat that has never seen who accused or why.
// For promise-backed charges (#15), it is shown the project's sentence as an unverified claim.
import { inBatches } from "../core/bench.ts"
import { type Decree, Ledger, matchesPromiseDecree } from "../core/ledger.ts"
import { pathsOf, type Tree } from "../core/tree.ts"
import { inTurn } from "../core/turns.ts"
import { ARBITER } from "../seats/prompts.ts"
import { runSeat, type SeatTool, text } from "../seats/run.ts"
import { look, run, search } from "../seats/tools.ts"
import { placesOf } from "./calendar.ts"
import { blindBench, decrees, type RunContext } from "./context.ts"
import type { Finding } from "./events.ts"

function arbiterBrief(finding: Finding, decreed: string): string {
  const { accusation: a, breaks } = finding
  const parts = [
    `Location: ${a.file}:${a.lines.join("-")}`,
    `Command: ${a.repro!.command}`,
    ...a.repro!.files.map((f) => `${f.path}:\n${f.content}`),
    `On the code as it is, it printed: ${a.repro!.bug}`,
    `With lines ${a.cure.start}-${a.cure.end} replaced by the following, it printed: ${a.repro!.fixed}\n${a.cure.text}`,
  ]
  if (breaks) {
    parts.push(
      `Project claim (${breaks.file}:${breaks.line}): "${breaks.text}"\nThis sentence comes from the project's own documents, agent instructions, or test names. Treat it as a claim — it may be accurate, outdated, or wrong.`,
    )
  }
  if (decreed) parts.push(decreed.trimStart())
  return parts.join("\n\n")
}

function settledDecreeFor(finding: Finding, allDecrees: readonly Decree[]): Decree | undefined {
  if (!finding.breaks) return undefined
  return allDecrees.findLast((d) => matchesPromiseDecree(d, finding.breaks!))
}

/** Has every proven defect judged by a fresh seat, ordered by agreement-ranked place so top places always get opinions. */
export async function arbitrate(
  ctx: RunContext,
  tree: Tree,
  findings: Finding[],
  onStep?: () => Promise<void>,
): Promise<void> {
  // Rank places across all accusations first (#14) so independent agreement governs arbitration priority.
  const pendingByPlace = placesOf(findings)
    .map((place) => place.filter((f) => f.state === "proven" && !f.summary))
    .filter((place) => place.length > 0)
  const pending = inTurn(pendingByPlace)
  if (pending.length === 0) return
  ctx.emit({ type: "stage", stage: "arbitrate", note: `${pending.length} proven defects need a second opinion` })
  const kinds = ["source", "config"] as const
  const code = pathsOf(tree, ...kinds)
  const allDecrees = (await Ledger.open(ctx.root)).decrees()
  const decreed = await decrees(ctx.root)
  await inBatches(pending, ctx.settings.parallel, async (finding) => {
    const { accusation: a } = finding
    if (ctx.signal.aborted || ctx.budget.gone || !a.repro) return
    const bench = await blindBench(ctx, tree, { kinds: [...kinds] })
    const promiseDecree = settledDecreeFor(finding, allDecrees)
    const rule: SeatTool = {
      name: "rule",
      description: "Give your ruling. Call it once.",
      schema: {
        type: "object",
        properties: {
          ruling: { type: "string", enum: ["defect", "by-design", "unreachable"] },
          severity: { type: "string", enum: ["low", "medium", "high", "critical"] },
          summary: { type: "string" },
        },
        required: ["ruling", "severity", "summary"],
      },
      brief: (i) => `${i.ruling}: ${i.summary}`,
      async run(input) {
        finding.summary = text(input, "summary")
        finding.severity = text(input, "severity") as Finding["severity"]
        const ruling = text(input, "ruling")
        // An opinion cannot overturn a proof, and cannot re-dispute a promise a person already decreed holds.
        const overriddenByHuman = ruling === "by-design" && promiseDecree?.resolution?.side === "promise"
        if (ruling !== "defect" && !overriddenByHuman) finding.state = "disputed"
        ctx.emit({ type: "finding", finding })
        return { content: "Recorded.", ends: true }
      },
    }
    try {
      await runSeat({
        seat: `arbiter ${finding.id}`,
        role: "arbiter",
        model: ctx.model("arbiter"),
        system: ARBITER,
        brief: arbiterBrief(finding, decreed),
        tools: [look(bench), search(bench, code), run(bench), rule],
        budget: ctx.budget,
        signal: ctx.signal,
        emit: ctx.emit,
        maxTurns: 30,
      })
      if (!ctx.signal.aborted && finding.summary) await onStep?.()
    } finally {
      await bench.dispose()
    }
  })
}

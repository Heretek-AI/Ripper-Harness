// The second opinion: a seat that has seen neither the accuser's story nor anything the project says about itself.
import { inBatches } from "../core/bench.ts"
import { pathsOf, type Tree } from "../core/tree.ts"
import { inTurn } from "../core/turns.ts"
import { ARBITER } from "../seats/prompts.ts"
import { runSeat, type SeatTool, text } from "../seats/run.ts"
import { look, run, search } from "../seats/tools.ts"
import { placesOf } from "./calendar.ts"
import { blindBench, type RunContext } from "./context.ts"
import type { Finding } from "./events.ts"

/** Has every proven defect judged by a fresh seat. Not even what the project tells its agents is there to excuse the code. */
export async function arbitrate(
  ctx: RunContext,
  tree: Tree,
  findings: Finding[],
  onStep?: () => Promise<void>,
): Promise<void> {
  // Skip findings already ruled on in an earlier resumed attempt, and spread opinions across distinct places first.
  const pending = inTurn(placesOf(findings.filter((f) => f.state === "proven" && !f.summary)))
  if (pending.length === 0) return
  ctx.emit({ type: "stage", stage: "arbitrate", note: `${pending.length} proven defects need a second opinion` })
  const kinds = ["source", "config"] as const
  const code = pathsOf(tree, ...kinds)
  await inBatches(pending, ctx.settings.parallel, async (finding) => {
    const { accusation: a } = finding
    if (ctx.signal.aborted || ctx.budget.gone || !a.repro) return
    const bench = await blindBench(ctx, tree, { kinds: [...kinds] })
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
        // An opinion cannot overturn a proof. It can only ask for a person.
        if (text(input, "ruling") !== "defect") finding.state = "disputed"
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
        brief: [
          `Location: ${a.file}:${a.lines.join("-")}`,
          `Command: ${a.repro.command}`,
          ...a.repro.files.map((f) => `${f.path}:\n${f.content}`),
          `On the code as it is, it printed: ${a.repro.bug}`,
          `With lines ${a.cure.start}-${a.cure.end} replaced by the following, it printed: ${a.repro.fixed}\n${a.cure.text}`,
        ].join("\n\n"),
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

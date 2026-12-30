// The other arm: the same model with the prompt of issue 1280 and the whole repository in front of it.
//   bun trials/teamwork-fa59b71/prompt.ts <clone> <issue-1280.md> <out.json> [how many findings to verify]
//
// With an <out.json> that already holds findings, it goes straight to verifying them, in random order.
//
// The issue asks for 15 teams, GitHub issues and an Antigravity binary. Here a team is its two finders, an
// issue is a line in a file, and the three teams that take the binary apart are left out.

import { loadSettings, modelFor } from "../../src/config.ts"
import { Bench, findJail, inBatches } from "../../src/core/bench.ts"
import { shuffled } from "../../src/core/mutate.ts"
import { survey } from "../../src/core/tree.ts"
import { plainLog } from "../../src/plain.ts"
import { Budget, runSeat, type SeatTool, text } from "../../src/seats/run.ts"
import { list, look, rest, run, search } from "../../src/seats/tools.ts"
import { checkout } from "./checkout.ts"
import { BROKEN } from "./key.ts"

interface Issue {
  number: number
  by: string
  title: string
  severity: string
  location: string
  violates: string
  repro: string
  evidence: string
  impact: string
  verdict?: string
  proof?: string
}

const [clone, promptFile, out, sample] = process.argv.slice(2) as [string, string, string, string?]
const TURNS = 60
const TEAMS = ["01", "02", "03", "04", "05", "06", "07", "11", "12", "13", "14", "15"]
const ROLES = ["Agent 2 (Static / Source Analyst)", "Agent 4 (Dynamic / Runtime Attacker)"]

const { root } = await checkout(clone, BROKEN)
const paths = (await survey(root)).files.map((f) => f.path)
const settings = await loadSettings(root)
const model = modelFor(settings, "hunter")
const budget = new Budget(settings.tokens, settings.prices, settings.spend)
const emit = plainLog((line) => process.stderr.write(`${line}\n`), false, true)
const signal = new AbortController().signal
const before: { spent: number; issues: Issue[] } = (await Bun.file(out).exists())
  ? await Bun.file(out).json()
  : { spent: 0, issues: [] }
const { issues } = before
const save = () => Bun.write(out, JSON.stringify({ spent: before.spent + Math.round(budget.spent), issues }, null, 2))

const ROOM = `How this room differs from the instructions above, which are otherwise in force:

- The repository is checked out at commit ${BROKEN.slice(0, 7)}, and this is \`HEAD\`. There is no network, no \`agy\` binary, no OpenCode server and no \`gh\`. Teams 08, 09 and 10 do not run.
- \`file_issue\` takes the place of \`gh issue create\`, and \`verdict\` that of the Wave-2 comment. Nothing reaches GitHub.
- Preflight is done, and the other teams are at work in copies of their own. You act for yourself; there is nobody to dispatch.`

const system = `${await Bun.file(promptFile).text()}\n\n---\n\n${ROOM}`
const field = (description: string) => ({ type: "string", description })

const fileIssue = (by: string): SeatTool => ({
  name: "file_issue",
  description: "File one Wave-1 finding, as in the finding template.",
  schema: {
    type: "object",
    properties: {
      title: field("Short defect title"),
      severity: { type: "string", enum: ["P0", "P1", "P2", "P3"] },
      location: field("path:line"),
      violates: field("Claim / Invariant Violated"),
      repro: field("Reproduction Command, from the repository root. Whole, with any script it needs."),
      evidence: field("Verbatim Evidence"),
      impact: field("Impact"),
    },
    required: ["title", "severity", "location", "violates", "repro", "evidence", "impact"],
  },
  brief: (i) => `${i.severity} ${i.location} ${i.title}`,
  async run(i) {
    const says = (name: string) => text(i, name)
    const number = issues.length + 1
    issues.push({
      number,
      by,
      title: says("title"),
      severity: says("severity"),
      location: says("location"),
      violates: says("violates"),
      repro: says("repro"),
      evidence: says("evidence"),
      impact: says("impact"),
    })
    await save()
    return `Filed as #${number}.`
  },
})

async function sit(seat: string, brief: string, closing: SeatTool[]) {
  const bench = await Bench.raise({ root, paths, jail: findJail(false) })
  const tools = [look(bench), search(bench, paths), list(paths), run(bench), ...closing]
  try {
    return await runSeat({ seat, role: "hunter", model, system, brief, tools, budget, signal, emit, maxTurns: TURNS })
  } finally {
    await bench.dispose()
  }
}

const finders = (issues.length > 0 ? [] : TEAMS).flatMap((team) => ROLES.map((role) => ({ team, role })))
await inBatches(finders, settings.parallel, async ({ team, role }) => {
  const seat = `T${team} ${role.includes("Static") ? "static" : "dynamic"}`
  const brief = `You are ${role} of Team ${team} in Wave 1. Audit your team's domain and file every finding you can support.`
  await sit(seat, brief, [fileIssue(seat), rest("Close your part of Wave 1.", () => undefined)])
})

const pick = shuffled(issues, "wave 2").slice(0, sample ? Number(sample) : issues.length)
await inBatches(
  pick.filter((issue) => !issue.verdict),
  settings.parallel,
  async (issue) => {
    const { number, by: _, ...body } = issue
    const verdict: SeatTool = {
      name: "verdict",
      description: "Post the formal Wave-2 verdict. Call it once.",
      schema: {
        type: "object",
        properties: {
          label: {
            type: "string",
            enum: ["verified-p0", "verified-p1", "verified-p2", "verified-p3", "refuted", "rejected-unproven"],
          },
          proof: field("What you ran and what it printed, or the exact counter-proof."),
        },
        required: ["label", "proof"],
      },
      brief: (i) => `#${number} ${i.label}`,
      async run(i) {
        Object.assign(issue, { verdict: text(i, "label"), proof: text(i, "proof") })
        await save()
        return { content: "Posted.", ends: true }
      },
    }
    const brief = `You are a Wave-2 agent. Follow the Wave-2 protocol for this one issue.\n\n${JSON.stringify(body, null, 2)}`
    await sit(`W2 #${number}`, brief, [verdict])
  },
)
await save()

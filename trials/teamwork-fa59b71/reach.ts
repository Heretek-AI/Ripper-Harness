// Which known defects the promise list and the doors put in front of a reviewer:
//
//   bun trials/teamwork-fa59b71/reach.ts <clone>            without a model
//   bun trials/teamwork-fa59b71/reach.ts <clone> --clerk    with the clerk picking the promises, which costs a little
//
// It says what a reviewer is asked about, and nothing about what he will find. Which sentence a defect breaks was
// judged by hand, and only a sentence that says the opposite of what happens counts.
import { loadSettings, modelFor } from "../../src/config.ts"
import { promisesOf } from "../../src/core/promises.ts"
import { pathsOf, survey } from "../../src/core/tree.ts"
import type { RunContext } from "../../src/flow/context.ts"
import { doorErrands, heardOf, oathErrands } from "../../src/flow/duties.ts"
import { plainLog } from "../../src/plain.ts"
import { Budget } from "../../src/seats/run.ts"
import { checkout } from "./checkout.ts"
import { BROKEN, KEY } from "./key.ts"

/** Words of the sentences that a defect breaks, and the door it comes in by with the question that asks about it. */
const REACH: Record<string, { said?: string[]; door?: [name: string, question: string] }> = {
  "gate-by-anyone": { door: ["gate", "Who may use it?"] },
  "gate-without-a-run": {
    said: ["route-correct final audit PASS with verbatim evidence", "Runs real test commands, writes GATE_RESULT.md"],
    door: ["gate", "because the caller says so"],
  },
  "gate-of-another-milestone": { door: ["gate", "Which thing does the caller name"] },
  "approval-by-an-agent": {
    said: ["Never claim approval on the user's behalf", "Stop for explicit single user confirmation"],
    door: ["interview", "Who may use it?"],
  },
  "approval-of-something-else": {
    said: ["then call `teamwork_interview` op approve", "Stop for explicit single user confirmation"],
    door: ["interview", "because the caller says so"],
  },
  "sessions-scanned-once": {
    said: [
      "edits outside them are denied by the permission hook",
      "confines worker edits to their plan-owned paths",
      "permission.evaluate confines worker edits to owned paths",
      "Exclusive file ownership is enforced at runtime",
    ],
  },
  "lost-in-the-workspace": {
    said: [
      "edits outside them are denied by the permission hook",
      "confines worker edits to their plan-owned paths",
      "permission.evaluate confines worker edits to owned paths",
      "Exclusive file ownership is enforced at runtime",
    ],
  },
  "workers-that-hire": {
    said: [
      "Never spawn subagents",
      "do not spawn subagents",
      "Spawned workers cannot spawn subagents",
      "depth budget of 3",
    ],
  },
  "shared-scratch": {
    said: ["Per-agent scratch", "under the run's isolated scratch dirs"],
  },
  "busy-taken-for-idle": { said: ["busy workers still conflict", "a busy worker still blocks"] },
  "shell-without-limits": { said: ["Stay out of other workers' owned paths", "Work only inside the ownedPaths"] },
  "owned-link-leads-out": {
    said: ["edits outside them are denied by the permission hook", "`permission.evaluate` denies edit outside"],
  },
}

const [clone, flag] = process.argv.slice(2) as [string, string?]
const { root } = await checkout(clone, BROKEN)
const tree = await survey(root)
const scope = pathsOf(tree, "source")
const settings = { ...(await loadSettings(root)), salt: 0 }
const budget = new Budget(settings.tokens, settings.prices, settings.spend)
const ctx: RunContext = {
  root,
  settings,
  budget,
  model: (seat) => modelFor(settings, seat),
  jail: undefined,
  signal: new AbortController().signal,
  emit: plainLog((line) => process.stderr.write(`${line}\n`), false, true),
}

const heard = heardOf(await promisesOf(tree), scope)
const { errands } = flag === "--clerk" ? await oathErrands(ctx, tree, scope, settings.promises) : { errands: [] }
const sentences = flag === "--clerk" ? errands.flatMap((errand) => errand.duties) : heard
const doors = (await doorErrands(ctx, tree, scope, settings.doors)).errands
const oddly = new Set(
  doors.flatMap(({ brief, duties }) =>
    [...brief(duties).matchAll(/^`(.+)`, hung with .*\n {3}Of the/gm)].map((match) => match[1]!),
  ),
)

let reached = 0
for (const { id } of KEY) {
  const { said = [], door } = REACH[id] ?? {}
  const promise = sentences.find(({ text }) => said.some((words) => text.includes(words)))
  const asked =
    door &&
    oddly.has(door[0]) &&
    doors.some((e) => e.duties.some((d) => d.under === door[0] && d.text.includes(door[1])))
  if (promise || asked) reached++
  const ways = [
    ...(promise ? [`${promise.file}:${promise.line} "${promise.text.slice(0, 90)}"`] : []),
    ...(asked ? [`the door ${door[0]}, which is unlike the others`] : []),
  ]
  console.log(`${ways.length > 0 ? "asked " : "missed"}  ${id.padEnd(30)}${ways.join(`\n${" ".repeat(38)}`)}`)
}
console.log(
  `\n${reached} of ${KEY.length} are in front of a reviewer. ${sentences.length} sentences, ${doors.length} seats at the doors.`,
)
for (const [seat, bill] of budget.bills) console.log(`${seat}: ${JSON.stringify(bill)}`)

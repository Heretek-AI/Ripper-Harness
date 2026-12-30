// Which known defects the promise list and the doors put in front of a reviewer:
//
//   bun trials/teamwork-fa59b71/reach.ts <clone>            without a model
//   bun trials/teamwork-fa59b71/reach.ts <clone> --clerk [picks.json]
//                                                           with the clerk picking the promises, which costs a little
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

/** Edits outside a worker's own files are refused, in every wording the project has for it. */
const OWN_FILES = [
  "edits outside them are denied by the permission hook",
  "confines worker edits",
  "`permission.evaluate` denies edit outside",
  "Exclusive file ownership is enforced at runtime",
]

/**
 * Words of the sentences that a defect breaks, and the door it comes in by with the question that asks about it.
 *
 * Every sentence that says the opposite of what happens is here, and no other. Two that look right are not: a depth
 * budget of 3 is kept when a worker hires, and "Spawned workers cannot spawn subagents" is about workers of another
 * kind, who are stopped.
 */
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
  "sessions-scanned-once": { said: OWN_FILES },
  "lost-in-the-workspace": { said: OWN_FILES },
  "owned-link-leads-out": { said: OWN_FILES },
  "shell-without-limits": {
    said: [
      "Stay out of other workers' owned paths",
      "Work only inside the ownedPaths",
      "Implement only inside your exclusive ownedPaths",
    ],
  },
  "workers-that-hire": {
    said: ["; do not spawn subagents", "Never spawn subagents", "reports evidence without spawning subagents"],
  },
  "shared-scratch": { said: ["er-agent scratch", "under the run's isolated scratch dirs"] },
  "busy-taken-for-idle": { said: ["busy workers still conflict", "a busy worker still blocks"] },
}

const [clone, flag, out] = process.argv.slice(2) as [string, string?, string?]
const { root } = await checkout(clone, BROKEN)
const tree = await survey(root)
const scope = pathsOf(tree, "source")
/** Clerks that the model left alone. Their share is filled with the strictest sentences, and those say nothing about the clerk. */
const lost: string[] = []
const settings = { ...(await loadSettings(root)), salt: 0 }
const budget = new Budget(settings.tokens, settings.prices, settings.spend)
const log = plainLog((line) => process.stderr.write(`${line}\n`), false, true)
const ctx: RunContext = {
  root,
  settings,
  budget,
  model: (seat) => modelFor(settings, seat),
  jail: undefined,
  signal: new AbortController().signal,
  emit: (event) => {
    if (event.type === "seat" && event.state === "failed") lost.push(`${event.seat}: ${event.note}`)
    log(event)
  },
}

const heard = heardOf(await promisesOf(tree), scope)
const { errands } = flag === "--clerk" ? await oathErrands(ctx, tree, scope, settings.promises) : { errands: [] }
const sentences = flag === "--clerk" ? errands.flatMap((errand) => errand.duties) : heard
if (lost.length > 0) {
  console.error(`Nothing was measured. ${lost.join("\n")}`)
  process.exit(1)
}
const doors = (await doorErrands(ctx, tree, scope, settings.doors)).errands
const oddly = new Set(
  doors.flatMap(({ brief, duties }) =>
    [...brief(duties).matchAll(/^`(.+)`, hung with .*\n {3}Of the/gm)].map((match) => match[1]!),
  ),
)

/** What put each defect in front of a reviewer. Several can hang on one sentence, and then one reader decides them all. */
const by = { door: 0, promise: 0 }
const told = new Set<string>()
for (const { id } of KEY) {
  const { said = [], door } = REACH[id] ?? {}
  const promises = sentences.filter(({ text }) => said.some((words) => text.includes(words)))
  const asked =
    door &&
    oddly.has(door[0]) &&
    doors.some((e) => e.duties.some((d) => d.under === door[0] && d.text.includes(door[1])))
  if (asked) by.door++
  else if (promises.length > 0) {
    by.promise++
    for (const { file, line } of promises) told.add(`${file}:${line}`)
  }
  const ways = [
    ...(asked ? [`the door ${door[0]}, which is unlike the others`] : []),
    ...promises.map(({ file, line, text }) => `${file}:${line} "${text.slice(0, 90)}"`),
  ]
  console.log(`${ways.length > 0 ? "asked " : "missed"}  ${id.padEnd(30)}${ways.join(`\n${" ".repeat(38)}`)}`)
}
console.log(
  [
    `\n${by.door + by.promise} of ${KEY.length} are in front of a reviewer:`,
    `${by.door} by a door, whatever the clerk picks, and ${by.promise} only by a promise, through ${told.size} sentences.`,
    `${sentences.length} sentences, ${doors.length} seats at the doors.`,
  ].join(" "),
)
// The picks themselves, so that the count can be checked by hand.
if (out) await Bun.write(out, JSON.stringify(sentences, null, 2))
for (const [seat, bill] of budget.bills) console.log(`${seat}: ${JSON.stringify(bill)}`)

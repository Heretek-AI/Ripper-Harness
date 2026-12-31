// The proofs and second opinions of an audit that was cut off before them, for a part of its charges.
//
//   XDG_CONFIG_HOME=<out of ripper.sh>/config prove-part.ts <repo> <report.json> <out.json> themes|only <charge id>...
//
// "themes" tries every charge from the parts of the project that hold the given ones, by the audit's own rules, so that a
// charge can be set aside here as it would have been there. "only" tries the given ones and nothing else, which shows
// whether they can be proven at all. The commands run in Ripper's own sandbox.
import { loadSettings, modelFor } from "../../src/config.ts"
import { findJail } from "../../src/core/bench.ts"
import { cutLots } from "../../src/core/lots.ts"
import { survey } from "../../src/core/tree.ts"
import { arbitrate } from "../../src/flow/arbitrate.ts"
import type { AuditReport } from "../../src/flow/audit.ts"
import type { RunContext } from "../../src/flow/context.ts"
import { prosecute } from "../../src/flow/prosecute.ts"
import { plainLog } from "../../src/plain.ts"
import { Budget } from "../../src/seats/run.ts"

/** As in src/flow/prosecute.ts: what one theme holds, in lots. */
const THEME_LOTS = 3

const [root, path, out, mode, ...ids] = process.argv.slice(2) as [
  string,
  string,
  string,
  "themes" | "only",
  ...string[],
]
const report: AuditReport = await Bun.file(path).json()
const settings = await loadSettings(root)
if (mode === "only") settings.theme = Number.MAX_SAFE_INTEGER
const stop = new AbortController()
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort())
const budget = new Budget(settings.tokens, settings.prices, settings.spend)
const ctx: RunContext = {
  root,
  settings,
  budget,
  model: (seat) => modelFor(settings, seat),
  jail: findJail(false),
  signal: stop.signal,
  emit: plainLog((line) => process.stderr.write(`${line}\n`), false, true),
}

const tree = await survey(root)
const files = [...new Set(report.findings.map((f) => f.accusation.file))]
const themes = await cutLots(tree, files, settings.lot * THEME_LOTS)
const themeOf = ({ accusation: { file, lines } }: AuditReport["findings"][number]) =>
  themes.find((theme) => theme.files.some((f) => f.path === file && lines[0] >= f.from && lines[0] < f.from + f.lines))
    ?.id ?? file
const given = report.findings.filter((f) => ids.includes(f.id))
if (given.length < new Set(ids).size) throw new Error("The report does not have all of these charges.")
const wanted = new Set(given.map(themeOf))
const findings = mode === "only" ? given : report.findings.filter((f) => wanted.has(themeOf(f)))
const tried = findings.filter(({ state }) => state !== "accused")
if (tried.length > 0)
  throw new Error(`Some of these have been tried, and it would be done again: ${tried.map((f) => f.id).join(" ")}`)
for (const finding of findings) finding.aside = undefined
console.log(`${findings.length} charges from ${wanted.size} of ${themes.length} themes`)

await prosecute(ctx, tree, findings)
await arbitrate(ctx, tree, findings)
await Bun.write(out, JSON.stringify({ findings, seats: Object.fromEntries(budget.bills) }, null, 2))

const count = Object.groupBy(findings, (f) => (f.aside ? "set aside" : f.state))
for (const [state, own] of Object.entries(count)) console.log(`${state}: ${own?.length}`)
for (const { id, state, aside, accusation, reason } of given)
  console.log(`${id} ${aside ? "set aside" : state}  ${accusation.title}\n    ${reason ?? ""}`)
console.log(JSON.stringify(Object.fromEntries(budget.bills)))

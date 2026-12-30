// Which findings of a report are still there after pull request 1431, or at another commit:
// bun trials/teamwork-fa59b71/still.ts <clone> <report.json> [commit]
import { inBatches } from "../../src/core/bench.ts"
import { fire } from "../../src/core/probe.ts"
import type { AuditReport } from "../../src/flow/audit.ts"
import { benches, checkout } from "./checkout.ts"
import { REPAIRED } from "./key.ts"

const raise = benches(await checkout(process.argv[2]!, process.argv[4] ?? REPAIRED))
const { findings }: AuditReport = await Bun.file(process.argv[3]!).json()
const shown = findings.filter((f) => f.state === "proven" || f.state === "disputed")
await inBatches(shown, 4, async ({ id, accusation: { repro, file, title } }) => {
  if (!repro) return
  const { said } = await fire(repro, () => raise())
  const now = said(repro.fixed) ? "gone       " : said(repro.bug) ? "still there" : "no answer  "
  console.log(`${now} ${id} ${file} ${title}`)
})

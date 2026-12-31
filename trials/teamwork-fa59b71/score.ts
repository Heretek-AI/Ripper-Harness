// Which known defects a Ripper report found: bun trials/teamwork-fa59b71/score.ts <clone> <report.json>
//
// No wording is compared. A finding is a known defect when its cure turns the key's check around, or when
// the key's cure turns the finding's repro around. That is generous: a cure that refuses the check for a reason of its
// own counts as well, so read what is listed before believing the number.
import { inBatches } from "../../src/core/bench.ts"
import { fire, saidOnly } from "../../src/core/probe.ts"
import { applyCure } from "../../src/core/proof.ts"
import type { AuditReport } from "../../src/flow/audit.ts"
import { benches, checkout } from "./checkout.ts"
import { BROKEN, KEY, type Known, placeIn, probeOf } from "./key.ts"

const broken = await checkout(process.argv[2]!, BROKEN)
const { findings, reckoning }: AuditReport = await Bun.file(process.argv[3]!).json()
const raise = benches(broken)
const source = new Map(
  await Promise.all(KEY.map(async ({ file }) => [file, await Bun.file(`${broken.root}/${file}`).text()] as const)),
)
type Cure = { start: number; end: number; text: string }
const curing = (file: string, cure: Cure) => raise((path, body) => (path === file ? applyCure(body, cure) : body))

const claimed = findings.filter((f) => f.accusation.repro && (f.state === "proven" || f.state === "disputed"))
// A repro that measures time can hold on a busy machine and nowhere else, and then any cure at all seems to mend it.
const gone = new Set<string>()
await inBatches(claimed, 2, async ({ id, accusation: { repro } }) => {
  for (let round = 0; round < 3 && !gone.has(id); round++)
    if (!saidOnly(await fire(repro!, () => raise()), repro!.bug, repro!.fixed)) gone.add(id)
})
const shown = claimed.filter(({ id }) => !gone.has(id))
const matches = new Map<string, Known[]>(shown.map((f) => [f.id, []]))
await inBatches(
  shown.flatMap((finding) => KEY.map((known) => ({ finding, known }))),
  4,
  async ({ finding, known }) => {
    const { file, cure, repro } = finding.accusation
    const answers = async () =>
      saidOnly(await fire(await probeOf(known), () => curing(file, cure)), known.fixed, known.bug)
    const answered = async () => {
      if (known.cure === undefined) return false
      const theirs = { ...placeIn(source.get(known.file)!, known), text: known.cure }
      return saidOnly(await fire(repro!, () => curing(known.file, theirs)), repro!.fixed, repro!.bug)
    }
    if ((await answers()) || (await answered())) matches.get(finding.id)!.push(known)
  },
)
const found = new Set([...matches.values()].flat())
for (const known of KEY) {
  const by = shown.filter((f) => matches.get(f.id)!.includes(known)).map((f) => f.id)
  console.log(`${by.length > 0 ? "found " : "missed"}  ${known.id.padEnd(30)}${by.join(" ")}`)
}
const count = (of: Known[]) => `${of.filter((known) => found.has(known)).length} of ${of.length}`
console.log(`\nAll known defects:                 ${count(KEY)}`)
console.log(`Those pull request 1431 repaired:  ${count(KEY.filter((k) => k.by.includes("pr-1431")))}`)
console.log(`The same, visible in the code:     ${count(KEY.filter((k) => k.by.includes("pr-1431") && !k.outside))}`)
console.log(`\nVerdict: ${reckoning.verdict}. ${reckoning.because}`)
console.log(`\nNot shown any more, though the code is untouched: ${gone.size}`)
for (const { id, accusation: a } of claimed.filter((f) => gone.has(f.id)))
  console.log(`  ${id} ${a.file}:${a.lines[0]} ${a.title}`)
const fresh = shown.filter((f) => matches.get(f.id)!.length === 0)
console.log(`\nShown by running and not in the key, for a person to judge: ${fresh.length}`)
for (const { id, state, accusation: a, summary } of fresh)
  console.log(`  ${id} ${state} ${a.file}:${a.lines[0]} ${summary ?? a.title}`)

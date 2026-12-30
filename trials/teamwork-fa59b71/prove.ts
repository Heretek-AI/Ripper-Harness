// Shows that the key is true: bun trials/teamwork-fa59b71/prove.ts <clone of opencode-teamwork-v2>
import { inBatches } from "../../src/core/bench.ts"
import { fire, saidOnly } from "../../src/core/probe.ts"
import { prove } from "../../src/core/proof.ts"
import { benches, checkout } from "./checkout.ts"
import { BROKEN, KEY, placeIn, probeOf, REPAIRED } from "./key.ts"

const broken = await checkout(process.argv[2]!, BROKEN)
const repaired = await checkout(process.argv[2]!, REPAIRED)
let wrong = 0
await inBatches(KEY, 4, async (known) => {
  const { id, file, code, cure, title } = known
  const source = await Bun.file(`${broken.root}/${file}`).text()
  const { start, end } = placeIn(source, known)
  const repro = await probeOf(known)
  const before =
    cure === undefined
      ? saidOnly(await fire(repro, benches(broken)), known.bug, known.fixed)
      : (
          await prove(
            { title, file, lines: [start, end], excerpt: code, why: "", repro, cure: { start, end, text: cure } },
            source,
            benches(broken),
          )
        ).ruling === "proven"
  const [expected, other] = known.open ? [known.bug, known.fixed] : [known.fixed, known.bug]
  const after = saidOnly(await fire(repro, benches(repaired)), expected, other)
  if (!before || !after) wrong++
  const early = cure === undefined ? "shown" : "proven"
  const late = known.open ? "still there after PR 1431" : "gone after PR 1431"
  const says = `${before ? early : "NOT SHOWN"}, ${after ? late : "NOT AS EXPECTED AFTER PR 1431"}`
  console.log(`${id.padEnd(30)}${file}:${start}  ${says}`)
})
process.exit(wrong > 0 ? 1 : 0)

// How many known defects each run has, from the rulings of match.ts.
//
//   tally.ts <match.json> [<report.json by Ripper>]
//
// A defect counts for "both" when the two judges recognise it in one and the same finding, and for "either" when one of them
// does. With the report that the findings came from, every match is listed with its charge, its seat and what became of it.
// That is only of use for a match made with CHARGES=1, since the others hold nothing but what was proven.
import type { AuditReport } from "../../src/flow/audit.ts"
import { KEY } from "../teamwork-fa59b71/key.ts"

type Degree = "whole" | "part"
interface Entry {
  run: string
  text: string
  rulings: (Partial<Record<string, Degree>> | null)[]
}
interface Seen {
  both: Set<string>
  either: Set<string>
}

const nothing = (): Seen => ({ both: new Set(), either: new Set() })
const count = ({ both, either }: Seen) => `both ${both.size}, either ${either.size}`
const names = ({ both, either }: Seen) =>
  KEY.filter(({ id }) => either.has(id))
    .map(({ id }) => (both.has(id) ? id : `(${id})`))
    .join(" ")

function note(seen: Seen, { rulings: [a, b] }: Entry) {
  for (const { id } of KEY) {
    if (a?.[id] || b?.[id]) seen.either.add(id)
    if (a?.[id] && b?.[id]) seen.both.add(id)
  }
}

const [path, reported] = process.argv.slice(2) as [string, string | undefined]
const entries: Entry[] = await Bun.file(path).json()
const all = nothing()
for (const [run, own] of Map.groupBy(entries, (entry) => entry.run)) {
  const seen = nothing()
  for (const entry of own) {
    note(seen, entry)
    note(all, entry)
  }
  console.log(`${run}: ${own.length} findings, ${count(seen)}\n    ${names(seen)}`)
}
console.log(`together: ${count(all)}\n    ${names(all)}`)

if (reported) {
  const { findings }: AuditReport = await Bun.file(reported).json()
  // match.ts writes the title and the place in the first two lines.
  const keyOf = (text: string) => text.split("\n").slice(0, 2).join("\n")
  const charges = new Map(
    findings.map((f) => [`${f.accusation.title}\n${f.accusation.file}:${f.accusation.lines.join("-")}`, f]),
  )
  const seats = new Map<string, Seen>()
  const fates = new Map<string, Seen>()
  for (const entry of entries) {
    const charge = charges.get(keyOf(entry.text))
    if (!charge) continue
    const own = nothing()
    note(own, entry)
    const fate = charge.aside ? "set aside" : charge.state
    for (const [groups, name] of [
      [seats, charge.role],
      [fates, fate],
    ] as const) {
      if (!groups.has(name)) groups.set(name, nothing())
      note(groups.get(name)!, entry)
    }
    if (own.either.size > 0) console.log(`${charge.id} ${fate}, ${charge.by}: ${names(own)}`)
  }
  for (const [name, seen] of [...fates, ...seats]) console.log(`${name}: ${count(seen)}\n    ${names(seen)}`)
}

// Plants defects in a reader's copy, and knows a charge about one of them when it sees it.
import { join } from "node:path"
import { type Defect, type DefectKind, defectsIn, shuffled } from "../core/mutate.ts"
import type { Charge } from "../core/proof.ts"
import { veil } from "../core/veil.ts"

export type Planted = Defect & { caught: boolean }

export interface Bed {
  path: string
  /** Where something may be planted, as first and last lines. */
  lines: [from: number, to: number][]
}

/** What a reader gets, in turn. Checks that are gone come up as often as lines that are wrong, because they are the harder ones to see. */
const TURNS: DefectKind[][] = [["unchecked"], ["altered", "dropped"]]

export async function plant(
  root: string,
  beds: Bed[],
  count: number,
  seed: string,
  turns: DefectKind[][] = TURNS,
  avoid: readonly Pick<Defect, "file" | "line">[] = [],
): Promise<Planted[]> {
  const chosen: Defect[] = []
  const texts = await Promise.all(
    beds.map(async (bed) => ({ ...bed, text: await Bun.file(join(root, bed.path)).text() })),
  )
  const from = (kinds: DefectKind[], turn: number): Defect | undefined => {
    const options = texts.flatMap(({ path, lines, text }) =>
      defectsIn(path, text, { limit: 4, seed: `${seed}${turn}`, subtleOnly: true, within: lines, kinds }),
    )
    // Two in the same place would be found together and grade as one, and two readers losing the same line would hide a real defect there.
    const clear = (d: Defect) => [...chosen, ...avoid].every((c) => c.file !== d.file || Math.abs(c.line - d.line) > 12)
    return shuffled(options, `${seed}${turn}`).find(clear)
  }
  for (let turn = 0; turn < count; turn++) {
    const wanted = turns[turn % turns.length]!
    const defect = from(wanted, turn) ?? from(["altered", "dropped", "unchecked"], turn)
    if (defect) chosen.push(defect)
  }
  return chosen.map((d) => ({ ...d, caught: false }))
}

export const withDefects = (path: string, original: string, planted: Defect[]): string =>
  planted.filter((d) => d.file === path).reduce((body, d) => transplant(original, body, d), original)

/** Carries one planted defect into a body that may already hold another. */
function transplant(original: string, body: string, defect: Defect): string {
  const from = original.split("\n")
  const planted = defect.text.split("\n")
  const out = body.split("\n")
  for (const [i, line] of planted.entries()) if (line !== from[i]) out[i] = line
  return out.join("\n")
}

/** How far from a hole its cure may sit. */
const BESIDE = 3
/** Share of the names that stood in a hole and have to come back. */
const RESTORED = 0.6
const namesIn = (text: string) => new Set(text.replace(/(["'`]).*?\1/g, "").match(/[A-Za-z_]\w+/g) ?? [])

/** True when the cure mends what was planted. Pointing at the neighbourhood earns nothing. */
export function mends({ cure }: Charge, planted: Defect): boolean {
  if (cure.end - cure.start > 20) return false
  const rows = planted.text.split("\n")
  if (planted.kind === "altered") {
    if (planted.line < cure.start || planted.line > cure.end) return false
    const line = rows[planted.line - 1]!.trim()
    return line === "" || !cure.text.split("\n").some((l) => l.trim() === line)
  }
  // A hole has no line of its own to replace, so the cure may put the check back next to it.
  const last = planted.line + planted.was.split("\n").length - 1
  if (cure.end < planted.line - BESIDE || cure.start > last + BESIDE) return false
  const there = namesIn(rows.slice(cure.start - 1, cure.end).join("\n"))
  const back = namesIn(veil(planted.file, cure.text).text)
  const stood = [...namesIn(planted.was)]
  const returned = stood.filter((name) => back.has(name))
  return returned.length >= stood.length * RESTORED && returned.some((name) => !there.has(name))
}

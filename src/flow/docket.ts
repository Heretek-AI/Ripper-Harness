// Takes charges from the seats, and keeps apart the ones about defects that the harness planted itself.
import { join } from "node:path"
import type { SeatName } from "../config.ts"
import type { DefectKind } from "../core/mutate.ts"
import { type Charge, objection } from "../core/proof.ts"
import { sha, type Tree } from "../core/tree.ts"
import { veil } from "../core/veil.ts"
import type { Duty } from "./duties.ts"
import type { Emit, Finding, Grade } from "./events.ts"
import { mends, type Planted, withDefects } from "./plant.ts"

interface Speaker {
  seat: string
  role: SeatName
  /** Charges it may bring. */
  most: number
  planted?: Planted[]
  /** The list it was sent with. A charge can be about an item on it. */
  duties?: Duty[]
}

type Heard = (charge: Charge, number?: number) => Promise<{ content: string; failed?: boolean }>

export interface SaltSummary {
  kind: DefectKind
  file: string
  line: number
  change: string
  caught: boolean
}

export class Docket {
  readonly findings: Finding[]
  readonly planted: Planted[] = []
  /** Salt graded in an earlier interrupted attempt of the same run, restored without keeping full file texts. */
  private readonly restored: SaltSummary[] = []
  constructor(
    private readonly tree: Tree,
    private readonly emit: Emit,
    initial: Finding[] = [],
  ) {
    this.findings = [...initial]
  }

  /** Defects that went into somebody's copy, and that somebody ought to charge. */
  sow(planted: Planted[]): void {
    this.planted.push(...planted)
    if (planted.length > 0) this.weigh()
  }

  /** Restores salt counts from a sealed checkpoint for shifts or errands that already finished. */
  restoreSalt(records: SaltSummary[]): void {
    this.restored.push(...records)
    if (records.length > 0) this.weigh()
  }

  /** Every planted defect of the run, resumed and fresh together, for grading and reporting. */
  allSalt(): SaltSummary[] {
    return [
      ...this.restored,
      ...this.planted.map(({ kind, file, line, change, caught }) => ({ kind, file, line, change, caught })),
    ]
  }

  private weigh(): void {
    const all = this.allSalt()
    const caught = all.filter((d) => d.caught).length
    this.emit({ type: "salt", planted: all.length, caught, grades: gradesOf(all) })
  }

  /** Listens to one seat, which charges the copy it was given. */
  hear({ seat, role, most, planted = [], duties = [] }: Speaker): Heard {
    let charges = 0
    return async (charge, number) => {
      const { file, lines } = charge
      const duty = number === undefined ? undefined : duties[number - 1]
      if (number !== undefined && !duty) return { content: `There is no number ${number} on your list.`, failed: true }
      // A path from a model is only read here when it is one of the project's own.
      const known = this.tree.files.some((f) => f.path === file)
      const original = known ? await Bun.file(join(this.tree.root, file)).text() : undefined
      // Judge the quote by the copy this seat was reading, or a refusal would give the planted lines away.
      const refused = objection(charge, original && withDefects(file, original, planted))
      if (refused) return { content: `Not recorded. ${refused.reason}`, failed: true }
      if (++charges > most) return { content: `You have used all ${most} accusations.`, failed: true }
      const hit = planted.find((d) => d.file === file && mends(charge, d))
      if (hit) {
        hit.caught = true
        // What this copy was missing is what enforces it in the real one.
        if (duty) Object.assign(duty, { ruling: "enforced", shows: `${hit.file}:${hit.line}` })
        this.weigh()
        return { content: "Recorded." }
      }
      charge.excerpt = veil(file, original!)
        .text.split("\n")
        .slice(lines[0] - 1, lines[1])
        .join("\n")
      const finding: Finding = {
        // Two readers can say the same of the same lines, in the same words.
        id: sha(`${file}${lines}${charge.title}${this.findings.length}`).slice(0, 6),
        accusation: charge,
        by: seat,
        role,
        state: "accused",
        ...(duty?.kind === "promise" && { breaks: { text: duty.text, file: duty.file, line: duty.line } }),
      }
      if (duty) Object.assign(duty, { ruling: "broken", finding: finding.id })
      this.findings.push(finding)
      this.emit({ type: "finding", finding })
      return { content: "Recorded." }
    }
  }
}

const KINDS: DefectKind[] = ["altered", "dropped", "unchecked"]

export const gradesOf = (planted: { kind: DefectKind; caught: boolean }[]): Grade[] =>
  KINDS.map((kind) => {
    const own = planted.filter((d) => d.kind === kind)
    return { kind, planted: own.length, caught: own.filter((d) => d.caught).length }
  }).filter((grade) => grade.planted > 0)

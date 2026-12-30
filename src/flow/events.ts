// Everything a run does, as facts. The terminal UI and the plain log both read
// this stream and nothing else, so neither can know something the other does not.
import type { SeatName } from "../config.ts"
import type { Receipt } from "../core/bench.ts"
import type { Lie } from "../core/docs.ts"
import type { Holding } from "../core/ledger.ts"
import type { Lot } from "../core/lots.ts"
import type { Probe } from "../core/probe.ts"
import type { Accusation, Ruling } from "../core/proof.ts"
import type { Sealed } from "../core/seal.ts"
import type { Weighed } from "../core/weigh.ts"
import type { Usage } from "../model/types.ts"

export type Stage =
  | "survey"
  | "docs"
  | "hunt"
  | "confront"
  | "prove"
  | "arbitrate"
  | "reckon"
  | "ledger"
  | "weigh"
  | "claims"
  | "forge"
  | "ask"

export interface Finding {
  id: string
  accusation: Accusation
  by: string
  state: "accused" | "on-trial" | "proven" | "disputed" | "dismissed"
  ruling?: Ruling
  reason?: string
  /** The run that printed the bug on untouched code. */
  receipt?: Sealed<Receipt>
  /** One plain sentence from the arbiter, who never saw the accuser's reasoning. */
  summary?: string
  severity?: "low" | "medium" | "high" | "critical"
}

export interface Reckoning {
  verdict: "guilty" | "clean" | "blind"
  proven: number
  /** Real behaviour that the arbiter thinks is intended. An opinion cannot clear it; a person has to. */
  disputed: number
  planted: number
  caught: number
  lotsRead: number
  lotsTotal: number
  lies: number
  /** What the verdict rests on, in one or two sentences. */
  because: string
}

/** One statement about a change, and what running the code said. */
export interface Tested {
  claim: string
  /** unchanged: true, but it was already true before the change. */
  state: "holds" | "false" | "unchanged" | "untested"
  note: string
  probe?: Probe
}

export interface Gate {
  name: string
  passed: boolean
  note: string
}

export interface Statement {
  text: string
  /** proven: a command showed it. cited: the quoted lines exist. rust: nothing supports it. */
  backing: "proven" | "cited" | "rust"
  note: string
}

export type Event =
  | { type: "stage"; stage: Stage; note: string }
  | { type: "seat"; seat: string; role: SeatName; state: "open" | "closed" | "failed"; note: string }
  | { type: "say"; seat: string; delta: string; anew: boolean }
  | { type: "tool"; seat: string; name: string; brief: string; failed?: boolean }
  | { type: "finding"; finding: Finding }
  | { type: "lots"; lots: Lot[] }
  | { type: "read"; path: string; from: number; to: number }
  | { type: "salt"; planted: number; caught: number }
  | { type: "progress"; done: number; total: number; what: string }
  | { type: "lies"; lies: Lie[] }
  | { type: "weighed"; result: Weighed }
  /** aside: worth keeping in view, but nobody asked for it. */
  | { type: "holding"; holding: Holding; aside?: boolean }
  | { type: "tested"; tested: Tested }
  | { type: "gate"; gate: Gate }
  | { type: "patch"; id: string; patch: string; summary: string }
  | { type: "answer"; statements: Statement[] }
  | { type: "usage"; usage: Usage; model: string }
  | { type: "note"; tone: "plain" | "good" | "warn" | "bad"; text: string }
  | { type: "reckoning"; reckoning: Reckoning }

export type Emit = (event: Event) => void

// What the screen knows. Events go in, nothing is asked, nothing is drawn here.

import type { Lie } from "../core/docs.ts"
import type { Holding } from "../core/ledger.ts"
import type { Part } from "../core/lots.ts"
import type { RankedPlace } from "../core/places.ts"
import type { Weighed } from "../core/weigh.ts"
import type { Event, Finding, Gate, Grade, Reckoning, Stage, Statement, Tested } from "../flow/events.ts"

export type Entry = { born: number } & (
  | { kind: "home" }
  | { kind: "user"; text: string }
  | { kind: "words"; text: string; tone: "plain" | "good" | "warn" | "bad" }
  | { kind: "stage"; stage: Stage; note: string }
  | { kind: "lies"; lies: Lie[] }
  | { kind: "finding"; finding: Finding }
  | { kind: "places"; places: RankedPlace[]; findings: Finding[]; total: number; reportPath: string }
  | { kind: "weighed"; results: Weighed[] }
  | { kind: "holdings"; holdings: Holding[] }
  | { kind: "tested"; tested: Tested }
  | { kind: "gate"; gate: Gate }
  | { kind: "answer"; statements: Statement[] }
  | { kind: "patch"; id: string; patch: string; summary: string }
  | { kind: "reckoning"; reckoning: Reckoning }
  | { kind: "plate"; plate: Plate }
  | { kind: "help" }
)

export interface SeatRow {
  seat: string
  state: "open" | "closed" | "failed"
  doing: string
  saying: string
  at: number
}

/** The code under audit, one long plate of rust. Reading a line scrapes it bare. */
export interface Plate {
  files: (Part & { start: number })[]
  total: number
  /** When each line was last read, or 0. */
  readAt: Float64Array
}

export interface Docketed {
  finding: Finding
  at: number
}

export interface Run {
  words: string
  startedAt: number
  stage?: Stage
  stageAt: number
  note: string
  seats: Map<string, SeatRow>
  progress?: { done: number; total: number; what: string }
}

export interface State {
  entries: Entry[]
  run?: Run
  docket: Map<string, Docketed>
  dismissed: number
  salt: { planted: number; caught: number; grades: Grade[]; at: number }
  holdings: Map<string, Holding>
  tokens: number
  model?: string
  plate?: Plate
}

export const freshState = (now: number): State => ({
  entries: [{ kind: "home", born: now }],
  docket: new Map(),
  dismissed: 0,
  salt: { planted: 0, caught: 0, grades: [], at: 0 },
  holdings: new Map(),
  tokens: 0,
})

export function begin(state: State, words: string, now: number): void {
  state.entries.push({ kind: "user", text: words, born: now })
  state.run = { words, startedAt: now, stageAt: now, note: "", seats: new Map() }
}

export function absorb(state: State, event: Event, now: number): void {
  const { run } = state
  const add = (entry: Entry) => state.entries.push(entry)
  /** Lists grow inside one entry instead of making a new one for each item. */
  const last = state.entries.at(-1)
  switch (event.type) {
    case "stage":
      if (run) Object.assign(run, { stage: event.stage, stageAt: now, note: event.note })
      if (run) delete run.progress
      add({ kind: "stage", stage: event.stage, note: event.note, born: now })
      return
    case "seat": {
      if (event.state === "open")
        run?.seats.set(event.seat, { seat: event.seat, state: "open", doing: "taking a seat", saying: "", at: now })
      else {
        const row = run?.seats.get(event.seat)
        if (row) Object.assign(row, { state: event.state, doing: event.note, saying: "", at: now })
        if (event.state === "failed")
          add({ kind: "words", tone: "warn", text: `${event.seat}: ${event.note}`, born: now })
      }
      return
    }
    case "say": {
      const row = run?.seats.get(event.seat)
      if (row) row.saying = `${event.anew ? "" : row.saying}${event.delta}`.slice(-240)
      return
    }
    case "tool": {
      const row = run?.seats.get(event.seat)
      if (row) Object.assign(row, { doing: `${event.name} ${event.brief}${event.failed ? " (refused)" : ""}`, at: now })
      return
    }
    case "lots": {
      state.docket.clear()
      state.dismissed = 0
      let start = 0
      const files = event.lots
        .flatMap((lot) => lot.files)
        .map((f) => {
          const file = { ...f, start }
          start += f.lines
          return file
        })
      state.plate = { files, total: start, readAt: new Float64Array(start) }
      add({ kind: "plate", plate: state.plate, born: now })
      return
    }
    case "read": {
      // Staggered, so the scraper is seen moving along the plate.
      for (const { path, from, lines, start } of state.plate?.files ?? [])
        if (path === event.path)
          for (let n = Math.max(event.from, from); n <= Math.min(event.to, from + lines - 1); n++)
            state.plate!.readAt[start + n - from] = now + (n - event.from) * 12
      return
    }
    case "salt":
      state.salt = {
        planted: event.planted,
        caught: event.caught,
        grades: event.grades,
        at: event.caught > state.salt.caught ? now : state.salt.at,
      }
      return
    case "progress":
      if (run) run.progress = { done: event.done, total: event.total, what: event.what }
      return
    case "lies":
      if (event.lies.length === 0) return
      if (last?.kind === "lies") last.lies = [...last.lies, ...event.lies]
      else add({ kind: "lies", lies: [...event.lies], born: now })
      return
    case "finding": {
      const finding = { ...event.finding }
      const before = state.docket.get(finding.id)
      const moved = before?.finding.state !== finding.state
      state.docket.set(finding.id, { finding, at: moved ? now : before!.at })
      if (finding.state === "dismissed" && moved) state.dismissed++
      const judged =
        (finding.state === "proven" || finding.state === "disputed") && finding.summary && !before?.finding.summary
      if (judged || (finding.state === "dismissed" && moved)) add({ kind: "finding", finding, born: now })
      return
    }
    case "places":
      add({
        kind: "places",
        places: event.places,
        findings: event.findings,
        total: event.total,
        reportPath: event.reportPath,
        born: now,
      })
      return
    case "weighed":
      // A grade can change once every test has one.
      if (last?.kind === "weighed")
        last.results = [...last.results.filter((r) => r.test !== event.result.test), event.result]
      else add({ kind: "weighed", results: [event.result], born: now })
      return
    case "holding":
      state.holdings.set(event.holding.claim.id, event.holding)
      if (event.aside) return
      if (last?.kind === "holdings") last.holdings.push(event.holding)
      else add({ kind: "holdings", holdings: [event.holding], born: now })
      return
    case "tested":
      add({ kind: "tested", tested: event.tested, born: now })
      return
    case "gate":
      add({ kind: "gate", gate: event.gate, born: now })
      return
    case "patch":
      add({ kind: "patch", id: event.id, patch: event.patch, summary: event.summary, born: now })
      return
    case "answer":
      add({ kind: "answer", statements: event.statements, born: now })
      return
    case "usage":
      state.tokens += event.usage.input + event.usage.output
      state.model = event.model
      return
    case "note":
      add({ kind: "words", tone: event.tone, text: event.text, born: now })
      return
    case "reckoning":
      add({ kind: "reckoning", reckoning: event.reckoning, born: now })
      return
  }
}

// Plays the demo audit against a made-up clock, so a frame does not depend on how fast the machine is.
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { COMMANDS } from "../src/commands.ts"
import { loadSettings } from "../src/config.ts"
import { findJail } from "../src/core/bench.ts"
import { RELIQUARY } from "../src/demo/reliquary.ts"
import { demoModel } from "../src/demo/script.ts"
import type { Event } from "../src/flow/events.ts"
import { Budget } from "../src/seats/run.ts"
import { drawFrame, type Frame, type View } from "../src/ui/frame.ts"
import { absorb, begin, freshState } from "../src/ui/state.ts"

export interface Beat {
  at: number
  do: (view: View, at: number) => void
}

export const T0 = 1_000_000

/** How long each kind of event is given on the made-up clock. */
const LASTS: Partial<Record<Event["type"], number>> = {
  say: 60,
  tool: 260,
  stage: 1100,
  finding: 420,
  salt: 60,
  lies: 500,
  reckoning: 0,
  holding: 160,
  weighed: 420,
  answer: 400,
  gate: 400,
}

export async function perform(lines: string[], start: number): Promise<{ beats: Beat[]; end: number }> {
  const root = await mkdtemp(join(tmpdir(), "stage-"))
  for (const [path, body] of Object.entries(RELIQUARY)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await Bun.write(join(root, path), body)
  }
  const settings = { ...(await loadSettings(root)), lot: 60, parallel: 2 }
  const beats: Beat[] = []
  let at = start
  for (const words of lines) {
    const [name, ...rest] = words.startsWith("/") ? words.slice(1).split(" ") : ["ask", words]
    for (const [i] of [...words].entries()) {
      const typed = words.slice(0, i + 1)
      beats.push({ at: at + i * 55, do: (view) => (view.composer = { text: typed, cursor: typed.length }) })
    }
    at += words.length * 55 + 350
    beats.push({
      at,
      do: (view, now) => {
        view.composer = { text: "", cursor: 0 }
        begin(view.state, words, now)
      },
    })
    const events: Event[] = []
    const outcome = await COMMANDS.find((c) => c.name === name)!.run(
      {
        root,
        settings,
        model: demoModel(0),
        budget: new Budget(1e9),
        jail: findJail(true),
        signal: new AbortController().signal,
        emit: (event) => events.push(structuredClone(event)),
      },
      { words: name === "ask" ? [words] : rest, flags: {} },
    )
    for (const event of events) {
      const pieces: Event[] =
        event.type === "say"
          ? event.delta.split(/(?<= )/).map((delta, i) => ({ ...event, delta, anew: event.anew && i === 0 }))
          : [event]
      for (const piece of pieces) {
        beats.push({ at, do: (view, now) => absorb(view.state, piece, now) })
        at += LASTS[piece.type] ?? 40
      }
    }
    beats.push({
      at: at + 200,
      do: (view, now) => {
        delete view.state.run
        if (view.state.entries.at(-1)?.kind !== "reckoning")
          view.state.entries.push({
            kind: "words",
            text: outcome.words,
            tone: outcome.exit === 0 ? "plain" : "warn",
            born: now,
          })
      },
    })
    at += 4200
  }
  await rm(root, { recursive: true, force: true })
  return { beats, end: at }
}

export function player(beats: Beat[], width: number, height: number): (at: number) => { frame: Frame; view: View } {
  const view: View = {
    state: freshState(T0),
    composer: { text: "", cursor: 0 },
    scroll: 0,
    picked: undefined,
    open: undefined,
    menu: undefined,
    startedAt: T0,
    calm: false,
    model: "demo, no model",
    sandbox: "sandboxed",
    project: "reliquary",
    version: "0.1.0",
    demo: true,
    leaving: false,
  }
  let next = 0
  return (at) => {
    while (next < beats.length && beats[next]!.at <= at) {
      const beat = beats[next++]!
      beat.do(view, beat.at)
    }
    return { frame: drawFrame(view, width, height, at), view }
  }
}

// The lying demo project on disk, and a run of any flow on it with scripted seats.
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { loadSettings, type SeatName } from "../src/config.ts"
import { findJail } from "../src/core/bench.ts"
import { RELIQUARY } from "../src/demo/reliquary.ts"
import { demoModel } from "../src/demo/script.ts"
import type { RunContext } from "../src/flow/context.ts"
import type { Event } from "../src/flow/events.ts"
import { type Script, scriptedModel } from "../src/model/scripted.ts"
import { Budget } from "../src/seats/run.ts"

// Whoever runs the tests has settings of their own.
process.env.XDG_CONFIG_HOME = join(tmpdir(), "ripper-test-no-config")

export interface Stand extends RunContext, AsyncDisposable {
  events: Event[]
  write: (path: string, body: string) => Promise<unknown>
  git: (...args: string[]) => void
}

/** Seats without a script of their own are played by the demo. */
export async function stand(scripts: Partial<Record<SeatName, Script>> = {}): Promise<Stand> {
  const root = await mkdtemp(join(tmpdir(), "ripper-test-"))
  const write = async (path: string, body: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await Bun.write(join(root, path), body)
  }
  for (const [path, body] of Object.entries(RELIQUARY)) await write(path, body)
  const events: Event[] = []
  const demo = demoModel(0)
  return {
    root,
    write,
    events,
    settings: { ...(await loadSettings(root)), lot: 60 },
    model: (seat) => (scripts[seat] ? scriptedModel("test/scripted", scripts[seat]) : demo(seat)),
    budget: new Budget(1e9),
    jail: findJail(true),
    signal: new AbortController().signal,
    emit: (event) => events.push(structuredClone(event)),
    git: (...args) => {
      const { exitCode, stderr } = Bun.spawnSync(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
        { cwd: root },
      )
      if (exitCode !== 0) throw new Error(stderr.toString())
    },
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  }
}

#!/usr/bin/env bun
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import manifest from "../package.json" with { type: "json" }
import { COMMANDS, Misuse, readArgs } from "./commands.ts"
import { loadSettings, modelFor, NoModel } from "./config.ts"
import { findJail, NoJail } from "./core/bench.ts"
import { RELIQUARY } from "./demo/reliquary.ts"
import { demoModel } from "./demo/script.ts"
import { examine } from "./doctor.ts"
import type { RunContext } from "./flow/context.ts"
import { painter, plainLog, tame } from "./plain.ts"
import { Budget } from "./seats/run.ts"

const HELP = `ripper ${manifest.version}
An adversarial coding harness. It believes no document, no test and no previous agent.

  ripper                          open the terminal UI here
  ripper demo                     watch it work on a project full of lies, without a model
${COMMANDS.map((c) => `  ripper ${c.usage.padEnd(24)} ${c.usage.length > 24 ? `\n${" ".repeat(34)}` : ""}${c.help}`).join("\n")}
  ripper doctor [--call]          say what is missing

  --spend N     stop once the models have cost N dollars
  --json        print the result as JSON
  --calm        no motion
  --no-sandbox  let model-written commands run unconfined when bubblewrap is missing

Exit codes: 0 nothing speaks against it, 1 something was shown to be wrong,
2 the run is no evidence either way, 3 it could not start.`

async function main(argv: string[]): Promise<number> {
  const call = argv.includes("--call")
  const { words, flags } = readArgs(argv.filter((a) => a !== "--call"))
  const [name, ...rest] = words
  if (flags.help) return say(HELP)
  if (flags.version) return say(manifest.version)

  const demo = name === "demo"
  const root = demo ? await raiseReliquary() : process.cwd()
  try {
    const settings = await loadSettings(root)
    if (demo) settings.lot = 60
    if (flags.calm || process.env.NO_MOTION) settings.calm = true
    if (flags.spend !== undefined) settings.spend = Number(flags.spend)
    if (settings.spend !== undefined && (Number.isNaN(settings.spend) || settings.spend <= 0))
      throw new Misuse("--spend takes a number above 0.")
    const stop = new AbortController()
    const context = (emit: RunContext["emit"], signal: AbortSignal): RunContext => ({
      root,
      settings,
      model: demo ? demoModel(process.stdout.isTTY ? 22 : 0) : (seat) => modelFor(settings, seat),
      budget: new Budget(settings.tokens, settings.prices, settings.spend),
      jail: findJail(demo || flags["no-sandbox"] === true),
      signal,
      emit,
    })

    if (name === "doctor") {
      const symptoms = await examine(root, settings, call)
      if (flags.json) console.log(JSON.stringify(symptoms, null, 2))
      const paint = painter(process.stdout.isTTY)
      const newline = `\n${" ".repeat(15)}`
      for (const { what, well, note } of flags.json ? [] : symptoms) {
        const state = paint(well ? "verdigris" : "blood", well ? "well" : "ill ")
        console.log(`${state}  ${what.padEnd(8)} ${tame(note).replaceAll("\n", newline)}`)
      }
      return symptoms.every((s) => s.well) ? 0 : 1
    }
    if ((name === undefined || demo) && process.stdout.isTTY && process.stdin.isTTY && !flags.json) {
      const { openTerminal } = await import("./ui/app.ts")
      return await openTerminal({ root, settings, demo, context })
    }
    const command = COMMANDS.find((c) => c.name === (demo ? "audit" : name))
    if (!command)
      return complain(
        name
          ? `There is no command called ${name}. Try ripper --help.`
          : "The terminal UI needs a terminal. Try ripper --help.",
      )

    // However it is told to stop, what it has found so far is still written to .ripper/runs.
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => stop.abort())
    const log = plainLog(
      (line) => process.stderr.write(`${line}\n`),
      process.stderr.isTTY && !process.env.NO_COLOR,
      process.env.RIPPER_VERBOSE !== undefined,
    )
    const ctx = context(log, stop.signal)
    if (!demo) for (const seat of command.seats({ words: rest, flags })) modelFor(settings, seat)
    const outcome = await command.run(ctx, { words: demo ? [] : rest, flags }).catch((error) => {
      if (stop.signal.aborted) return undefined
      throw error
    })
    if (outcome && flags.json) console.log(JSON.stringify(outcome.data, null, 2))
    if (!outcome || stop.signal.aborted) {
      console.error("Stopped before the end, so there is no verdict.")
      return 2
    }
    if (!flags.json) console.log(tame(outcome.words))
    return outcome.exit
  } finally {
    if (demo) await rm(root, { recursive: true, force: true })
  }
}

function say(text: string): number {
  console.log(text)
  return 0
}

function complain(text: string): number {
  console.error(tame(text))
  return 3
}

async function raiseReliquary(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "reliquary-"))
  for (const [path, body] of Object.entries(RELIQUARY)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await Bun.write(join(root, path), body)
  }
  return root
}

process.exitCode = await main(process.argv.slice(2)).catch((error) => {
  if (error instanceof Misuse || error instanceof NoModel || error instanceof NoJail) return complain(error.message)
  return complain(process.env.RIPPER_DEBUG ? (error.stack ?? String(error)) : `ripper: ${error.message}`)
})

// Joins the keyboard, the commands and the frame.
import { basename } from "node:path"
import manifest from "../../package.json" with { type: "json" }
import { COMMANDS, type Outcome, readArgs } from "../commands.ts"
import { modelFor, type Settings } from "../config.ts"
import { Ledger } from "../core/ledger.ts"
import { survey } from "../core/tree.ts"
import { lastReport } from "../flow/audit.ts"
import type { RunContext } from "../flow/context.ts"
import { type Canvas, depthOf, flush } from "./canvas.ts"
import { docketOf, drawFrame, type Frame, type View } from "./frame.ts"
import { absorb, begin, freshState } from "./state.ts"
import { type Key, openRawTerminal } from "./terminal.ts"

export interface TerminalOptions {
  root: string
  settings: Settings
  demo: boolean
  context: (emit: RunContext["emit"], signal: AbortSignal) => RunContext
}

const HERE = [
  { name: "help", usage: "help", help: "Keys" },
  { name: "clear", usage: "clear", help: "Empty the screen" },
  { name: "quit", usage: "quit", help: "Leave" },
]
const MENU = [...COMMANDS, ...HERE]
const FRAME_MS = 33

export async function openTerminal({ root, settings, demo, context }: TerminalOptions): Promise<number> {
  const depth = depthOf(process.env)
  const view: View = {
    state: freshState(Date.now()),
    composer: { text: "", cursor: 0 },
    scroll: 0,
    picked: undefined,
    open: undefined,
    menu: undefined,
    startedAt: Date.now(),
    calm: settings.calm || depth === "none",
    model: demo ? "demo, no model" : settingsModel(settings),
    sandbox: { bwrap: "sandboxed", none: "NO SANDBOX", missing: "no sandbox: bubblewrap is missing" }[
      context(() => {}, new AbortController().signal).jail ?? "missing"
    ],
    project: demo ? "reliquary" : basename(root),
    version: manifest.version,
    demo,
    leaving: false,
  }
  await remember(view, root)

  let running: AbortController | undefined
  let frame: Frame | undefined
  let drawn: Canvas | undefined
  let timer: Timer | undefined
  let leave: (code: number) => void = () => {}
  const left = new Promise<number>((resolve) => {
    leave = resolve
  })
  const history: string[] = []
  const asked: string[] = []
  let recall = 0

  const draw = () => {
    timer = undefined
    const { width, height } = terminal.size()
    frame = drawFrame(view, width, height, Date.now())
    const data = flush(frame.canvas, drawn, depth)
    drawn = frame.canvas
    if (data) terminal.write(data)
    if (frame.moving) redraw()
  }
  const redraw = () => {
    timer ??= setTimeout(draw, FRAME_MS)
  }

  const type = (text: string, cursor = text.length) => {
    view.composer = { text, cursor }
    const typed = /^\/(\S*)$/.exec(text)?.[1]
    const commands = typed === undefined ? [] : MENU.filter((c) => c.name.startsWith(typed))
    view.menu = commands.length > 0 ? { commands, at: 0 } : undefined
  }

  const run = async (words: string) => {
    const [name = "", ...rest] = words.startsWith("/") ? shellWords(words.slice(1)) : ["ask", words]
    if (name === "quit" || name === "exit") return leave(0)
    if (name === "clear") {
      view.state.entries = [{ kind: "home", born: 0 }]
      return
    }
    const { state } = view
    if (name === "help") {
      state.entries.push({ kind: "help", born: Date.now() })
      return
    }
    begin(state, words, Date.now())
    const say = (text: string, tone: "plain" | "warn" | "bad") =>
      state.entries.push({ kind: "words", text, tone, born: Date.now() })
    running = new AbortController()
    try {
      const ctx = context((event) => {
        absorb(state, event, Date.now())
        redraw()
      }, running.signal)
      const outcome = await carryOut(ctx, name, name === "ask" ? words.replace(/^\/ask\s+/, "") : rest)
      // An audit's verdict has said it all. The audit inside a build has not.
      const spoken = name === "audit" && state.entries.at(-1)?.kind === "reckoning"
      if (running.signal.aborted) say("Stopped.", "warn")
      else if (!spoken) say(outcome.words, outcome.exit === 0 ? "plain" : "warn")
    } catch (error) {
      if (running.signal.aborted) say("Stopped.", "warn")
      else say((error as Error).message, "bad")
    } finally {
      running = undefined
      delete state.run
      redraw()
    }
  }

  const send = () => {
    const words = view.composer.text.trim()
    if (words === "" || running) return
    history.push(words)
    recall = history.length
    if (!words.startsWith("/")) asked.push(words)
    type("")
    view.scroll = 0
    view.open = undefined
    view.picked = undefined
    void run(words)
  }

  const docket = () => docketOf(view.state, Date.now())
  const step = (by: number) => {
    const all = docket()
    if (all.length === 0) return
    const at = view.open ? all.findIndex((d) => d.finding.id === view.open) : (view.picked ?? 0)
    const next = (at + by + all.length) % all.length
    if (view.picked !== undefined) view.picked = next
    if (view.open) [view.open, view.scroll] = [all[next]!.finding.id, 0]
  }
  const fix = (id: string | undefined) => {
    if (!id || running) return
    view.open = undefined
    view.picked = undefined
    view.composer.text = `/fix ${id}`
    send()
  }

  const onKey = (key: Key) => {
    redraw()
    if (key.type !== "key" || !(key.name === "c" && key.ctrl)) view.leaving = false
    const { composer, menu } = view
    if (key.type === "wheel") return scrollBy(key.by)
    if (key.type === "click") {
      const hit = frame && key.x >= frame.railAt ? frame.docketRows.find((row) => row.y === key.y) : undefined
      if (hit) [view.open, view.scroll] = [view.open === hit.id ? undefined : hit.id, 0]
      return
    }
    if (key.type === "text") {
      const chosen = view.open ?? (view.picked === undefined ? undefined : docket()[view.picked]?.finding.id)
      if (chosen && key.text === "f") return fix(chosen)
      if (chosen && composer.text === "" && key.text === "q") return back()
      if (view.picked !== undefined) view.picked = undefined
      return type(
        composer.text.slice(0, composer.cursor) + key.text + composer.text.slice(composer.cursor),
        composer.cursor + key.text.length,
      )
    }
    const at = composer.cursor
    const before = composer.text.slice(0, at)
    const after = composer.text.slice(at)
    if (key.ctrl) {
      if (key.name === "c") {
        if (running) running.abort()
        else if (composer.text !== "") type("")
        else if (view.leaving) leave(0)
        else view.leaving = true
      } else if (key.name === "d" && composer.text === "") leave(0)
      else if (key.name === "l") drawn = undefined
      else if (key.name === "u") type(after, 0)
      else if (key.name === "k") type(before)
      else if (key.name === "a") composer.cursor = 0
      else if (key.name === "e") composer.cursor = composer.text.length
      else if (key.name === "w") {
        const kept = before.replace(/\S+\s*$/, "")
        type(kept + after, kept.length)
      }
      return
    }
    switch (key.name) {
      case "enter":
        if (key.alt) return type(`${before}\n${after}`, at + 1)
        if (view.picked !== undefined) {
          const chosen = docket()[view.picked]
          if (chosen) [view.open, view.scroll] = [chosen.finding.id, 0]
          return
        }
        if (menu && composer.text !== `/${menu.commands[menu.at]!.name}`) return choose()
        return send()
      case "tab":
        if (menu) return choose()
        if (view.picked !== undefined) view.picked = undefined
        else if (docket().length > 0) view.picked = 0
        return
      case "escape":
        return back()
      case "backspace": {
        const kept = [...before].slice(0, -1).join("")
        return type(kept + after, kept.length)
      }
      case "delete":
        return type(before + [...after].slice(1).join(""), at)
      case "left":
        if (view.open) return step(-1)
        composer.cursor -= [...before].at(-1)?.length ?? 0
        return
      case "right":
        if (view.open) return step(1)
        composer.cursor += [...after][0]?.length ?? 0
        return
      case "home":
        composer.cursor = 0
        return
      case "end":
        composer.cursor = composer.text.length
        view.scroll = 0
        return
      case "pageup":
        return scrollBy(-Math.floor(terminal.size().height / 2))
      case "pagedown":
        return scrollBy(Math.floor(terminal.size().height / 2))
      case "up":
      case "down": {
        const by = key.name === "up" ? -1 : 1
        if (menu) menu.at = (menu.at + by + menu.commands.length) % menu.commands.length
        else if (view.open) scrollBy(by * 2)
        else if (view.picked !== undefined) step(by)
        else if (history.length > 0) {
          recall = Math.min(history.length, Math.max(0, recall + by))
          type(history[recall] ?? "")
          view.menu = undefined
        }
        return
      }
    }
  }
  const choose = () => {
    const { menu } = view
    if (!menu) return
    const command = menu.commands[menu.at]!
    const wants = command.usage.includes(" ")
    type(`/${command.name}${wants ? " " : ""}`)
    view.menu = undefined
    // Anything that works without an argument runs at once.
    if (!/ (<|"|--pr)/.test(command.usage)) send()
  }
  const back = () => {
    if (view.menu) view.menu = undefined
    else if (view.open) [view.open, view.scroll] = [undefined, 0]
    else view.picked = undefined
  }
  const scrollBy = (rows: number) => {
    // A finding is read from its top, the transcript from its end.
    const next = view.scroll + (view.open ? rows : -rows)
    view.scroll = Math.max(0, Math.min(frame?.overflow ?? 0, next))
  }

  const terminal = openRawTerminal(onKey, () => {
    drawn = undefined
    redraw()
  })
  const crash = (error: unknown) => {
    terminal.close()
    console.error(error)
    process.exit(1)
  }
  process.once("uncaughtException", crash)
  process.once("unhandledRejection", crash)
  draw()
  const code = await left
  running?.abort()
  if (timer) clearTimeout(timer)
  terminal.close()
  return code
}

/** Runs what was typed. A question is one text, and everything else has words and flags. */
async function carryOut(ctx: RunContext, name: string, said: string | string[]): Promise<Outcome> {
  const command = COMMANDS.find((c) => c.name === name)
  if (!command) throw new Error(`There is no command called /${name}. Type / to see them.`)
  const args = typeof said === "string" ? { words: [said], flags: {} } : readArgs(said)
  if (args.flags.spend !== undefined)
    throw new Error("--spend is set when starting ripper, not inside a terminal command.")
  return command.run(ctx, args)
}

/** Picks up what an earlier session proved here, so the docket and the ledger are not empty. */
async function remember({ state }: View, root: string): Promise<void> {
  const tree = await survey(root)
  for (const holding of (await Ledger.open(root)).holdings(tree)) state.holdings.set(holding.claim.id, holding)
  const report = await lastReport(root)
  // A report is only true of the tree it was made on.
  if (!report || report.tree !== tree.print) return
  for (const finding of report.findings)
    if (finding.state !== "dismissed") state.docket.set(finding.id, { finding, at: 0 })
  const { planted, caught, grades } = report.reckoning
  // A report from before the kinds were told apart has none.
  state.salt = { planted, caught, grades: grades ?? [], at: 0 }
}

function settingsModel(settings: Settings): string {
  try {
    return modelFor(settings, "hunter").id
  } catch {
    return "no model set, see ripper doctor"
  }
}

export function shellWords(text: string): string[] {
  return [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!)
}

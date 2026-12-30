// One frame of the whole screen, as a function of what is known and the time.
import type { Command } from "../commands.ts"
import { type Finding, PLANTED } from "../flow/events.ts"
import { Canvas } from "./canvas.ts"
import { ashen, embers, heated, rule, rustBar, spinner } from "./effects.ts"
import { drawEntry, drawFinding, NUMERALS, type Scene, STAGES, settlesAfter } from "./entries.ts"
import {
  clamp,
  fit,
  HUE,
  type Ink,
  joined,
  type Line,
  label,
  line,
  mix,
  type Rgb,
  ramp,
  speck,
  spread,
  wrap,
} from "./ink.ts"
import type { Docketed, Entry, Run, State } from "./state.ts"

export interface Composer {
  text: string
  cursor: number
}

export interface View {
  state: State
  composer: Composer
  /** Rows scrolled up from the end. */
  scroll: number
  /** Index into the docket while it has the keyboard, or undefined. */
  picked: number | undefined
  /** The finding shown in place of the transcript. */
  open: string | undefined
  menu: { commands: Pick<Command, "name" | "usage" | "help">[]; at: number } | undefined
  startedAt: number
  calm: boolean
  model: string
  sandbox: string
  project: string
  version: string
  demo: boolean
  /** Set once ctrl+c has been pressed with nothing left to stop. */
  leaving: boolean
}

export interface Frame {
  canvas: Canvas
  /** Something is still moving, so another frame is worth drawing. */
  moving: boolean
  /** Rows of transcript that do not fit, the furthest one can scroll. */
  overflow: number
  /** Screen rows of the docket, for the mouse. */
  docketRows: { y: number; id: string }[]
  railAt: number
}

const RAIL = 36
const ink = (fg: Rgb, bold = false): Ink => ({ fg, bold })
const ash = ink(HUE.ash)
const soot = ink(HUE.soot)

/** Drawings of entries that have stopped moving, so a long transcript costs nothing. */
const kept = new WeakMap<Entry, { width: number; size: number; rows: Line[] }>()

const sizeOf = (entry: Entry) =>
  entry.kind === "lies"
    ? entry.lies.length
    : entry.kind === "weighed"
      ? entry.results.length
      : entry.kind === "holdings"
        ? entry.holdings.length
        : 0

/** What the docket lists: everything still standing, plus what is turning to ash right now. */
export function docketOf(state: State, now: number): Docketed[] {
  const order: Finding["state"][] = ["proven", "disputed", "on-trial", "accused", "dismissed"]
  return [...state.docket.values()]
    .filter(({ finding, at }) => finding.state !== "dismissed" || now - at < 1600)
    .sort((a, b) => order.indexOf(a.finding.state) - order.indexOf(b.finding.state))
}

export function drawFrame(view: View, width: number, height: number, clock: number): Frame {
  const { state, calm } = view
  // Calm mode draws every effect at its end.
  const now = calm ? clock + 1e7 : clock
  const canvas = new Canvas(width, height)
  const quiet = !state.run && state.entries.length === 1 && state.docket.size + state.holdings.size === 0
  const rail = width >= 104 && !quiet ? RAIL : 0
  const inner = width - rail - 2
  const column = Math.min(inner, 112)
  let moving = !calm && (state.run !== undefined || now - view.startedAt < 6000)

  canvas.put(
    1,
    0,
    spread(
      joined(line("◆ ", ink(HUE.blood)), line("ripper", ink(HUE.bone, true)), line(`  ${view.project}`, ash)),
      label("++ trust nothing ++", soot),
      width - 2,
    ),
  )
  canvas.put(0, 1, rule(width))

  const foot = drawComposer(canvas, view, now)
  const panel = state.run ? drawRun(state.run, column, clock, calm) : []
  const panelTop = foot - panel.length
  for (const [i, row] of panel.entries()) canvas.put(1, panelTop + i, row)

  const top = 2
  const room = Math.max(0, panelTop - top)
  const scene: Scene = {
    width: column,
    height,
    now,
    state,
    project: view.project,
    version: view.version,
    demo: view.demo,
  }
  const opened = view.open === undefined ? undefined : state.docket.get(view.open)
  const rows: Line[] = []
  if (opened) rows.push(...drawFinding(opened.finding, column, now, opened.at))
  else
    for (const entry of state.entries) {
      const old = kept.get(entry)
      const size = sizeOf(entry)
      if (old && old.width === column && old.size === size) {
        rows.push(...old.rows)
        continue
      }
      const drawn = drawEntry(entry, scene)
      rows.push(...drawn)
      if (now - entry.born > settlesAfter(entry, drawn.length) && !(entry.kind === "plate" && state.run))
        kept.set(entry, { width: column, size, rows: drawn })
      else if (!calm) moving = true
    }
  const overflow = Math.max(0, rows.length - room)
  const scroll = clamp(view.scroll, 0, overflow)
  const from = opened ? scroll : overflow - scroll
  for (const [i, row] of rows.slice(from, from + room).entries()) canvas.put(1, top + i, row)
  if (from + room < rows.length && !opened)
    canvas.put(
      1,
      panelTop - 1,
      spread([], line(` ${rows.length - from - room} more below ↓ `, { fg: HUE.void, bg: HUE.rust }), column),
    )

  const docketRows: Frame["docketRows"] = []
  const railAt = width - rail
  if (rail > 0) moving = drawRail(canvas, view, railAt + 2, top, foot - top, now, docketRows) || moving

  if (!calm) {
    const lit = now - view.startedAt
    if (lit < 3400) embers(canvas, lit, Math.round((width / 3) * clamp((3400 - lit) / 1400)))
    const last = state.entries.at(-1)
    const doom = last?.kind === "words" ? state.entries.at(-2) : last
    if (doom?.kind === "reckoning" && doom.reckoning.verdict === "guilty" && now - doom.born < 4200)
      embers(canvas, now - doom.born, Math.round((width / 4) * clamp((4200 - now + doom.born) / 1500)))
  }
  if (view.menu) drawMenu(canvas, view.menu, foot)
  return { canvas, moving, overflow, docketRows, railAt }
}

/** Draws from the bottom up and returns the row its top hairline is on. */
function drawComposer(canvas: Canvas, view: View, now: number): number {
  const { width, height } = canvas
  const { state, composer } = view
  const text = composer.text
  const wrapped = wrapInput(text, composer.cursor, width - 5)
  // The last six rows, or six from the cursor on when it is further up.
  const above = Math.min(Math.max(0, wrapped.rows.length - 6), wrapped.y)
  const shown = wrapped.rows.slice(above, above + 6)
  const top = height - shown.length - 3
  const focus = view.picked === undefined && view.open === undefined
  canvas.put(0, top, rule(width, focus ? mix(HUE.rule, HUE.blood, 0.45) : HUE.rule))
  for (const [i, row] of shown.entries()) {
    canvas.put(1, top + 1 + i, line(i + above === 0 ? "›" : " ", ink(focus ? HUE.blood : HUE.soot, true)))
    canvas.put(3, top + 1 + i, row)
  }
  if (text === "")
    canvas.put(
      3,
      top + 1,
      line(state.run ? "it is working. ctrl+c stops it" : "ask about the code, or / for a command", soot),
    )
  if (focus) {
    const y = top + 1 + wrapped.y - above
    const under = canvas.at(3 + wrapped.x, y)
    const beat = view.calm ? 1 : 0.65 + 0.35 * Math.sin(now / 260)
    canvas.put(3 + wrapped.x, y, [{ c: under?.c || " ", fg: HUE.void, bg: mix(HUE.gore, HUE.blood, beat) }])
  }
  canvas.put(0, height - 2, rule(width))
  const narrow = canvas.width < 104
  const parts = [
    view.model,
    view.sandbox,
    `${state.tokens < 1000 ? state.tokens : `${(state.tokens / 1000).toFixed(state.tokens < 1e5 ? 1 : 0)}k`} tokens`,
    ...(narrow && state.docket.size > 0
      ? [`docket ${docketOf(state, now).length}`, `salt ${state.salt.caught}/${state.salt.planted}`]
      : []),
  ]
  const hint = view.leaving
    ? line("ctrl+c again to leave ", ink(HUE.brass))
    : view.open
      ? line("f has it fixed   ←→ others   esc back ", soot)
      : view.picked !== undefined
        ? line("enter opens it   f has it fixed   esc back ", soot)
        : line(`${state.docket.size > 0 ? "tab docket   " : ""}/help keys `, soot)
  canvas.put(1, height - 1, spread(line(parts.join("  ·  "), soot), hint, width - 2))
  return top
}

export function wrapInput(text: string, cursor: number, width: number): { rows: Line[]; x: number; y: number } {
  const rows: Line[] = [[]]
  let [x, y] = [0, 0]
  let offset = 0
  for (const char of [...text, ""]) {
    if (offset === cursor) [x, y] = [rows.at(-1)!.length, rows.length - 1]
    offset += char.length
    if (char === "\n") rows.push([])
    else {
      const glyphs = line(char, ink(HUE.bone))
      if (rows.at(-1)!.length + glyphs.length > width) rows.push([])
      rows.at(-1)!.push(...glyphs)
    }
  }
  return { rows, x: Math.min(x, width), y }
}

/** The rite in progress: where it stands, and who is doing what. */
function drawRun(run: Run, width: number, now: number, calm: boolean): Line[] {
  const at = STAGES.findIndex((s) => s.stage === run.stage)
  const glow = calm ? 0.5 : 0.5 + 0.5 * Math.sin(now / 230)
  const strip: Line = []
  if (at >= 0)
    for (const [i, { name }] of STAGES.entries()) {
      const hue = i < at ? HUE.steel : i === at ? mix(HUE.rust, HUE.molten, glow) : HUE.soot
      strip.push(
        ...line(width > 106 || i === at ? `${NUMERALS[i]} ${name.toUpperCase()}` : NUMERALS[i]!, ink(hue, i === at)),
      )
      if (i < STAGES.length - 1) strip.push(...line(i < at ? " ━━ " : " ── ", ink(i < at ? HUE.steel : HUE.rule)))
    }
  const seconds = Math.floor((now - run.startedAt) / 1000)
  const clock = line(`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`, ink(HUE.soot))
  const rows: Line[] = [[], spread(strip.length > 0 ? strip : line(run.note, ash), clock, width)]
  if (run.progress) {
    const { done, total, what } = run.progress
    const across = Math.min(36, width - 34)
    const filled = (done / Math.max(1, total)) * across
    const bar = Array.from({ length: across }, (_, x) => ({
      c: x < filled ? "█" : "░",
      fg: x < filled ? ramp([HUE.scale, HUE.rust, HUE.molten], (x + 1) / filled - (calm ? 0 : 0.15 * glow)) : HUE.rule,
    }))
    rows.push(joined(bar, line(`  ${done} of ${total} ${what}`, ash)))
  }
  const seats = [...run.seats.values()].filter((s) => s.state === "open" || now - s.at < 1500)
  const names = Math.max(0, ...seats.map((s) => s.seat.length))
  for (const [i, s] of seats.slice(0, 6).entries()) {
    const lead =
      s.state === "open"
        ? calm
          ? line("•", ink(HUE.rust))
          : spinner(now, i)
        : line(s.state === "closed" ? "■" : "□", ink(s.state === "closed" ? HUE.verdigris : HUE.brass))
    const doing = line(s.doing, ink(HUE.ash)).slice(0, Math.min(46, Math.floor(width * 0.45)))
    const left = Math.max(0, width - names - doing.length - 6)
    const said = s.saying.trim()
    rows.push(
      fit(
        joined(
          lead,
          line(` ${s.seat.padEnd(names)}  `, ink(HUE.bone)),
          doing,
          line(`  ${said.length > left ? said.slice(-left).replace(/^\S*\s/, "") : said}`, soot),
        ),
        width,
      ),
    )
  }
  if (seats.length > 6) rows.push(line(`  and ${seats.length - 6} more`, soot))
  return rows
}

function drawRail(
  canvas: Canvas,
  view: View,
  x: number,
  top: number,
  room: number,
  now: number,
  docketRows: Frame["docketRows"],
): boolean {
  const { state } = view
  const width = canvas.width - x - 1
  let moving = false
  for (let y = top; y < top + room; y++) canvas.put(x - 2, y, line("│", ink(HUE.rule)))
  let y = top
  const end = top + room
  const put = (row: Line) => {
    if (y < end) canvas.put(x, y, fit(row, width))
    y++
  }
  const title = (text: string, note: string) => {
    put(spread(label(text, ink(HUE.rust, true)), line(note, soot), width))
    put(rule(width))
  }

  const docket = docketOf(state, now)
  const standing = docket.filter((d) => d.finding.state !== "dismissed").length
  title("docket", standing > 0 ? String(standing) : "")
  if (docket.length === 0) put(line(state.docket.size > 0 ? "nothing stood up" : "no accusations yet", soot))
  const most = Math.max(2, Math.floor((room - 16) / 2))
  const first = clamp((view.picked ?? 0) - most + 1, 0, Math.max(0, docket.length - most))
  for (const [i, { finding, at }] of docket.slice(first, first + most).entries()) {
    const { accusation: a } = finding
    const age = now - at
    const chosen = view.picked === first + i || view.open === finding.id
    const mark =
      finding.state === "proven" ? line("█", ink(HUE.blood))
      : finding.state === "disputed" ? line("▓", ink(HUE.brass))
      : finding.state === "on-trial" ? (view.calm ? line("•", ink(HUE.molten)) : spinner(now, i))
      : line("○", ink(HUE.ash)) // biome-ignore format: one case a line
    const name = line(finding.summary ?? a.title, ink(finding.state === "accused" ? HUE.ash : HUE.bone, chosen))
    let head = fit(joined(mark, line(" "), name), width)
    let foot = fit(line(`  ${a.file}:${a.lines[0]}`, soot), width)
    if (finding.state === "dismissed") [head, foot] = [ashen(head, age), ashen(foot, age + 200)]
    else if (age < 900) [head, foot] = [heated(head, age), foot]
    if (chosen)
      [head, foot] = [head, foot].map((row) => row.map((g) => ({ ...g, bg: mix(HUE.void, HUE.blood, 0.18) }))) as [
        Line,
        Line,
      ]
    if (age < 1700) moving = true
    docketRows.push({ y, id: finding.id }, { y: y + 1, id: finding.id })
    put(head)
    put(foot)
  }
  if (docket.length > most) put(line(`  ${docket.length - most} more`, soot))
  if (state.dismissed > 0) put(line(`  ${state.dismissed} dismissed`, soot))
  y++

  const { planted, caught, grades, at } = state.salt
  title("salt", planted > 0 ? `${caught} of ${planted}` : "")
  if (planted === 0) put(line("no defects planted yet", soot))
  else {
    const flash = clamp(1 - (now - at) / 800)
    if (flash > 0) moving = true
    const across = Math.floor(width / 2)
    const scale = Math.max(1, planted / across)
    const crystals = Array.from({ length: Math.min(planted, across) }, (_, i) => {
      const lit = i * scale < caught
      const newest = lit && (i + 1) * scale >= caught
      return [
        {
          c: lit ? "◆" : "◇",
          fg: lit ? mix(mix(HUE.bone, HUE.verdigris, 0.35 * speck(i, 3)), HUE.white, newest ? flash : 0) : HUE.soot,
        },
        { c: " " },
      ]
    }).flat()
    put(crystals)
    for (const g of grades) put(spread(line(PLANTED[g.kind], soot), line(`${g.caught} of ${g.planted}`, soot), width))
    for (const row of wrap("planted defects the readers noticed. It says what their silence is worth.", width, soot))
      put(row)
  }
  y++

  const holdings = [...state.holdings.values()].sort((a, b) => b.corrosion - a.corrosion)
  title("ledger", holdings.length > 0 ? String(holdings.length) : "")
  if (holdings.length === 0) put(line("nothing is known here yet", soot))
  const fits = Math.max(1, Math.floor((end - y - 1) / 1))
  for (const h of holdings.slice(0, fits)) {
    const hue = { forged: HUE.ash, rusted: HUE.rust, hearsay: HUE.soot, slag: HUE.blood }[h.temper]
    put(
      joined(
        rustBar(6, h.corrosion, Number.parseInt(h.claim.id.slice(0, 4), 16)),
        line(`  ${h.claim.question.replace(/^Is this still wrong in \S+: /, "")}`, ink(hue)),
      ),
    )
  }
  return moving
}

function drawMenu(canvas: Canvas, { commands, at }: NonNullable<View["menu"]>, foot: number): void {
  const room = Math.max(1, foot - 4)
  const skipped = Math.max(0, at - room + 1)
  const rows = commands.slice(skipped, skipped + room)
  const across = Math.min(canvas.width - 2, 112)
  const top = foot - rows.length - 1
  canvas.fill(0, top, across + 2, rows.length + 1, HUE.slate)
  canvas.put(0, top, rule(across + 2, HUE.edge))
  for (const [i, c] of rows.entries()) {
    const chosen = i + skipped === at
    const usage = c.usage.length > 34 ? c.name : c.usage
    const row = fit(
      joined(
        line(chosen ? " › " : "   ", ink(HUE.blood, true)),
        line(`/${usage}`.padEnd(30), ink(chosen ? HUE.bone : HUE.ash, chosen)),
        line(c.help, ink(chosen ? HUE.ash : HUE.soot)),
      ),
      across + 2,
    )
    canvas.put(0, top + 1 + i, chosen ? row.map((g) => ({ ...g, bg: mix(HUE.slate, HUE.blood, 0.18) })) : row)
  }
}

// How each entry of the transcript looks. All of these are functions of a width and a moment.
import type { Finding, Stage } from "../flow/events.ts"
import { Canvas } from "./canvas.ts"
import { ashen, drip, forgeWord, hazard, heated, rule, rustBar, sigil, stampWord } from "./effects.ts"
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
  noise,
  type Rgb,
  ramp,
  speck,
  spread,
  wrap,
} from "./ink.ts"
import { LETTER_HEIGHT, word } from "./letters.ts"
import { SIGIL_HEIGHT, SIGIL_WIDTH } from "./sigil.ts"
import type { Entry, Plate, State } from "./state.ts"

export interface Scene {
  width: number
  height: number
  now: number
  state: State
  project: string
  version: string
  demo: boolean
}

const ink = (fg: Rgb, bold = false): Ink => ({ fg, bold })
const ash = ink(HUE.ash)
const bone = ink(HUE.bone)
const indent = (rows: Line[], by = 2): Line[] => rows.map((row) => [...line(" ".repeat(by)), ...row])

export const STAGES: { stage: Stage; name: string }[] = [
  { stage: "survey", name: "survey" },
  { stage: "docs", name: "words" },
  { stage: "hunt", name: "hunt" },
  { stage: "confront", name: "confront" },
  { stage: "oaths", name: "oaths" },
  { stage: "doors", name: "doors" },
  { stage: "prove", name: "prove" },
  { stage: "arbitrate", name: "judge" },
  { stage: "reckon", name: "reckon" },
]
export const NUMERALS = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX"]

/** Each row of an entry lights up this much later than the one above it. */
const ROW_DELAY = 45

/** How long an entry of so many rows keeps moving after it appears. After that its drawing can be kept. */
export const settlesAfter = (entry: Entry, rows: number): number =>
  (({ home: 6000, reckoning: 5200, plate: 60_000 }) as Partial<Record<Entry["kind"], number>>)[entry.kind] ??
  2200 + rows * ROW_DELAY

export function drawEntry(entry: Entry, scene: Scene): Line[] {
  const { width, now } = scene
  const age = now - entry.born
  const fresh = (rows: Line[]) => rows.map((row, i) => heated(row, age - i * ROW_DELAY))
  switch (entry.kind) {
    case "home":
      return home(scene, age)
    case "help":
      return help(width)
    case "user":
      return ["", entry.text].flatMap((text, i) =>
        i === 0
          ? [[]]
          : wrap(text, width - 2, ink(HUE.bone, true)).map((row, n) => [
              ...line(n === 0 ? "› " : "  ", ink(HUE.blood, true)),
              ...row,
            ]),
      )
    case "words":
      return indent(
        fresh(
          wrap(
            entry.text,
            width - 2,
            ink({ plain: HUE.bone, good: HUE.verdigris, warn: HUE.brass, bad: HUE.blood }[entry.tone]),
          ),
        ),
      )
    case "stage": {
      const n = STAGES.findIndex((s) => s.stage === entry.stage)
      const title = joined(
        line("◆ ", ink(HUE.blood)),
        label(STAGES[n]?.name ?? entry.stage, ink(HUE.rust, true)),
        line(`  ${entry.note}`, ash),
      )
      return [
        [],
        ...fresh([
          n < 0
            ? fit(title, width)
            : spread(title, line(`${NUMERALS[n]} / ${NUMERALS[STAGES.length - 1]}`, ink(HUE.soot)), width),
        ]),
      ]
    }
    case "lies":
      return indent(
        fresh(
          entry.lies.flatMap((lie) => [
            ...wrap(`“${lie.says}”`, width - 4, bone).map((row, i) => [
              ...line(i === 0 ? "✗ " : "  ", ink(HUE.blood)),
              ...row,
            ]),
            ...wrap(`${lie.doc}:${lie.line}  ${lie.shows}`, width - 4, ash).map((row) => [...line("  "), ...row]),
          ]),
        ),
      )
    case "finding":
      return entry.finding.state === "dismissed"
        ? dismissed(entry.finding, width, age)
        : verdictCard(entry.finding, width, age)
    case "places":
      return drawPlaces(entry, width, age)
    case "weighed": {
      const hue = {
        "load-bearing": HUE.verdigris,
        shadowed: HUE.brass,
        "dead-weight": HUE.blood,
        unweighed: HUE.soot,
        failing: HUE.blood,
      }
      return indent(
        fresh(
          entry.results.map((r) =>
            joined(
              rustBar(10, r.weight === "unweighed" ? 1 : 1 - r.caught / Math.max(1, r.tried), r.lines),
              line(`  ${r.weight.padEnd(13)}`, ink(hue[r.weight])),
              line(r.test, bone),
              line(`  ${r.note}`, ash),
            ),
          ),
        ).map((row) => fit(row, width - 2)),
      )
    }
    case "holdings": {
      const hue = { forged: HUE.verdigris, rusted: HUE.rust, hearsay: HUE.soot, slag: HUE.blood }
      return indent(
        fresh(
          entry.holdings.flatMap((h) => {
            const answer =
              h.temper === "forged"
                ? `it prints: ${h.claim.probe.expect}`
                : h.temper === "slag"
                  ? "No longer."
                  : h.temper === "rusted"
                    ? "The files have changed since this was proven. /ledger --reforge asks again."
                    : "Never proven here."
            return [
              fit(
                joined(
                  rustBar(10, h.corrosion, Number.parseInt(h.claim.id.slice(0, 4), 16)),
                  line(`  ${h.temper.padEnd(9)}`, ink(hue[h.temper])),
                  line(h.claim.question, bone),
                ),
                width - 2,
              ),
              fit(line(`${" ".repeat(21)}${answer}`, ash), width - 2),
            ]
          }),
        ),
      )
    }
    case "tested": {
      const { claim, state, note } = entry.tested
      const hue = { holds: HUE.verdigris, false: HUE.blood, unchanged: HUE.brass, untested: HUE.soot }[state]
      return indent(
        fresh([
          ...wrap(claim, width - 14, bone).map((row, i) => [
            ...line(i === 0 ? state.padEnd(11) : " ".repeat(11), ink(hue, true)),
            ...row,
          ]),
          ...wrap(note, width - 14, ash).map((row) => [...line(" ".repeat(11)), ...row]),
        ]),
      )
    }
    case "gate": {
      const { passed, name, note } = entry.gate
      return indent(
        fresh([
          ...wrap(name, width - 6, bone).map((row, i) => [
            ...line(i === 0 ? (passed ? "■ " : "□ ") : "  ", ink(passed ? HUE.verdigris : HUE.blood)),
            ...row,
          ]),
          ...wrap(note, width - 6, ash).map((row) => [...line("  "), ...row]),
        ]),
      )
    }
    case "patch":
      return [
        [],
        ...indent([joined(label("patch", ink(HUE.rust, true)), line(`  ${entry.id}  ${entry.summary}`, ash))]),
        ...indent(slate(diffRows(entry.patch, width - 8), width - 2)),
        ...indent([
          joined(
            line("/apply ", ink(HUE.blood, true)),
            line(entry.id, ink(HUE.bone, true)),
            line("  puts it in your tree. Nothing has changed there yet.", ash),
          ),
        ]),
      ]
    case "answer":
      return indent(
        fresh(
          entry.statements.flatMap((s) => {
            const [mark, hue] = { proven: ["█", HUE.verdigris], cited: ["▓", HUE.steel], rust: ["░", HUE.rust] }[
              s.backing
            ] as [string, Rgb]
            const body = s.backing === "rust" ? ink(mix(HUE.rust, HUE.void, 0.25)) : bone
            return [
              ...wrap(s.text, width - 6, body).map((row) => [...line(`${mark} `, ink(hue)), ...row]),
              ...wrap(`${s.backing === "rust" ? "unproven" : s.backing}: ${s.note}`, width - 6, ink(HUE.soot)).map(
                (row) => [...line(`${mark} `, ink(hue)), ...row],
              ),
              [],
            ]
          }),
        ),
      )
    case "plate":
      return plate(entry.plate, scene)
    case "reckoning":
      return reckoning(entry, scene, age)
  }
}

/** The room before anybody has asked for anything. */
function home({ width, height, project, version, demo }: Scene, ms: number): Line[] {
  const name = word("RIPPER")
  const beside = width >= SIGIL_WIDTH + name.width + 8 && height >= SIGIL_HEIGHT / 2 + 8
  const left = beside ? SIGIL_WIDTH + 5 : 2
  const top = beside ? 7 : 2
  const typed = (text: Line, from: number) => heated(text, ms - from)
  const say = [
    joined(line(version, ink(HUE.steel)), line("  in  ", ink(HUE.soot)), line(project, bone)),
    [],
    ...(demo
      ? [
          line("This project says it is finished. Its docs, comments and tests agree.", ash),
          line("A script plays the models here, so no key is needed.", ash),
          [],
          joined(line("/audit", ink(HUE.blood, true)), line("  find out", ash)),
        ]
      : [
          joined(line("/audit ", ink(HUE.blood, true)), line("  hunt for defects, blind, and prove them", ash)),
          joined(line("/tests ", ink(HUE.blood, true)), line("  find the tests that cannot fail", ash)),
          joined(line("/docs  ", ink(HUE.blood, true)), line("  find the documents that lie", ash)),
          joined(line("/      ", ink(HUE.blood, true)), line("  everything else, or just ask a question", ash)),
        ]),
  ]
  const canvas = new Canvas(width, beside ? SIGIL_HEIGHT / 2 : top + LETTER_HEIGHT / 2 + 3 + say.length)
  if (beside) sigil(canvas, 1, 0, ms)
  if (width > name.width + left) {
    forgeWord(canvas, name, left, top * 2, ms, 7)
    drip(canvas, name, left, top * 2, ms - 2400, 3)
  }
  canvas.put(left, top - 2, typed(label("Heretek", ink(HUE.blood, true)), 300))
  for (const [i, row] of say.entries()) canvas.put(left, top + LETTER_HEIGHT / 2 + 2 + i, typed(row, 1500 + i * 110))
  return rowsOf(canvas)
}

export const rowsOf = (canvas: Canvas): Line[] =>
  Array.from({ length: canvas.height }, (_, y) => canvas.cells.slice(y * canvas.width, (y + 1) * canvas.width))

/** Corner ticks and nothing between them, like the panels on the site. */
export function slate(rows: Line[], width: number, edge: Rgb = HUE.edge): Line[] {
  const bar = (a: string, b: string) =>
    joined(line(a, ink(edge)), line(" ".repeat(Math.max(0, width - 4))), line(b, ink(edge)))
  return [bar("┌─", "─┐"), ...rows.map((row) => joined(line("  "), fit(row, width - 4), line("  "))), bar("└─", "─┘")]
}

const SEVERITY: Record<string, Rgb> = { critical: HUE.blood, high: HUE.rust, medium: HUE.brass, low: HUE.ash }

function verdictNoteLines(finding: Finding, inner: number): { clashLines: Line[]; footer: Line[] } {
  const { accusation: a, state, breaks } = finding
  const proven = state === "proven"
  const clashLines: Line[] = []
  if (breaks && !proven) {
    clashLines.push(
      ...wrap(`The project says (${breaks.file}:${breaks.line}): "${breaks.text}".`, inner, ink(HUE.brass)),
      ...wrap(`The code does: "${finding.summary ?? a.title}". Which is right?`, inner, ink(HUE.brass)),
      ...wrap(`Settle with: /decree --resolve ${finding.id} code|promise`, inner, ink(HUE.soot)),
    )
  } else if (breaks) {
    clashLines.push(...wrap(`${breaks.file}:${breaks.line} promises: ${breaks.text}`, inner, ink(HUE.brass)))
  }
  const reasonText =
    proven || breaks
      ? (finding.reason ?? "")
      : `The behaviour is real. The arbiter calls it deliberate, and only you can settle that. ${finding.reason ?? ""}`
  return { clashLines, footer: wrap(reasonText, inner, ink(HUE.soot)) }
}

function verdictCard(finding: Finding, width: number, age: number): Line[] {
  const { accusation: a, state } = finding
  const proven = state === "proven"
  const hue = proven ? HUE.blood : HUE.brass
  const inner = width - 6
  const flare = clamp(1 - age / 900)
  const stamp = line(proven ? " PROVEN " : " DISPUTED ", { fg: HUE.void, bg: mix(hue, HUE.white, flare), bold: true })
  const head = spread(
    joined(
      stamp,
      line(`  ${finding.id}`, ink(HUE.soot)),
      line(finding.severity ? `  ${finding.severity}` : "", ink(SEVERITY[finding.severity ?? "low"]!)),
    ),
    line(`${a.file}:${a.lines[0]}`, ink(HUE.steel)),
    inner,
  )
  const code = a.excerpt
    .split("\n")
    .map((row) => row.replace(/^\s+/, ""))
    .filter(Boolean)
    .slice(0, 3)
  const { clashLines, footer } = verdictNoteLines(finding, inner)
  const body = [
    head,
    ...wrap(finding.summary ?? a.title, inner, ink(HUE.bone, true)),
    ...clashLines,
    ...code.map((row) => fit(line(row, ink(HUE.ash)), inner)),
    ...footer,
  ]
  const card = indent(
    slate(
      body.map((row, i) => heated(row, age - i * 60)),
      width - 2,
      mix(HUE.edge, hue, 0.35 + 0.65 * flare),
    ),
  )
  if (proven) bleed(card, age)
  return card
}

function drawPlaceProofs(
  place: Extract<Entry, { kind: "places" }>["places"][number],
  byId: Map<string, Finding>,
  inner: number,
): Line[] {
  const rows: Line[] = []
  const standing = place.findingIds
    .map((id) => byId.get(id))
    .filter((f): f is Finding => f !== undefined && (f.state === "proven" || f.state === "disputed"))
  for (const f of standing) {
    const hue = f.state === "proven" ? HUE.blood : HUE.brass
    const prefix = `${f.state} ${f.id} `
    rows.push(
      ...wrap(`${prefix}${f.summary ?? f.accusation.title}`, Math.max(8, inner - 2), ink(hue)).map((row) => [
        ...line("  "),
        ...row,
      ]),
    )
  }
  return rows
}

function drawPlaces(entry: Extract<Entry, { kind: "places" }>, width: number, age: number): Line[] {
  const inner = Math.max(12, width - 6)
  const byId = new Map(entry.findings.map((f) => [f.id, f]))
  const rows: Line[] = [
    fit(
      joined(label("top places", ink(HUE.rust, true)), line(`  ${entry.places.length} of ${entry.total}`, ash)),
      inner,
    ),
  ]
  for (const place of entry.places) {
    const spanText = place.lines[0] === place.lines[1] ? `${place.lines[0]}` : `${place.lines[0]}-${place.lines[1]}`
    const kindWord = place.roles.length === 1 ? "kind" : "kinds"
    const seatWord = place.seats.length === 1 ? "seat" : "seats"
    const head = fit(
      joined(
        line(`#${place.rank} `, ink(HUE.rust, true)),
        line(`${place.file}:${spanText}`, ink(HUE.steel)),
        line(`  (${place.roles.length} ${kindWord}, ${place.seats.length} ${seatWord})`, ash),
      ),
      inner,
    )
    rows.push(head, ...drawPlaceProofs(place, byId, inner))
  }
  if (entry.total > entry.places.length) {
    const more = entry.total - entry.places.length
    const noun = more === 1 ? "place" : "places"
    rows.push(...wrap(`... and ${more} more ${noun} in ${entry.reportPath}`, inner, ash))
  }
  return [
    [],
    ...indent(
      slate(
        rows.map((row, i) => heated(row, age - i * ROW_DELAY)),
        Math.max(8, width - 2),
      ),
    ),
  ]
}

/** A few drops run down from the stamp. */
function bleed(card: Line[], age: number): void {
  for (const [i, x] of [5, 8, 10].entries()) {
    const length = Math.min(card.length - 3, Math.floor((age - 500 - i * 260) / 260))
    for (let d = 0; d < Math.min(length, 1 + i); d++) {
      const under = card[2 + d]?.[x - 1]
      if (under?.c === " ") card[2 + d]![x - 1] = { c: "╎", fg: HUE.gore }
    }
  }
}

function dismissed(finding: Finding, width: number, age: number): Line[] {
  const { accusation: a, reason } = finding
  const title = fit(joined(line("✕ ", ink(HUE.soot)), line(a.title, ink(HUE.ash))), width - 2)
  const struck =
    age < 1800
      ? ashen(title, age).map((g, i) => (age > 500 ? mixed(g, title[i]!, clamp((age - 900) / 800)) : g))
      : title
  return indent([
    struck.map((g) => ({ ...g, fg: HUE.soot })),
    ...wrap(`dismissed: ${reason ?? ""}`, width - 6, ink(mix(HUE.soot, HUE.void, 0.2))).map((row) => [
      ...line("  "),
      ...row,
    ]),
  ])
}

const mixed = (from: Line[number], to: Line[number], t: number) => (t > 0.5 ? to : from)

function reckoning(entry: Extract<Entry, { kind: "reckoning" }>, { width }: Scene, ms: number): Line[] {
  const { verdict, because } = entry.reckoning
  const metal = verdict === "guilty" ? "blood" : verdict === "clean" ? "verdigris" : "brass"
  const hue = HUE[metal]
  const w = word(verdict.toUpperCase())
  const out: Line[] = [
    [],
    hazard(width, verdict === "blind" ? ms : 0).map((g) =>
      verdict === "blind" ? g : { ...g, c: "─", fg: mix(HUE.rule, hue, 0.3) },
    ),
    [],
  ]
  if (width >= w.width + 4) {
    const canvas = new Canvas(width, LETTER_HEIGHT / 2 + (metal === "blood" ? 4 : 1))
    stampWord(canvas, w, 2, 0, ms, metal)
    out.push(...rowsOf(canvas))
  } else out.push(indent([label(verdict, ink(hue, true))])[0]!)
  return [
    ...out,
    ...indent(wrap(because, Math.min(width - 4, 92), bone).map((row, i) => heated(row, ms - 700 - i * 80))),
    [],
  ]
}

const PLATE_ROWS = 5
const RUST = ["░", "▒", "▒", "▓"]

function plate({ files, total, readAt }: Plate, { width, now, state }: Scene): Line[] {
  const across = Math.max(1, width - 4)
  // One line may take several cells, or one cell stand for several lines, so the plate is always worth looking at.
  const stretch = Math.max(1, Math.min(6, Math.floor((across * PLATE_ROWS) / Math.max(1, total))))
  const perCell = Math.max(1, Math.ceil(total / (across * PLATE_ROWS * 2)))
  const cells = Math.ceil(total / perCell) * stretch
  const marks = new Map<number, { state: Finding["state"]; at: number }>()
  for (const { finding, at } of state.docket.values()) {
    const { file, lines } = finding.accusation
    const part = files.find((f) => f.path === file && lines[0] >= f.from && lines[0] < f.from + f.lines)
    if (part) marks.set(Math.floor((part.start + lines[0] - part.from) / perCell), { state: finding.state, at })
  }
  const rows: Line[] = []
  for (let from = 0; from < cells; from += across) {
    const row: Line = []
    for (let i = from; i < Math.min(cells, from + across); i++) {
      const cell = Math.floor(i / stretch)
      const y = from / across
      const x = i - from
      let at = 0
      for (let n = cell * perCell; n < Math.min(total, (cell + 1) * perCell); n++) at = Math.max(at, readAt[n]!)
      const mark = marks.get(cell)
      if (mark && mark.state !== "dismissed") {
        const pulse = mark.state === "proven" ? 0.15 : 0.5 + 0.5 * Math.sin(now / 170)
        row.push({
          c: "█",
          fg: mix(
            mark.state === "disputed" ? HUE.brass : HUE.blood,
            HUE.white,
            pulse * 0.45 + clamp(1 - (now - mark.at) / 700) * 0.5,
          ),
        })
      } else if (at > 0 && at <= now) {
        const heat = clamp(1 - (now - at) / 1100)
        const metal = mix(mix(HUE.edge, HUE.steel, 0.35), HUE.edge, 0.55 * speck(x, y, 6))
        row.push({
          c: heat > 0.75 ? "▓" : "█",
          fg: heat > 0 ? mix(metal, ramp([HUE.rust, HUE.molten, HUE.white], heat), heat) : metal,
        })
      } else {
        const depth = noise(x / 5, y / 1.6, 12)
        row.push({
          c: RUST[Math.floor(clamp(depth * 1.4 - 0.2, 0, 0.99) * 4)]!,
          fg: ramp([HUE.gore, HUE.scale, HUE.rust, HUE.rust], depth + 0.06 * Math.sin(now / 900 + x / 7 + y)),
          bg: mix(HUE.void, HUE.scale, 0.35),
        })
      }
    }
    rows.push(row)
  }
  const scraped = readAt.reduce((sum, at) => sum + (at > 0 && at <= now ? 1 : 0), 0)
  const caption = joined(
    line(`${total} lines of code`, ash),
    line(`   ${total === 0 ? 0 : Math.floor((scraped / total) * 100)}% read blind`, ink(HUE.steel)),
  )
  return ["", ...rows]
    .map((row) => (row === "" ? [] : [...line("  "), ...(row as Line)]))
    .concat([[...line("  "), ...caption]])
}

export function diffRows(patch: string, width: number): Line[] {
  return patch
    .trimEnd()
    .split("\n")
    .filter((row) => !/^(diff --git|index |--- )/.test(row))
    .map((row) => {
      if (row.startsWith("+++ ")) return line(row.slice(4).replace(/^b\//, ""), ink(HUE.steel, true))
      if (row.startsWith("+"))
        return fit(line(row, { fg: HUE.verdigris, bg: mix(HUE.void, HUE.verdigris, 0.1) }), width)
      if (row.startsWith("-")) return fit(line(row, { fg: HUE.blood, bg: mix(HUE.void, HUE.blood, 0.1) }), width)
      return fit(line(row, ink(row.startsWith("@@") ? HUE.soot : HUE.ash)), width)
    })
}

/** One finding, whole: the code, the command, what it printed, and the cure. */
export function drawFinding(finding: Finding, width: number, now: number, at: number): Line[] {
  const { accusation: a } = finding
  const inner = width - 4
  const title = (text: string) => [[], label(text, ink(HUE.rust, true)), rule(inner)]
  const code = (text: string, hue: Rgb) => text.split("\n").map((row) => fit(line(row, ink(hue)), inner))
  const cure = a.cure.text.split("\n")
  const said = finding.receipt ? (finding.receipt.stdout + finding.receipt.stderr).trim().split("\n").slice(-12) : []
  return indent([
    ...verdictHead(finding, inner, now - at),
    ...title("the accused"),
    line(`${a.file}:${span(a.lines)}`, ink(HUE.steel)),
    ...code(a.excerpt, HUE.bone),
    ...title("the charge"),
    ...wrap(a.why, inner, bone),
    line(`brought by ${finding.by}`, ink(HUE.soot)),
    ...title("the proof"),
    ...wrap(finding.reason ?? "Not tried yet.", inner, ink(finding.state === "dismissed" ? HUE.ash : HUE.bone)),
    [],
    ...(a.repro ? [line(`$ ${a.repro.command}`, ink(HUE.brass))] : []),
    ...said.map((row) => line(row, ash)),
    ...(a.repro?.files ?? []).flatMap((f) => [[], line(f.path, ink(HUE.steel)), ...code(f.content.trimEnd(), HUE.ash)]),
    ...title("the cure"),
    line(`${a.file}:${span([a.cure.start, a.cure.end])} becomes`, ink(HUE.soot)),
    ...cure.map((row) => fit(line(row, ink(HUE.verdigris)), inner)),
    [],
  ])
}

const span = ([from, to]: [number, number]) => (from === to ? String(from) : `${from}-${to}`)

function verdictHead(finding: Finding, width: number, age: number): Line[] {
  const hue = { proven: HUE.blood, disputed: HUE.brass, dismissed: HUE.soot, accused: HUE.ash, "on-trial": HUE.molten }[
    finding.state
  ]
  return [
    [],
    joined(
      line(` ${finding.state.toUpperCase()} `, {
        fg: HUE.void,
        bg: mix(hue, HUE.white, clamp(1 - age / 500)),
        bold: true,
      }),
      line(`  ${finding.id}`, ink(HUE.soot)),
      line(finding.severity ? `  ${finding.severity}` : "", ink(SEVERITY[finding.severity ?? "low"]!)),
    ),
    ...wrap(finding.summary ?? finding.accusation.title, width, ink(HUE.bone, true)),
  ]
}

function help(width: number): Line[] {
  const key = (name: string, does: string) =>
    fit(joined(line(name.padEnd(14), ink(HUE.blood, true)), line(does, ash)), width - 2)
  return [
    [],
    ...indent([
      label("keys", ink(HUE.rust, true)),
      key("enter", "send. alt+enter starts a new line"),
      key("tab", "move to the docket; enter opens a finding, f has it fixed"),
      key("wheel, pgup", "scroll. hold shift to select text with the mouse"),
      key("up, down", "earlier questions and commands"),
      key("ctrl+c", "stop what is running. twice to leave"),
    ]),
  ]
}

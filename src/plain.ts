// The log for pipes, CI and people who turn the terminal UI off.
import type { Emit, Event } from "./flow/events.ts"

type Hue = "blood" | "rust" | "verdigris" | "brass" | "ash" | "bone"
const CODES: Record<Hue, string> = {
  blood: "38;2;227;49;64",
  rust: "38;2;209;114;57",
  verdigris: "38;2;79;176;161",
  brass: "38;2;207;178;89",
  ash: "38;2;156;143;130",
  bone: "38;2;233;225;206",
}

/** Escape codes, and the marks that make text read in another order than it is stored. */
const STEERING = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g

/** Models and repositories write what is printed here. None of it may steer the terminal. */
export const tame = (text: string) => text.replace(STEERING, "")

const tamed = (event: Event): Event =>
  JSON.parse(JSON.stringify(event), (_, value) => (typeof value === "string" ? tame(value) : value))

export const painter = (color: boolean) => (hue: Hue, text: string) =>
  color ? `\x1b[${CODES[hue]}m${text}\x1b[0m` : text

const INDENT = " ".repeat(12)

type Paint = (hue: Hue, text: string) => string
type Mark = (hue: Hue, label: string) => string

function formatDisputedClash(finding: Extract<Event, { type: "finding" }>["finding"], paint: Paint): string[] {
  const { id, breaks, summary, accusation: a } = finding
  if (!breaks) return []
  const says = `The project says (${breaks.file}:${breaks.line}): "${breaks.text}".`
  const does = `The code does: "${summary ?? a.title}". Which is right?`
  const settle = `Settle with: ripper decree --resolve ${id} code|promise`
  return [paint("brass", says), paint("brass", does), paint("ash", settle)]
}

function formatFindingDetails(finding: Extract<Event, { type: "finding" }>["finding"], paint: Paint): string[] {
  const { state, breaks } = finding
  if (!breaks) return []
  if (state === "disputed") return formatDisputedClash(finding, paint)
  return [paint("ash", `${breaks.file}:${breaks.line} promises: ${breaks.text}`)]
}

function formatFindingEvent(
  finding: Extract<Event, { type: "finding" }>["finding"],
  paint: Paint,
  mark: Mark,
): string | undefined {
  const { id, state, accusation: a, reason, summary, severity } = finding
  const at = `${a.file}:${a.lines[0]}`
  if (state === "dismissed")
    return `${mark("ash", "dismissed")}${id} ${at} ${a.title}\n${INDENT}${paint("ash", reason ?? "")}`
  // Proven is announced once the arbiter has said what it means.
  if ((state !== "proven" && state !== "disputed") || !summary) return undefined
  const grade = severity ? paint("ash", ` [${severity}]`) : ""
  const details = formatFindingDetails(finding, paint)
  return [
    `${mark(state === "proven" ? "blood" : "brass", state)}${id} ${at} ${summary}${grade}`,
    ...details,
    paint("ash", reason ?? ""),
  ].join(`\n${INDENT}`)
}

function formatPlaceFinding(f: Extract<Event, { type: "finding" }>["finding"], paint: Paint): string[] {
  const grade = f.severity ? paint("ash", ` [${f.severity}]`) : ""
  const hue: Hue = f.state === "proven" ? "blood" : "brass"
  const out = [`${INDENT}${paint(hue, f.state)} ${f.id} ${f.summary ?? f.accusation.title}${grade}`]
  if (f.state === "disputed" && f.breaks) {
    for (const row of formatDisputedClash(f, paint)) out.push(`${INDENT}  ${row}`)
  }
  return out
}

function formatPlaceLines(
  place: Extract<Event, { type: "places" }>["places"][number],
  byId: Map<string, Extract<Event, { type: "finding" }>["finding"]>,
  paint: Paint,
  mark: Mark,
): string[] {
  const span = place.lines[0] === place.lines[1] ? `${place.lines[0]}` : `${place.lines[0]}-${place.lines[1]}`
  const kindWord = place.roles.length === 1 ? "kind" : "kinds"
  const seatWord = place.seats.length === 1 ? "seat" : "seats"
  const agreed = paint(
    "ash",
    `(${place.roles.length} ${kindWord}, ${place.seats.length} ${seatWord}: ${place.roles.join(", ")})`,
  )
  const rank = mark("rust", `#${place.rank}`)
  const out = [`${rank}${place.file}:${span}  ${agreed}`]
  for (const id of place.findingIds) {
    const f = byId.get(id)
    if (f && (f.state === "proven" || f.state === "disputed")) out.push(...formatPlaceFinding(f, paint))
  }
  return out
}

function formatPlacesEvent(event: Extract<Event, { type: "places" }>, paint: Paint, mark: Mark): string[] {
  const byId = new Map(event.findings.map((f) => [f.id, f]))
  const lines: string[] = ["", paint("rust", `++ top places (${event.places.length} of ${event.total}) ++`)]
  for (const place of event.places) lines.push(...formatPlaceLines(place, byId, paint, mark))
  if (event.total > event.places.length) {
    const more = event.total - event.places.length
    const noun = more === 1 ? "place" : "places"
    lines.push(paint("ash", `... and ${more} more ${noun} saved in ${event.reportPath}`))
  }
  return lines
}

const BACKING_HUE: Record<"proven" | "cited" | "rust", Hue> = { proven: "verdigris", cited: "bone", rust: "rust" }

export function plainLog(write: (line: string) => void, color: boolean, verbose: boolean): Emit {
  const paint = painter(color)
  const mark = (hue: Hue, label: string) => paint(hue, label.padEnd(12))
  return (wild: Event) => {
    const event = tamed(wild)
    switch (event.type) {
      case "stage":
        return write(`${paint("rust", `++ ${event.stage} ++`)} ${event.note}`)
      case "tool":
        return verbose
          ? write(paint("ash", `   ${event.seat}  ${event.name} ${event.brief}${event.failed ? "  (refused)" : ""}`))
          : undefined
      case "seat":
        return event.state === "failed" ? write(`${mark("brass", "lost")}${event.seat}: ${event.note}`) : undefined
      case "note":
        return write(paint(event.tone === "bad" ? "blood" : event.tone === "warn" ? "brass" : "ash", event.text))
      case "lies":
        for (const lie of event.lies)
          write(
            `${mark("blood", lie.check === "comment" ? "refuted" : "false")}${lie.doc}:${lie.line} says "${lie.says}": ${lie.shows}`,
          )
        return
      case "finding": {
        const rendered = formatFindingEvent(event.finding, paint, mark)
        if (rendered) write(rendered)
        return
      }
      case "places": {
        for (const row of formatPlacesEvent(event, paint, mark)) write(row)
        return
      }
      case "weighed": {
        const { test, weight, note } = event.result
        const hue: Hue =
          weight === "load-bearing"
            ? "verdigris"
            : weight === "unweighed"
              ? "ash"
              : weight === "shadowed"
                ? "brass"
                : "blood"
        return write(`${mark(hue, weight)} ${test}: ${note}`)
      }
      case "holding": {
        if (event.aside) return
        const { claim, temper } = event.holding
        const hue: Hue =
          temper === "forged" ? "verdigris" : temper === "rusted" ? "rust" : temper === "slag" ? "blood" : "ash"
        return write(
          `${mark(hue, temper)}${claim.id} ${claim.question}${temper === "forged" ? paint("ash", ` it prints: ${claim.probe.expect}`) : ""}`,
        )
      }
      case "tested": {
        const { claim, state, note } = event.tested
        const hue: Hue =
          state === "holds" ? "verdigris" : state === "false" ? "blood" : state === "unchanged" ? "brass" : "ash"
        return write(`${mark(hue, state)}${claim}\n${INDENT}${paint("ash", note)}`)
      }
      case "gate":
        return write(
          `${mark(event.gate.passed ? "verdigris" : "blood", event.gate.passed ? "passed" : "failed")}${event.gate.name}: ${event.gate.note}`,
        )
      case "patch":
        for (const row of event.patch.trimEnd().split("\n"))
          write(paint(row.startsWith("+") ? "verdigris" : row.startsWith("-") ? "blood" : "ash", row))
        return
      case "answer":
        for (const s of event.statements)
          write(`${mark(BACKING_HUE[s.backing], s.backing)}${s.text}\n${INDENT}${paint("ash", s.note)}`)
        return
      case "reckoning": {
        const { verdict } = event.reckoning
        return write(
          `\n${paint(verdict === "clean" ? "verdigris" : verdict === "guilty" ? "blood" : "brass", `++ ${verdict.toUpperCase()} ++`)}`,
        )
      }
      default:
        return
    }
  }
}

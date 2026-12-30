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
        const { id, state, accusation: a, reason, summary, severity, breaks } = event.finding
        const at = `${a.file}:${a.lines[0]}`
        if (state === "dismissed")
          return write(
            `${mark("ash", "dismissed")}${id} ${at} ${a.title}\n${" ".repeat(12)}${paint("ash", reason ?? "")}`,
          )
        // Proven is announced once the arbiter has said what it means.
        if ((state === "proven" || state === "disputed") && summary) {
          const grade = severity ? paint("ash", ` [${severity}]`) : ""
          return write(
            [
              `${mark(state === "proven" ? "blood" : "brass", state)}${id} ${at} ${summary}${grade}`,
              ...(breaks ? [paint("ash", `${breaks.file}:${breaks.line} promises: ${breaks.text}`)] : []),
              paint("ash", reason ?? ""),
            ].join(`\n${" ".repeat(12)}`),
          )
        }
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
        return write(`${mark(hue, state)}${claim}\n${" ".repeat(12)}${paint("ash", note)}`)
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
          write(
            `${mark(s.backing === "proven" ? "verdigris" : s.backing === "cited" ? "bone" : "rust", s.backing)}${s.text}\n${" ".repeat(12)}${paint("ash", s.note)}`,
          )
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

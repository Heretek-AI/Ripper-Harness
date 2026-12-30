// The tools seats share. All of them act on a bench, so nothing here can touch
// the real repository, and nothing the bench lacks can be read through them.
import type { Bench } from "../core/bench.ts"
import type { Part } from "../core/lots.ts"
import type { Probe } from "../core/probe.ts"
import type { Charge, Repro } from "../core/proof.ts"
import { grep } from "./grep.ts"
import { integer, type SeatTool, text } from "./run.ts"

const LOOK_LINES = 500
/** A longer line is most often data, so it is only shown whole when it is asked for alone. */
const LINE_CHARS = 2_000
const LONE_LINE_CHARS = 100_000
const RUN_CHARS = 12_000
const HITS = 80

/** Which lines of each file a seat has actually been shown. */
export class Eyes {
  private readonly seen = new Map<string, Set<number>>()
  constructor(private readonly onSee: (path: string, from: number, to: number) => void) {}
  see(path: string, from: number, to: number, whole: (line: number) => boolean): void {
    this.onSee(path, from, to)
    const lines = this.seen.get(path) ?? new Set()
    for (let n = from; n <= to; n++) if (whole(n)) lines.add(n)
    this.seen.set(path, lines)
  }
  /** Parts of which more than a tenth was never displayed. */
  unread(parts: Part[]): Part[] {
    return parts.filter(({ path, from, lines }) => {
      const seen = [...(this.seen.get(path) ?? [])].filter((n) => n >= from && n < from + lines)
      return seen.length < lines * 0.9
    })
  }
}

export function look(bench: Bench, eyes?: Eyes): SeatTool {
  return {
    name: "look",
    description: `Read a file with line numbers, up to ${LOOK_LINES} lines at a time.`,
    schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        from: { type: "integer", description: "First line. Default 1." },
        to: { type: "integer", description: "Last line. Default: as many as fit." },
      },
      required: ["path"],
    },
    brief: (i) => `${i.path}${i.from ? `:${i.from}${i.to ? `-${i.to}` : ""}` : ""}`,
    async run(input) {
      const path = text(input, "path").replace(/^\.\//, "")
      const lines = (await bench.read(path)).split("\n")
      const from = Math.max(1, integer(input, "from", 1))
      const to = Math.min(lines.length, integer(input, "to", lines.length), from + LOOK_LINES - 1)
      const [most, hint] = from === to ? [LONE_LINE_CHARS, ""] : [LINE_CHARS, "; look at this line alone to read on"]
      eyes?.see(path, from, to, (n) => lines[n - 1]!.trimEnd().length <= most)
      const clip = (line: string) =>
        line.length > most ? `${line.slice(0, most)} (${line.length - most} more characters${hint})` : line
      const body = lines.slice(from - 1, to).map((line, i) => `${from + i}\t${clip(line.trimEnd())}`)
      return `${body.join("\n")}${to < lines.length ? `\n(${lines.length - to} more lines)` : ""}`
    },
  }
}

export function search(bench: Bench, paths: string[]): SeatTool {
  return {
    name: "search",
    description: "Search file contents with a JavaScript regular expression. Returns path:line: text.",
    schema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        under: { type: "string", description: "Only paths that start with this." },
      },
      required: ["pattern"],
    },
    brief: (i) => `/${i.pattern}/${i.under ? ` in ${i.under}` : ""}`,
    async run(input) {
      const under = typeof input.under === "string" ? input.under.replace(/^\.\//, "") : ""
      const chosen = paths.filter((path) => path.startsWith(under))
      const read = async (path: string) => ({ path, body: await bench.read(path).catch(() => "") })
      async function* batches() {
        for (let i = 0; i < chosen.length; i += 100) yield Promise.all(chosen.slice(i, i + 100).map(read))
      }
      const hits = await grep(text(input, "pattern"), batches(), HITS)
      if (hits.length > HITS) return `${hits.slice(0, HITS).join("\n")}\n(more than ${HITS} hits; narrow the pattern)`
      return hits.join("\n") || "No hits."
    },
  }
}

export function list(paths: string[]): SeatTool {
  return {
    name: "list",
    description: "List the files that exist here.",
    schema: {
      type: "object",
      properties: { under: { type: "string", description: "Only paths that start with this." } },
      required: [],
    },
    brief: (i) => String(i.under ?? "."),
    async run(input) {
      const under = typeof input.under === "string" ? input.under.replace(/^\.(\/|$)/, "") : ""
      const hits = paths.filter((p) => p.startsWith(under))
      return hits.length > 400
        ? `${hits.slice(0, 400).join("\n")}\n(${hits.length - 400} more)`
        : hits.join("\n") || "Nothing there."
    },
  }
}

export function run(bench: Bench): SeatTool {
  return {
    name: "run",
    description:
      "Run a shell command in a disposable copy of the tree. No network. Files you write stay for your later commands, and vanish when you finish.",
    schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    brief: (i) => String(i.command).split("\n")[0]!.slice(0, 120),
    async run(input) {
      const r = await bench.run(text(input, "command"))
      const clip = (s: string) => (s.length > RUN_CHARS ? `(start cut)\n${s.slice(-RUN_CHARS)}` : s)
      return `exit ${r.exit}${r.timedOut ? " (killed: too slow)" : ""}\n${clip(r.stdout)}${r.stderr ? `\nstderr:\n${clip(r.stderr)}` : ""}`
    },
  }
}

/** How a seat hands the harness something to run. */
export const PROBE_SCHEMA = {
  files: {
    type: "array",
    items: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
    description: "New files, all under .repro/",
  },
  command: { type: "string", description: "Runs from the repository root." },
}

export const object = (value: unknown, name: string): Record<string, unknown> => {
  if (!value || typeof value !== "object") throw new Error(`\`${name}\` must be an object.`)
  return value as Record<string, unknown>
}

export function readProbe(input: Record<string, unknown>): Probe {
  const files = Array.isArray(input.files) ? input.files.map((f) => object(f, "files")) : []
  return {
    command: text(input, "command"),
    files: files.map((f) => ({ path: text(f, "path").replace(/^\.\/(?!\.)/, ""), content: text(f, "content") })),
  }
}

const range = { type: "array", items: { type: "integer" }, minItems: 2, maxItems: 2 }

const CURE_SCHEMA = {
  type: "object",
  properties: { start: { type: "integer" }, end: { type: "integer" }, text: { type: "string" } },
  required: ["start", "end", "text"],
}

const readCure = (value: unknown): Charge["cure"] => {
  const cure = object(value, "cure")
  return { start: integer(cure, "start"), end: integer(cure, "end"), text: text(cure, "text") }
}

export function accuse(
  onAccuse: (charge: Charge, number?: number) => Promise<{ content: string; failed?: boolean }>,
  /** For seats that hold a list: which item the charge is about. */
  listed = false,
): SeatTool {
  return {
    name: "accuse",
    description:
      "Charge the code with one defect. You do not have to prove it: somebody else will be asked to show it by running the code, with your cure and without.",
    schema: {
      type: "object",
      properties: {
        ...(listed && {
          number: { type: "integer", description: "The number on your list that this breaks, if any." },
        }),
        title: { type: "string", description: "The defect in under 12 words." },
        file: { type: "string" },
        lines: { ...range, description: "[first, last] of the faulty lines." },
        excerpt: { type: "string", description: "Those lines, copied exactly." },
        why: { type: "string", description: "What input or state triggers it, what happens, what should happen." },
        cure: {
          ...CURE_SCHEMA,
          description: "The smallest correct replacement for lines start..end of the accused file.",
        },
      },
      required: ["title", "file", "lines", "excerpt", "why", "cure"],
    },
    brief: (i) => `${i.file} ${i.title}`,
    run: async (input) =>
      onAccuse(readCharge(input), typeof input.number === "number" ? integer(input, "number") : undefined),
  }
}

export function readCharge(input: Record<string, unknown>): Charge {
  const lines = input.lines
  if (!Array.isArray(lines) || lines.length !== 2) throw new Error("`lines` must be [first, last].")
  return {
    title: text(input, "title"),
    file: text(input, "file").replace(/^\.\//, ""),
    lines: [Number(lines[0]), Number(lines[1])],
    excerpt: text(input, "excerpt"),
    why: text(input, "why"),
    cure: readCure(input.cure),
  }
}

export function prove(
  onProve: (repro: Repro, cure?: Charge["cure"]) => Promise<{ content: string; ends?: boolean; failed?: boolean }>,
): SeatTool {
  return {
    name: "prove",
    description: [
      "Have the harness try the charge. `command` runs from the repository root.",
      "On the code as it is, it must print `bug`. With the cure applied, the same command must print `fixed` instead.",
      "It has to import or execute the code. One that searches the source text is thrown out.",
      "You are told what it printed, and may try again.",
    ].join(" "),
    schema: {
      type: "object",
      properties: {
        ...PROBE_SCHEMA,
        bug: { type: "string", description: "Printed when the defect is present, such as RESULT=wrong." },
        fixed: { type: "string", description: "Printed when it is not, such as RESULT=right." },
        cure: { ...CURE_SCHEMA, description: "Only if the cure in your brief is itself wrong: a better one." },
      },
      required: ["files", "command", "bug", "fixed"],
    },
    brief: (i) => String(i.command).split("\n")[0]!.slice(0, 120),
    run: async (input) =>
      onProve(readRepro(input), input.cure === undefined || input.cure === null ? undefined : readCure(input.cure)),
  }
}

export const readRepro = (input: Record<string, unknown>): Repro => ({
  ...readProbe(input),
  bug: text(input, "bug"),
  fixed: text(input, "fixed"),
})

export function rest(description: string, onRest: (summary: string) => string | undefined): SeatTool {
  return {
    name: "rest",
    description,
    schema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] },
    brief: (i) => String(i.summary ?? "").slice(0, 160),
    async run(input) {
      const refusal = onRest(text(input, "summary"))
      return refusal ? { content: refusal, failed: true } : { content: "Closed.", ends: true }
    },
  }
}

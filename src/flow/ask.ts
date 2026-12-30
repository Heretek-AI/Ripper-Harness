// Answers a question, statement by statement, with the backing of each shown.
import { join } from "node:path"
import { Bench } from "../core/bench.ts"
import { type Holding, Ledger } from "../core/ledger.ts"
import { fire, strayFile } from "../core/probe.ts"
import { pathsOf, survey } from "../core/tree.ts"
import { veil } from "../core/veil.ts"
import { ORACLE } from "../seats/prompts.ts"
import { runSeat, type SeatTool, text } from "../seats/run.ts"
import { list, look, object, PROBE_SCHEMA, readProbe, run, search } from "../seats/tools.ts"
import { testimonyFor } from "./audit.ts"
import { blindBench, decrees, ground, type RunContext } from "./context.ts"
import type { Statement } from "./events.ts"

export async function ask(ctx: RunContext, question: string, earlier: string[] = []): Promise<Statement[]> {
  const { emit } = ctx
  emit({ type: "stage", stage: "ask", note: question })
  const tree = await survey(ctx.root)
  const ledger = await Ledger.open(ctx.root)
  const code = pathsOf(tree, "source", "config")
  const whole = () => Bench.raise({ ...ground(ctx), paths: tree.files.map((f) => f.path) })
  const probeOf = (value: unknown) => {
    const input = object(value, "probe")
    const probe = { ...readProbe(input), expect: text(input, "expect") }
    const bad = strayFile(probe)
    if (bad) throw new Error(bad)
    if (probe.expect.trim() === "") throw new Error("`expect` must be something the command prints.")
    return probe
  }
  // This code reads the real machine, so a path a model gives has to be one of the project's own.
  const surveyed = (path: string) => tree.files.some((f) => f.path === path)
  let statements: Statement[] = []

  const back = async (value: unknown): Promise<Statement> => {
    const input = object(value, "statements")
    const said = text(input, "text")
    if (input.probe) {
      const probe = probeOf(input.probe)
      const held = (await fire(probe, whole)).said(probe.expect)
      return held
        ? { text: said, backing: "proven", note: `\`${probe.command}\` printed "${probe.expect}"` }
        : { text: said, backing: "rust", note: `\`${probe.command}\` never printed "${probe.expect}"` }
    }
    if (input.cite) {
      const cite = object(input.cite, "cite")
      const where = text(cite, "file").replace(/^\.\//, "")
      const wrong = surveyed(where) ? await misquote(join(tree.root, where), cite) : `there is no ${where}`
      return wrong
        ? { text: said, backing: "rust", note: wrong }
        : { text: said, backing: "cited", note: `${where}:${(cite.lines as number[])[0]}` }
    }
    return { text: said, backing: "rust", note: "no evidence was offered" }
  }

  const answer: SeatTool = {
    name: "answer",
    description: "Give your answer. Every statement carries either `cite` or `probe`, or is shown as rusted.",
    schema: {
      type: "object",
      properties: {
        statements: {
          type: "array",
          items: {
            type: "object",
            properties: {
              text: { type: "string" },
              cite: {
                type: "object",
                properties: {
                  file: { type: "string" },
                  lines: { type: "array", items: { type: "integer" } },
                  excerpt: { type: "string", description: "Copied exactly." },
                },
                required: ["file", "lines", "excerpt"],
              },
              probe: {
                type: "object",
                properties: {
                  ...PROBE_SCHEMA,
                  expect: { type: "string", description: "What it prints when the statement is true." },
                },
                required: ["files", "command", "expect"],
              },
            },
            required: ["text"],
          },
        },
      },
      required: ["statements"],
    },
    brief: (i) => `${Array.isArray(i.statements) ? i.statements.length : 0} statements`,
    async run(input) {
      if (!Array.isArray(input.statements)) throw new Error("`statements` must be a list.")
      statements = await Promise.all(input.statements.map(back))
      emit({ type: "answer", statements })
      return { content: "Shown to the user.", ends: true }
    },
  }

  const remember: SeatTool = {
    name: "remember",
    description:
      "Leave a question for later sessions, with a command whose output answers it. Kept only if the command prints `expect` now and would notice a defect.",
    schema: {
      type: "object",
      properties: {
        question: { type: "string" },
        deps: { type: "array", items: { type: "string" }, description: "Files the answer depends on." },
        probe: {
          type: "object",
          properties: { ...PROBE_SCHEMA, expect: { type: "string" } },
          required: ["files", "command", "expect"],
        },
      },
      required: ["question", "deps", "probe"],
    },
    brief: (i) => String(i.question),
    async run(input) {
      const deps = Array.isArray(input.deps) ? input.deps.map(String) : []
      const missing = deps.find((path) => !surveyed(path))
      if (missing || deps.length === 0)
        return {
          content: missing ? `${missing} does not exist.` : "Name the files the answer depends on.",
          failed: true,
        }
      const claim = await ledger.record({
        question: text(input, "question"),
        deps,
        probe: probeOf(input.probe),
        by: "oracle",
      })
      const holding = await ledger.reforge(claim, tree, ctx.jail, ctx.signal)
      emit({ type: "holding", holding })
      if (holding.temper === "forged") return "Forged. It held, and the command noticed a planted defect."
      return {
        content:
          holding.temper === "slag"
            ? "The command does not print that."
            : "Kept as hearsay: the command noticed none of the defects planted in those files.",
        failed: true,
      }
    },
  }

  const recall: SeatTool = {
    name: "recall",
    description:
      "Put one of the open questions to the code again. Its command is run, and you get what it prints only if that has not changed.",
    schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    brief: (i) => String(i.id),
    async run(input) {
      const known = ledger.holdings(tree).find((h) => h.claim.id === text(input, "id"))
      if (!known) return { content: "There is no such question.", failed: true }
      const now = await ledger.reforge(known.claim, tree, ctx.jail, ctx.signal)
      emit({ type: "holding", holding: now })
      if (now.temper === "forged") return printed(now)
      return now.temper === "slag"
        ? "It prints something else now. Find out for yourself."
        : "Its command noticed none of the defects planted in those files, so it proves nothing. Find out for yourself."
    },
  }

  const testimony: SeatTool = {
    name: "testimony",
    description: "Comments, test names and documents that mention a file. Unverified.",
    schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    brief: (i) => String(i.path),
    async run(input) {
      const path = text(input, "path").replace(/^\.\//, "")
      if (!surveyed(path)) return { content: `There is no ${path}.`, failed: true }
      const said = await testimonyFor(tree, {
        id: "",
        files: [{ path, from: 1, lines: 0, whole: true }],
        lines: 0,
        risk: 0,
      })
      return said.map((s) => `[${s.file}:${s.line}] ${s.text}`).join("\n") || "Nobody has said anything about it."
    },
  }

  const bench = await blindBench(ctx, tree)
  try {
    await runSeat({
      seat: "oracle",
      role: "oracle",
      model: ctx.model("oracle"),
      system: ORACLE,
      brief: `${question}${thread(earlier)}${await decrees(ctx.root)}${memory(ledger.holdings(tree))}`,
      tools: [look(bench), search(bench, code), list(code), run(bench), testimony, recall, remember, answer],
      budget: ctx.budget,
      signal: ctx.signal,
      emit,
    })
  } finally {
    await bench.dispose()
  }
  return statements
}

/** Why a citation does not hold, or undefined. */
async function misquote(path: string, cite: Record<string, unknown>): Promise<string | undefined> {
  const [from = 0, to = from] = Array.isArray(cite.lines) ? cite.lines.map(Number) : []
  const lines = veil(path, await Bun.file(path).text()).text.split("\n")
  if (![from, to].every(Number.isInteger) || from < 1 || to < from || to > lines.length)
    return `${from}-${to} is not a range of its ${lines.length} lines`
  const squash = (s: string) => s.replace(/\s+/g, "")
  const excerpt = squash(text(cite, "excerpt"))
  const quoted = squash(lines.slice(from - 1, to).join(""))
  return excerpt.length > 7 && quoted.includes(excerpt) ? undefined : `the quoted code is not at line ${from}`
}

const thread = (earlier: string[]) =>
  earlier.length === 0
    ? ""
    : `\n\nThe user asked these before, for context:\n${earlier
        .slice(-5)
        .map((q) => `- ${q}`)
        .join("\n")}`

const printed = ({ claim }: Holding) => `\`${claim.probe.command}\` prints: ${claim.probe.expect}`

/** Answers come along only while they are provably true of these exact files. Everything else is only a question. */
function memory(holdings: Holding[]): string {
  const forged = holdings.filter((h) => h.temper === "forged")
  const open = holdings.filter((h) => h.temper === "rusted")
  const parts: string[] = []
  if (forged.length > 0)
    parts.push(`Proven on exactly these files:\n${forged.map((h) => `- ${h.claim.question} ${printed(h)}`).join("\n")}`)
  if (open.length > 0)
    parts.push(
      `Answered once, but the files have changed since. Use \`recall\` to ask again:\n${open.map((h) => `- ${h.claim.id}: ${h.claim.question}`).join("\n")}`,
    )
  return parts.map((part) => `\n\n${part}`).join("")
}

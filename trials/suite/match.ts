// Generic blind dual-judge matcher for findings without an executable proof (#10).
//
//   bun trials/suite/match.ts --key <key.json> --out <out.json> <name>=<FINDINGS.md or report.json>...
//
// Generalizes trials/batch/match.ts to any project key. Two models of different vendors judge
// each finding alone and in random order without knowing which setup or run produced it.
import { parseArgs } from "node:util"
import type { BugKeyEntry } from "./schema.ts"

interface Judge {
  model: string
  /** Dollars for a million tokens: input, cached input, output. */
  price: [number, number, number]
}

const DEFAULT_JUDGES: Judge[] = [
  { model: "opencode-go/deepseek-v4.1-flash", price: [0.12, 0.0024, 0.48] },
  { model: "opencode-go/muse-ember-1.1", price: [0.07, 0.002, 0.35] },
]
const AT_ONCE = 12
const LONGEST = 7000
const LONGEST_FIX = 3000
const byAlpha = (a: string, b: string) => a.localeCompare(b)

export type Degree = "whole" | "part"
export type Ruling = Record<string, Degree>

export interface MatchEntry {
  id: string
  run: string
  /** Position in the run's output (0-indexed), used for top-10 accounting on prose reports. */
  index: number
  text: string
  asked: string
  rulings: (Ruling | null)[]
}

const NO_FINDING = [
  "clean",
  "summary",
  "method",
  "environment",
  "coverage",
  "scope",
  "baseline",
  "note",
  "severity counts",
]

/** Splits a Markdown findings report (e.g. plain OpenCode's FINDINGS.md) into individual finding sections. */
export function sectionsOf(markdown: string): string[] {
  let fenced = false
  const sections: string[][] = []
  for (const line of markdown.split("\n")) {
    if (line.trimStart().startsWith("```")) fenced = !fenced
    if (!fenced && line.startsWith("## ")) sections.push([line.slice(3)])
    else if (!fenced && (line.startsWith("# ") || line.startsWith("### Wave"))) sections.push([""])
    else sections.at(-1)?.push(line)
  }
  const reports = ([title]: string[]) =>
    title !== undefined &&
    title !== "" &&
    !NO_FINDING.some((words) => title.toLowerCase().startsWith(words)) &&
    !/clean areas|audit summary/i.test(title)
  return sections.filter(reports).map((lines) => lines.join("\n").trim())
}

interface Reported {
  state: string
  summary?: string
  accusation: { title: string; file: string; lines: number[]; excerpt: string; why: string }
}

export async function findingsIn(path: string, includeUnproven = false): Promise<string[]> {
  if (!path.endsWith(".json")) return sectionsOf(await Bun.file(path).text())
  const { findings, issues } = await Bun.file(path).json()
  if (issues)
    return issues.map((i: Record<string, string>) => [i.title, i.location, i.violates, i.impact, i.repro].join("\n"))
  return (findings as Reported[])
    .filter(({ state }) => includeUnproven || state === "proven" || state === "disputed")
    .map(({ accusation: a, summary }) =>
      [a.title, `${a.file}:${a.lines.join("-")}`, a.excerpt, a.why, summary ?? ""].join("\n"),
    )
}

function buildBrief(project: string, baseSha: string, key: BugKeyEntry[]): string {
  const known = key.map((k) => {
    const parts = [`### ${k.id}`, k.title, `Files: ${k.src.join(", ")}`]
    if (k.code) parts.push(`Faulty code:\n${k.code}`)
    if (k.fixDiff) parts.push(`What its repair changed:\n${k.fixDiff.slice(0, LONGEST_FIX)}`)
    if (k.cured?.length) parts.push(`Cured tests: ${k.cured.join("; ")}`)
    if (k.check) parts.push(`Check (${k.bug} -> ${k.fixed}):\n${k.check.trim()}`)
    return parts.join("\n")
  })
  return `You match bug reports about ${project} at commit ${baseSha.slice(0, 12)} to a list of known defects. Nearly every report is about something else entirely, and then the right answer is no match.

A report matches "whole" when it describes the known defect itself: whoever repaired what the report describes would have fixed that bug.
A report matches "part" when it describes the same fault in the same code, but only a side of it.
The same file, the same function or the same theme is not a match. A report may match several defects if it describes each of them.

The known defects:

${known.join("\n\n")}

Answer with JSON alone: {"why": "one sentence", "matches": [{"id": "...", "degree": "whole" or "part"}]}, with an empty list for no match.`
}

function hasCompleteRulings(entry: MatchEntry, judgeCount: number): boolean {
  return entry.rulings.length === judgeCount && entry.rulings.every((r) => r !== null)
}

/** Matches findings from one or more runs against a generic BugKeyEntry list using two blind judges. */
export async function blindMatch(options: {
  project: string
  baseSha: string
  key: BugKeyEntry[]
  runs: { name: string; path: string }[]
  outPath: string
  includeUnproven?: boolean
  judges?: Judge[]
}): Promise<{ entries: MatchEntry[]; dollars: number; unsure: MatchEntry[]; incomplete: number }> {
  const judges = options.judges ?? DEFAULT_JUDGES
  const brief = buildBrief(options.project, options.baseSha, options.key)
  const asked = Bun.hash(JSON.stringify([brief, judges.map((j) => j.model), LONGEST])).toString(36)
  const validIds = new Set(options.key.map((k) => k.id))

  const pool: MatchEntry[] = []
  for (const run of options.runs) {
    const own = await findingsIn(run.path, options.includeUnproven)
    for (const [index, text] of own.entries()) {
      pool.push({
        id: Bun.hash(`${run.name}\0${index}\0${text}`).toString(36).slice(0, 7),
        run: run.name,
        index,
        text,
        asked,
        rulings: [],
      })
    }
  }

  const outFile = Bun.file(options.outPath)
  const before: MatchEntry[] = (await outFile.exists()) ? await outFile.json() : []
  if (before.some((e) => e.asked !== asked))
    throw new Error(`${options.outPath} holds answers to another key, brief or pair of judges. Name a new file.`)
  const settled = new Map(before.filter((e) => hasCompleteRulings(e, judges.length)).map((e) => [e.id, e]))
  for (const entry of pool) entry.rulings = settled.get(entry.id)?.rulings ?? []

  let dollars = 0
  const rule = async ({ model, price }: Judge, text: string, tries = 4): Promise<Ruling | null> => {
    try {
      const answer = await fetch(`${process.env.LLM_URL}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${process.env.LLM_KEY}` },
        body: JSON.stringify({
          model,
          reasoning_effort: "high",
          messages: [
            { role: "system", content: brief },
            { role: "user", content: `The report:\n\n${text.slice(0, LONGEST)}` },
          ],
        }),
      })
      const { choices, usage } = (await answer.json()) as {
        choices: { message: { content?: string } }[]
        usage: {
          prompt_tokens: number
          completion_tokens: number
          prompt_tokens_details?: { cached_tokens?: number }
        }
      }
      const cached = usage.prompt_tokens_details?.cached_tokens ?? 0
      dollars +=
        ((usage.prompt_tokens - cached) * price[0] + cached * price[1] + usage.completion_tokens * price[2]) / 1e6
      const said = choices[0]?.message.content ?? ""
      const { matches } = JSON.parse(said.slice(said.indexOf("{"), said.lastIndexOf("}") + 1)) as {
        matches: { id: string; degree: Degree }[]
      }
      const real = matches.filter(({ id }) => validIds.has(id))
      return Object.fromEntries(real.map(({ id, degree }) => [id, degree === "whole" ? "whole" : "part"]))
    } catch (error) {
      if (tries === 0) {
        console.log(`${model} gave no answer that could be read: ${(error as Error).message}`)
        return null
      }
      await Bun.sleep(5000 * 2 ** (4 - tries))
      return rule({ model, price }, text, tries - 1)
    }
  }

  const open = pool.filter((entry) => !hasCompleteRulings(entry, judges.length))
  if (open.length > 0) {
    if (!process.env.LLM_URL || !process.env.LLM_KEY) {
      throw new Error(
        `Cannot grade ${open.length} uncached finding(s) without LLM_URL and LLM_KEY; offline reuse is only allowed when all findings have cached rulings.`,
      )
    }
    const queue = open.map((entry) => ({ entry, at: Math.random() })).sort((a, b) => a.at - b.at)
    const work = async () => {
      for (let next = queue.pop(); next; next = queue.pop()) {
        next.entry.rulings = await Promise.all(judges.map((judge) => rule(judge, next.entry.text)))
        if (queue.length % 20 === 0) await Bun.write(options.outPath, JSON.stringify(pool, null, 2))
      }
    }
    await Promise.all(Array.from({ length: AT_ONCE }, work))
  }
  await Bun.write(options.outPath, JSON.stringify(pool, null, 2))

  const incomplete = pool.filter((e) => !hasCompleteRulings(e, judges.length)).length
  const unsure = pool
    .filter(
      (entry) =>
        !hasCompleteRulings(entry, judges.length) ||
        options.key.some(({ id }) => entry.rulings[0]?.[id] !== entry.rulings[1]?.[id]),
    )
    .sort((a, b) => a.id.localeCompare(b.id))
  return { entries: pool, dollars, unsure, incomplete }
}

/**
 * Extracts known bug IDs agreed by both blind judges across all findings and within the first 10.
 * Refuses to produce a score if any finding lacks complete non-null judge rulings.
 */
export function agreedByJudges(
  entries: MatchEntry[],
  runName: string,
  judgeCount = 2,
): { top10: string[]; total: string[] } {
  const own = entries.filter((e) => e.run === runName).sort((a, b) => a.index - b.index)
  const missing = own.filter((e) => !hasCompleteRulings(e, judgeCount))
  if (missing.length > 0)
    throw new Error(
      `Cannot score ${runName}: ${missing.length} finding(s) lack complete rulings from all ${judgeCount} judges.`,
    )
  const agreed = (subset: MatchEntry[]) => {
    const ids = new Set<string>()
    for (const { rulings } of subset) {
      const [a, b] = rulings
      if (!a || !b) continue
      for (const id of Object.keys(a)) if (b[id]) ids.add(id)
    }
    return [...ids].sort(byAlpha)
  }
  return { top10: agreed(own.slice(0, 10)), total: agreed(own) }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      key: { type: "string" },
      out: { type: "string" },
      project: { type: "string", default: "project" },
      base: { type: "string", default: "unknown" },
      charges: { type: "boolean", default: false },
    },
    allowPositionals: true,
  })
  if (!values.key || !values.out || positionals.length === 0) {
    console.error("Usage: bun trials/suite/match.ts --key <key.json> --out <out.json> <name>=<path>...")
    process.exit(2)
  }
  const raw = (await Bun.file(values.key).json()) as
    | BugKeyEntry[]
    | { project?: string; baseSha?: string; bugs: BugKeyEntry[] }
  const key = Array.isArray(raw) ? raw : raw.bugs
  const project = Array.isArray(raw) ? String(values.project) : (raw.project ?? String(values.project))
  const baseSha = Array.isArray(raw) ? String(values.base) : (raw.baseSha ?? String(values.base))
  const runs = positionals.map((arg) => {
    const at = arg.indexOf("=")
    if (at < 1) throw new Error(`Expected <name>=<path>, got "${arg}".`)
    return { name: arg.slice(0, at), path: arg.slice(at + 1) }
  })
  const { entries, dollars, unsure, incomplete } = await blindMatch({
    project,
    baseSha,
    key,
    runs,
    outPath: values.out,
    includeUnproven: values.charges || Boolean(process.env.CHARGES),
  })
  console.log(
    `${entries.length} findings, the judges differ on ${unsure.length} (${incomplete} incomplete), $${dollars.toFixed(3)} this time`,
  )
  for (const { id, text, rulings } of unsure)
    console.log(`${id}  ${text.split("\n")[0]?.slice(0, 110)}\n    ${JSON.stringify(rulings)}`)
}

if (import.meta.main) await main()

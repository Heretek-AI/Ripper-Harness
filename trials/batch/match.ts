// Which findings are known defects, judged without knowing which set-up or run a finding came from.
//
//   match.ts <out.json> <name>=<FINDINGS.md or report.json>...
//
// Two models of different vendors read each finding on its own, in random order, next to the key. Where they differ, both
// answers are kept for a person, still without the name of the run. Environment: LLM_URL and LLM_KEY. CHARGES=1 takes every
// charge in a report by Ripper, proven or not, to see what its readers noticed.
import { BROKEN, KEY } from "../teamwork-fa59b71/key.ts"

interface Judge {
  model: string
  /** Dollars for a million tokens: input, cached input, output. */
  price: [number, number, number]
}
const JUDGES: Judge[] = [
  { model: "opencode-go/deepseek-v4.1-flash", price: [0.12, 0.0024, 0.48] },
  { model: "opencode-go/muse-ember-1.1", price: [0.07, 0.002, 0.35] },
]
const AT_ONCE = 12
/** What a judge reads of one finding. The longest ones repeat themselves in their logs. */
const LONGEST = 7000

type Degree = "whole" | "part"
type Ruling = Record<string, Degree>
interface Entry {
  id: string
  run: string
  text: string
  /** Stands for what the judges were asked: brief, key, models and length. */
  asked?: string
  /** One for each judge, and null from one who gave no answer that could be read. */
  rulings: (Ruling | null)[]
}

/** Sections on what was clean, on method and on cleaning up report nothing. */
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

function sectionsOf(markdown: string): string[] {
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

async function findingsIn(path: string): Promise<string[]> {
  if (!path.endsWith(".json")) return sectionsOf(await Bun.file(path).text())
  const { findings, issues } = await Bun.file(path).json()
  if (issues)
    return issues.map((i: Record<string, string>) => [i.title, i.location, i.violates, i.impact, i.repro].join("\n"))
  return (findings as Reported[])
    .filter(({ state }) => process.env.CHARGES || state === "proven" || state === "disputed")
    .map(({ accusation: a, summary }) =>
      [a.title, `${a.file}:${a.lines.join("-")}`, a.excerpt, a.why, summary ?? ""].join("\n"),
    )
}

const known = KEY.map(
  ({ id, title, file, code, check, bug, fixed }) =>
    `### ${id}\n${title}\nFaulty code in ${file}:\n${code}\nThe check prints ${bug} with the defect and ${fixed} without:\n${check.trim()}`,
)
const BRIEF = `You match bug reports about one program to a list of known defects. The program is a plugin for a coding agent, at commit ${BROKEN.slice(0, 7)}. Nearly every report is about something else entirely, and then the right answer is no match.

For each known defect you get its title, the faulty code, and a check that prints one word while the defect is there and another once it is repaired.

A report matches "whole" when it describes the known defect itself: whoever repaired what the report describes would have turned that check around.
A report matches "part" when it describes the same fault in the same code, but only a side of it, so that the obvious repair could leave the check as it is.
The same file, the same function or the same theme is not a match. A report may match several defects if it describes each of them.

The known defects:

${known.join("\n\n")}

Answer with JSON alone: {"why": "one sentence", "matches": [{"id": "...", "degree": "whole" or "part"}]}, with an empty list for no match.`

const ASKED = Bun.hash(JSON.stringify([BRIEF, JUDGES.map(({ model }) => model), LONGEST])).toString(36)

let dollars = 0

async function rule({ model, price }: Judge, text: string, tries = 4): Promise<Ruling | null> {
  try {
    const answer = await fetch(`${process.env.LLM_URL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.LLM_KEY}` },
      body: JSON.stringify({
        model,
        reasoning_effort: "high",
        messages: [
          { role: "system", content: BRIEF },
          { role: "user", content: `The report:\n\n${text.slice(0, LONGEST)}` },
        ],
      }),
    })
    const { choices, usage } = await answer.json()
    const cached = usage.prompt_tokens_details?.cached_tokens ?? 0
    dollars +=
      ((usage.prompt_tokens - cached) * price[0] + cached * price[1] + usage.completion_tokens * price[2]) / 1e6
    const said: string = choices[0].message.content ?? ""
    const { matches } = JSON.parse(said.slice(said.indexOf("{"), said.lastIndexOf("}") + 1))
    const real = (matches as { id: string; degree: Degree }[]).filter(({ id }) => KEY.some((k) => k.id === id))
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

const [out, ...runs] = process.argv.slice(2) as [string, ...string[]]
const pool: Entry[] = []
for (const run of runs) {
  const at = run.indexOf("=")
  const own = await findingsIn(run.slice(at + 1))
  console.log(`${run.slice(0, at)}: ${own.length} findings`)
  for (const text of own)
    pool.push({ id: Bun.hash(text).toString(36).slice(0, 7), run: run.slice(0, at), text, asked: ASKED, rulings: [] })
}

// What an interrupted run had settled is kept, if the question is still the same.
const before: Entry[] = (await Bun.file(out).exists()) ? await Bun.file(out).json() : []
if (before.some(({ asked }) => asked !== ASKED))
  throw new Error(`${out} holds answers to another key, brief or pair of judges. Name a new file.`)
const settled = new Map(before.filter((e) => e.rulings.length > 0 && !e.rulings.includes(null)).map((e) => [e.id, e]))
for (const entry of pool) entry.rulings = settled.get(entry.id)?.rulings ?? []

if (process.env.LLM_URL) {
  const open = pool.filter(({ rulings }) => rulings.length === 0)
  const queue = open.map((entry) => ({ entry, at: Math.random() })).sort((a, b) => a.at - b.at)
  const work = async () => {
    for (let next = queue.pop(); next; next = queue.pop()) {
      const { entry } = next
      entry.rulings = await Promise.all(JUDGES.map((judge) => rule(judge, entry.text)))
      if (queue.length % 20 === 0) await Bun.write(out, JSON.stringify(pool, null, 2))
    }
  }
  await Promise.all(Array.from({ length: AT_ONCE }, work))
}
await Bun.write(out, JSON.stringify(pool, null, 2))

const unsure = pool
  .filter(({ rulings: [a, b] }) => a === null || b === null || KEY.some(({ id }) => a?.[id] !== b?.[id]))
  .sort((a, b) => a.id.localeCompare(b.id))
console.log(`${pool.length} findings, the judges differ on ${unsure.length}, $${dollars.toFixed(3)} this time`)
for (const { id, text, rulings } of unsure)
  console.log(`${id}  ${text.split("\n")[0]?.slice(0, 110)}\n    ${JSON.stringify(rulings)}`)

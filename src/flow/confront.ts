// Brings back what was said about the code, as statements to disprove one at a time.
import { basename, join } from "node:path"
import type { Lie } from "../core/docs.ts"
import { importsOf, type Lot } from "../core/lots.ts"
import { namesOfTests } from "../core/promises.ts"
import { pathsOf, type Tree } from "../core/tree.ts"
import { type Testimony, veil } from "../core/veil.ts"
import { anyWord } from "../core/words.ts"
import { integer, type SeatTool, text } from "../seats/run.ts"
import type { Emit } from "./events.ts"

const ASSERTIVE = anyWord(
  ["always", "never", "must", "only", "cannot", "can't", "at most", "at least", "exactly", "already"],
  ["guarantee*", "ensure*", "safe*", "valid*", "atomic*", "sanitiz*", "escap*", "assum*"],
  ["return*", "throw*", "reject*", "null", "undefined", "empty", "TODO", "FIXME", "HACK"],
)
const MAX_STATEMENTS = 40

/** What claims the most comes first. */
function weighed(statements: Testimony[]): Testimony[] {
  const weight = (s: Testimony) => [...s.text.matchAll(ASSERTIVE)].length
  return statements
    .filter((s) => s.text.length > 12)
    .sort((a, b) => weight(b) - weight(a))
    .slice(0, MAX_STATEMENTS)
    .map((s) => ({ ...s, text: s.text.slice(0, 400) }))
}

/** The comments in a lot. */
export async function commentsIn(root: string, lot: Lot): Promise<Testimony[]> {
  const said = await Promise.all(
    lot.files.map(async ({ path, from, lines, whole }) => {
      const { withheld } = veil(path, await Bun.file(join(root, path)).text())
      return withheld.filter(({ line }) => whole || (line >= from && line < from + lines))
    }),
  )
  return weighed(said.flat())
}

/** Everything anybody has said about a file: its comments, the names of its tests, and documents that mention it. */
export async function testimonyFor(tree: Tree, path: string): Promise<Testimony[]> {
  const read = (file: string) => Bun.file(join(tree.root, file)).text()
  const statements: Testimony[] = [...veil(path, await read(path)).withheld]
  const sources = new Set(pathsOf(tree, "source"))
  for (const test of pathsOf(tree, "test")) {
    const body = await read(test)
    if (importsOf(test, body, sources).includes(path))
      statements.push(
        ...namesOfTests(test, body).map(({ file, line, text }) => ({ file, line, text: `Test: ${text}` })),
      )
  }
  for (const file of pathsOf(tree, "word", "prompt"))
    for (const [i, line] of (await read(file)).split("\n").entries())
      if (line.includes(basename(path)))
        statements.push({ file, line: i + 1, text: line.replace(/^[\s#>*|-]+/, "").trim() })
  return weighed(statements)
}

export const numbered = (statements: Testimony[]) =>
  statements.map((s, i) => `${i + 1}. [${s.file}:${s.line}] ${s.text}`).join("\n")

/** Readers use the only button they are given, also for what they agree with. So agreeing is one. */
export function settle(statements: Testimony[], lies: Lie[], emit: Emit): SeatTool {
  return {
    name: "settle",
    description:
      "Record what you found out about a statement. `holds`: the code does this. `wrong`: the code does something else, and the code is right. `open`: this code does not say, or the statement is cut short or too vague to be wrong.",
    schema: {
      type: "object",
      properties: {
        number: { type: "integer" },
        ruling: { type: "string", enum: ["holds", "wrong", "open"] },
        shows: { type: "string", description: "For `wrong`: what the code does instead, with file:line." },
      },
      required: ["number", "ruling"],
    },
    brief: (i) => `#${i.number} ${i.ruling} ${typeof i.shows === "string" ? i.shows : ""}`,
    async run(input) {
      const statement = statements[integer(input, "number") - 1]
      if (!statement) return { content: `There is no statement ${input.number}.`, failed: true }
      const ruling = text(input, "ruling")
      if (!["holds", "wrong", "open"].includes(ruling))
        return { content: "`ruling` is `holds`, `wrong` or `open`.", failed: true }
      if (ruling === "wrong") {
        const { file: doc, line, text: says } = statement
        lies.push({ doc, line, says, shows: text(input, "shows"), check: "comment" })
        emit({ type: "lies", lies: lies.slice(-1) })
      }
      return "Recorded."
    },
  }
}

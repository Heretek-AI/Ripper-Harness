// Plays every seat on the Reliquary without a model, so the harness can be seen
// working before anybody has configured a key.
//
// The seats here know the six real defects and can spot most planted ones,
// because they compare what they read with the original. That is cheating, and it
// is only fit for a demo. One of them also lies, so there is something to refuse.
import type { SeatName } from "../config.ts"
import { veil } from "../core/veil.ts"
import { type Move, type Script, scriptedModel } from "../model/scripted.ts"
import type { Model, Result } from "../model/types.ts"
import { KNOWN, type KnownDefect, RELIQUARY } from "./reliquary.ts"

const veiled = (path: string) => veil(path, RELIQUARY[path] ?? "").text.split("\n")

export const lineOf = (known: KnownDefect) => veiled(known.file).findIndex((line) => line.trimEnd() === known.line) + 1

export function charge(known: KnownDefect, number?: number): Move["calls"][number] {
  const line = lineOf(known)
  return {
    name: "accuse",
    input: {
      ...(number && { number }),
      title: known.title,
      file: known.file,
      lines: [line, line],
      excerpt: known.line.trim(),
      why: known.why,
      cure: { start: line, end: line, text: known.cure },
    },
  }
}

export const showing = ({
  check,
  bug,
  fixed,
}: Pick<KnownDefect, "check" | "bug" | "fixed">): Move["calls"][number] => ({
  name: "prove",
  input: { files: [{ path: ".repro/check.ts", content: check }], command: "bun .repro/check.ts", bug, fixed },
})

const mentioned = (brief: string) =>
  Object.keys(RELIQUARY).filter((path) => path.startsWith("src/") && brief.includes(path))

/** Lines that differ from the project as shipped: whatever was planted in this copy. */
export function planted(files: string[], results: Result[]): Move["calls"] {
  return files.flatMap((file, i) => {
    const original = veiled(file)
    const here = [...original]
    for (const row of (results[i]?.content ?? "").split("\n")) {
      const [n, ...rest] = row.split("\t")
      if (Number(n)) here[Number(n) - 1] = rest.join("\t")
    }
    const differs = (n: number) => here[n - 1]?.trimEnd() !== original[n - 1]?.trimEnd()
    return here.flatMap((_, at) => {
      const start = at + 1
      if (!differs(start) || differs(start - 1)) return []
      let end = start
      while (differs(end + 1)) end++
      // Where a check is gone there is nothing to quote, so the line before it is quoted too.
      const lines = [here.findLastIndex((line, n) => n < start && line.trim().length > 7) + 1, end]
      const cure = original.slice(start - 1, end).join("\n")
      return [
        {
          name: "accuse",
          input: {
            title: `This should read: ${cure.trim()}`,
            file,
            lines,
            excerpt: here.slice(lines[0]! - 1, end).join("\n"),
            why: "The callers expect the opposite.",
            cure: { start, end, text: cure },
          },
        },
      ]
    })
  })
}

const hunter: Script = function* (brief, { system }) {
  const files = mentioned(brief)
  const lens = system.includes("Your angle is input") ? "breaker" : "bookkeeper"
  const seen = yield {
    say: `Reading ${files.length} files. `,
    calls: files.map((path) => ({ name: "look", input: { path } })),
  }
  const found = planted(files, seen)
  // One planted defect in five goes unseen, as it would with a real reader.
  if (found.length > 0)
    yield {
      say: "Something here does not add up. ",
      calls: found.filter((c) => Number(Bun.hash.xxHash32(JSON.stringify(c.input.title) + lens)) % 5 > 0),
    }
  for (const known of KNOWN.filter((k) => k.by === lens && files.includes(k.file))) {
    yield { say: `${known.why} `, calls: [charge(known)] }
  }
  if (lens === "breaker" && files.includes("src/bell.ts")) {
    const line = veiled("src/bell.ts").findIndex((l) => l.includes("Math.min(ceiling")) + 1
    const excerpt = veiled("src/bell.ts")[line - 1]!.trim()
    yield {
      say: "The ceiling looks wrong to me. ",
      calls: [
        {
          name: "accuse",
          input: {
            title: "Backoff can exceed its ceiling",
            file: "src/bell.ts",
            lines: [line, line],
            excerpt,
            why: "I am confident this overflows.",
            cure: { start: line, end: line, text: "  return Math.min(ceiling, base * 2 ** Math.min(16, attempt - 1))" },
          },
        },
      ],
    }
  }
  yield {
    say: "That is all I can show. ",
    calls: [{ name: "rest", input: { summary: `Read ${files.length} files.` } }],
  }
}

const confronter: Script = function* (brief) {
  const files = mentioned(brief)
  yield {
    say: "Taking the statements one at a time. ",
    calls: files.map((path) => ({ name: "look", input: { path } })),
  }
  const past = brief.split("\n").find((line) => line.includes("Pages start at 1"))
  if (past) {
    const line = veiled("src/scroll.ts").findIndex((l) => l.includes("Math.max(1, page)")) + 1
    yield {
      say: "Pages are said to start at 1, but page 0 is served as well. ",
      calls: [
        {
          name: "accuse",
          input: {
            title: PAGE_ZERO.title,
            file: "src/scroll.ts",
            lines: [line, line],
            excerpt: veiled("src/scroll.ts")[line - 1]!.trim(),
            why: "The statement says pages start at 1.",
            cure: { start: line, end: line, text: "  const from = page < 1 ? all.length : (page - 1) * size" },
          },
        },
      ],
    }
  }
  const adds = /^(\d+)\. .*shares always add up/m.exec(brief)
  if (adds)
    yield {
      calls: [
        {
          name: "settle",
          input: {
            number: Number(adds[1]),
            ruling: "wrong",
            shows: "src/toll.ts:5 gives everyone the rounded-down share and drops the remainder.",
          },
        },
      ],
    }
  const other = [...brief.matchAll(/^(\d+)\. /gm)].find((m) => m[1] !== adds?.[1])
  if (other) yield { calls: [{ name: "settle", input: { number: Number(other[1]), ruling: "holds" } }] }
  yield { calls: [{ name: "rest", input: { summary: "Checked every statement." } }] }
}

/** Picks the promises that a script has something to say about. */
const clerk: Script = function* (brief) {
  const numbers = [...brief.matchAll(/^(\d+)\. .*(?:expire after|lent again|Only a keeper)/gm)].map((m) => Number(m[1]))
  yield {
    say: "Most of this is talk. A few of these could be broken. ",
    calls: [{ name: "file", input: { groups: [{ about: "who may do what", gravity: "high", numbers }] } }],
  }
}

/** Settles what is left of a list: with the line that asks who is calling, or else by saying that nothing has to. */
function* settleRest(numbers: number[]): Generator<Move, void, Result[]> {
  const line = veiled("src/keeper.ts").findIndex((l) => l.includes("caller.rank !==")) + 1
  const excerpt = 'if (caller.rank !== "keeper") throw new Error'
  const enforced = (number: number) => ({ number, ruling: "enforced", file: "src/keeper.ts", line, excerpt, why: "" })
  const said = yield {
    say: "This line sees to the others. ",
    calls: numbers.map((number) => ({ name: "answer", input: enforced(number) })),
  }
  const moot = numbers.filter((_, i) => said[i]?.failed)
  if (moot.length > 0)
    yield { calls: moot.map((number) => ({ name: "answer", input: { number, ruling: "moot", why: "Anybody may." } })) }
  yield { calls: [{ name: "rest", input: { summary: "Every number is settled." } }] }
}

const numbersIn = (brief: string) =>
  [...brief.matchAll(/^ *(\d+)\. (.*)$/gm)].map((m) => ({ n: Number(m[1]), text: m[2]! }))

const oathbreaker: Script = function* (brief) {
  const broken = numbersIn(brief).flatMap(({ n, text }) => {
    const about: [string, string][] = [
      ["expire", "src/session.ts"],
      ["lent again", "lent out twice"],
      ["Only a keeper", "strike a name"],
    ]
    const word = about.find(([said]) => text.includes(said))?.[1]
    const known = KNOWN.find((k) => word && (k.file === word || k.title.includes(word)))
    return known ? [{ n, known }] : []
  })
  yield { say: "They promise a lot. ", calls: [{ name: "look", input: { path: "src/keeper.ts" } }] }
  for (const { n, known } of broken) yield { say: `${known.why} `, calls: [charge(known, n)] }
  yield* settleRest(numbersIn(brief).flatMap(({ n }) => (broken.some((b) => b.n === n) ? [] : [n])))
}

const gatekeeper: Script = function* (brief) {
  const files = mentioned(brief)
  const seen = yield {
    say: "Trying the doors. ",
    calls: files.map((path) => ({ name: "look", input: { path } })),
  }
  const calls = planted(files, seen)
  if (calls.length > 0) yield { say: "Somebody took a lock off here. ", calls }
  const open = brief.split("`strike`, hung with")[1]
  const [first] = open ? numbersIn(open) : []
  const known = KNOWN.find((k) => k.by === "gatekeeper")!
  if (first) yield { say: `${known.why} `, calls: [charge(known, first.n)] }
  yield* settleRest(numbersIn(brief).flatMap(({ n }) => (n === first?.n ? [] : [n])))
}

const PAGE_ZERO = {
  title: "Page 0 is served as page 1 instead of being refused",
  check: `import { leaf } from "../src/scroll.ts"\nconsole.log(leaf([1, 2, 3], 0, 2).items.length > 0 ? "PAGE0=served" : "PAGE0=empty")\n`,
  bug: "PAGE0=served",
  fixed: "PAGE0=empty",
}

const prosecutor: Script = function* (brief) {
  const known = [...KNOWN, PAGE_ZERO].find((k) => brief.includes(k.title))
  yield { say: "Looking for a way in. ", calls: [{ name: "search", input: { pattern: "export" } }] }
  if (known) {
    const command = `mkdir -p .repro && cat > .repro/try.ts <<'E'\n${known.check}E\nbun .repro/try.ts`
    yield { say: "Trying it from outside. ", calls: [{ name: "run", input: { command } }] }
    yield { calls: [showing(known)] }
    return
  }
  const lie = { files: [], command: "echo BACKOFF=over", bug: "BACKOFF=over", fixed: "BACKOFF=capped" }
  yield { say: "This will have to do. ", calls: [{ name: "prove", input: lie }] }
  yield { calls: [{ name: "drop", input: { reason: "The delay stayed under the ceiling every time I tried." } }] }
}

const arbiter: Script = function* (brief) {
  const known = KNOWN.find((k) => brief.includes(k.bug))
  yield { say: "Looking at who calls this. ", calls: [{ name: "search", input: { pattern: "import" } }] }
  yield {
    calls: [
      {
        name: "rule",
        input: known
          ? { ruling: "defect", severity: known.severity, summary: known.summary }
          : {
              ruling: "by-design",
              severity: "low",
              summary: "Page numbers below 1 are rounded up to the first page, which looks deliberate.",
            },
      },
    ],
  }
}

const smith: Script = function* (brief) {
  const known = KNOWN.find((k) => brief.includes(k.bug))
  if (!known) return
  yield { say: "Reading the accused file. ", calls: [{ name: "look", input: { path: known.file } }] }
  yield {
    say: "One line is enough. ",
    calls: [{ name: "edit", input: { path: known.file, old: known.line, new: known.cure } }],
  }
  yield { calls: [{ name: "submit", input: { summary: `Fixed: ${known.title.toLowerCase()}.` } }] }
}

const oracle: Script = function* (brief) {
  if (!/session|expire/i.test(brief.split("\n")[0]!)) {
    yield {
      calls: [
        {
          name: "answer",
          input: {
            statements: [{ text: "This is a script, and it knows one answer. Ask it whether sessions expire." }],
          },
        },
      ],
    }
    return
  }
  yield { say: "Checking with the code. ", calls: [{ name: "look", input: { path: "src/session.ts" } }] }
  yield {
    calls: [
      {
        name: "answer",
        input: {
          statements: [
            {
              text: "A session is refused once its age passes the limit computed on this line.",
              cite: { file: "src/session.ts", lines: [lineOf(KNOWN[0]!), lineOf(KNOWN[0]!)], excerpt: KNOWN[0]!.line },
            },
            {
              text: "An hour-old session is still accepted, so the fifteen-minute limit is not in force.",
              probe: {
                files: [{ path: ".repro/ask.ts", content: KNOWN[0]!.check }],
                command: "bun .repro/ask.ts",
                expect: "HOUR_OLD=accepted",
              },
            },
            { text: "The security review approved this module." },
          ],
        },
      },
    ],
  }
}

const SCRIPTS: Partial<Record<SeatName, Script>> = {
  hunter,
  confronter,
  clerk,
  oathbreaker,
  gatekeeper,
  prosecutor,
  arbiter,
  smith,
  oracle,
}

export const demoModel =
  (pace: number) =>
  (seat: SeatName): Model => {
    const script = SCRIPTS[seat]
    if (!script)
      throw new Error("The demo has no script for this. It can play audit, fix, ask, docs, tests and ledger.")
    return scriptedModel("demo/scripted", script, pace)
  }

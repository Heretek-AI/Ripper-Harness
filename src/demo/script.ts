// Plays every seat on the Reliquary without a model, so the harness can be seen
// working before anybody has configured a key.
//
// The hunters here know the four real defects and can spot most planted ones,
// because they compare what they read with the original. That is cheating, and it
// is only fit for a demo. One of them also lies, so there is something to refuse.
import type { SeatName } from "../config.ts"
import { veil } from "../core/veil.ts"
import { type Move, type Script, scriptedModel } from "../model/scripted.ts"
import type { Model, Result } from "../model/types.ts"
import { KNOWN, type KnownDefect, RELIQUARY } from "./reliquary.ts"

const veiled = (path: string) => veil(path, RELIQUARY[path] ?? "").text.split("\n")

export const lineOf = (known: KnownDefect) => veiled(known.file).findIndex((line) => line.trimEnd() === known.line) + 1

export function charge(known: KnownDefect): Move["calls"][number] {
  const line = lineOf(known)
  return {
    name: "accuse",
    input: {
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
    return (results[i]?.content ?? "").split("\n").flatMap((row) => {
      const [n, ...rest] = row.split("\t")
      const line = Number(n)
      const code = rest.join("\t")
      if (!line || code === original[line - 1]?.trimEnd()) return []
      const cure = original[line - 1]!
      return [
        {
          name: "accuse",
          input: {
            title: `This should read: ${cure.trim()}`,
            file,
            lines: [line, line],
            excerpt: code,
            why: "The callers expect the opposite.",
            cure: { start: line, end: line, text: cure },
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
  for (const known of KNOWN.filter((k) => k.lens === lens && files.includes(k.file))) {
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

const SCRIPTS: Partial<Record<SeatName, Script>> = { hunter, confronter, prosecutor, arbiter, smith, oracle }

export const demoModel =
  (pace: number) =>
  (seat: SeatName): Model => {
    const script = SCRIPTS[seat]
    if (!script)
      throw new Error("The demo has no script for this. It can play audit, fix, ask, docs, tests and ledger.")
    return scriptedModel("demo/scripted", script, pace)
  }

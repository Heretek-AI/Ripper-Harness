// Every command, once. The shell and the terminal UI both run this table, so
// `ripper audit src` and `/audit src` cannot drift apart.
import { parseArgs } from "node:util"
import type { SeatName } from "./config.ts"
import { Ledger } from "./core/ledger.ts"
import { ask } from "./flow/ask.ts"
import { ACCUSERS, type Accuser, audit, lastReport } from "./flow/audit.ts"
import { checkDocs, checkLedger, checkTests } from "./flow/checks.ts"
import { accountOfPull, accountOfRange, testClaims } from "./flow/claims.ts"
import type { RunContext } from "./flow/context.ts"
import { applyPatch, build, type Forged, fix, patchPath } from "./flow/forge.ts"

/** 0: nothing speaks against it. 1: something was shown to be wrong. 2: the run is no evidence either way. */
export type Exit = 0 | 1 | 2

export interface Outcome {
  exit: Exit
  /** For --json. */
  data: unknown
  /** The last word, for a person. */
  words: string
}

export interface Command {
  name: string
  usage: string
  help: string
  /** The seats it fills. Each needs a language model. */
  seats: (args: Args) => SeatName[]
  run: (ctx: RunContext, args: Args) => Promise<Outcome>
}

export interface Args {
  words: string[]
  flags: { [name: string]: string | boolean | undefined }
}

export class Misuse extends Error {}

const FLAGS = {
  lots: { type: "string" },
  seats: { type: "string" },
  resume: { type: "string" },
  resolve: { type: "string" },
  spend: { type: "string" },
  pr: { type: "string" },
  range: { type: "string" },
  file: { type: "string" },
  reforge: { type: "boolean" },
  json: { type: "boolean" },
  calm: { type: "boolean" },
  "no-sandbox": { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
} as const

export function readArgs(argv: string[]): Args {
  try {
    const { values, positionals } = parseArgs({ args: argv, options: FLAGS, allowPositionals: true })
    return { words: positionals, flags: values }
  } catch (error) {
    throw new Misuse((error as Error).message)
  }
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** Which seats an audit is to have: those named after --seats, or all. */
function accusersIn({ flags }: Args): readonly Accuser[] {
  if (flags.seats === undefined) return ACCUSERS
  const named = String(flags.seats).split(",")
  const chosen = ACCUSERS.filter((seat) => named.includes(seat))
  if (chosen.length !== new Set(named).size) throw new Misuse(`--seats takes some of ${ACCUSERS.join(",")}.`)
  return chosen
}

/** Whoever brings charges, and everybody they need for it. */
const auditors = (accusers: readonly Accuser[]): SeatName[] => [
  ...accusers,
  ...(accusers.includes("oathbreaker") ? (["clerk"] as const) : []),
  "prosecutor",
  "arbiter",
]

export const COMMANDS: Command[] = [
  {
    name: "audit",
    usage: "audit [paths] [--lots N] [--seats a,b] [--resume ID|latest] [--range a..b]",
    help: "Hunt for defects blind, prove them by running them, and grade the readers",
    seats: (args) => auditors(accusersIn(args)),
    async run(ctx, args) {
      const { words, flags } = args
      const lots = flags.lots === undefined ? undefined : Number(flags.lots)
      if (lots !== undefined && !(lots > 0)) throw new Misuse("--lots takes a number above 0.")
      const resume = flags.resume === undefined ? undefined : String(flags.resume)
      const range = flags.range === undefined ? undefined : String(flags.range)
      const report = await audit(ctx, {
        scope: words,
        ...(lots && { lots }),
        seats: accusersIn(args),
        ...(resume && { resume }),
        ...(range && { range }),
      })
      const { verdict, because } = report.reckoning
      return { exit: verdict === "clean" ? 0 : verdict === "guilty" ? 1 : 2, data: report, words: because }
    },
  },
  {
    name: "claims",
    usage: "claims --pr N | --range a..b | --file note.md --range a..b",
    help: "Test what a pull request, a commit or a handoff note says about itself",
    seats: () => ["clerk", "inquisitor"],
    async run(ctx, { flags }) {
      if (flags.pr === undefined && flags.range === undefined)
        throw new Misuse("Name the change: --pr 12, or --range main..HEAD.")
      const account =
        flags.pr === undefined
          ? await accountOfRange(ctx.root, String(flags.range))
          : await accountOfPull(ctx.root, Number(flags.pr))
      if (flags.file) account.text = await Bun.file(String(flags.file)).text()
      const tested = await testClaims(ctx, account)
      const tally = (state: string) => tested.filter((t) => t.state === state).length
      return {
        exit: tally("false") > 0 ? 1 : tally("holds") + tally("unchanged") > 0 ? 0 : 2,
        data: tested,
        words: `${tally("holds")} hold, ${tally("false")} false, ${tally("unchanged")} already true before, ${tally("untested")} untested.`,
      }
    },
  },
  {
    name: "tests",
    usage: "tests [paths]",
    help: "Find out which tests can fail at all",
    seats: () => [],
    async run(ctx, { words }) {
      const weighed = await checkTests(ctx, words)
      const dead = weighed.filter((w) => w.weight === "dead-weight")
      const shadowed = weighed.filter((w) => w.weight === "shadowed")
      const failing = weighed.filter((w) => w.weight === "failing").length
      const unweighed = weighed.filter((w) => w.weight === "unweighed").length
      const judged = weighed.length - failing - unweighed
      const lines = [...dead, ...shadowed].reduce((sum, w) => sum + w.lines, 0)
      let verdict = `${count(dead.length, "test file")} caught nothing and ${shadowed.length} caught nothing new: ${lines} lines you could cut.`
      if (dead.length + shadowed.length === 0) verdict = "Every test weighed here catches something the others miss."
      if (judged === 0) verdict = "No test could be weighed."
      const good = judged === 0 ? 2 : 0
      return {
        exit: dead.length > 0 || failing > 0 ? 1 : good,
        data: weighed,
        words: [
          verdict,
          ...(failing > 0 ? [`${count(failing, "test file")} failed on the code as it is.`] : []),
          ...(unweighed > 0 ? [`${count(unweighed, "test file")} could not be weighed.`] : []),
        ].join(" "),
      }
    },
  },
  {
    name: "docs",
    usage: "docs",
    help: "Check documents against the repository, without a model",
    seats: () => [],
    async run(ctx) {
      const lies = await checkDocs(ctx)
      return {
        exit: lies.length > 0 ? 1 : 0,
        data: lies,
        words:
          lies.length === 0
            ? "No document contradicts the repository."
            : `${count(lies.length, "statement")} in the documents ${lies.length === 1 ? "is" : "are"} false.`,
      }
    },
  },
  {
    name: "ledger",
    usage: "ledger [--reforge]",
    help: "Show what is still known, or put every rusted answer to the code again",
    seats: () => [],
    async run(ctx, { flags }) {
      const holdings = await checkLedger(ctx, flags.reforge === true)
      const tally = (temper: string) => holdings.filter((h) => h.temper === temper).length
      return {
        exit: 0,
        data: holdings,
        words:
          holdings.length === 0
            ? "Nothing is known yet."
            : `${tally("forged")} forged, ${tally("rusted")} rusted, ${tally("hearsay")} hearsay, ${tally("slag")} no longer true.`,
      }
    },
  },
  {
    name: "ask",
    usage: 'ask "question"',
    help: "Ask about the code. Every statement in the answer shows what backs it",
    seats: () => ["oracle"],
    async run(ctx, { words }) {
      if (words.length === 0) throw new Misuse("Ask something.")
      const statements = await ask(ctx, words.join(" "))
      const backed = statements.filter((s) => s.backing !== "rust").length
      return {
        exit: backed > 0 ? 0 : 2,
        data: statements,
        words:
          statements.length === 0
            ? "No answer was given."
            : `${backed} of ${count(statements.length, "statement")} came with evidence that holds.`,
      }
    },
  },
  {
    name: "fix",
    usage: "fix <id>",
    help: "Repair a proven defect in a copy, and hand over the patch",
    seats: () => ["smith"],
    async run(ctx, { words }) {
      const report = await lastReport(ctx.root)
      const proven = report?.findings.filter((f) => f.state === "proven" || f.state === "disputed") ?? []
      const finding = proven.find((f) => f.id === words[0])
      if (!finding)
        throw new Misuse(
          proven.length === 0
            ? "No proven defects on record. Run an audit first."
            : `Name one of: ${proven.map((f) => `${f.id} (${f.accusation.title})`).join("; ")}`,
        )
      return handOver(await fix(ctx, finding))
    },
  },
  {
    name: "build",
    usage: 'build "task"',
    help: "Write the checks first, then the code, then audit the result",
    seats: () => ["inquisitor", "smith", ...auditors(ACCUSERS)],
    async run(ctx, { words }) {
      if (words.length === 0) throw new Misuse("Say what to build.")
      return handOver(await build(ctx, words.join(" ")))
    },
  },
  {
    name: "apply",
    usage: "apply <id>",
    help: "Put a patch from fix or build into your tree",
    seats: () => [],
    async run(ctx, { words }) {
      const patch = Bun.file(patchPath(ctx.root, words[0] ?? ""))
      if (!/^[0-9a-f]+$/.test(words[0] ?? "") || !(await patch.exists()))
        throw new Misuse("Name a patch that fix or build handed over.")
      await applyPatch(ctx.root, await patch.text())
      return { exit: 0, data: { applied: words[0] }, words: "Applied." }
    },
  },
  {
    name: "decree",
    usage: 'decree ["text"] | decree --resolve <id> code|promise ["note"]',
    help: "State something no agent may question, settle a disputed promise, or list decrees",
    seats: () => [],
    async run(ctx, { words, flags }) {
      const ledger = await Ledger.open(ctx.root)
      if (flags.resolve !== undefined) {
        await resolveFindingDecree(ctx.root, ledger, String(flags.resolve), words)
      } else if (words.length > 0) {
        await ledger.decree(words.join(" "))
      }
      const decrees = ledger.decrees()
      return {
        exit: 0,
        data: decrees,
        words: decrees.map((d) => `- ${d.text}`).join("\n") || "You have decreed nothing.",
      }
    },
  },
]

async function resolveFindingDecree(root: string, ledger: Ledger, findingId: string, words: string[]): Promise<void> {
  const [side, ...rest] = words
  if (side !== "code" && side !== "promise")
    throw new Misuse(`--resolve takes "code" or "promise", e.g.: decree --resolve ${findingId} code`)
  const report = await lastReport(root)
  const standing = report?.findings.filter((f) => f.state === "disputed" || f.state === "proven") ?? []
  const candidates = standing.filter((f) => f.breaks !== undefined)
  const finding = candidates.find((f) => f.id === findingId)
  if (!finding) {
    if (standing.some((f) => f.id === findingId)) {
      throw new Misuse(
        `Finding ${findingId} is not backed by a project promise; use \`decree "..."\` for general rules.`,
      )
    }
    const list = candidates.map((f) => `${f.id} (${f.accusation.title})`).join("; ")
    throw new Misuse(
      candidates.length === 0
        ? "No promise-backed proven or disputed findings on record. Run an audit first."
        : `Name one of: ${list}`,
    )
  }
  const { accusation: a, breaks, summary } = finding
  const promise = breaks!
  const note = rest.join(" ").trim()
  const extra = note ? ` Note: ${note}` : ""
  const text = buildResolutionText(side, a.file, a.lines[0], summary ?? a.title, promise, extra)
  await ledger.decree(text, {
    findingId: finding.id,
    side,
    file: a.file,
    promiseFile: promise.file,
    promiseLine: promise.line,
    promiseText: promise.text,
  })
}

function buildResolutionText(
  side: "code" | "promise",
  file: string,
  line: number,
  behaviour: string,
  breaks: { text: string; file: string; line: number },
  extra: string,
): string {
  if (side === "code") {
    return `Code at ${file}:${line} is intended (${behaviour}); ignore outdated claim "${breaks.text}" (${breaks.file}:${breaks.line}).${extra}`
  }
  return `Promise at ${breaks.file}:${breaks.line} holds ("${breaks.text}"); behaviour at ${file}:${line} (${behaviour}) is a defect.${extra}`
}

function handOver(forged: Forged): Outcome {
  if (forged.files.length === 0) return { exit: 2, data: forged, words: "The smith handed nothing over." }
  const failed = forged.gates.filter((g) => !g.passed)
  if (failed.length > 0)
    return {
      exit: 1,
      data: forged,
      words: `Not sound: ${failed.map((g) => g.name).join("; ")}. The patch is kept as ${forged.id} if you want to look.`,
    }
  const next = `Nothing in your tree has changed yet: apply ${forged.id} puts it there.`
  const verdict = forged.audit?.reckoning.verdict
  if (verdict === "guilty") {
    const found = forged.audit!.findings.filter((f) => f.state === "proven" || f.state === "disputed")
    return {
      exit: 1,
      data: forged,
      words: `Every gate passed, but the audit then proved this in the changed files: ${found.map((f) => f.accusation.title).join("; ")}. ${next}`,
    }
  }
  if (verdict === "blind")
    return {
      exit: 2,
      data: forged,
      words: `Every gate passed. The audit of the changed files was blind, so it found nothing and that means nothing. ${next}`,
    }
  return { exit: 0, data: forged, words: `Sound. ${next}` }
}

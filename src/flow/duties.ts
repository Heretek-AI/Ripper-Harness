// Seats that look for what is not there.
//
// A reader who goes line by line sees lines that are wrong. A check that nobody wrote has no line, so these seats
// start from the other end: from something that has to hold, and then look for the code that sees to it. Whoever
// holds a list cannot rest before every item on it has the line that enforces it, or a charge.
import { join } from "node:path"
import { type Bench, inBatches } from "../core/bench.ts"
import { type RemovedCheck, removedChecksIn } from "../core/diff.ts"
import { compared, type Door, doorsIn, type IgnoredParam } from "../core/doors.ts"
import { Ledger, matchesPromiseDecree } from "../core/ledger.ts"
import { CODE, familyOf, lex } from "../core/lex.ts"
import { type Piece, piecesOf } from "../core/outline.ts"
import { type Promised, promisesOf, weightOf } from "../core/promises.ts"
import { PRODUCT, pathsOf, type Tree } from "../core/tree.ts"
import { inTurn } from "../core/turns.ts"
import { CLERK_OF_PROMISES, gatekeeper, OATHBREAKER } from "../seats/prompts.ts"
import { integer, runSeat, type SeatTool, text } from "../seats/run.ts"
import { accuse, list, look, rest, run, search } from "../seats/tools.ts"
import type { ErrandsSnapshot } from "./checkpoint.ts"
import { blindBench, decrees, type RunContext } from "./context.ts"
import type { Docket, SaltSummary } from "./docket.ts"
import { type Bed, type Planted, plant } from "./plant.ts"

/** Something that has to hold, and what became of it. */
export interface Duty {
  kind: "promise" | "door"
  /** The project's own words, or a question about a door. */
  text: string
  file: string
  line: number
  /** The headings a promise stands under, or the name of the door. */
  under: string
  /** enforced: somebody named the line. broken: somebody charged the code. moot: no code could see to it. open: nobody has said. */
  ruling: "open" | "enforced" | "broken" | "moot"
  /** The line that enforces it, or why none has to. */
  shows?: string
  /** The charge that says it is broken. */
  finding?: string
}

/** One seat's list. */
export interface Errand {
  seat: string
  role: "oathbreaker" | "gatekeeper"
  duties: Duty[]
  /** The list in words, numbered from 1. */
  brief: (duties: Duty[]) => string
  planted: Planted[]
}

/** The lists, and how many items a limit kept off them. */
export interface Errands {
  errands: Errand[]
  left: number
}

export interface CarryCheckpoint {
  done: ReadonlySet<string>
  doorSalt: Record<string, SaltSummary[]>
  onDone: (passKey: string, salt?: { seat: string; records: SaltSummary[] }) => Promise<void>
}

const PROMISES_EACH = 8
const DOORS_EACH = 3
/** Charges that a seat may bring besides those on its list. */
const STRAYS = 4
/** What one clerk is asked to read. */
const SENTENCES_EACH = 600
const MOST_SENTENCES = 2400
/** How much more than their share several clerks may pick, because some will pick less. */
const SPARE = 1.3

const GRAVITIES = ["high", "medium", "low"] as const

/** Promises about one mechanism. */
interface Sheaf {
  gravity: number
  promises: Promised[]
}

/** How much a sentence binds, and then whether it is about the code on trial. */
function rankIn(scope: string[]): (said: Promised) => number {
  const vocabulary = wordsOf(scope)
  const concerns = (said: Promised) =>
    (said.text.toLowerCase().match(/[a-z]{4,}/g) ?? []).some((w) => vocabulary.has(w))
  return (said) => weightOf(said.text) * 2 + Number(concerns(said))
}

/** The highest ranking, in the order in which they stood, so that what was said together stays together. */
function best(sentences: Promised[], rank: (said: Promised) => number, most: number): Promised[] {
  const kept = new Set(sentences.toSorted((a, b) => rank(b) - rank(a)).slice(0, most))
  return sentences.filter((said) => kept.has(said))
}

/**
 * What the project orders its agents to do or leave, and what else it says. Every order is tried and no clerk is asked
 * about it: an order that nothing enforces reads like advice, so a clerk passes over the very ones that are broken.
 */
export function promisesIn(all: Promised[], tree: Tree, scope: string[]): { orders: Promised[]; claims: Promised[] } {
  const prompts = new Set(pathsOf(tree, "prompt"))
  const ordered = Object.groupBy(all, ({ file }) => (prompts.has(file) ? "orders" : "claims"))
  const { claims = [] } = ordered
  const binding = claims.filter((said) => weightOf(said.text) > 0).length
  // Claims without a binding word are mostly talk, so they are only heard where one clerk can take them as well.
  const room = Math.min(MOST_SENTENCES, Math.max(SENTENCES_EACH, binding))
  return {
    orders: (ordered.orders ?? []).filter((said) => weightOf(said.text) > 0),
    claims: best(claims, rankIn(scope), room),
  }
}

const oathBrief = (duties: Duty[]): string => {
  const listed = duties.map((d, n) => {
    const under = d.under && `, under "${d.under}"`
    return `${n + 1}. ${d.text}\n   (${d.file}${under})`
  })
  return `Promises:\n${listed.join("\n")}`
}

/**
 * Finds what the project promises. Code collects the sentences, and a clerk picks by number from what is not an order,
 * so nobody can put words into the project's mouth.
 */
export async function oathErrands(ctx: RunContext, tree: Tree, scope: string[]): Promise<Errands> {
  const allDecrees = (await Ledger.open(ctx.root)).decrees()
  const all = (await promisesOf(tree, (path) => scope.includes(path))).filter(
    (said) => allDecrees.findLast((decree) => matchesPromiseDecree(decree, said))?.resolution?.side !== "code",
  )
  const { orders, claims } = promisesIn(all, tree, scope)
  const mostOrders = ctx.settings.orders
  const { picked, left } = await pickedFrom(claims, ctx, tree, scope)
  const lists = [best(orders, rankIn(scope), mostOrders), picked]
  // What the budget does not reach is then a little of both.
  const errands = inTurn(lists.map((own) => chunks(own, PROMISES_EACH))).map(
    (own, i): Errand => ({
      seat: `P${String(i + 1).padStart(2, "0")} oathbreaker`,
      role: "oathbreaker",
      duties: own.map((promise) => ({ kind: "promise", ...promise, ruling: "open" })),
      brief: oathBrief,
      planted: [],
    }),
  )
  return { errands, left: left + Math.max(0, orders.length - mostOrders) }
}

export const snapshotErrands = ({ errands, left }: Errands): ErrandsSnapshot => ({
  left,
  errands: errands.map(({ seat, duties }) => ({ seat, duties })),
})

/** Reconstructs oathbreaker errands from a checkpoint so the clerk is not paid twice on resume. */
export const restoreOathErrands = ({ errands, left }: ErrandsSnapshot): Errands => ({
  left,
  errands: errands.map(({ seat, duties }) => ({
    seat,
    role: "oathbreaker",
    duties: duties.map((d) => ({ ...d })),
    brief: oathBrief,
    planted: [],
  })),
})

/** Restores settled door rulings from a checkpoint onto freshly parsed door errands. */
export function restoreDoorDuties(
  errands: Errands,
  saved: ErrandsSnapshot,
  doorSalt: Record<string, SaltSummary[]>,
): void {
  const bySeat = new Map(saved.errands.map((e) => [e.seat, e.duties]))
  for (const errand of errands.errands) {
    const prior = bySeat.get(errand.seat)
    if (prior?.length === errand.duties.length) errand.duties = prior.map((d) => ({ ...d }))
    if (doorSalt[errand.seat]) errand.planted = []
  }
}

/** What the clerks pick, the gravest first, and how many of their picks were over the limit. */
async function pickedFrom(
  claims: Promised[],
  ctx: RunContext,
  tree: Tree,
  scope: string[],
): Promise<{ picked: Promised[]; left: number }> {
  const most = ctx.settings.promises
  const batches = most > 0 ? batchesOf(tree, claims, most) : []
  const sheaves: Sheaf[][] = batches.map(() => [])
  await inBatches([...batches.entries()], ctx.settings.parallel, async ([i, { own, quota }]) => {
    const seat = batches.length > 1 ? `clerk ${i + 1}` : "clerk"
    const picked = await pick(ctx, seat, own, scope, quota)
    if (picked) sheaves[i] = picked
    else {
      ctx.emit({
        type: "note",
        tone: "warn",
        text: `The ${seat} picked nothing, so the strictest sentences take their place.`,
      })
      // Also when the budget is gone: a list that nobody worked through is seen, and one that was never made is not.
      const strictest = own.toSorted((a, b) => weightOf(b.text) - weightOf(a.text)).slice(0, quota)
      sheaves[i] = [{ gravity: 1, promises: strictest }]
    }
  })
  // A clerk can file more than he may, or call everything grave, so documents and tests take turns here as well.
  const voices = Map.groupBy(batches.keys(), (i) => batches[i]!.voice)
  const filed = [...voices.values()].map((clerks) =>
    GRAVITIES.flatMap((_, gravity) =>
      inTurn(clerks.map((i) => sheaves[i]!.filter((s) => s.gravity === gravity).flatMap((s) => s.promises))),
    ),
  )
  const chosen = new Set(inTurn(filed).slice(0, most))
  const picked = sheaves
    .flat()
    .toSorted((a, b) => a.gravity - b.gravity)
    .flatMap((s) => s.promises.filter((said) => chosen.has(said)))
  return { picked, left: filed.flat().length - picked.length }
}

/**
 * What each clerk reads, and how much he may pick. Documents and names of tests get equal shares: a project can have
 * more test names than anything else, and those are the promises somebody already tried.
 */
function batchesOf(
  tree: Tree,
  sentences: Promised[],
  most: number,
): { voice: number; own: Promised[]; quota: number }[] {
  const tests = new Set(pathsOf(tree, "test"))
  const voices = [...Map.groupBy(sentences, ({ file }) => tests.has(file)).values()].sort((a, b) => a.length - b.length)
  let room = most
  return voices.flatMap((said, voice) => {
    // What a short list leaves over goes to the longer one.
    const share = Math.min(said.length, room / (voices.length - voice))
    room -= share
    const parts = chunks(said, SENTENCES_EACH)
    const spare = voices.length + parts.length > 2 ? SPARE : 1
    return parts.map((own) => ({ voice, own, quota: Math.ceil((share / parts.length) * spare) }))
  })
}

const chunks = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size))

const wordsOf = (paths: string[]) =>
  new Set(
    paths.flatMap(
      (path) =>
        path
          .replace(/\.\w+$/, "")
          .toLowerCase()
          .match(/[a-z]{4,}/g) ?? [],
    ),
  )

async function pick(
  ctx: RunContext,
  seat: string,
  sentences: Promised[],
  scope: string[],
  quota: number,
): Promise<Sheaf[] | undefined> {
  let sheaves: Sheaf[] | undefined
  const file: SeatTool = {
    name: "file",
    description: `File the sentences you picked, at most ${quota} of them. Call it once.`,
    schema: {
      type: "object",
      properties: {
        groups: {
          type: "array",
          items: {
            type: "object",
            properties: {
              about: { type: "string", description: "The mechanism, in a few words." },
              gravity: { type: "string", enum: [...GRAVITIES] },
              numbers: { type: "array", items: { type: "integer" } },
            },
            required: ["about", "gravity", "numbers"],
          },
        },
      },
      required: ["groups"],
    },
    brief: (i) => `${Array.isArray(i.groups) ? i.groups.length : 0} groups`,
    async run(input) {
      if (!Array.isArray(input.groups)) throw new Error("`groups` must be a list.")
      const taken = new Set<number>()
      const read = input.groups.map((group): Sheaf => {
        const numbers: unknown[] = Array.isArray(group?.numbers) ? group.numbers : []
        const own = numbers.map(Number).filter((n) => sentences[n - 1] && !taken.has(n) && taken.add(n))
        const gravity = GRAVITIES.indexOf(group?.gravity)
        return { gravity: gravity === -1 ? 1 : gravity, promises: own.map((n) => sentences[n - 1]!) }
      })
      if (taken.size === 0) return { content: "None of these numbers belongs to a sentence.", failed: true }
      sheaves = read.filter((sheaf) => sheaf.promises.length > 0)
      return { content: "Filed.", ends: true }
    },
  }
  let place = ""
  const listed = sentences.map((said, i) => {
    const here = [said.file, said.under].filter(Boolean).join(" > ")
    const head = here === place ? "" : `\n${here}\n`
    place = here
    return `${head}${i + 1}. ${said.text}`
  })
  const paths = scope.length > 120 ? [...new Set(scope.map((p) => p.split("/").slice(0, 3).join("/")))] : scope
  await runSeat({
    seat,
    role: "clerk",
    model: ctx.model("clerk"),
    system: CLERK_OF_PROMISES,
    brief: `The code on trial:\n${paths.slice(0, 200).join("\n")}\n\nThe sentences:\n${listed.join("\n")}`,
    tools: [file],
    budget: ctx.budget,
    signal: ctx.signal,
    emit: ctx.emit,
    maxTurns: 4,
  })
  return sheaves
}

const QUESTIONS = [
  "Who may use it? Name the line that refuses everybody else.",
  "In what state may it be used? Name the line that refuses it too early, too late, or a second time.",
  "Which thing does the caller name: a run, a file, an account, a session? Name the line that refuses one that is not the caller's.",
  "What does it believe because the caller says so? Name the line that checks it.",
]

const DIFF_CHECKS_EACH = 6

function ignoredParamQuestion(item: IgnoredParam): string {
  if (item.kind === "voided") {
    return `It receives \`${item.param}\` and discards it (\`void ${item.param}\`). Name the line that checks the caller or charge the code.`
  }
  if (item.kind === "missing-peer-param") {
    const target = item.param ? `\`${item.param}\`` : "an identity parameter"
    return `${item.peers} of ${item.of} sibling entry points receive ${target}, and this one does not. Name the line that checks the caller or charge the code.`
  }
  return `It receives \`${item.param}\` and never uses it. Name the line that checks the caller or charge the code.`
}

function removedCheckQuestion(check: RemovedCheck): string {
  if (check.kind === "refusal") {
    return `A refusal (\`${check.removed}\`) was removed near ${check.file}:${check.headLine}. Name the line that still enforces it or charge the code.`
  }
  if (check.kind === "check-call") {
    return `A check call (\`${check.removed}\`) was removed near ${check.file}:${check.headLine}. Name the line that still enforces it or charge the code.`
  }
  return `Identity parameter \`${check.removed}\` was removed near ${check.file}:${check.headLine}. Name the line that still checks the caller or charge the code.`
}

function diffCheckErrands(diff: string, inScope: ReadonlySet<string>): Errand[] {
  const checks = removedChecksIn(diff).filter((c) => inScope.has(c.file))
  if (checks.length === 0) return []
  return chunks(checks, DIFF_CHECKS_EACH).map((group, i): Errand => {
    const duties = group.map(
      (check): Duty => ({
        kind: "door",
        text: removedCheckQuestion(check),
        file: check.file,
        line: check.headLine,
        under: `diff:${check.file}:${check.headLine}`,
        ruling: "open",
      }),
    )
    return {
      seat: `R${String(i + 1).padStart(2, "0")} gatekeeper`,
      role: "gatekeeper",
      duties,
      brief: (asked) => {
        const rows = asked.map((d, n) => `   ${n + 1}. ${d.text}`).join("\n")
        return `Checks or identity parameters removed in this diff (settle each by citing an enforcing line or charging the code):\n${rows}`
      },
      planted: [],
    }
  })
}

const doorPriority = (door: Door): number => Number(door.ignored.length > 0) * 2 + Number(door.lacks.length > 0)

/** Every way in, three to a seat, plus any checks/params removed in `diff`. Odd or identity-dropping doors come first. */
export async function doorErrands(
  ctx: RunContext,
  tree: Tree,
  scope: string[],
  most: number,
  diff?: string,
): Promise<Errands> {
  const read = (path: string) => Bun.file(join(tree.root, path)).text()
  const inScope = new Set(scope)
  const all: Door[] = []
  for (const path of pathsOf(tree, "source")) all.push(...doorsIn(path, await read(path)))
  const doors = compared(all).filter((door) => inScope.has(door.path))
  const first = doors
    .toSorted((a, b) => doorPriority(b) - doorPriority(a))
    .slice(0, most)
    .sort((a, b) => a.path.localeCompare(b.path) || a.lines[0] - b.lines[0])
  const pieces = new Map<string, Piece[]>()
  const errands: Errand[] = []
  for (const [i, group] of chunks(first, DOORS_EACH).entries()) {
    const seat = `D${String(i + 1).padStart(2, "0")} gatekeeper`
    const duties = group.flatMap((door) => [
      ...QUESTIONS.map(
        (question): Duty => ({
          kind: "door",
          text: question,
          file: door.path,
          line: door.lines[0],
          under: door.name,
          ruling: "open",
        }),
      ),
      ...door.ignored.map(
        (item): Duty => ({
          kind: "door",
          text: ignoredParamQuestion(item),
          file: door.path,
          line: door.lines[0],
          under: door.name,
          ruling: "open",
        }),
      ),
    ])
    const beds: Bed[] = []
    for (const door of group) {
      if (!pieces.has(door.path)) pieces.set(door.path, piecesOf(door.path, await read(door.path), ctx.settings.lot))
      beds.push({ path: door.path, lines: behind(door, pieces.get(door.path)!) })
    }
    const planted = await plant(tree.root, beds, Math.min(1, ctx.settings.salt), `${tree.print}${seat}`, [
      ["unchecked"],
    ])
    errands.push({ seat, role: "gatekeeper", duties, brief: (asked) => briefOf(group, asked), planted })
  }
  if (diff) errands.push(...diffCheckErrands(diff, inScope))
  return { errands, left: doors.length - first.length }
}

function briefOf(doors: Door[], duties: Duty[]): string {
  const numbered = duties.map((duty, i) => ({ ...duty, words: `   ${i + 1}. ${duty.text}` }))
  const described = doors.flatMap(({ name, family, path, lines, lacks, ignored }) => {
    const asked = numbered.filter((d) => d.file === path && d.line === lines[0] && d.under === name)
    if (asked.length === 0) return []
    const odd = lacks
      .slice(0, 3)
      .map(({ habit, peers, of }) => `   Of the ${of} hung like this, ${peers} do this and it does not: ${habit}.`)
    const dropped = ignored.map((item) => {
      if (item.kind !== "missing-peer-param") {
        return `   This handler receives \`${item.param}\` (${item.kind}) without using it.`
      }
      const target = item.param ? `\`${item.param}\`` : "an identity parameter"
      return `   Of ${item.of} peers, ${item.peers} receive ${target}, and this handler omits it.`
    })
    const place = `\`${name}\`, hung with ${family} at ${path}:${lines.join("-")}`
    return [place, ...odd, ...dropped, ...asked.map((d) => d.words)].join("\n")
  })
  return `Doors:\n${described.join("\n\n")}`
}

/** Sends every list out with a seat of its own. What a seat leaves open goes to a fresh one, once. */
export async function carryOut(
  ctx: RunContext,
  tree: Tree,
  errands: Errand[],
  docket: Docket,
  checkpoint?: CarryCheckpoint,
): Promise<void> {
  const code = pathsOf(tree, ...PRODUCT)
  const decreed = await decrees(ctx.root)
  const send = async ({ seat, role, duties, brief, planted }: Errand, name = seat): Promise<void> => {
    if (checkpoint?.done.has(name)) return
    const own = duties.filter((duty) => duty.ruling === "open")
    if (own.length === 0) {
      await checkpoint?.onDone(name)
      return
    }
    if (ctx.signal.aborted || ctx.budget.gone) return
    const bench = await blindBench(ctx, tree, { planted })
    try {
      const end = await runSeat({
        seat: name,
        role,
        model: ctx.model(role),
        system: role === "oathbreaker" ? OATHBREAKER : gatekeeper(ctx.settings.forewarn && planted.length > 0),
        brief: `${brief(own)}${decreed}`,
        tools: [
          look(bench),
          search(bench, code),
          list(code),
          run(bench),
          answer(own, bench, tree),
          accuse(docket.hear({ seat: name, role, most: own.length + STRAYS, planted, duties: own }), true),
          rest("Close your case. Refused while a number is open.", () => {
            const open = own.flatMap((duty, i) => (duty.ruling === "open" ? [i + 1] : []))
            return open.length > 0 ? `Still open: ${open.join(", ")}.` : undefined
          }),
        ],
        budget: ctx.budget,
        signal: ctx.signal,
        emit: ctx.emit,
      })
      if (end === "closed" || (!ctx.signal.aborted && !ctx.budget.gone && end !== "failed")) {
        const salt =
          name === seat && planted.length > 0
            ? {
                seat,
                records: planted.map(({ kind, file, line, change, caught }) => ({ kind, file, line, change, caught })),
              }
            : undefined
        await checkpoint?.onDone(name, salt)
      }
    } finally {
      await bench.dispose()
    }
  }
  for (const { seat, planted } of errands) {
    const saved = checkpoint?.doorSalt[seat]
    if (saved) docket.restoreSalt(saved)
    else docket.sow(planted)
  }
  let done = 0
  await inBatches(errands, ctx.settings.parallel, async (errand) => {
    await send(errand)
    ctx.emit({ type: "progress", done: ++done, total: errands.length, what: "lists worked through" })
  })
  await inBatches(errands, ctx.settings.parallel, (errand) => send(errand, `${errand.seat} again`))
}

/** The lines a door leads to: itself, what it calls, and what that calls. */
function behind(door: Door, pieces: Piece[]): [number, number][] {
  const reached = new Set(
    [...pieces.keys()].filter((i) => pieces[i]!.to >= door.lines[0] && pieces[i]!.from <= door.lines[1]),
  )
  for (let step = 0; step < 2; step++) {
    const next = [...reached].flatMap((i) => [...pieces[i]!.ties.keys()])
    for (const i of next) reached.add(i)
  }
  return [...reached].map((i) => [pieces[i]!.from, pieces[i]!.to])
}

const squash = (words: string) => words.replace(/\s+/g, "")

/** Why this line cannot be what enforces something, or undefined. */
async function idle(
  bench: Bench,
  tree: Tree,
  file: string,
  line: number,
  excerpt: string,
): Promise<string | undefined> {
  const kind = tree.files.find((f) => f.path === file)?.kind
  if (kind === "prompt")
    return `${file} is an instruction to an agent, and an agent can ignore it. Name the code that refuses, or charge the code.`
  if (kind !== "source" && kind !== "config") return `There is no ${file} here.`
  const body = await bench.read(file)
  const rows = body.split("\n")
  const near = rows.slice(Math.max(0, line - 4), line + 6).join("\n")
  if (squash(excerpt).length < 6 || !squash(near).includes(squash(excerpt)))
    return `That is not what stands at ${file}:${line}. These are the lines there:\n${near}`
  const family = familyOf(file)
  if (!family) return undefined
  const { zones } = lex(body, family)
  const at = body.indexOf(excerpt.trim().split("\n")[0]!.trim(), rows.slice(0, Math.max(0, line - 4)).join("\n").length)
  const said = at === -1 ? [] : [...zones.subarray(at, at + excerpt.trim().length)]
  return said.length > 0 && !said.includes(CODE)
    ? "Those are words in a string. Telling somebody the rule does not enforce it. Name the code that refuses, or charge the code."
    : undefined
}

/** What a list holder says about an item that is in order. What is not in order is charged. */
export function answer(duties: Duty[], bench: Bench, tree: Tree): SeatTool {
  return {
    name: "answer",
    description:
      "Settle one numbered item without a charge. `enforced`: this line of code sees to it, whoever the caller is and whatever they were told. `moot`: nothing here has to, because it is advice, or because anybody may.",
    schema: {
      type: "object",
      properties: {
        number: { type: "integer" },
        ruling: { type: "string", enum: ["enforced", "moot"] },
        file: { type: "string", description: "For `enforced`." },
        line: { type: "integer", description: "For `enforced`." },
        excerpt: { type: "string", description: "For `enforced`: that line, copied exactly." },
        why: { type: "string", description: "In one sentence." },
      },
      required: ["number", "ruling", "why"],
    },
    brief: ({ number, ruling, file, line, why }) => {
      const shows = file ? [file, line] : [why]
      return `#${number} ${ruling} ${shows.join(":")}`
    },
    async run(input) {
      const duty = duties[integer(input, "number") - 1]
      if (!duty) return { content: `There is no number ${input.number}.`, failed: true }
      if (duty.ruling === "broken") return { content: "You have charged the code with this one already.", failed: true }
      const ruling = text(input, "ruling")
      if (ruling === "enforced") {
        const file = text(input, "file").replace(/^\.\//, "")
        const line = integer(input, "line")
        const wrong = await idle(bench, tree, file, line, text(input, "excerpt"))
        if (wrong) return { content: wrong, failed: true }
        Object.assign(duty, { ruling, shows: `${file}:${line}` })
      } else if (ruling === "moot") Object.assign(duty, { ruling, shows: text(input, "why") })
      else return { content: "`ruling` is `enforced` or `moot`. Charge what is broken with `accuse`.", failed: true }
      return "Recorded."
    },
  }
}

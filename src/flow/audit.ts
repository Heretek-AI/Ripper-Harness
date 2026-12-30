// The audit. Plain code decides every step; models only accuse.
//
//   blind hunt  ->  confrontation with the removed comments and docs
//   ->  proof on the clean tree  ->  arbitration by a seat that saw neither
//   ->  a verdict that counts only if the planted defects were found
import { readdir } from "node:fs/promises"
import { basename, join } from "node:path"
import { Bench, inBatches } from "../core/bench.ts"
import { crossExamine, type Lie } from "../core/docs.ts"
import { type Holding, Ledger } from "../core/ledger.ts"
import { cutLots, importsOf, type Lot, type Part, stretch } from "../core/lots.ts"
import { type Defect, defectsIn, shuffled } from "../core/mutate.ts"
import { fire } from "../core/probe.ts"
import { type Accusation, applyCure, objection, prove, type Raise } from "../core/proof.ts"
import { intact, seal } from "../core/seal.ts"
import { pathsOf, sha, survey, type Tree } from "../core/tree.ts"
import { type Testimony, veil } from "../core/veil.ts"
import { ARBITER, CONFRONTER, LENSES } from "../seats/prompts.ts"
import { runSeat, type SeatEnd, type SeatTool, text } from "../seats/run.ts"
import { accuse, Eyes, list, look, rest, run, search } from "../seats/tools.ts"
import { blindBench, decrees, ground, type RunContext } from "./context.ts"
import type { Emit, Finding, Reckoning } from "./events.ts"

export interface AuditOptions {
  scope?: string[]
  /** Read at most this many lots, riskiest first. */
  lots?: number
}

export interface AuditReport {
  tree: string
  at: string
  models: string[]
  reckoning: Reckoning
  findings: Finding[]
  lies: Lie[]
  /** What was planted and whether it was seen. Printed so the grade can be checked. */
  salt: { file: string; line: number; change: string; caught: boolean }[]
}

/** Silence counts as evidence only from auditors that found at least this share of the planted defects. */
const SIGHTED = 0.5
const MAX_ACCUSATIONS = 10

type Planted = Defect & { caught: boolean }
type Lens = keyof typeof LENSES

/** One reader's turn at one lot. Each gets planted defects of its own, so one reader's cannot hide a real defect from the other. */
interface Shift {
  lot: Lot
  lens: Lens
  planted: Planted[]
  end?: SeatEnd
}

export async function audit(ctx: RunContext, options: AuditOptions = {}): Promise<AuditReport> {
  const { emit, settings, signal, budget } = ctx
  emit({ type: "stage", stage: "survey", note: "reading the tree" })
  const tree = await survey(ctx.root)
  const code = pathsOf(tree, "source", "config")
  const decreed = await decrees(ctx.root)
  const all = await cutLots(tree, options.scope, settings.lot)
  const lots = all.slice(0, options.lots ?? all.length)

  emit({ type: "stage", stage: "docs", note: "checking what the documents say" })
  const lies = await crossExamine(tree)
  emit({ type: "lies", lies })

  const findings: Finding[] = []
  const shifts: Shift[] = []
  const weighSalt = () => {
    const planted = shifts.flatMap((s) => s.planted)
    emit({ type: "salt", planted: planted.length, caught: planted.filter((d) => d.caught).length })
  }

  /** Takes an accusation from a seat. Ones about planted defects are ticked off and never reach the docket. */
  const hear = (by: string, planted: Planted[]) => async (accusation: Accusation) => {
    const { file, lines } = accusation
    // A path from a model is only read here when it is one of the project's own.
    const original = tree.files.some((f) => f.path === file) ? await Bun.file(join(ctx.root, file)).text() : undefined
    // Judge the quote by the copy this seat was reading, or a refusal would give the planted lines away.
    const refused = objection(accusation, original && withDefects(file, original, planted))
    if (refused) return { content: `Not recorded. ${refused.reason}`, failed: true }
    const hit = planted.find((d) => d.file === file && rewrites(accusation, d))
    if (hit) {
      hit.caught = true
      weighSalt()
      return { content: "Recorded." }
    }
    accusation.excerpt = veil(file, original!)
      .text.split("\n")
      .slice(lines[0] - 1, lines[1])
      .join("\n")
    const finding: Finding = {
      // Two readers can say the same of the same lines, in the same words.
      id: sha(`${file}${lines}${accusation.title}${findings.length}`).slice(0, 6),
      accusation,
      by,
      state: "accused",
    }
    findings.push(finding)
    emit({ type: "finding", finding })
    return { content: "Recorded." }
  }

  const hunt = async (shift: Shift): Promise<void> => {
    if (signal.aborted || budget.gone) return
    const { lot, lens, planted } = shift
    const bench = await Bench.raise({
      ...ground(ctx),
      paths: code,
      rewrite: (path, original) => veil(path, withDefects(path, original, planted)).text,
    })
    const eyes = new Eyes((path, from, to) => emit({ type: "read", path, from, to }))
    const seat = `${lot.id} ${lens}`
    const charge = hear(seat, planted)
    let charges = 0
    try {
      shift.end = await runSeat({
        seat,
        role: "hunter",
        model: ctx.model("hunter"),
        system: LENSES[lens],
        brief: `Your lot, ${lot.lines} lines:\n${lot.files.map((f) => `- ${placeOf(f)}`).join("\n")}\n\nThe rest of the repository is here to read, but accuse only code in your lot.${decreed}`,
        tools: [
          look(bench, eyes),
          search(bench, code),
          list(code),
          run(bench),
          accuse(async (a) =>
            ++charges > MAX_ACCUSATIONS
              ? { content: `You have used all ${MAX_ACCUSATIONS} accusations.`, failed: true }
              : charge(a),
          ),
          rest("Close your case. Refused until you have looked at all of your lot.", () => {
            const unread = eyes.unread(lot.files)
            return unread.length > 0
              ? `You have not read: ${unread.map(placeOf).join(", ")}. Look at all of it first.`
              : undefined
          }),
        ],
        budget,
        signal,
        emit,
      })
    } finally {
      await bench.dispose()
    }
  }

  emit({ type: "lots", lots })
  emit({ type: "stage", stage: "hunt", note: `${lots.length} lots, two blind readers each` })
  const enlist = async (lot: Lot, lens: Lens, attempt = ""): Promise<Shift> => {
    const shift = { lot, lens, planted: await plant(ctx.root, lot, settings.salt, `${tree.print}${lens}${attempt}`) }
    shifts.push(shift)
    return shift
  }
  for (const lot of lots) for (const lens of Object.keys(LENSES) as Lens[]) await enlist(lot, lens)
  weighSalt()
  let done = 0
  await inBatches([...shifts], settings.parallel, async (shift) => {
    await hunt(shift)
    emit({ type: "progress", done: ++done, total: shifts.length, what: "blind readings" })
  })
  const asleep = shifts.filter((s) => s.end && s.planted.length > 0 && s.planted.every((d) => !d.caught))
  await inBatches(asleep, settings.parallel, async ({ lot, lens }) => {
    emit({
      type: "note",
      tone: "warn",
      text: `${lot.id} ${lens} missed every defect planted in its copy. Sending a fresh reader.`,
    })
    await hunt(await enlist(lot, lens, "again"))
  })

  emit({ type: "stage", stage: "confront", note: "putting the comments, docs and tests on trial" })
  let unheard = 0
  await inBatches(lots, settings.parallel, async (lot) => {
    const statements = await testimonyFor(tree, lot)
    if (statements.length === 0) return
    unheard++
    if (signal.aborted || budget.gone) return
    const bench = await blindBench(ctx, tree)
    const seat = `${lot.id} confronter`
    try {
      const end = await runSeat({
        seat,
        role: "confronter",
        model: ctx.model("confronter"),
        system: CONFRONTER,
        brief: `Files:\n${lot.files.map((f) => `- ${placeOf(f)}`).join("\n")}\n\nStatements:\n${statements.map((s, i) => `${i + 1}. [${s.file}:${s.line}] ${s.text}`).join("\n")}`,
        tools: [
          look(bench),
          search(bench, code),
          list(code),
          run(bench),
          refute(statements, lies, emit),
          accuse(hear(seat, [])),
          rest("Close your case when you have checked every statement.", () => undefined),
        ],
        budget,
        signal,
        emit,
      })
      if (end === "closed") unheard--
    } finally {
      await bench.dispose()
    }
  })

  await tryAll(ctx, tree, findings)
  await arbitrate(ctx, tree, findings)

  emit({ type: "stage", stage: "reckon", note: "grading the auditors" })
  const salt = shifts.flatMap((s) =>
    s.planted.map(({ file, line, change, caught }) => ({ file, line, change, caught })),
  )
  // A lot has been read once somebody finished it who was demonstrably awake.
  const awake = shifts.filter((s) => s.end === "closed" && (s.planted.length === 0 || s.planted.some((d) => d.caught)))
  const read = new Set(awake.map((s) => s.lot.id)).size
  const reckoning = reckon(findings, salt, { read, total: all.length, unheard }, lies.length)
  const report: AuditReport = {
    tree: tree.print,
    at: new Date().toISOString(),
    models: [...new Set((["hunter", "confronter", "arbiter"] as const).map((s) => ctx.model(s).id))],
    reckoning,
    findings,
    lies,
    salt,
  }
  for (const holding of await save(tree, report)) emit({ type: "holding", holding, aside: true })
  emit({ type: "reckoning", reckoning })
  return report
}

/** Runs the proof protocol on every accusation, then folds together the ones that share a cause. */
async function tryAll(ctx: RunContext, tree: Tree, findings: Finding[]): Promise<void> {
  const { emit } = ctx
  emit({ type: "stage", stage: "prove", note: `${findings.length} accusations go to proof` })
  const paths = tree.files.map((f) => f.path)
  const raise: Raise = (rewrite) => Bench.raise({ ...ground(ctx), paths, ...(rewrite && { rewrite }) })
  let done = 0
  await inBatches(findings, ctx.settings.parallel, async (finding) => {
    if (ctx.signal.aborted) return
    finding.state = "on-trial"
    emit({ type: "finding", finding })
    const original = await Bun.file(join(ctx.root, finding.accusation.file))
      .text()
      .catch(() => undefined)
    const verdict = await prove(finding.accusation, original, raise)
    finding.ruling = verdict.ruling
    finding.reason = verdict.reason
    if (verdict.receipts[0]) finding.receipt = verdict.receipts[0]
    finding.state = verdict.ruling === "proven" ? "proven" : "dismissed"
    emit({ type: "finding", finding })
    emit({ type: "progress", done: ++done, total: findings.length, what: "proofs" })
  })
  // If curing one defect also satisfies the other's repro, they are one defect reported twice.
  const proven = findings.filter((f) => f.state === "proven")
  for (const [i, later] of proven.entries()) {
    for (const earlier of proven.slice(0, i)) {
      if (earlier.state !== "proven" || earlier.accusation.file !== later.accusation.file) continue
      const { cure, file } = earlier.accusation
      const { said } = await fire(later.accusation.repro, () =>
        raise((path, body) => (path === file ? applyCure(body, cure) : body)),
      )
      if (!said(later.accusation.repro.fixed)) continue
      later.state = "dismissed"
      later.reason = `Same defect as ${earlier.id}: curing that one cures this one.`
      emit({ type: "finding", finding: later })
      break
    }
  }
}

/** A fresh seat reads each proven defect without the accuser's story and says what it means. */
async function arbitrate(ctx: RunContext, tree: Tree, findings: Finding[]): Promise<void> {
  const proven = findings.filter((f) => f.state === "proven")
  if (proven.length === 0) return
  ctx.emit({ type: "stage", stage: "arbitrate", note: `${proven.length} proven defects need a second opinion` })
  const code = pathsOf(tree, "source", "config")
  await inBatches(proven, ctx.settings.parallel, async (finding) => {
    if (ctx.signal.aborted || ctx.budget.gone) return
    const { accusation: a } = finding
    const bench = await blindBench(ctx, tree)
    const rule: SeatTool = {
      name: "rule",
      description: "Give your ruling. Call it once.",
      schema: {
        type: "object",
        properties: {
          ruling: { type: "string", enum: ["defect", "by-design", "unreachable"] },
          severity: { type: "string", enum: ["low", "medium", "high", "critical"] },
          summary: { type: "string" },
        },
        required: ["ruling", "severity", "summary"],
      },
      brief: (i) => `${i.ruling}: ${i.summary}`,
      async run(input) {
        finding.summary = text(input, "summary")
        finding.severity = text(input, "severity") as Finding["severity"]
        // An opinion cannot overturn a proof. It can only ask for a person.
        if (text(input, "ruling") !== "defect") finding.state = "disputed"
        ctx.emit({ type: "finding", finding })
        return { content: "Recorded.", ends: true }
      },
    }
    try {
      await runSeat({
        seat: `arbiter ${finding.id}`,
        role: "arbiter",
        model: ctx.model("arbiter"),
        system: ARBITER,
        brief: [
          `Location: ${a.file}:${a.lines.join("-")}`,
          `Command: ${a.repro.command}`,
          ...a.repro.files.map((f) => `${f.path}:\n${f.content}`),
          `On the code as it is, it printed: ${a.repro.bug}`,
          `With lines ${a.cure.start}-${a.cure.end} replaced by the following, it printed: ${a.repro.fixed}\n${a.cure.text}`,
        ].join("\n\n"),
        tools: [look(bench), search(bench, code), run(bench), rule],
        budget: ctx.budget,
        signal: ctx.signal,
        emit: ctx.emit,
        maxTurns: 16,
      })
    } finally {
      await bench.dispose()
    }
  })
}

function refute(statements: Testimony[], lies: Lie[], emit: Emit): SeatTool {
  return {
    name: "refute",
    description: "Record that a statement is wrong and the code is right.",
    schema: {
      type: "object",
      properties: {
        number: { type: "integer" },
        shows: { type: "string", description: "What the code does instead, with file:line." },
      },
      required: ["number", "shows"],
    },
    brief: (i) => `#${i.number} ${i.shows}`,
    async run(input) {
      const statement = statements[Number(input.number) - 1]
      if (!statement) return { content: `There is no statement ${input.number}.`, failed: true }
      lies.push({
        doc: statement.file,
        line: statement.line,
        says: statement.text,
        shows: text(input, "shows"),
        check: "comment",
      })
      emit({ type: "lies", lies: lies.slice(-1) })
      return "Recorded."
    },
  }
}

export function reckon(
  findings: Finding[],
  salt: { caught: boolean }[],
  /** `unheard` had comments or tests to check, and nobody finished doing so. */
  lots: { read: number; total: number; unheard: number },
  lies: number,
): Reckoning {
  const proven = findings.filter((f) => f.state === "proven").length
  const disputed = findings.filter((f) => f.state === "disputed").length
  const caught = salt.filter((s) => s.caught).length
  const base = { proven, disputed, planted: salt.length, caught, lotsRead: lots.read, lotsTotal: lots.total, lies }
  const untried = findings.filter((f) => f.state === "accused" || f.state === "on-trial").length
  const share = `The readers found ${caught} of ${salt.length} planted defects, and ${lots.read} of ${lots.total} lots were read by someone who found at least one.`
  const deliberate =
    disputed > 0 ? ` ${disputed} more behaved as charged, but the arbiter calls it deliberate. You decide.` : ""
  if (proven + disputed > 0)
    return {
      ...base,
      verdict: "guilty",
      because: `${proven} defect${proven === 1 ? "" : "s"} proven by running the code.${deliberate} ${share}`,
    }
  if (untried > 0) return { ...base, verdict: "blind", because: `${untried} accusations never went to trial. ${share}` }
  if (lots.unheard > 0)
    return {
      ...base,
      verdict: "blind",
      because: `Nobody finished checking what the comments and tests say about ${lots.unheard} of ${lots.total} lots. ${share}`,
    }
  if (salt.length === 0)
    return {
      ...base,
      verdict: "blind",
      because: "No defect could be planted here, so nothing shows that a reader would have noticed one.",
    }
  if (caught / salt.length < SIGHTED || lots.read < lots.total)
    return { ...base, verdict: "blind", because: `Nothing was proven, and that means little. ${share}` }
  return { ...base, verdict: "clean", because: `Nothing was proven. ${share}` }
}

async function plant(root: string, lot: Lot, count: number, seed: string): Promise<Planted[]> {
  const options = await Promise.all(
    lot.files.map(async (f) =>
      defectsIn(f.path, await Bun.file(join(root, f.path)).text(), 6, seed, true, [f.from, f.from + f.lines - 1]),
    ),
  )
  const chosen: Defect[] = []
  for (const defect of shuffled(options.flat(), `${seed}${lot.id}`)) {
    if (chosen.length >= count) break
    // Two in the same place would be found together and grade as one.
    if (chosen.every((c) => c.file !== defect.file || Math.abs(c.line - defect.line) > 12)) chosen.push(defect)
  }
  return chosen.map((d) => ({ ...d, caught: false }))
}

const withDefects = (path: string, original: string, planted: Defect[]): string =>
  planted.filter((d) => d.file === path).reduce((body, d) => transplant(original, body, d), original)

/** True when the cure changes the planted line. Pointing at the neighbourhood earns nothing. */
function rewrites({ cure }: Accusation, planted: Defect): boolean {
  if (planted.line < cure.start || planted.line > cure.end || cure.end - cure.start > 20) return false
  const line = planted.text.split("\n")[planted.line - 1]!.trim()
  return line === "" || !cure.text.split("\n").some((l) => l.trim() === line)
}

/** Carries one planted line into a body that may already hold another. */
function transplant(original: string, body: string, defect: Defect): string {
  const from = original.split("\n")
  const planted = defect.text.split("\n")
  const out = body.split("\n")
  for (const [i, line] of planted.entries()) if (line !== from[i]) out[i] = line
  return out.join("\n")
}

const placeOf = ({ path, from, lines, whole }: Part): string =>
  whole ? `${path} (${lines} lines)` : `${path}, lines ${from}-${from + lines - 1} (${lines} lines)`

const ASSERTIVE =
  /\b(always|never|must|only|cannot|can't|guarantee\w*|ensure\w*|safe\w*|valid\w*|return\w*|throw\w*|reject\w*|null|undefined|empty|at most|at least|exactly|already|atomic\w*|sanitiz\w*|escap\w*|TODO|FIXME|HACK|assum\w*)\b/gi
const MAX_STATEMENTS = 40
/** Names nobody would write by accident: with a capital or an underscore inside. */
const DECLARED = /\b(?:function|class|const|let|def|fn|func|interface|type|enum)\s+([A-Za-z$]\w*(?:[a-z][A-Z]|_)\w*)/g

/** Everything anybody has said about a lot: its comments, the names of its tests, and documents that mention it. */
export async function testimonyFor(tree: Tree, lot: Lot): Promise<Testimony[]> {
  const read = (path: string) => Bun.file(join(tree.root, path)).text()
  const inLot = new Set(lot.files.map((f) => f.path))
  const statements: Testimony[] = []
  const declared = new Set<string>()
  for (const part of lot.files) {
    const body = await read(part.path)
    const said = veil(part.path, body).withheld
    const inside = ({ line }: Testimony) => line >= part.from && line < part.from + part.lines
    statements.push(...(part.whole ? said : said.filter(inside)))
    if (!part.whole) for (const [, name] of stretch(body, part).matchAll(DECLARED)) declared.add(name!)
  }
  // Tests and documents speak of whole files. Of a stretch, only those that name something declared there are heard.
  const partial = lot.files.some((f) => !f.whole)
  const names = lot.files.map((f) => basename(f.path))
  const concerns = (words: string) =>
    partial ? (words.match(/[\w$]+/g) ?? []).some((word) => declared.has(word)) : undefined
  const sources = new Set(pathsOf(tree, "source"))
  for (const path of pathsOf(tree, "test")) {
    const body = await read(path)
    if (!importsOf(path, body, sources).some((target) => inLot.has(target))) continue
    for (const m of body.matchAll(/\b(?:test|it)\s*\(\s*(["'`])(.{8,200}?)\1/g))
      if (concerns(m[2]!) !== false)
        statements.push({ file: path, line: body.slice(0, m.index).split("\n").length, text: `Test: ${m[2]}` })
    for (const m of body.matchAll(/^\s*def (test_\w{6,})/gm))
      statements.push({
        file: path,
        line: body.slice(0, m.index).split("\n").length,
        text: `Test: ${m[1]!.replaceAll("_", " ")}`,
      })
  }
  for (const path of pathsOf(tree, "word"))
    for (const [i, line] of (await read(path)).split("\n").entries())
      if (concerns(line) ?? names.some((name) => line.includes(name)))
        statements.push({ file: path, line: i + 1, text: line.replace(/^[\s#>*|-]+/, "").trim() })
  const weight = (s: Testimony) => s.text.match(ASSERTIVE)?.length ?? 0
  return statements
    .filter((s) => s.text.length > 12)
    .sort((a, b) => weight(b) - weight(a))
    .slice(0, MAX_STATEMENTS)
    .map((s) => ({ ...s, text: s.text.slice(0, 400) }))
}

/** Findings are kept as their repros, so a later session can ask the code again instead of trusting a report. */
async function save(tree: Tree, report: AuditReport): Promise<Holding[]> {
  await Bun.write(
    join(tree.root, ".ripper", "runs", report.at.replace(/[:.]/g, "-"), "report.json"),
    JSON.stringify(seal(report), null, 2),
  )
  const ledger = await Ledger.open(tree.root)
  for (const { state, accusation: a, receipt } of report.findings) {
    if ((state !== "proven" && state !== "disputed") || !receipt) continue
    const claim = await ledger.record({
      question: `Is this still wrong in ${a.file}: ${a.title}?`,
      deps: [a.file],
      probe: { command: a.repro.command, files: a.repro.files, expect: a.repro.bug },
      by: "audit",
    })
    await ledger.witness(claim, tree, receipt, "the auditor's cure")
  }
  return ledger.holdings(tree)
}

/** The report of the latest audit this machine ran here. Edited or foreign reports are not returned. */
export async function lastReport(root: string): Promise<AuditReport | undefined> {
  const dir = join(root, ".ripper", "runs")
  const runs = (await readdir(dir).catch(() => [])).sort().reverse()
  for (const run of runs) {
    const report = await Bun.file(join(dir, run, "report.json"))
      .json()
      .catch(() => undefined)
    if (report && intact(report)) return report
  }
  return undefined
}

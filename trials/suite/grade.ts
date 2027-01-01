// Execution-first grading engine for the repeatable evaluation suite (#10).
//
// How it grades (the #10 rule):
//   1. Quiet stability: re-run every proven finding's repro serially (3x) on untouched base code.
//   2. Forward-only real-fix match: apply ONLY the real fix for each known bug onto base code,
//      and run the finding's OWN repro. A match holds ONLY if the finding's repro turns from
//      `bug` to `fixed`. Never count the reverse (finding's cure turning the key's check), because
//      a cure that refuses everything passes falsely.
//   3. False alarms on repaired code: re-run quiet-verified repros on the repaired tree; any that
//      still print `bug` are counted (left undefined when repaired code is not supplied). That count
//      includes real bugs nobody has repaired yet, so the report shows `survivesFix` instead.
//   4. Primary metric: known bugs in the first 10 findings, plus spread across runs. Every setup is
//      read by the same two blind judges; what the real fix silences is shown beside it.
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { Bench, type Jail } from "../../src/core/bench.ts"
import { fire, saidOnly } from "../../src/core/probe.ts"
import { applyCure } from "../../src/core/proof.ts"
import { survey } from "../../src/core/tree.ts"
import type { AuditReport } from "../../src/flow/audit.ts"
import type { Finding } from "../../src/flow/events.ts"
import { copyWithoutDependencies } from "./paths.ts"
import {
  activeBugsForModel,
  type BugKeyEntry,
  type RunGrade,
  type SplitHalf,
  type SuiteGradeReport,
  type SuiteSize,
  spreadOf,
} from "./schema.ts"

export interface PlaceCluster {
  file: string
  start: number
  end: number
  findings: Finding[]
  roles: number
  seats: number
  proven: number
}

const SEVERITY_ORDER: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 }
const byAlpha = (a: string, b: string) => a.localeCompare(b)

/** Groups findings in the same file whose line ranges overlap or lie within `gap` lines (default 10, per #14). */
export function clusterPlaces(findings: Finding[], gap = 10): PlaceCluster[] {
  const clusters: PlaceCluster[] = []
  const sorted = findings.toSorted(
    (a, b) => a.accusation.file.localeCompare(b.accusation.file) || a.accusation.lines[0] - b.accusation.lines[0],
  )
  for (const f of sorted) {
    const { file, lines } = f.accusation
    const prev = clusters.at(-1)
    if (prev?.file === file && lines[0] <= prev.end + gap) {
      prev.end = Math.max(prev.end, lines[1])
      prev.findings.push(f)
    } else {
      clusters.push({ file, start: lines[0], end: lines[1], findings: [f], roles: 0, seats: 0, proven: 0 })
    }
  }
  for (const c of clusters) {
    c.roles = new Set(c.findings.map((f) => f.role)).size
    c.seats = new Set(c.findings.map((f) => f.by)).size
    c.proven = c.findings.filter((f) => f.state === "proven" || f.state === "disputed").length
  }
  return clusters
}

/**
 * Returns the top `limit` (default 10) proven/disputed findings ordered by the requested ranking strategy.
 * - `agreement`: places ranked by distinct reviewer kinds, then distinct seats (per #14).
 * - `length`: places ranked by span length descending (ablation comparator from #14).
 * - `severity`: individual proven/disputed findings by arbiter severity descending.
 */
export function topRanked(
  allFindings: Finding[],
  standingIds: ReadonlySet<string>,
  order: "agreement" | "length" | "severity" = "agreement",
  limit = 10,
): Finding[] {
  const standing = allFindings.filter((f) => standingIds.has(f.id))
  if (order === "severity") {
    return standing
      .toSorted((a, b) => (SEVERITY_ORDER[b.severity ?? ""] ?? 0) - (SEVERITY_ORDER[a.severity ?? ""] ?? 0))
      .slice(0, limit)
  }
  const clusters = clusterPlaces(allFindings, 10).filter((c) => c.findings.some((f) => standingIds.has(f.id)))
  const ordered =
    order === "agreement"
      ? clusters.toSorted(
          (a, b) =>
            b.roles - a.roles || b.seats - a.seats || b.proven - a.proven || b.findings.length - a.findings.length,
        )
      : clusters.toSorted((a, b) => b.end - b.start - (a.end - a.start))
  // Each ranked place counts as one slot in the top 10, carrying all its standing proofs (per #14).
  return ordered.slice(0, limit).flatMap((c) => c.findings.filter((f) => standingIds.has(f.id)))
}

/**
 * Findings in the order they count, each of them one slot: the first of every place, then the others.
 * Plain OpenCode gets one slot for one finding, so a place that carries many proofs may not take all of them along.
 */
export function oneSlotEach(placesInOrder: Finding[], all: Finding[]): Finding[] {
  const placeOf = new Map(clusterPlaces(all).flatMap((place) => place.findings.map((f) => [f.id, place] as const)))
  const seen = new Set<PlaceCluster | undefined>()
  const first: Finding[] = []
  const rest: Finding[] = []
  for (const finding of placesInOrder) {
    const place = placeOf.get(finding.id)
    ;(seen.has(place) ? rest : first).push(finding)
    seen.add(place)
  }
  return [...first, ...rest]
}

/** Applies a unified diff to a temporary copy of `baseDir`, returning the copy directory or undefined if it did not apply. */
async function withUnifiedFix(baseDir: string, diffText: string): Promise<string | undefined> {
  const dir = await mkdtemp(join(tmpdir(), "ripper-fix-"))
  await copyWithoutDependencies(baseDir, dir)
  for (const args of [
    ["git", "apply", "--whitespace=nowarn", "-"],
    ["git", "apply", "--3way", "--whitespace=nowarn", "-"],
  ]) {
    const proc = Bun.spawn(args, { cwd: dir, stdin: new Blob([diffText]), stdout: "pipe", stderr: "pipe" })
    if ((await proc.exited) === 0) return dir
  }
  await rm(dir, { recursive: true, force: true })
  return undefined
}

async function resolveFixDiff(bug: BugKeyEntry, keyDir?: string): Promise<string | undefined> {
  if (bug.fixDiff) return bug.fixDiff
  if (bug.fixPatch) {
    const path = isAbsolute(bug.fixPatch) || !keyDir ? bug.fixPatch : join(keyDir, bug.fixPatch)
    const file = Bun.file(path)
    if (await file.exists()) return file.text()
  }
  return undefined
}

function applySnippetCure(body: string, code: string, cure: string): string | undefined {
  const at = body.indexOf(code)
  if (at === -1 || body.includes(code, at + 1)) return undefined
  const start = body.slice(0, at).split("\n").length
  const end = start + code.split("\n").length - 1
  return applyCure(body, { start, end, text: cure })
}

type RaiseBench = (rewrite?: (path: string, text: string) => string) => Promise<Bench>

async function verifyQuietRepros(
  claimed: Finding[],
  raiseBase: RaiseBench,
  quietPasses: number,
): Promise<{ quietHeld: Finding[]; quietDropped: number }> {
  const quietHeld: Finding[] = []
  let quietDropped = 0
  for (const finding of claimed) {
    const repro = finding.accusation.repro!
    let ok = true
    for (let i = 0; i < quietPasses && ok; i++) {
      const echo = await fire(repro, () => raiseBase())
      if (!saidOnly(echo, repro.bug, repro.fixed)) ok = false
    }
    if (ok) quietHeld.push(finding)
    else quietDropped++
  }
  return { quietHeld, quietDropped }
}

async function matchBugForward(
  bug: BugKeyEntry,
  quietHeld: Finding[],
  matchedByFinding: Map<string, Set<string>>,
  firesAfter: Map<string, Set<string>>,
  env: { baseDir: string; modules: string; jail: Jail; raiseBase: RaiseBench; keyDir?: string },
): Promise<void> {
  const diff = await resolveFixDiff(bug, env.keyDir)
  if (diff) {
    const fixedDir = await withUnifiedFix(env.baseDir, diff)
    if (!fixedDir)
      throw new Error(`The real fix of ${bug.id} does not apply to ${env.baseDir}, so nothing can be graded with it.`)
    try {
      const fixedTree = await survey(fixedDir)
      const fixedPaths = fixedTree.files.map((f) => f.path)
      const raiseFixed = () => Bench.raise({ root: fixedDir, modules: env.modules, paths: fixedPaths, jail: env.jail })
      for (const finding of quietHeld) {
        const repro = finding.accusation.repro!
        const echo = await fire(repro, raiseFixed)
        if (saidOnly(echo, repro.fixed, repro.bug)) matchedByFinding.get(finding.id)!.add(bug.id)
        else if (saidOnly(echo, repro.bug, repro.fixed)) firesAfter.get(finding.id)!.add(bug.id)
      }
    } finally {
      await rm(fixedDir, { recursive: true, force: true })
    }
    return
  }
  if (!bug.file || !bug.code || bug.cure === undefined) return
  const { file: target, code, cure } = bug
  for (const finding of quietHeld) {
    const repro = finding.accusation.repro!
    const echo = await fire(repro, () =>
      env.raiseBase((path, body) => (path === target ? (applySnippetCure(body, code, cure) ?? body) : body)),
    )
    if (saidOnly(echo, repro.fixed, repro.bug)) matchedByFinding.get(finding.id)!.add(bug.id)
  }
}

async function countFalseAlarmsOnRepaired(
  repairedDir: string,
  modules: string,
  jail: Jail,
  quietHeld: Finding[],
): Promise<number> {
  const repTree = await survey(repairedDir)
  const repPaths = repTree.files.map((f) => f.path)
  const raiseRepaired = () => Bench.raise({ root: repairedDir, modules, paths: repPaths, jail })
  let count = 0
  for (const finding of quietHeld) {
    const repro = finding.accusation.repro!
    if (saidOnly(await fire(repro, raiseRepaired), repro.bug, repro.fixed)) count++
  }
  return count
}

export interface GradeRipperOptions {
  run: string
  setup: RunGrade["setup"]
  caseId: string
  baseDir: string
  repairedDir?: string
  modulesDir?: string
  report: AuditReport
  key: BugKeyEntry[]
  keyDir?: string
  model?: string
  jail: Jail
  costUsd: number
  wallSeconds: number
  /** Quiet serial re-verification passes on baseDir (default 3). */
  quietPasses?: number
}

/**
 * Grades a Ripper audit report mechanically via forward-only real-fix execution.
 * Any bug quarantined for `model` by #12 Guard 2 is excluded from the key.
 */
export async function gradeRipperReport(opts: GradeRipperOptions): Promise<RunGrade> {
  const baseTree = await survey(opts.baseDir)
  const basePaths = baseTree.files.map((f) => f.path)
  const modules = opts.modulesDir ?? opts.baseDir
  const raiseBase: RaiseBench = (rewrite) =>
    Bench.raise({ root: opts.baseDir, modules, paths: basePaths, jail: opts.jail, ...(rewrite && { rewrite }) })

  const claimed = opts.report.findings.filter(
    (f) => f.accusation.repro && (f.state === "proven" || f.state === "disputed"),
  )
  const { quietHeld, quietDropped } = await verifyQuietRepros(claimed, raiseBase, opts.quietPasses ?? 3)
  const activeKey = activeBugsForModel(opts.key, opts.model)

  const matchedByFinding = new Map<string, Set<string>>(quietHeld.map((f) => [f.id, new Set()]))
  const firesAfter = new Map<string, Set<string>>(quietHeld.map((f) => [f.id, new Set()]))
  const env = { baseDir: opts.baseDir, modules, jail: opts.jail, raiseBase, keyDir: opts.keyDir }
  for (const bug of activeKey) await matchBugForward(bug, quietHeld, matchedByFinding, firesAfter, env)

  const falseAlarmsOnRepaired = opts.repairedDir
    ? await countFalseAlarmsOnRepaired(opts.repairedDir, modules, opts.jail, quietHeld)
    : undefined

  const standingIds = new Set(quietHeld.map((f) => f.id))
  const collectKnown = (subset: Finding[]) =>
    [...new Set(subset.flatMap((f) => [...(matchedByFinding.get(f.id) ?? [])]))].sort(byAlpha)

  const inOrder = (order: "agreement" | "length") =>
    oneSlotEach(topRanked(opts.report.findings, standingIds, order, Number.POSITIVE_INFINITY), opts.report.findings)
  const ranked = inOrder("agreement")
  const agreementTop = ranked.slice(0, 10)
  const lengthTop = inOrder("length").slice(0, 10)
  const severityTop = topRanked(opts.report.findings, standingIds, "severity", 10)

  return {
    run: opts.run,
    setup: opts.setup,
    caseId: opts.caseId,
    findingsTotal: claimed.length,
    quietHeld: quietHeld.length,
    quietDropped,
    top10Known: collectKnown(agreementTop),
    totalKnown: collectKnown(quietHeld),
    byFix: { top10: collectKnown(agreementTop), total: collectKnown(quietHeld) },
    ranked: ranked.map((f) => f.id),
    silencedBy: Object.fromEntries([...matchedByFinding].map(([id, bugs]) => [id, [...bugs]])),
    firesAfter: Object.fromEntries([...firesAfter].map(([id, bugs]) => [id, [...bugs]])),
    ...(falseAlarmsOnRepaired !== undefined && { falseAlarmsOnRepaired }),
    costUsd: Number(opts.costUsd.toFixed(4)),
    wallSeconds: Math.round(opts.wallSeconds),
    rankAblation: {
      agreementTop10: collectKnown(agreementTop).length,
      lengthTop10: collectKnown(lengthTop).length,
      severityTop10: collectKnown(severityTop).length,
    },
  }
}

/** Aggregates per-run grades into #10's 5-metric summary with spread across runs. */
export function summarizeSuite(
  runs: RunGrade[],
  meta: { manifestCutoff: string; half: SplitHalf; size: SuiteSize; model: string; effort: string },
): SuiteGradeReport {
  const groups = Map.groupBy(runs, (r) => `${r.setup}\0${r.caseId}`)
  const summaries = [...groups.values()].map((own) => {
    const first = own[0]!
    const unionTop10 = new Set(own.flatMap((r) => r.top10Known)).size
    const unionTotal = new Set(own.flatMap((r) => r.totalKnown)).size
    const measuredAlarms = own.map((r) => r.falseAlarmsOnRepaired).filter((n): n is number => n !== undefined)
    return {
      setup: first.setup,
      caseId: first.caseId,
      runs: own.length,
      top10Known: spreadOf(
        own.map((r) => r.top10Known.length),
        unionTop10,
      ),
      totalKnown: spreadOf(
        own.map((r) => r.totalKnown.length),
        unionTotal,
      ),
      ...(first.known !== undefined && { known: first.known }),
      ...(own.every((r) => r.byFix) && {
        byFixTop10: spreadOf(
          own.map((r) => r.byFix!.top10.length),
          new Set(own.flatMap((r) => r.byFix!.top10)).size,
        ),
        byFixTotal: spreadOf(
          own.map((r) => r.byFix!.total.length),
          new Set(own.flatMap((r) => r.byFix!.total)).size,
        ),
      }),
      ...(own.every((r) => r.survivesFix !== undefined) && { survivesFix: spreadOf(own.map((r) => r.survivesFix!)) }),
      ...(measuredAlarms.length > 0 && { falseAlarmsOnRepaired: spreadOf(measuredAlarms) }),
      costUsd: spreadOf(own.map((r) => r.costUsd)),
      wallSeconds: spreadOf(own.map((r) => r.wallSeconds)),
    }
  })
  return {
    generatedAt: new Date().toISOString(),
    ...meta,
    summaries,
    runs,
  }
}

/** Formats a SuiteGradeReport as a concise Markdown comparison table covering all 5 metrics from #10. */
export function formatMarkdownReport(report: SuiteGradeReport): string {
  const fmt = (s: { min: number; median: number; max: number; union?: number } | undefined, money = false) => {
    if (!s) return "n/a"
    const n = (v: number) => (money ? `$${v.toFixed(2)}` : String(v))
    const range = `${n(s.min)}/${n(s.median)}/${n(s.max)}`
    return s.union !== undefined ? `${range} (union ${s.union})` : range
  }
  const lines = [
    `# Suite Grade (${report.half} / ${report.size})`,
    "",
    `Model: \`${report.model}\` (effort: \`${report.effort}\`), cutoff: \`${report.manifestCutoff}\`, generated: \`${report.generatedAt}\``,
    "",
    "All numbers are min/median/max over the runs; the union is what the runs found together.",
    "",
    "| Case | Setup | Runs | Known bugs | In first 10 (judges) | Anywhere (judges) | In first 10 (real fix) | Anywhere (real fix) | Named, but survives the fix | Cost USD | Time (s) |",
    "|---|---|---:|---:|---|---|---|---|---|---|---|",
    ...report.summaries.map(
      (s) =>
        `| ${s.caseId} | ${s.setup} | ${s.runs} | ${s.known ?? "n/a"} | ${fmt(s.top10Known)} | ${fmt(s.totalKnown)} | ${fmt(s.byFixTop10)} | ${fmt(s.byFixTotal)} | ${fmt(s.survivesFix)} | ${fmt(s.costUsd, true)} | ${fmt(s.wallSeconds)} |`,
    ),
  ]
  return `${lines.join("\n")}\n`
}

export const keyDirOf = (keyPath: string) => dirname(keyPath)

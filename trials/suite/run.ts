// One command that repeats the same test and grades it (#10).
//
//   bun trials/suite/run.ts --manifest $SUITE/manifest.json --half open --size small \
//     --model opencode-go/muse-ember-1.1 --effort max --runs 3 --cap 6 --out /tmp/suite-run
//
// Runs Ripper and plain OpenCode with the exact same model, effort, cap, scope, and no-network
// sandbox, three times each by default. The same two blind judges read the findings of every run
// in one shuffled pile, so the setups are measured alike; for Ripper, what the real fix silences
// is shown beside it. Started again with the same --out, it keeps every finished run and every
// answer of the judges, and goes on where it stopped. `--kind intent` runs the cases with INTENT.md.
import { appendFile, mkdir, rename, stat } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { findJail, type Jail } from "../../src/core/bench.ts"
import type { AuditReport } from "../../src/flow/audit.ts"
import { formatMarkdownReport, gradeRipperReport, summarizeSuite } from "./grade.ts"
import { checkDateGuard, checkIsolationGuard } from "./guards.ts"
import { agreedByJudges, blindMatch, type MatchEntry, sectionsOf } from "./match.ts"
import { assertWithin, confineToRoots, safeSegment } from "./paths.ts"
import {
  activeBugsForModel,
  type BugKeyEntry,
  bugsInScope,
  type CaseKind,
  type CaseSpec,
  type RunGrade,
  type SplitHalf,
  type SuiteManifest,
  type SuiteSize,
  validateSplitByProject,
} from "./schema.ts"

function resolveFrom(baseDir: string, path: string, label: string): string {
  const full = isAbsolute(path) ? resolve(path) : resolve(baseDir, path)
  return assertWithin(baseDir, full, label)
}

function isDirectory(path: string): Promise<boolean> {
  return stat(path)
    .then((info) => info.isDirectory())
    .catch(() => false)
}

async function loadKey(path: string): Promise<BugKeyEntry[]> {
  const raw = (await Bun.file(path).json()) as BugKeyEntry[] | { bugs: BugKeyEntry[] }
  const bugs = Array.isArray(raw) ? raw : raw.bugs
  // The judges are shown what the repair changed, so the patches are read here once for everybody.
  return Promise.all(
    bugs.map(async (bug) =>
      bug.fixDiff || !bug.fixPatch
        ? bug
        : { ...bug, fixDiff: await Bun.file(resolveFrom(dirname(path), bug.fixPatch, "fixPatch")).text() },
    ),
  )
}

/** Without one answer from the model there was no test, and its empty report would pass for a score of zero. */
export const answered = (ledger: string): boolean =>
  ledger.split("\n").some((line) => ["200", "replay"].includes(line.split("\t")[2] ?? ""))

/**
 * Starts a run unless the same one is finished already, and refuses what is no result. `setup` is everything that
 * could change the outcome: a finished run is only good for the setup it was made with. What an interrupted try left
 * behind is moved aside, never mixed in.
 */
export async function runOnce(runDir: string, setup: unknown, start?: () => Promise<void>): Promise<void> {
  const done = Bun.file(join(runDir, "done"))
  const asked = JSON.stringify(setup, null, 2)
  if (await done.exists()) {
    if ((await done.text()) !== asked)
      throw new Error(`${runDir} was made with another setup, see "done" there. Name a new --out.`)
    return
  }
  if (!start) throw new Error(`${runDir} holds no finished run to grade.`)
  if (await isDirectory(runDir)) await rename(runDir, `${runDir}-stopped-${Date.now()}`)
  await start()
  const read = (name: string) =>
    Bun.file(join(runDir, name))
      .text()
      .catch(() => "")
  if (!answered(await read("tap/ledger.tsv")))
    throw new Error(
      `${runDir}: the model answered no call, so nothing was tested. Look at tap/ there, often the key has expired.`,
    )
  // The batch scripts end well whatever happened. From 128 on, a signal ended the run; 124 is its own time limit.
  const exit = Number((await read("exit")) || Number.NaN)
  if (Number.isNaN(exit) || exit >= 128)
    throw new Error(`${runDir} was interrupted (exit ${exit}). Start the command again to repeat it.`)
  await Bun.write(done, asked)
}

/** Reads total spend from tap.ts's ledger.tsv and elapsed seconds from start/end timestamps. */
async function readRunCostAndTime(runDir: string): Promise<{ costUsd: number; wallSeconds: number }> {
  const ledgerFile = Bun.file(join(runDir, "tap", "ledger.tsv"))
  let costUsd = 0
  if (await ledgerFile.exists()) {
    const text = (await ledgerFile.text()).trim()
    for (const line of text ? text.split("\n") : []) costUsd += Number(line.split("\t")[6]) || 0
  }
  const start = Number(
    (
      await Bun.file(join(runDir, "start"))
        .text()
        .catch(() => "0")
    ).trim(),
  )
  const end = Number(
    (
      await Bun.file(join(runDir, "end"))
        .text()
        .catch(() => "0")
    ).trim(),
  )
  return { costUsd, wallSeconds: start > 0 && end >= start ? end - start : 0 }
}

function execChecked(cmd: string[], env: Record<string, string | undefined>, label: string): Promise<void> {
  const proc = Bun.spawn(cmd, { stdout: "inherit", stderr: "inherit", env: { ...process.env, ...env } })
  return proc.exited.then((code) => {
    if (code !== 0) throw new Error(`${label} exited with code ${code}; refusing to grade partial or stale output.`)
  })
}

/** Creates a baseline OpenCode prompt constrained to the exact same scope paths as Ripper. */
async function writeScopedOpenCodePrompt(
  batchDir: string,
  caseOut: string,
  scope: string[],
  kind: CaseKind,
): Promise<string> {
  const basePrompt = await Bun.file(join(batchDir, "plain.md")).text()
  const parts = [basePrompt.trimEnd()]
  if (kind === "intent")
    parts.push("`INTENT.md` says what this project is meant to do. A place where the code does not do that is a bug.")
  if (scope.length > 0)
    parts.push(["Scope: audit ONLY these paths (ignore files outside them):", ...scope.map((p) => `- ${p}`)].join("\n"))
  const scoped = `${parts.join("\n\n")}\n`
  const promptPath = assertWithin(caseOut, join(caseOut, "opencode-prompt.md"), "scoped prompt")
  await Bun.write(promptPath, scoped)
  return promptPath
}

interface RunnerConfig {
  manifestPath: string
  suiteDir: string
  outRoot: string
  half: SplitHalf
  kind: CaseKind
  size: SuiteSize
  port: number
  model: string
  effort: string
  runsCount: number
  cap: number
  minutes: number
  ripper: string
  opencode: string
  ripperSettings: string
  weakenSettings: string
  skipOpencode: boolean
  gradeOnly: boolean
  releaseRun?: string
  batchDir: string
  jail: Jail
}

function parseCliConfig(): RunnerConfig {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      manifest: { type: "string" },
      suite: { type: "string" },
      half: { type: "string", default: "open" },
      kind: { type: "string", default: "later-fix" },
      size: { type: "string", default: "small" },
      model: { type: "string", default: "opencode-go/muse-ember-1.1" },
      effort: { type: "string", default: "max" },
      runs: { type: "string", default: "3" },
      cap: { type: "string", default: "6" },
      minutes: { type: "string", default: "90" },
      port: { type: "string", default: "4120" },
      ripper: { type: "string", default: resolve(import.meta.dir, "../..") },
      opencode: { type: "string", default: process.env.OCLI ?? "" },
      "ripper-settings": { type: "string", default: "" },
      "weaken-settings": { type: "string", default: "" },
      "skip-opencode": { type: "boolean", default: false },
      "grade-only": { type: "boolean", default: false },
      "release-run": { type: "string" },
      out: { type: "string" },
    },
  })
  if (!values.manifest || !values.out) {
    console.error(
      "Usage: bun trials/suite/run.ts --manifest <manifest.json> --out <dir> [--half open|sealed] [--size small|full] [--model <m>] [--effort <e>] [--runs 3] [--cap 6]",
    )
    process.exit(2)
  }
  const half = values.half as SplitHalf
  const size = values.size as SuiteSize
  const kind = values.kind as CaseKind
  if (kind !== "later-fix" && kind !== "intent")
    throw new Error(`--kind must be "later-fix" or "intent", not "${values.kind}".`)
  if (half !== "open" && half !== "sealed") throw new Error(`--half must be "open" or "sealed", not "${values.half}".`)
  if (size !== "small" && size !== "full") throw new Error(`--size must be "small" or "full", not "${values.size}".`)

  const jail = findJail(false)
  if (!jail) throw new Error("bubblewrap (bwrap) is required to run and grade the evaluation suite.")

  const manifestPath = confineToRoots(String(values.manifest), "--manifest")
  const rawSuite = values.suite ? String(values.suite) : (process.env.SUITE ?? dirname(manifestPath))
  const suiteDir = confineToRoots(rawSuite, "--suite")
  const outRoot = confineToRoots(String(values.out), "--out")

  const config: RunnerConfig = {
    manifestPath,
    suiteDir,
    outRoot,
    half,
    kind,
    size,
    port: Number(values.port),
    model: String(values.model),
    effort: String(values.effort),
    runsCount: Number(values.runs),
    cap: Number(values.cap),
    minutes: Number(values.minutes),
    ripper: resolve(String(values.ripper)),
    opencode: String(values.opencode),
    ripperSettings: String(values["ripper-settings"]),
    weakenSettings: String(values["weaken-settings"]),
    skipOpencode: Boolean(values["skip-opencode"]),
    gradeOnly: Boolean(values["grade-only"]),
    batchDir: resolve(import.meta.dir, "../batch"),
    jail,
  }
  if (values["release-run"]) config.releaseRun = String(values["release-run"])
  return config
}

/** What has to be the same for a finished run to count as this one. */
const setupOf = (cfg: RunnerConfig, spec: CaseSpec) => ({
  baseSha: spec.baseSha,
  scope: spec.scope[cfg.size],
  model: cfg.model,
  effort: cfg.effort,
  cap: cfg.cap,
})

/** The commit of a Ripper checkout, with a mark of what was changed in `src` since. */
async function versionOf(dir: string): Promise<string> {
  const git = (...args: string[]) => new Response(Bun.spawn(["git", "-C", dir, ...args]).stdout).text()
  const changed = (await git("diff", "HEAD", "--", "src")) + (await git("status", "--porcelain", "--", "src"))
  return (await git("rev-parse", "HEAD")).trim() + (changed && `+${Bun.hash(changed).toString(36)}`)
}

async function runRipperSetups(
  cfg: RunnerConfig,
  spec: CaseSpec,
  paths: { repoDir: string; repairedDir?: string; modulesDir: string; keyPath: string; caseOut: string },
  activeKey: BugKeyEntry[],
  portRef: { next: number },
): Promise<RunGrade[]> {
  const scope = spec.scope[cfg.size]
  const setups: { setup: RunGrade["setup"]; settings: string }[] = [
    { setup: "ripper", settings: cfg.ripperSettings },
    ...(cfg.weakenSettings ? [{ setup: "ripper-weakened" as const, settings: cfg.weakenSettings }] : []),
  ]
  const grades: RunGrade[] = []
  for (const { setup, settings } of setups) {
    for (let i = 1; i <= cfg.runsCount; i++) {
      const runName = `${setup}-${i}`
      const runDir = assertWithin(paths.caseOut, join(paths.caseOut, runName), "runDir")
      const port = String(portRef.next++)
      const args = [cfg.model, cfg.effort, String(cfg.cap), port, settings, ...scope]
      const start = () =>
        execChecked(
          [join(cfg.batchDir, "ripper.sh"), cfg.ripper, paths.repoDir, runDir, ...args],
          {},
          `${spec.id}/${runName}`,
        )
      await runOnce(
        runDir,
        {
          ...setupOf(cfg, spec),
          settings: settings && (await Bun.file(settings).json()),
          ripper: await versionOf(cfg.ripper),
        },
        cfg.gradeOnly ? undefined : start,
      )
      const reportFile = Bun.file(join(runDir, "report.json"))
      if (!(await reportFile.exists())) throw new Error(`Missing report.json for ${spec.id}/${runName}.`)
      const report = (await reportFile.json()) as AuditReport
      const { costUsd, wallSeconds } = await readRunCostAndTime(runDir)
      const grade = await gradeRipperReport({
        run: runName,
        setup,
        caseId: spec.id,
        baseDir: paths.repoDir,
        ...(paths.repairedDir && { repairedDir: paths.repairedDir }),
        modulesDir: paths.modulesDir,
        report,
        key: activeKey,
        keyDir: dirname(paths.keyPath),
        model: cfg.model,
        jail: cfg.jail,
        costUsd,
        wallSeconds,
      })
      await Bun.write(join(runDir, "ranked.json"), JSON.stringify(readable(report, grade.ranked ?? []), null, 2))
      grades.push(grade)
    }
  }
  return grades
}

/** What the judges get to read of Ripper's findings, in the order they count. Nothing in it says who found it. */
function readable({ findings }: AuditReport, ranked: string[]): { issues: Record<string, string>[] } {
  const byId = new Map(findings.map((finding) => [finding.id, finding]))
  return {
    issues: ranked.map((id) => {
      const { accusation: a, summary } = byId.get(id)!
      return {
        title: a.title,
        location: `${a.file}:${a.lines.join("-")}`,
        violates: a.excerpt,
        impact: a.why,
        repro: summary ?? "",
      }
    }),
  }
}

async function runOpenCodeBaseline(
  cfg: RunnerConfig,
  spec: CaseSpec,
  paths: { repoDir: string; caseOut: string },
): Promise<RunGrade[]> {
  if (cfg.skipOpencode) return []
  if (!cfg.gradeOnly && !cfg.opencode)
    throw new Error("Plain OpenCode baseline requires --opencode / OCLI (or pass --skip-opencode).")

  const promptPath = await writeScopedOpenCodePrompt(cfg.batchDir, paths.caseOut, spec.scope[cfg.size], spec.kind)
  const grades: RunGrade[] = []
  for (let i = 1; i <= cfg.runsCount; i++) {
    const runName = `opencode-${i}`
    const runDir = assertWithin(paths.caseOut, join(paths.caseOut, runName), "opencode runDir")
    const limits = [cfg.model, cfg.effort, String(cfg.cap), String(cfg.minutes)]
    const start = () =>
      execChecked(
        [join(cfg.batchDir, "run.sh"), paths.repoDir, promptPath, runDir, ...limits],
        { OCLI: cfg.opencode },
        `${spec.id}/${runName}`,
      )
    await runOnce(
      runDir,
      { ...setupOf(cfg, spec), minutes: cfg.minutes, prompt: await Bun.file(promptPath).text() },
      cfg.gradeOnly ? undefined : start,
    )
    // A run that wrote nothing down has found nothing. That is a result, and no reason to lose the others.
    const findings = await Bun.file(join(runDir, "box", "FINDINGS.md"))
      .text()
      .catch(() => "")
    if (!findings) console.error(`${spec.id}/${runName} left no FINDINGS.md and counts as no findings.`)
    await Bun.write(join(runDir, "ranked.md"), findings)
    const { costUsd, wallSeconds } = await readRunCostAndTime(runDir)
    grades.push({
      run: runName,
      setup: "opencode",
      caseId: spec.id,
      findingsTotal: sectionsOf(findings).length,
      quietHeld: 0,
      quietDropped: 0,
      top10Known: [],
      totalKnown: [],
      costUsd,
      wallSeconds,
    })
  }
  return grades
}

/** How many findings both judges matched to a known bug although its real fix leaves their repro firing. */
export function survivingTheirFix(own: MatchEntry[], grade: RunGrade, key: BugKeyEntry[]): number {
  const known = new Set(key.map((bug) => bug.id))
  return own.filter(({ index, rulings: [a, b] }) => {
    const finding = grade.ranked?.[index] ?? ""
    const named = Object.keys(a ?? {}).filter((id) => b?.[id] && known.has(id))
    const among = (bugs?: string[]) => named.some((id) => bugs?.includes(id))
    return among(grade.firesAfter?.[finding]) && !among(grade.silencedBy?.[finding])
  }).length
}

/** Lets the two blind judges read all runs of a case in one pile and puts what they see into the grades. */
async function judgeCase(
  spec: CaseSpec,
  caseOut: string,
  grades: RunGrade[],
  activeKey: BugKeyEntry[],
): Promise<RunGrade[]> {
  // Another key asks the judges something else, so it gets a file of its own.
  const asked = Bun.hash(JSON.stringify(activeKey)).toString(36)
  const { entries, dollars } = await blindMatch({
    project: spec.project,
    baseSha: spec.baseSha,
    key: activeKey,
    runs: grades.map(({ run, setup }) => ({
      name: run,
      path: join(caseOut, run, setup === "opencode" ? "ranked.md" : "ranked.json"),
    })),
    outPath: assertWithin(caseOut, join(caseOut, `judges-${asked}.json`), "answers of the judges"),
  })
  console.error(`${spec.id}: the judges read ${entries.length} findings for $${dollars.toFixed(3)}.`)
  return grades.map((grade) => {
    const { top10, total } = agreedByJudges(entries, grade.run)
    const own = entries.filter((entry) => entry.run === grade.run)
    return {
      ...grade,
      known: activeKey.length,
      top10Known: top10,
      totalKnown: total,
      ...(grade.silencedBy && { survivesFix: survivingTheirFix(own, grade, activeKey) }),
    }
  })
}

async function runCase(
  cfg: RunnerConfig,
  manifest: SuiteManifest,
  spec: CaseSpec,
  portRef: { next: number },
): Promise<RunGrade[]> {
  const repoDir = resolveFrom(cfg.suiteDir, spec.repoPath, "repoPath")
  const keyPath = resolveFrom(cfg.suiteDir, spec.keyPath, "keyPath")
  const modulesDir = spec.modulesPath ? resolveFrom(cfg.suiteDir, spec.modulesPath, "modulesPath") : repoDir
  let repairedDir: string | undefined
  if (spec.repairedSha) {
    repairedDir = resolveFrom(cfg.suiteDir, `${spec.repoPath}-repaired`, "repairedDir")
    if (!(await isDirectory(repairedDir)))
      throw new Error(`Case ${spec.id} declares repairedSha=${spec.repairedSha}, but ${repairedDir} does not exist.`)
  }

  const rawKey = await loadKey(keyPath)
  const dateCheck = checkDateGuard(spec.id, rawKey, manifest.cutoffDate)
  if (!dateCheck.passed)
    throw new Error(
      `Date guard failed for ${spec.id}: ${dateCheck.violations.length} bug(s) are on/before ${manifest.cutoffDate}.`,
    )
  const isoCheck = await checkIsolationGuard(repoDir, spec.baseSha)
  if (!isoCheck.passed) throw new Error(`Isolation guard failed for ${spec.id}: ${isoCheck.problems.join("; ")}`)

  // One key for every setup: without what this model remembers, and only what lies in the audited scope.
  const activeKey = bugsInScope(activeBugsForModel(rawKey, cfg.model), spec.scope[cfg.size])
  if (activeKey.length === 0) throw new Error(`${spec.id} has no known bug left in its ${cfg.size} scope.`)
  const caseOut = assertWithin(cfg.outRoot, join(cfg.outRoot, safeSegment(spec.id, "case id")), "caseOut")
  await mkdir(caseOut, { recursive: true })

  const ripperGrades = await runRipperSetups(
    cfg,
    spec,
    { repoDir, repairedDir, modulesDir, keyPath, caseOut },
    activeKey,
    portRef,
  )
  const openCodeGrades = await runOpenCodeBaseline(cfg, spec, { repoDir, caseOut })
  return judgeCase(spec, caseOut, [...ripperGrades, ...openCodeGrades], activeKey)
}

async function main(): Promise<void> {
  const cfg = parseCliConfig()
  const manifest = (await Bun.file(cfg.manifestPath).json()) as SuiteManifest
  validateSplitByProject(manifest)

  // Every use of the sealed half must be explicitly declared and recorded (#10).
  if (cfg.half === "sealed") {
    if (!cfg.releaseRun)
      throw new Error('Running the sealed half requires --release-run "<version/reason>" so every use is recorded.')
    const sealedLog = assertWithin(cfg.suiteDir, join(cfg.suiteDir, "sealed-runs.log"), "sealed-runs.log")
    const logLine = `${new Date().toISOString()}\t${cfg.releaseRun}\tsize=${cfg.size}\tmodel=${cfg.model}\teffort=${cfg.effort}\tout=${cfg.outRoot}\n`
    await appendFile(sealedLog, logLine)
  }

  const cases = manifest.cases.filter((c) => c.half === cfg.half && c.kind === cfg.kind)
  if (cases.length === 0) throw new Error(`No ${cfg.kind} cases found in ${cfg.manifestPath} for half="${cfg.half}".`)

  await mkdir(cfg.outRoot, { recursive: true })
  const portRef = { next: cfg.port }
  const allGrades: RunGrade[] = []
  for (const spec of cases) allGrades.push(...(await runCase(cfg, manifest, spec, portRef)))

  const summary = summarizeSuite(allGrades, {
    manifestCutoff: manifest.cutoffDate,
    half: cfg.half,
    size: cfg.size,
    model: cfg.model,
    effort: cfg.effort,
  })
  const md = formatMarkdownReport(summary)
  await Bun.write(
    assertWithin(cfg.outRoot, join(cfg.outRoot, "grade.json"), "grade.json"),
    JSON.stringify(summary, null, 2),
  )
  await Bun.write(assertWithin(cfg.outRoot, join(cfg.outRoot, "grade.md"), "grade.md"), md)
  console.log(md)
}

if (import.meta.main) await main()

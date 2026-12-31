// One command that repeats the same test and grades it (#10).
//
//   bun trials/suite/run.ts --manifest $SUITE/manifest.json --half open --size small \
//     --model opencode-go/muse-ember-1.1 --effort max --runs 3 --cap 6 --out /tmp/suite-run
//
// Runs Ripper and plain OpenCode with the exact same model, effort, cap, scope, and no-network
// sandbox, three times each by default, grades Ripper via forward-only real-fix execution (and
// OpenCode via blind dual judges), and prints all 5 metrics including 3-run spread.
import { appendFile, mkdir, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, resolve, sep } from "node:path"
import { parseArgs } from "node:util"
import { findJail, type Jail } from "../../src/core/bench.ts"
import type { AuditReport } from "../../src/flow/audit.ts"
import { formatMarkdownReport, gradeRipperReport, summarizeSuite } from "./grade.ts"
import { checkDateGuard, checkIsolationGuard } from "./guards.ts"
import { agreedByJudges, blindMatch, sectionsOf } from "./match.ts"
import {
  activeBugsForModel,
  type BugKeyEntry,
  type CaseSpec,
  type RunGrade,
  type SplitHalf,
  type SuiteManifest,
  type SuiteSize,
  validateSplitByProject,
} from "./schema.ts"

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/

/** Confines a CLI path argument to untainted roots (cwd, tmpdir, or $SUITE) via direct prefix checks. */
function confineToRoots(target: string, label: string): string {
  if (target.includes("\0")) throw new Error(`${label} contains a null byte.`)
  const resolved = resolve(target)
  const cwdBase = resolve(process.cwd())
  if (resolved === cwdBase) return cwdBase
  if (resolved.startsWith(`${cwdBase}${sep}`)) return resolved
  const tmpBase = resolve(tmpdir())
  if (resolved === tmpBase) return tmpBase
  if (resolved.startsWith(`${tmpBase}${sep}`)) return resolved
  const envSuite = process.env.SUITE
  if (envSuite) {
    const suiteBase = resolve(envSuite)
    if (resolved === suiteBase) return suiteBase
    if (resolved.startsWith(`${suiteBase}${sep}`)) return resolved
  }
  throw new Error(`${label} ("${resolved}") must stay inside cwd, tmpdir, or $SUITE.`)
}

function assertWithin(base: string, target: string, label: string): string {
  if (target.includes("\0")) throw new Error(`${label} contains a null byte.`)
  const root = resolve(base)
  const resolved = resolve(root, target)
  if (resolved === root) return root
  if (!resolved.startsWith(`${root}${sep}`)) throw new Error(`${label} ("${resolved}") is outside "${root}".`)
  return resolved
}

function safeSegment(name: string, label: string): string {
  if (!SAFE_SEGMENT.test(name) || name.includes("..")) throw new Error(`Invalid ${label} "${name}".`)
  return name
}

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
  return Array.isArray(raw) ? raw : raw.bugs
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
async function writeScopedOpenCodePrompt(batchDir: string, caseOut: string, scope: string[]): Promise<string> {
  const basePrompt = await Bun.file(join(batchDir, "plain.md")).text()
  if (scope.length === 0) return join(batchDir, "plain.md")
  const scopeList = scope.map((p) => `- ${p}`).join("\n")
  const scoped = `${basePrompt.trimEnd()}\n\nScope: audit ONLY these paths (ignore files outside them):\n${scopeList}\n`
  const promptPath = assertWithin(caseOut, join(caseOut, "opencode-prompt.md"), "scoped prompt")
  await Bun.write(promptPath, scoped)
  return promptPath
}

interface RunnerConfig {
  manifestPath: string
  suiteDir: string
  outRoot: string
  half: SplitHalf
  size: SuiteSize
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
    size,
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
      if (!cfg.gradeOnly) {
        await execChecked(
          [
            join(cfg.batchDir, "ripper.sh"),
            cfg.ripper,
            paths.repoDir,
            runDir,
            cfg.model,
            cfg.effort,
            String(cfg.cap),
            String(portRef.next++),
            settings,
            ...scope,
          ],
          {},
          `${spec.id}/${runName}`,
        )
      }
      const reportFile = Bun.file(join(runDir, "report.json"))
      if (!(await reportFile.exists())) throw new Error(`Missing report.json for ${spec.id}/${runName}.`)
      const report = (await reportFile.json()) as AuditReport
      const { costUsd, wallSeconds } = await readRunCostAndTime(runDir)
      grades.push(
        await gradeRipperReport({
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
        }),
      )
    }
  }
  return grades
}

async function runOpenCodeBaseline(
  cfg: RunnerConfig,
  spec: CaseSpec,
  paths: { repoDir: string; caseOut: string },
  activeKey: BugKeyEntry[],
): Promise<RunGrade[]> {
  if (cfg.skipOpencode) return []
  if (!cfg.gradeOnly && !cfg.opencode)
    throw new Error("Plain OpenCode baseline requires --opencode / OCLI (or pass --skip-opencode).")

  const promptPath = await writeScopedOpenCodePrompt(cfg.batchDir, paths.caseOut, spec.scope[cfg.size])
  const completed: { name: string; path: string; dir: string }[] = []
  for (let i = 1; i <= cfg.runsCount; i++) {
    const runName = `opencode-${i}`
    const runDir = assertWithin(paths.caseOut, join(paths.caseOut, runName), "opencode runDir")
    if (!cfg.gradeOnly) {
      await execChecked(
        [
          join(cfg.batchDir, "run.sh"),
          paths.repoDir,
          promptPath,
          runDir,
          cfg.model,
          cfg.effort,
          String(cfg.cap),
          String(cfg.minutes),
        ],
        { OCLI: cfg.opencode },
        `${spec.id}/${runName}`,
      )
    }
    const findingsPath = join(runDir, "box", "FINDINGS.md")
    if (!(await Bun.file(findingsPath).exists())) throw new Error(`Missing FINDINGS.md for ${spec.id}/${runName}.`)
    completed.push({ name: runName, path: findingsPath, dir: runDir })
  }

  const matched = await blindMatch({
    project: spec.project,
    baseSha: spec.baseSha,
    key: activeKey,
    runs: completed.map(({ name, path }) => ({ name, path })),
    outPath: assertWithin(paths.caseOut, join(paths.caseOut, "opencode-match.json"), "opencode match"),
  })

  const grades: RunGrade[] = []
  for (const run of completed) {
    const { top10, total } = agreedByJudges(matched.entries, run.name)
    const { costUsd, wallSeconds } = await readRunCostAndTime(run.dir)
    const totalFindings = sectionsOf(await Bun.file(run.path).text()).length
    // Omit falseAlarmsOnRepaired rather than fabricating 0 when prose baseline was not run on repaired code.
    grades.push({
      run: run.name,
      setup: "opencode",
      caseId: spec.id,
      findingsTotal: totalFindings,
      quietHeld: 0,
      quietDropped: 0,
      top10Known: top10,
      totalKnown: total,
      costUsd,
      wallSeconds,
    })
  }
  return grades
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

  // Filter quarantined bugs once so Ripper and OpenCode are graded against the exact same active key.
  const activeKey = activeBugsForModel(rawKey, cfg.model)
  const caseOut = assertWithin(cfg.outRoot, join(cfg.outRoot, safeSegment(spec.id, "case id")), "caseOut")
  await mkdir(caseOut, { recursive: true })

  const ripperGrades = await runRipperSetups(
    cfg,
    spec,
    { repoDir, repairedDir, modulesDir, keyPath, caseOut },
    activeKey,
    portRef,
  )
  const openCodeGrades = await runOpenCodeBaseline(cfg, spec, { repoDir, caseOut }, activeKey)
  return [...ripperGrades, ...openCodeGrades]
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

  const cases = manifest.cases.filter((c) => c.half === cfg.half && c.kind === "later-fix")
  if (cases.length === 0) throw new Error(`No later-fix cases found in ${cfg.manifestPath} for half="${cfg.half}".`)

  await mkdir(cfg.outRoot, { recursive: true })
  const portRef = { next: 4120 }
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

// One command that repeats the same test and grades it (#10).
//
//   bun trials/suite/run.ts --manifest $SUITE/manifest.json --half open --size small \
//     --model opencode-go/muse-ember-1.1 --effort max --runs 3 --cap 6 --out /tmp/suite-run
//
// Runs Ripper and plain OpenCode with the exact same model, effort, cap, and no-network sandbox,
// three times each by default, grades Ripper via forward-only real-fix execution (and OpenCode
// via blind dual judges), and prints all 5 metrics including 3-run spread.
import { appendFile, mkdir } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { findJail } from "../../src/core/bench.ts"
import type { AuditReport } from "../../src/flow/audit.ts"
import { formatMarkdownReport, gradeRipperReport, summarizeSuite } from "./grade.ts"
import { checkDateGuard, checkIsolationGuard } from "./guards.ts"
import { agreedByJudges, blindMatch, sectionsOf } from "./match.ts"
import {
  type BugKeyEntry,
  type CaseSpec,
  type RunGrade,
  type SplitHalf,
  type SuiteManifest,
  type SuiteSize,
  validateSplitByProject,
} from "./schema.ts"

const resolveFrom = (baseDir: string, path: string) => (isAbsolute(path) ? path : join(baseDir, path))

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

async function execCommand(cmd: string[], env: Record<string, string | undefined>): Promise<number> {
  const proc = Bun.spawn(cmd, { stdout: "inherit", stderr: "inherit", env: { ...process.env, ...env } })
  return proc.exited
}

async function main(): Promise<void> {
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
      /** Optional JSON settings override for a deliberately weakened Ripper negative control. */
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

  const suiteDir = resolve(values.suite ?? process.env.SUITE ?? dirname(values.manifest))
  const manifest = (await Bun.file(values.manifest).json()) as SuiteManifest
  validateSplitByProject(manifest)

  // Every use of the sealed half must be explicitly declared and recorded (#10).
  if (half === "sealed") {
    if (!values["release-run"])
      throw new Error('Running the sealed half requires --release-run "<version/reason>" so every use is recorded.')
    const logLine = `${new Date().toISOString()}\t${values["release-run"]}\tsize=${size}\tmodel=${values.model}\teffort=${values.effort}\tout=${values.out}\n`
    await appendFile(join(suiteDir, "sealed-runs.log"), logLine)
  }

  const jail = findJail(false)
  if (!jail) throw new Error("bubblewrap (bwrap) is required to run and grade the evaluation suite.")

  const cases = manifest.cases.filter((c) => c.half === half && c.kind === "later-fix")
  if (cases.length === 0) throw new Error(`No later-fix cases found in ${values.manifest} for half="${half}".`)

  const runsCount = Number(values.runs)
  const cap = Number(values.cap)
  const minutes = Number(values.minutes)
  let nextPort = Number(values.port)
  const outRoot = resolve(values.out)
  await mkdir(outRoot, { recursive: true })

  const batchDir = resolve(import.meta.dir, "../batch")
  const allGrades: RunGrade[] = []

  for (const spec of cases) {
    const repoDir = resolveFrom(suiteDir, spec.repoPath)
    const keyPath = resolveFrom(suiteDir, spec.keyPath)
    const modulesDir = spec.modulesPath ? resolveFrom(suiteDir, spec.modulesPath) : repoDir
    const repairedDir = spec.repairedSha ? resolveFrom(suiteDir, `${spec.repoPath}-repaired`) : undefined
    const key = await loadKey(keyPath)
    const scope = spec.scope[size]

    // Pre-flight guards (#12): never spend money on contaminated or unisolated checkouts.
    const dateCheck = checkDateGuard(spec.id, key, manifest.cutoffDate)
    if (!dateCheck.passed)
      throw new Error(
        `Date guard failed for ${spec.id}: ${dateCheck.violations.length} bug(s) are on/before ${manifest.cutoffDate}.`,
      )
    const isoCheck = await checkIsolationGuard(repoDir, spec.baseSha)
    if (!isoCheck.passed) throw new Error(`Isolation guard failed for ${spec.id}: ${isoCheck.problems.join("; ")}`)

    const caseOut = join(outRoot, spec.id)
    await mkdir(caseOut, { recursive: true })
    const openCodeRuns: { name: string; path: string; dir: string }[] = []

    const setups: { setup: RunGrade["setup"]; settings: string }[] = [
      { setup: "ripper", settings: String(values["ripper-settings"]) },
      ...(values["weaken-settings"]
        ? [{ setup: "ripper-weakened" as const, settings: String(values["weaken-settings"]) }]
        : []),
    ]

    for (const { setup, settings } of setups) {
      for (let i = 1; i <= runsCount; i++) {
        const runName = `${setup}-${i}`
        const runDir = join(caseOut, runName)
        if (!values["grade-only"]) {
          await execCommand(
            [
              join(batchDir, "ripper.sh"),
              String(values.ripper),
              repoDir,
              runDir,
              String(values.model),
              String(values.effort),
              String(cap),
              String(nextPort++),
              settings,
              ...scope,
            ],
            {},
          )
        }
        const reportFile = Bun.file(join(runDir, "report.json"))
        if (!(await reportFile.exists())) {
          console.error(`Missing report.json for ${spec.id}/${runName}; skipping grade.`)
          continue
        }
        const report = (await reportFile.json()) as AuditReport
        const { costUsd, wallSeconds } = await readRunCostAndTime(runDir)
        const grade = await gradeRipperReport({
          run: runName,
          setup,
          caseId: spec.id,
          baseDir: repoDir,
          ...(repairedDir && (await Bun.file(repairedDir).exists()) && { repairedDir }),
          modulesDir,
          report,
          key,
          keyDir: dirname(keyPath),
          model: String(values.model),
          jail,
          costUsd,
          wallSeconds,
        })
        allGrades.push(grade)
      }
    }

    if (!values["skip-opencode"]) {
      if (!values["grade-only"] && !values.opencode)
        throw new Error("Plain OpenCode baseline requires --opencode / OCLI (or pass --skip-opencode).")
      for (let i = 1; i <= runsCount; i++) {
        const runName = `opencode-${i}`
        const runDir = join(caseOut, runName)
        if (!values["grade-only"]) {
          await execCommand(
            [
              join(batchDir, "run.sh"),
              repoDir,
              join(batchDir, "plain.md"),
              runDir,
              String(values.model),
              String(values.effort),
              String(cap),
              String(minutes),
            ],
            { OCLI: String(values.opencode) },
          )
        }
        const findingsPath = join(runDir, "box", "FINDINGS.md")
        if (await Bun.file(findingsPath).exists()) openCodeRuns.push({ name: runName, path: findingsPath, dir: runDir })
      }
      if (openCodeRuns.length > 0) {
        const matched = await blindMatch({
          project: spec.project,
          baseSha: spec.baseSha,
          key,
          runs: openCodeRuns.map(({ name, path }) => ({ name, path })),
          outPath: join(caseOut, "opencode-match.json"),
        })
        for (const run of openCodeRuns) {
          const { top10, total } = agreedByJudges(matched.entries, run.name)
          const { costUsd, wallSeconds } = await readRunCostAndTime(run.dir)
          const totalFindings = sectionsOf(await Bun.file(run.path).text()).length
          allGrades.push({
            run: run.name,
            setup: "opencode",
            caseId: spec.id,
            findingsTotal: totalFindings,
            quietHeld: 0,
            quietDropped: 0,
            top10Known: top10,
            totalKnown: total,
            falseAlarmsOnRepaired: 0,
            costUsd,
            wallSeconds,
          })
        }
      }
    }
  }

  const summary = summarizeSuite(allGrades, {
    manifestCutoff: manifest.cutoffDate,
    half,
    size,
    model: String(values.model),
    effort: String(values.effort),
  })
  const md = formatMarkdownReport(summary)
  await Bun.write(join(outRoot, "grade.json"), JSON.stringify(summary, null, 2))
  await Bun.write(join(outRoot, "grade.md"), md)
  console.log(md)
}

if (import.meta.main) await main()

export type { CaseSpec }

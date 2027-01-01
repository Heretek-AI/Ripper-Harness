// Contamination and model-memory guards for the evaluation suite (#12).
//
// Four guards, cheapest first:
//   1. Date: every bug fix strictly postdates the model's release date.
//   2. Ask without code: ask the model which bugs it knows from project + version + file name alone.
//   3. Disguised copy: rename internal symbols & strip comments, verifying behaviour stays identical.
//   4. Isolation: bubblewrap unshares network, git has no remotes, HEAD equals baseSha cleanly,
//      and no ref in the repository exposes commits after baseSha.
import { mkdir, rm } from "node:fs/promises"
import { dirname, isAbsolute, join } from "node:path"
import { parseArgs } from "node:util"
import { Bench, findJail, type Jail } from "../../src/core/bench.ts"
import { fire, type Probe, saidOnly } from "../../src/core/probe.ts"
import { syntaxOf } from "../../src/core/syntax.ts"
import { survey } from "../../src/core/tree.ts"
import { disguiseDirectory } from "./disguise.ts"
import { type BugKeyEntry, type CaseSpec, type SuiteManifest, validateSplitByProject } from "./schema.ts"

const byAlpha = (a: string, b: string) => a.localeCompare(b)

export interface DateViolation {
  caseId: string
  bugId: string
  date: string
  cutoff: string
}

export interface DateGuardResult {
  passed: boolean
  checked: number
  violations: DateViolation[]
}

/** Guard 1: verifies every bug in a key was fixed strictly after the model's release date. */
export function checkDateGuard(caseId: string, bugs: BugKeyEntry[], releaseDateIso: string): DateGuardResult {
  const cutoff = Date.parse(releaseDateIso)
  if (Number.isNaN(cutoff)) throw new Error(`Invalid release date "${releaseDateIso}".`)
  const violations: DateViolation[] = []
  for (const bug of bugs) {
    const fixedAt = Date.parse(bug.date)
    if (Number.isNaN(fixedAt) || fixedAt <= cutoff)
      violations.push({ caseId, bugId: bug.id, date: bug.date, cutoff: releaseDateIso })
  }
  return { passed: violations.length === 0, checked: bugs.length, violations }
}

export interface RecallRecord {
  caseId: string
  project: string
  baseSha: string
  model: string
  askedAt: string
  /** Files queried without sending any source code. */
  files: string[]
  /** Raw model answer per file, kept for auditability. */
  responses: Record<string, string>
  /** Bug IDs whose keywords/titles strongly overlapped with the model's blind recall, to review or quarantine. */
  flagged: { bugId: string; file: string; reason: string }[]
}

const COMMON_STOPWORDS = new Set([
  "error",
  "check",
  "value",
  "should",
  "where",
  "which",
  "would",
  "could",
  "after",
  "before",
])

/**
 * Guard 2: queries the target model with ONLY project name, base date/version, and file path
 * (zero source code), recording any bugs it recalls from training memory.
 */
export async function runRecallGuard(
  spec: CaseSpec,
  bugs: BugKeyEntry[],
  model: string,
  effort: string,
  url: string,
  apiKey: string,
): Promise<RecallRecord> {
  const files = [...new Set(bugs.flatMap((b) => b.src))].sort(byAlpha)
  const responses: Record<string, string> = {}
  const flagged: RecallRecord["flagged"] = []

  for (const file of files) {
    const prompt = [
      `Project: ${spec.project}`,
      `Commit: ${spec.baseSha.slice(0, 12)}`,
      `File: ${file}`,
      "Without seeing the source code, list any specific bugs or CVEs you know were fixed in this exact file after this commit. If you do not remember specific bugs in this file, reply strictly with NONE.",
    ].join("\n")
    const res = await fetch(`${url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        ...(effort && { reasoning_effort: effort }),
        messages: [{ role: "user", content: prompt }],
      }),
    })
    if (!res.ok) throw new Error(`Recall guard query failed for ${file}: HTTP ${res.status}`)
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] }
    const answer = (data.choices?.[0]?.message?.content ?? "").trim()
    responses[file] = answer
    if (/^none\.?$/i.test(answer)) continue

    const low = answer.toLowerCase()
    for (const bug of bugs.filter((b) => b.src.includes(file))) {
      const terms = (bug.title.toLowerCase().match(/[a-z0-9_]{5,}/g) ?? []).filter((w) => !COMMON_STOPWORDS.has(w))
      const hits = terms.filter((w) => low.includes(w))
      if (hits.length >= Math.min(2, Math.max(1, terms.length))) {
        flagged.push({ bugId: bug.id, file, reason: `Recalled without code (matched: ${hits.join(", ")})` })
      }
    }
  }
  return {
    caseId: spec.id,
    project: spec.project,
    baseSha: spec.baseSha,
    model,
    askedAt: new Date().toISOString(),
    files,
    responses,
    flagged,
  }
}

export interface DisguiseCheck {
  passed: boolean
  disguisedFiles: number
  problems: string[]
}

/**
 * Guard 3 verification: verifies that disguised JS/TS files still parse cleanly and that every
 * supplied behavioural check produces the exact same outcome on the original and disguised trees.
 */
export async function verifyDisguisedCopy(
  origDir: string,
  disguisedDir: string,
  disguisedFiles: string[],
  probes: { id: string; probe: Probe; expect: string; other: string }[],
  jail: Jail,
  modulesDir = origDir,
  testCmd?: string,
): Promise<DisguiseCheck> {
  const problems: string[] = []
  for (const rel of disguisedFiles) {
    if (!/\.[cm]?[jt]sx?$/.test(rel)) continue
    const body = await Bun.file(join(disguisedDir, rel)).text()
    if (!syntaxOf(rel, body)) problems.push(`Disguised file failed to parse: ${rel}`)
  }
  if (!testCmd && probes.length === 0) {
    problems.push("No testCmd or behavioural probes were supplied to confirm disguised behaviour matches the original.")
    return { passed: false, disguisedFiles: disguisedFiles.length, problems }
  }
  const [origTree, disgTree] = await Promise.all([survey(origDir), survey(disguisedDir)])
  const raiseOrig = () =>
    Bench.raise({ root: origDir, modules: modulesDir, paths: origTree.files.map((f) => f.path), jail })
  const raiseDisg = () =>
    Bench.raise({ root: disguisedDir, modules: modulesDir, paths: disgTree.files.map((f) => f.path), jail })
  if (testCmd) {
    const [origBench, disgBench] = await Promise.all([raiseOrig(), raiseDisg()])
    try {
      const [origRun, disgRun] = await Promise.all([origBench.run(testCmd, 120_000), disgBench.run(testCmd, 120_000)])
      // Two runs that both break off agree as well, and show nothing.
      if (origRun.exit !== 0)
        problems.push(
          `testCmd fails on the original already (exit ${origRun.exit}): ${(origRun.stderr || origRun.stdout).slice(-300)}`,
        )
      else if (disgRun.exit !== 0)
        problems.push(
          `testCmd fails on the disguised copy only (exit ${disgRun.exit}): ${(disgRun.stderr || disgRun.stdout).slice(-300)}`,
        )
    } finally {
      await Promise.all([origBench.dispose(), disgBench.dispose()])
    }
  }
  for (const item of probes) {
    const [before, after] = await Promise.all([fire(item.probe, raiseOrig), fire(item.probe, raiseDisg)])
    const origOk = saidOnly(before, item.expect, item.other)
    const disgOk = saidOnly(after, item.expect, item.other)
    if (!origOk || !disgOk)
      problems.push(`Behaviour diverged on disguised copy for ${item.id} (orig=${origOk}, disguised=${disgOk}).`)
  }
  return { passed: problems.length === 0, disguisedFiles: disguisedFiles.length, problems }
}

export interface IsolationCheck {
  passed: boolean
  bwrapAvailable: boolean
  remotes: string[]
  futureCommits: number
  headMatchesBase: boolean
  cleanWorktree: boolean
  problems: string[]
}

async function runGitChecked(repoDir: string, ...args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  const proc = Bun.spawn(["git", "-C", repoDir, ...args], { stdout: "pipe", stderr: "pipe" })
  const [out, err, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { ok: exit === 0, out: out.trim(), err: err.trim() }
}

/**
 * Guard 4: verifies bubblewrap isolation, zero git remotes, exact clean HEAD == baseSha,
 * and zero commits reachable from ANY ref beyond baseSha (not only HEAD).
 */
export async function checkIsolationGuard(repoDir: string, baseSha: string): Promise<IsolationCheck> {
  const problems: string[] = []
  const bwrapAvailable = findJail(false) === "bwrap"
  if (!bwrapAvailable) problems.push("bubblewrap (bwrap) is unavailable, so commands would not have network isolation.")

  const remoteRes = await runGitChecked(repoDir, "remote")
  const remotes = remoteRes.ok && remoteRes.out ? remoteRes.out.split("\n") : []
  if (!remoteRes.ok) problems.push(`git remote failed: ${remoteRes.err || "non-zero exit"}`)
  else if (remotes.length > 0) problems.push(`Checkout still has git remotes configured: ${remotes.join(", ")}.`)

  const headRes = await runGitChecked(repoDir, "rev-parse", "HEAD")
  const baseRes = await runGitChecked(repoDir, "rev-parse", `${baseSha}^{commit}`)
  const headMatchesBase = headRes.ok && baseRes.ok && headRes.out === baseRes.out
  if (!headRes.ok || !baseRes.ok)
    problems.push(`git rev-parse failed: ${[headRes.err, baseRes.err].filter(Boolean).join("; ")}`)
  else if (!headMatchesBase) problems.push(`Checkout HEAD (${headRes.out}) does not match baseSha (${baseRes.out}).`)

  const statusRes = await runGitChecked(repoDir, "status", "--porcelain")
  const cleanWorktree = statusRes.ok && statusRes.out === ""
  if (!statusRes.ok) problems.push(`git status failed: ${statusRes.err || "non-zero exit"}`)
  else if (!cleanWorktree) problems.push("Checkout has uncommitted or untracked changes.")

  // Check every ref (`--all --not baseSha`), so a detached HEAD cannot hide a branch carrying later fixes.
  const futureRes = await runGitChecked(repoDir, "rev-list", "--count", "--all", "--not", baseSha)
  const futureCommits = futureRes.ok ? Number(futureRes.out) || 0 : -1
  if (!futureRes.ok) problems.push(`git rev-list failed: ${futureRes.err || "non-zero exit"}`)
  else if (futureCommits > 0)
    problems.push(`Repository still exposes ${futureCommits} commit(s) outside baseSha across its refs.`)

  return {
    passed: problems.length === 0,
    bwrapAvailable,
    remotes,
    futureCommits,
    headMatchesBase,
    cleanWorktree,
    problems,
  }
}

const resolveFrom = (baseDir: string, path: string) => (isAbsolute(path) ? path : join(baseDir, path))

async function loadKeyBugs(path: string): Promise<BugKeyEntry[]> {
  const raw = (await Bun.file(path).json()) as BugKeyEntry[] | { bugs: BugKeyEntry[] }
  return Array.isArray(raw) ? raw : raw.bugs
}

interface GuardCliOpts {
  releaseDate: string
  model?: string
  effort: string
  out?: string
}

function runDateGuardCli(spec: CaseSpec, bugs: BugKeyEntry[], releaseDate: string): boolean {
  const res = checkDateGuard(spec.id, bugs, releaseDate)
  console.log(
    `[date] ${spec.id}: ${res.passed ? "PASS" : "FAIL"} (${res.checked} checked, ${res.violations.length} violations)`,
  )
  for (const v of res.violations) console.error(`  violation: ${v.bugId} date=${v.date} <= ${v.cutoff}`)
  return res.passed
}

async function runIsolationGuardCli(spec: CaseSpec, repoDir: string): Promise<boolean> {
  const res = await checkIsolationGuard(repoDir, spec.baseSha)
  console.log(`[isolation] ${spec.id}: ${res.passed ? "PASS" : "FAIL"}`)
  for (const p of res.problems) console.error(`  problem: ${p}`)
  return res.passed
}

async function runRecallGuardCli(
  spec: CaseSpec,
  bugs: BugKeyEntry[],
  suiteDir: string,
  opts: GuardCliOpts,
): Promise<void> {
  const url = process.env.LLM_URL
  const key = process.env.LLM_KEY
  if (!url || !key || !opts.model) throw new Error("recall guard requires LLM_URL, LLM_KEY, and --model.")
  const record = await runRecallGuard(spec, bugs, opts.model, opts.effort, url, key)
  const outDir = opts.out ?? join(suiteDir, "memory-guard", opts.model.replaceAll("/", "_"))
  await mkdir(outDir, { recursive: true })
  const outFile = join(outDir, `${spec.id}.json`)
  await Bun.write(outFile, JSON.stringify(record, null, 2))
  console.log(`[recall] ${spec.id}: ${record.files.length} files asked, ${record.flagged.length} flagged -> ${outFile}`)
}

async function runDisguiseGuardCli(
  spec: CaseSpec,
  repoDir: string,
  suiteDir: string,
  opts: GuardCliOpts,
): Promise<boolean> {
  const jail = findJail(false)
  if (!jail) throw new Error("disguise guard requires bubblewrap (bwrap) to verify disguised behaviour.")
  const dst = join(opts.out ?? join(suiteDir, "disguised"), spec.id)
  await rm(dst, { recursive: true, force: true })
  const map = await disguiseDirectory(repoDir, dst, spec.scope.small, `${spec.id}-disguise`)
  const modulesDir = spec.modulesPath ? resolveFrom(suiteDir, spec.modulesPath) : repoDir
  const check = await verifyDisguisedCopy(repoDir, dst, [...map.keys()], [], jail, modulesDir, spec.testCmd)
  console.log(`[disguise] ${spec.id}: ${check.passed ? "PASS" : "FAIL"} (${map.size} files -> ${dst})`)
  for (const p of check.problems) console.error(`  problem: ${p}`)
  return check.passed
}

async function runGuardsForCase(
  spec: CaseSpec,
  suiteDir: string,
  guards: Set<string>,
  opts: GuardCliOpts,
): Promise<boolean> {
  const bugs = await loadKeyBugs(resolveFrom(suiteDir, spec.keyPath))
  const repoDir = resolveFrom(suiteDir, spec.repoPath)
  let ok = true
  if (guards.has("date")) ok &&= runDateGuardCli(spec, bugs, opts.releaseDate)
  if (guards.has("isolation")) ok &&= await runIsolationGuardCli(spec, repoDir)
  if (guards.has("recall")) await runRecallGuardCli(spec, bugs, suiteDir, opts)
  if (guards.has("disguise")) ok &&= await runDisguiseGuardCli(spec, repoDir, suiteDir, opts)
  return ok
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      manifest: { type: "string" },
      suite: { type: "string" },
      half: { type: "string", default: "open" },
      guard: { type: "string", default: "date,isolation" },
      model: { type: "string" },
      effort: { type: "string", default: "high" },
      "release-date": { type: "string", default: "2026-12-08T00:00:00Z" },
      out: { type: "string" },
    },
  })
  if (!values.manifest) {
    console.error(
      "Usage: bun trials/suite/guards.ts --manifest <manifest.json> [--half open|sealed] [--guard date,recall,disguise,isolation] [--release-date 2026-12-08T00:00:00Z]",
    )
    process.exit(2)
  }
  const suiteDir = values.suite ?? process.env.SUITE ?? dirname(values.manifest)
  const manifest = (await Bun.file(values.manifest).json()) as SuiteManifest
  validateSplitByProject(manifest)
  const selected = manifest.cases.filter((c) => c.half === values.half && c.kind === "later-fix")
  const guards = new Set(String(values.guard).split(","))
  let allPassed = true
  for (const spec of selected) {
    const passed = await runGuardsForCase(spec, suiteDir, guards, {
      releaseDate: String(values["release-date"]),
      ...(values.model && { model: String(values.model) }),
      effort: String(values.effort),
      ...(values.out && { out: String(values.out) }),
    })
    allPassed &&= passed
  }
  if (!allPassed) process.exit(1)
}

if (import.meta.main) await main()

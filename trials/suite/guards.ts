// Contamination and model-memory guards for the evaluation suite (#12).
//
// Four guards, cheapest first:
//   1. Date: every bug fix strictly postdates the model's release date.
//   2. Ask without code: ask the model which bugs it knows from project + version + file name alone.
//   3. Disguised copy: rename internal symbols & strip comments, verifying behaviour stays identical.
//   4. Isolation: bubblewrap unshares network, git has no remotes, and no commits exist past baseSha.
import { mkdir } from "node:fs/promises"
import { dirname, isAbsolute, join } from "node:path"
import { parseArgs } from "node:util"
import { findJail } from "../../src/core/bench.ts"
import { disguiseDirectory } from "./disguise.ts"
import { type BugKeyEntry, type CaseSpec, type SuiteManifest, validateSplitByProject } from "./schema.ts"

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
  const files = [...new Set(bugs.flatMap((b) => b.src))].sort()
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

    // Conservative lexical pre-screen: any non-NONE answer mentioning distinctive tokens of a bug title flags it for exclusion/review.
    const low = answer.toLowerCase()
    for (const bug of bugs.filter((b) => b.src.includes(file))) {
      const terms = (bug.title.toLowerCase().match(/[a-z0-9_]{5,}/g) ?? []).filter(
        (w) =>
          !["error", "check", "value", "should", "where", "which", "would", "could", "after", "before"].includes(w),
      )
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

export interface IsolationCheck {
  passed: boolean
  bwrapAvailable: boolean
  remotes: string[]
  futureCommits: number
  problems: string[]
}

/** Guard 4: verifies sandbox network isolation, stripped remotes, and no post-base commits in a checkout. */
export async function checkIsolationGuard(repoDir: string, baseSha: string): Promise<IsolationCheck> {
  const problems: string[] = []
  const bwrapAvailable = findJail(false) === "bwrap"
  if (!bwrapAvailable) problems.push("bubblewrap (bwrap) is unavailable, so commands would not have network isolation.")

  const runGit = async (...args: string[]) => {
    const proc = Bun.spawn(["git", "-C", repoDir, ...args], { stdout: "pipe", stderr: "pipe" })
    const [out, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    return { out: out.trim(), exit }
  }

  const remoteRes = await runGit("remote")
  const remotes = remoteRes.exit === 0 && remoteRes.out ? remoteRes.out.split("\n") : []
  if (remotes.length > 0) problems.push(`Checkout still has git remotes configured: ${remotes.join(", ")}.`)

  const futureRes = await runGit("rev-list", "--count", `${baseSha}..HEAD`)
  const futureCommits = futureRes.exit === 0 ? Number(futureRes.out) || 0 : 0
  if (futureCommits > 0) problems.push(`Checkout contains ${futureCommits} commit(s) after baseSha ${baseSha}.`)

  return { passed: problems.length === 0, bwrapAvailable, remotes, futureCommits, problems }
}

const resolveFrom = (baseDir: string, path: string) => (isAbsolute(path) ? path : join(baseDir, path))

async function loadKeyBugs(path: string): Promise<BugKeyEntry[]> {
  const raw = (await Bun.file(path).json()) as BugKeyEntry[] | { bugs: BugKeyEntry[] }
  return Array.isArray(raw) ? raw : raw.bugs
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
  let failed = false

  for (const spec of selected) {
    const keyPath = resolveFrom(suiteDir, spec.keyPath)
    const repoDir = resolveFrom(suiteDir, spec.repoPath)
    const bugs = await loadKeyBugs(keyPath)

    if (guards.has("date")) {
      const res = checkDateGuard(spec.id, bugs, String(values["release-date"]))
      console.log(
        `[date] ${spec.id}: ${res.passed ? "PASS" : "FAIL"} (${res.checked} checked, ${res.violations.length} violations)`,
      )
      if (!res.passed) {
        failed = true
        for (const v of res.violations) console.error(`  violation: ${v.bugId} date=${v.date} <= ${v.cutoff}`)
      }
    }

    if (guards.has("isolation")) {
      const res = await checkIsolationGuard(repoDir, spec.baseSha)
      console.log(`[isolation] ${spec.id}: ${res.passed ? "PASS" : "FAIL"}`)
      if (!res.passed) {
        failed = true
        for (const p of res.problems) console.error(`  problem: ${p}`)
      }
    }

    if (guards.has("recall")) {
      const url = process.env.LLM_URL
      const key = process.env.LLM_KEY
      if (!url || !key || !values.model) throw new Error("recall guard requires LLM_URL, LLM_KEY, and --model.")
      const record = await runRecallGuard(spec, bugs, String(values.model), String(values.effort), url, key)
      const outDir = values.out ?? join(suiteDir, "memory-guard", String(values.model).replaceAll("/", "_"))
      await mkdir(outDir, { recursive: true })
      const outFile = join(outDir, `${spec.id}.json`)
      await Bun.write(outFile, JSON.stringify(record, null, 2))
      console.log(
        `[recall] ${spec.id}: ${record.files.length} files asked, ${record.flagged.length} flagged -> ${outFile}`,
      )
    }

    if (guards.has("disguise")) {
      const dst = join(values.out ?? join(suiteDir, "disguised"), spec.id)
      const map = await disguiseDirectory(repoDir, dst, spec.scope.small, `${spec.id}-disguise`)
      console.log(`[disguise] ${spec.id}: disguised ${map.size} files -> ${dst}`)
    }
  }
  if (failed) process.exit(1)
}

if (import.meta.main) await main()

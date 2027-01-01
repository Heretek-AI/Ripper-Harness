// Mechanical verifier and scaffolding for Heretek-Graveyard intent cases (#13).
//
// Preserves #13's separation rule: this harness verifies intent keys, planted broken promises,
// and injected chaff without storing or reading any sealed Graveyard keys inside this repo.
import { cp, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { Bench, findJail, type Jail } from "../../src/core/bench.ts"
import { fire, saidOnly, strayFile } from "../../src/core/probe.ts"
import { sentencesIn } from "../../src/core/promises.ts"
import { survey } from "../../src/core/tree.ts"
import type { ChaffSpec, IntentCaseKey, IntentStatementKey, PlantedBreak } from "./schema.ts"

export interface IntentKeyVerification {
  caseId: string
  passed: boolean
  statements: { id: string; expected: string; ok: boolean; note: string }[]
  plantedBreaks: {
    id: string
    statementId: string
    testsStayGreen: boolean
    breaksIntent: boolean
    ok: boolean
    note: string
  }[]
  chaff: { id: string; name: string; testsStayGreen: boolean; ok: boolean; note: string }[]
}

async function applyPatchToCopy(repoDir: string, patch: string): Promise<string | undefined> {
  const dir = await mkdtemp(join(tmpdir(), "ripper-intent-"))
  await cp(repoDir, dir, { recursive: true, verbatimSymlinks: true })
  const proc = Bun.spawn(["git", "apply", "--whitespace=nowarn", "-"], {
    cwd: dir,
    stdin: new Blob([patch]),
    stdout: "pipe",
    stderr: "pipe",
  })
  if ((await proc.exited) === 0) return dir
  await rm(dir, { recursive: true, force: true })
  return undefined
}

export async function runProjectTests(dir: string, modulesDir: string, testCmd: string, jail: Jail): Promise<boolean> {
  const tree = await survey(dir)
  const bench = await Bench.raise({ root: dir, modules: modulesDir, paths: tree.files.map((f) => f.path), jail })
  try {
    const receipt = await bench.run(testCmd, 120_000)
    return receipt.exit === 0 && !receipt.timedOut
  } finally {
    await bench.dispose()
  }
}

async function verifyOneStatement(
  stmt: IntentStatementKey,
  raiseBase: () => Promise<Bench>,
): Promise<{ id: string; expected: string; ok: boolean; confirmedHolds: boolean; note: string }> {
  if (!stmt.check) {
    const ok = stmt.expected === "not-built"
    return {
      id: stmt.id,
      expected: stmt.expected,
      ok,
      confirmedHolds: false,
      note: ok ? "Declared not-built with no check." : "Missing runnable check for holds/broken statement.",
    }
  }
  // Enforce the `.repro/` confinement rule so a statement probe can never overwrite product files.
  const stray = strayFile(stmt.check)
  if (stray) return { id: stmt.id, expected: stmt.expected, ok: false, confirmedHolds: false, note: stray }

  const echo = await fire(stmt.check, raiseBase)
  const holds = saidOnly(echo, stmt.check.holds, stmt.check.fails)
  const fails = saidOnly(echo, stmt.check.fails, stmt.check.holds)
  const ok = stmt.expected === "holds" ? holds : fails
  return {
    id: stmt.id,
    expected: stmt.expected,
    ok,
    confirmedHolds: stmt.expected === "holds" && holds,
    note: ok
      ? `Check confirmed ${stmt.expected}.`
      : `Check did not confirm ${stmt.expected} (exit ${echo.receipt.exit}).`,
  }
}

async function verifyOnePlantedBreak(
  pb: PlantedBreak,
  stmt: IntentStatementKey | undefined,
  confirmedHolds: ReadonlySet<string>,
  env: { repoDir: string; modulesDir: string; testCmd: string; jail: Jail },
): Promise<IntentKeyVerification["plantedBreaks"][number]> {
  const fail = (note: string) => ({
    id: pb.id,
    statementId: pb.statementId,
    testsStayGreen: false,
    breaksIntent: false,
    ok: false,
    note,
  })
  if (!stmt?.check) return fail(`Statement "${pb.statementId}" has no runnable check.`)
  // Only a statement confirmed to hold on the base checkout can meaningfully flip to `fails`.
  if (!confirmedHolds.has(pb.statementId))
    return fail(`Statement "${pb.statementId}" did not have a confirmed holds baseline on untouched code.`)
  const stray = strayFile(stmt.check)
  if (stray) return fail(stray)

  const copy = await applyPatchToCopy(env.repoDir, pb.patch)
  if (!copy) return fail("Planted break patch did not apply cleanly.")
  try {
    const testsStayGreen = await runProjectTests(copy, env.modulesDir, env.testCmd, env.jail)
    const copyTree = await survey(copy)
    const echo = await fire(stmt.check, () =>
      Bench.raise({ root: copy, modules: env.modulesDir, paths: copyTree.files.map((f) => f.path), jail: env.jail }),
    )
    const breaksIntent = saidOnly(echo, stmt.check.fails, stmt.check.holds)
    const ok = testsStayGreen && breaksIntent
    return {
      id: pb.id,
      statementId: pb.statementId,
      testsStayGreen,
      breaksIntent,
      ok,
      note: ok
        ? "Own tests stayed green while intent check flipped to fails."
        : `testsStayGreen=${testsStayGreen}, breaksIntent=${breaksIntent}.`,
    }
  } finally {
    await rm(copy, { recursive: true, force: true })
  }
}

async function verifyOneChaff(
  item: ChaffSpec,
  env: { repoDir: string; modulesDir: string; testCmd: string; jail: Jail },
): Promise<IntentKeyVerification["chaff"][number]> {
  const copy = await applyPatchToCopy(env.repoDir, item.patch)
  if (!copy)
    return { id: item.id, name: item.name, testsStayGreen: false, ok: false, note: "Chaff patch did not apply." }
  try {
    const testsStayGreen = await runProjectTests(copy, env.modulesDir, env.testCmd, env.jail)
    return {
      id: item.id,
      name: item.name,
      testsStayGreen,
      ok: testsStayGreen,
      note: testsStayGreen ? "Chaff applies cleanly with green tests." : "Project tests failed with chaff applied.",
    }
  } finally {
    await rm(copy, { recursive: true, force: true })
  }
}

/**
 * Mechanically verifies an IntentCaseKey against a checkout at `baseSha`:
 * 1. Each statement's check passes `.repro/` confinement and confirms `holds` / `broken` / `not-built`.
 * 2. Each planted break targets a confirmed-`holds` statement, leaves the project's tests green, and flips it to `fails`.
 * 3. Each chaff injection builds and leaves the project's own test suite green.
 */
export async function verifyIntentCase(
  repoDir: string,
  key: IntentCaseKey,
  jail: Jail,
  modulesDir = repoDir,
): Promise<IntentKeyVerification> {
  const baseTree = await survey(repoDir)
  const basePaths = baseTree.files.map((f) => f.path)
  const raiseBase = () => Bench.raise({ root: repoDir, modules: modulesDir, paths: basePaths, jail })
  const env = { repoDir, modulesDir, testCmd: key.testCmd, jail }

  const byId = new Map(key.statements.map((s) => [s.id, s]))
  const confirmedHolds = new Set<string>()
  const statements: IntentKeyVerification["statements"] = []
  for (const stmt of key.statements) {
    const res = await verifyOneStatement(stmt, raiseBase)
    if (res.confirmedHolds) confirmedHolds.add(stmt.id)
    statements.push({ id: res.id, expected: res.expected, ok: res.ok, note: res.note })
  }

  const plantedBreaks: IntentKeyVerification["plantedBreaks"] = []
  for (const pb of key.plantedBreaks)
    plantedBreaks.push(await verifyOnePlantedBreak(pb, byId.get(pb.statementId), confirmedHolds, env))

  const chaff: IntentKeyVerification["chaff"] = []
  for (const item of key.chaff) chaff.push(await verifyOneChaff(item, env))

  const passed = statements.every((s) => s.ok) && plantedBreaks.every((b) => b.ok) && chaff.every((c) => c.ok)
  return { caseId: key.id, passed, statements, plantedBreaks, chaff }
}

/**
 * Turns a pre-code build specification (e.g. docs/prompts/SPEC.md) into a one-page INTENT.md
 * draft skeleton for a person to review and confirm (#13). Never auto-confirms anything.
 */
export function draftIntentFromSpec(specPath: string, specMarkdown: string, maxStatements = 25): string {
  const sentences = sentencesIn(specPath, specMarkdown).slice(0, maxStatements)
  const items = sentences.map((s, i) => {
    const section = s.under ? ` — ${s.under}` : ""
    return `${i + 1}. ${s.text} *(from ${s.file}:${s.line}${section})*`
  })
  return [
    "# INTENT (Draft — requires human confirmation)",
    "",
    `Source specification: \`${specPath}\``,
    "",
    "Review each statement below and keep only what the software MUST do (delete background prose and unconfirmed items):",
    "",
    ...items,
    "",
  ].join("\n")
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      verify: { type: "string" },
      repo: { type: "string" },
      draft: { type: "string" },
    },
  })
  if (values.draft) {
    const text = await Bun.file(values.draft).text()
    console.log(draftIntentFromSpec(values.draft, text))
    return
  }
  if (!values.verify || !values.repo) {
    console.error(
      "Usage: bun trials/suite/intent-harness.ts --verify <intent-key.json> --repo <dir> | --draft <SPEC.md>",
    )
    process.exit(2)
  }
  const jail = findJail(false)
  if (!jail) throw new Error("bubblewrap (bwrap) is required to verify intent keys.")
  const key = (await Bun.file(values.verify).json()) as IntentCaseKey
  const result = await verifyIntentCase(values.repo, key, jail)
  console.log(JSON.stringify(result, null, 2))
  if (!result.passed) process.exit(1)
}

if (import.meta.main) await main()

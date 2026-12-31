// Mechanical verifier and scaffolding for Heretek-Graveyard intent cases (#13).
//
// Preserves #13's separation rule: this harness verifies intent keys, planted broken promises,
// and injected chaff without storing or reading any sealed Graveyard keys inside this repo.
import { cp, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { Bench, findJail, type Jail } from "../../src/core/bench.ts"
import { fire, saidOnly } from "../../src/core/probe.ts"
import { sentencesIn } from "../../src/core/promises.ts"
import { survey } from "../../src/core/tree.ts"
import type { IntentCaseKey } from "./schema.ts"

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
  await cp(repoDir, dir, { recursive: true })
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

async function runProjectTests(dir: string, modulesDir: string, testCmd: string, jail: Jail): Promise<boolean> {
  const tree = await survey(dir)
  const bench = await Bench.raise({ root: dir, modules: modulesDir, paths: tree.files.map((f) => f.path), jail })
  try {
    const receipt = await bench.run(testCmd, 120_000)
    return receipt.exit === 0 && !receipt.timedOut
  } finally {
    await bench.dispose()
  }
}

/**
 * Mechanically verifies an IntentCaseKey against a checkout at `baseSha`:
 * 1. Each statement's check confirms its declared `holds` / `broken` / `not-built` truth.
 * 2. Each planted break leaves the project's own test suite green while flipping the statement's check to `fails`.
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

  const statements: IntentKeyVerification["statements"] = []
  const byId = new Map(key.statements.map((s) => [s.id, s]))

  for (const stmt of key.statements) {
    if (!stmt.check) {
      const ok = stmt.expected === "not-built"
      statements.push({
        id: stmt.id,
        expected: stmt.expected,
        ok,
        note: ok ? "Declared not-built with no check." : "Missing runnable check for holds/broken statement.",
      })
      continue
    }
    const echo = await fire(stmt.check, raiseBase)
    const holds = saidOnly(echo, stmt.check.holds, stmt.check.fails)
    const fails = saidOnly(echo, stmt.check.fails, stmt.check.holds)
    const ok = stmt.expected === "holds" ? holds : fails
    statements.push({
      id: stmt.id,
      expected: stmt.expected,
      ok,
      note: ok
        ? `Check confirmed ${stmt.expected}.`
        : `Check did not confirm ${stmt.expected} (exit ${echo.receipt.exit}).`,
    })
  }

  const plantedBreaks: IntentKeyVerification["plantedBreaks"] = []
  for (const pb of key.plantedBreaks) {
    const stmt = byId.get(pb.statementId)
    if (!stmt?.check) {
      plantedBreaks.push({
        id: pb.id,
        statementId: pb.statementId,
        testsStayGreen: false,
        breaksIntent: false,
        ok: false,
        note: `Statement "${pb.statementId}" has no runnable check.`,
      })
      continue
    }
    const copy = await applyPatchToCopy(repoDir, pb.patch)
    if (!copy) {
      plantedBreaks.push({
        id: pb.id,
        statementId: pb.statementId,
        testsStayGreen: false,
        breaksIntent: false,
        ok: false,
        note: "Planted break patch did not apply cleanly.",
      })
      continue
    }
    try {
      const testsStayGreen = await runProjectTests(copy, modulesDir, key.testCmd, jail)
      const copyTree = await survey(copy)
      const echo = await fire(stmt.check, () =>
        Bench.raise({ root: copy, modules: modulesDir, paths: copyTree.files.map((f) => f.path), jail }),
      )
      const breaksIntent = saidOnly(echo, stmt.check.fails, stmt.check.holds)
      const ok = testsStayGreen && breaksIntent
      plantedBreaks.push({
        id: pb.id,
        statementId: pb.statementId,
        testsStayGreen,
        breaksIntent,
        ok,
        note: ok
          ? "Own tests stayed green while intent check flipped to fails."
          : `testsStayGreen=${testsStayGreen}, breaksIntent=${breaksIntent}.`,
      })
    } finally {
      await rm(copy, { recursive: true, force: true })
    }
  }

  const chaff: IntentKeyVerification["chaff"] = []
  for (const item of key.chaff) {
    const copy = await applyPatchToCopy(repoDir, item.patch)
    if (!copy) {
      chaff.push({ id: item.id, name: item.name, testsStayGreen: false, ok: false, note: "Chaff patch did not apply." })
      continue
    }
    try {
      const testsStayGreen = await runProjectTests(copy, modulesDir, key.testCmd, jail)
      chaff.push({
        id: item.id,
        name: item.name,
        testsStayGreen,
        ok: testsStayGreen,
        note: testsStayGreen ? "Chaff applies cleanly with green tests." : "Project tests failed with chaff applied.",
      })
    } finally {
      await rm(copy, { recursive: true, force: true })
    }
  }

  const passed = statements.every((s) => s.ok) && plantedBreaks.every((b) => b.ok) && chaff.every((c) => c.ok)
  return { caseId: key.id, passed, statements, plantedBreaks, chaff }
}

/**
 * Turns a pre-code build specification (e.g. docs/prompts/SPEC.md) into a one-page INTENT.md
 * draft skeleton for a person to review and confirm (#13). Never auto-confirms anything.
 */
export function draftIntentFromSpec(specPath: string, specMarkdown: string, maxStatements = 25): string {
  const sentences = sentencesIn(specPath, specMarkdown)
  const kept = sentences.slice(0, maxStatements)
  const lines = [
    "# INTENT (Draft — requires human confirmation)",
    "",
    `Source specification: \`${specPath}\``,
    "",
    "Review each statement below and keep only what the software MUST do (delete background prose and unconfirmed items):",
    "",
    ...kept.map((s, i) => `${i + 1}. ${s.text} *(from ${s.file}:${s.line}${s.under ? ` — ${s.under}` : ""})*`),
    "",
  ]
  return lines.join("\n")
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

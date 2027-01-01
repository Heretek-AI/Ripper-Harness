// Turns a verified intent key into a case that run.ts can run (#13).
//
//   bun trials/suite/plant.ts --key <intent-key.json> --repo <clean clone> --intent <INTENT.md> --suite $SUITE --scope src
//
// The checkout gets INTENT.md, every planted break and the chaff, all in one commit without any
// history, so neither `git log` nor `git diff` gives them away. The key that run.ts grades with
// holds one bug per planted break, whose real fix is that break taken back, and one bug without a
// fix for every statement that was broken from the start. Everything is written below $SUITE only.
import { existsSync } from "node:fs"
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { parseArgs } from "node:util"
import { assertWithin, confineToRoots, safeSegment } from "./paths.ts"
import type { BugKeyEntry, IntentCaseKey } from "./schema.ts"

async function git(cwd: string, args: string[], input = ""): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" })
  const [out, err, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exit !== 0) throw new Error(`git ${args[0]} failed in ${cwd}: ${err.trim()}`)
  return out
}

const filesOf = (patch: string) => [...patch.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((match) => match[1]!)

/** Swaps the two sides of a patch by letting git take it back on a copy of the planted files. */
async function takenBack(repoDir: string, patch: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ripper-plant-"))
  try {
    await cp(repoDir, dir, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (from) => !["node_modules", ".venv"].includes(basename(from)),
    })
    await git(dir, ["apply", "--reverse", "--whitespace=nowarn", "-"], patch)
    return await git(dir, ["diff", "--no-ext-diff"])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Builds the planted checkout in `target` and returns its commit with the key to grade it. */
export async function plantCase(
  key: IntentCaseKey,
  repoDir: string,
  intent: string,
  target: string,
): Promise<{ baseSha: string; bugs: BugKeyEntry[] }> {
  if (existsSync(target)) throw new Error(`${target} is there already. Remove it first if it may be replaced.`)
  const sources = new Map(key.statements.map((statement) => [statement.id, statement]))
  // Packages link to each other. Resolved links would lead out of the checkout, where no auditor can follow.
  await cp(repoDir, target, { recursive: true, verbatimSymlinks: true, filter: (from) => basename(from) !== ".git" })
  await git(target, ["init", "--quiet", "--initial-branch=main"])
  for (const { patch } of [...key.plantedBreaks, ...key.chaff])
    await git(target, ["apply", "--whitespace=nowarn", "-"], patch)
  await Bun.write(join(target, "INTENT.md"), intent)
  await git(target, ["add", "--all"])
  await git(target, ["-c", "user.name=suite", "-c", "user.email=suite@invalid", "commit", "--quiet", "-m", key.repo])
  const baseSha = (await git(target, ["rev-parse", "HEAD"])).trim()

  const date = new Date().toISOString()
  const planted: BugKeyEntry[] = []
  for (const { id, statementId, patch, note } of key.plantedBreaks)
    planted.push({
      id,
      date,
      title: `${note}\nThe broken promise: ${sources.get(statementId)?.text ?? ""}`,
      src: filesOf(patch),
      fixDiff: await takenBack(target, patch),
    })
  const broken = key.statements
    .filter(({ expected }) => expected === "broken")
    .map(({ id, text, quote, src }) => ({ id, date, title: `${quote}\nThe broken promise: ${text}`, src: src ?? [] }))
  return { baseSha, bugs: [...planted, ...broken] }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      key: { type: "string" },
      repo: { type: "string" },
      intent: { type: "string" },
      suite: { type: "string", default: process.env.SUITE ?? "" },
      scope: { type: "string", multiple: true, default: [] },
      half: { type: "string", default: "open" },
    },
  })
  if (!values.key || !values.repo || !values.intent || !values.suite || values.scope.length === 0) {
    console.error(
      "Usage: bun trials/suite/plant.ts --key <intent-key.json> --repo <dir> --intent <INTENT.md> --suite <dir> --scope <path>... [--half open|sealed]",
    )
    process.exit(2)
  }
  const suite = confineToRoots(values.suite, "--suite")
  const key = (await Bun.file(confineToRoots(values.key, "--key")).json()) as IntentCaseKey
  const id = safeSegment(key.id, "case id")
  const { baseSha, bugs } = await plantCase(
    key,
    confineToRoots(values.repo, "--repo"),
    await Bun.file(confineToRoots(values.intent, "--intent")).text(),
    assertWithin(suite, join("checkouts", id), "checkout"),
  )
  const keyDir = assertWithin(suite, join("keys", id), "key folder")
  await mkdir(keyDir, { recursive: true })
  await Bun.write(join(keyDir, "key.json"), JSON.stringify({ project: key.repo, baseSha, bugs }, null, 2))
  const scopes = { id, project: key.repo, kind: "intent", half: values.half, baseSha, confirmed: bugs.length }
  await Bun.write(
    join(keyDir, "scopes.json"),
    JSON.stringify({ ...scopes, small: values.scope, full: values.scope }, null, 2),
  )
  console.log(`${id}: ${bugs.length} broken promises at ${baseSha.slice(0, 12)}`)
}

if (import.meta.main) await main()

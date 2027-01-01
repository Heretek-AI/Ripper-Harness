import { afterAll, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { $ } from "bun"
import { findJail } from "../src/core/bench.ts"
import type { Finding } from "../src/flow/events.ts"
import { disguiseDirectory, disguiseSource } from "../trials/suite/disguise.ts"
import { oneSlotEach } from "../trials/suite/grade.ts"
import { plantCase } from "../trials/suite/plant.ts"
import { answered, runOnce, survivingTheirFix } from "../trials/suite/run.ts"
import { type BugKeyEntry, bugsInScope, type IntentCaseKey, type RunGrade } from "../trials/suite/schema.ts"

const home = await mkdtemp(join(tmpdir(), "ripper-suite-"))
afterAll(() => rm(home, { recursive: true, force: true }))

const finding = (id: string, file: string, line: number) =>
  ({ id, role: "r", by: "b", state: "proven", accusation: { file, lines: [line, line] } }) as unknown as Finding
const bug = (id: string, src: string[], fixDiff?: string): BugKeyEntry => ({
  id,
  date: "2026-12-20T00:00:00Z",
  title: id,
  src,
  ...(fixDiff && { fixDiff }),
})

test("a place with many proofs takes one slot, and its other proofs come after every other place", () => {
  const crowded = [finding("a1", "a.ts", 1), finding("a2", "a.ts", 3), finding("a3", "a.ts", 5)]
  const all = [...crowded, finding("b", "b.ts", 1)]
  expect(oneSlotEach(all, all).map((f) => f.id)).toEqual(["a1", "b", "a2", "a3"])
})

test("only bugs whose fix touches the audited scope count, and a name that merely starts alike does not", () => {
  const key = [bug("in", ["src/router/a.ts"]), bug("beside", ["src/router-old/a.ts"]), bug("out", ["lib/a.ts"])]
  expect(bugsInScope(key, ["src/router/"]).map((b) => b.id)).toEqual(["in"])
  expect(bugsInScope(key, [])).toHaveLength(3)
})

test("a finding that names a known bug but fires on after its fix is counted", () => {
  const key = [bug("one", ["a.ts"], "diff"), bug("two", ["a.ts"])]
  const grade = {
    ranked: ["x", "y", "z"],
    silencedBy: { x: ["one"] },
    firesAfter: { y: ["one"] },
  } as unknown as RunGrade
  const seen = (index: number, id: string) => ({
    id: String(index),
    run: "r",
    index,
    text: "",
    asked: "",
    rulings: [{ [id]: "whole" as const }, { [id]: "whole" as const }],
  })
  // x is silenced, y fires on, and z did neither: there was no fix to try, or it crashed.
  expect(survivingTheirFix([seen(0, "one"), seen(1, "one"), seen(2, "two")], grade, key)).toBe(1)
})

test("a planted case shows no trace of what was planted, and its key takes each break back", async () => {
  const repo = join(home, "repo")
  await Bun.write(join(repo, "a.ts"), "export const limit = 60\nexport const other = 1\n")
  await $`git init -q && git add -A && git -c user.name=a -c user.email=a@b.c commit -qm first`.cwd(repo).quiet()
  const patch = `--- a/a.ts
+++ b/a.ts
@@ -1,2 +1,2 @@
-export const limit = 60
+export const limit = 600
 export const other = 1
`
  const key = {
    id: "case",
    repo: "demo",
    statements: [
      { id: "s", text: "It waits 60 seconds.", quote: "", expected: "holds" },
      { id: "n", text: "Other is 2.", quote: "Other is 1", expected: "broken", src: ["a.ts"] },
    ],
    plantedBreaks: [{ id: "p", statementId: "s", patch, note: "It waits 600 seconds" }],
    chaff: [],
    testCmd: "true",
  } as unknown as IntentCaseKey
  const target = join(home, "case")
  const { baseSha, bugs } = await plantCase(key, repo, "# Intent\n", target, findJail(true)!)

  expect(await Bun.file(join(target, "a.ts")).text()).toContain("limit = 600")
  expect((await $`git -C ${target} log --all --format=%H%s`.text()).trim()).toBe(`${baseSha}demo`)
  expect(await $`git -C ${target} status --porcelain`.text()).toBe("")
  expect(bugs.map((b) => b.id)).toEqual(["p", "n"])
  expect(bugs[1]?.fixDiff).toBeUndefined()
  await $`git -C ${target} apply - < ${new Blob([bugs[0]!.fixDiff!])}`.quiet()
  expect(await Bun.file(join(target, "a.ts")).text()).toContain("limit = 60\n")
})

test("a run in which the model answered nothing is no result", () => {
  expect(answered("00001\tid\t401\t482\n00002\tid\t429\t20\n")).toBe(false)
  expect(answered("00001\tid\t429\t482\n00002\tid\t200\t20\n")).toBe(true)
  expect(answered("00001\tid\treplay\t0\n")).toBe(true)
  expect(answered("")).toBe(false)
})

test("a disguise leaves alone what it can not follow: names of built-ins and names other Python files import", async () => {
  const script =
    'function helper() { return "a" }\nexport const toString = (value: string) => value.toString() + helper()\n'
  expect(disguiseSource("a.ts", script, "s").text).not.toContain("native code")

  const from = join(home, "python")
  await Bun.write(
    join(from, "pkg/a.py"),
    "def _used_elsewhere():\n    return 1\n\ndef _own():\n    return 2\n\nX = _own()\n",
  )
  await Bun.write(join(from, "b.py"), "from pkg.a import _used_elsewhere\n")
  await disguiseDirectory(from, join(home, "disguised"), ["pkg"], "s")
  const text = await Bun.file(join(home, "disguised/pkg/a.py")).text()
  expect(text).toContain("def _used_elsewhere")
  expect(text).not.toContain("_own")
})

test("a finished run is kept for its own setup only, and an interrupted one is repeated", async () => {
  const dir = join(home, "run")
  let starts = 0
  const start = (exit: number) => async () => {
    starts++
    await Bun.write(join(dir, "tap/ledger.tsv"), "1\tid\t200\n")
    await Bun.write(join(dir, "exit"), `${exit}\n`)
  }
  await expect(runOnce(dir, { model: "a" })).rejects.toThrow("no finished run")
  await expect(runOnce(dir, { model: "a" }, start(143))).rejects.toThrow("interrupted")
  await runOnce(dir, { model: "a" }, start(124))
  await runOnce(dir, { model: "a" }, start(0))
  expect(starts).toBe(2)
  await expect(runOnce(dir, { model: "b" }, start(0))).rejects.toThrow("another setup")
})

test("a planted deletion keeps its file, and its fix brings the file back", async () => {
  const repo = join(home, "gone")
  await Bun.write(join(repo, "a.ts"), "export const a = 1\n")
  await Bun.write(join(repo, "vendor/b.ts"), "export const b = 1\n")
  await $`git init -q && git add -A && git -c user.name=a -c user.email=a@b.c commit -qm first`.cwd(repo).quiet()
  const patch = await $`git rm -q a.ts && git diff --cached && git reset -q --hard`.cwd(repo).text()
  const key = (testCmd: string) =>
    ({
      id: "gone",
      repo: "demo",
      statements: [{ id: "s", text: "There is an a.", quote: "", expected: "holds" }],
      plantedBreaks: [{ id: "p", statementId: "s", patch, note: "gone" }],
      chaff: [],
      testCmd,
    }) as unknown as IntentCaseKey
  const jail = findJail(true)!
  const { bugs } = await plantCase(key("test -f vendor/b.ts"), repo, "", join(home, "gone-case"), jail)
  expect(bugs[0]?.src).toEqual(["a.ts"])
  expect(bugs[0]?.fixDiff).toContain("+export const a = 1")
  await expect(plantCase(key("test -f a.ts"), repo, "", join(home, "red-case"), jail)).rejects.toThrow("own tests fail")
})

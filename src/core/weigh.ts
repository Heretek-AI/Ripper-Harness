// Puts the tests on trial.
//
// A test is worth keeping if some plausible defect makes it fail. Each test
// file is run against defects planted in the code it imports. One that notices
// none is dead weight: green when the code is right and green when it is not.
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { Bench, inBatches, type Jail } from "./bench.ts"
import { importsOf } from "./lots.ts"
import { type Defect, defectsIn, shuffled } from "./mutate.ts"
import { pathsOf, type Tree } from "./tree.ts"

export type Weight = "load-bearing" | "shadowed" | "dead-weight" | "unweighed" | "failing"

export interface Weighed {
  test: string
  weight: Weight
  caught: number
  tried: number
  /** Why, in words a person can act on. */
  note: string
  lines: number
}

/** Routers name files after what they match, so (group)/[id].test.ts is an ordinary path. */
const quoted = (path: string) => (/^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`)

/** The command that runs one test file, or undefined when the runner cannot be told. */
export async function testCommand(tree: Tree, override?: string): Promise<((file: string) => string) | undefined> {
  if (override) return (file) => override.replaceAll("{file}", quoted(file))
  const manifest = await Bun.file(join(tree.root, "package.json"))
    .json()
    .catch(() => undefined)
  const script = String(manifest?.scripts?.test ?? "")
  const uses = (name: string) => script.includes(name) || manifest?.devDependencies?.[name] !== undefined
  if (uses("vitest")) return (file) => `npx vitest run ${quoted(file)}`
  if (uses("jest")) return (file) => `npx jest --runTestsByPath ${quoted(file)}`
  if (/node\b.*--test/.test(script)) return (file) => `node --test ${quoted(file)}`
  if (manifest && Bun.which("bun")) return (file) => `bun test ${quoted(`./${file}`)}`
  if (tree.files.some((f) => /(^|\/)test_[^/]+\.py$|_test\.py$/.test(f.path)))
    return (file) => `python3 -m pytest -q -x ${quoted(file)}`
  if (tree.files.some((f) => f.path === "go.mod"))
    return (file) => `go test ${quoted(`./${file.slice(0, Math.max(0, file.lastIndexOf("/")))}`)}`
  return undefined
}

/** Fewer planted defects than this prove nothing about a test. */
const FAIR_TRIAL = 3

/** Name of the function or class a defect sits in: the nearest declaration above it. */
function enclosing({ text, line }: Defect): string {
  const lines = text.split("\n")
  for (let n = line - 1; n >= 0; n--) {
    const name =
      /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|class|def|func|fn|pub fn|const|let)\s+(?:\([^)]*\)\s*)?([A-Za-z_$][\w$]{2,})/.exec(
        lines[n]!,
      )
    if (name && (n < line - 1 || /=>|function|\{/.test(lines[n]!)) && !/^\s+(const|let)\b/.test(lines[n]!))
      return name[1]!
  }
  return ""
}

export interface WeighOptions {
  jail: Jail | undefined
  modules?: string
  command: (file: string) => string
  defects?: number
  parallel?: number
  scope?: string[]
  onResult?: (result: Weighed, done: number, total: number) => void
}

export async function weighTests(tree: Tree, options: WeighOptions): Promise<Weighed[]> {
  const text = async (path: string) => readFile(join(tree.root, path), "utf8")
  const tests = testFiles(tree).filter(
    (path) => !options.scope?.length || options.scope.some((s) => path.startsWith(s)),
  )
  const paths = tree.files.map((f) => f.path)
  const limit = options.defects ?? 12
  const kills = new Map<string, Set<string>>()
  const results: Weighed[] = []

  await inBatches(tests, options.parallel ?? 4, async (test) => {
    const body = await text(test)
    const lines = body.split("\n").length
    const finish = (weight: Weight, caught: number, tried: number, note: string) => {
      const result = { test, weight, caught, tried, note, lines }
      results.push(result)
      options.onResult?.(result, results.length, tests.length)
    }
    const targets = await targetsOf(tree, test)
    if (targets.length === 0) return finish("unweighed", 0, 0, "imports no source file, so it could not be weighed")
    const defects: Defect[] = []
    for (const path of targets) defects.push(...defectsIn(path, await text(path), 200, "weigh"))
    // Only code the test names is held against it. A narrow test is not a bad one.
    const named = defects.filter((d) => body.includes(enclosing(d)))
    const chosen = shuffled(named, "weigh").slice(0, limit)
    if (chosen.length < FAIR_TRIAL)
      return finish(
        "unweighed",
        0,
        0,
        `only ${chosen.length} defects could be planted in the code it names, too few to judge it`,
      )
    const bench = await Bench.raise({
      root: tree.root,
      paths,
      jail: options.jail,
      ...(options.modules && { modules: options.modules }),
    })
    try {
      const sound = await bench.run(options.command(test), 120_000)
      if (sound.exit !== 0) return finish("failing", 0, 0, "fails on the code as it is")
      // Some defects loop for ever. A run that takes far longer than the sound one has noticed.
      const passes = async () => (await bench.run(options.command(test), Math.max(8_000, 6 * sound.ms))).exit === 0
      const caught = new Set<string>()
      for (const defect of chosen) {
        const original = await bench.read(defect.file)
        await bench.write(defect.file, defect.text)
        if (!(await passes())) caught.add(`${defect.file}:${defect.line}:${defect.change}`)
        await bench.write(defect.file, original)
      }
      kills.set(test, caught)
      if (caught.size === 0)
        finish("dead-weight", 0, chosen.length, `stayed green through ${chosen.length} planted defects`)
      else
        finish("load-bearing", caught.size, chosen.length, `caught ${caught.size} of ${chosen.length} planted defects`)
    } finally {
      await bench.dispose()
    }
  })
  for (const result of results) {
    if (result.weight !== "load-bearing") continue
    const mine = kills.get(result.test)!
    const cover = results.find((other) => {
      const theirs = other === result || other.weight !== "load-bearing" ? undefined : kills.get(other.test)
      if (!theirs || !mine.isSubsetOf(theirs)) return false
      return theirs.size > mine.size || other.lines < result.lines
    })
    if (!cover) continue
    result.weight = "shadowed"
    result.note += `; ${cover.test} catches all of them`
  }
  return results.sort((a, b) => a.caught / (a.tried || 1) - b.caught / (b.tried || 1) || b.lines - a.lines)
}

const TEST_FILE = /[._-](test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(py|go|rb)$/

/** Files a runner can be pointed at, as opposed to their helpers and fixtures. */
export const testFiles = (tree: Tree): string[] => pathsOf(tree, "test").filter((path) => TEST_FILE.test(path))

/** Source files a test imports directly, or through its own helpers. */
export async function targetsOf(tree: Tree, test: string): Promise<string[]> {
  const sources = new Set(pathsOf(tree, "source"))
  // A Go test shares a package with what it tests, and names no file.
  if (test.endsWith("_test.go"))
    return [...sources].filter((path) => path.endsWith(".go") && dirname(path) === dirname(test))
  const known = new Set([...sources, ...pathsOf(tree, "test")])
  const seen = new Set([test])
  const targets: string[] = []
  let frontier = [test]
  for (let depth = 0; depth < 3 && frontier.length > 0; depth++) {
    const next: string[] = []
    for (const path of frontier)
      for (const target of importsOf(path, await readFile(join(tree.root, path), "utf8"), known)) {
        if (seen.has(target)) continue
        seen.add(target)
        if (sources.has(target)) targets.push(target)
        else next.push(target)
      }
    frontier = next
  }
  return targets
}

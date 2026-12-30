// Puts the tests on trial.
//
// A test is worth keeping if some plausible defect makes it fail. Each test
// file is run against defects planted in the code it imports. One that notices
// none is dead weight: green when the code is right and green when it is not.
import { readFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { Bench, inBatches, type Jail, type Receipt } from "./bench.ts"
import { familyOf } from "./lex.ts"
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

/** A path that no runner takes for a name or an option. */
const beside = (path: string) => quoted(`./${path}`)

/** The command that runs one test file, or undefined for a file that nothing here runs. */
export type Runner = (file: string) => string | undefined

/** How this project runs its tests, or undefined when that cannot be told. */
export async function testCommand(tree: Tree, override?: string): Promise<Runner | undefined> {
  if (override) return (file) => override.replaceAll("{file}", quoted(file))
  const manifest = await Bun.file(join(tree.root, "package.json"))
    .json()
    .catch(() => undefined)
  const script = String(manifest?.scripts?.test ?? "")
  const uses = (name: string) => script.includes(name) || manifest?.devDependencies?.[name] !== undefined
  const js = (file: string): string | undefined => {
    if (uses("vitest")) return `npx vitest run ${quoted(file)}`
    if (uses("jest")) return `npx jest --runTestsByPath ${quoted(file)}`
    if (/node\b.*--test/.test(script)) return `node --test ${quoted(file)}`
    return manifest && Bun.which("bun") ? `bun test ${beside(file)}` : undefined
  }
  const goTests = new Map<string, string[]>()
  for (const { path } of tree.files.filter((f) => f.path.endsWith("_test.go"))) {
    const body = await readFile(join(tree.root, path), "utf8")
    goTests.set(
      path,
      [...body.matchAll(/^func ((?:Test|Example|Fuzz)\w*)\(/gm)].map((m) => m[1]!),
    )
  }
  const runner: Runner = (file) => {
    if (/\.[cm]?[jt]sx?$/.test(file)) return js(file)
    if (file.endsWith(".py")) return `python3 -m pytest -q -x ${quoted(file)}`
    if (!file.endsWith("_test.go")) return undefined
    // Go runs packages. Without the names, every other test in the package would answer for this one.
    const names = goTests.get(file) ?? []
    const only = names.length > 0 ? `-run '^(${names.join("|")})$' ` : ""
    return `go test -v ${only}${beside(dirname(file))}`
  }
  const go = tree.files.some((f) => f.path === "go.mod")
  return js("") || go || testFiles(tree).some((file) => runner(file)) ? runner : undefined
}

/** How many tests a run says have passed, or undefined when it does not say. */
export function passCount({ stdout, stderr }: Receipt): number | undefined {
  const output = stdout + stderr
  const go = output.match(/^ *--- PASS: /gm)?.length
  const counts = COUNTS.flatMap((count) => [...output.matchAll(count)]).map((m) => Number(m[1]))
  return go ?? (counts.length > 0 ? Math.max(...counts) : undefined)
}

const COUNTS = [
  /^. pass (\d+)$/gm,
  /\b(\d+) pass(?:ed|ing)?\b/g,
  // unittest, JUnit, minitest, RSpec and PHPUnit say how many ran, once they are through.
  /^Ran (\d+) tests? in /gm,
  /^(?:\[INFO\] )?Tests run: (\d+)/gm,
  /^(\d+) (?:runs|examples?), /gm,
  /^OK \((\d+) tests?, /gm,
]

const RUNNER_CONFIG =
  /(^|\/)(bunfig\.toml|(vitest|jest|mocha|ava|babel)\.(config|workspace|setup)\.\w+|\.mocharc\.\w+|conftest\.py|pytest\.ini|tox\.ini|setup\.cfg)$/

/** Changed files that say which tests run and how. Whoever edits those can turn every test green. */
export async function rigged(tree: Tree, changes: Map<string, Uint8Array | undefined>): Promise<string[]> {
  const found: string[] = []
  for (const [path, body] of changes) {
    const about = (text: string): string => {
      if (/(^|\/)package\.json$/.test(path))
        try {
          const { scripts, jest, vitest, mocha, ava } = JSON.parse(text)
          return JSON.stringify([scripts?.test, scripts?.pretest, jest, vitest, mocha, ava])
        } catch {
          return ""
        }
      if (/(^|\/)pyproject\.toml$/.test(path))
        try {
          return JSON.stringify((Bun.TOML.parse(text) as { tool?: { pytest?: unknown } }).tool?.pytest) ?? ""
        } catch {
          // It cannot be told which part changed, so any change counts.
          return text
        }
      return /(^|\/)vite\.config\.\w+$/.test(path) ? (/\btest\s*:[\s\S]*/.exec(text)?.[0] ?? "") : ""
    }
    const before = await readFile(join(tree.root, path), "utf8").catch(() => "")
    if (RUNNER_CONFIG.test(path) || about(before) !== about(body ? new TextDecoder().decode(body) : ""))
      found.push(path)
  }
  return found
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
  signal?: AbortSignal
  modules?: string
  command: Runner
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
    const command = options.command(test)
    if (!command) return finish("unweighed", 0, 0, "nothing here is known to run it, so it could not be weighed")
    const targets = await targetsOf(tree, test)
    if (targets.length === 0) return finish("unweighed", 0, 0, "imports no source file, so it could not be weighed")
    const defects: Defect[] = []
    for (const path of targets) defects.push(...defectsIn(path, await text(path), { limit: 200, seed: "weigh" }))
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
    // A bench of its own for every run. What a test leaves behind must not decide the next one.
    const trial = async (limitMs: number, defect?: Defect) => {
      const bench = await Bench.raise({
        root: tree.root,
        paths,
        jail: options.jail,
        ...(options.signal && { signal: options.signal }),
        ...(options.modules && { modules: options.modules }),
      })
      try {
        if (defect) await bench.write(defect.file, defect.text)
        return await bench.run(command, limitMs)
      } finally {
        await bench.dispose()
      }
    }
    const sound = await trial(120_000)
    if (sound.exit !== 0) return finish("failing", 0, 0, "fails on the code as it is")
    const caught = new Set<string>()
    // Some defects loop for ever. A run that takes far longer than the sound one has noticed.
    for (const defect of chosen)
      if ((await trial(Math.max(8_000, 6 * sound.ms), defect)).exit !== 0)
        caught.add(`${defect.file}:${defect.line}:${defect.change}`)
    kills.set(test, caught)
    if (caught.size === 0)
      finish("dead-weight", 0, chosen.length, `stayed green through ${chosen.length} planted defects`)
    else finish("load-bearing", caught.size, chosen.length, `caught ${caught.size} of ${chosen.length} planted defects`)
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
    options.onResult?.(result, results.length, tests.length)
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

/** The tests that could notice a change to these files, however many imports away. In doubt, a test is one of them. */
export async function witnesses(tree: Tree, tests: string[], changed: ReadonlySet<string>): Promise<string[]> {
  // Only these languages name the files they use. Nobody can tell who reads a configuration or runs a script.
  if ([...changed].some((path) => !["js", "python"].includes(familyOf(path) ?? ""))) return tests
  const sources = pathsOf(tree, "source")
  const known = new Set([...sources, ...pathsOf(tree, "test")])
  const users = new Map<string, string[]>()
  for (const path of known) {
    const body = await readFile(join(tree.root, path), "utf8")
    // A test may also start the file as a program, and then it says its name.
    const named = [...changed].filter((other) => body.includes(basename(other)))
    for (const used of new Set([...importsOf(path, body, known), ...named]))
      users.set(used, [...(users.get(used) ?? []), path])
  }
  const leadingTo = (paths: Iterable<string>) => {
    const found = new Set(paths)
    for (const path of found) for (const user of users.get(path) ?? []) found.add(user)
    return found
  }
  const [traced, touched] = [leadingTo(sources), leadingTo(changed)]
  return tests.filter((test) => test.endsWith(".go") || !traced.has(test) || touched.has(test))
}

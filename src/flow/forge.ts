// Changes code, then refuses to believe that the change works.
//
// The smith edits a copy. What decides is a set of gates it can neither see nor
// edit: a check written before it started, the project's own tests run before
// and after, and a trial for any test it wants to add. Its summary is not one of them.
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { Bench, inBatches, type Receipt } from "../core/bench.ts"
import { ignored } from "../core/docs.ts"
import { blurred, fire, type Probe, shown, strayFile } from "../core/probe.ts"
import { applyCure, type Charge } from "../core/proof.ts"
import { stateDir } from "../core/seal.ts"
import { kindOf, PRODUCT, pathsOf, sha, survey, type Tree } from "../core/tree.ts"
import { passCount, rigged, testCommand, testFiles, weighTests, witnesses } from "../core/weigh.ts"
import { EXAMINER, SMITH } from "../seats/prompts.ts"
import { runSeat, type SeatTool, text } from "../seats/run.ts"
import { list, look, PROBE_SCHEMA, readProbe, rest, run, search } from "../seats/tools.ts"
import { type AuditReport, audit } from "./audit.ts"
import { blindBench, decrees, ground, type RunContext } from "./context.ts"
import type { Finding, Gate } from "./events.ts"

export interface Forged {
  id: string
  summary: string
  patch: string
  files: string[]
  gates: Gate[]
  /** Every gate passed. */
  sound: boolean
  /** What a blind audit of the changed files came to. Only `build` has one. */
  audit?: Pick<AuditReport, "reckoning" | "findings">
}

interface Check {
  /** What it does, in words the smith is shown. The script itself is not shown. */
  about: string
  probe: Probe
  done: string
  undone: string
}

type Changes = Map<string, Uint8Array | undefined>

const ROUNDS = 4

/** The one gate that no change to the code can open: it is about how the project runs its tests. */
const COUNTED = "every test says how many passed"

/** Repairs one proven defect. Its repro is the check. */
export async function fix(ctx: RunContext, finding: Finding): Promise<Forged> {
  const { accusation: a } = finding
  if (!a.repro) throw new Error(`${finding.id} was never proven, so nothing could tell whether it is fixed.`)
  const { bug, fixed, ...probe } = a.repro
  return forge(
    ctx,
    `Fix this defect: ${finding.summary ?? a.title}\n\nIt is at ${a.file}:${a.lines.join("-")}:\n${a.excerpt}\n\nThis command shows it, by printing "${bug}". It must print "${fixed}" instead:\n${probe.command}\n${probe.files.map((f) => `\n${f.path}:\n${f.content}`).join("\n")}`,
    [{ about: a.title, probe, done: fixed, undone: bug }],
    a,
  )
}

/** Builds something new. A seat that will not do the work first writes the checks it has to pass. */
export async function build(ctx: RunContext, task: string): Promise<Forged> {
  const checks = await examine(ctx, task)
  if (checks.length === 0)
    throw new Error(
      "Nobody could write a check for this task that fails today, so there would be no way to tell when it is done. Say what should be observable once it works.",
    )
  const forged = await forge(
    ctx,
    `${task}\n\nWhen you submit, the harness will check that:\n${checks.map((c) => `- ${c.about}`).join("\n")}`,
    checks,
  )
  if (forged.files.length === 0 || ctx.signal.aborted) return forged
  return { ...forged, audit: await auditCopy(ctx, forged) }
}

async function examine(ctx: RunContext, task: string): Promise<Check[]> {
  ctx.emit({ type: "stage", stage: "forge", note: "writing the checks before anybody starts" })
  const tree = await survey(ctx.root)
  const code = pathsOf(tree, ...PRODUCT)
  const checks: Check[] = []
  const check: SeatTool = {
    name: "check",
    description: "Set one check. The harness runs it now, and it must report that the work is not done yet.",
    schema: {
      type: "object",
      properties: {
        about: {
          type: "string",
          description:
            "What it does and expects, precisely enough to satisfy without seeing the script. Name every function, path or command it relies on.",
        },
        ...PROBE_SCHEMA,
        done: { type: "string", description: "Printed once the work is done." },
        undone: { type: "string", description: "Printed today." },
      },
      required: ["about", "files", "command", "done", "undone"],
    },
    brief: (i) => String(i.about),
    async run(input) {
      const probe = readProbe(input)
      const [done, undone] = [text(input, "done"), text(input, "undone")]
      const bad = strayFile(probe) ?? blurred(done, undone)
      if (bad) return { content: bad, failed: true }
      const now = await fire(probe, () => Bench.raise({ ...ground(ctx), paths: tree.files.map((f) => f.path) }))
      if (now.said(done) || !now.said(undone))
        return {
          content: `On today's code it must print "${undone}" and not "${done}".\n${shown(now.receipt)}`,
          failed: true,
        }
      checks.push({ about: text(input, "about"), probe, done, undone })
      return checks.length >= 4 ? { content: "Set. That is enough.", ends: true } : "Set."
    },
  }
  const bench = await blindBench(ctx, tree)
  try {
    await runSeat({
      ...voice(ctx),
      seat: "examiner",
      role: "inquisitor",
      model: ctx.model("inquisitor"),
      system: EXAMINER,
      brief: `${task}${await decrees(ctx.root)}`,
      tools: [
        look(bench),
        search(bench, code),
        list(code),
        run(bench),
        check,
        rest("Finish. At least one check must be set, unless the task cannot be checked.", () => undefined),
      ],
    })
  } finally {
    await bench.dispose()
  }
  return checks
}

const voice = ({ budget, signal, emit }: RunContext) => ({ budget, signal, emit })

async function forge(ctx: RunContext, brief: string, checks: Check[], accusation?: Charge): Promise<Forged> {
  const { emit } = ctx
  const tree = await survey(ctx.root)
  const paths = tree.files.map((f) => f.path)
  const bench = await Bench.raise({ ...ground(ctx), paths })
  const readable = paths.filter((path) => kindOf(path) !== "other")
  const forged: Forged = {
    id: sha(`${brief}${Date.now()}`).slice(0, 6),
    summary: "",
    patch: "",
    files: [],
    gates: [],
    sound: false,
  }
  let rounds = 0

  const guard = (path: string) => {
    if (tree.files.some((f) => f.path === path && f.kind === "test"))
      throw new Error(`${path} is an existing test. It cannot be edited; if it is wrong, say so in your summary.`)
  }
  const edit: SeatTool = {
    name: "edit",
    description: "Replace one passage of a file. `old` must occur exactly once.",
    schema: {
      type: "object",
      properties: { path: { type: "string" }, old: { type: "string" }, new: { type: "string" } },
      required: ["path", "old", "new"],
    },
    brief: (i) => String(i.path),
    async run(input) {
      const [path, old] = [text(input, "path"), text(input, "old")]
      guard(path)
      const body = await bench.read(path)
      const count = body.split(old).length - 1
      if (old === "" || count !== 1)
        return { content: `\`old\` occurs ${count} times in ${path}. It must occur once.`, failed: true }
      await bench.write(
        path,
        body.replace(old, () => text(input, "new")),
      )
      return "Done."
    },
  }
  const write: SeatTool = {
    name: "write",
    description: "Create a file, or replace a whole one.",
    schema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
    brief: (i) => String(i.path),
    async run(input) {
      guard(text(input, "path"))
      await bench.write(text(input, "path"), text(input, "content"))
      return "Done."
    },
  }
  const submit: SeatTool = {
    name: "submit",
    description: "Hand the work over for judgement. If a gate fails you are told which, and can go on.",
    schema: {
      type: "object",
      properties: { summary: { type: "string", description: "What you changed and why, in one or two sentences." } },
      required: ["summary"],
    },
    brief: (i) => String(i.summary),
    async run(input) {
      const changes = await changesIn(bench, tree)
      if (changes.size === 0) return { content: "Nothing has been changed.", failed: true }
      const gates = await judge(ctx, tree, changes, checks, accusation)
      for (const gate of gates) emit({ type: "gate", gate })
      Object.assign(forged, {
        summary: text(input, "summary"),
        gates,
        sound: gates.every((g) => g.passed),
        files: [...changes.keys()],
        patch: await diff(ctx.root, changes),
      })
      if (forged.sound) return { content: "Every gate passed.", ends: true }
      const failures = gates.filter((g) => !g.passed).map((g) => `- ${g.name}: ${g.note}`)
      const hopeless = gates.every((g) => g.passed || g.name === COUNTED)
      return { content: `Not accepted.\n${failures.join("\n")}`, failed: true, ends: ++rounds >= ROUNDS || hopeless }
    },
  }

  emit({ type: "stage", stage: "forge", note: "the smith is at work on a copy" })
  try {
    await runSeat({
      ...voice(ctx),
      seat: "smith",
      role: "smith",
      model: ctx.model("smith"),
      system: SMITH,
      brief: `${brief}${await decrees(ctx.root)}`,
      tools: [look(bench), search(bench, readable), list(readable), run(bench), edit, write, submit],
      maxTurns: 80,
    })
  } finally {
    await bench.dispose()
  }
  if (forged.patch) {
    await Bun.write(patchPath(ctx.root, forged.id), forged.patch)
    emit({ type: "patch", id: forged.id, patch: forged.patch, summary: forged.summary })
  }
  return forged
}

export const patchPath = (root: string, id: string) => join(root, ".ripper", "patches", `${id}.patch`)

/** Every file the smith left different, whether it used a tool or a shell command. Undefined means deleted. */
async function changesIn(bench: Bench, tree: Tree): Promise<Changes> {
  const changes: Changes = new Map()
  const before = new Map(tree.files.map((f) => [f.path, f.hash]))
  const left = new Set(await bench.files(new Set(before.keys())))
  for (const path of left) {
    if (path.startsWith(".repro/")) continue
    const body = await bench.bytes(path)
    if (before.get(path) !== sha(body)) changes.set(path, body)
  }
  for (const path of before.keys()) if (!left.has(path)) changes.set(path, undefined)
  for (const path of await ignored(tree.root, [...changes.keys()])) changes.delete(path)
  return changes
}

async function judge(
  ctx: RunContext,
  tree: Tree,
  changes: Changes,
  checks: Check[],
  accusation?: Charge,
): Promise<Gate[]> {
  const gates: Gate[] = []
  const gate = (name: string, passed: boolean, note: string) => gates.push({ name, passed, note })
  const known = new Set(tree.files.map((f) => f.path))
  const paths = [...known]
  const isTest = (path: string) => kindOf(path) === "test"

  const touched = [...changes.keys()].filter((path) => known.has(path) && isTest(path))
  if (touched.length > 0) gate("existing tests are untouched", false, `${touched.join(", ")} changed. Put it back.`)
  const added = [...changes.keys()].filter((path) => !known.has(path) && isTest(path))
  if (added.length > 1)
    gate("at most one new test file", false, `You added ${added.length}. Keep the one that would catch the most.`)
  for (const path of await rigged(tree, changes))
    gate("what runs the tests is untouched", false, `${path} decides how the tests run. Put that part back.`)
  if (gates.length > 0) return gates

  const old = () => Bench.raise({ ...ground(ctx), paths })
  const patched = async (skip: string[] = []) => {
    // A changed file is copied first and then written over, so that a script stays executable.
    const left = paths.filter((path) => !changes.has(path) || changes.get(path) !== undefined)
    const bench = await Bench.raise({ ...ground(ctx), paths: left })
    for (const [path, body] of changes) if (body !== undefined && !skip.includes(path)) await bench.write(path, body)
    return bench
  }

  for (const check of checks) {
    const now = await fire(check.probe, () => patched(added))
    const passed = now.said(check.done) && !now.said(check.undone)
    gate(
      check.about,
      passed,
      passed
        ? `It now prints "${check.done}".`
        : `It still does not print "${check.done}".\n${shown(now.receipt, 1500)}`,
    )
  }

  const command = await testCommand(tree, ctx.settings.test)
  for (const path of added) await tryNewTest(path)
  if (command) await compareSuite()
  return gates

  /** A new test stays only if it fails without the change and notices a defect planted in the code it covers. */
  async function tryNewTest(path: string): Promise<void> {
    const bench = await patched()
    try {
      // The runner is told apart anew, because this file was not there to be looked at before.
      const now = await survey(bench.dir, await bench.files(new Set(paths)))
      const anew = await testCommand(now, ctx.settings.test)
      const run = anew?.(path)
      if (!anew || !run) {
        gate(`new test ${path}`, false, "Nothing here can run it. Write it for the project's own runner.")
        return
      }
      const onOld = await old()
      await onOld.write(path, changes.get(path)!)
      const before = await onOld.run(run, 120_000)
      await onOld.dispose()
      if (before.exit === 0) {
        const vain = "It passes on the old code too, so it does not test your change. Delete it or make it bite."
        gate(`new test ${path}`, false, vain)
        return
      }
      const [weighed] = await weighTests(now, {
        jail: ctx.jail,
        signal: ctx.signal,
        modules: ctx.modules ?? ctx.root,
        command: anew,
        scope: [path],
      })
      const bites = weighed?.weight === "load-bearing"
      gate(
        `new test ${path}`,
        bites,
        bites
          ? `Fails on the old code, and ${weighed.note}.`
          : `It ${weighed?.note ?? "could not be run"}. Delete it or make it bite.`,
      )
    } finally {
      await bench.dispose()
    }
  }

  /** Runs every test that could notice the change, before and after. */
  async function compareSuite(): Promise<void> {
    const all = testFiles(tree).filter((test) => command!(test))
    const suite = await witnesses(tree, all, new Set(changes.keys()))
    if (suite.length === 0) return
    const broken: string[] = []
    const enshrined: string[] = []
    const mute: string[] = []
    let last = ""
    await inBatches(suite, ctx.settings.parallel, async (test) => {
      const passes = async (raise: () => Promise<Bench>) =>
        (await fire({ command: command!(test)!, files: [] }, raise, 120_000)).receipt
      const before = await passes(old)
      if (before.exit !== 0) return
      const after = await passes(() => patched())
      // Code can end the process early and take the tests with it, so a good exit is not enough.
      const count = passCount(before)
      if (after.exit === 0 && (count === undefined || (passCount(after) ?? 0) >= count)) {
        if (count === undefined && !sameWords(before, after)) mute.push(test)
        return
      }
      // If the accuser's own cure breaks the test as well, the test was demanding the defect.
      const cured = () =>
        Bench.raise({
          ...ground(ctx),
          paths,
          rewrite: (path, body) => (path === accusation!.file ? applyCure(body, accusation!.cure) : body),
        })
      if (accusation && (await passes(cured)).exit !== 0) enshrined.push(test)
      else {
        broken.push(test)
        last = shown(after, 1500)
      }
    })
    if (mute.length > 0)
      gate(
        COUNTED,
        false,
        `${mute.join(", ")} ended well without saying what ran, so nobody would notice code that ends a test early. Set "test" in .ripper/config.json to a command that prints how many tests passed.`,
      )
    const kept = suite.length - enshrined.length - mute.length
    if (broken.length > 0) gate("no test that passed now fails", false, `${broken.join(", ")} passed before.\n${last}`)
    else if (kept > 0)
      gate(
        "no test that passed now fails",
        true,
        `Ran the ${kept} of ${all.length} test files that could notice the change.`,
      )
    for (const test of enshrined)
      gate(
        `${test} demanded the defect`,
        true,
        "It fails with this fix and with the auditor's own. The test is what needs changing.",
      )
  }
}

/** Whether two runs printed the same, numbers aside. Two that printed nothing show nothing. */
function sameWords(a: Receipt, b: Receipt): boolean {
  const words = ({ stdout, stderr }: Receipt) => `${stdout}${stderr}`.replace(/\d+/g, "0").trim()
  return words(a) !== "" && words(a) === words(b)
}

/** Orders, and as many other promises, that are tried on a change. A whole project is tried on many more. */
const PROMISES = 12

/** Audits only what changed, in a copy that has the change in it, by readers who are told nothing about it. */
async function auditCopy(ctx: RunContext, forged: Forged): Promise<AuditReport> {
  const home = join(stateDir(), "snapshots")
  await mkdir(home, { recursive: true })
  const dir = await mkdtemp(join(home, "f-"))
  try {
    const tree = await survey(ctx.root)
    for (const { path } of tree.files) {
      await mkdir(dirname(join(dir, path)), { recursive: true })
      await copyFile(join(ctx.root, path), join(dir, path))
    }
    await applyPatch(dir, forged.patch)
    const { orders, promises } = ctx.settings
    const settings = { ...ctx.settings, orders: Math.min(orders, PROMISES), promises: Math.min(promises, PROMISES) }
    return await audit({ ...ctx, settings, root: dir, modules: ctx.modules ?? ctx.root }, { scope: forged.files })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function diff(root: string, changes: Changes): Promise<string> {
  const home = await mkdtemp(join(stateDir(), "diff-"))
  const parts: string[] = []
  try {
    for (const [path, body] of changes) {
      const before = Bun.file(join(root, path))
      if (await before.exists()) await Bun.write(join(home, "a", path), before)
      if (body !== undefined) await Bun.write(join(home, "b", path), body)
      const side = async (name: string) =>
        (await Bun.file(join(home, name, path)).exists()) ? `${name}/${path}` : "/dev/null"
      const proc = Bun.spawn(
        [
          "git",
          "diff",
          "--binary",
          "--no-index",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--no-prefix",
          await side("a"),
          await side("b"),
        ],
        { cwd: home, stdout: "pipe", stderr: "ignore" },
      )
      parts.push(await new Response(proc.stdout).text())
      await proc.exited
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
  return parts.join("")
}

/** Puts an accepted patch into a tree. Fails, changing nothing, if the tree has moved on. */
export async function applyPatch(root: string, patch: string): Promise<void> {
  const proc = Bun.spawn(["git", "apply", "--whitespace=nowarn", "-"], {
    cwd: root,
    stdin: new Blob([patch]),
    stdout: "ignore",
    stderr: "pipe",
    env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(root) },
  })
  const error = await new Response(proc.stderr).text()
  if ((await proc.exited) !== 0) throw new Error(`The patch no longer applies: ${error.trim()}`)
}

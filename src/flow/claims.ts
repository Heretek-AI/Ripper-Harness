// Puts somebody's account of a change on trial.
//
// A reviewer who reads "all tests pass, safe to merge" approves more broken
// code, and one who is told to ignore it rejects more good code. So the account
// is cut into single claims, and each goes to a seat that sees nothing else.
// The harness runs that seat's test on the version before and the version after.
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { Bench, inBatches } from "../core/bench.ts"
import { blurred, type Echo, fire, shown, steady, strayFile } from "../core/probe.ts"
import { twinOf } from "../core/proof.ts"
import { stateDir } from "../core/seal.ts"
import { PRODUCT, pathsOf, survey, type Tree } from "../core/tree.ts"
import { CLERK, INQUISITOR } from "../seats/prompts.ts"
import { runSeat, type SeatTool, text } from "../seats/run.ts"
import { list, look, PROBE_SCHEMA, readProbe, run, search } from "../seats/tools.ts"
import { blindBench, ground, type RunContext } from "./context.ts"
import type { Tested } from "./events.ts"

export interface Account {
  /** Commit messages, a pull request body, a handoff note. */
  text: string
  /** The commit before the change. */
  base: string
  /** The commit after it, or undefined for the working tree. */
  head?: string
}

const MAX_CLAIMS = 20
const TRIES = 3

export async function testClaims(ctx: RunContext, account: Account): Promise<Tested[]> {
  const { emit } = ctx
  emit({ type: "stage", stage: "claims", note: "splitting the account into claims" })
  const made = await split(ctx, account.text)
  const claims = made.slice(0, MAX_CLAIMS)
  if (claims.length === 0) {
    emit({ type: "note", tone: "plain", text: "The account makes no claim that running the code could contradict." })
    return []
  }
  emit({ type: "stage", stage: "claims", note: `${claims.length} claims, each tested before and after the change` })
  const modules = ctx.modules ?? ctx.root
  const before = await snapshot(ctx.root, account.base)
  let after: string | undefined
  try {
    if (account.head) after = await snapshot(ctx.root, account.head)
    const head: RunContext = after ? { ...ctx, root: after, modules } : ctx
    const [headTree, baseTree] = await Promise.all([survey(head.root), survey(before)])
    const tested: Tested[] = made
      .slice(MAX_CLAIMS)
      .map((claim) => ({ claim, state: "untested", note: `Only the first ${MAX_CLAIMS} claims are tested.` }))
    for (const result of tested) emit({ type: "tested", tested: result })
    await inBatches(claims, ctx.settings.parallel, async (claim) => {
      const result: Tested =
        ctx.signal.aborted || ctx.budget.gone
          ? {
              claim,
              state: "untested",
              note: ctx.budget.gone ? "The token budget ran out before its turn." : "Stopped.",
            }
          : await tryClaim(
              head,
              headTree,
              { ...ctx, root: before, modules },
              baseTree,
              claim,
              claims.indexOf(claim) + 1,
            )
      tested.push(result)
      emit({ type: "tested", tested: result })
    })
    return tested.sort((a, b) => made.indexOf(a.claim) - made.indexOf(b.claim))
  } finally {
    for (const dir of [before, after]) if (dir) await rm(dir, { recursive: true, force: true })
  }
}

async function split(ctx: RunContext, account: string): Promise<string[]> {
  let claims: string[] | undefined
  const file: SeatTool = {
    name: "file",
    description: "File the claims. Call it once.",
    schema: {
      type: "object",
      properties: { claims: { type: "array", items: { type: "string" } } },
      required: ["claims"],
    },
    brief: (i) => `${Array.isArray(i.claims) ? i.claims.length : 0} claims`,
    async run(input) {
      if (!Array.isArray(input.claims)) throw new Error("`claims` must be a list of strings.")
      claims = input.claims.map(String).filter((c) => c.trim() !== "")
      return { content: "Filed.", ends: true }
    },
  }
  const end = await runSeat({
    ...voice(ctx),
    seat: "clerk",
    role: "clerk",
    model: ctx.model("clerk"),
    system: CLERK,
    brief: account,
    tools: [file],
    maxTurns: 4,
  })
  if (!claims) throw new Error(`The account was never split into claims, so nothing was tested (${end}).`)
  return claims
}

const voice = ({ budget, signal, emit }: RunContext) => ({ budget, signal, emit })

async function tryClaim(
  head: RunContext,
  headTree: Tree,
  base: RunContext,
  baseTree: Tree,
  claim: string,
  n: number,
): Promise<Tested> {
  const on = (ctx: RunContext, tree: Tree, rewrite?: (path: string, text: string) => string) => () =>
    Bench.raise({ ...ground(ctx), paths: tree.files.map((f) => f.path), ...(rewrite && { rewrite }) })
  let result: Tested = { claim, state: "untested", note: "The inquisitor never produced a usable test." }
  let tries = 0
  const test: SeatTool = {
    name: "test",
    description:
      "Hand over a command that tells whether the claim is true. The harness runs it; you do not see it run on the older version.",
    schema: {
      type: "object",
      properties: {
        ...PROBE_SCHEMA,
        holds: { type: "string", description: "Printed when the claim is true, such as CLAIM=true." },
        fails: { type: "string", description: "Printed when it is false, such as CLAIM=false." },
      },
      required: ["files", "command", "holds", "fails"],
    },
    brief: (i) => String(i.command).split("\n")[0]!,
    async run(input) {
      const probe = readProbe(input)
      const [holds, fails] = [text(input, "holds"), text(input, "fails")]
      const again = (reason: string) =>
        ++tries >= TRIES
          ? { content: `${reason} No tries left.`, ends: true, failed: true }
          : { content: reason, failed: true }
      const bad = strayFile(probe) ?? blurred(holds, fails)
      if (bad) return again(bad)
      const now = await fire(probe, on(head, headTree))
      const says = (echo: Echo) => (echo.said(holds) === echo.said(fails) ? undefined : echo.said(holds))
      if (says(now) === undefined)
        return again(`It printed neither or both of the two outcomes.\n${shown(now.receipt)}`)
      if (!(await steady(now, async () => says(await fire(probe, on(head, headTree))) === says(now))))
        return again("It gave different answers on the same code.")
      const twin = await fire(
        probe,
        on(head, headTree, (path, body) => twinOf(path, body) ?? body),
      )
      if (says(twin) !== says(now))
        return again("The answer changed when the source was only reformatted. Run the code; do not search its text.")
      const then = await fire(probe, on(base, baseTree))
      if (says(now) && says(then) === undefined) {
        result = {
          claim,
          state: "untested",
          note: "True now, but the test gives no answer on the version before, so it cannot say what the change did.",
        }
        return again(
          `On the version before the change it printed neither or both of the two outcomes. Make it print "${fails}" there, even where what it calls does not exist yet.\n${shown(then.receipt)}`,
        )
      }
      result = !says(now)
        ? { claim, state: "false", note: `It printed "${fails}".`, probe }
        : says(then)
          ? { claim, state: "unchanged", note: "True, and just as true before the change.", probe }
          : { claim, state: "holds", note: "True now, and not true before the change.", probe }
      return { content: "Recorded.", ends: true }
    },
  }
  const untestable: SeatTool = {
    name: "untestable",
    description: "Say why running something here cannot settle the claim.",
    schema: { type: "object", properties: { why: { type: "string" } }, required: ["why"] },
    brief: (i) => String(i.why),
    async run(input) {
      result = { claim, state: "untested", note: text(input, "why") }
      return { content: "Recorded.", ends: true }
    },
  }
  const bench = await blindBench(head, headTree)
  const code = pathsOf(headTree, ...PRODUCT)
  try {
    await runSeat({
      ...voice(head),
      seat: `claim ${n}`,
      role: "inquisitor",
      model: head.model("inquisitor"),
      system: INQUISITOR,
      brief: `The claim:\n${claim}`,
      tools: [look(bench), search(bench, code), list(code), run(bench), untestable, test],
      maxTurns: 24,
    })
  } finally {
    await bench.dispose()
  }
  return result
}

/** The files of one commit, in a directory of their own. */
async function snapshot(root: string, rev: string): Promise<string> {
  const home = join(stateDir(), "snapshots")
  await mkdir(home, { recursive: true })
  const dir = await mkdtemp(join(home, "s-"))
  const git = Bun.spawn(["git", "archive", "--format=tar", rev], { cwd: root, stdout: "pipe", stderr: "pipe" })
  const tar = Bun.spawn(["tar", "-x", "-C", dir], { stdin: git.stdout, stderr: "ignore" })
  if ((await git.exited) !== 0 || (await tar.exited) !== 0) {
    await rm(dir, { recursive: true, force: true })
    throw new Error(`Cannot read ${rev} from git: ${(await new Response(git.stderr).text()).trim()}`)
  }
  return dir
}

const git = async (root: string, ...args: string[]): Promise<string> => {
  const proc = Bun.spawn(args, { cwd: root, stdout: "pipe", stderr: "pipe" })
  const [out, err, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exit !== 0) throw new Error(`${args.slice(0, 2).join(" ")} failed: ${err.trim() || `exit ${exit}`}`)
  return out.trim()
}

/** What the commits in a range say about themselves. */
export async function accountOfRange(root: string, range: string): Promise<Account> {
  const [from, to = "HEAD"] = range.split("..")
  const base = await git(root, "git", "merge-base", from!, to || "HEAD")
  const head = await git(root, "git", "rev-parse", to || "HEAD")
  return { text: await git(root, "git", "log", "--reverse", "--format=%B", `${base}..${head}`), base, head }
}

/** What a pull request says about itself. Needs the GitHub CLI. */
export async function accountOfPull(root: string, number: number): Promise<Account> {
  const raw = await git(root, "gh", "api", `repos/{owner}/{repo}/pulls/${number}`)
  const pull = JSON.parse(raw) as { title: string; body: string | null; base: { ref: string }; head: { sha: string } }
  await git(root, "git", "fetch", "--quiet", "origin", `pull/${number}/head`, pull.base.ref)
  const base = await git(root, "git", "merge-base", `origin/${pull.base.ref}`, pull.head.sha)
  return { text: `${pull.title}\n\n${pull.body ?? ""}`, base, head: pull.head.sha }
}

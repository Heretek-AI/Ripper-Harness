// Memory that rusts.
//
// Other harnesses carry prose between sessions: "auth is done, all tests pass".
// Here nothing survives a session except questions, and the commands that can
// answer them again. Each claim is bound to the exact bytes it was true of;
// change those bytes and the answer is withheld until the command is re-run.
import { appendFile, mkdir, readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { Bench, type Jail, type Receipt } from "./bench.ts"
import { defectsIn } from "./mutate.ts"
import { fire, type Probe, steady, strayFile } from "./probe.ts"
import { intact, type Sealed, seal } from "./seal.ts"
import { sha, type Tree } from "./tree.ts"

export interface Claim {
  type: "claim"
  id: string
  /** All that a later session is told once the files have changed. */
  question: string
  /** Files the answer depends on. */
  deps: string[]
  /** What it prints is the answer. There is no other: prose beside it would be a statement nobody tested. */
  probe: Probe & { expect: string }
  by: string
  at: string
  /** Came from a file this machine did not write. */
  foreign?: true
}

/** The harness re-ran a claim's probe. */
export interface Strike {
  type: "strike"
  claim: string
  /** Fingerprint of the whole claim, so that nobody can change the question under an answer. */
  of: string
  held: boolean
  /** A planted defect the probe noticed, or undefined if it noticed none: then it cannot fail and proves nothing. */
  tripped?: string
  deps: string
  receipt: Sealed<Receipt>
  at: string
}

/** Links a human decree to the disputed promise-vs-code clash it settled (#15). */
export interface DecreeResolution {
  findingId: string
  side: "code" | "promise"
  file: string
  promiseFile?: string
  promiseLine?: number
  promiseText?: string
}

/** The human said so. The only prose that is never questioned, and no tool can write one. */
export interface Decree {
  type: "decree"
  id: string
  text: string
  resolution?: DecreeResolution
  at: string
}

const normalizeClaim = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase()

/** Whether a sealed decree explicitly settled this project promise. */
export function matchesPromiseDecree(decree: Decree, promise: { file: string; text: string }): boolean {
  const res = decree.resolution
  if (!res?.promiseFile || !res.promiseText) return false
  return res.promiseFile === promise.file && normalizeClaim(res.promiseText) === normalizeClaim(promise.text)
}

type Entry = Claim | Strike | Decree

/**
 * forged   the probe held on exactly these bytes
 * rusted   it held once, but the files have changed since
 * hearsay  nobody has ever proven it here
 * slag     the probe says it is false
 */
export type Temper = "forged" | "rusted" | "hearsay" | "slag"

export interface Holding {
  claim: Claim
  temper: Temper
  /** Share of the files it depends on that changed since it was last proven, 0 to 1. */
  corrosion: number
  strike?: Strike
}

const DEFECTS_TRIED = 8

export class Ledger {
  private constructor(
    private readonly path: string,
    private readonly entries: Entry[],
    /** Lines whose seal does not match: edited, forged, or made on another machine. */
    readonly unsealed: number,
  ) {}

  static async open(root: string): Promise<Ledger> {
    const path = join(root, ".ripper", "ledger.jsonl")
    const text = await readFile(path, "utf8").catch(() => "")
    const entries: Entry[] = []
    let unsealed = 0
    for (const line of text.split("\n").filter(Boolean)) {
      const record = parse(line)
      if (!record) {
        unsealed++
        continue
      }
      if (intact(record)) entries.push(record)
      else {
        unsealed++
        // A claim from elsewhere is still a good question. A strike or a decree from elsewhere is nothing.
        if (record.type === "claim") entries.push({ ...record, foreign: true })
      }
    }
    return new Ledger(path, entries, unsealed)
  }

  decrees = (): Decree[] => this.entries.filter((e) => e.type === "decree")

  async decree(text: string, resolution?: DecreeResolution): Promise<void> {
    await this.append({
      type: "decree",
      id: sha(text).slice(0, 8),
      text,
      ...(resolution && { resolution }),
      at: new Date().toISOString(),
    })
  }

  async record(claim: Omit<Claim, "type" | "id" | "at">): Promise<Claim> {
    const entry: Claim = {
      ...claim,
      type: "claim",
      id: sha(claim.question.toLowerCase()).slice(0, 8),
      at: new Date().toISOString(),
    }
    await this.append(entry)
    return entry
  }

  holdings(tree: Tree): Holding[] {
    const claims = new Map<string, Claim>()
    for (const entry of this.entries) if (entry.type === "claim") claims.set(entry.id, entry)
    return [...claims.values()].map((claim) => temper(claim, this.lastStrike(claim), tree))
  }

  /** The latest run of a claim's probe. Asking the question anew forgets the runs before it. */
  private lastStrike(claim: Claim): Strike | undefined {
    let last: Strike | undefined
    for (const entry of this.entries) {
      if (entry.type === "claim" && entry.id === claim.id) last = undefined
      else if (entry.type === "strike" && entry.claim === claim.id && entry.of === print(claim)) last = entry
    }
    return last
  }

  /** Runs a claim's probe on a clean bench, then checks that the probe is able to fail. */
  async reforge(claim: Claim, tree: Tree, jail: Jail | undefined, signal?: AbortSignal): Promise<Holding> {
    const { probe } = claim
    if (claim.foreign && jail !== "bwrap")
      throw new Error("This question came with the repository, and so did its command. It only runs in a sandbox.")
    const paths = tree.files.map((f) => f.path)
    const run = (rewrite?: (path: string, text: string) => string) =>
      fire(probe, () =>
        Bench.raise({ root: tree.root, paths, jail, ...(signal && { signal }), ...(rewrite && { rewrite }) }),
      )
    const holds = async (rewrite?: (path: string, text: string) => string) => (await run(rewrite)).said(probe.expect)
    const first = await run()
    const held = first.said(probe.expect) && (await steady(first, holds))
    // A probe that has once failed when it should have is known to be able to.
    let tripped = this.lastStrike(claim)?.tripped
    if (held && !tripped) {
      const defects = []
      for (const dep of claim.deps.filter((path) => tree.files.some((f) => f.path === path)))
        defects.push(
          ...defectsIn(dep, await readFile(join(tree.root, dep), "utf8").catch(() => ""), {
            limit: DEFECTS_TRIED,
            seed: claim.id,
          }),
        )
      for (const defect of defects.slice(0, DEFECTS_TRIED)) {
        if (await holds((path, text) => (path === defect.file ? defect.text : text))) continue
        tripped = `${defect.file}:${defect.line} ${defect.change}`
        break
      }
    }
    const strike: Strike = {
      type: "strike",
      claim: claim.id,
      of: print(claim),
      held,
      tripped,
      deps: depsPrint(claim.deps, tree),
      receipt: first.receipt,
      at: new Date().toISOString(),
    }
    await this.append(strike)
    return temper(claim, strike, tree)
  }

  /** Records a probe the harness has just run for another reason, and has already seen fail when it should. */
  async witness(claim: Claim, tree: Tree, receipt: Sealed<Receipt>, tripped: string): Promise<void> {
    await this.append({
      type: "strike",
      claim: claim.id,
      of: print(claim),
      held: true,
      tripped,
      deps: depsPrint(claim.deps, tree),
      receipt,
      at: new Date().toISOString(),
    })
  }

  private async append(entry: Entry): Promise<void> {
    this.entries.push(entry)
    await mkdir(dirname(this.path), { recursive: true })
    // Somebody may have edited the file and left its last line open.
    const open = !/(^|\n)$/.test(await readFile(this.path, "utf8").catch(() => ""))
    await appendFile(this.path, `${open ? "\n" : ""}${JSON.stringify(seal(entry))}\n`)
  }
}

const print = ({ question, deps, probe }: Claim) =>
  sha(JSON.stringify([question, deps, probe.command, probe.expect, probe.files.map((f) => [f.path, f.content])])).slice(
    0,
    16,
  )

function temper(claim: Claim, strike: Strike | undefined, tree: Tree): Holding {
  if (!strike) return { claim, temper: "hearsay", corrosion: 1 }
  if (strike.deps !== depsPrint(claim.deps, tree))
    return { claim, temper: "rusted", corrosion: corrosion(strike.deps, claim, tree), strike }
  if (!strike.held) return { claim, temper: "slag", corrosion: 1, strike }
  return strike.tripped
    ? { claim, temper: "forged", corrosion: 0, strike }
    : { claim, temper: "hearsay", corrosion: 1, strike }
}

const hashOf = (path: string, tree: Tree) => tree.files.find((f) => f.path === path)?.hash.slice(0, 12) ?? "gone"

const depsPrint = (deps: string[], tree: Tree) => deps.map((path) => hashOf(path, tree)).join(" ")

function corrosion(then: string, claim: Claim, tree: Tree): number {
  const before = then.split(" ")
  const changed = claim.deps.filter((path, i) => hashOf(path, tree) !== before[i]).length
  return Math.max(0.15, changed / Math.max(1, claim.deps.length))
}

/** The file may have come with the repository, so nothing about its shape is taken for granted. */
const isClaim = (value: Partial<Claim>): value is Claim =>
  [value.id, value.question, value.probe?.command, value.probe?.expect].every((v) => typeof v === "string") &&
  Array.isArray(value.deps) &&
  value.deps.every((path) => typeof path === "string") &&
  Array.isArray(value.probe?.files) &&
  value.probe.files.every((file) => typeof file?.path === "string" && typeof file.content === "string") &&
  strayFile(value.probe) === undefined

function parse(line: string): (Entry & { seal?: string }) | undefined {
  try {
    const value = JSON.parse(line)
    if (value?.type === "claim") return isClaim(value) ? value : undefined
    return value?.type === "strike" || value?.type === "decree" ? value : undefined
  } catch {
    return undefined
  }
}

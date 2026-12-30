// What every flow is handed, and the two things all of them need from it.
import type { SeatName, Settings } from "../config.ts"
import { Bench, type Jail, NoJail } from "../core/bench.ts"
import { Ledger } from "../core/ledger.ts"
import { type Kind, PRODUCT, pathsOf, type Tree } from "../core/tree.ts"
import { veil } from "../core/veil.ts"
import type { Model } from "../model/types.ts"
import type { Budget } from "../seats/run.ts"
import type { Emit } from "./events.ts"
import { type Planted, withDefects } from "./plant.ts"

export interface RunContext {
  root: string
  /** Where installed dependencies are, when `root` is only a copy of the project. */
  modules?: string
  settings: Settings
  model: (seat: SeatName) => Model
  budget: Budget
  jail: Jail | undefined
  signal: AbortSignal
  emit: Emit
}

/** What every bench of a run has in common. Refuses early: a model must not be the one to find out that nothing can run. */
export function ground({ root, jail, modules, signal }: Pick<RunContext, "root" | "jail" | "modules" | "signal">) {
  if (!jail) throw new NoJail()
  return { root, jail, signal, ...(modules && { modules }) }
}

/** Code without its commentary, tests, documents or history, and with whatever was planted in this copy. */
export const blindBench = (
  ctx: RunContext,
  tree: Tree,
  { kinds = PRODUCT, planted = [] }: { kinds?: Kind[]; planted?: Planted[] } = {},
): Promise<Bench> =>
  Bench.raise({
    ...ground(ctx),
    paths: pathsOf(tree, ...kinds),
    rewrite: (path, original) => veil(path, withDefects(path, original, planted)).text,
  })

/** What the owner has said, for the end of a brief. The one voice nobody here has to test. */
export async function decrees(root: string): Promise<string> {
  const said = (await Ledger.open(root)).decrees()
  return said.length === 0
    ? ""
    : `\n\nThe owner of this repository has stated:\n${said.map((d) => `- ${d.text}`).join("\n")}`
}

// The flows that need no model at all: documents, tests, and memory.
import { inBatches } from "../core/bench.ts"
import { crossExamine, type Lie } from "../core/docs.ts"
import { type Holding, Ledger } from "../core/ledger.ts"
import { survey } from "../core/tree.ts"
import { testCommand, type Weighed, weighTests } from "../core/weigh.ts"
import type { RunContext } from "./context.ts"

type Modeless = Omit<RunContext, "model" | "budget">

export async function checkDocs({ root, emit }: Modeless): Promise<Lie[]> {
  emit({ type: "stage", stage: "docs", note: "checking what the documents say" })
  const lies = await crossExamine(await survey(root))
  emit({ type: "lies", lies })
  return lies
}

export async function checkTests(
  { root, jail, settings, signal, emit }: Modeless,
  scope: string[] = [],
): Promise<Weighed[]> {
  emit({ type: "stage", stage: "weigh", note: "planting defects and watching which tests notice" })
  const tree = await survey(root)
  const command = await testCommand(tree, settings.test)
  if (!command)
    throw new Error(
      'Cannot tell how to run one test file. Set "test" in .ripper/config.json, for example "pytest -q {file}".',
    )
  return weighTests(tree, {
    jail,
    signal,
    command,
    scope,
    parallel: settings.parallel,
    onResult: (result, done, total) => {
      emit({ type: "weighed", result })
      emit({ type: "progress", done, total, what: "tests weighed" })
    },
  })
}

export async function checkLedger(
  { root, jail, settings, signal, emit }: Modeless,
  reforge: boolean,
): Promise<Holding[]> {
  emit({
    type: "stage",
    stage: "ledger",
    note: reforge ? "asking the code every question again" : "reading what is still known",
  })
  const tree = await survey(root)
  const ledger = await Ledger.open(root)
  if (ledger.unsealed > 0)
    emit({
      type: "note",
      tone: "warn",
      text: `${ledger.unsealed} entries were not written by this machine's harness. Their questions are kept and their answers are not.`,
    })
  const holdings = ledger.holdings(tree)
  await inBatches(holdings, settings.parallel, async (holding) => {
    if (signal.aborted) return
    const stale = holding.temper === "rusted" || (holding.temper === "hearsay" && !holding.strike)
    const now = reforge && stale ? await ledger.reforge(holding.claim, tree, jail, signal) : holding
    holdings[holdings.indexOf(holding)] = now
    emit({ type: "holding", holding: now })
  })
  return holdings
}

// Says what is missing, and what to type about it.
import { modelFor, SEATS, type SeatName, type Settings, userConfigPath } from "./config.ts"
import { findJail } from "./core/bench.ts"
import { survey } from "./core/tree.ts"
import { testCommand, testFiles } from "./core/weigh.ts"

export interface Symptom {
  what: string
  well: boolean
  note: string
}

export async function examine(root: string, settings: Settings, call: boolean): Promise<Symptom[]> {
  const symptoms: Symptom[] = []
  const add = (what: string, well: boolean, note: string) => symptoms.push({ what, well, note })
  const jail = findJail(false)
  add(
    "sandbox",
    jail !== undefined,
    jail
      ? "bubblewrap works; commands run without network or your home directory"
      : "bubblewrap is missing or blocked. Install it (apt install bubblewrap), or pass --no-sandbox and accept that model-written commands run as you",
  )
  add("git", Bun.which("git") !== null, Bun.which("git") ? "found" : "missing. Patches and claims need it")
  add("gh", true, Bun.which("gh") ? "found; claims --pr works" : "not found. Only claims --pr needs it")
  try {
    const chairs = chairsOf(settings)
    for (const [chair, names] of chairs)
      add("model", true, `${chair} for ${names.length === SEATS.length ? "every seat" : names.join(", ")}`)
    if (call) for (const names of chairs.values()) add("call", ...(await tryCall(settings, names[0]!)))
  } catch (error) {
    add("model", false, `${(error as Error).message}\nExample ${userConfigPath()}: {"model": "opencode/<model>"}`)
  }
  const tree = await survey(root)
  const runner = await testCommand(tree, settings.test)
  const files = testFiles(tree)
  const command = files.map((file) => runner?.(file)).find(Boolean)
  if (command) add("tests", true, `one file runs with, for example: ${command}`)
  else if (runner && files.length === 0) add("tests", true, "there are no test files here yet")
  else add("tests", false, 'cannot tell how to run one test file. Set "test" in .ripper/config.json')
  return symptoms
}

/** Which seats share a model and an effort. */
function chairsOf(settings: Settings): Map<string, SeatName[]> {
  return Map.groupBy(SEATS, (seat) => {
    const { id, effort } = modelFor(settings, seat)
    return effort ? `${id}, effort ${effort},` : id
  })
}

async function tryCall(settings: Settings, seat: SeatName): Promise<[boolean, string]> {
  const model = modelFor(settings, seat)
  try {
    const tool = {
      name: "ready",
      description: "Say that you are ready.",
      schema: { type: "object" as const, properties: {}, required: [] },
    }
    const turn = await model
      .open({ system: "Call the tool `ready`.", tools: [tool], signal: AbortSignal.timeout(60_000) })
      .say("Go.")
    return turn.calls.some((c) => c.name === "ready")
      ? [true, `${model.id} answered and can call tools`]
      : [false, `${model.id} answered without calling the tool it was told to call. Seats need tool calls`]
  } catch (error) {
    return [false, (error as Error).message]
  }
}

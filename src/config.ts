// Settings come from two files. What the user wrote can name endpoints and keys;
// what a repository ships can only pick models, budgets and its test command,
// so cloning a project can never send your key to somebody's server.
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { anthropicModel } from "./model/anthropic.ts"
import { openaiModel } from "./model/openai.ts"
import type { Model } from "./model/types.ts"

export const SEATS = [
  "hunter",
  "confronter",
  "oathbreaker",
  "gatekeeper",
  "prosecutor",
  "arbiter",
  "clerk",
  "inquisitor",
  "smith",
  "oracle",
] as const
export type SeatName = (typeof SEATS)[number]

interface Provider {
  api: "openai" | "anthropic"
  url?: string
  /** Name of the environment variable holding the key. */
  key?: string
}

interface Chair {
  model?: string
  effort?: string
}

/** What a million tokens cost, in dollars. */
export interface Price {
  input: number
  /** Input the provider had seen before. */
  cached: number
  output: number
}

export interface Settings {
  /** provider/model for every seat that has none of its own. */
  model?: string
  /** A model or an effort of its own for some seats. An arbiter from another vendor shares fewer blind spots. */
  seats: Partial<Record<SeatName, string | Chair>>
  /** Reasoning effort of every seat that has none of its own. */
  effort?: string
  /** Command that runs one test file, with {file} in it. */
  test?: string
  /** Hard limit on tokens for one run. */
  tokens: number
  /** Hard limit in dollars for one run. Needs a price for every model that is used. */
  spend?: number
  /** Share of the budget held back from proving so the arbiter still gives second opinions (0 to under 0.5). */
  reserve: number
  prices: Record<string, Price>
  /** Agents working at once. */
  parallel: number
  /** Defects planted per reader. */
  salt: number
  /** Whether readers are told that defects were planted. */
  forewarn: boolean
  /** Sentences from the instructions to agents that are tried in one audit, the strictest first. */
  orders: number
  /** Promises that are tried besides, as picked by a clerk from documents and names of tests, the gravest first. */
  promises: number
  /** Doors that are tried in one audit, the odd ones out first. */
  doors: number
  /** Defects shown in the same lines before the other charges there are set aside. */
  place: number
  /** Lines of code one auditor is asked to read. Smaller suits smaller models. */
  lot: number
  calm: boolean
  providers: Record<string, Provider>
}

const BUILT_IN: Record<string, Provider> = {
  opencode: { api: "openai", url: "https://opencode.ai/inference/openai/v1", key: "OPENCODE_API_KEY" },
  anthropic: { api: "anthropic", key: "ANTHROPIC_API_KEY" },
  openai: { api: "openai", url: "https://api.openai.com/v1", key: "OPENAI_API_KEY" },
  openrouter: { api: "openai", url: "https://openrouter.ai/api/v1", key: "OPENROUTER_API_KEY" },
  deepseek: { api: "openai", url: "https://api.deepseek.com", key: "DEEPSEEK_API_KEY" },
  ollama: { api: "openai", url: "http://localhost:11434/v1" },
  lmstudio: { api: "openai", url: "http://localhost:1234/v1" },
}

const DEFAULTS: Settings = {
  seats: {},
  tokens: 4_000_000,
  reserve: 0.15,
  prices: {},
  parallel: 4,
  salt: 2,
  forewarn: true,
  orders: 400,
  promises: 120,
  doors: 60,
  place: 4,
  lot: 900,
  calm: false,
  providers: BUILT_IN,
}

/** How much of a project is put to the test. */
const DEPTHS = ["salt", "orders", "promises", "doors", "place"] as const

export const userConfigPath = () =>
  join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "ripper", "config.json")

export async function loadSettings(root: string): Promise<Settings> {
  const user = await readJson(userConfigPath())
  // Neither an endpoint nor a limit on what is spent is a project's to set.
  const {
    providers: _,
    spend: __,
    prices: ___,
    forewarn: ____,
    reserve: _____,
    ...project
  } = await readJson(join(root, ".ripper", "config.json"))
  // Nor is how hard it is looked at. It can ask for more than its user does, and not for less.
  const own = { ...DEFAULTS, ...user }
  for (const name of DEPTHS) if (project[name] !== undefined) project[name] = Math.max(own[name], project[name])
  if (project.lot !== undefined) project.lot = Math.min(own.lot, project.lot)
  const env = process.env.RIPPER_MODEL ? { model: process.env.RIPPER_MODEL } : {}
  const settings = {
    ...DEFAULTS,
    ...user,
    ...project,
    ...env,
    seats: { ...user.seats, ...project.seats },
    providers: { ...BUILT_IN, ...user.providers },
  }
  for (const [name, least] of [
    ["tokens", 1],
    ["parallel", 1],
    ["lot", 1],
    ["salt", 0],
    ["orders", 0],
    ["promises", 0],
    ["doors", 0],
    ["place", 1],
  ] as const)
    if (!Number.isInteger(settings[name]) || settings[name] < least)
      throw new Error(`"${name}" has to be a whole number of at least ${least}, not ${JSON.stringify(settings[name])}.`)
  if (settings.spend !== undefined && (!Number.isFinite(settings.spend) || settings.spend <= 0))
    throw new Error(`"spend" has to be a number of dollars above 0, not ${JSON.stringify(settings.spend)}.`)
  if (!Number.isFinite(settings.reserve) || settings.reserve < 0 || settings.reserve >= 0.5)
    throw new Error(`"reserve" has to be a number from 0 to under 0.5, not ${JSON.stringify(settings.reserve)}.`)
  for (const [id, p] of Object.entries(settings.prices))
    if (!p || !(["input", "cached", "output"] as const).every((k) => Number.isFinite(p[k]) && p[k] >= 0))
      throw new Error(`"prices.${id}" needs finite non-negative numbers for input, cached and output.`)
  const stranger = Object.keys(settings.seats).find((name) => !(SEATS as readonly string[]).includes(name))
  if (stranger) throw new Error(`There is no seat called "${stranger}". The seats are ${SEATS.join(", ")}.`)
  return settings
}

async function readJson(path: string): Promise<Partial<Settings>> {
  const text = await readFile(path, "utf8").catch(() => undefined)
  if (text === undefined) return {}
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${(error as Error).message}`)
  }
}

export class NoModel extends Error {}

/** Who sits where: the model and the effort of a seat, as configured. No effort means that the provider decides. */
export function chairOf({ seats, model, effort }: Settings, seat: SeatName): Chair {
  const own = seats[seat]
  return { ...(model && { model }), ...(effort && { effort }), ...(typeof own === "string" ? { model: own } : own) }
}

export function modelFor(settings: Settings, seat: SeatName): Model {
  const { model: id, effort } = chairOf(settings, seat)
  if (!id)
    throw new NoModel(`No model is set. Put {"model": "provider/model"} in ${userConfigPath()}, or set RIPPER_MODEL.`)
  const slash = id.indexOf("/")
  const provider = settings.providers[id.slice(0, slash)]
  if (slash < 1 || !provider)
    throw new NoModel(`"${id}" names no known provider. Known: ${Object.keys(settings.providers).join(", ")}.`)
  if (settings.spend !== undefined && !settings.prices[id])
    throw new NoModel(
      `"spend" is set, and nothing says what ${id} costs. Add {"prices": {"${id}": {"input": 1, "cached": 0.1, "output": 5}}} to ${userConfigPath()}, in dollars per million tokens.`,
    )
  const name = id.slice(slash + 1)
  const key = provider.key ? process.env[provider.key] : undefined
  if (provider.api === "anthropic") return anthropicModel(id, name, provider.url, key, effort)
  if (provider.key && !key) throw new NoModel(`${id} needs ${provider.key} in the environment.`)
  return openaiModel(id, name, provider.url!, key, effort)
}

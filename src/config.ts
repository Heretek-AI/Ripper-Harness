// Settings come from two files. What the user wrote can name endpoints and keys;
// what a repository ships can only pick models, budgets and its test command,
// so cloning a project can never send your key to somebody's server.
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { anthropicModel } from "./model/anthropic.ts"
import { openaiModel } from "./model/openai.ts"
import type { Model } from "./model/types.ts"

export type SeatName = "hunter" | "confronter" | "prosecutor" | "arbiter" | "clerk" | "inquisitor" | "smith" | "oracle"

interface Provider {
  api: "openai" | "anthropic"
  url?: string
  /** Name of the environment variable holding the key. */
  key?: string
}

export interface Settings {
  /** provider/model for every seat that has none of its own. */
  model?: string
  /** A different model for some seats. An arbiter from another vendor shares fewer blind spots. */
  seats: Partial<Record<SeatName, string>>
  effort?: string
  /** Command that runs one test file, with {file} in it. */
  test?: string
  /** Hard limit on tokens for one run. */
  tokens: number
  /** Agents working at once. */
  parallel: number
  /** Defects planted per lot. */
  salt: number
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
  parallel: 4,
  salt: 2,
  lot: 900,
  calm: false,
  providers: BUILT_IN,
}

export const userConfigPath = () =>
  join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "ripper", "config.json")

export async function loadSettings(root: string): Promise<Settings> {
  const user = await readJson(userConfigPath())
  const { providers: _, ...project } = await readJson(join(root, ".ripper", "config.json"))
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
  ] as const)
    if (!Number.isInteger(settings[name]) || settings[name] < least)
      throw new Error(`"${name}" has to be a whole number of at least ${least}, not ${JSON.stringify(settings[name])}.`)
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

export function modelFor(settings: Settings, seat: SeatName): Model {
  const id = settings.seats[seat] ?? settings.model
  if (!id)
    throw new NoModel(`No model is set. Put {"model": "provider/model"} in ${userConfigPath()}, or set RIPPER_MODEL.`)
  const slash = id.indexOf("/")
  const provider = settings.providers[id.slice(0, slash)]
  if (slash < 1 || !provider)
    throw new NoModel(`"${id}" names no known provider. Known: ${Object.keys(settings.providers).join(", ")}.`)
  const name = id.slice(slash + 1)
  const key = provider.key ? process.env[provider.key] : undefined
  if (provider.api === "anthropic") return anthropicModel(id, name, provider.url, key, settings.effort)
  if (provider.key && !key) throw new NoModel(`${id} needs ${provider.key} in the environment.`)
  return openaiModel(id, name, provider.url!, key, settings.effort)
}

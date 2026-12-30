// A seal says: this machine's harness ran this, and nobody edited the record since.
//
// The key lives outside every repository and is masked from sandboxed commands,
// so neither a model nor a committed file can mint a receipt. A record sealed
// on another machine fails the check here too, on purpose: proof does not travel.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const stateDir = () => join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "ripper")

const KEY_BYTES = 32

let cached: Buffer | undefined

function key(): Buffer {
  if (cached) return cached
  const path = join(stateDir(), "seal.key")
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 })
  // Linking a finished file into place is the only step others can see, so nobody reads
  // half a key, and of two first runs at once only one gets to choose it.
  const draft = join(stateDir(), `seal.${randomBytes(6).toString("hex")}`)
  try {
    if (!existsSync(path)) {
      writeFileSync(draft, randomBytes(KEY_BYTES), { mode: 0o600, flag: "wx" })
      linkSync(draft, path)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  } finally {
    rmSync(draft, { force: true })
  }
  const bytes = readFileSync(path)
  if (bytes.length !== KEY_BYTES)
    throw new Error(`${path} is damaged. Delete it, and every answer has to be proven again.`)
  cached = bytes
  return cached
}

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  )

export type Sealed<T> = T & { seal: string }

export function seal<T extends object>(record: T): Sealed<T> {
  return { ...record, seal: createHmac("sha256", key()).update(canonical(record)).digest("hex") }
}

export function intact(record: { seal?: unknown }): boolean {
  const { seal: claimed, ...rest } = record
  if (typeof claimed !== "string") return false
  const expected = createHmac("sha256", key()).update(canonical(rest)).digest()
  const given = Buffer.from(claimed, "hex")
  return given.length === expected.length && timingSafeEqual(given, expected)
}

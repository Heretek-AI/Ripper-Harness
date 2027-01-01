// Keeps every path that comes from the command line or a manifest inside the folders the suite may touch.
import { tmpdir } from "node:os"
import { resolve, sep } from "node:path"

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/

/** Confines a CLI path argument to untainted roots (cwd, tmpdir, or $SUITE) via direct prefix checks. */
export function confineToRoots(target: string, label: string): string {
  if (target.includes("\0")) throw new Error(`${label} contains a null byte.`)
  const resolved = resolve(target)
  const cwdBase = resolve(process.cwd())
  if (resolved === cwdBase) return cwdBase
  if (resolved.startsWith(`${cwdBase}${sep}`)) return resolved
  const tmpBase = resolve(tmpdir())
  if (resolved === tmpBase) return tmpBase
  if (resolved.startsWith(`${tmpBase}${sep}`)) return resolved
  const envSuite = process.env.SUITE
  if (envSuite) {
    const suiteBase = resolve(envSuite)
    if (resolved === suiteBase) return suiteBase
    if (resolved.startsWith(`${suiteBase}${sep}`)) return resolved
  }
  throw new Error(`${label} ("${resolved}") must stay inside cwd, tmpdir, or $SUITE.`)
}

export function assertWithin(base: string, target: string, label: string): string {
  if (target.includes("\0")) throw new Error(`${label} contains a null byte.`)
  const root = resolve(base)
  const resolved = resolve(root, target)
  if (resolved === root) return root
  if (!resolved.startsWith(`${root}${sep}`)) throw new Error(`${label} ("${resolved}") is outside "${root}".`)
  return resolved
}

export function safeSegment(name: string, label: string): string {
  if (!SAFE_SEGMENT.test(name) || name.includes("..")) throw new Error(`Invalid ${label} "${name}".`)
  return name
}

// Paths and copies: what comes from the command line stays inside the folders the suite may touch.
import { cp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, relative, resolve, sep } from "node:path"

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

const DEPENDENCIES = new Set(["node_modules", ".venv", "vendor"])

/**
 * Copies a checkout without its installed dependencies, which benches mount from the original.
 * A folder of that name which is under version control is source and comes along. Links stay as they are.
 */
export async function copyWithoutDependencies(from: string, to: string): Promise<void> {
  const proc = Bun.spawn(["git", "-C", from, "ls-files"], { stdout: "pipe", stderr: "ignore" })
  const tracked = new Set<string>()
  for (const file of (await new Response(proc.stdout).text()).split("\n")) {
    const parts = file.split("/")
    for (const [at, part] of parts.entries()) if (DEPENDENCIES.has(part)) tracked.add(parts.slice(0, at + 1).join("/"))
  }
  const installed = (path: string) => DEPENDENCIES.has(basename(path)) && !tracked.has(relative(from, path))
  await cp(from, to, { recursive: true, verbatimSymlinks: true, filter: (path) => !installed(path) })
}

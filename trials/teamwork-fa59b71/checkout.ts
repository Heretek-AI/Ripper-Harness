import { mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Bench, findJail } from "../../src/core/bench.ts"
import type { Raise } from "../../src/core/proof.ts"
import { pathsOf, survey } from "../../src/core/tree.ts"

interface Checkout {
  root: string
  paths: string[]
}

/** The project at one commit, in a directory of its own. */
export async function checkout(clone: string, commit: string): Promise<Checkout> {
  const root = join(tmpdir(), `teamwork-${commit.slice(0, 7)}`)
  if (!(await Bun.file(join(root, "package.json")).exists())) {
    await mkdir(root, { recursive: true })
    const script = 'git -C "$1" archive "$2" | tar -x -C "$3"'
    const { exitCode, stderr } = Bun.spawnSync(["sh", "-c", script, "sh", clone, commit, root])
    if (exitCode !== 0) throw new Error(stderr.toString())
  }
  return { root, paths: pathsOf(await survey(root), "source", "config") }
}

export const benches =
  ({ root, paths }: Checkout): Raise =>
  (rewrite) =>
    Bench.raise({ root, paths, jail: findJail(false), ...(rewrite && { rewrite }) })

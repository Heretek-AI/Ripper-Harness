// What a repository contains, sorted by how much it deserves to be believed.
import { createHash } from "node:crypto"
import { lstat, readdir, readFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { familyOf } from "./lex.ts"

/**
 * source  runs, so it can be questioned
 * config  read by tools, so it can be questioned
 * test    somebody's opinion of what the source should do
 * word    prose: docs, changelogs, agent instructions, previous agents' notes
 * other   assets and lockfiles
 */
export type Kind = "source" | "config" | "test" | "word" | "other"

export interface TreeFile {
  path: string
  kind: Kind
  size: number
  hash: string
}

export interface Tree {
  root: string
  files: TreeFile[]
  /** One hash over every path and content: the exact state a result is true of. */
  print: string
}

const TEST_PATH =
  /(^|\/)(tests?|__tests__|specs?|e2e|testdata)\/|[._-](test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|rb)$|(^|\/)(test_[^/]+|conftest)\.py$/i
const WORD_PATH =
  /\.(md|mdx|markdown|rst|adoc|txt)$|(^|\/)(LICENSE|NOTICE|AUTHORS|CHANGELOG|\.cursorrules)[^/]*$|(^|\/)(\.claude|\.cursor|\.opencode|\.factory|\.codex|\.agents)\//i
const LOCK =
  /(^|\/)(bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock)$/
const CONFIG = /\.(json|jsonc|ya?ml|toml|ini|cfg|conf|env\.example|mod|gradle|properties)$|(^|\/)\.[\w-]+rc$/
/** Directories that tools fill. Passed over unless somebody put them under version control. */
export const ARTIFACTS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  "coverage",
])
/** Bigger than this, a file is copied to benches but never read as code. */
const MAX_TEXT = 1_500_000
const MAX_FILE = 50_000_000

export function kindOf(path: string): Kind {
  if (LOCK.test(path)) return "other"
  // requirements.txt is read by a tool, whatever its extension says.
  if (/(^|\/)(requirements[^/]*|CMakeLists)\.txt$/.test(path)) return "config"
  if (WORD_PATH.test(path)) return "word"
  if (TEST_PATH.test(path)) return "test"
  if (familyOf(path)) return "source"
  return CONFIG.test(path) ? "config" : "other"
}

export async function survey(root: string, known?: string[]): Promise<Tree> {
  const paths = known ?? (await gitFiles(root)) ?? (await walk(root))
  const files: TreeFile[] = []
  for (const path of paths.filter((p) => !p.startsWith(".ripper/")).sort()) {
    const info = await lstat(join(root, path)).catch(() => undefined)
    if (!info?.isFile() || info.size > MAX_FILE) continue
    files.push({
      path,
      kind: info.size > MAX_TEXT ? "other" : kindOf(path),
      size: info.size,
      hash: sha(await readFile(join(root, path))),
    })
  }
  return { root, files, print: sha(files.map((f) => `${f.path}\0${f.hash}`).join("\n")) }
}

export function sha(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex").slice(0, 24)
}

export const pathsOf = (tree: Tree, ...kinds: Kind[]): string[] =>
  tree.files.filter((f) => kinds.includes(f.kind)).map((f) => f.path)

async function gitFiles(root: string): Promise<string[] | undefined> {
  const proc = Bun.spawn(["git", "ls-files", "-co", "--exclude-standard", "-z"], {
    cwd: root,
    stdout: "pipe",
    stderr: "ignore",
  })
  const out = await new Response(proc.stdout).text()
  return (await proc.exited) === 0 ? out.split("\0").filter(Boolean) : undefined
}

async function walk(root: string, dir = ""): Promise<string[]> {
  const entries = await readdir(join(root, dir), { withFileTypes: true })
  const nested = entries.map(async (entry) => {
    const path = dir ? `${dir}/${entry.name}` : entry.name
    if (entry.isDirectory()) return ARTIFACTS.has(basename(path)) ? [] : walk(root, path)
    return entry.isFile() ? [path] : []
  })
  return (await Promise.all(nested)).flat()
}

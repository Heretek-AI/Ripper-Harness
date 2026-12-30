// What a repository contains, sorted by how much it deserves to be believed.
import { createHash } from "node:crypto"
import { lstat, readdir, readFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { familyOf } from "./lex.ts"

/**
 * source  runs, so it can be questioned
 * config  read by tools, so it can be questioned
 * prompt  what this project tells the agents it runs. It is part of the product, and no line of it is enforced
 * test    somebody's opinion of what the source should do
 * word    prose: docs, changelogs, instructions for whoever works on the project, previous agents' notes
 * other   assets and lockfiles
 */
export type Kind = "source" | "config" | "prompt" | "test" | "word" | "other"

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

/** Written for people, whatever a program does with files of that name. */
const FOR_PEOPLE =
  /(^|\/)(README|CHANGELOG|HISTORY|LICENSE|NOTICE|AUTHORS|CONTRIBUTING|SECURITY|AGENTS|CLAUDE|GEMINI)[^/]*$/i
const PROMPT_PLACE = /^(agent|command|prompt|skill|mode|persona|role)s?$/i
/** A hidden folder holds what somebody told his own tools. */
function isPromptPlace(path: string): boolean {
  const places = path.split("/")
  return !places.some((place) => place.startsWith(".")) && places.slice(0, -1).some((place) => PROMPT_PLACE.test(place))
}
/** A text that code loads from beside itself: `import HELP from "./help.txt"`, `//go:embed prompts/*.md`. */
const LOADED = [/["'`](\.{1,2}\/[\w./@-]+\.(?:txt|mdx?|markdown))["'`]/g, /go:embed\s+(?:all:)?([\w./-]+)/g]

/** Some prose is part of the program: texts that the code loads, and what it tells its own agents. */
function promoted({ path }: TreeFile, body: Buffer, loaded: readonly string[]): Kind {
  if (FOR_PEOPLE.test(path) || TEST_PATH.test(path)) return "word"
  if (isPromptPlace(path) && /^---\r?\n[\s\S]*?\n---/.test(body.toString("utf8"))) return "prompt"
  return loaded.some((from) => path === from || path.startsWith(`${from}/`)) ? "config" : "word"
}

export async function survey(root: string, known?: string[]): Promise<Tree> {
  const paths = known ?? (await gitFiles(root)) ?? (await walk(root))
  const files: TreeFile[] = []
  const words = new Map<TreeFile, Buffer>()
  const loaded = new Set<string>()
  for (const path of paths.filter((p) => !p.startsWith(".ripper/")).sort()) {
    const info = await lstat(join(root, path)).catch(() => undefined)
    if (!info?.isFile() || info.size > MAX_FILE) continue
    const body = await readFile(join(root, path))
    const file: TreeFile = {
      path,
      kind: info.size > MAX_TEXT ? "other" : kindOf(path),
      size: info.size,
      hash: sha(body),
    }
    files.push(file)
    if (file.kind === "word") words.set(file, body)
    if (file.kind !== "source") continue
    const text = body.toString("utf8")
    for (const [, beside] of LOADED.flatMap((load) => [...text.matchAll(load)]))
      loaded.add(join(dirname(path), beside!).replace(/\/$/, ""))
  }
  for (const [file, body] of words) file.kind = promoted(file, body, [...loaded])
  return { root, files, print: sha(files.map((f) => `${f.path}\0${f.hash}`).join("\n")) }
}

export function sha(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex").slice(0, 24)
}

/** What the project is, as opposed to what anybody says about it. */
export const PRODUCT: Kind[] = ["source", "config", "prompt"]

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

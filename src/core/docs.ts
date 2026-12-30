// Cross-examines documentation without a model.
//
// Prose makes checkable statements all the time: this file exists, this script
// runs, this flag is accepted, this function is there. Each check below only
// speaks when the repository itself contradicts the document.
import { readFile } from "node:fs/promises"
import { dirname, join, normalize } from "node:path"
import { pathsOf, type Tree } from "./tree.ts"
import { lineAt } from "./veil.ts"

export interface Lie {
  doc: string
  line: number
  /** The words in the document. */
  says: string
  /** What the repository shows instead. */
  shows: string
  check: "file" | "script" | "link" | "symbol" | "flag" | "comment"
}

/** Records of the past may name things that are gone. That is their job. */
const HISTORY =
  /(^|\/)(CHANGELOG|HISTORY|RELEASE|NOTICE|NOTES|LICENSE|AUTHORS)|(^|\/)(adr|adrs|decisions|release-notes|archive|changelogs?|roadmap|plans?|skills|vendor)\/|(^|\/)[0-9a-f]{32,}\./i
const CODE_EXT =
  /\.(tsx?|jsx?|[cm]?[jt]s|py|go|rs|java|rb|php|sh|json|ya?ml|toml|css|html|sql|vue|svelte|kt|swift|c|h|cpp|md)$/
const PLACEHOLDER = /[<>{}$*…|]|\.\.\.|^~|^\/|:\/\/|^@|^(path|foo|bar|example|your)\b|\b(foo|my|your)[a-z-]*\b|AppName/i
/** Names every runner answers to without a script being declared. */
const BUILTIN = new Set([
  "install", "i", "ci", "add", "remove", "publish", "pack", "init", "x", "exec", "dlx", "create", "link", "update", "upgrade", "login",
  "whoami", "view", "audit", "outdated", "why", "info", "run", "pm", "test", "build", "version", "config", "cache", "workspace", "workspaces", "help",
]) // biome-ignore format: one list

export async function crossExamine(tree: Tree): Promise<Lie[]> {
  const docs = pathsOf(tree, "word").filter((path) => /\.(md|mdx|markdown)$/i.test(path) && !HISTORY.test(path))
  if (docs.length === 0) return []
  const facts = await gatherFacts(tree)
  const lies = await Promise.all(
    docs.map(async (doc) => examine(doc, await readFile(join(tree.root, doc), "utf8"), facts)),
  )
  return dropIgnored(tree.root, lies.flat())
}

/** A path git ignores is made at run time. Its absence from the tree proves nothing. */
async function dropIgnored(root: string, lies: Lie[]): Promise<Lie[]> {
  const target = (lie: Lie) => normalize(lie.check === "link" ? join(dirname(lie.doc), lie.says) : lie.says)
  const skip = await ignored(root, lies.filter((lie) => lie.check === "file" || lie.check === "link").map(target))
  return lies.filter((lie) => !skip.has(target(lie)))
}

/** The paths among these that git is told not to track. */
export async function ignored(root: string, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set()
  const proc = Bun.spawn(["git", "check-ignore", "--no-index", "--stdin", "-z"], {
    cwd: root,
    stdin: new Blob([paths.join("\0")]),
    stdout: "pipe",
    stderr: "ignore",
  })
  return new Set((await new Response(proc.stdout).text()).split("\0").filter(Boolean))
}

interface Facts {
  exists: (path: string) => boolean
  basenames: Map<string, string[]>
  topDirs: Set<string>
  scripts: Set<string>
  hasPackageJson: boolean
  makeTargets: Set<string>
  /** Every identifier-like word outside prose. */
  words: Set<string>
  /** Prefixes this project gives its own constants, such as `ES_`. */
  prefixes: Set<string>
  bins: string[]
}

async function gatherFacts(tree: Tree): Promise<Facts> {
  const paths = new Set(tree.files.map((f) => f.path))
  const dirs = new Set<string>()
  const basenames = new Map<string, string[]>()
  for (const path of paths) {
    for (let dir = dirname(path); dir !== "." && !dirs.has(dir); dir = dirname(dir)) dirs.add(dir)
    const base = path.slice(path.lastIndexOf("/") + 1)
    basenames.set(base, [...(basenames.get(base) ?? []), path])
  }
  const words = new Set<string>()
  const scripts = new Set<string>()
  const makeTargets = new Set<string>()
  const bins: string[] = []
  let hasPackageJson = false
  await Promise.all(
    tree.files
      .filter((f) => f.kind !== "word" && f.size < 400_000)
      .map(async ({ path }) => {
        const text = await readFile(join(tree.root, path), "utf8")
        for (const word of text.match(/[A-Za-z_$][\w$-]*/g) ?? []) {
          words.add(word)
          if (word.includes("-")) for (const part of word.split("-")) words.add(part)
        }
        if (/(^|\/)package\.json$/.test(path)) {
          hasPackageJson = true
          const manifest = json(text)
          for (const name of Object.keys(manifest?.scripts ?? {})) scripts.add(name)
          if (manifest?.bin)
            bins.push(
              ...(typeof manifest.bin === "string"
                ? [String(manifest.name).split("/").at(-1)!]
                : Object.keys(manifest.bin)),
            )
        }
        if (/(^|\/)(GNU)?[Mm]akefile$|\.mk$/.test(path))
          for (const m of text.matchAll(/^([\w./-]+):/gm)) makeTargets.add(m[1]!)
      }),
  )
  const prefixes = Map.groupBy(
    [...words].filter((w) => /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(w)),
    (w) => w.split("_")[0]!,
  )
  return {
    prefixes: new Set([...prefixes].filter(([, members]) => members.length >= 3).map(([prefix]) => prefix)),
    exists: (path) => paths.has(path) || dirs.has(path),
    basenames,
    topDirs: new Set([...dirs].map((d) => d.split("/")[0]!)),
    scripts,
    hasPackageJson,
    makeTargets,
    words,
    bins,
  }
}

function examine(doc: string, text: string, facts: Facts): Lie[] {
  const lies: Lie[] = []
  const seen = new Set<string>()
  const accuse = (offset: number, check: Lie["check"], says: string, shows: string) => {
    if (seen.has(`${check}:${says}`)) return
    seen.add(`${check}:${says}`)
    lies.push({ doc, line: lineAt(text, offset), says, shows, check })
  }
  const resolves = (path: string) => {
    const bare = path.replace(/\/$/, "")
    // Documents name paths from the root, from themselves, or from a package: any one that works is enough.
    for (let dir = dirname(doc); ; dir = dirname(dir)) {
      if (facts.exists(normalize(join(dir, bare)))) return true
      if (dir === ".") break
    }
    return [...(facts.basenames.get(bare.split("/").at(-1)!) ?? [])].some((p) => p.endsWith(`/${bare}`))
  }

  for (const m of text.matchAll(/\]\((?!https?:|mailto:|#|<)([^)\s#?]+)[^)]*\)/g)) {
    const target = decodeURI(m[1]!)
    if (PLACEHOLDER.test(target) || resolves(target.replace(/^\.\//, ""))) continue
    accuse(m.index, "link", target, "nothing at that path")
  }

  for (const m of codeSpans(text)) {
    const code = m.code.trim()
    const path = code.replace(/^\.\//, "").replace(/[:#]L?\d+(-L?\d+)?$/, "")
    if (/^[\w.@-]+(\/[\w.@-]+)+\/?$/.test(path) && !PLACEHOLDER.test(path)) {
      const base = path.replace(/\/$/, "").split("/").at(-1)!
      // Only a path that clearly means this repository can be wrong about it.
      if (facts.topDirs.has(path.split("/")[0]!) && (CODE_EXT.test(path) || path.endsWith("/")) && !resolves(path)) {
        const moved = facts.basenames.get(base)
        accuse(m.at, "file", path, moved ? `moved to ${moved[0]}` : "no such file")
      }
    }
    const name = /^([A-Za-z_$][\w$]{3,})\(\)$/.exec(code)?.[1] ?? /^([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)$/.exec(code)?.[1]
    // Another project's environment variable is not ours to find, so constants must carry one of our prefixes.
    if (name && !facts.words.has(name) && (code.endsWith("()") || facts.prefixes.has(name.split("_")[0]!)))
      accuse(m.at, "symbol", code, "that name appears nowhere in the code")
    for (const run of code.matchAll(/(?:^|&&\s*|\n\s*|\$ )(npm|pnpm|yarn|bun)\s+run\s+([\w:.-]+)(?![\w/])/g)) {
      const script = run[2]!
      if (facts.hasPackageJson && !/^-|\./.test(script) && !facts.scripts.has(script) && !BUILTIN.has(script))
        accuse(m.at + run.index, "script", `${run[1]} run ${script}`, "no package.json declares that script")
    }
    for (const run of code.matchAll(/(?:^|&&\s*|\n\s*|\$ )make\s+([a-z][\w-]*)/g))
      if (facts.makeTargets.size > 0 && !facts.makeTargets.has(run[1]!))
        accuse(m.at + run.index, "script", `make ${run[1]}`, "no Makefile has that target")
    for (const bin of facts.bins)
      for (const line of code.matchAll(new RegExp(`(?:^|\\n)\\s*(?:\\$ |npx |bunx )?${literal(bin)}\\s[^\\n]*`, "g")))
        for (const flag of line[0].split(/\s#/)[0]!.matchAll(/\s--([a-z][\w-]{2,})/g))
          if (!facts.words.has(flag[1]!) && !facts.words.has(camel(flag[1]!)))
            accuse(m.at + line.index, "flag", `${bin} --${flag[1]}`, "that flag appears nowhere in the code")
  }
  return condense(lies)
}

/** A document about somebody else's product can miss forty names for one reason. Say it once. */
function condense(lies: Lie[]): Lie[] {
  const families = Map.groupBy(lies, (lie) =>
    lie.check === "symbol" && lie.says.includes("_") ? lie.says.split("_")[0]! : lie,
  )
  return [...families.values()].map(([first, ...rest]) =>
    rest.length === 0
      ? first!
      : {
          ...first!,
          says: `${first!.says} and ${rest.length} more ${first!.says.split("_")[0]}_ names`,
          shows: "none of them appear in the code",
        },
  )
}

/** Inline code and fenced blocks, with their offsets. */
function codeSpans(text: string): { code: string; at: number }[] {
  const spans: { code: string; at: number }[] = []
  const prose = text.replace(
    /^([ \t]*)(```+|~~~+)([^\n]*)\n([\s\S]*?)^\1\2[ \t]*$/gm,
    (whole, _i, _f, info: string, body: string, at: number) => {
      if (/^(sh|bash|shell|console|zsh|)$/i.test(info.trim())) spans.push({ code: body, at: at + whole.indexOf(body) })
      return whole.replace(/[^\n]/g, " ")
    },
  )
  for (const m of prose.matchAll(/(?<!`)`([^`\n]+)`(?!`)/g)) spans.push({ code: m[1]!, at: m.index })
  return spans
}

const camel = (flag: string) => flag.replace(/-(\w)/g, (_, c: string) => c.toUpperCase())
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

function json(
  text: string,
): { name?: string; scripts?: Record<string, string>; bin?: string | Record<string, string> } | undefined {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

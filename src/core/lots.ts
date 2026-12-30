// Cuts the repository into pieces small enough to be read properly.
//
// One session told to "review the repo" skims it. PROBE measured roughly ten
// times the recall when each group of files got a session of its own.
import { dirname, join, normalize } from "node:path"
import { familyOf } from "./lex.ts"
import type { Tree } from "./tree.ts"
import { pathsOf } from "./tree.ts"

export interface Lot {
  id: string
  files: { path: string; lines: number }[]
  lines: number
  /** Branches, size and dependants. Decides who is read first when the budget will not cover everything. */
  risk: number
}

export async function cutLots(tree: Tree, scope: string[] = [], size = 900): Promise<Lot[]> {
  const inScope = (path: string) =>
    scope.length === 0 || scope.some((s) => path === s || path.startsWith(`${s.replace(/\/$/, "")}/`))
  const paths = pathsOf(tree, "source")
  const texts = new Map(
    await Promise.all(paths.map(async (path) => [path, await Bun.file(join(tree.root, path)).text()] as const)),
  )
  const imports = new Map(paths.map((path) => [path, importsOf(path, texts.get(path)!, texts)]))
  const dependants = new Map<string, number>()
  for (const targets of imports.values())
    for (const target of targets) dependants.set(target, (dependants.get(target) ?? 0) + 1)

  const pending = new Set(paths.filter((path) => inScope(path) && texts.get(path)!.trim() !== ""))
  const lots: Lot[] = []
  const measure = (path: string) => texts.get(path)!.split("\n").length
  for (const seed of [...pending]) {
    if (!pending.delete(seed)) continue
    const files = [{ path: seed, lines: measure(seed) }]
    let lines = files[0]!.lines
    // Neighbours a file imports come along first, then the rest of its directory.
    const near = [...imports.get(seed)!, ...[...pending].filter((path) => dirname(path) === dirname(seed))]
    for (const path of near) {
      if (!pending.has(path)) continue
      const length = measure(path)
      if (lines + length > size) continue
      pending.delete(path)
      files.push({ path, lines: length })
      lines += length
    }
    const risk = files.reduce(
      (sum, f) => sum + branches(texts.get(f.path)!) + f.lines / 40 + 4 * (dependants.get(f.path) ?? 0),
      0,
    )
    lots.push({ id: "", files, lines, risk: Math.round(risk) })
  }
  return lots.sort((a, b) => b.risk - a.risk).map((lot, i) => ({ ...lot, id: `L${String(i + 1).padStart(2, "0")}` }))
}

const branches = (text: string) =>
  text.match(/\b(if|for|while|case|catch|except|elif|await|unsafe|exec|eval|spawn)\b|&&|\|\||\?\?/g)?.length ?? 0

const GUESSES = [
  "",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".py",
  "/index.ts",
  "/index.tsx",
  "/index.js",
  "/__init__.py",
]

/** Where `@/thing` may point: the thing, or its src, in every directory above the file. */
function aliased(path: string, rest: string): string[] {
  const above: string[] = []
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    above.push(join(dir, rest), join(dir, "src", rest))
    if (dir === ".") return above
  }
}

function pythonImports(path: string, text: string): string[] {
  const names = (list: string) => list.replace(/#.*|\bas +\w+/g, "").match(/[.\w]+/g) ?? []
  const lines = text.split("\n").map((line) => line.trim())
  return lines.flatMap((line, i) => {
    const [word, module = "", then, ...rest] = line.split(/\s+/)
    if (word === "import") return names(line.slice(6)).map((name) => name.replaceAll(".", "/"))
    if (word !== "from" || !then?.startsWith("import")) return []
    let list = [then.slice(6), ...rest].join(" ")
    for (let n = i + 1; list.includes("(") && !list.includes(")") && n < lines.length; n++) list += `\n${lines[n]}`
    const inside = module.replace(/^\.+/, "")
    const dots = module.length - inside.length
    const from = inside.replaceAll(".", "/")
    const base = dots > 0 ? join(dirname(path), "../".repeat(dots - 1), from) : from
    // What follows `import` may be a module of its own.
    return [base, ...names(list).map((member) => join(base, member))]
  })
}

/** Files of this repository that a file imports by relative path or by the usual alias. */
export function importsOf(path: string, text: string, known: { has: (path: string) => boolean }): string[] {
  const python = familyOf(path) === "python"
  const specs = python
    ? pythonImports(path, text)
    : [...text.matchAll(/(?:from|import|require)\s*\(?\s*["'](\.{1,2}|[@~#])(\/[^"']+)["']/g)].flatMap(
        ([, root, rest]) => (root!.startsWith(".") ? join(dirname(path), root! + rest!) : aliased(path, rest!)),
      )
  const found = specs.flatMap((spec) => {
    const base = normalize(spec)
    const candidates = [...GUESSES.map((g) => base + g), base.replace(/\.js$/, ".ts"), base.replace(/\.jsx$/, ".tsx")]
    // Python also imports from the file's own directory.
    if (python) candidates.push(...GUESSES.map((g) => join(dirname(path), base) + g))
    const hit = candidates.find((c) => known.has(c))
    return hit && hit !== path ? [hit] : []
  })
  return [...new Set(found)]
}

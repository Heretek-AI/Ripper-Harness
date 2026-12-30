// Cuts the repository into pieces small enough to be read properly.
//
// One session told to "review the repo" skims it. PROBE measured roughly ten
// times the recall when each group of files got a session of its own.
import { dirname, join, normalize } from "node:path"
import { familyOf } from "./lex.ts"
import type { Tree } from "./tree.ts"
import { pathsOf } from "./tree.ts"

/** A file, or a stretch of one that is too long for a single reader. */
export interface Part {
  path: string
  from: number
  lines: number
  whole: boolean
}

export interface Lot {
  id: string
  files: Part[]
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
  const whole = (path: string): Part => ({ path, from: 1, lines: measure(path), whole: true })
  const riskOf = (files: Part[]) =>
    Math.round(
      files.reduce(
        (sum, f) => sum + branches(stretch(texts.get(f.path)!, f)) + f.lines / 40 + 4 * (dependants.get(f.path) ?? 0),
        0,
      ),
    )
  const add = (files: Part[], lines: number) => lots.push({ id: "", files, lines, risk: riskOf(files) })
  /** A lot of its own for a file, with as many of its neighbours as fit. */
  const gather = (seed: string): void => {
    let lines = measure(seed)
    const files = [whole(seed)]
    // Neighbours a file imports come along first, then the rest of its directory.
    const near = [...imports.get(seed)!, ...[...pending].filter((path) => dirname(path) === dirname(seed))]
    for (const path of near) {
      if (!pending.has(path)) continue
      const length = measure(path)
      if (lines + length > size) continue
      pending.delete(path)
      files.push(whole(path))
      lines += length
    }
    add(files, lines)
  }
  for (const seed of [...pending]) {
    if (!pending.delete(seed)) continue
    if (measure(seed) <= size) gather(seed)
    else
      for (const { from, lines } of stretches(texts.get(seed)!, size))
        add([{ path: seed, from, lines, whole: false }], lines)
  }
  return lots.sort((a, b) => b.risk - a.risk).map((lot, i) => ({ ...lot, id: `L${String(i + 1).padStart(2, "0")}` }))
}

/** The lines of a file that a part covers. */
export const stretch = (text: string, { from, lines }: Part): string =>
  text
    .split("\n")
    .slice(from - 1, from - 1 + lines)
    .join("\n")

/** Where a share that starts at `at` had best end: where the code is least indented. */
function seamAfter(all: string[], at: number, size: number): number {
  const left = all.length - at
  if (left <= size) return all.length
  // Aiming at equal shares keeps the last one from being a stub.
  const share = Math.ceil(left / Math.ceil(left / size))
  let best = Number.POSITIVE_INFINITY
  let end = at + share
  for (let n = at + Math.ceil(share / 2); n <= at + size; n++) {
    const line = all[n]!
    if (!line.trim() || /^\s*([)\]}]|end\b)/.test(line)) continue
    // A comment belongs to what follows it, so a line after a gap is the better place.
    const cost = /^\s*/.exec(line)![0].length * 2 + (all[n - 1]!.trim() ? 1 : 0)
    if (cost > best) continue
    best = cost
    end = n
  }
  return end
}

/** Cuts a long file so that as few functions as possible are torn apart. */
function stretches(text: string, size: number): { from: number; lines: number }[] {
  const all = text.split("\n")
  const parts: { from: number; lines: number }[] = []
  let at = 0
  while (at < all.length) {
    const end = seamAfter(all, at, size)
    parts.push({ from: at + 1, lines: end - at })
    at = end
  }
  return parts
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

// Semantics-preserving code disguise for memory-contamination checks (#12 Guard 3).
//
// Renames private/local identifiers deterministically and strips comments without altering
// exports, public property keys, class methods, or runtime behaviour. Go renames are
// coordinated across every file in the same package directory so cross-file calls stay valid.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { CODE, familyOf, lex } from "../../src/core/lex.ts"
import { field, isNode, type Node, nameOf, nodesIn, syntaxOf, walk } from "../../src/core/syntax.ts"
import { sha } from "../../src/core/tree.ts"
import { veil } from "../../src/core/veil.ts"

const JS_BUILTINS = new Set([
  "arguments",
  "Array",
  "BigInt",
  "Boolean",
  "Buffer",
  "Bun",
  "console",
  "crypto",
  "Date",
  "Error",
  "eval",
  "fetch",
  "Function",
  "globalThis",
  "Infinity",
  "JSON",
  "Map",
  "Math",
  "NaN",
  "Number",
  "Object",
  "performance",
  "process",
  "Promise",
  "Proxy",
  "Reflect",
  "RegExp",
  "Response",
  "Request",
  "Set",
  "String",
  "Symbol",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "Uint8Array",
  "URL",
  "undefined",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "queueMicrotask",
  "structuredClone",
  "TextDecoder",
  "TextEncoder",
])

const PY_GO_KEYWORDS = new Set([
  "and",
  "as",
  "assert",
  "async",
  "await",
  "break",
  "case",
  "chan",
  "class",
  "const",
  "continue",
  "def",
  "default",
  "defer",
  "del",
  "elif",
  "else",
  "err",
  "except",
  "false",
  "False",
  "finally",
  "for",
  "from",
  "func",
  "global",
  "go",
  "goto",
  "if",
  "import",
  "in",
  "init",
  "int",
  "interface",
  "is",
  "lambda",
  "len",
  "main",
  "make",
  "map",
  "nil",
  "None",
  "nonlocal",
  "not",
  "or",
  "package",
  "pass",
  "raise",
  "range",
  "return",
  "select",
  "self",
  "cls",
  "str",
  "string",
  "struct",
  "switch",
  "true",
  "True",
  "try",
  "type",
  "var",
  "while",
  "with",
  "yield",
  "bool",
  "byte",
  "error",
  "float",
  "list",
  "dict",
  "set",
  "tuple",
])

export interface DisguiseResult {
  text: string
  renamed: Record<string, string>
}

interface Edit {
  start: number
  end: number
  text: string
}

const byAlpha = (a: string, b: string) => a.localeCompare(b)

/** Deterministic opaque alias for an identifier so disguised runs stay reproducible. */
const aliasFor = (scope: string, name: string, seed: string, index: number) => {
  const digest = sha(`${seed}\0${scope}\0${name}`).slice(0, 6)
  return `v_${digest}_${index}`
}

/**
 * Disguises one source file without changing its observable behaviour:
 * - Strips comments in place (`veil`).
 * - In JS/TS, renames strictly private (non-exported) top-level declarations whose names
 *   are not shadowed or referenced in types/JSX.
 * - In Python, renames only module-level (column-0) `_helper` functions, never class methods.
 * - In Go, single-file mode only strips comments; package-wide Go renames happen in `disguiseDirectory`.
 */
export function disguiseSource(
  path: string,
  text: string,
  seed = "disguise",
  shared: ReadonlySet<string> = new Set(),
): DisguiseResult {
  const family = familyOf(path)
  if (!family) return { text, renamed: {} }
  const stripped = veil(path, text).text
  if (family === "js") return disguiseScript(path, stripped, seed)
  if (family === "python") return disguisePythonModule(path, stripped, seed, shared)
  return { text: stripped, renamed: {} }
}

function hasDynamicScope(program: Node): boolean {
  let dynamic = false
  walk(program, (node) => {
    if (node.type === "WithStatement" || (node.type === "Identifier" && field(node, "name") === "eval")) dynamic = true
  })
  return dynamic
}

function recordImportedNames(stmt: Node, imported: Set<string>): void {
  for (const spec of nodesIn(field(stmt, "specifiers"))) {
    const local = nameOf(field(spec, "local"))
    if (local) imported.add(local)
  }
}

function recordPrivateCandidates(stmt: Node, candidates: Set<string>): void {
  for (const name of declaredNames(stmt)) {
    if (name.length >= 3 && !JS_BUILTINS.has(name)) candidates.add(name)
  }
}

function collectTopLevelCandidates(body: Node[]): Set<string> {
  const exported = new Set<string>()
  const imported = new Set<string>()
  const candidates = new Set<string>()
  for (const stmt of body) {
    if (stmt.type === "ImportDeclaration") recordImportedNames(stmt, imported)
    else if (stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration")
      recordExportedNames(stmt, exported)
    else if (stmt.type === "FunctionDeclaration" || stmt.type === "VariableDeclaration")
      recordPrivateCandidates(stmt, candidates)
  }
  for (const name of [...exported, ...imported]) candidates.delete(name)
  return candidates
}

function recordExportedNames(stmt: Node, exported: Set<string>): void {
  const decl = field(stmt, "declaration")
  if (isNode(decl)) for (const name of declaredNames(decl)) exported.add(name)
  for (const spec of nodesIn(field(stmt, "specifiers"))) {
    const local = nameOf(field(spec, "local"))
    const exp = nameOf(field(spec, "exported"))
    if (local) exported.add(local)
    if (exp) exported.add(exp)
  }
}

interface ScriptContext {
  shadowed: Set<string>
  propertyNodes: Set<Node>
  shorthandValues: Set<Node>
  typeNodes: Set<Node>
}

const FUNCTION_NODES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
])

function markPropertyNode(node: Node, ctx: ScriptContext): void {
  if (
    (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") &&
    field(node, "computed") === false
  ) {
    const prop = field(node, "property")
    if (isNode(prop)) ctx.propertyNodes.add(prop)
    return
  }
  if (node.type === "ObjectProperty") {
    const key = field(node, "key")
    const value = field(node, "value")
    if (field(node, "shorthand") === true && isNode(key) && isNode(value)) {
      ctx.shorthandValues.add(value)
      ctx.propertyNodes.add(key)
    } else if (field(node, "computed") === false && isNode(key)) {
      ctx.propertyNodes.add(key)
    }
    return
  }
  if (
    (node.type === "ObjectMethod" || node.type === "ClassMethod" || node.type === "ClassProperty") &&
    !field(node, "computed")
  ) {
    const key = field(node, "key")
    if (isNode(key)) ctx.propertyNodes.add(key)
  }
}

function collectIdentifiers(root: Node, target: Set<string>): void {
  walk(root, (inner) => {
    if (inner.type === "Identifier") target.add(String(field(inner, "name")))
  })
}

function analyzeScript(program: Node, body: Node[]): ScriptContext {
  const ctx: ScriptContext = {
    shadowed: new Set(),
    propertyNodes: new Set(),
    shorthandValues: new Set(),
    typeNodes: new Set(),
  }
  walk(program, (node) => {
    if (node.type.startsWith("TS") || node.type.startsWith("JSX")) {
      walk(node, (inner) => {
        ctx.typeNodes.add(inner)
        if (inner.type === "Identifier") ctx.shadowed.add(String(field(inner, "name")))
      })
      return false
    }
    markPropertyNode(node, ctx)
    if (FUNCTION_NODES.has(node.type)) {
      for (const param of nodesIn(field(node, "params"))) collectIdentifiers(param, ctx.shadowed)
    }
  })
  for (const stmt of body) {
    walk(stmt, (node) => {
      if (node === stmt) return
      if (node.type === "VariableDeclaration" || node.type === "FunctionDeclaration") {
        for (const name of declaredNames(node)) ctx.shadowed.add(name)
      } else if (node.type === "CatchClause") {
        const param = field(node, "param")
        if (isNode(param)) collectIdentifiers(param, ctx.shadowed)
      }
    })
  }
  return ctx
}

function disguiseScript(path: string, text: string, seed: string): DisguiseResult {
  const program = syntaxOf(path, text)
  if (!program || hasDynamicScope(program)) return { text, renamed: {} }
  const body = nodesIn(field(program, "body"))
  const candidates = collectTopLevelCandidates(body)
  if (candidates.size === 0) return { text, renamed: {} }

  const ctx = analyzeScript(program, body)
  for (const name of ctx.shadowed) candidates.delete(name)
  if (candidates.size === 0) return { text, renamed: {} }

  const renamed: Record<string, string> = Object.create(null)
  for (const [i, name] of [...candidates].sort(byAlpha).entries()) renamed[name] = aliasFor(path, name, seed, i)

  const edits: Edit[] = []
  walk(program, (node) => {
    if (ctx.typeNodes.has(node) || ctx.propertyNodes.has(node) || node.type !== "Identifier") return
    const name = String(field(node, "name"))
    const next = renamed[name]
    if (!next) return
    // Expand `{ foo }` into `{ foo: v_... }` so the emitted object key stays unchanged.
    edits.push({
      start: node.start,
      end: node.end,
      text: ctx.shorthandValues.has(node) ? `${name}: ${next}` : next,
    })
  })
  return { text: applyEdits(text, edits), renamed }
}

function declaredNames(node: Node): string[] {
  const names: string[] = []
  const collectPattern = (target: unknown) => {
    if (!isNode(target)) return
    walk(target, (inner) => {
      if (inner.type === "Identifier") names.push(String(field(inner, "name")))
      if (inner.type.startsWith("TS")) return false
    })
  }
  const inner = field(node, "declaration")
  if (isNode(inner)) return declaredNames(inner)
  if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") {
    const id = nameOf(field(node, "id"))
    if (id) names.push(id)
  } else if (node.type === "VariableDeclaration") {
    for (const decl of nodesIn(field(node, "declarations"))) collectPattern(field(decl, "id"))
  }
  return names
}

/** Renames strictly module-level (column-0) Python `_helper` functions so class methods stay intact. */
function disguisePythonModule(path: string, text: string, seed: string, shared: ReadonlySet<string>): DisguiseResult {
  const { zones } = lex(text, "python")
  const candidates = new Set<string>()
  for (const m of text.matchAll(/^def\s+(_[a-z][a-z0-9_]{2,})\s*\(/gm)) {
    const name = m[1]!
    if (zones[m.index] === CODE && !name.endsWith("__") && !PY_GO_KEYWORDS.has(name) && !shared.has(name))
      candidates.add(name)
  }
  if (candidates.size === 0) return { text, renamed: {} }

  const renamed: Record<string, string> = Object.create(null)
  for (const [i, name] of [...candidates].sort(byAlpha).entries()) renamed[name] = `_${aliasFor(path, name, seed, i)}`
  return { text: replaceCodeIdentifiers(text, zones, renamed), renamed }
}

function replaceCodeIdentifiers(text: string, zones: Uint8Array, renamed: Record<string, string>): string {
  const edits: Edit[] = []
  for (const m of text.matchAll(/[A-Za-z_]\w*/g)) {
    const name = m[0]
    const next = renamed[name]
    if (!next || zones[m.index] !== CODE) continue
    const before = text[m.index - 1] ?? ""
    const after = text[m.index + name.length] ?? ""
    // Never rename attribute accesses (`obj.name`) or Python keyword arguments (`name=`).
    if (before === "." || (after === "=" && text[m.index + name.length + 1] !== "=")) continue
    edits.push({ start: m.index, end: m.index + name.length, text: next })
  }
  return applyEdits(text, edits)
}

function scanGoFile(file: { text: string; zones: Uint8Array }, candidates: Set<string>, blocked: Set<string>): void {
  // Only top-level package functions (`func helper(`), never methods (`func (r *T) helper(`).
  for (const m of file.text.matchAll(/^func\s+([a-z]\w{3,})\s*\(/gm)) {
    const name = m[1]!
    if (file.zones[m.index] === CODE && !PY_GO_KEYWORDS.has(name)) candidates.add(name)
  }
  // Block any name used as a selector (`.name`) or struct key (`name:`) in the package.
  for (const m of file.text.matchAll(/(?:\.([a-z]\w{3,})\b|\b([a-z]\w{3,})\s*:)/g)) {
    if (file.zones[m.index] === CODE) blocked.add((m[1] ?? m[2])!)
  }
}

/** Coordinates package-wide unexported Go function renames across every `.go` file in one directory. */
async function disguiseGoPackage(
  dir: string,
  files: { rel: string; to: string; text: string }[],
  seed: string,
  outMap: Map<string, Record<string, string>>,
): Promise<void> {
  const lexed = files.map((f) => {
    const text = veil(f.rel, f.text).text
    return { ...f, text, zones: lex(text, "c").zones }
  })
  const candidates = new Set<string>()
  const blocked = new Set<string>()
  for (const f of lexed) scanGoFile(f, candidates, blocked)
  for (const name of blocked) candidates.delete(name)

  const renamed: Record<string, string> = Object.create(null)
  for (const [i, name] of [...candidates].sort(byAlpha).entries()) renamed[name] = aliasFor(dir, name, seed, i)
  const hasRenames = Object.keys(renamed).length > 0

  for (const f of lexed) {
    const body = hasRenames ? replaceCodeIdentifiers(f.text, f.zones, renamed) : f.text
    await writeFile(f.to, body)
    if (hasRenames) outMap.set(f.rel, renamed)
  }
}

function applyEdits(text: string, edits: Edit[]): string {
  const ordered = edits.toSorted((a, b) => b.start - a.start)
  let out = text
  for (const edit of ordered) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end)
  return out
}

const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "vendor"])

/** Underscore names that more than one Python file mentions: another module may import them, so they stay. */
async function sharedPythonNames(root: string): Promise<Set<string>> {
  const seen = new Set<string>()
  const shared = new Set<string>()
  for await (const path of new Bun.Glob("**/*.py").scan({ cwd: root })) {
    if (path.split("/").some((part) => SKIP_DIRS.has(part))) continue
    const names = new Set((await Bun.file(join(root, path)).text()).match(/\b_[a-z]\w{2,}/g))
    for (const name of names) (seen.has(name) ? shared : seen).add(name)
  }
  return shared
}

/**
 * Copies `srcDir` into `dstDir` and disguises source files under `scope` (all source files if empty).
 * Coordinates Go renames package-wide per directory so cross-file references stay valid.
 */
export async function disguiseDirectory(
  srcDir: string,
  dstDir: string,
  scope: string[] = [],
  seed = "disguise",
): Promise<Map<string, Record<string, string>>> {
  const inScope = (rel: string) =>
    scope.length === 0 || scope.some((s) => rel === s || rel.startsWith(`${s.replace(/\/$/, "")}/`))
  const map = new Map<string, Record<string, string>>()
  const goByDir = new Map<string, { rel: string; to: string; text: string }[]>()

  const shared = await sharedPythonNames(srcDir)

  const copyFileEntry = async (rel: string): Promise<void> => {
    const from = join(srcDir, rel)
    const to = join(dstDir, rel)
    await mkdir(dirname(to), { recursive: true })
    const bytes = await readFile(from)
    if (bytes.includes(0) || !familyOf(rel) || !inScope(rel)) {
      await writeFile(to, bytes)
      return
    }
    const text = bytes.toString("utf8")
    if (rel.endsWith(".go")) {
      const pkgDir = dirname(rel)
      goByDir.set(pkgDir, [...(goByDir.get(pkgDir) ?? []), { rel, to, text }])
      return
    }
    const result = disguiseSource(rel, text, seed, shared)
    await writeFile(to, result.text)
    if (Object.keys(result.renamed).length > 0) map.set(rel, result.renamed)
  }

  const visit = async (relDir: string): Promise<void> => {
    const entries = await readdir(join(srcDir, relDir), { withFileTypes: true })
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        await mkdir(join(dstDir, rel), { recursive: true })
        await visit(rel)
      } else if (entry.isFile()) {
        await copyFileEntry(rel)
      }
    }
  }

  await mkdir(dstDir, { recursive: true })
  await visit("")
  for (const [pkgDir, files] of goByDir) await disguiseGoPackage(pkgDir, files, seed, map)
  return map
}

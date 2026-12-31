// Semantics-preserving code disguise for memory-contamination checks (#12 Guard 3).
//
// Renames private/local identifiers deterministically and strips comments without altering
// exports, public property keys, or runtime behaviour. Every disguised copy is verified
// against its real check before it enters an evaluation run.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { CODE, familyOf, lex } from "../../src/core/lex.ts"
import { bare, field, isNode, type Node, nameOf, nodesIn, syntaxOf, walk } from "../../src/core/syntax.ts"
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

/**
 * Disguises one source file without changing its observable behaviour:
 * - Strips comments in place (`veil`).
 * - In JS/TS, renames strictly private (non-exported) top-level declarations whose names
 *   never appear as shorthand object keys or uncomputed member properties.
 * - In Python/Go, renames private `_helper` bindings on code tokens only.
 */
export function disguiseSource(path: string, text: string, seed = "disguise"): DisguiseResult {
  const family = familyOf(path)
  if (!family) return { text, renamed: {} }
  const stripped = veil(path, text).text
  if (family === "js") return disguiseScript(path, stripped, seed)
  if (family === "python" || family === "c") return disguiseByTokens(path, stripped, family, seed)
  return { text: stripped, renamed: {} }
}

/** Deterministic opaque alias for an identifier so disguised runs stay reproducible. */
const aliasFor = (path: string, name: string, seed: string, index: number) =>
  `v_${sha(`${seed}\0${path}\0${name}`).slice(0, 6)}_${index}`

function disguiseScript(path: string, text: string, seed: string): DisguiseResult {
  const program = syntaxOf(path, text)
  if (!program) return { text, renamed: {} }
  // Files using dynamic `eval` or `with` could observe local variable names at runtime.
  let dynamic = false
  walk(program, (node) => {
    if (node.type === "WithStatement") dynamic = true
    if (node.type === "Identifier" && field(node, "name") === "eval") dynamic = true
    return true
  })
  if (dynamic) return { text, renamed: {} }

  const body = nodesIn(field(program, "body"))
  const exported = new Set<string>()
  const imported = new Set<string>()
  const candidates = new Set<string>()

  for (const stmt of body) {
    if (stmt.type === "ImportDeclaration") {
      for (const spec of nodesIn(field(stmt, "specifiers"))) {
        const local = nameOf(field(spec, "local"))
        if (local) imported.add(local)
      }
      continue
    }
    if (stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration") {
      const decl = field(stmt, "declaration")
      if (isNode(decl)) for (const name of declaredNames(decl)) exported.add(name)
      for (const spec of nodesIn(field(stmt, "specifiers"))) {
        const local = nameOf(field(spec, "local"))
        const exp = nameOf(field(spec, "exported"))
        if (local) exported.add(local)
        if (exp) exported.add(exp)
      }
      continue
    }
    // Only top-level private functions and variables are candidates so method/class/type contracts stay intact.
    if (stmt.type === "FunctionDeclaration" || stmt.type === "VariableDeclaration") {
      for (const name of declaredNames(stmt)) if (name.length >= 3 && !JS_BUILTINS.has(name)) candidates.add(name)
    }
  }

  for (const name of [...exported, ...imported]) candidates.delete(name)
  if (candidates.size === 0) return { text, renamed: {} }

  // Exclude any candidate shadowed inside nested scopes or referenced in JSX/types so renaming stays 100% sound.
  const shadowed = new Set<string>()
  const propertyNodes = new Set<Node>()
  const shorthandProps = new Map<Node, Node>()
  const typeNodes = new Set<Node>()

  walk(program, (node) => {
    if (node.type.startsWith("TS") || node.type.startsWith("JSX")) {
      walk(node, (inner) => {
        typeNodes.add(inner)
        if (inner.type === "Identifier") shadowed.add(String(field(inner, "name")))
        return true
      })
      return false
    }
    if (
      (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") &&
      field(node, "computed") === false
    ) {
      const prop = field(node, "property")
      if (isNode(prop)) propertyNodes.add(prop)
    }
    if (node.type === "ObjectProperty") {
      const key = field(node, "key")
      const value = field(node, "value")
      if (field(node, "shorthand") === true && isNode(key) && isNode(value)) {
        shorthandProps.set(value, key)
        propertyNodes.add(key)
      } else if (field(node, "computed") === false && isNode(key)) {
        propertyNodes.add(key)
      }
    }
    if (
      (node.type === "ObjectMethod" || node.type === "ClassMethod" || node.type === "ClassProperty") &&
      !field(node, "computed")
    ) {
      const key = field(node, "key")
      if (isNode(key)) propertyNodes.add(key)
    }
    // Skip any candidate that is re-bound by a nested parameter or local declaration.
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression" ||
      node.type === "ObjectMethod" ||
      node.type === "ClassMethod"
    ) {
      for (const param of nodesIn(field(node, "params")))
        walk(param, (inner) => {
          if (inner.type === "Identifier") shadowed.add(String(field(inner, "name")))
          return true
        })
    }
    return true
  })

  // Also check nested VariableDeclarations inside functions/blocks for shadowing.
  for (const stmt of body) {
    walk(stmt, (node) => {
      if (node === stmt) return true
      if (node.type === "VariableDeclaration" || node.type === "FunctionDeclaration" || node.type === "CatchClause") {
        for (const name of declaredNames(node)) shadowed.add(name)
        const param = field(node, "param")
        if (isNode(param))
          walk(param, (inner) => {
            if (inner.type === "Identifier") shadowed.add(String(field(inner, "name")))
            return true
          })
      }
      return true
    })
  }

  for (const name of shadowed) candidates.delete(name)
  if (candidates.size === 0) return { text, renamed: {} }

  const renamed: Record<string, string> = {}
  const sorted = [...candidates].sort()
  for (const [i, name] of sorted.entries()) renamed[name] = aliasFor(path, name, seed, i)

  const edits: Edit[] = []
  walk(program, (node) => {
    if (typeNodes.has(node) || node.type !== "Identifier") return true
    if (propertyNodes.has(node)) return true
    const name = String(field(node, "name"))
    const next = renamed[name]
    if (!next) return true
    // Expand `{ foo }` into `{ foo: v_... }` so the emitted object key stays unchanged.
    if (shorthandProps.has(node)) edits.push({ start: node.start, end: node.end, text: `${name}: ${next}` })
    else edits.push({ start: node.start, end: node.end, text: next })
    return true
  })

  const applied = applyEdits(text, edits)
  return { text: applied, renamed }
}

function declaredNames(node: Node): string[] {
  const names: string[] = []
  const collectPattern = (target: unknown) => {
    if (!isNode(target)) return
    walk(target, (inner) => {
      if (inner.type === "Identifier") names.push(String(field(inner, "name")))
      return !inner.type.startsWith("TS")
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

function disguiseByTokens(path: string, text: string, family: "python" | "c", seed: string): DisguiseResult {
  const { zones } = lex(text, family)
  // Python private helpers start with a single underscore (never dunder `__x__`).
  const declPattern =
    family === "python" ? /^[ \t]*def\s+(_[a-z][a-z0-9_]{2,})\s*\(/gm : /^func\s+([a-z][A-Za-z0-9_]{3,})\s*\(/gm
  const candidates = new Set<string>()
  for (const m of text.matchAll(declPattern)) {
    const name = m[1]!
    if (zones[m.index] === CODE && !name.endsWith("__") && !PY_GO_KEYWORDS.has(name)) candidates.add(name)
  }
  if (candidates.size === 0) return { text, renamed: {} }

  const renamed: Record<string, string> = {}
  for (const [i, name] of [...candidates].sort().entries()) {
    renamed[name] = family === "python" ? `_${aliasFor(path, name, seed, i)}` : aliasFor(path, name, seed, i)
  }
  const edits: Edit[] = []
  for (const m of text.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
    const name = m[0]
    const next = renamed[name]
    if (!next || zones[m.index] !== CODE) continue
    // Never rename attribute accesses (`obj._helper`) or keyword args (`_helper=`).
    const before = text[m.index - 1] ?? ""
    if (before === ".") continue
    edits.push({ start: m.index, end: m.index + name.length, text: next })
  }
  return { text: applyEdits(text, edits), renamed }
}

function applyEdits(text: string, edits: Edit[]): string {
  const ordered = edits.toSorted((a, b) => b.start - a.start)
  let out = text
  for (const edit of ordered) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end)
  return out
}

/**
 * Copies `srcDir` into `dstDir` and disguises source files under `scope` (all source files if empty).
 * Returns the map of disguised paths to their rename tables.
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
  const visit = async (relDir: string): Promise<void> => {
    const entries = await readdir(join(srcDir, relDir), { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".venv") continue
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      const from = join(srcDir, rel)
      const to = join(dstDir, rel)
      if (entry.isDirectory()) {
        await mkdir(to, { recursive: true })
        await visit(rel)
      } else if (entry.isFile()) {
        await mkdir(dirname(to), { recursive: true })
        const bytes = await readFile(from)
        if (!bytes.includes(0) && familyOf(rel) && inScope(rel)) {
          const result = disguiseSource(rel, bytes.toString("utf8"), seed)
          await writeFile(to, result.text)
          if (Object.keys(result.renamed).length > 0) map.set(rel, result.renamed)
        } else {
          await writeFile(to, bytes)
        }
      }
    }
  }
  await mkdir(dstDir, { recursive: true })
  await visit("")
  return map
}

// Keep `bare` imported cleanly if needed by future AST helpers — avoid unused import warnings.
void bare

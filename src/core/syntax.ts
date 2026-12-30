// A thin view of a JavaScript or TypeScript syntax tree: nodes, their children, and the few questions asked of them here.
import { parse } from "@babel/parser"

export interface Node {
  type: string
  start: number
  end: number
  loc: { start: { line: number }; end: { line: number } }
}

type Fields = Record<string, unknown>
export const field = (node: Node, name: string): unknown => (node as unknown as Fields)[name]

export const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && typeof (value as Node).type === "string" && "start" in value

export const nodesIn = (value: unknown): Node[] => (Array.isArray(value) ? value.filter(isNode) : [])

const ASIDE = new Set(["loc", "leadingComments", "trailingComments", "innerComments", "extra", "tokens", "errors"])

export const childrenOf = (node: Node): Node[] =>
  Object.entries(node).flatMap(([key, value]) =>
    ASIDE.has(key) ? [] : Array.isArray(value) ? nodesIn(value) : isNode(value) ? [value] : [],
  )

/** The program in a file, or undefined when it does not parse. */
export function syntaxOf(path: string, text: string): Node | undefined {
  const jsx = /\.[cm]?tsx?$/.test(path) ? path.endsWith("x") : true
  try {
    const file = parse(text, {
      sourceType: "unambiguous",
      errorRecovery: true,
      allowReturnOutsideFunction: true,
      plugins: ["typescript", "decorators", ...(jsx ? (["jsx"] as const) : [])],
    })
    return file.program as unknown as Node
  } catch {
    return undefined
  }
}

/** Visits a node and everything below it, parents first. Returning false skips what is below. */
export function walk(node: Node, visit: (node: Node) => boolean | undefined): void {
  const queue = [node]
  for (let at = queue.pop(); at; at = queue.pop()) if (visit(at) !== false) queue.push(...childrenOf(at).reverse())
}

/** The expression itself, without casts, parentheses and assertions around it. */
export function bare(node: Node): Node {
  const inner = field(node, "expression")
  return /^(TS(As|Satisfies|NonNull|TypeAssertion|Instantiation)\w*|ParenthesizedExpression|AwaitExpression)$/.test(
    node.type,
  ) && isNode(inner)
    ? bare(inner)
    : node
}

export const isFunction = (node: Node): boolean => /Function(Expression|Declaration)$|^ObjectMethod$/.test(node.type)

/** The name somebody wrote: an identifier, a member's property, or the text of a string. */
export function nameOf(value: unknown): string | undefined {
  if (!isNode(value)) return undefined
  const node = bare(value)
  if (node.type === "Identifier" || node.type === "PrivateName") return String(field(node, "name"))
  if (node.type === "StringLiteral") return String(field(node, "value"))
  if (/MemberExpression$/.test(node.type)) return nameOf(field(node, "property"))
  return undefined
}

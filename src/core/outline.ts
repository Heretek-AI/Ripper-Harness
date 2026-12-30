// Cuts a long file into the pieces it was written in, and says which piece leans on which.
//
// Lines that stand together are often not what belongs together: in a plugin of 23,000 lines a tool is hung in one
// place and written in another, and a reader who has only one of the two cannot see that a check is in neither.
import { doorsIn } from "./doors.ts"
import { CODE, familyOf, lex } from "./lex.ts"
import { bare, field, isNode, type Node, nameOf, nodesIn, syntaxOf, walk } from "./syntax.ts"

/** Whole lines, first and last. Together the pieces of a file cover all of it, and none overlap. */
export interface Piece {
  from: number
  to: number
  /** What it declares. */
  names: string[]
  /** Pieces it mentions by name, and how strongly the mention ties the two together. */
  ties: Map<number, number>
  /** Something outside the code is let in here. */
  door: boolean
}

interface Cut {
  line: number
  names: string[]
}

export function piecesOf(path: string, text: string, size: number): Piece[] {
  const all = text.split("\n")
  const doors = doorsIn(path, text)
  const starts = new Set(doors.map((door) => door.lines[0]))
  const cuts = familyOf(path) === "js" ? cutScript(path, text, size, starts) : cutElsewhere(all)
  const pieces: Piece[] = []
  const from = [...new Map(cuts.map((cut) => [climb(all, cut.line), cut])).entries()].sort((a, b) => a[0] - b[0])
  if (from[0]?.[0] !== 1) from.unshift([1, { line: 1, names: [] }])
  for (const [i, [line, { names }]] of from.entries()) {
    const to = (from[i + 1]?.[0] ?? all.length + 1) - 1
    // What cannot be cut by its shape is cut by its indentation, and the halves are kept together.
    const parts = to - line < size ? [{ from: line, to }] : seams(all, line, to, size)
    for (const [n, part] of parts.entries())
      pieces.push({
        ...part,
        names: n === 0 ? names : [],
        ties: n === 0 ? new Map() : new Map([[pieces.length - 1, 1]]),
        door: doors.some(({ lines }) => lines[0] >= part.from && lines[0] <= part.to),
      })
  }
  tie(path, text, pieces)
  return pieces
}

/** A comment and the gap above a declaration belong to it. */
function climb(all: string[], line: number): number {
  let at = line
  while (at > 1 && /^\s*(\/\/|\/?\*|#(?!!)|--|@\w|$)/.test(all[at - 2]!)) at--
  while (at < line && all[at - 1]!.trim() === "") at++
  return at
}

function cutScript(path: string, text: string, size: number, doors: Set<number>): Cut[] {
  const program = syntaxOf(path, text)
  if (!program) return []
  const cuts: Cut[] = []
  const linesOf = (node: Node) => node.loc.end.line - node.loc.start.line + 1
  const holds = (node: Node) => [...doors].some((l) => l > node.loc.start.line && l <= node.loc.end.line)
  const open = (statements: Node[]) => {
    for (const node of statements) {
      cuts.push({ line: node.loc.start.line, names: declared(node) })
      if (linesOf(node) <= size / 3 && !holds(node)) continue
      const inner = longestList(node)
      if (inner.length > 1) open(inner)
    }
  }
  open(nodesIn(field(program, "body")))
  return cuts
}

function declared(node: Node): string[] {
  const inner = field(node, "declaration")
  if (isNode(inner)) return declared(inner)
  const own =
    nameOf(field(node, "id")) ?? (/(Method|Property)$/.test(node.type) ? nameOf(field(node, "key")) : undefined)
  const made = nodesIn(field(node, "declarations")).flatMap((d) => nameOf(field(d, "id")) ?? [])
  return own ? [own, ...made] : made
}

/** The statements, members or entries that make up most of a long node. */
function longestList(node: Node): Node[] {
  let best: Node[] = []
  const span = (list: Node[]) => list.at(-1)!.loc.end.line - list[0]!.loc.start.line
  walk(node, (at) => {
    for (const key of ["body", "elements", "properties"]) {
      const list = nodesIn(field(bare(at), key))
      if (list.length > 1 && (best.length === 0 || span(list) > span(best))) best = list
    }
    return true
  })
  return best
}

const MODIFIERS =
  /^(?:(?:export|pub|pub\([^)]*\)|public|private|protected|internal|static|abstract|final|async|unsafe|default) )*/
const DECLARES = new Set(
  "class func fn fun function type struct impl trait interface enum module const var let object record".split(" "),
)

/** Declarations at the margin. That is where most languages put them. */
const cutElsewhere = (all: string[]): Cut[] =>
  all.flatMap((line, i) => {
    const [, word = "", name = ""] =
      /^([a-z]+)\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/.exec(line.replace(MODIFIERS, "")) ?? []
    // Languages have many a `def`: `defp`, `defmodule`, `defmacro`.
    return DECLARES.has(word) || word.startsWith("def") ? [{ line: i + 1, names: [name] }] : []
  })

/** Where a share that starts at `at` had best end: where the code is least indented. Lines count from 0. */
function seamAfter(all: string[], at: number, end: number, size: number): number {
  const left = end - at
  if (left <= size) return end
  // Aiming at equal shares keeps the last one from being a stub.
  const share = Math.ceil(left / Math.ceil(left / size))
  let best = Number.POSITIVE_INFINITY
  let seam = at + share
  for (let n = at + Math.ceil(share / 2); n <= at + size; n++) {
    const line = all[n]!
    if (!line.trim() || /^\s*([)\]}]|end\b)/.test(line)) continue
    // A comment belongs to what follows it, so a line after a gap is the better place.
    const cost = /^\s*/.exec(line)![0].length * 2 + (all[n - 1]!.trim() ? 1 : 0)
    if (cost > best) continue
    best = cost
    seam = n
  }
  return seam
}

function seams(all: string[], from: number, to: number, size: number): { from: number; to: number }[] {
  const parts: { from: number; to: number }[] = []
  for (let at = from - 1; at < to; ) {
    const end = seamAfter(all, at, to, size)
    parts.push({ from: at + 1, to: end })
    at = end
  }
  return parts
}

/** Connects pieces by the names they use. A helper that everybody calls ties nobody together. */
function tie(path: string, text: string, pieces: Piece[]): void {
  const home = new Map(pieces.flatMap((piece, i) => piece.names.map((name) => [name, i] as const)))
  const family = familyOf(path)
  if (home.size === 0 || !family) return
  const { zones } = lex(text, family)
  const users = new Map<string, Set<number>>()
  let line = 1
  let last = 0
  let at = 0
  for (const m of text.matchAll(/[A-Za-z_$][\w$]*/g)) {
    if (zones[m.index] !== CODE || !home.has(m[0])) continue
    for (let i = text.indexOf("\n", last); i !== -1 && i < m.index; i = text.indexOf("\n", i + 1)) line++
    last = m.index
    while (pieces[at]!.to < line) at++
    if (home.get(m[0]) !== at) users.set(m[0], (users.get(m[0]) ?? new Set()).add(at))
  }
  for (const [name, using] of users)
    for (const user of using) {
      const { ties } = pieces[user]!
      const target = home.get(name)!
      ties.set(target, (ties.get(target) ?? 0) + 1 / using.size)
    }
}

/** Neighbours in a file were usually put there for a reason, but a weaker one than calling each other. */
const BESIDE = 0.25

/**
 * Shares pieces out in groups of at most `size` lines, the strongest ties first: a function that only one place calls
 * goes with that place, and what is left over goes with what lies next to it.
 */
export function grouped(pieces: Piece[], size: number): Piece[][] {
  const ties = pieces.flatMap((piece, i) => [
    ...[...piece.ties].map(([j, weight]) => ({ i, j, weight: weight + (Math.abs(i - j) === 1 ? BESIDE : 0) })),
    ...(i > 0 ? [{ i, j: i - 1, weight: BESIDE }] : []),
  ])
  const groups = pieces.map((piece, i) => ({ members: [i], lines: piece.to - piece.from + 1 }))
  const join = (a: number, b: number) => {
    const [into, from] = [groups[a]!, groups[b]!]
    if (into === from || into.lines + from.lines > size) return
    into.members.push(...from.members)
    into.lines += from.lines
    for (const member of from.members) groups[member] = into
  }
  for (const { i, j } of ties.toSorted((a, b) => b.weight - a.weight)) join(i, j)
  // Small ones that found no room with their own go to the nearest that has some, or each would cost a reader.
  const apart = (a: number[], b: number[]) => Math.min(...a.map((i) => Math.min(...b.map((j) => Math.abs(i - j)))))
  for (const small of [...new Set(groups)].toSorted((a, b) => a.lines - b.lines)) {
    if (!groups.includes(small)) continue
    const hosts = [...new Set(groups)].filter((one) => one !== small && one.lines + small.lines <= size)
    const near = hosts.toSorted((a, b) => apart(a.members, small.members) - apart(b.members, small.members))[0]
    if (near) join(near.members[0]!, small.members[0]!)
  }
  return [...new Set(groups)].map(({ members }) => members.toSorted((a, b) => a - b).map((i) => pieces[i]!))
}

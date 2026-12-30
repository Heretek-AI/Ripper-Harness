// Finds the doors of a program: every place where somebody outside the code makes it do something.
//
// A tool that an agent calls, a command, a route, a hook. No model takes part. Doors that are hung the same way
// are compared, because a check that most of them have and one lacks is the kind of defect that cannot be seen
// by looking at the one: there is no wrong line in it.
import { CODE, familyOf, lex } from "./lex.ts"
import { bare, field, isFunction, isNode, type Node, nameOf, nodesIn, syntaxOf, walk } from "./syntax.ts"
import { lineAt } from "./veil.ts"

export interface Door {
  name: string
  /** How it was hung: `editor.add({ execute })`, `app.post`. Doors of one family can be compared. */
  family: string
  path: string
  /** First and last line of the registration. */
  lines: [number, number]
  /** What it does that others might not, in words a reader can check. */
  habits: string[]
  /** What nearly all of its family does and this one does not. */
  lacks: { habit: string; peers: number; of: number }[]
}

/** What people call the function behind a door. */
const HANDLERS = new Set([
  "execute",
  "handler",
  "handle",
  "run",
  "action",
  "callback",
  "resolve",
  "call",
  "invoke",
  "fetch",
])
/** These say so even where the function itself comes from somewhere else. */
const PLAINLY = new Set(["execute", "handler", "handle"])
const NAMES = ["name", "id", "command", "path", "url", "route", "tool", "event", "method"]
/** Calls that take a name and a function and hang a door. */
const HANGS =
  /^(on|once|hook|handle|handler|handleFunc|command|tool|prompt|resource|register|subscribe|action|method|procedure|mutation|query|endpoint|job|task|cron|define|add)$|(hook|command|route|tool|handler|endpoint|renderer|provider)s?$/i
/** The same words read a map and serve a page, so these want a path. */
const SERVES = /^(get|post|put|patch|delete|head|options|all|use|route)$/i
const ROUTE = /^([A-Z]+ )?[/*]/
/** The life of a stream, a process or a page is nobody's door. */
const PLUMBING =
  /^(abort|error|\w*error|close\w*|data|end|finish|exit|drain|readable|connect|disconnect|timeout|open|load|uncaughtException|unhandledRejection|SIG[A-Z]+|beforeExit)$/

/** Fewer than this many alike, and there is nothing to be the odd one out of. */
const FAMILY = 5
/** What share of a family makes something the rule. */
const RULE = 0.7

export function doorsIn(path: string, text: string): Door[] {
  const family = familyOf(path)
  if (family === "js") return hungInScript(path, text)
  return family && family !== "css" && family !== "markup" ? hungElsewhere(path, text) : []
}

/** Fills in what each door lacks. Families run across files, so this needs all doors of the project. */
export function compared(doors: Door[]): Door[] {
  const families = Map.groupBy(doors, (door) => door.family)
  return doors.map((door) => {
    const peers = families.get(door.family)!
    if (peers.length < FAMILY) return door
    const share = Map.groupBy(
      peers.flatMap((peer) => peer.habits),
      (habit) => habit,
    )
    const lacks = [...share]
      .filter(([habit, having]) => having.length / peers.length >= RULE && !door.habits.includes(habit))
      .map(([habit, having]) => ({ habit, peers: having.length, of: peers.length }))
      .sort((a, b) => b.peers - a.peers)
    return { ...door, lacks }
  })
}

function hungInScript(path: string, text: string): Door[] {
  const program = syntaxOf(path, text)
  if (!program) return []
  const functions = new Map<string, Node>()
  walk(program, (node) => {
    if (node.type === "FunctionDeclaration") functions.set(nameOf(field(node, "id")) ?? "", node)
    const init = node.type === "VariableDeclarator" ? field(node, "init") : undefined
    if (isNode(init) && isFunction(bare(init))) functions.set(nameOf(field(node, "id")) ?? "", bare(init))
    return true
  })
  /** The function a value stands for, also when it was wrapped on the way: `asyncHandler(fn)`, `fn.bind(this)`. */
  const behind = (value: unknown, seen = new Set<Node>()): Node | undefined => {
    if (!isNode(value)) return undefined
    const node = bare(value)
    if (seen.has(node)) return undefined
    seen.add(node)
    if (isFunction(node)) return node
    if (!/CallExpression$/.test(node.type)) return functions.get(nameOf(node) ?? "")
    const callee = field(node, "callee")
    if (isNode(callee) && callee.type === "MemberExpression" && nameOf(field(callee, "property")) === "bind") {
      const bound = behind(field(callee, "object"), seen)
      if (bound) return bound
    }
    for (const arg of nodesIn(field(node, "arguments"))) {
      const inner = behind(arg, seen)
      if (inner) return inner
    }
    return undefined
  }
  const doors: Door[] = []
  const hang = (name: string, kind: string, node: Node, habits: string[]) =>
    doors.push({
      name,
      family: kind,
      path,
      lines: [node.loc.start.line, node.loc.end.line],
      habits: [...new Set(habits)],
      lacks: [],
    })
  const heard = new Set<Node>()
  walk(program, (node) => {
    if (/^(Optional)?CallExpression$/.test(node.type)) {
      const { callee, args } = callOf(node)
      const objects = args.map(bare).filter((arg) => arg.type === "ObjectExpression")
      let describedDoor = false
      for (const object of objects) {
        const door = described(object, behind)
        if (!door) continue
        describedDoor = true
        heard.add(object)
        hang(door.name, `${callee}({ ${door.handler} })`, node, door.habits)
      }
      const [first, ...rest] = args
      const name = first && bare(first).type === "StringLiteral" ? nameOf(first)! : undefined
      const handler = rest.findLast(
        (arg) => behind(arg) || (arg === rest.at(-1) && /^(Identifier|MemberExpression)$/.test(bare(arg).type)),
      )
      if (name && handler && !describedDoor && hangs(callee, name)) {
        const guards = rest.filter((arg) => arg !== handler).flatMap((arg) => nameOf(arg) ?? callOf(arg).callee)
        hang(name, callee, node, [
          ...guards.filter(Boolean).map((g) => `goes through \`${g}\``),
          ...habitsOf(behind(handler), "its handler"),
        ])
      }
    }
    if (node.type === "ObjectExpression" && !heard.has(node)) {
      const door = described(node, behind)
      if (door) hang(door.name, `{ ${door.handler} }`, node, door.habits)
    }
    return true
  })
  return doors
}

function hangs(callee: string, name: string): boolean {
  const verb = callee.split(".").at(-1)!
  return SERVES.test(verb) ? ROUTE.test(name) : HANGS.test(verb) && !PLUMBING.test(name)
}

/** Who is called and with what. `thing.call(self, ...)` calls the thing. */
function callOf(node: Node): { callee: string; args: Node[] } {
  const args = nodesIn(field(node, "arguments"))
  const target = field(node, "callee")
  if (!isNode(target)) return { callee: "", args }
  const plain = bare(target)
  const property = nameOf(field(plain, "property"))
  const object = field(plain, "object")
  if (property === "call" && isNode(object)) return { callee: nameOf(object) ?? "", args: args.slice(1) }
  return { callee: [isNode(object) ? nameOf(object) : undefined, nameOf(plain)].filter(Boolean).join("."), args }
}

/** An object that names something and says which function is behind it. */
function described(
  object: Node,
  behind: (value: unknown) => Node | undefined,
): { name: string; handler: string; habits: string[] } | undefined {
  const members = nodesIn(field(object, "properties"))
  const memberOf = (key: string) => members.find((m) => nameOf(field(m, "key")) === key)
  const named = NAMES.map(memberOf).find((m) => {
    const value = m && field(m, "value")
    return isNode(value) && /^(StringLiteral|Identifier|MemberExpression|TemplateLiteral)$/.test(bare(value).type)
  })
  const handler = members.find((m) => {
    const value = field(m, "value")
    const key = nameOf(field(m, "key")) ?? ""
    return HANDLERS.has(key) && (m.type === "ObjectMethod" || behind(value) !== undefined || PLAINLY.has(key))
  })
  if (!named || !handler) return undefined
  const key = nameOf(field(handler, "key"))!
  const others = members
    .filter((m) => m !== handler && m !== named)
    .flatMap((m) => nameOf(field(m, "key")) ?? [])
    .map((other) => `sets \`${other}\``)
  const body = handler.type === "ObjectMethod" ? handler : behind(field(handler, "value"))
  return {
    name: nameOf(field(named, "value")) ?? "?",
    handler: key,
    habits: [...others, ...habitsOf(body, `\`${key}\``)],
  }
}

const NTH = ["first", "second", "third", "fourth"]

/** Which arguments a handler really looks at, and what it calls. */
function habitsOf(handler: Node | undefined, called: string): string[] {
  if (!handler) return []
  const words = new Set<string>()
  const calls = new Set<string>()
  const body = field(handler, "body")
  if (isNode(body))
    walk(body, (node) => {
      if (node.type === "Identifier") words.add(String(field(node, "name")))
      if (/^(Optional)?CallExpression$/.test(node.type)) calls.add(callOf(node).callee.split(".").at(-1)!)
      return true
    })
  const looksAt = (parameter: Node): boolean => {
    let used = false
    walk(parameter, (node) => {
      used ||= node.type === "Identifier" && words.has(String(field(node, "name")))
      return !/^TS/.test(node.type)
    })
    return used
  }
  return [
    ...nodesIn(field(handler, "params")).flatMap((p, i) =>
      looksAt(p) ? [`uses the ${NTH[i] ?? `${i + 1}th`} argument of ${called}`] : [],
    ),
    ...[...calls].filter((name) => name.length > 2).map((name) => `calls \`${name}\``),
  ]
}

const VERBS =
  /^(Handle|HandleFunc|Register\w*|AddTool|AddCommand|add_url_rule|add_command|On|Subscribe|command|tool|hook)$/

/** Go, Python and the rest, by the shape of the lines: `mux.HandleFunc("/x", h)`, `@app.route("/x")`, `Use: "x"`. */
function hungElsewhere(path: string, text: string): Door[] {
  const { zones } = lex(text, familyOf(path)!)
  const doors: Door[] = []
  const lines = text.split("\n")
  const hang = (name: string, kind: string, at: number, last: number, habits: string[]) =>
    doors.push({ name, family: kind, path, lines: [lineAt(text, at), last], habits, lacks: [] })
  for (const m of text.matchAll(/([\w.]+)\.(\w+)\(\s*(["'`])([^"'`\n]{1,120})\3\s*,([^\n]*)/g)) {
    const served = SERVES.test(m[2]!) && ROUTE.test(m[4]!)
    if (zones[m.index] !== CODE || !(served || VERBS.test(m[2]!)) || PLUMBING.test(m[4]!)) continue
    const wrapped = [...m[5]!.matchAll(/([\w.]+)\(/g)].map((w) => `goes through \`${w[1]!.split(".").at(-1)}\``)
    hang(m[4]!, `${m[1]!.split(".").at(-1)}.${m[2]}`, m.index, lineAt(text, m.index), wrapped)
  }
  // Decorators and annotations stand on top of what they hang.
  for (const [i, line] of lines.entries()) {
    const m =
      /^\s*[@#]\[?(?:[\w.]+\.)?(route|get|post|put|delete|patch|command|tool|prompt|resource|task|websocket|\w+Mapping)\b\(?\s*(?:["']([^"']*)["'])?/.exec(
        line,
      )
    if (!m) continue
    let from = i
    while (from > 0 && /^\s*[@#]\[?\w/.test(lines[from - 1]!)) from--
    let to = i
    while (to + 1 < lines.length && /^\s*([@#]\[?\w|\)|$)/.test(lines[to]!)) to++
    const signature = lines
      .slice(to, to + 6)
      .join("\n")
      .split(/[{:]\s*\n/)[0]!
    const name = m[2] ?? /\b(?:def|func|fn|fun)\s+(\w+)|(\w+)\s*\(/.exec(signature)?.slice(1).find(Boolean) ?? "?"
    if (doors.some((d) => d.lines[1] >= from + 1 && d.lines[0] <= to + 1)) continue
    const beside = lines
      .slice(from, to)
      .flatMap((l, n) => (from + n === i ? [] : (/[@#]\[?([\w.]+)/.exec(l)?.[1] ?? [])))
    const takes = [...signature.matchAll(/(\w+)\s*:\s*[^,)]*(?:Depends|Header|State|Extension|Principal|User)/g)]
    doors.push({
      name,
      family: `@${m[1]}`,
      path,
      lines: [from + 1, to + 1],
      habits: [...beside.map((b) => `carries \`@${b}\``), ...takes.map((t) => `takes \`${t[1]}\``)],
      lacks: [],
    })
  }
  return doors
}

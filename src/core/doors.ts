// Finds the doors of a program: every place where somebody outside the code makes it do something.
//
// A tool that an agent calls, a command, a route, a hook. No model takes part. Doors that are hung the same way
// are compared, because a check that most of them have and one lacks is the kind of defect that cannot be seen
// by looking at the one: there is no wrong line in it.
import { IDENTITY_TYPE, isIdentityParamName } from "./guards.ts"
import { CODE, type Family, familyOf, lex } from "./lex.ts"
import { bare, childrenOf, field, isFunction, isNode, type Node, nameOf, nodesIn, syntaxOf, walk } from "./syntax.ts"
import { lineAt } from "./veil.ts"

export interface IgnoredParam {
  param: string
  kind: "unused" | "voided" | "missing-peer-param"
  peers?: number
  of?: number
}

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
  /** Caller/session/permission parameters received and discarded or omitted compared with peers (#16). */
  ignored: IgnoredParam[]
  /** Identity parameters declared on this door's handler, used for peer omission comparison. */
  identityParams?: string[]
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
  /^(on|once|handle|handleFunc|prompt|resource|register|subscribe|action|method|procedure|mutation|query|job|task|cron|define|add)$/i
const HANGS_ONE = /(hook|command|route|tool|handler|endpoint|renderer|provider)s?$/i
/** The same words read a map and serve a page, so these want a path. */
const SERVES = /^(get|post|put|patch|delete|head|options|all|use|route)$/i
const ROUTE = /^([A-Z]+ )?[/*]/
/** The life of a stream, a process or a page is nobody's door. */
const PLUMBING =
  /^(abort|data|end|finish|exit|drain|readable|connect|disconnect|timeout|open|load|uncaughtException|unhandledRejection|beforeExit)$/
const PLUMBING_TOO = /^(\w*error|close\w*|SIG[A-Z]+)$/
const isPlumbing = (event: string) => PLUMBING.test(event) || PLUMBING_TOO.test(event)

/** Fewer than this many alike, and there is nothing to be the odd one out of. */
const FAMILY = 5
/** Smaller peer minimum for missing identity parameter comparison (#16). */
const PARAM_FAMILY = 3
/** What share of a family makes something the rule. */
const RULE = 0.7

export function doorsIn(path: string, text: string): Door[] {
  const family = familyOf(path)
  if (family === "js") return hungInScript(path, text)
  return family && family !== "css" && family !== "markup" ? hungElsewhere(path, text) : []
}

function peerMissingIdentityParam(door: Door, peers: Door[]): IgnoredParam | undefined {
  if (peers.length < PARAM_FAMILY || (door.identityParams?.length ?? 0) > 0) return undefined
  const withParam = peers.filter((peer) => (peer.identityParams?.length ?? 0) > 0)
  if (withParam.length / peers.length < RULE) return undefined
  const counts = new Map<string, number>()
  for (const peer of withParam) {
    for (const name of new Set(peer.identityParams ?? [])) counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const top = [...counts].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]
  if (!top) return undefined
  // Only attribute the count to a single parameter name when that name itself meets the peer rule.
  if (top[1] / peers.length >= RULE) {
    return { param: top[0], kind: "missing-peer-param", peers: top[1], of: peers.length }
  }
  return { param: "", kind: "missing-peer-param", peers: withParam.length, of: peers.length }
}

/** Fills in what each door lacks. Families run across files, so this needs all doors of the project. */
export function compared(doors: Door[]): Door[] {
  const families = Map.groupBy(doors, (door) => door.family)
  return doors.map((door) => {
    const peers = families.get(door.family)!
    const missingParam = peerMissingIdentityParam(door, peers)
    const ignored = missingParam ? [...door.ignored, missingParam] : door.ignored
    if (peers.length < FAMILY) return missingParam ? { ...door, ignored } : door
    const share = Map.groupBy(
      peers.flatMap((peer) => peer.habits),
      (habit) => habit,
    )
    const lacks = [...share]
      .filter(([habit, having]) => having.length / peers.length >= RULE && !door.habits.includes(habit))
      .map(([habit, having]) => ({ habit, peers: having.length, of: peers.length }))
      .toSorted((a, b) => b.peers - a.peers)
    return { ...door, lacks, ignored }
  })
}

interface HandlerAnalysis {
  habits: string[]
  ignored: IgnoredParam[]
  identityParams: string[]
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
    if (!node.type.endsWith("CallExpression")) return functions.get(nameOf(node) ?? "")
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
  const hang = (name: string, kind: string, node: Node, info: HandlerAnalysis) =>
    doors.push({
      name,
      family: kind,
      path,
      lines: [node.loc.start.line, node.loc.end.line],
      habits: [...new Set(info.habits)],
      lacks: [],
      ignored: info.ignored,
      ...(info.identityParams.length > 0 && { identityParams: info.identityParams }),
    })
  const heard = new Set<Node>()
  /** Doors that an object among the arguments describes: `editor.add({ name, execute })`. */
  const hangDescribed = (node: Node, { callee, args }: Call): boolean => {
    const objects = args.map(bare).filter((arg) => arg.type === "ObjectExpression")
    for (const object of objects) {
      const door = described(object, behind)
      if (!door) continue
      heard.add(object)
      hang(door.name, `${callee}({ ${door.handler} })`, node, door)
    }
    return objects.some((object) => heard.has(object))
  }
  /** A door that is a name and a function: `app.get("/x", guard, handler)`. */
  const hangNamed = (node: Node, { callee, args }: Call): void => {
    const [first, ...rest] = args
    const name = first && bare(first).type === "StringLiteral" ? nameOf(first)! : undefined
    const handler = rest.findLast(
      (arg) => behind(arg) || (arg === rest.at(-1) && /^(Identifier|MemberExpression)$/.test(bare(arg).type)),
    )
    if (!name || !handler || !hangs(callee, name)) return
    const guards = rest.filter((arg) => arg !== handler).flatMap((arg) => nameOf(arg) ?? callOf(arg).callee)
    const info = analyzeHandler(behind(handler), "its handler")
    hang(name, callee, node, {
      ...info,
      habits: [...guards.filter(Boolean).map((g) => `goes through \`${g}\``), ...info.habits],
    })
  }
  walk(program, (node) => {
    if (/^(Optional)?CallExpression$/.test(node.type)) {
      const call = callOf(node)
      if (!hangDescribed(node, call)) hangNamed(node, call)
    }
    if (node.type === "ObjectExpression" && !heard.has(node)) {
      const door = described(node, behind)
      if (door) hang(door.name, `{ ${door.handler} }`, node, door)
    }
    return true
  })
  return doors
}

function hangs(callee: string, name: string): boolean {
  const verb = callee.split(".").at(-1)!
  return SERVES.test(verb) ? ROUTE.test(name) : (HANGS.test(verb) || HANGS_ONE.test(verb)) && !isPlumbing(name)
}

interface Call {
  callee: string
  args: Node[]
}

/** Who is called and with what. `thing.call(self, ...)` calls the thing. */
function callOf(node: Node): Call {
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
): (HandlerAnalysis & { name: string; handler: string }) | undefined {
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
  const info = analyzeHandler(body, `\`${key}\``)
  return {
    name: nameOf(field(named, "value")) ?? "?",
    handler: key,
    habits: [...others, ...info.habits],
    ignored: info.ignored,
    identityParams: info.identityParams,
  }
}

const nth = (i: number) => ["first", "second", "third", "fourth"][i] ?? `${i + 1}th`

const TS_EXPR_WRAPPER = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "TSTypeCastExpression",
])

const NESTED_FN = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
])

interface BodyUses {
  used: Set<string>
  voided: Set<string>
  calls: Set<string>
}

function discardedIdent(node: Node): string | undefined {
  if (node.type === "UnaryExpression" && field(node, "operator") === "void") {
    const arg = field(node, "argument")
    return isNode(arg) && bare(arg).type === "Identifier" ? String(field(bare(arg), "name")) : undefined
  }
  if (node.type === "ExpressionStatement") {
    const expr = field(node, "expression")
    return isNode(expr) && bare(expr).type === "Identifier" ? String(field(bare(expr), "name")) : undefined
  }
  return undefined
}

function collectBindingNames(node: unknown, out: string[]): void {
  if (!isNode(node)) return
  if (node.type === "Identifier") {
    out.push(String(field(node, "name")))
    return
  }
  if (node.type === "AssignmentPattern") {
    collectBindingNames(field(node, "left"), out)
    return
  }
  if (node.type === "RestElement") {
    collectBindingNames(field(node, "argument"), out)
    return
  }
  if (node.type === "TSParameterProperty") {
    collectBindingNames(field(node, "parameter"), out)
    return
  }
  if (node.type === "ArrayPattern") {
    for (const elem of nodesIn(field(node, "elements"))) collectBindingNames(elem, out)
    return
  }
  if (node.type === "ObjectPattern") {
    for (const prop of nodesIn(field(node, "properties"))) {
      collectBindingNames(field(prop, prop.type === "RestElement" ? "argument" : "value"), out)
    }
  }
}

function boundParamNames(param: Node): string[] {
  const names: string[] = []
  collectBindingNames(param, names)
  return names
}

function addBindings(node: unknown, scope: Set<string>): void {
  const names: string[] = []
  collectBindingNames(node, names)
  for (const name of names) scope.add(name)
}

function visitPatternDefaults(node: unknown, shadowed: ReadonlySet<string>, out: BodyUses): void {
  if (!isNode(node)) return
  if (node.type === "AssignmentPattern") {
    visitExpr(field(node, "right"), shadowed, out)
    visitPatternDefaults(field(node, "left"), shadowed, out)
    return
  }
  if (node.type === "RestElement") {
    visitPatternDefaults(field(node, "argument"), shadowed, out)
    return
  }
  if (node.type === "TSParameterProperty") {
    visitPatternDefaults(field(node, "parameter"), shadowed, out)
    return
  }
  if (node.type === "ArrayPattern") {
    for (const elem of nodesIn(field(node, "elements"))) visitPatternDefaults(elem, shadowed, out)
    return
  }
  if (node.type === "ObjectPattern") {
    for (const prop of nodesIn(field(node, "properties"))) {
      if (prop.type === "ObjectProperty") {
        if (field(prop, "computed") === true) visitExpr(field(prop, "key"), shadowed, out)
        visitPatternDefaults(field(prop, "value"), shadowed, out)
      } else {
        visitPatternDefaults(field(prop, "argument"), shadowed, out)
      }
    }
  }
}

function visitVarDecl(declNode: Node, scope: Set<string>, out: BodyUses): void {
  for (const decl of nodesIn(field(declNode, "declarations"))) {
    visitExpr(field(decl, "init"), scope, out)
    visitPatternDefaults(field(decl, "id"), scope, out)
    addBindings(field(decl, "id"), scope)
  }
}

function visitStatements(stmts: readonly Node[], scope: Set<string>, out: BodyUses): void {
  for (const stmt of stmts) {
    if (stmt.type === "FunctionDeclaration") addBindings(field(stmt, "id"), scope)
  }
  for (const stmt of stmts) {
    if (stmt.type === "VariableDeclaration") {
      visitVarDecl(stmt, scope, out)
    } else if (stmt.type === "ClassDeclaration") {
      addBindings(field(stmt, "id"), scope)
      visitClass(stmt, scope, out)
    } else {
      visitExpr(stmt, scope, out)
    }
  }
}

function visitClass(node: Node, shadowed: ReadonlySet<string>, out: BodyUses): void {
  visitExpr(field(node, "superClass"), shadowed, out)
  const inner = new Set(shadowed)
  if (node.type === "ClassExpression") addBindings(field(node, "id"), inner)
  visitExpr(field(node, "body"), inner, out)
}

function visitNestedFn(node: Node, shadowed: ReadonlySet<string>, out: BodyUses): void {
  if ((node.type === "ObjectMethod" || node.type === "ClassMethod") && field(node, "computed") === true) {
    visitExpr(field(node, "key"), shadowed, out)
  }
  const inner = new Set(shadowed)
  if (node.type === "FunctionExpression") addBindings(field(node, "id"), inner)
  for (const param of nodesIn(field(node, "params"))) {
    visitPatternDefaults(param, inner, out)
    addBindings(param, inner)
  }
  visitExpr(field(node, "body"), inner, out)
}

function visitLoopOrCatch(node: Node, shadowed: ReadonlySet<string>, out: BodyUses): void {
  const inner = new Set(shadowed)
  if (node.type === "CatchClause") {
    const param = field(node, "param")
    visitPatternDefaults(param, inner, out)
    addBindings(param, inner)
    visitExpr(field(node, "body"), inner, out)
    return
  }
  if (node.type === "ForStatement") {
    const init = field(node, "init")
    if (isNode(init) && init.type === "VariableDeclaration") visitVarDecl(init, inner, out)
    else visitExpr(init, inner, out)
    visitExpr(field(node, "test"), inner, out)
    visitExpr(field(node, "update"), inner, out)
    visitExpr(field(node, "body"), inner, out)
    return
  }
  visitExpr(field(node, "right"), shadowed, out)
  const left = field(node, "left")
  if (isNode(left) && left.type === "VariableDeclaration") visitVarDecl(left, inner, out)
  else visitExpr(left, inner, out)
  visitExpr(field(node, "body"), inner, out)
}

function visitPropertyOrMember(node: Node, shadowed: ReadonlySet<string>, out: BodyUses): boolean {
  if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
    visitExpr(field(node, "object"), shadowed, out)
    if (field(node, "computed") === true) visitExpr(field(node, "property"), shadowed, out)
    return true
  }
  if (node.type === "ObjectProperty" || node.type === "ClassProperty" || node.type === "PropertyDefinition") {
    if (field(node, "computed") === true) visitExpr(field(node, "key"), shadowed, out)
    visitExpr(field(node, "value"), shadowed, out)
    return true
  }
  if (node.type === "LabeledStatement") {
    visitExpr(field(node, "body"), shadowed, out)
    return true
  }
  return node.type === "BreakStatement" || node.type === "ContinueStatement"
}

function visitScoped(node: Node, shadowed: ReadonlySet<string>, out: BodyUses): boolean {
  if (NESTED_FN.has(node.type)) {
    visitNestedFn(node, shadowed, out)
    return true
  }
  if (node.type === "BlockStatement") {
    visitStatements(nodesIn(field(node, "body")), new Set(shadowed), out)
    return true
  }
  if (
    node.type === "CatchClause" ||
    node.type === "ForStatement" ||
    node.type === "ForInStatement" ||
    node.type === "ForOfStatement"
  ) {
    visitLoopOrCatch(node, shadowed, out)
    return true
  }
  if (node.type === "SwitchStatement") {
    visitExpr(field(node, "discriminant"), shadowed, out)
    const scope = new Set(shadowed)
    for (const item of nodesIn(field(node, "cases"))) {
      visitExpr(field(item, "test"), scope, out)
      visitStatements(nodesIn(field(item, "consequent")), scope, out)
    }
    return true
  }
  if (node.type === "ClassExpression" || node.type === "ClassDeclaration") {
    visitClass(node, shadowed, out)
    return true
  }
  return false
}

function visitExpr(value: unknown, shadowed: ReadonlySet<string>, out: BodyUses): void {
  if (!isNode(value)) return
  if (TS_EXPR_WRAPPER.has(value.type)) {
    visitExpr(field(value, "expression"), shadowed, out)
    return
  }
  if (value.type.startsWith("TS")) return
  const thrownAway = discardedIdent(value)
  if (thrownAway) {
    if (!shadowed.has(thrownAway)) out.voided.add(thrownAway)
    return
  }
  if (value.type === "Identifier") {
    const name = String(field(value, "name"))
    if (!shadowed.has(name)) out.used.add(name)
    return
  }
  if (/^(Optional)?CallExpression$/.test(value.type)) out.calls.add(callOf(value).callee.split(".").at(-1)!)
  if (visitScoped(value, shadowed, out) || visitPropertyOrMember(value, shadowed, out)) return
  for (const child of childrenOf(value)) visitExpr(child, shadowed, out)
}

/** Collects genuine identifier reads bound to handler params, discarded identifiers, and function calls. */
function collectBodyUses(handler: Node): BodyUses {
  const out: BodyUses = { used: new Set(), voided: new Set(), calls: new Set() }
  const empty = new Set<string>()
  for (const param of nodesIn(field(handler, "params"))) visitPatternDefaults(param, empty, out)
  visitExpr(field(handler, "body"), empty, out)
  return out
}

function unwrapParam(param: Node): unknown {
  if (param.type === "AssignmentPattern") return field(param, "left")
  if (param.type === "RestElement") return field(param, "argument")
  if (param.type === "TSParameterProperty") return field(param, "parameter")
  return param
}

function hasIdentityType(param: Node): boolean {
  const target = unwrapParam(param)
  const ann = field(param, "typeAnnotation") ?? (isNode(target) ? field(target, "typeAnnotation") : undefined)
  if (!isNode(ann)) return false
  let matched = false
  walk(ann, (node) => {
    if (node.type === "Identifier" && IDENTITY_TYPE.test(String(field(node, "name")))) matched = true
    return true
  })
  return matched
}

function recordParamUsage(
  param: Node,
  used: ReadonlySet<string>,
  voided: ReadonlySet<string>,
  identityParams: string[],
  ignored: IgnoredParam[],
): boolean {
  const names = boundParamNames(param)
  const typedIdentity = hasIdentityType(param)
  for (const name of names) {
    if (!isIdentityParamName(name) && !typedIdentity) continue
    identityParams.push(name)
    if (!used.has(name)) ignored.push({ param: name, kind: voided.has(name) ? "voided" : "unused" })
  }
  return names.some((name) => used.has(name))
}

/** Which arguments a handler genuinely uses, which identity parameters it discards, and what it calls. */
function analyzeHandler(handler: Node | undefined, called: string): HandlerAnalysis {
  if (!handler) return { habits: [], ignored: [], identityParams: [] }
  const { used, voided, calls } = collectBodyUses(handler)

  const habits: string[] = []
  const ignored: IgnoredParam[] = []
  const identityParams: string[] = []

  for (const [i, param] of nodesIn(field(handler, "params")).entries()) {
    if (recordParamUsage(param, used, voided, identityParams, ignored)) {
      habits.push(`uses the ${nth(i)} argument of ${called}`)
    }
  }
  for (const name of calls) if (name.length > 2) habits.push(`calls \`${name}\``)
  return { habits, ignored, identityParams }
}

const VERBS =
  /^(Handle|HandleFunc|Register\w*|AddTool|AddCommand|add_url_rule|add_command|On|Subscribe|command|tool|hook)$/
const GO_FUNC = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/
const VOID_STATEMENT = /^(?:_\s*=\s*([A-Za-z_]\w*)|del\s+([A-Za-z_]\w*))$/

/** Go, Python and the rest, by the shape of the lines: `mux.HandleFunc("/x", h)`, `@app.route("/x")`, `Use: "x"`. */
function hungElsewhere(path: string, text: string): Door[] {
  const marked = hungByMark(path, text)
  // `@app.route("/x", methods=["POST"])` has the shape of a call as well, and then the marks beside it would be lost.
  const called = hungByCall(path, text).filter((door) => !marked.some((other) => overlap(door, other)))
  return [...marked, ...called]
}

const overlap = (a: Door, b: Door) => a.lines[0] <= b.lines[1] && b.lines[0] <= a.lines[1]

function scanBracesOnLine(
  row: string,
  startCol: number,
  braces: number,
): { text: string; braces: number; closed: boolean } {
  let depth = braces
  for (let c = startCol; c < row.length; c++) {
    if (row[c] === "{") depth++
    else if (row[c] === "}" && --depth === 0) return { text: row.slice(startCol, c), braces: 0, closed: true }
  }
  return { text: row.slice(startCol), braces: depth, closed: false }
}

function extractBraceBody(lines: string[], headerEnd: number, openCol: number): string {
  const collected: string[] = []
  let braces = 0
  if (openCol !== -1) {
    const first = scanBracesOnLine(lines[headerEnd] ?? "", openCol + 1, 1)
    collected.push(first.text)
    if (first.closed) return collected.join("\n")
    braces = first.braces
  }
  for (let i = headerEnd + 1; i < Math.min(lines.length, headerEnd + 120); i++) {
    const row = lines[i]!
    const startCol = braces === 0 ? row.indexOf("{") + 1 : 0
    if (braces === 0 && startCol === 0) {
      if (row.trim()) break
      continue
    }
    const step = scanBracesOnLine(row, startCol, braces === 0 ? 1 : braces)
    collected.push(step.text)
    braces = step.braces
    if (step.closed) break
  }
  return collected.join("\n")
}

function extractBlockBody(
  lines: string[],
  headerStart: number,
  headerEnd: number,
  openCol: number,
  isPython: boolean,
): string {
  if (!isPython) return extractBraceBody(lines, headerEnd, openCol)
  const header = lines[headerEnd] ?? ""
  if (openCol !== -1 && header.slice(openCol + 1).trim()) return header.slice(openCol + 1)
  const baseIndent = /^[ \t]*/.exec(lines[headerStart] ?? "")![0].length
  const collected: string[] = []
  for (let i = headerEnd + 1; i < Math.min(lines.length, headerEnd + 120); i++) {
    const row = lines[i]!
    if (row.trim() && /^[ \t]*/.exec(row)![0].length <= baseIndent) break
    collected.push(row)
  }
  return collected.join("\n")
}

function codeOnly(text: string, family: Family): string {
  const { zones } = lex(text, family)
  let out = ""
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    out += zones[i] === CODE || ch === "\n" ? ch : " "
  }
  return out
}

function signatureParamsSlice(signature: string): string {
  let start = signature.indexOf("(")
  if (start === -1) return ""
  // Skip Go method receivers like `func (s *Server) handle(ctx context.Context)`.
  if (/^func\s*\(/.test(signature.trimStart())) {
    const receiverEnd = signature.indexOf(")", start + 1)
    if (receiverEnd === -1) return ""
    start = signature.indexOf("(", receiverEnd + 1)
    if (start === -1) return ""
  }
  let depth = 0
  for (let i = start; i < signature.length; i++) {
    if (signature[i] === "(") depth++
    else if (signature[i] === ")" && --depth === 0) return signature.slice(start + 1, i)
  }
  return signature.slice(start + 1)
}

function parseRawParam(raw: string): { name: string; type: string } | undefined {
  const part = raw.trim().split("=")[0]!.trim()
  if (!part) return undefined
  const [left, type = ""] = part.split(":")
  const tokens = left!
    .trim()
    .replace(/^\*{1,2}/, "")
    .split(/\s+/)
  const name = tokens[0] ?? ""
  if (!/^[A-Za-z_]\w*$/.test(name) || name === "self" || name === "cls") return undefined
  return { name, type: type.trim() || tokens.slice(1).join(" ") }
}

function inspectSignatureBody(
  signature: string,
  body: string,
  family: Family,
): { ignored: IgnoredParam[]; identityParams: string[] } {
  const paren = signatureParamsSlice(signature)
  const ignored: IgnoredParam[] = []
  const identityParams: string[] = []
  // Mask comments and string literals before checking whether the handler genuinely references a parameter.
  const masked = codeOnly(body, family)
  const voidedNames = new Set<string>()
  const activeLines: string[] = []
  for (const row of masked.split("\n")) {
    const m = VOID_STATEMENT.exec(row.trim())
    if (m) voidedNames.add((m[1] ?? m[2])!)
    else activeLines.push(row)
  }
  const usedNames = new Set(activeLines.join("\n").match(/\b[A-Za-z_]\w*\b/g) ?? [])

  for (const raw of paren.split(",")) {
    const parsed = parseRawParam(raw)
    if (!parsed) continue
    if (!isIdentityParamName(parsed.name) && !IDENTITY_TYPE.test(parsed.type)) continue
    identityParams.push(parsed.name)
    if (!usedNames.has(parsed.name)) {
      ignored.push({ param: parsed.name, kind: voidedNames.has(parsed.name) ? "voided" : "unused" })
    }
  }
  return { ignored, identityParams }
}

function inspectNamedGoHandler(lines: string[], rest: string): { ignored: IgnoredParam[]; identityParams: string[] } {
  const handlerName = /\b([A-Za-z_]\w*)\s*\)/.exec(rest)?.[1]
  if (!handlerName) return { ignored: [], identityParams: [] }
  const idx = lines.findIndex((row) => GO_FUNC.exec(row)?.[1] === handlerName)
  if (idx === -1) return { ignored: [], identityParams: [] }
  const { signature, headerEnd, openCol } = signatureSpan(lines, idx, false)
  const body = extractBlockBody(lines, idx, headerEnd, openCol, false)
  return inspectSignatureBody(signature, body, "c")
}

function hungByCall(path: string, text: string): Door[] {
  const family = familyOf(path)!
  const { zones } = lex(text, family)
  const lines = text.split("\n")
  const doors: Door[] = []
  for (const m of text.matchAll(/\b(\w+)\.(\w+)\(\s*(["'`])([^"'`\n]{1,120})\3\s*,([^\n]*)/g)) {
    const [, object = "", verb = "", , name = "", rest = ""] = m
    const served = SERVES.test(verb) && ROUTE.test(name)
    if (zones[m.index] !== CODE || !(served || VERBS.test(verb)) || isPlumbing(name)) continue
    const line = lineAt(text, m.index)
    const habits = [...rest.matchAll(/\b(\w+)\(/g)].map((wrap) => `goes through \`${wrap[1]}\``)
    const paramCheck = path.endsWith(".go") ? inspectNamedGoHandler(lines, rest) : { ignored: [], identityParams: [] }
    doors.push({
      name,
      family: `${object}.${verb}`,
      path,
      lines: [line, line],
      habits,
      lacks: [],
      ignored: paramCheck.ignored,
      ...(paramCheck.identityParams.length > 0 && { identityParams: paramCheck.identityParams }),
    })
  }
  return doors
}

/** What the mark on a line is called: `route` in `@app.route("/x")`. */
const markOn = (line: string) => /^\s*[@#]\[?([\w.]+)/.exec(line)?.[1]
const MARKS = /^(route|get|post|put|delete|patch|command|tool|prompt|resource|task|websocket|\w+Mapping)$/

/** Decorators and annotations stand on top of what they hang. */
function hungByMark(path: string, text: string): Door[] {
  const doors: Door[] = []
  const lines = text.split("\n")
  const family = familyOf(path)!
  const isPython = family === "python"
  for (const [i, line] of lines.entries()) {
    const kind = markOn(line)?.split(".").at(-1)
    if (!kind || !MARKS.test(kind)) continue
    let from = i
    while (from > 0 && markOn(lines[from - 1]!)) from--
    let to = i
    while (to + 1 < lines.length && (markOn(lines[to]!) || /^\s*(\)|$)/.test(lines[to]!))) to++
    const { signature, headerEnd, openCol } = signatureSpan(lines, to, isPython)
    const body = extractBlockBody(lines, to, headerEnd, openCol, isPython)
    const paramCheck = inspectSignatureBody(signature, body, family)
    const door: Door = {
      name:
        /^\s*[@#]\[?[\w.]+\(?\s*["']([^"']*)["']/.exec(line)?.[1] ??
        /\b(?:def|func|fn|fun)\s+(\w+)|\b(\w+)\s*\(/.exec(signature)?.slice(1).find(Boolean) ??
        "?",
      family: `@${kind}`,
      path,
      lines: [from + 1, to + 1],
      habits: [
        ...lines
          .slice(from, to)
          .flatMap((mark, n) => (from + n === i ? [] : (markOn(mark) ?? [])))
          .map((mark) => `carries \`@${mark}\``),
        ...[...signature.matchAll(/\b(\w+)\s*:([^,)]*)/g)]
          .filter(([, , type]) => IDENTITY_TYPE.test(type!))
          .map(([, name]) => `takes \`${name}\``),
      ],
      lacks: [],
      ignored: paramCheck.ignored,
      ...(paramCheck.identityParams.length > 0 && { identityParams: paramCheck.identityParams }),
    }
    if (!doors.some((other) => overlap(door, other))) doors.push(door)
  }
  return doors
}

/** What is declared from `at` up to where its body starts, along with the line and column of the body opener. */
function signatureSpan(
  lines: string[],
  at: number,
  isPython: boolean,
): { signature: string; headerEnd: number; openCol: number } {
  const limit = Math.min(lines.length, at + 25)
  const opener = isPython ? ":" : "{"
  let parenDepth = 0
  let sawOpen = false
  for (let i = at; i < limit; i++) {
    const row = lines[i]!
    for (let c = 0; c < row.length; c++) {
      if (row[c] === "(") {
        parenDepth++
        sawOpen = true
      } else if (row[c] === ")" && parenDepth > 0) {
        parenDepth--
      } else if (sawOpen && parenDepth === 0 && row[c] === opener) {
        const head = [...lines.slice(at, i), row.slice(0, c)].join("\n")
        return { signature: head, headerEnd: i, openCol: c }
      }
    }
  }
  const fallbackEnd = Math.min(lines.length - 1, at + 5)
  return {
    signature: lines
      .slice(at, fallbackEnd + 1)
      .join("\n")
      .replace(/[{:]\s*$/, ""),
    headerEnd: fallbackEnd,
    openCol: -1,
  }
}

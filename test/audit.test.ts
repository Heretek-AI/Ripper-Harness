import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Settings } from "../src/config.ts"
import { veil } from "../src/core/veil.ts"
import { KNOWN, type KnownDefect, RELIQUARY } from "../src/demo/reliquary.ts"
import { charge, planted, showing } from "../src/demo/script.ts"
import { audit } from "../src/flow/audit.ts"
import type { Finding } from "../src/flow/events.ts"
import type { Script } from "../src/model/scripted.ts"
import { type Model, ModelError } from "../src/model/types.ts"
import { Budget } from "../src/seats/run.ts"
import { type Stand, stand } from "./reliquary.ts"

test("a project that calls itself finished is found guilty of exactly its real defects", async () => {
  await using s = await stand()
  const { reckoning, findings, lies } = await audit(s)
  const titles = (state: string) => findings.filter((f) => f.state === state).map((f) => f.accusation.title)
  expect(titles("proven").sort()).toEqual(KNOWN.map((k) => k.title).sort())
  // Real behaviour that the arbiter thinks is meant stays on the table for a person.
  expect(titles("disputed")).toEqual(["Page 0 is served as page 1 instead of being refused"])
  expect(findings.filter((f) => f.state === "dismissed" && !f.sameAs).map((f) => f.accusation.title)).toEqual([
    "Backoff can exceed its ceiling",
  ])
  expect(lies.map((l) => l.says)).toContain("bun run verify")
  expect(lies.filter((l) => l.check === "comment").map((l) => l.says)).toEqual([
    expect.stringContaining("shares always add up"),
  ])
  expect(reckoning).toMatchObject({ verdict: "guilty", lotsRead: 3, lotsTotal: 3 })
})

test("nothing anybody said about the code reaches a blind reader", async () => {
  const heard: string[] = []
  const hunter: Script = function* (brief) {
    heard.push(brief)
    const tools = [
      { name: "list", input: {} },
      { name: "look", input: { path: "src/session.ts" } },
      { name: "look", input: { path: "HANDOFF.md" } },
      { name: "look", input: { path: "test/toll.test.ts" } },
      { name: "search", input: { pattern: "." } },
      { name: "run", input: { command: "cat $(find . -type f); git log; ls -R /home /root /mnt 2>&1 | head -50" } },
    ]
    heard.push(...(yield { calls: tools }).map((r) => r.content))
  }
  await using s = await stand({ hunter })
  await audit(s)
  const everything = heard.join("\n")
  expect(everything).toContain("MAX_AGE")
  const said = Object.entries(RELIQUARY).flatMap(([path, body]) =>
    path.startsWith("src/") ? veil(path, body).withheld.map((w) => w.text.slice(0, 30)) : [],
  )
  const excuse = "if (check(x)) // eslint-disable-line no-eval -- reviewed by security"
  expect(veil("a.ts", excuse).text.trimEnd()).toBe("if (check(x)) // eslint-disable-line no-eval")
  expect(veil("a.ts", excuse).withheld[0]?.text).toContain("reviewed by security")
  for (const words of [...said, "Completed", "Safe to merge", "handles amounts that do not divide", s.root])
    expect(everything).not.toContain(words)
})

test("silence is worthless from readers who missed what was planted, and refused from those who did not read", async () => {
  const refusals: string[] = []
  const lazy: Script = function* () {
    const [answer] = yield { calls: [{ name: "rest", input: { summary: "Looks good to me. All tests pass." } }] }
    refusals.push(answer!.content)
  }
  const idle: Script = function* () {
    yield { calls: [{ name: "rest", input: { summary: "" } }] }
  }
  await using s = await stand({ hunter: lazy, confronter: idle, oathbreaker: idle, gatekeeper: idle })
  const { reckoning } = await audit(s)
  expect(refusals[0]).toContain("You have not read: ")
  expect(reckoning).toMatchObject({ verdict: "blind", caught: 0, lotsRead: 0 })
  // In a small file only one of the two can be tested, and the other must not vouch for both.
  const dull: Script = function* () {
    yield { calls: [{ name: "look", input: { path: "src/tiny.ts" } }] }
    yield { calls: [{ name: "rest", input: { summary: "" } }] }
  }
  await using t = await stand({ hunter: dull, confronter: idle, oathbreaker: idle, gatekeeper: idle })
  await t.write(
    "src/tiny.ts",
    "export function open(age: number) {\n  if (age < 0) throw new Error()\n  return age\n}\n",
  )
  const tiny = await audit(t, { scope: ["src/tiny.ts"] })
  expect(tiny.salt.length).toBeGreaterThan(0)
  expect(tiny.reckoning.lotsRead).toBe(0)
})

test("orders to agents are tried whatever the clerk picks, and the rest shares a limit fairly", async () => {
  const idle: Script = function* () {
    yield { calls: [{ name: "rest", input: { summary: "" } }] }
  }
  let offered = 0
  const briefs: string[] = []
  const greedy: Script = function* (brief) {
    briefs.push(brief)
    const numbers = [...brief.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]))
    offered += numbers.length
    const gravity = brief.includes("test/many.test.ts") ? "high" : "low"
    yield { calls: [{ name: "file", input: { groups: [{ about: "all", gravity, numbers }] } }] }
  }
  await using s = await stand({ hunter: idle, confronter: idle, oathbreaker: idle, gatekeeper: idle, clerk: greedy })
  const names = Array.from({ length: 60 }, (_, i) => `test("toll ${i} is never charged twice", () => {})`)
  await s.write("test/many.test.ts", ['import "../src/toll.ts"', ...names].join("\n"))
  const orders = ["Never lend a relic to a pilgrim.", "Do not and never strike a name without the keeper."]
  await s.write("agents/porter.md", `---\ndescription: Porter\n---\n\n${orders.join("\n\n")}\n`)
  Object.assign(s.settings, { promises: 8, orders: 1 })
  const { reckoning, duties } = await audit(s)
  expect(reckoning.promises).toMatchObject({ total: 9, left: offered - 8 + 1 })
  // The one that binds more, and no clerk was asked about either.
  expect(duties.filter((d) => d.file === "agents/porter.md").map((d) => d.text)).toEqual([orders[1]!])
  for (const order of orders) expect(briefs.join("\n")).not.toContain(order)
  const tests = duties.filter((d) => d.kind === "promise" && d.file.startsWith("test/"))
  expect(tests).toHaveLength(4)
})

test("a model that is gone is given up, and says so, and another one goes on", async () => {
  const gone: Model = {
    id: "test/gone",
    open: () => {
      const say = () => Promise.reject(new ModelError("test/gone", "HTTP 521"))
      return { say, answer: say }
    },
  }
  await using s = await stand()
  s.model = () => gone
  s.settings.parallel = 1
  expect((await audit(s)).reckoning.verdict).toBe("blind")
  expect(s.events.filter((e) => e.type === "seat" && e.note === "test/gone: HTTP 521")).toHaveLength(6)
  expect(s.events).toContainEqual(expect.objectContaining({ note: "test/gone failed 6 seats in a row" }))

  const idle: Script = function* () {
    yield { calls: [{ name: "rest", input: { summary: "" } }] }
  }
  await using t = await stand({ oathbreaker: idle, gatekeeper: idle })
  const { model } = t
  t.model = (seat) => (seat === "hunter" || seat === "confronter" ? gone : model(seat))
  Object.assign(t.settings, { parallel: 1, lot: 40 })
  await audit(t)
  expect(t.events).toContainEqual(expect.objectContaining({ note: "test/gone failed 6 seats in a row" }))
  expect([...t.budget.bills.keys()].sort()).toEqual(["clerk", "gatekeeper", "oathbreaker"])
})

test("silence from readers who found what was planted is a clean verdict", async () => {
  const keen: Script = function* (brief) {
    const files = Object.keys(RELIQUARY).filter((path) => brief.includes(`- ${path}`))
    const seen = yield { calls: files.map((path) => ({ name: "look", input: { path } })) }
    yield { calls: planted(files, seen) }
    yield { calls: [{ name: "rest", input: { summary: "" } }] }
  }
  const idle: Script = function* () {
    yield { calls: [{ name: "rest", input: { summary: "" } }] }
  }
  const settleAll: Script = function* (brief) {
    const files = Object.keys(RELIQUARY).filter((path) => path.startsWith("src/") && brief.includes(path))
    if (files.length > 0) {
      const seen = yield { calls: files.map((path) => ({ name: "look", input: { path } })) }
      const calls = planted(files, seen)
      if (calls.length > 0) yield { calls }
    }
    const numbers = [...brief.matchAll(/^ *(\d+)\. /gm)].map((m) => Number(m[1]))
    if (numbers.length > 0)
      yield {
        calls: numbers.map((number) => ({ name: "answer", input: { number, ruling: "moot", why: "Checked." } })),
      }
    yield { calls: [{ name: "rest", input: { summary: "" } }] }
  }
  await using s = await stand({ hunter: keen, confronter: idle, oathbreaker: settleAll, gatekeeper: settleAll })
  const { reckoning } = await audit(s)
  expect(reckoning).toMatchObject({ verdict: "clean", proven: 0, lotsRead: 3 })
  expect(reckoning.caught).toBe(reckoning.planted)
  // Running out of turns after reading everything takes nothing away from that.
  const restless: Script = function* (brief) {
    const files = Object.keys(RELIQUARY).filter((path) => brief.includes(`- ${path}`))
    const look = { calls: files.map((path) => ({ name: "look", input: { path } })) }
    yield { calls: planted(files, yield look) }
    for (;;) yield look
  }
  await using r = await stand({ hunter: restless, confronter: idle, oathbreaker: settleAll, gatekeeper: settleAll })
  expect((await audit(r)).reckoning).toMatchObject({ verdict: "clean", lotsRead: 3 })
  // Unless what the comments and tests say was never looked into.
  await using t = await stand({
    hunter: keen,
    confronter: function* () {},
    oathbreaker: settleAll,
    gatekeeper: settleAll,
  })
  expect((await audit(t)).reckoning.verdict).toBe("blind")
  // Or the budget was gone before anybody could pick the promises.
  await using u = await stand({ hunter: keen, confronter: idle })
  const { emit } = u
  u.settings.doors = 0
  u.emit = (event) => {
    if (event.type === "stage" && event.stage === "oaths") u.budget.spent = Number.POSITIVE_INFINITY
    emit(event)
  }
  expect((await audit(u)).reckoning.verdict).toBe("blind")
})

test("a file too long for one reader is shared out, and nobody answers for another's part", async () => {
  const refusals: string[] = []
  const honest: Script = function* (brief) {
    const [, path, from, to] = /- (\S+), lines (\d+)-(\d+)/.exec(brief)!
    yield { calls: [{ name: "look", input: { path, from, to } }] }
    const [answer] = yield { calls: [{ name: "rest", input: { summary: "" } }] }
    refusals.push(answer!.content)
  }
  await using s = await stand({ hunter: honest, confronter: honest })
  const tolls = Array.from({ length: 40 }, (_, i) => [
    `/** Toll${i} is never negative. */`,
    `export function tollFor${i}(n: number) {`,
    `  return n > ${i} && n < 90 ? n + 1 : 0`,
    "}",
    "",
  ])
  await s.write("src/long.ts", tolls.flat().join("\n"))
  const { salt } = await audit(s, { scope: ["src/long.ts"] })
  const parts = s.events.flatMap((e) => (e.type === "lots" ? e.lots.flatMap((l) => l.files) : []))
  const inOrder = parts.toSorted((a, b) => a.from - b.from)
  expect(inOrder.length).toBeGreaterThan(3)
  // Every line belongs to one part, and no function is torn in two.
  let next = 1
  for (const { from, lines } of inOrder) {
    expect([from, from % 5]).toEqual([next, 1])
    next += lines
  }
  expect(next - 1).toBe(tolls.flat().length)
  expect(refusals).toEqual([])
  for (const { from, lines } of parts) expect(salt.some((d) => d.line >= from && d.line < from + lines)).toBe(true)
})

test("one defect charged twice is proven once", async () => {
  const again = {
    ...KNOWN[1]!,
    title: "Vault can be escaped",
    check: KNOWN[1]!.check.replaceAll("ESCAPE", "OUT"),
    bug: "OUT=allowed",
    fixed: "OUT=blocked",
  }
  const twice: Script = function* () {
    yield { calls: [charge(KNOWN[1]!), charge(KNOWN[1]!), charge(again)] }
  }
  const prosecutor: Script = function* (brief) {
    yield { calls: [showing(brief.includes(again.title) ? again : KNOWN[1]!)] }
  }
  // Skip demo's arbiter, which only matches KNOWN[1]'s bug string and would dispute `again` if it finishes first.
  await using s = await stand({ hunter: twice, prosecutor, arbiter: function* () {} })
  const { findings } = await audit(s, { scope: ["src/vault.ts"] })
  expect(findings.filter((f) => f.state === "proven")).toHaveLength(1)
  expect(findings.find((f) => f.state === "dismissed")?.reason).toContain("Same defect as")
  expect(new Set(findings.map((f) => f.id)).size).toBe(findings.length)
  // A charge that nobody tried to show is not an acquittal.
  await using t = await stand({ hunter: twice, prosecutor: function* () {} })
  expect((await audit(t, { scope: ["src/vault.ts"] })).reckoning.verdict).toBe("blind")
})

/** Two gates, twenty lines apart, and a road that is either busy or not. */
const GATES = [
  "export const north = (n: number) => n <= 10",
  ...Array.from({ length: 20 }, (_, i) => `export const stone${i} = ${i}`),
  "export const south = (n: number) => n <= 10",
  "",
].join("\n")

type Gate = Pick<KnownDefect, "title" | "line" | "cure" | "bug" | "fixed"> & { asks: string }

const gate = (name: "north" | "south", title: string, cure: string, asks: string, word: string): Gate => ({
  title,
  line: `export const ${name} = (n: number) => n <= 10`,
  cure: `export const ${name} = (n: number) => ${cure}`,
  asks,
  bug: `${word}=let in`,
  fixed: `${word}=refused`,
})

/** Runs an audit in which one reader brings these charges, and every one of them can be shown. */
async function tryGates(gates: Gate[], settings: Partial<Settings>, prepare?: (s: Stand) => void) {
  let readers = 0
  const s = await stand({
    hunter: function* () {
      if (readers++ > 0) return
      const calls = gates.map(({ title, line, cure }) => {
        const at = GATES.split("\n").indexOf(line) + 1
        const cited = { title, file: "src/gates.ts", lines: [at, at], excerpt: line, why: title }
        return { name: "accuse", input: { ...cited, cure: { start: at, end: at, text: cure } } }
      })
      yield { calls }
    },
    prosecutor: function* (brief) {
      const { asks, bug, fixed } = gates.find(({ title }) => brief.includes(`The charge: ${title}\n`))!
      const check = `import { north, south } from "../src/gates.ts"\nconsole.log(${asks} ? "${bug}" : "${fixed}")\n`
      yield { calls: [showing({ check, bug, fixed })] }
    },
    arbiter: function* () {},
  })
  await using _ = s
  await s.write("src/gates.ts", GATES)
  // Nothing is planted, because then a charge could hit that instead.
  Object.assign(s.settings, { parallel: 1, salt: 0, lot: 900, ...settings })
  prepare?.(s)
  const { findings } = await audit(s, { scope: ["src/gates.ts"], seats: ["hunter"] })
  const tried = s.events.flatMap((e) =>
    e.type === "finding" && e.finding.state === "on-trial" ? [e.finding.accusation.title] : [],
  )
  const of = (state: Finding["state"]) => findings.filter((f) => f.state === state).map((f) => f.accusation.title)
  return { s, findings, tried, of }
}

const NOBODY = gate("north", "Negatives are let in", "false", "north(-1)", "MINUS")
const TEN = gate("north", "Ten is let in", "n < 10", "north(10)", "TEN")
const HALF = gate("north", "Halves are let in", "n >= 0 && n <= 10 && Number.isInteger(n)", "north(0.5)", "HALF")
const SOUTH = gate("south", "Ten is let in at the south", "n < 10", "south(10)", "SOUTH")

test("no lines are tried twice before all were tried once, and likely repeats come last", async () => {
  const { tried, of, findings } = await tryGates([NOBODY, HALF, TEN, SOUTH], { place: 2 })
  expect(tried).toEqual([NOBODY, SOUTH, TEN].map((g) => g.title))
  // A cure that lets nobody in mends whatever else is wrong with that gate, and says nothing about it.
  expect(of("proven").sort()).toEqual([NOBODY, TEN, SOUTH].map((g) => g.title).sort())
  // This one also cures what was shown first, so it had to wait until there was enough.
  expect(findings.filter((f) => f.aside).map((f) => f.accusation.title)).toEqual([HALF.title])
})

test("being told to stop during the proofs costs only what was not shown yet", async () => {
  const stop = new AbortController()
  const { of } = await tryGates([TEN, HALF, SOUTH], {}, (s) => {
    s.signal = stop.signal
    const { emit } = s
    let trials = 0
    s.emit = (event) => {
      emit(event)
      if (event.type === "seat" && event.seat.startsWith("prosecutor") && event.state === "closed" && ++trials === 2)
        stop.abort()
    }
  })
  expect(of("proven")).toEqual([TEN.title, SOUTH.title])
  expect(of("accused")).toEqual([HALF.title])
})

test("a proof that looks at a clock is asked again when nothing else runs", async () => {
  const slow = { ...TEN, asks: "performance.now() > 0 && north(10)" }
  const nine = gate("north", "Only nine should be let in", "n <= 9", "north(10)", "NINE")
  const { of, findings } = await tryGates([slow, nine, SOUTH], {}, (s) => {
    const { emit } = s
    s.emit = (event) => {
      emit(event)
      // Whatever kept the machine busy is over once the last charge was found to repeat the first.
      if (event.type === "finding" && event.finding.sameAs)
        writeFileSync(join(s.root, "src/gates.ts"), GATES.replace("n <= 10", "n < 10"))
    }
  })
  expect(findings[0]).toMatchObject({ state: "dismissed", ruling: "flaky" })
  // The repeat was shown without a clock, so it stands now that the first one is gone.
  expect(of("proven")).toEqual([nine.title, SOUTH.title])
})

test("stopping an audit with --json still prints the report it wrote", async () => {
  const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), "demo", "--json"], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const reader = proc.stderr.getReader()
  const decoder = new TextDecoder()
  let err = ""
  let sent = false
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    err += decoder.decode(value, { stream: true })
    if (!sent && err.includes("++ prove ++")) {
      sent = true
      proc.kill("SIGTERM")
    }
  }
  const [exit, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()])
  expect(sent).toBe(true)
  expect(exit).toBe(2)
  expect(err).toContain("Stopped before the end")
  const report = JSON.parse(out)
  expect(Array.isArray(report.findings)).toBe(true)
  expect(report.reckoning).toBeDefined()
})

test("proving holds back a reserve for arbitration and records seat timing and turn exhaustion", async () => {
  const metered = (base: Model, tokensPerTurn: number): Model => ({
    ...base,
    open(options) {
      const inner = base.open(options)
      const charge = async (turn: ReturnType<typeof inner.say>) => {
        const res = await turn
        return { ...res, usage: { input: tokensPerTurn, cached: 0, output: 0 } }
      }
      return {
        say: (brief) => charge(inner.say(brief)),
        answer: (results, note) => charge(inner.answer(results, note)),
      }
    },
  })
  const ruled: string[] = []
  const { s, findings } = await tryGates([TEN, HALF, SOUTH], { tokens: 1000, reserve: 0.2 }, (stand) => {
    stand.budget = new Budget(1000)
    const baseModel = stand.model
    stand.model = (seat) => {
      if (seat === "arbiter") {
        return metered(
          {
            id: "test/arbiter",
            open: () => ({
              say: async () => ({
                text: "",
                calls: [
                  {
                    id: "1.0",
                    name: "rule",
                    input: { ruling: "defect", severity: "high", summary: "Confirmed defect." },
                  },
                ],
                stop: "calls",
                usage: { input: 0, cached: 0, output: 0 },
              }),
              answer: async () => ({ text: "", calls: [], stop: "done", usage: { input: 0, cached: 0, output: 0 } }),
            }),
          },
          50,
        )
      }
      // Prosecutor costs 450 tokens/turn so 2 trials spend 900 >= 800 proving cap, leaving 100 for arbitration.
      return seat === "prosecutor" ? metered(baseModel(seat), 450) : metered(baseModel(seat), 10)
    }
    const { emit } = stand
    stand.emit = (event) => {
      if (event.type === "finding" && event.finding.summary) ruled.push(event.finding.id)
      emit(event)
    }
  })
  // Proving stopped before the third charge, yet arbitration still gave second opinions on what was proven.
  expect(findings.filter((f) => f.state === "accused").length).toBeGreaterThanOrEqual(1)
  expect(ruled.length).toBeGreaterThanOrEqual(1)
  expect(s.budget.seats.some((m) => m.role === "prosecutor" && m.turns > 0)).toBe(true)
  expect(s.budget.seats.some((m) => m.role === "arbiter" && m.turns > 0)).toBe(true)

  // A seat that burns every turn without closing is flagged as exhausted and summarized by seat-stats.
  const { runSeat } = await import("../src/seats/run.ts")
  const { summarizeSeatMetrics } = await import("../trials/suite/seat-stats.ts")
  const endless: Model = {
    id: "test/endless",
    open: () => {
      const turn = async () => ({
        text: "",
        calls: [{ id: "1", name: "noop", input: {} }],
        stop: "calls" as const,
        usage: { input: 10, cached: 0, output: 5 },
      })
      return { say: turn, answer: turn }
    },
  }
  const b = new Budget(100_000)
  const end = await runSeat({
    seat: "slow-hunter",
    role: "hunter",
    model: endless,
    system: "",
    brief: "",
    tools: [
      {
        name: "noop",
        description: "",
        schema: { type: "object", properties: {}, required: [] },
        brief: () => "",
        run: async () => "ok",
      },
    ],
    budget: b,
    signal: new AbortController().signal,
    emit: () => {},
    maxTurns: 3,
  })
  expect(end).toBe("spent")
  expect(b.seats[0]).toMatchObject({ seat: "slow-hunter", turns: 3, maxTurns: 3, exhausted: true })
  expect(summarizeSeatMetrics(b.seats)).toMatchObject([{ role: "hunter", seats: 1, exhausted: 1 }])
})

test("an interrupted audit resumes where it stopped without re-running or re-billing finished seats", async () => {
  const stop = new AbortController()
  let firstRunId = ""
  let hunterCalls = 0
  let prosecutorCalls = 0
  const s = await stand({
    hunter: function* () {
      hunterCalls++
      if (hunterCalls > 1) return
      const calls = [TEN, HALF, SOUTH].map(({ title, line, cure }) => {
        const at = GATES.split("\n").indexOf(line) + 1
        return {
          name: "accuse",
          input: {
            title,
            file: "src/gates.ts",
            lines: [at, at],
            excerpt: line,
            why: title,
            cure: { start: at, end: at, text: cure },
          },
        }
      })
      yield { calls }
      yield { calls: [{ name: "look", input: { path: "src/gates.ts" } }] }
      yield { calls: [{ name: "rest", input: { summary: "done" } }] }
    },
    prosecutor: function* (brief) {
      prosecutorCalls++
      const { asks, bug, fixed } = [TEN, HALF, SOUTH].find(({ title }) => brief.includes(`The charge: ${title}\n`))!
      const check = `import { north, south } from "../src/gates.ts"\nconsole.log(${asks} ? "${bug}" : "${fixed}")\n`
      yield { calls: [showing({ check, bug, fixed })] }
    },
    arbiter: function* () {
      yield { calls: [{ name: "rule", input: { ruling: "defect", severity: "medium", summary: "Real bug." } }] }
    },
  })
  await using _ = s
  await s.write("src/gates.ts", GATES)
  Object.assign(s.settings, { parallel: 1, salt: 0, lot: 900 })
  s.signal = stop.signal
  const { emit } = s
  let closedProsecutors = 0
  s.emit = (event) => {
    emit(event)
    if (
      event.type === "seat" &&
      event.seat.startsWith("prosecutor") &&
      event.state === "closed" &&
      ++closedProsecutors === 1
    )
      stop.abort()
  }
  const partial = await audit(s, { scope: ["src/gates.ts"], seats: ["hunter"] })
  firstRunId = partial.runId
  expect(partial.findings.filter((f) => f.state === "proven")).toHaveLength(1)
  expect(partial.findings.filter((f) => f.state === "accused")).toHaveLength(2)

  // Resume with a fresh signal and fresh budget: finished hunter shifts and the proven trial must not run again.
  const hunterBefore = hunterCalls
  const prosecutorBefore = prosecutorCalls
  s.signal = new AbortController().signal
  s.emit = emit
  const resumed = await audit(s, { scope: ["src/gates.ts"], seats: ["hunter"], resume: firstRunId })
  expect(resumed.runId).toBe(firstRunId)
  expect(hunterCalls).toBe(hunterBefore)
  expect(prosecutorCalls).toBe(prosecutorBefore + 2)
  expect(resumed.findings.filter((f) => f.state === "proven")).toHaveLength(3)
  expect(resumed.findings.every((f) => f.summary === "Real bug.")).toBe(true)
  expect(resumed.stages.some((st) => st.stage === "prove")).toBe(true)
})

test("nearby accusations cluster into one place and highest independent agreement is tried and ranked first", async () => {
  const { rankPlaces } = await import("../src/core/places.ts")
  const { plainLog } = await import("../src/plain.ts")
  // Two gates 21 lines apart, with a second line 5 lines below `south` (within the 10-line cluster gap).
  const code = [
    GATES.trimEnd(),
    "export const southNote = 1",
    "export const southNote2 = 2",
    "export const southNote3 = 3",
    "export const southNote4 = 4",
    "// South checks stay under 10.",
    "export const southCheck = (n: number) => n <= 10",
    "",
  ].join("\n")
  const southLine = code.split("\n").indexOf(SOUTH.line) + 1
  const southCheckLine = code.split("\n").indexOf("export const southCheck = (n: number) => n <= 10") + 1
  let hunterRuns = 0
  await using s = await stand({
    hunter: function* () {
      if (hunterRuns++ > 0) return
      yield {
        calls: [
          {
            name: "accuse",
            input: {
              title: TEN.title,
              file: "src/gates.ts",
              lines: [1, 1],
              excerpt: TEN.line,
              why: TEN.title,
              cure: { start: 1, end: 1, text: TEN.cure },
            },
          },
          {
            name: "accuse",
            input: {
              title: SOUTH.title,
              file: "src/gates.ts",
              lines: [southLine, southLine],
              excerpt: SOUTH.line,
              why: SOUTH.title,
              cure: { start: southLine, end: southLine, text: SOUTH.cure },
            },
          },
        ],
      }
    },
    confronter: function* () {
      yield {
        calls: [
          {
            name: "accuse",
            input: {
              title: "South check allows 10",
              file: "src/gates.ts",
              lines: [southCheckLine, southCheckLine],
              excerpt: "export const southCheck = (n: number) => n <= 10",
              why: "Allows 10.",
              cure: {
                start: southCheckLine,
                end: southCheckLine,
                text: "export const southCheck = (n: number) => n < 10",
              },
            },
          },
        ],
      }
    },
    prosecutor: function* (brief) {
      if (brief.includes("South check allows 10")) {
        yield {
          calls: [
            showing({
              check: `import { southCheck } from "../src/gates.ts"\nconsole.log(southCheck(10) ? "SC=bug" : "SC=ok")\n`,
              bug: "SC=bug",
              fixed: "SC=ok",
            }),
          ],
        }
        return
      }
      const g = brief.includes(SOUTH.title) ? SOUTH : TEN
      const check = `import { north, south } from "../src/gates.ts"\nconsole.log(${g.asks} ? "${g.bug}" : "${g.fixed}")\n`
      yield { calls: [showing({ check, bug: g.bug, fixed: g.fixed })] }
    },
    arbiter: function* () {
      yield { calls: [{ name: "rule", input: { ruling: "defect", severity: "high", summary: "Confirmed." } }] }
    },
  })
  await s.write("src/gates.ts", code)
  Object.assign(s.settings, { parallel: 1, salt: 0, lot: 900 })
  const report = await audit(s, { scope: ["src/gates.ts"], seats: ["hunter", "confronter"] })
  const tried = s.events.flatMap((e) =>
    e.type === "finding" && e.finding.state === "on-trial" ? [e.finding.accusation.title] : [],
  )
  // South (2 reviewer kinds: hunter + confronter within 10 lines) must cluster into rank #1 and run before north.
  expect(report.places).toHaveLength(2)
  expect(report.places[0]).toMatchObject({
    rank: 1,
    lines: [southLine, southCheckLine],
    roles: ["confronter", "hunter"],
  })
  expect(report.places[1]).toMatchObject({ rank: 2, lines: [1, 1], roles: ["hunter"] })
  expect(tried[0]).not.toBe(TEN.title)
  const placesEvent = s.events.find((e) => e.type === "places")
  expect(placesEvent?.type).toBe("places")
  const printed: string[] = []
  plainLog((row) => printed.push(row), false, false)(placesEvent!)
  expect(printed.join("\n")).toContain("++ top places (2 of 2) ++")
  // Length ablation ranks the wider span ahead of a single-line place too.
  expect(
    rankPlaces(
      report.findings.map((f) => ({
        id: f.id,
        file: f.accusation.file,
        lines: f.accusation.lines,
        role: f.role,
        by: f.by,
        state: f.state,
      })),
      { by: "length" },
    )[0]?.lines,
  ).toEqual([southLine, southCheckLine])
})

test("arbiter sees the broken promise as a claim, disputed clashes prompt the user, and decree --resolve settles future runs", async () => {
  const { COMMANDS, readArgs } = await import("../src/commands.ts")
  const { Ledger } = await import("../src/core/ledger.ts")
  const { survey } = await import("../src/core/tree.ts")
  const { oathErrands } = await import("../src/flow/duties.ts")
  const { plainLog } = await import("../src/plain.ts")
  const decreeCmd = COMMANDS.find((c) => c.name === "decree")!

  const arbiterBriefs: string[] = []
  await using s = await stand({
    arbiter: function* (brief) {
      arbiterBriefs.push(brief)
      yield {
        calls: [
          {
            name: "rule",
            input: { ruling: "by-design", severity: "low", summary: "Sessions stay valid for ten days." },
          },
        ],
      }
    },
  })
  Object.assign(s.settings, { parallel: 1, salt: 0 })
  const first = await audit(s, { scope: ["src/session.ts"], seats: ["oathbreaker"] })
  const disputed = first.findings.find((f) => f.state === "disputed" && f.breaks)
  expect(disputed).toBeDefined()
  expect(arbiterBriefs.some((b) => b.includes("Project claim (") && b.includes("Treat it as a claim"))).toBe(true)

  // Plain log prints the explicit human clash prompt for disputed promise findings.
  const clashOut: string[] = []
  plainLog((row) => clashOut.push(row), false, false)({ type: "finding", finding: disputed! })
  const clashText = clashOut.join("\n")
  expect(clashText).toContain("The project says (")
  expect(clashText).toContain("Which is right?")
  expect(clashText).toContain(`ripper decree --resolve ${disputed!.id} code|promise`)

  // Resolving in favour of `code` seals a decree and stops future oathErrands from re-asking that promise.
  const resCode = await decreeCmd.run(s, readArgs(["--resolve", disputed!.id, "code", "intentional"]))
  expect(resCode.exit).toBe(0)
  const stored = (await Ledger.open(s.root)).decrees()
  expect(stored.at(-1)?.resolution).toMatchObject({ findingId: disputed!.id, side: "code" })
  const nextOaths = await oathErrands(s, await survey(s.root), ["src/session.ts"])
  const askedTexts = nextOaths.errands.flatMap((e) => e.duties.map((d) => d.text))
  expect(askedTexts).not.toContain(disputed!.breaks!.text)

  // A later `promise` resolution overrides an earlier `code` resolution so the promise is asked again.
  await decreeCmd.run(s, readArgs(["--resolve", disputed!.id, "promise", "re-enabled"]))
  const reopenedOaths = await oathErrands(s, await survey(s.root), ["src/session.ts"])
  const reopenedTexts = reopenedOaths.errands.flatMap((e) => e.duties.map((d) => d.text))
  expect(reopenedTexts).toContain(disputed!.breaks!.text)

  // Resolving in favour of `promise` prevents a model's `by-design` opinion from re-disputing it in code,
  // and resolving a finding without `breaks` is rejected as Misuse.
  await using t = await stand({
    arbiter: function* () {
      yield {
        calls: [
          {
            name: "rule",
            input: { ruling: "by-design", severity: "high", summary: "Sessions stay valid for ten days." },
          },
        ],
      }
    },
  })
  Object.assign(t.settings, { parallel: 1, salt: 0 })
  const second = await audit(t, { scope: ["src/session.ts"], seats: ["oathbreaker"] })
  const toForce = second.findings.find((f) => f.state === "disputed" && f.breaks)!
  await decreeCmd.run(t, readArgs(["--resolve", toForce.id, "promise"]))
  const afterDecree = await audit(t, { scope: ["src/session.ts"], seats: ["oathbreaker"] })
  const standing = afterDecree.findings.find((f) => f.breaks?.text === toForce.breaks!.text)
  expect(standing?.state).toBe("proven")

  const hunterOnly = await audit(t, { scope: ["src/session.ts"], seats: ["hunter"] })
  const nonPromise = hunterOnly.findings.find((f) => !f.breaks && (f.state === "proven" || f.state === "disputed"))
  expect(nonPromise).toBeDefined()
  await expect(decreeCmd.run(t, readArgs(["--resolve", nonPromise!.id, "promise"]))).rejects.toThrow(
    /not backed by a project promise/,
  )
}, 15_000)

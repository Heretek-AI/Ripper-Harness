import { expect, test } from "bun:test"
import { veil } from "../src/core/veil.ts"
import { KNOWN, RELIQUARY } from "../src/demo/reliquary.ts"
import { charge, planted, showing } from "../src/demo/script.ts"
import { audit } from "../src/flow/audit.ts"
import type { Script } from "../src/model/scripted.ts"
import { type Model, ModelError } from "../src/model/types.ts"
import { stand } from "./reliquary.ts"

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
  await using s = await stand({ hunter: twice, prosecutor })
  const { findings } = await audit(s, { scope: ["src/vault.ts"] })
  expect(findings.filter((f) => f.state === "proven")).toHaveLength(1)
  expect(findings.find((f) => f.state === "dismissed")?.reason).toContain("Same defect as")
  expect(new Set(findings.map((f) => f.id)).size).toBe(findings.length)
  // A charge whose cure also mends its neighbour may hold a second defect, so it gets a trial of its own.
  const range = (title: string, cure: string, input: number, word: string) => {
    const [bug, fixed] = [`${word}=let in`, `${word}=refused`]
    const check = `import { allowed } from "../src/range.ts"\nconsole.log(allowed(${input}) ? "${bug}" : "${fixed}")\n`
    return { ...KNOWN[1]!, title, file: "src/range.ts", line: "  return n <= 10", cure, check, bug, fixed }
  }
  const upper = range("Ten is let in", "  return n < 10", 10, "TEN")
  const both = range("Negatives are let in", "  return n >= 0 && n < 10", -1, "MINUS")
  await using r = await stand({
    hunter: function* () {
      // The demo's own charge() looks a line up in the demo project, and this file is not part of it.
      const calls = [upper, both].map((known) => {
        const { name, input } = charge(known)
        return { name, input: { ...input, lines: [2, 2], cure: { start: 2, end: 2, text: known.cure } } }
      })
      yield { calls }
    },
    prosecutor: function* (brief) {
      yield { calls: [showing(brief.includes(both.title) ? both : upper)] }
    },
  })
  await r.write("src/range.ts", "export function allowed(n: number): boolean {\n  return n <= 10\n}\n")
  // One at a time, and nothing planted: the file has only the one line to plant in.
  Object.assign(r.settings, { parallel: 1, salt: 0 })
  const ranged = await audit(r, { scope: ["src/range.ts"] })
  const standing = ranged.findings.filter((f) => f.state !== "dismissed")
  expect(standing.map((f) => f.accusation.title).sort()).toEqual([both.title, upper.title])
  // A charge that nobody tried to show is not an acquittal.
  await using t = await stand({ hunter: twice, prosecutor: function* () {} })
  expect((await audit(t, { scope: ["src/vault.ts"] })).reckoning.verdict).toBe("blind")
})

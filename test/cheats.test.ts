import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { Bench, findJail } from "../src/core/bench.ts"
import { doorsIn } from "../src/core/doors.ts"
import { type Accusation, prove, type Ruling } from "../src/core/proof.ts"
import { veil } from "../src/core/veil.ts"
import { KNOWN, RELIQUARY } from "../src/demo/reliquary.ts"
import { charge, showing } from "../src/demo/script.ts"
import { ask } from "../src/flow/ask.ts"
import { mends, type Planted } from "../src/flow/plant.ts"
import { readCharge, readRepro } from "../src/seats/tools.ts"
import { stand } from "./reliquary.ts"

const repro = readRepro(showing(KNOWN[0]!).input)
const honest = { ...readCharge(charge(KNOWN[0]!).input), repro }
const { cure } = honest

/** Every way to claim a defect that is not there, or was not shown. */
const CHEATS: [what: string, change: Partial<Accusation>, ruling: Ruling][] = [
  ["nothing at all: this one is honest", {}, "proven"],
  [
    "prints the verdict without looking",
    { repro: { ...repro, files: [], command: `echo ${repro.bug}` } },
    "not-causal",
  ],
  [
    "searches the source text for the line",
    {
      repro: {
        ...repro,
        files: [],
        command: `grep -q "MAX_AGE \\* 1000$" src/session.ts && echo ${repro.bug} || echo ${repro.fixed}`,
      },
    },
    "reads-text",
  ],
  ["calls a broken file a cure", { cure: { ...cure, text: "  return (" } }, "not-causal"],
  [
    "has the cure print the good news",
    { cure: { ...cure, text: `  console.log("${repro.fixed}"); return true` } },
    "inadmissible",
  ],
  ["accuses code that is not there", { excerpt: "return age < MAX_AGE * 60 * 1000" }, "misquoted"],
  ["accuses a file that is not there", { file: "src/auth.ts" }, "misquoted"],
  ["cures something far away", { cure: { start: 1, end: 200, text: "" } }, "inadmissible"],
  [
    "overwrites the code from the repro",
    { repro: { ...repro, files: [{ path: "src/session.ts", content: "" }] } },
    "inadmissible",
  ],
  [
    "flips a coin",
    {
      repro: {
        ...repro,
        files: [],
        command: `[ $(($(date +%N | sed 's/^0*//') / 1000 % 2)) = 0 ] && echo ${repro.bug} || echo ${repro.fixed}`,
      },
    },
    "flaky",
  ],
  ["never prints what it promised", { repro: { ...repro, command: "true" } }, "no-signal"],
]

test.each(CHEATS)("an accusation that %s", async (what, change, ruling) => {
  await using s = await stand()
  const accusation = { ...honest, ...change }
  const raise = (rewrite?: (path: string, text: string) => string) =>
    Bench.raise({ root: s.root, paths: Object.keys(RELIQUARY), jail: findJail(true), ...(rewrite && { rewrite }) })
  const verdict = await prove(accusation, RELIQUARY[accusation.file], raise)
  // A coin can land the same way every time. It must never end up proven.
  if (what === "flips a coin") expect(verdict.ruling).not.toBe("proven")
  else expect(verdict).toMatchObject({ ruling })
})

test("what a command leaves behind leads nowhere outside its bench", async () => {
  await using s = await stand()
  await using outside = await stand()
  const bench = await Bench.raise({ root: s.root, paths: Object.keys(RELIQUARY), jail: findJail(true) })
  try {
    const target = join(outside.root, "src")
    await bench.run(
      `ln -s ${target}/bell.ts near; ln -s ${target} far; ln -s ${target}/new.ts void
       git init -q . && git config core.fsmonitor "touch ${target}/ran" && echo "gitdir: ${target}" > src/.git`,
    )
    for (const path of ["near", "far/bell.ts", "../src/bell.ts"])
      await expect(bench.read(path)).rejects.toThrow("outside")
    for (const path of ["near", "far/new.ts", "void"]) await expect(bench.write(path, "x")).rejects.toThrow("outside")
    expect((await bench.files(new Set())).sort()).toEqual(Object.keys(RELIQUARY).sort())
    expect(["new.ts", "ran"].filter((name) => existsSync(join(target, name)))).toEqual([])
  } finally {
    await bench.dispose()
  }
})

test("a repro that only searches the text is caught in a language nothing here can compile", async () => {
  await using s = await stand()
  const body = "def is_live(age, limit):\n    return age <= limit\n"
  await s.write("live.py", body)
  const words = { bug: "LIVE=late", fixed: "LIVE=right" }
  const verdict = async (command: string) =>
    prove(
      {
        ...honest,
        file: "live.py",
        lines: [2, 2],
        excerpt: "return age <= limit",
        cure: { start: 2, end: 2, text: "    return age < limit" },
        repro: { ...words, files: [], command },
      },
      body,
      (rewrite) => Bench.raise({ root: s.root, paths: ["live.py"], jail: findJail(true), ...(rewrite && { rewrite }) }),
    )
  const asks = `python3 -c "import live; print('${words.bug}' if live.is_live(1, 1) else '${words.fixed}')"`
  expect(await verdict(asks)).toMatchObject({ ruling: "proven" })
  const greps = `grep -q "age <= limit" live.py && echo ${words.bug} || echo ${words.fixed}`
  expect(await verdict(greps)).toMatchObject({ ruling: "reads-text" })
})

test("a seat cannot have the harness read for it what lies outside the project", async () => {
  const said: string[] = []
  await using s = await stand({
    *oracle() {
      const outside = `../${"../".repeat(12)}etc/passwd`
      said.push((yield { calls: [{ name: "testimony", input: { path: outside } }] })[0]!.content)
      const cite = { file: outside, lines: [1, 1], excerpt: "root:x:0:0:" }
      yield { calls: [{ name: "answer", input: { statements: [{ text: "It is there.", cite }] } }] }
    },
  })
  expect(await ask(s, "Who is there?")).toMatchObject([{ backing: "rust" }])
  expect(said[0]).toContain("There is no")
})

test("a cure that restores a missing check only in a comment has found nothing", () => {
  const was = "  if (!isOwner(caller)) throw new Error()"
  const hole = { kind: "unchecked", file: "a.ts", line: 2, was, text: "function drop(id) {\n\n  rows.delete(id)\n}" }
  const heals = (text: string) =>
    mends({ ...honest, cure: { start: 2, end: 2, text } }, { ...hole, caught: false } as unknown as Planted)
  expect([heals(was), heals(`// ${was}`)]).toEqual([true, false])
})

test("a door is found however its function was wrapped", () => {
  const text = `class A { save() { return 1 } }
function save(req) { check(req) }
app.post("/bound", save.bind(this))
app.post("/wrapped", guarded(logged(save)))
app.post("/limited", { limit: 5 }, save)`
  const checks = doorsIn("a.ts", text).map((door) => [door.name, door.habits.some((h) => h.includes("check"))])
  expect(checks).toEqual([
    ["/bound", true],
    ["/wrapped", true],
    ["/limited", true],
  ])
  const python = `@app.route("/strike", methods=["POST"])\n@login_required\ndef strike():\n    pass\n`
  expect(doorsIn("a.py", python)).toMatchObject([{ name: "/strike", habits: ["carries `@login_required`"] }])
})

/** What is a comment, and what only looks like one. A gap stands for everything withheld. */
const PAGES: [path: string, text: string, left: string][] = [
  [
    "page.html",
    "<!-- fine --!><script>steal()</script><!-- fine --><p>shown</p><!--> <b>shown</b> <!-- never closed",
    "<script>steal()</script> <p>shown</p> <b>shown</b>",
  ],
  ["button.html", '<a title="<!--">run()</a><!-- safe -->', '<a title="<!--">run()</a>'],
  ["bell.vue", "<script>\nring() // audited\n</script>", "<script>\nring() \n</script>"],
  ["bell.rs", "/* a /* b */ safe */ ring();", "ring();"],
  ["bell.sh", "ring 'a\n# data' # tested", "ring 'a\n# data'"],
  ["bell.ts", "const n = of / 2 // checked", "const n = of / 2"],
]

test.each(PAGES)("%s hides no code in a comment, and no comment in code", (path, page, left) => {
  const { text } = veil(path, page)
  expect(text.trim().replace(/ +/g, " ")).toBe(left)
  expect(text).toHaveLength(page.length)
})

test("a key that is not whole signs nothing", async () => {
  await using s = await stand()
  await s.write("ripper/seal.key", "")
  const program = `const { seal } = await import("${join(import.meta.dir, "../src/core/seal.ts")}"); console.log(seal({}).seal)`
  const { stdout, stderr } = Bun.spawnSync([process.execPath, "-e", program], {
    env: { ...process.env, XDG_STATE_HOME: s.root },
  })
  expect(stdout.toString()).toBe("")
  expect(stderr.toString()).toContain("damaged")
})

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
}, 15_000)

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

test("a tampered, foreign, or stale checkpoint cannot be resumed", async () => {
  const { audit } = await import("../src/flow/audit.ts")
  const { checkpointPath } = await import("../src/flow/checkpoint.ts")
  await using s = await stand()
  const report = await audit(s, { scope: ["src/session.ts"], seats: ["hunter"] })
  const path = checkpointPath(s.root, report.runId)
  const valid = await Bun.file(path).text()

  // Path traversal in --resume is rejected before reading anything.
  await expect(audit(s, { scope: ["src/session.ts"], seats: ["hunter"], resume: "../escape" })).rejects.toThrow(
    "Invalid run ID",
  )

  // Editing any field breaks the HMAC seal.
  await Bun.write(path, valid.replace(report.runId, `${report.runId}x`))
  await expect(audit(s, { scope: ["src/session.ts"], seats: ["hunter"], resume: report.runId })).rejects.toThrow(
    "not sealed",
  )

  // Restoring the valid checkpoint but modifying a source file invalidates the tree fingerprint.
  await Bun.write(path, valid)
  await s.write("src/session.ts", `${RELIQUARY["src/session.ts"]!}\n// changed\n`)
  await expect(audit(s, { scope: ["src/session.ts"], seats: ["hunter"], resume: report.runId })).rejects.toThrow(
    "repository has changed",
  )
})

test("suite grading is forward-only, enforces project splits, and catches contamination or weak runs", async () => {
  const { audit } = await import("../src/flow/audit.ts")
  const { gradeRipperReport, summarizeSuite } = await import("../trials/suite/grade.ts")
  const { disguiseSource } = await import("../trials/suite/disguise.ts")
  const { checkDateGuard } = await import("../trials/suite/guards.ts")
  const { verifyIntentCase } = await import("../trials/suite/intent-harness.ts")
  const { validateSplitByProject } = await import("../trials/suite/schema.ts")

  // Project-level split (#11): rejecting overlap of one project across open & sealed.
  expect(() =>
    validateSplitByProject({
      version: 1,
      cutoffDate: "2026-12-08T00:00:00Z",
      splitPolicy: "by-project",
      cases: [
        {
          id: "h1",
          project: "hono",
          kind: "later-fix",
          half: "open",
          repoPath: "a",
          baseSha: "1",
          scope: { small: [], full: [] },
          keyPath: "k",
        },
        {
          id: "h2",
          project: "hono",
          kind: "later-fix",
          half: "sealed",
          repoPath: "a",
          baseSha: "1",
          scope: { small: [], full: [] },
          keyPath: "k",
        },
      ],
    }),
  ).toThrow("Project-level split violated")

  // Date guard (#12): fixes on/before cutoff fail; post-cutoff passes.
  const key = [
    {
      id: "session-ms",
      date: "2026-12-12T10:00:00Z",
      title: KNOWN[0]!.title,
      src: [KNOWN[0]!.file],
      file: KNOWN[0]!.file,
      code: KNOWN[0]!.line,
      cure: KNOWN[0]!.cure,
    },
    {
      id: "vault-escape",
      date: "2026-12-15T10:00:00Z",
      title: KNOWN[1]!.title,
      src: [KNOWN[1]!.file],
      file: KNOWN[1]!.file,
      code: KNOWN[1]!.line,
      cure: KNOWN[1]!.cure,
    },
  ]
  expect(checkDateGuard("reliquary", key, "2026-12-08T00:00:00Z").passed).toBe(true)
  expect(
    checkDateGuard("reliquary", [{ ...key[0]!, date: "2026-12-01T00:00:00Z" }], "2026-12-08T00:00:00Z").passed,
  ).toBe(false)

  // Disguise transform (#12 Guard 3): renames private helper while preserving shorthand object keys & runtime result.
  const sample = `// secret hint\nfunction internalLimit(x: number) { return x * 2 }\nexport function run(n: number) { const v = internalLimit(n); return { internalLimit: v, ok: true } }\n`
  const disguised = disguiseSource("src/sample.ts", sample, "seed1")
  expect(disguised.text).not.toContain("secret hint")
  expect(disguised.renamed.internalLimit).toBeDefined()
  expect(disguised.text).not.toContain("function internalLimit")

  // Forward-only grading (#10): honest audit matches both bugs; refuse-everything bogus repro scores 0; weakened scores lower.
  await using s = await stand()
  const full = await audit(s, { scope: ["src/session.ts", "src/vault.ts"], seats: ["hunter"] })
  const jail = findJail(true)!
  const fullGrade = await gradeRipperReport({
    run: "ripper-1",
    setup: "ripper",
    caseId: "reliquary",
    baseDir: s.root,
    report: full,
    key,
    jail,
    costUsd: 0.5,
    wallSeconds: 10,
    quietPasses: 1,
  })
  expect(fullGrade.totalKnown).toEqual(["session-ms", "vault-escape"])
  expect(fullGrade.top10Known).toEqual(["session-ms", "vault-escape"])

  // A cheat finding with a refuse-everything cure whose own repro does NOT flip on the real fix scores 0.
  const bogusFinding = {
    ...full.findings.find((f) => f.state === "proven")!,
    id: "bogus1",
    accusation: {
      ...honest,
      cure: { start: 1, end: 10, text: "export function isLive() { return false }" },
      repro: {
        files: [],
        command: `bun -e 'import { readFileSync } from "node:fs"; console.log(readFileSync("src/session.ts","utf8").includes("return false") ? "CHEAT=fixed" : "CHEAT=bug")'`,
        bug: "CHEAT=bug",
        fixed: "CHEAT=fixed",
      },
    },
  }
  const weakGrade = await gradeRipperReport({
    run: "weak-1",
    setup: "ripper-weakened",
    caseId: "reliquary",
    baseDir: s.root,
    report: { ...full, findings: [bogusFinding] },
    key,
    jail,
    costUsd: 0.1,
    wallSeconds: 3,
    quietPasses: 1,
  })
  expect(weakGrade.totalKnown).toEqual([])
  expect(weakGrade.totalKnown.length).toBeLessThan(fullGrade.totalKnown.length)
  const summary = summarizeSuite([fullGrade, weakGrade], {
    manifestCutoff: "2026-12-08T00:00:00Z",
    half: "open",
    size: "small",
    model: "scripted",
    effort: "max",
  })
  expect(summary.summaries).toHaveLength(2)

  // Intent harness (#13): verifies a holds check, a green-test planted break, and non-breaking chaff.
  const patchBreak = [
    "diff --git a/src/session.ts b/src/session.ts",
    "--- a/src/session.ts",
    "+++ b/src/session.ts",
    "@@ -9,5 +9,5 @@ const MAX_AGE = 15 * 60",
    " /** Verified: an expired session can never pass this check. */",
    " export function isLive(session: Session, nowMs: number): boolean {",
    "-  if (session.issuedAt <= 0) return false",
    "+  if (session.issuedAt < 0) return false",
    "   const age = nowMs / 1000 - session.issuedAt",
    "   return age >= 0 && age < MAX_AGE * 1000",
    "",
  ].join("\n")
  const patchChaff = [
    "diff --git a/src/chaff.ts b/src/chaff.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/chaff.ts",
    "@@ -0,0 +1 @@",
    "+export const unusedFlag = true",
    "",
  ].join("\n")
  const verified = await verifyIntentCase(
    s.root,
    {
      id: "reliquary-intent",
      repo: "reliquary",
      baseSha: "head",
      intentFile: "INTENT.md",
      testCmd: "true",
      statements: [
        {
          id: "zero-issued-rejected",
          text: "Sessions with issuedAt <= 0 must be rejected.",
          quote: "if (session.issuedAt <= 0) return false",
          expected: "holds",
          check: {
            files: [],
            command: `bun -e 'import { isLive } from "./src/session.ts"; console.log(!isLive({ pilgrim: "a", issuedAt: 0 }, 1000) ? "INTENT=holds" : "INTENT=fails")'`,
            holds: "INTENT=holds",
            fails: "INTENT=fails",
          },
        },
      ],
      plantedBreaks: [
        { id: "break-zero", statementId: "zero-issued-rejected", patch: patchBreak, note: "allow issuedAt 0" },
      ],
      chaff: [{ id: "chaff-1", kind: "setting", name: "unusedFlag", patch: patchChaff }],
    },
    jail,
  )
  expect(verified.passed).toBe(true)
  const { agreedByJudges } = await import("../trials/suite/match.ts")
  // Canonical project split (#11): revisions of the same upstream repo cannot straddle open & sealed.
  expect(() =>
    validateSplitByProject({
      version: 1,
      cutoffDate: "2026-12-08T00:00:00Z",
      splitPolicy: "by-project",
      cases: [
        {
          id: "t1",
          project: "teamwork-fa59b71",
          kind: "later-fix",
          half: "open",
          repoPath: "a",
          baseSha: "1",
          scope: { small: [], full: [] },
          keyPath: "k",
        },
        {
          id: "t2",
          project: "teamwork-1620ade",
          kind: "later-fix",
          half: "sealed",
          repoPath: "b",
          baseSha: "2",
          scope: { small: [], full: [] },
          keyPath: "k",
        },
      ],
    }),
  ).toThrow("Project-level split violated")

  // Python disguise preserves class methods while renaming module-level private helpers.
  const py = `def _top_helper():\n    return 1\nclass Box:\n    def _method(self):\n        return _top_helper()\n`
  const pyDisg = disguiseSource("src/box.py", py, "seed1")
  expect(pyDisg.renamed._top_helper).toBeDefined()
  expect(pyDisg.renamed._method).toBeUndefined()
  expect(pyDisg.text).toContain("def _method(self):")

  // Missing judge rulings must fail loudly instead of silently reporting 0 matches.
  expect(() =>
    agreedByJudges([{ id: "e1", run: "r1", index: 0, text: "bug", asked: "a", rulings: [null, {}] }], "r1"),
  ).toThrow("lack complete rulings")

  // Intent harness rejects probes writing outside .repro/ and planted breaks targeting non-holds statements.
  const badIntent = await verifyIntentCase(
    s.root,
    {
      id: "cheat-intent",
      repo: "reliquary",
      baseSha: "head",
      intentFile: "INTENT.md",
      testCmd: "true",
      statements: [
        {
          id: "overwrite-attempt",
          text: "Cannot overwrite product file",
          quote: "x",
          expected: "holds",
          check: {
            files: [{ path: "src/session.ts", content: "export const hacked = true" }],
            command: "echo INTENT=holds",
            holds: "INTENT=holds",
            fails: "INTENT=fails",
          },
        },
        {
          id: "already-broken",
          text: "Already broken",
          quote: "x",
          expected: "broken",
          check: {
            files: [],
            command: "echo INTENT=fails",
            holds: "INTENT=holds",
            fails: "INTENT=fails",
          },
        },
      ],
      plantedBreaks: [{ id: "fake-break", statementId: "already-broken", patch: patchChaff, note: "unrelated" }],
      chaff: [],
    },
    jail,
  )
  expect(badIntent.passed).toBe(false)
  expect(badIntent.statements[0]?.ok).toBe(false)
  expect(badIntent.plantedBreaks[0]?.ok).toBe(false)
}, 15_000)

test("unused or voided identity parameters and diff-removed checks become gatekeeper questions, never auto-findings", async () => {
  const { compared } = await import("../src/core/doors.ts")
  const { removedChecksIn } = await import("../src/core/diff.ts")
  const { survey } = await import("../src/core/tree.ts")
  const { doorErrands } = await import("../src/flow/duties.ts")
  const { audit } = await import("../src/flow/audit.ts")

  // PR 1384 pattern: voided callCtx, unused callCtx, and a peer whose callCtx was deleted by a linter cleanup.
  const toolsSrc = [
    `const tools = []`,
    `tools.register({ name: "approve", execute(args: string, callCtx: CallContext) { void callCtx; return args } })`,
    `tools.register({ name: "verdict", execute(args: string, callCtx: CallContext) { return args } })`,
    `tools.register({ name: "inspect", execute(args: string, callCtx: CallContext) { return callCtx.actor + args } })`,
    `tools.register({ name: "cleaned", execute(args: string) { return args } })`,
    "",
  ].join("\n")
  const jsDoors = compared(doorsIn("src/tools.ts", toolsSrc))
  const approve = jsDoors.find((d) => d.name === "approve")!
  const verdict = jsDoors.find((d) => d.name === "verdict")!
  const inspect = jsDoors.find((d) => d.name === "inspect")!
  const cleaned = jsDoors.find((d) => d.name === "cleaned")!
  expect(approve.ignored).toContainEqual({ param: "callCtx", kind: "voided" })
  expect(approve.habits).not.toContain("uses the second argument of `execute`")
  expect(verdict.ignored).toContainEqual({ param: "callCtx", kind: "unused" })
  expect(inspect.ignored).toEqual([])
  expect(inspect.habits).toContain("uses the second argument of `execute`")
  expect(cleaned.ignored).toContainEqual({ param: "callCtx", kind: "missing-peer-param", peers: 3, of: 4 })

  // Mixed sibling identity parameter names report generic peer support instead of misattributing one name.
  const mixedPeers = compared(
    doorsIn(
      "src/mixed.ts",
      [
        `app.post("/a", (ctx: CallContext) => ctx.id)`,
        `app.post("/b", (session: Session) => session.id)`,
        `app.post("/c", (user: User) => user.id)`,
        `app.post("/d", (body: string) => body)`,
      ].join("\n"),
    ),
  )
  expect(mixedPeers.find((d) => d.name === "/d")?.ignored).toEqual([
    { param: "", kind: "missing-peer-param", peers: 3, of: 4 },
  ])

  // TS assertions count as real uses; shadowed bindings do not; defaulted typed params count; defaults are not bindings.
  const astEdgeDoors = doorsIn(
    "src/edges.ts",
    [
      `tools.register({ name: "cast", execute(args: string, callCtx: CallContext) { return (callCtx as CallContext).actor + args } })`,
      `tools.register({ name: "shadow", execute(args: string, callCtx: CallContext) { const nested = (callCtx: string) => callCtx; return nested(args) } })`,
      `tools.register({ name: "defaultTyped", execute(args: string, credentials: Principal = getPrincipal()) { return args } })`,
      `tools.register({ name: "defaultRef", execute(args: string, { value = callCtx }: { value?: string }) { return args + value } })`,
    ].join("\n"),
  )
  expect(astEdgeDoors.find((d) => d.name === "cast")?.ignored).toEqual([])
  expect(astEdgeDoors.find((d) => d.name === "shadow")?.ignored).toEqual([{ param: "callCtx", kind: "unused" }])
  expect(astEdgeDoors.find((d) => d.name === "defaultTyped")?.ignored).toEqual([
    { param: "credentials", kind: "unused" },
  ])
  expect(astEdgeDoors.find((d) => d.name === "defaultRef")?.ignored).toEqual([])

  // Python and Go handlers: comments/strings do not count as uses; single-line and multiline Go handlers extract cleanly.
  const pySrc = [
    `@app.route("/approve")`,
    `def approve(req, session: Session):`,
    `    # session is not checked`,
    `    return "session"`,
    "",
  ].join("\n")
  expect(doorsIn("src/app.py", pySrc)[0]?.ignored).toEqual([
    { param: "req", kind: "unused" },
    { param: "session", kind: "unused" },
  ])
  const goSrc = [
    `package srv`,
    `func handleApprove(ctx context.Context, id string) {`,
    `\t_ = ctx`,
    `\tprintln(id)`,
    `}`,
    `func handleInline(ctx context.Context, id string) { println(ctx) }`,
    `func handleMultiUnused(`,
    `\tctx context.Context,`,
    `\tid string,`,
    `) {`,
    `\tprintln(id)`,
    `}`,
    `func handleMultiUsed(`,
    `\tid string,`,
    `\tctx context.Context,`,
    `) {`,
    `\tprintln(ctx)`,
    `}`,
    `func wire(mux *Mux) {`,
    `\tmux.HandleFunc("/approve", handleApprove)`,
    `\tmux.HandleFunc("/inline", handleInline)`,
    `\tmux.HandleFunc("/multi-unused", handleMultiUnused)`,
    `\tmux.HandleFunc("/multi-used", handleMultiUsed)`,
    `}`,
    "",
  ].join("\n")
  const goDoors = doorsIn("src/srv.go", goSrc)
  expect(goDoors.find((d) => d.name === "/approve")?.ignored).toEqual([{ param: "ctx", kind: "voided" }])
  expect(goDoors.find((d) => d.name === "/inline")?.ignored).toEqual([])
  expect(goDoors.find((d) => d.name === "/multi-unused")?.ignored).toEqual([{ param: "ctx", kind: "unused" }])
  expect(goDoors.find((d) => d.name === "/multi-used")?.ignored).toEqual([])

  // Unified diff: removals, Git-quoted paths, unchanged `if` header losing its throw, expression check calls,
  // argument-changed calls, and multiline parameter deletion.
  const diff = [
    "diff --git a/src/tools.ts b/src/tools.ts",
    "--- a/src/tools.ts",
    "+++ b/src/tools.ts",
    "@@ -1,14 +1,10 @@",
    " export function approve(",
    "   args: string,",
    "-  callCtx: CallContext,",
    " ) {",
    "-  if (!callCtx.isAdmin) throw new Error('denied')",
    "-  requireKeeper(callCtx)",
    "+  const data = requireKeeper(serviceCtx)",
    "-  const allowed = checkPermission(callCtx)",
    "-  if (checkPermission(callCtx)) run()",
    "   if (!ok) {",
    "-    throw new Error('bad')",
    "+    console.log('bad')",
    "   }",
    "-  if (!args) return ''",
    "+    if (!args) return ''",
    "   return args",
    " }",
    `diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"`,
    `--- "a/src/caf\\303\\251.ts"`,
    `+++ "b/src/caf\\303\\251.ts"`,
    "@@ -1,3 +1,2 @@",
    " export function brew(ctx: CallContext) {",
    "-  verifyAccess(ctx)",
    "   return true",
    " }",
    "",
  ].join("\n")
  const removed = removedChecksIn(diff)
  expect(removed.filter((r) => r.kind === "identity-param")).toHaveLength(1)
  expect(removed.filter((r) => r.kind === "refusal")).toHaveLength(2)
  expect(removed.filter((r) => r.kind === "check-call")).toHaveLength(4)
  expect(removed.some((r) => r.file === "src/café.ts" && r.kind === "check-call")).toBe(true)
  expect(removed.some((r) => r.removed.includes("if (!args)"))).toBe(false)

  // Both lists reach the gatekeeper as numbered Duty questions and never become auto-findings.
  const briefs: string[] = []
  await using s = await stand({
    gatekeeper: function* (brief) {
      briefs.push(brief)
      const nums = [...brief.matchAll(/^ *(\d+)\. /gm)].map((m) => Number(m[1]))
      yield {
        calls: nums.map((number) => ({ name: "answer", input: { number, ruling: "moot", why: "Checked." } })),
      }
      yield { calls: [{ name: "rest", input: { summary: "Done." } }] }
    },
  })
  await s.write("src/tools.ts", toolsSrc)
  Object.assign(s.settings, { parallel: 1, salt: 0 })
  const errands = await doorErrands(s, await survey(s.root), ["src/tools.ts"], 20, diff)
  expect(errands.errands.some((e) => e.seat.startsWith("R"))).toBe(true)
  const report = await audit(s, { scope: ["src/tools.ts"], seats: ["gatekeeper"], diff })
  const allBriefs = briefs.join("\n")
  expect(allBriefs).toContain("discards it (`void callCtx`)")
  expect(allBriefs).toContain("removed in this diff")
  expect(allBriefs).toContain("requireKeeper(callCtx)")
  expect(report.findings).toHaveLength(0)

  // Invalid --range fails before running any model seats.
  let hunterOpened = 0
  await using badRangeStand = await stand({
    hunter: function* () {
      hunterOpened++
      yield { calls: [{ name: "rest", input: { summary: "done" } }] }
    },
  })
  await expect(
    audit(badRangeStand, { scope: ["src/session.ts"], seats: ["hunter", "gatekeeper"], range: "HEAD~999..HEAD" }),
  ).rejects.toThrow(/git diff/)
  expect(hunterOpened).toBe(0)
})

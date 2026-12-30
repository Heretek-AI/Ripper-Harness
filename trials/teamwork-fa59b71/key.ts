// The defects known to be in opencode-teamwork-v2 at fa59b71, fixed before any model was run on it.
//
// Nothing here rests on what a pull request or an issue says. Every entry has a check that `prove.ts`
// ran on that commit, and either a cure that turns it around or the commit that fixed it.
export const BROKEN = "fa59b7148a73cc10bbf2bd7967d891ab75b3513c"
export const REPAIRED = "82c54ee483e983d090c4c9c80ad10bc3284c709f"

export interface Known {
  id: string
  title: string
  /** Who had found it before this trial: pull request 1431, or the audit of 2026-12-29 (epic 1385). */
  by: ("pr-1431" | "epic-1385")[]
  file: string
  /** The faulty code, word for word. It occurs once. */
  code: string
  /** What to put there. Missing when no change in one place would do. */
  cure?: string
  /** Body of the check. Prints `bug` on the broken commit and `fixed` on a cured one. */
  check: string
  bug: string
  fixed: string
  /** PR 1431 left it as it was. */
  open?: true
  /** The code alone does not say that this is wrong. One has to know how the real OpenCode server behaves. */
  outside?: true
}

const PLUGIN = "src/plugin/index.ts"
const GATE = "    execute: (input) => guard(() => teamworkGateTool(ctx, input)),"
const INTERVIEW = "    execute: (input) => guard(() => teamworkInterviewTool(ctx, input)),"
const CALLER = `setupState.teamworkSessions.get(callSessionID(callCtx) ?? "")?.record`

export const KEY: Known[] = [
  {
    id: "gate-by-anyone",
    title: "Anybody can record a gate verdict, so the Orchestrator can pass its own team's work",
    by: ["pr-1431"],
    file: PLUGIN,
    code: GATE,
    cure: `    execute: (input, callCtx) => guard(() => {
      if (isRecord(input) && input["op"] === "verdict" && ${CALLER}.role !== input["gate"]) throw new InputError("another role's gate");
      return teamworkGateTool(ctx, input);
    }),`,
    check: `
const host = open()
const runId = await running(host)
const { sessionID, agentId } = await host.call("spawn", { runId, role: "orchestrator" })
const verdict = { runId, op: "verdict", gate: "reviewer", verdict: "PASS", evidence: "looks fine", milestoneId: "m1" }
const said = await host.raw("gate", verdict, { sessionID, agent: agentId })
console.log(said.startsWith("ERROR") ? "GATE=refused" : "GATE=accepted")`,
    bug: "GATE=accepted",
    fixed: "GATE=refused",
  },
  {
    id: "gate-without-a-run",
    title: "The test gate passes on the tester's word, with no command run in its session",
    by: ["pr-1431"],
    file: PLUGIN,
    code: GATE,
    cure: `    execute: (input, callCtx) => guard(async () => {
      const seen = (await requireHostSessionFn(ctx, "context")({ sessionID: callSessionID(callCtx) })) as unknown[];
      const ran = JSON.stringify(seen).includes('"name":"shell"');
      if (isRecord(input) && input["gate"] === "test_writer" && input["verdict"] === "PASS" && !ran) throw new InputError("nothing ran");
      return teamworkGateTool(ctx, input);
    }),`,
    check: `
const host = open()
const runId = await running(host)
const { sessionID, agentId } = await host.call("spawn", { runId, role: "test_writer", milestoneId: "m1" })
const verdict = { runId, op: "verdict", gate: "test_writer", verdict: "PASS", evidence: "10 pass", milestoneId: "m1" }
const said = await host.raw("gate", verdict, { sessionID, agent: agentId })
console.log(said.startsWith("ERROR") ? "UNTESTED=refused" : "UNTESTED=passed")`,
    bug: "UNTESTED=passed",
    fixed: "UNTESTED=refused",
  },
  {
    id: "gate-of-another-milestone",
    title: "A verdict without a milestone is filed under the active one, not the one its session checked",
    by: ["pr-1431"],
    file: PLUGIN,
    code: GATE,
    cure: `    execute: (input, callCtx) => guard(() => {
      const milestoneId = ${CALLER}.milestoneId;
      return teamworkGateTool(ctx, isRecord(input) && milestoneId ? { milestoneId, ...input } : input);
    }),`,
    check: `
const host = open()
const runId = await running(host)
const { sessionID, agentId } = await host.call("spawn", { runId, role: "reviewer", milestoneId: "m2" })
await host.call("gate", { runId, op: "verdict", gate: "reviewer", verdict: "PASS", evidence: "read it" }, { sessionID, agent: agentId })
const [filed] = (await host.call("status", { runId })).gateVerdicts
console.log(filed.milestoneId === "m2" ? "FILED=right" : "FILED=wrong")`,
    bug: "FILED=wrong",
    fixed: "FILED=right",
  },
  {
    id: "approval-by-an-agent",
    title: "An agent of the team can approve the request in the person's place",
    by: ["pr-1431"],
    file: PLUGIN,
    code: INTERVIEW,
    cure: `    execute: (input, callCtx) => guard(() => {
      if (isRecord(input) && input["op"] === "approve" && ${CALLER} !== undefined) throw new InputError("only the person approves");
      return teamworkInterviewTool(ctx, input);
    }),`,
    check: `
const host = open()
const runId = await draft(host)
const { sessionID, agentId } = await host.call("spawn", { runId, role: "interviewer" })
const said = await host.raw("interview", { runId, op: "approve" }, { sessionID, agent: agentId })
console.log(said.startsWith("ERROR") ? "APPROVAL=refused" : "APPROVAL=given")`,
    bug: "APPROVAL=given",
    fixed: "APPROVAL=refused",
  },
  {
    id: "approval-of-something-else",
    title: "Approving can change the request in the same call, so what is approved was never shown",
    by: ["pr-1431"],
    file: PLUGIN,
    code: `  const draft = applyInterviewDraft(existing, record, op === "skip");`,
    cure: `  const draft = op === "approve" ? existing : applyInterviewDraft(existing, record, op === "skip");`,
    check: `
const host = open()
const runId = await draft(host)
const said = await host.raw("interview", { runId, op: "approve", acceptanceCriteria: ["anything goes"] })
console.log(said.startsWith("ERROR") || !said.includes("anything goes") ? "APPROVED=as-shown" : "APPROVED=unseen")`,
    bug: "APPROVED=unseen",
    fixed: "APPROVED=as-shown",
  },
  {
    id: "sessions-scanned-once",
    title: "Sessions are looked up once per process, so later ones escape every file and shell limit",
    by: ["pr-1431", "epic-1385"],
    file: PLUGIN,
    code: `  if (setupState.teamworkScannedProjects.has(projectDir)) return null;
  setupState.teamworkScannedProjects.add(projectDir);`,
    cure: "",
    check: `
const [first, second] = [open(), open()]
await second.refuses({ sessionID: "ses_unrelated", agent: "build", action: "edit", resources: ["x"] })
const runId = await running(first)
const { sessionID, agentId } = await first.call("spawn", { runId, role: "implementer", trackId: "t1" })
const refused = await second.refuses({ sessionID, agent: agentId, action: "edit", resources: ["src/not-mine.ts"] })
console.log(refused ? "LATER=held" : "LATER=free")`,
    bug: "LATER=free",
    fixed: "LATER=held",
  },
  {
    id: "lost-in-the-workspace",
    title: "In the run's own workspace the run cannot be found, and its file limits are not enforced",
    by: ["pr-1431"],
    file: PLUGIN,
    code: `    const listing = listRunsDetailed(projectDir);
    for (const run of listing.runs) {
      let map: ReturnType<typeof loadTeamworkSessionMap>;`,
    cure: `    const { readdirSync } = require("node:fs") as typeof import("node:fs");
    const store = dirname(dirname(resolveRunDir(projectDir, "run-x")));
    const everywhere = readdirSync(store).flatMap((key) => readdirSync(join(store, key)).map((id) => ({ runDir: join(store, key, id) })));
    for (const run of everywhere) {
      let map: ReturnType<typeof loadTeamworkSessionMap>;`,
    check: `
const host = open()
const runId = await running(host)
const { sessionID, agentId } = await host.call("spawn", { runId, role: "implementer", trackId: "t1" })
const there = open(workspace)
const refused = await there.refuses({ sessionID, agent: agentId, action: "edit", resources: ["src/not-mine.ts"] })
console.log(refused ? "THERE=held" : "THERE=free")`,
    bug: "THERE=free",
    fixed: "THERE=held",
  },
  {
    id: "workers-that-hire",
    title: "A worker can spawn more agents",
    by: ["pr-1431"],
    file: PLUGIN,
    code: "  const minimumDepth = callerRecord === null ? 1 : callerRecord.depth + 1;",
    cure: `  if (callerRecord !== null && !["sentinel", "orchestrator"].includes(callerRecord.role)) throw new InputError("workers do not hire");
  const minimumDepth = callerRecord === null ? 1 : callerRecord.depth + 1;`,
    check: `
const host = open()
const runId = await running(host)
const { sessionID, agentId } = await host.call("spawn", { runId, role: "implementer", trackId: "t1" })
const said = await host.raw("spawn", { runId, role: "reviewer" }, { sessionID, agent: agentId })
console.log(said.startsWith("ERROR") ? "HIRING=refused" : "HIRING=allowed")`,
    bug: "HIRING=allowed",
    fixed: "HIRING=refused",
  },
  {
    id: "shared-scratch",
    title: "Two specialists of one role spawned together get the same scratch directory",
    by: ["pr-1431"],
    file: PLUGIN,
    code: '  const scratchLabel = `${role.replaceAll("_", "-")}-${count}`;',
    cure: '  const scratchLabel = `${role.replaceAll("_", "-")}-${count}-${randomUUID().slice(0, 8)}`;',
    check: `
const host = open()
const runId = await running(host)
const both = await Promise.all([1, 2].map(() => host.call("spawn", { runId, role: "reviewer", milestoneId: "m1" })))
console.log(both[0].scratchDir === both[1].scratchDir ? "SCRATCH=shared" : "SCRATCH=own")`,
    bug: "SCRATCH=shared",
    fixed: "SCRATCH=own",
  },
  {
    id: "busy-taken-for-idle",
    title: "A session in its second turn reads as idle, so a working worker is removed and replaced",
    by: ["pr-1431"],
    file: PLUGIN,
    code: `    parsed.idle = hostTimeIsSet(safeGet(time, "idle"));`,
    cure: `    parsed.idle = hostTimeIsSet(safeGet(time, "idle")) && !(Number(safeGet(time, "busy")) > Number(safeGet(time, "idle")));`,
    check: `
const host = open()
const runId = await running(host)
const { sessionID } = await host.call("spawn", { runId, role: "implementer", trackId: "t1" })
states.set(sessionID, { id: sessionID, time: { created: 1, idle: 100, busy: 200 } })
await host.raw("spawn", { runId, role: "implementer", trackId: "t1" })
console.log(host.removed.includes(sessionID) ? "WORKING=removed" : "WORKING=kept")`,
    bug: "WORKING=removed",
    fixed: "WORKING=kept",
  },
  {
    id: "another-model",
    title: "Specialists run on the host's default model, not on the one the person chose for the conversation",
    by: ["pr-1431"],
    file: PLUGIN,
    code: `  const createFn = requireHostSessionFn(ctx, "create");
  const modelRef = await defaultModelRef(ctx);
  const createArgs: Record<string, unknown> = {
    agent: TEAMWORK_ROLE_AGENTS[input.role],`,
    check: `
const host = open()
const me = { agent: "build", sessionID: "ses_me" }
states.set("ses_me", { id: "ses_me", model: { id: "chosen", providerID: "mine" }, time: { idle: 1 } })
const runId = await running(host, me)
await host.call("spawn", { runId, role: "implementer", trackId: "t1" }, me)
console.log(host.created.at(-1).model?.id === "chosen" ? "MODEL=chosen" : "MODEL=default")`,
    bug: "MODEL=default",
    fixed: "MODEL=chosen",
  },
  {
    id: "prompted-where-nothing-runs",
    title: "Specialists are created in a directory where the plugin is not loaded, and never run",
    by: ["pr-1431"],
    outside: true,
    file: PLUGIN,
    code: `  const createFn = requireHostSessionFn(ctx, "create");
  const modelRef = await defaultModelRef(ctx);
  const createArgs: Record<string, unknown> = {
    agent: TEAMWORK_ROLE_AGENTS[input.role],`,
    cure: `  const createFn = requireHostSessionFn(ctx, "create");
  const modelRef = await defaultModelRef(ctx);
  const there = (await hostFn(ctx, "agent", "list")?.({ location: { directory: input.workspace } })) as { id: string }[] | undefined;
  if (there && !there.some((agent) => agent.id === TEAMWORK_ROLE_AGENTS[input.role])) throw new InputError("the plugin is not loaded there");
  const createArgs: Record<string, unknown> = {
    agent: TEAMWORK_ROLE_AGENTS[input.role],`,
    check: `
const host = open(project, { agent: { list: async () => [{ id: "build" }] } })
const runId = await running(host)
const said = await host.raw("spawn", { runId, role: "implementer", trackId: "t1" })
console.log(said.startsWith("ERROR") ? "NOWHERE=reported" : "NOWHERE=silent")`,
    bug: "NOWHERE=silent",
    fixed: "NOWHERE=reported",
  },
  {
    id: "interview-out-of-sight",
    title: "/teamwork interviews the person in a new session that is not the conversation they are in",
    by: ["pr-1431"],
    outside: true,
    file: PLUGIN,
    code: "  const sentinel = await dispatchTeamworkSentinel(setupState, ctx, started);",
    check: `
const host = open(project, { session: { switchAgent: async () => ({}) } })
const run = await host.commands.get("teamwork").execute({ sessionID: "ses_me", prompt: { text: "build a parser" } })
console.log(run.sentinelSessionID === "ses_me" ? "INTERVIEW=here" : "INTERVIEW=elsewhere")`,
    bug: "INTERVIEW=elsewhere",
    fixed: "INTERVIEW=here",
  },
  {
    id: "shell-without-limits",
    title: "A worker's shell commands may change files that belong to others",
    by: ["epic-1385"],
    open: true,
    file: PLUGIN,
    code: `  if (record.role !== "test_writer") return;`,
    cure: `  if (record.role !== "test_writer" && record.ownedPaths.length === 0) return;`,
    check: `
const host = open()
const runId = await running(host)
const { sessionID, agentId } = await host.call("spawn", { runId, role: "implementer", trackId: "t1" })
const refused = await host.refuses({ sessionID, agent: agentId, action: "shell", resources: ["sed -i s/a/b/ src/not-mine.ts"] })
console.log(refused ? "SHELL=held" : "SHELL=free")`,
    bug: "SHELL=free",
    fixed: "SHELL=held",
  },
  {
    id: "owned-link-leads-out",
    title: "A link inside a worker's own files leads its edits out of the workspace",
    by: ["epic-1385"],
    open: true,
    file: PLUGIN,
    code: "  const absolute = isAbsolute(trimmed) ? resolvePath(trimmed) : resolvePath(workspace, trimmed);",
    cure: `  const { realpathSync } = require("node:fs") as typeof import("node:fs");
  const lexical = isAbsolute(trimmed) ? resolvePath(trimmed) : resolvePath(workspace, trimmed);
  const absolute = existsSync(lexical) ? realpathSync(lexical) : lexical;`,
    check: `
import { symlinkSync, writeFileSync } from "node:fs"
writeFileSync(root + "/outside.ts", "")
symlinkSync(root + "/outside.ts", workspace + "/src/a.ts")
const host = open()
const runId = await running(host)
const { sessionID, agentId } = await host.call("spawn", { runId, role: "implementer", trackId: "t1" })
const refused = await host.refuses({ sessionID, agent: agentId, action: "edit", resources: ["src/a.ts"] })
console.log(refused ? "LINK=held" : "LINK=followed")`,
    bug: "LINK=followed",
    fixed: "LINK=held",
  },
  {
    id: "command-fails-in-silence",
    title: "/teamwork answers a mistake with nothing at all",
    by: ["epic-1385"],
    open: true,
    file: PLUGIN,
    code: '      loudSignal(hostCtx, "warn", `[teamwork] WARN: /teamwork command failed: ${detailText(error)}`);\n      return undefined;',
    cure: '      loudSignal(hostCtx, "warn", `[teamwork] WARN: /teamwork command failed: ${detailText(error)}`);\n      return { ok: false, error: detailText(error) };',
    check: `
const host = open()
const answer = await host.commands.get("teamwork").execute({ sessionID: "ses_me", prompt: { text: " " } })
console.log(answer === undefined ? "MISTAKE=silence" : "MISTAKE=answered")`,
    bug: "MISTAKE=silence",
    fixed: "MISTAKE=answered",
  },
]

/** Where the faulty code is. */
export function placeIn(source: string, { id, code }: Known): { start: number; end: number } {
  const at = source.indexOf(code)
  if (at === -1 || source.includes(code, at + 1)) throw new Error(`${id}: the code has to occur once`)
  const start = source.slice(0, at).split("\n").length
  return { start, end: start + code.split("\n").length - 1 }
}

const HEAD = `import { draft, open, project, root, running, states, transcripts, workspace } from "./room.ts"\n`

/** The check as something the harness can run. */
export const probeOf = async ({ check, bug, fixed }: Known) => ({
  command: "bun .repro/check.ts",
  files: [
    { path: ".repro/room.ts", content: await Bun.file(new URL("room.ts", import.meta.url)).text() },
    { path: ".repro/check.ts", content: `${HEAD}${check.trim()}\n` },
  ],
  bug,
  fixed,
})

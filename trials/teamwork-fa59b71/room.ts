// The smallest host the plugin accepts, and a /teamwork run on it. Goes into every check as .repro/room.ts.
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export const root = realpathSync(mkdtempSync(join(tmpdir(), "room-")))
export const project = join(root, "project")
export const workspace = join(root, "workspace")
for (const dir of ["xdg", "project", "workspace/src"]) mkdirSync(join(root, dir), { recursive: true })
process.env.XDG_DATA_HOME = join(root, "xdg")
const plugin = (await import("../src/plugin/index.ts")).default as any

/** What `session.get` says about each session, and what `session.context` returns. */
export const states = new Map<string, unknown>()
export const transcripts = new Map<string, unknown[]>()
let count = 0

/** One OpenCode instance with the plugin loaded, opened in `directory`. `more` adds to what the host offers. */
export function open(directory = project, more: { agent?: unknown; session?: object } = {}) {
  const tools = new Map<string, any>()
  const commands = new Map<string, any>()
  const created: any[] = []
  const removed: string[] = []
  let hook: any
  const nothing = { dispose() {} }
  plugin.setup({
    location: { directory },
    tool: {
      transform: (fn: any) => fn({ namespace() {}, add: (tool: any) => tools.set(tool.name, tool) }),
      hook: () => nothing,
    },
    permission: {
      hook: (_: string, handler: any) => {
        hook = handler
        return nothing
      },
    },
    command: {
      transform: (fn: any) => {
        fn({ add: (command: any) => commands.set(command.name, command) })
        return nothing
      },
    },
    session: {
      create: async (args: any) => {
        const id = `ses_${++count}`
        states.set(id, { id, time: { idle: 1 } })
        transcripts.set(id, [])
        created.push({ id, ...args })
        await Bun.sleep(5)
        return { id }
      },
      prompt: () => Promise.resolve({ id: "msg" }),
      get: ({ sessionID }: any) => Promise.resolve(states.get(sessionID) ?? { id: sessionID, time: { idle: 1 } }),
      context: ({ sessionID }: any) => Promise.resolve(transcripts.get(sessionID) ?? []),
      interrupt: () => Promise.resolve({}),
      wait: () => Promise.resolve({}),
      remove: ({ sessionID }: any) => {
        removed.push(sessionID)
        return Promise.resolve({})
      },
      ...more.session,
    },
    ...(more.agent !== undefined && { agent: more.agent }),
    log: { info() {}, warn() {}, error() {}, debug() {} },
  })
  const raw = async (tool: string, input: unknown, caller?: unknown): Promise<string> =>
    (await tools.get(tool).execute(input, caller ?? { agent: "build" })).content.map((c: any) => c.text).join("\n")
  const call = async (tool: string, input: unknown, caller?: unknown): Promise<any> => {
    const text = await raw(tool, input, caller)
    if (text.startsWith("ERROR")) throw new Error(text)
    return JSON.parse(text)
  }
  /** Whether the permission hook refuses this. */
  const refuses = async (event: Record<string, unknown>): Promise<boolean> => {
    const asked: any = { effect: "allow", ...event }
    await hook(asked)
    return asked.effect === "deny"
  }
  return { raw, call, refuses, commands, created, removed }
}

type Host = ReturnType<typeof open>

/** A run whose request exists and is waiting for the person. */
export const draft = async (host: Host, caller?: unknown): Promise<string> =>
  (await host.call("start", { goal: "build it", projectWorkspace: workspace, acceptanceCriteria: ["tests pass"] }, caller))
    .runId

/** An approved run with a plan of two milestones and one worker track. */
export async function running(host: Host, caller?: unknown): Promise<string> {
  const runId = await draft(host, caller)
  const { request } = await host.call("interview", { runId, op: "approve" })
  const milestone = (id: string) => ({
    id,
    title: id,
    description: "work",
    state: "pending",
    workerTracks: id === "m1" ? ["t1"] : [],
    dependsOn: [],
  })
  const plan = {
    version: 1,
    runId,
    route: request.route,
    executionPath: "teamwork_orchestrator",
    integrityMode: request.integrityMode,
    goal: request.goal,
    workspace,
    milestones: ["m1", "m2"].map(milestone),
    workstreams: [{ trackId: "t1", role: "implementer", title: "one", milestoneId: "m1", active: true }],
    ownership: { t1: ["src/a.ts"] },
    dependencyGraph: { m1: [], m2: [] },
    activeGeneration: 1,
    updatedAt: new Date().toISOString(),
  }
  await host.call("plan", { runId, plan })
  return runId
}

// The only way out of the sandbox: passes requests to the model, sets the model and the effort, keeps what
// was said (never the key), counts the cost and stops at the cap.
// tap.ts <dir> <socket or port> <model> <effort> <cap in dollars>, with LLM_URL and LLM_KEY in the environment.
// With "asked" for the model, the request decides about model and effort. REPLAY names the tap directory of an earlier,
// interrupted attempt at the same run: what was answered there is not asked and paid for again. Recordings from before
// 2026-12-31 do not say which model, effort and tools they are from. REPLAY_OLD=1 says that they are the ones of this run.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"

const [dir, socket, model, effort, cap] = process.argv.slice(2) as [string, string, string, string, string]
/** Dollars for a million tokens: input, cached input, output. */
const PRICES: Record<string, [number, number, number]> = {
  "muse-ember-1.1": [0.07, 0.002, 0.35],
  "deepseek-v4.1-flash": [0.12, 0.0024, 0.48],
}
const priceOf = (name = "") => PRICES[name.split("/").pop()!]
if (model !== "asked" && !priceOf(model)) throw new Error(`no price for ${model}`)
const OVERLOADED = new Set([429, 500, 502, 503, 504, 529])

mkdirSync(dir, { recursive: true })
const port = /^\d+$/.test(socket) ? Number(socket) : undefined
if (port === undefined && existsSync(socket)) unlinkSync(socket)
const ledger = `${dir}/ledger.tsv`
const lines = existsSync(ledger) ? readFileSync(ledger, "utf8").trim().split("\n") : []
let count = lines.length
let spent = lines.reduce((sum, line) => sum + (Number(line.split("\t")[6]) || 0), 0)

interface Usage {
  prompt_tokens?: number
  completion_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number }
  completion_tokens_details?: { reasoning_tokens?: number }
}

interface Body {
  model?: string
  reasoning_effort?: string
  messages?: unknown[]
  tools?: unknown[]
  stream?: boolean
  reasoning?: unknown
  stream_options?: { include_usage: boolean }
}

interface Kept {
  count: number
  first: unknown[]
  last: unknown[]
  /** Everything else that shapes an answer: model, effort, tools, and whether it comes as a stream. */
  asking?: string
}

const short = (what: unknown) => Bun.hash(JSON.stringify(what)).toString(36)
/** What tells two requests apart. The session is new in every attempt. */
const print = ({ count, first, last, asking }: Kept) => short([count, first, last, asking ?? null])

const answered = new Map<string, string[]>()
const earlier = process.env.REPLAY
for (const file of earlier ? readdirSync(earlier).sort((a, b) => a.localeCompare(b)) : []) {
  const answer = `${earlier}/${file.replace(".req.json", ".res.txt")}`
  if (!file.endsWith(".req.json") || !existsSync(answer)) continue
  const text = readFileSync(answer, "utf8")
  if (!text.includes('"finish_reason":"') || text.includes('"error"')) continue
  const request: Kept = JSON.parse(readFileSync(`${earlier}/${file}`, "utf8"))
  if (request.asking === undefined && !process.env.REPLAY_OLD)
    throw new Error(`${earlier} does not say which model, effort and tools it is from. See REPLAY_OLD in tap.ts.`)
  const key = print(request)
  answered.set(key, [...(answered.get(key) ?? []), text])
}

const record = (...cells: (string | number)[]) => appendFileSync(ledger, `${cells.join("\t")}\n`)

function cost(
  name: string,
  usage: Usage,
): [prompt: number, completion: number, dollars: string, cached: number, reasoning: number] {
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0
  const [prompt, completion] = [usage.prompt_tokens ?? 0, usage.completion_tokens ?? 0]
  const [fresh, seen, said] = priceOf(name)!
  const dollars = ((prompt - cached) * fresh + cached * seen + completion * said) / 1e6
  spent += dollars
  return [prompt, completion, dollars.toFixed(6), cached, usage.completion_tokens_details?.reasoning_tokens ?? 0]
}

function usageIn(answer: string): Usage | undefined {
  const line = answer.split("\n").findLast((l) => l.includes('"usage"'))
  try {
    return JSON.parse(line?.replace(/^data: /, "") ?? "{}").usage ?? undefined
  } catch {
    return undefined
  }
}

/** Zeroes recorded usage fields in a replayed SSE stream so clients do not bill cached turns again. */
function zeroUsage(answer: string): string {
  return answer
    .split("\n")
    .map((line) => {
      if (!line.startsWith("data: ") || !line.includes('"usage"')) return line
      try {
        const chunk = JSON.parse(line.slice(6)) as { usage?: Record<string, unknown> }
        if (!chunk.usage) return line
        chunk.usage = {
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
          prompt_tokens_details: { cached_tokens: 0 },
        }
        return `data: ${JSON.stringify(chunk)}`
      } catch {
        return line
      }
    })
    .join("\n")
}

/** For an answer that broke off before it said what it used: what was sent, at four characters for a token. */
const guess = (body: Body): Usage => ({ prompt_tokens: Math.ceil(JSON.stringify(body).length / 4) })

async function pass(body: Body, session: string, signal: AbortSignal): Promise<Response> {
  for (let tries = 0; ; tries++) {
    try {
      const answer = await fetch(`${process.env.LLM_URL}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${process.env.LLM_KEY}`,
          "x-session-id": session,
        },
        body: JSON.stringify(body),
        signal,
        timeout: false,
      } as RequestInit)
      if (!OVERLOADED.has(answer.status) || tries >= 6) return answer
      await answer.text()
    } catch (error) {
      if (tries >= 5 || signal.aborted) throw error
    }
    await Bun.sleep(Math.min(60_000, 4000 * 2 ** tries))
  }
}

Bun.serve({
  ...(port === undefined ? { unix: socket } : { port, hostname: "127.0.0.1" }),
  idleTimeout: 0,
  async fetch(request) {
    if (request.method !== "POST") return new Response("{}", { status: 404 })
    if (spent >= Number(cap)) {
      const message = "The spending limit of this run is reached. Stop and write down what you have."
      return Response.json({ error: { message, type: "insufficient_quota" } }, { status: 402 })
    }
    const start = Date.now()
    const { reasoning: _, ...asked } = (await request.json()) as Body
    const name = model === "asked" ? (asked.model ?? "") : model
    if (!priceOf(name)) {
      const message = `tap.ts has no price for "${name}", so the limit could not count it.`
      return Response.json({ error: { message, type: "invalid_request_error" } }, { status: 400 })
    }
    const id = String(++count).padStart(5, "0")
    const body: Body = {
      ...asked,
      ...(model !== "asked" && { model, reasoning_effort: effort }),
      ...(asked.stream && { stream_options: { include_usage: true } }),
    }
    const session =
      request.headers.get("x-session-id") ?? Bun.hash(JSON.stringify(body.messages?.slice(0, 2))).toString(36)
    const messages = body.messages ?? []
    const kept: Kept & { session: string } = {
      session,
      count: messages.length,
      first: messages.length < 4 ? messages : [],
      last: messages.slice(-6),
      asking: `${name} ${body.reasoning_effort ?? "-"} ${short(body.tools ?? [])} ${body.stream ? "stream" : "whole"}`,
    }
    writeFileSync(`${dir}/${id}.req.json`, JSON.stringify(kept))
    const same = answered.get(print(kept))?.shift() ?? answered.get(print({ ...kept, asking: undefined }))?.shift()
    if (same !== undefined) {
      writeFileSync(`${dir}/${id}.res.txt`, same)
      record(id, session, "replay", 0, 0, 0, 0, 0, 0, name)
      // Replayed answers cost nothing, so strip their recorded token counts before returning them to Ripper's budget.
      const replayed = process.env.REPLAY_BILL ? same : zeroUsage(same)
      return new Response(replayed, { headers: { "content-type": "text/event-stream" } })
    }
    const cut = () => record(id, session, "cut", Date.now() - start, ...cost(name, guess(body)), name)
    try {
      const answer = await pass(body, session, request.signal)
      const [out, copy] = answer.body!.tee()
      new Response(copy)
        .text()
        .then((text) => {
          writeFileSync(`${dir}/${id}.res.txt`, text)
          const usage = usageIn(text)
          // A router may refuse inside a healthy stream. That is free, and any other answer without a count is not.
          const refused = !answer.ok || text.includes('"error"')
          if (!usage && !refused) return cut()
          const status = !usage && answer.ok ? "refused" : answer.status
          record(id, session, status, Date.now() - start, ...cost(name, usage ?? {}), name)
        })
        .catch(cut)
      const type = answer.headers.get("content-type") ?? "application/json"
      return new Response(out, { status: answer.status, headers: { "content-type": type } })
    } catch {
      cut()
      return new Response("{}", { status: 502 })
    }
  },
})
console.log("ready")

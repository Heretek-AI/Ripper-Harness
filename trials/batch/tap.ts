// The only way out of the sandbox: passes requests to the model, sets the model and the effort, keeps what
// was said (never the key), counts the cost and stops at the cap.
// tap.ts <dir> <socket or port> <model> <effort> <cap in dollars>, with LLM_URL and LLM_KEY in the environment.
// With "asked" for the model, the request decides about model and effort. REPLAY names the tap directory of an earlier,
// interrupted attempt at the same run: what was answered there is not asked and paid for again.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"

const [dir, socket, model, effort, cap] = process.argv.slice(2) as [string, string, string, string, string]
/** Dollars for a million tokens: input, cached input, output. */
const PRICES: Record<string, [number, number, number]> = {
  "muse-ember-1.1": [0.07, 0.002, 0.35],
  "deepseek-v4.1-flash": [0.12, 0.0024, 0.48],
}
const priceOf = (name: string) => {
  const price = PRICES[name.split("/").pop()!]
  if (!price) throw new Error(`no price for ${name}`)
  return price
}
if (model !== "asked") priceOf(model)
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
  messages?: unknown[]
  stream?: boolean
  reasoning?: unknown
  stream_options?: { include_usage: boolean }
}

/** What tells two requests apart. The session is new in every attempt. */
const print = ({ count, first, last }: { count: number; first: unknown[]; last: unknown[] }) =>
  Bun.hash(JSON.stringify([count, first, last])).toString(36)

const answered = new Map<string, string[]>()
const earlier = process.env.REPLAY
for (const file of earlier ? readdirSync(earlier).sort((a, b) => a.localeCompare(b)) : []) {
  const answer = `${earlier}/${file.replace(".req.json", ".res.txt")}`
  if (!file.endsWith(".req.json") || !existsSync(answer)) continue
  const text = readFileSync(answer, "utf8")
  if (!text.includes('"finish_reason":"') || text.includes('"error"')) continue
  const key = print(JSON.parse(readFileSync(`${earlier}/${file}`, "utf8")))
  answered.set(key, [...(answered.get(key) ?? []), text])
}

const record = (...cells: (string | number)[]) => appendFileSync(ledger, `${cells.join("\t")}\n`)

function cost(
  name: string,
  usage: Usage,
): [prompt: number, completion: number, dollars: string, cached: number, reasoning: number] {
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0
  const [prompt, completion] = [usage.prompt_tokens ?? 0, usage.completion_tokens ?? 0]
  const [fresh, seen, said] = priceOf(name)
  const dollars = ((prompt - cached) * fresh + cached * seen + completion * said) / 1e6
  spent += dollars
  return [prompt, completion, dollars.toFixed(6), cached, usage.completion_tokens_details?.reasoning_tokens ?? 0]
}

function usageIn(answer: string): Usage {
  const line = answer.split("\n").findLast((l) => l.includes('"usage"'))
  try {
    return JSON.parse(line?.replace(/^data: /, "") ?? "{}").usage ?? {}
  } catch {
    return {}
  }
}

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
    const id = String(++count).padStart(5, "0")
    const start = Date.now()
    const { reasoning: _, ...asked } = (await request.json()) as Body
    const name = model === "asked" ? asked.model! : model
    const body = {
      ...asked,
      ...(model !== "asked" && { model, reasoning_effort: effort }),
      ...(asked.stream && { stream_options: { include_usage: true } }),
    }
    const session =
      request.headers.get("x-session-id") ?? Bun.hash(JSON.stringify(body.messages?.slice(0, 2))).toString(36)
    const messages = body.messages ?? []
    const kept = {
      session,
      count: messages.length,
      first: messages.length < 4 ? messages : [],
      last: messages.slice(-6),
    }
    writeFileSync(`${dir}/${id}.req.json`, JSON.stringify(kept))
    const same = answered.get(print(kept))?.shift()
    if (same !== undefined) {
      writeFileSync(`${dir}/${id}.res.txt`, same)
      record(id, session, "replay", 0, 0, 0, 0, 0, 0, name)
      return new Response(same, { headers: { "content-type": "text/event-stream" } })
    }
    try {
      const answer = await pass(body, session, request.signal)
      const [out, copy] = answer.body!.tee()
      new Response(copy)
        .text()
        .then((text) => {
          writeFileSync(`${dir}/${id}.res.txt`, text)
          record(id, session, answer.status, Date.now() - start, ...cost(name, usageIn(text)), name)
        })
        .catch(() => record(id, session, "cut", Date.now() - start, 0, 0, 0))
      const type = answer.headers.get("content-type") ?? "application/json"
      return new Response(out, { status: answer.status, headers: { "content-type": type } })
    } catch {
      record(id, session, "cut", Date.now() - start, 0, 0, 0)
      return new Response("{}", { status: 502 })
    }
  },
})
console.log("ready")

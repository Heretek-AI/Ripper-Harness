// Any endpoint that speaks OpenAI's chat completions: OpenCode, OpenRouter,
// DeepSeek, Ollama, LM Studio, vLLM and OpenAI itself.
import { setTimeout as pause } from "node:timers/promises"
import {
  type Call,
  type Conversation,
  type Model,
  ModelError,
  type OpenOptions,
  parseInput,
  type Turn,
} from "./types.ts"

interface WireMessage {
  role: "system" | "user" | "assistant" | "tool"
  content: string | null
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[]
  tool_call_id?: string
  /** Some reasoning models refuse the next turn of a tool loop unless this is sent back. */
  reasoning_content?: string
}

interface Chunk {
  choices?: {
    delta?: {
      content?: string | null
      reasoning_content?: string | null
      tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[]
    }
    finish_reason?: string | null
  }[]
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    prompt_tokens_details?: { cached_tokens?: number }
    prompt_cache_hit_tokens?: number
  }
  error?: { message?: string }
}

/** Enough to sit out two minutes. An audit runs for hours, and a router that restarts must not cost it its readers. */
const RETRIES = 7
const wait = (attempt: number, signal: AbortSignal) => pause(500 * 2 ** attempt, undefined, { signal })

export function openaiModel(id: string, name: string, url: string, key: string | undefined, effort?: string): Model {
  return {
    id,
    ...(effort && { effort }),
    open({ system, tools, signal, onText }: OpenOptions): Conversation {
      const messages: WireMessage[] = [{ role: "system", content: system }]
      const session = crypto.randomUUID()
      const wireTools = tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.schema },
      }))

      /** Nothing is added to the transcript until a turn is complete, so a stream that breaks off can simply be asked for again. */
      const next = async (attempt = 1): Promise<Turn> => {
        try {
          return await turnOnce()
        } catch (error) {
          if (signal.aborted) throw error
          const failure = error instanceof ModelError ? error : new ModelError(id, (error as Error).message, true)
          if (!failure.transient || attempt > RETRIES) throw failure
          // Routers report an overload inside a stream that began well. Asking again at once only adds to it.
          await wait(attempt, signal)
          return next(attempt + 1)
        }
      }
      const turnOnce = async (): Promise<Turn> => {
        const body = JSON.stringify({
          model: name,
          messages,
          stream: true,
          stream_options: { include_usage: true },
          ...(wireTools.length > 0 && { tools: wireTools }),
          ...(effort && { reasoning_effort: effort }),
        })
        const response = await post(id, `${url}/chat/completions`, body, key, session, signal)
        const calls: { id: string; name: string; args: string }[] = []
        const turn: Turn = { text: "", calls: [], stop: "done", usage: { input: 0, cached: 0, output: 0 } }
        let reasoning = ""
        let whole = false
        for await (const data of events(response.body!)) {
          if (data === "[DONE]") {
            whole = true
            continue
          }
          const chunk = JSON.parse(data) as Chunk
          if (chunk.error) throw new ModelError(id, chunk.error.message ?? "the stream failed", true)
          if (chunk.usage) {
            const cached = chunk.usage.prompt_tokens_details?.cached_tokens ?? chunk.usage.prompt_cache_hit_tokens ?? 0
            turn.usage = {
              input: (chunk.usage.prompt_tokens ?? 0) - cached,
              cached,
              output: chunk.usage.completion_tokens ?? 0,
            }
          }
          const choice = chunk.choices?.[0]
          if (!choice) continue
          if (choice.delta?.content) {
            onText?.(choice.delta.content, turn.text === "")
            turn.text += choice.delta.content
          }
          reasoning += choice.delta?.reasoning_content ?? ""
          for (const part of choice.delta?.tool_calls ?? []) {
            const at = part.index ?? Math.max(0, calls.length - (part.id ? 0 : 1))
            const slot = calls[at] ?? { id: "", name: "", args: "" }
            calls[at] = slot
            slot.id ||= part.id ?? ""
            slot.name += part.function?.name ?? ""
            slot.args += part.function?.arguments ?? ""
          }
          whole ||= Boolean(choice.finish_reason)
          if (choice.finish_reason === "length") turn.stop = "cut"
          if (choice.finish_reason === "content_filter") turn.stop = "refused"
        }
        if (!whole) throw new ModelError(id, "the stream broke off before the answer was complete", true)
        const made = calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${messages.length}_${i}` }))
        messages.push({
          role: "assistant",
          content: turn.text || null,
          ...(reasoning && { reasoning_content: reasoning }),
          ...(made.length > 0 && {
            tool_calls: made.map((c) => ({
              id: c.id,
              type: "function" as const,
              function: { name: c.name, arguments: c.args || "{}" },
            })),
          }),
        })
        turn.calls = made.map((c): Call => ({ id: c.id, name: c.name, ...parseInput(c.args) }))
        if (turn.calls.length > 0 && turn.stop === "done") turn.stop = "calls"
        return turn
      }

      return {
        say(text) {
          messages.push({ role: "user", content: text })
          return next()
        },
        answer(results, note) {
          for (const r of results)
            messages.push({ role: "tool", tool_call_id: r.id, content: r.failed ? `ERROR: ${r.content}` : r.content })
          if (note) messages.push({ role: "user", content: note })
          return next()
        },
      }
    },
  }
}

async function post(
  id: string,
  url: string,
  body: string,
  key: string | undefined,
  /** Routers with several accounts keep a conversation on one of them by this, and with it the provider's cache. */
  session: string,
  signal: AbortSignal,
): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-session-id": session,
        ...(key && { authorization: `Bearer ${key}` }),
      },
      body,
      signal,
    }).catch((error: Error) => {
      if (signal.aborted) throw error
      return error
    })
    if (response instanceof Response && response.ok && response.body) return response
    const { detail, transient } = await refusalOf(response)
    if (!transient || attempt > RETRIES) throw new ModelError(id, detail)
    const asked = response instanceof Response ? Number(response.headers.get("retry-after")) : 0
    await (asked > 0 ? pause(Math.min(asked, 60) * 1000, undefined, { signal }) : wait(attempt, signal))
  }
}

/** What came instead of an answer, and whether it may be gone the next time. */
async function refusalOf(response: Response | Error): Promise<{ detail: string; transient: boolean }> {
  if (response instanceof Error) return { detail: response.message, transient: true }
  const { status } = response
  const said = (await response.text()).slice(0, 400)
  // An API that refuses says why, in JSON. A bare 403 comes from a proxy in front of it, often while the API is down.
  const turnedAway = status === 403 && !said.trimStart().startsWith("{")
  return { detail: `HTTP ${status} ${said}`, transient: status === 429 || status >= 500 || turnedAway }
}

async function* events(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  let buffer = ""
  const decoder = new TextDecoder()
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true })
    for (let at = buffer.indexOf("\n"); at !== -1; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at).trim()
      buffer = buffer.slice(at + 1)
      if (line.startsWith("data:")) yield line.slice(5).trim()
    }
  }
}

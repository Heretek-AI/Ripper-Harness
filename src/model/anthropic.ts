import Anthropic from "@anthropic-ai/sdk"
import { type Call, type Conversation, type Model, ModelError, type OpenOptions, type Turn } from "./types.ts"

type Wire = Anthropic.Beta.Messages.BetaMessageParam
type Block = Anthropic.Beta.Messages.BetaContentBlockParam

/** Reading exploit code trips safety filters now and then. These models can hand such a turn to another one. */
const HAS_FALLBACK = /^claude-(fable-5-[12]|opus-5(-[56])?|sonnet-5-[56])$/
const MAX_TOKENS = 32_000

export function anthropicModel(
  id: string,
  name: string,
  url: string | undefined,
  key: string | undefined,
  effort?: string,
): Model {
  let client: Anthropic | undefined
  return {
    id,
    ...(effort && { effort }),
    open({ system, tools, signal, onText }: OpenOptions): Conversation {
      client ??= new Anthropic({ ...(url && { baseURL: url }), ...(key && { apiKey: key }), maxRetries: 4 })
      const messages: Wire[] = []
      const firstParty = url === undefined
      const next = async (): Promise<Turn> => {
        try {
          const stream = client!.beta.messages.stream(
            {
              model: name,
              max_tokens: MAX_TOKENS,
              system,
              messages,
              tools: tools.map((t) => ({
                name: t.name,
                description: t.description,
                input_schema: t.schema,
                ...(firstParty && { eager_input_streaming: true }),
              })),
              cache_control: { type: "ephemeral" },
              ...(effort && { output_config: { effort: effort as "high" } }),
              ...(firstParty &&
                HAS_FALLBACK.test(name) && {
                  betas: ["server-side-fallback-2026-07-01"],
                  fallbacks: "default" as const,
                }),
            },
            { signal },
          )
          if (onText) stream.on("text", (delta, all) => onText(delta, delta === all))
          const message = await stream.finalMessage()
          messages.push({ role: "assistant", content: message.content as Block[] })
          return read(message, tools)
        } catch (error) {
          if (error instanceof Anthropic.APIUserAbortError) throw error
          if (error instanceof Anthropic.RateLimitError) throw new ModelError(id, error.message, true)
          if (error instanceof Anthropic.APIError)
            throw new ModelError(id, error.message, error.status === undefined || error.status >= 500)
          throw error
        }
      }
      return {
        say(text) {
          messages.push({ role: "user", content: text })
          return next()
        },
        answer(results, note) {
          const content: Block[] = results.map((r) => ({
            type: "tool_result",
            tool_use_id: r.id,
            content: r.content,
            is_error: r.failed ?? false,
          }))
          if (note) content.push({ type: "text", text: note })
          messages.push({ role: "user", content })
          return next()
        },
      }
    },
  }
}

function read(message: Anthropic.Beta.Messages.BetaMessage, tools: OpenOptions["tools"]): Turn {
  const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("")
  const calls = message.content.flatMap((b): Call[] => {
    if (b.type !== "tool_use") return []
    const input = (b.input ?? {}) as Record<string, unknown>
    // Eagerly streamed input is not checked by the API, and the SDK's parser closes a truncated object silently.
    const missing =
      tools.find((t) => t.name === b.name)?.schema.required.filter((name) => input[name] === undefined) ?? []
    return [
      {
        id: b.id,
        name: b.name,
        input,
        ...(missing.length > 0 && { malformed: `Missing ${missing.join(", ")}. Send the call again.` }),
      },
    ]
  })
  const stop = message.stop_reason
  return {
    text,
    calls:
      stop === "tool_use"
        ? calls
        : calls.map((c) => ({ ...c, malformed: `The reply stopped early (${stop}), so this call did not run.` })),
    stop:
      stop === "refusal"
        ? "refused"
        : stop === "tool_use"
          ? "calls"
          : stop === "end_turn" || stop === "stop_sequence"
            ? "done"
            : "cut",
    usage: {
      input: message.usage.input_tokens + (message.usage.cache_creation_input_tokens ?? 0),
      cached: message.usage.cache_read_input_tokens ?? 0,
      output: message.usage.output_tokens,
    },
  }
}

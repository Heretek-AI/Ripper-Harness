import { afterAll, expect, test } from "bun:test"
import { anthropicModel } from "../src/model/anthropic.ts"
import { openaiModel } from "../src/model/openai.ts"
import type { Tool } from "../src/model/types.ts"

const tools: Tool[] = [
  {
    name: "look",
    description: "Read.",
    schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
]
const open = { system: "Be blind.", tools, signal: new AbortController().signal }

/** Answers each request with the next reply, and remembers what it was asked. */
function provider(replies: ((request: Request) => Response)[]) {
  const asked: { path: string; body: Record<string, never> & { messages: unknown[] } }[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      asked.push({ path: new URL(request.url).pathname, body: (await request.json()) as never })
      return replies.shift()!(request)
    },
  })
  afterAll(() => server.stop(true))
  return { url: `http://localhost:${server.port}`, asked }
}

/** Sends events cut at awkward places, as networks do. */
const stream = (text: string) => () =>
  new Response(
    new ReadableStream({
      async start(controller) {
        for (let at = 0; at < text.length; at += 37)
          controller.enqueue(new TextEncoder().encode(text.slice(at, at + 37)))
        controller.close()
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  )

test("chat completions: broken-up calls are joined, reasoning goes back, and half a stream is asked for again", async () => {
  const chunk = (delta: object, finish: string | null = null) =>
    `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
  const call = (index: number, part: object) => chunk({ tool_calls: [{ index, ...part }] })
  const whole = [
    ": keep-alive\n\n",
    chunk({ reasoning_content: "hm " }),
    chunk({ content: "Reading… " }),
    call(0, { id: "a", function: { name: "look", arguments: '{"pa' } }),
    call(0, { function: { arguments: 'th":"x.ts"}' } }),
    call(1, { id: "b", function: { name: "look", arguments: '{"path":"y' } }),
    chunk({}, "tool_calls"),
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 60 } } })}\n\n`,
    "data: [DONE]\n\n",
  ].join("")
  const { url, asked } = provider([
    // A proxy says this while the API behind it is down.
    () => new Response("", { status: 403, headers: { "retry-after": "0.01" } }),
    () => new Response("slow down", { status: 429, headers: { "retry-after": "0.01" } }),
    stream(`${chunk({ content: "Rea" })}data: {"error":{"message":"upstream died"}}\n\n`),
    stream(whole),
    stream(chunk({ content: "Done." }, "stop")),
  ])
  const conversation = openaiModel("p/m", "m", url, "key").open(open)
  const turn = await conversation.say("Go.")
  expect(turn).toMatchObject({ text: "Reading… ", stop: "calls", usage: { input: 40, cached: 60, output: 7 } })
  expect(turn.calls[0]).toEqual({ id: "a", name: "look", input: { path: "x.ts" } })
  expect(turn.calls[1]?.malformed).toBeString()
  await conversation.answer(
    [
      { id: "a", content: "1\tcode" },
      { id: "b", content: "no", failed: true },
    ],
    "4 turns left.",
  )
  expect(asked[4]!.body.messages.slice(2)).toEqual([
    expect.objectContaining({ role: "assistant", reasoning_content: "hm " }),
    { role: "tool", tool_call_id: "a", content: "1\tcode" },
    { role: "tool", tool_call_id: "b", content: "ERROR: no" },
    { role: "user", content: "4 turns left." },
  ])
})

test("messages: a call without its required input does not run, and the transcript is only appended to", async () => {
  const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  const reply = (input: string) =>
    [
      event("message_start", {
        message: {
          id: "m",
          type: "message",
          role: "assistant",
          model: "m",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 9, cache_creation_input_tokens: 2 },
        },
      }),
      event("content_block_start", { index: 0, content_block: { type: "tool_use", id: "t", name: "look", input: {} } }),
      event("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: input } }),
      event("content_block_stop", { index: 0 }),
      event("message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 8 } }),
      event("message_stop", {}),
    ].join("")
  const { url, asked } = provider([stream(reply("{}")), stream(reply('{"path":"x.ts"}'))])
  const conversation = anthropicModel("anthropic/m", "m", url, "key").open(open)
  const first = await conversation.say("Go.")
  expect(first.calls[0]?.malformed).toContain("Missing path")
  expect(first.usage).toEqual({ input: 7, cached: 9, output: 8 })
  const second = await conversation.answer([{ id: "t", content: "send it again", failed: true }])
  expect(second.calls[0]).toEqual({ id: "t", name: "look", input: { path: "x.ts" } })
  expect(asked[1]!.body.messages).toHaveLength(3)
  expect(asked[1]!.body.messages[1]).toMatchObject({ role: "assistant" })
  expect(asked[1]!.body.messages.slice(0, 1)).toEqual(asked[0]!.body.messages)
  expect(asked[1]!.body.messages.at(-1)).toEqual({
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "t", content: "send it again", is_error: true }],
  })
})

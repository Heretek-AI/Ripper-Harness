// Runs one seat: an isolated conversation with a few tools and one way to end it.
//
// A seat starts empty. It is told its job and nothing about who came before,
// and the only things that leave it are its tool calls.
import type { SeatName } from "../config.ts"
import type { Emit } from "../flow/events.ts"
import { type Model, ModelError, type Result, type Tool, type Turn, type Usage } from "../model/types.ts"

export interface SeatTool extends Tool {
  /** What the user sees while it runs. */
  brief: (input: Record<string, unknown>) => string
  /** Returns what the model reads. `ends` closes the seat. */
  run: (input: Record<string, unknown>) => Promise<string | { content: string; ends?: boolean; failed?: boolean }>
}

export class Budget {
  spent = 0
  constructor(readonly limit: number) {}
  add(usage: Usage): void {
    // Cached input is billed at a fraction, so it counts for a tenth.
    this.spent += usage.input + usage.output + usage.cached / 10
  }
  get gone(): boolean {
    return this.spent >= this.limit
  }
}

export interface SeatOptions {
  seat: string
  role: SeatName
  model: Model
  system: string
  brief: string
  tools: SeatTool[]
  budget: Budget
  signal: AbortSignal
  emit: Emit
  maxTurns?: number
}

export type SeatEnd = "closed" | "silent" | "spent" | "refused" | "failed"

/** Turns that are left when a seat is reminded of its limit. Most of what it suspects is lost if it only learns of it at the end. */
const REMIND_AT = new Set([20, 10, 4])

export async function runSeat(options: SeatOptions): Promise<SeatEnd> {
  const { seat, role, model, tools, budget, signal, emit } = options
  const maxTurns = options.maxTurns ?? 60
  const finish = (end: SeatEnd, note: string): SeatEnd => {
    emit({ type: "seat", seat, role, state: end === "closed" ? "closed" : "failed", note })
    return end
  }
  emit({ type: "seat", seat, role, state: "open", note: model.id })
  const conversation = model.open({
    system: options.system,
    tools,
    signal,
    onText: (delta, anew) => emit({ type: "say", seat, delta, anew }),
  })
  const closer = tools.at(-1)!.name
  let nudges = 0
  try {
    if (budget.gone) return finish("spent", "the token budget ran out")
    let turn: Turn = await conversation.say(
      `${options.brief}\n\nYou have ${maxTurns} turns. One turn can hold several tool calls.`,
    )
    for (let n = 1; ; n++) {
      budget.add(turn.usage)
      emit({ type: "usage", usage: turn.usage, model: model.id })
      if (turn.stop === "refused") return finish("refused", "the provider's safety filter stopped it")
      // What a turn asked for is paid for, so it is carried out before anybody looks at the budget.
      const over = () => {
        if (budget.gone) return finish("spent", "the token budget ran out")
        return n >= maxTurns ? finish("spent", `used all ${maxTurns} turns without calling ${closer}`) : undefined
      }
      if (turn.calls.length === 0) {
        if (++nudges > 2) return finish("silent", `stopped without calling ${closer}`)
        const stopped = over()
        if (stopped) return stopped
        turn = await conversation.say(
          `Text on its own goes nowhere. Continue with a tool, or call ${closer} if you are finished.`,
        )
        continue
      }
      const results: Result[] = []
      let ended = false
      for (const call of turn.calls) {
        const tool = tools.find((t) => t.name === call.name)
        if (call.malformed || !tool) {
          results.push({
            id: call.id,
            content: call.malformed ?? `There is no tool called ${call.name}.`,
            failed: true,
          })
          continue
        }
        const outcome = await tool.run(call.input).catch((error: Error) => ({ content: error.message, failed: true }))
        const { content, failed, ends } =
          typeof outcome === "string"
            ? { content: outcome, failed: false, ends: false }
            : { ends: false, failed: false, ...outcome }
        emit({ type: "tool", seat, name: call.name, brief: tool.brief(call.input), ...(failed && { failed }) })
        results.push({ id: call.id, content, ...(failed && { failed }) })
        ended = ends
        if (ended) break
      }
      if (ended) return finish("closed", "rested")
      const stopped = over()
      if (stopped) return stopped
      const left = maxTurns - n
      turn = await conversation.answer(
        results,
        REMIND_AT.has(left)
          ? `${left} turns left. Hand in what you can already show before you look further, and keep one for ${closer}.`
          : undefined,
      )
    }
  } catch (error) {
    if (signal.aborted) return finish("failed", "stopped")
    if (error instanceof ModelError) return finish("failed", error.message)
    throw error
  }
}

export const text = (input: Record<string, unknown>, name: string): string => {
  const value = input[name]
  if (typeof value !== "string") throw new Error(`\`${name}\` must be a string.`)
  return value
}

export const integer = (input: Record<string, unknown>, name: string, fallback?: number): number => {
  const value = Number(input[name] ?? fallback)
  if (!Number.isInteger(value)) throw new Error(`\`${name}\` must be a whole number.`)
  return value
}

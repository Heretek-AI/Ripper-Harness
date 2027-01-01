// Runs one seat: an isolated conversation with a few tools and one way to end it.
//
// A seat starts empty. It is told its job and nothing about who came before,
// and the only things that leave it are its tool calls.
import type { Price, SeatName } from "../config.ts"
import type { Emit } from "../flow/events.ts"
import { type Model, ModelError, type Result, type Tool, type Turn, type Usage } from "../model/types.ts"

export interface SeatTool extends Tool {
  /** What the user sees while it runs. */
  brief: (input: Record<string, unknown>) => string
  /** Returns what the model reads. `ends` closes the seat. */
  run: (input: Record<string, unknown>) => Promise<string | { content: string; ends?: boolean; failed?: boolean }>
}

/** What one kind of seat has used. */
export interface Bill extends Usage {
  model: string
  effort?: string
  turns: number
  /** In dollars, when the price of the model is known. */
  cost?: number
}

/** Measured duration, turns and spend of one seat, so slow seats and turn exhaustion are visible. */
export interface SeatMetrics {
  seat: string
  role: SeatName
  model: string
  effort?: string
  startedAt: string
  ms: number
  turns: number
  maxTurns: number
  end: SeatEnd
  /** True when the seat used every turn it was given without closing. */
  exhausted: boolean
  usage: Usage
  cost?: number
}

const STRIKES = 6

export class Budget {
  private _spent = 0
  private _dollars = 0
  /** Seats in a row that ended because their model could not be reached, by model: another one may be well. */
  private readonly strikes: Map<string, number>
  readonly bills: Map<SeatName, Bill>
  readonly seats: SeatMetrics[]
  private readonly parent?: Budget
  constructor(
    readonly limit: number,
    private readonly prices: Record<string, Price> = {},
    readonly spend = Number.POSITIVE_INFINITY,
    parent?: Budget,
  ) {
    this.parent = parent
    this.strikes = parent ? parent.strikes : new Map()
    this.bills = parent ? parent.bills : new Map()
    this.seats = parent ? parent.seats : []
  }
  get spent(): number {
    return this.parent ? this.parent.spent : this._spent
  }
  set spent(value: number) {
    if (this.parent) this.parent.spent = value
    else this._spent = value
  }
  get dollars(): number {
    return this.parent ? this.parent.dollars : this._dollars
  }
  set dollars(value: number) {
    if (this.parent) this.parent.dollars = value
    else this._dollars = value
  }
  /**
   * Returns a view that shares the same ledger and bills but stops earlier,
   * so a share of the budget stays available for a later stage such as arbitration.
   */
  holdBack(share: number): Budget {
    if (share <= 0) return this
    const cap = (total: number, used: number) => {
      if (!Number.isFinite(total)) return total
      const byTotal = total * (1 - share)
      // If earlier stages already crossed (1 - share), still hold back a share of what remains
      // so the current stage can make progress without starving the stage after it.
      return used < byTotal ? byTotal : used + Math.max(0, total - used) * (1 - share)
    }
    return new Budget(cap(this.limit, this.spent), this.prices, cap(this.spend, this.dollars), this)
  }
  add(usage: Usage, role: SeatName, model: Model): number | undefined {
    if (this.parent) return this.parent.add(usage, role, model)
    const { id, effort } = model
    // Cached input is billed at a fraction, so it counts for a tenth.
    this.strikes.delete(id)
    this._spent += usage.input + usage.output + usage.cached / 10
    const price = this.prices[id]
    const cost =
      price && (usage.input * price.input + usage.cached * price.cached + usage.output * price.output) / 1_000_000
    this._dollars += cost ?? 0
    const fresh = { model: id, ...(effort && { effort }), turns: 0, input: 0, cached: 0, output: 0 }
    const bill: Bill = this.bills.get(role) ?? fresh
    bill.turns++
    bill.input += usage.input
    bill.cached += usage.cached
    bill.output += usage.output
    if (cost !== undefined) bill.cost = (bill.cost ?? 0) + cost
    this.bills.set(role, bill)
    return cost
  }
  /** Records one finished seat's duration and turn count on the root budget. */
  recordSeat(metrics: SeatMetrics): void {
    this.seats.push(metrics)
  }
  /** A seat was lost to its model. */
  strike({ id }: Model): void {
    this.strikes.set(id, (this.strikes.get(id) ?? 0) + 1)
  }
  /** Why a model is not worth another call, if it is not. */
  deaf({ id }: Model): string | undefined {
    const strikes = this.strikes.get(id) ?? 0
    return strikes >= STRIKES ? `${id} failed ${strikes} seats in a row` : undefined
  }
  get gone(): boolean {
    return (this.parent?.gone ?? false) || this.spent >= this.limit || this.dollars >= this.spend
  }
  /** Which limit it was. */
  get why(): string {
    if (this.parent?.gone) return this.parent.why
    if (this.dollars >= this.spend) {
      return this.parent
        ? `the share of $${this.parent.spend} for this stage is reached, and the rest is kept for the next ones`
        : `the limit of $${this.spend} is reached`
    }
    return this.parent
      ? "the share of the token budget for this stage is reached, and the rest is kept for the next ones"
      : "the token budget ran out"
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
  const startedAt = new Date().toISOString()
  const started = performance.now()
  let turns = 0
  const used: Usage = { input: 0, cached: 0, output: 0 }
  let seatCost: number | undefined
  const finish = (end: SeatEnd, note: string): SeatEnd => {
    const ms = Math.round(performance.now() - started)
    const exhausted = end === "spent" && turns >= maxTurns && !budget.gone
    budget.recordSeat({
      seat,
      role,
      model: model.id,
      ...(model.effort && { effort: model.effort }),
      startedAt,
      ms,
      turns,
      maxTurns,
      end,
      exhausted,
      usage: { ...used },
      ...(seatCost !== undefined && { cost: seatCost }),
    })
    emit({ type: "seat", seat, role, state: end === "closed" ? "closed" : "failed", note, ms, turns })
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
    if (budget.gone) return finish("spent", budget.why)
    const deaf = budget.deaf(model)
    if (deaf) return finish("failed", deaf)
    let turn: Turn = await conversation.say(
      `${options.brief}\n\nYou have ${maxTurns} turns. One turn can hold several tool calls.`,
    )
    for (let n = 1; ; n++) {
      turns = n
      const cost = budget.add(turn.usage, role, model)
      used.input += turn.usage.input
      used.cached += turn.usage.cached
      used.output += turn.usage.output
      if (cost !== undefined) seatCost = (seatCost ?? 0) + cost
      emit({ type: "usage", usage: turn.usage, model: model.id })
      if (turn.stop === "refused") return finish("refused", "the provider's safety filter stopped it")
      // What a turn asked for is paid for, so it is carried out before anybody looks at the budget.
      const over = () => {
        if (budget.gone) return finish("spent", budget.why)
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
    if (error instanceof ModelError) {
      budget.strike(model)
      return finish("failed", error.message)
    }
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

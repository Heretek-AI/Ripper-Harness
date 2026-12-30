// What a seat needs from a model: say something, get text and tool calls back.
//
// Each provider keeps its own transcript in its own wire format and only ever
// appends to it, because several of them reject a history that was edited.

export interface Tool {
  name: string
  description: string
  /** JSON Schema of the input object. */
  schema: { type: "object"; properties: Record<string, unknown>; required: string[] }
}

export interface Call {
  id: string
  name: string
  input: Record<string, unknown>
  /** Set when the arguments did not parse. The call must not run. */
  malformed?: string
}

export interface Usage {
  input: number
  cached: number
  output: number
}

export interface Turn {
  text: string
  calls: Call[]
  /** refused: a provider safety filter stopped it. cut: it ran out of output room. */
  stop: "done" | "calls" | "cut" | "refused"
  usage: Usage
}

export interface Result {
  id: string
  content: string
  failed?: boolean
}

export interface Conversation {
  say(text: string): Promise<Turn>
  answer(results: Result[], note?: string): Promise<Turn>
}

export interface OpenOptions {
  system: string
  tools: Tool[]
  signal: AbortSignal
  /** `anew` when what came before belongs to an earlier message, or to one that broke off. */
  onText?: (delta: string, anew: boolean) => void
}

export interface Model {
  /** provider/model, as configured. */
  id: string
  /** Reasoning effort that is asked for. Without one, the provider decides and does not say what. */
  effort?: string
  open(options: OpenOptions): Conversation
}

export class ModelError extends Error {
  constructor(
    readonly model: string,
    message: string,
    /** Trying again later may work. */
    readonly transient = false,
  ) {
    super(`${model}: ${message}`)
  }
}

export function parseInput(raw: string): Pick<Call, "input" | "malformed"> {
  try {
    const value = JSON.parse(raw || "{}")
    if (value && typeof value === "object" && !Array.isArray(value)) return { input: value }
  } catch {
    // Falls through: a truncated or invalid object is the caller's to report, not to guess at.
  }
  return { input: {}, malformed: "The arguments were not a complete JSON object. Send the call again." }
}

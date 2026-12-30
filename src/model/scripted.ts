// A model whose moves are written down. It drives the demo and the harness's own
// tests, where the point is often that it cheats.
import { type Conversation, type Model, ModelError, type OpenOptions, type Result, type Turn } from "./types.ts"

export interface Move {
  say?: string
  calls: { name: string; input: Record<string, unknown> }[]
}

/** Receives the brief, yields moves, and is handed the results of each. */
export type Script = (brief: string, options: OpenOptions) => Generator<Move, void, Result[]>

export function scriptedModel(id: string, script: Script, pace = 0): Model {
  return {
    id,
    open(options): Conversation {
      let moves: ReturnType<Script> | undefined
      let turns = 0
      const turn = async (next: () => IteratorResult<Move, void>): Promise<Turn> => {
        const step = next()
        const move = step.done ? { calls: [] } : step.value
        const say = move.say ?? ""
        for (const [i, word] of (pace > 0 ? say.split(/(?<= )/) : [say]).entries()) {
          if (options.signal.aborted) throw new ModelError(id, "stopped")
          options.onText?.(word, i === 0)
          if (pace > 0) await Bun.sleep(pace * (0.5 + Math.random()))
        }
        if (pace > 0) await Bun.sleep(pace * 6 * Math.random())
        turns++
        return {
          text: say,
          calls: move.calls.map((call, i) => ({ id: `${turns}.${i}`, ...call })),
          stop: move.calls.length > 0 ? "calls" : "done",
          usage: { input: 0, cached: 0, output: 0 },
        }
      }
      return {
        say: (brief) =>
          turn(() => {
            moves ??= script(brief, options)
            return moves.next([])
          }),
        answer: (results) => turn(() => moves!.next(results)),
      }
    },
  }
}

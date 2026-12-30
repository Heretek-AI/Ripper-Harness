/** The first of each, then the second of each, and so on. Whoever has the most, or came first, crowds nobody out. */
export const inTurn = <T>(queues: T[][]): T[] =>
  Array.from({ length: Math.max(0, ...queues.map((q) => q.length)) }, (_, i) =>
    queues.flatMap((q) => q.slice(i, i + 1)),
  ).flat()

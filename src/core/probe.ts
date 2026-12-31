// A probe is a question put to the code: files to drop in, and a command to run.
import type { Bench, Receipt } from "./bench.ts"
import type { Sealed } from "./seal.ts"

export interface Probe {
  command: string
  files: { path: string; content: string }[]
}

/** Probe files live here, so they can never overwrite the code they question. */
export const PROBE_DIR = ".repro/"

export interface Echo {
  receipt: Sealed<Receipt>
  said: (words: string) => boolean
}

/** Runs a probe on a bench of its own and throws the bench away. */
export async function fire(probe: Probe, raise: () => Promise<Bench>, limitMs?: number): Promise<Echo> {
  const bench = await raise()
  try {
    for (const file of probe.files) await bench.write(file.path, file.content)
    const receipt = await bench.run(probe.command, limitMs)
    const output = receipt.stdout + receipt.stderr
    return { receipt, said: (words) => output.includes(words) }
  } finally {
    await bench.dispose()
  }
}

/** Whether it printed the one and not the other. A crash quotes the line it died on, and that line often holds both. */
export const saidOnly = ({ said }: Echo, wanted: string, other: string): boolean => said(wanted) && !said(other)

/** Probes that finish within this are asked more often. */
const QUICK_MS = 2_000

/** Whether an answer stays the same. A coin lands right a few times in a row often enough, so once is not an answer. */
export async function steady(first: Echo, ask: () => Promise<boolean>): Promise<boolean> {
  for (let round = first.receipt.ms < QUICK_MS ? 8 : 1; round > 0; round--) if (!(await ask())) return false
  return true
}

const CLOCKS =
  /\b(?:Date\.now|performance\.now|hrtime|nanoseconds|console\.time|perf_counter|monotonic|time\.time|time\.Now|Instant::now)\b|new Date\(\)|\btimeout\s+\d/

/** Whether a probe looks at a clock. Its answer can then depend on what else the machine is doing. */
export const timed = ({ command, files }: Probe): boolean =>
  [command, ...files.map((f) => f.content)].some((text) => CLOCKS.test(text))

/** Why a probe may not run, or undefined. */
export function strayFile(probe: Probe): string | undefined {
  const stray = probe.files.find((f) => !f.path.startsWith(PROBE_DIR) || f.path.includes(".."))
  return stray && `Its files go under ${PROBE_DIR}; ${stray.path} does not.`
}

/** Two outcomes a probe can report. They must be impossible to confuse. */
export function blurred(a: string, b: string): string | undefined {
  return a.length < 3 || b.length < 3 || a.includes(b) || b.includes(a)
    ? "The two outcomes must be different strings of 3 or more characters, neither inside the other."
    : undefined
}

export const shown = (receipt: Receipt, chars = 4000): string =>
  `exit ${receipt.exit}${receipt.timedOut ? " (killed: too slow)" : ""}\n${(receipt.stdout + receipt.stderr).trim().slice(-chars)}`

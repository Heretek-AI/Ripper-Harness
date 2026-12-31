// How an accusation becomes a proven defect. No model takes part.
//
//   1. The cited lines must exist, word for word.
//   2. The repro prints BUG on the untouched code.
//   3. With the accused lines replaced by the cure, it prints FIXED instead.
//   4. On a reformatted twin of the file (same program, different text) it still prints BUG.
//      Code that cannot be written differently cannot be accused.
//   5. Asked again, both ways, it never changes its mind.
//
// Step 3 is what a fabricated repro cannot do: `echo BUG` never turns into FIXED,
// and a cure that merely breaks the file never prints FIXED. Step 4 catches a
// repro that greps the source for a string instead of running it.
import type { Bench, Receipt } from "./bench.ts"
import { CODE, type Family, familyOf, lex } from "./lex.ts"
import { blurred, type Echo, fire, type Probe, saidOnly, steady, strayFile } from "./probe.ts"
import { compile, sameProgram } from "./program.ts"
import type { Sealed } from "./seal.ts"
import { veil } from "./veil.ts"

/** What a reader says is wrong. Somebody else has to show it. */
export interface Charge {
  title: string
  file: string
  lines: [number, number]
  /** The accused code, copied verbatim. */
  excerpt: string
  /** How it fails and who gets hurt. */
  why: string
  /** Replacement for lines start..end of the accused file. */
  cure: { start: number; end: number; text: string }
  /** Missing until a prosecutor has written one that holds. */
  repro?: Repro
}

/** Prints `bug` on the code as it is, and `fixed` once the cure is applied. */
export type Repro = Probe & { bug: string; fixed: string }

export type Accusation = Charge & { repro: Repro }

export type Ruling = "proven" | "misquoted" | "inadmissible" | "no-signal" | "flaky" | "not-causal" | "reads-text"

export interface Verdict {
  ruling: Ruling
  reason: string
  receipts: Sealed<Receipt>[]
}

/** Raises a fresh bench of the tree under judgement, with files optionally rewritten. */
export type Raise = (rewrite?: (path: string, text: string) => string) => Promise<Bench>

const squash = (text: string) => text.replace(/\s+/g, "")

/** Why this charge cannot be heard at all, or undefined. `original` is the accused file as it is on disk. */
export function objection(
  charge: Charge,
  original: string | undefined,
): { ruling: Ruling; reason: string } | undefined {
  const { file, lines, excerpt, cure } = charge
  const misquoted = (reason: string) => ({ ruling: "misquoted" as const, reason })
  const inadmissible = (reason: string) => ({ ruling: "inadmissible" as const, reason })
  if (original === undefined) return misquoted(`${file} does not exist.`)
  const all = veil(file, original).text.split("\n")
  if (lines[0] < 1 || lines[1] < lines[0] || lines[1] > all.length)
    return misquoted(`${file} has ${all.length} lines; ${lines.join("-")} is not a range in it.`)
  if (lines[1] - lines[0] > 60) return misquoted("Cite 60 lines or fewer. Point at the defect, not the file.")
  const cited = squash(all.slice(lines[0] - 1, lines[1]).join("\n"))
  if (squash(excerpt).length < 8 || !cited.includes(squash(excerpt)))
    return misquoted(
      `The excerpt is not in ${file}:${lines.join("-")}. Copy the code exactly. Those lines are:\n${all.slice(lines[0] - 1, lines[1]).join("\n")}`,
    )
  if (cure.start < 1 || cure.end < cure.start || cure.end > all.length)
    return inadmissible(`The cure must replace a range of lines inside ${file}.`)
  if (cure.end < lines[0] - 40 || cure.start > lines[1] + 40)
    return inadmissible("The cure must touch the accused code, not something far from it.")
  if (twinOf(file, original, reach(charge)) === undefined)
    return inadmissible(
      "There is no other way to write these lines, so a repro that only searches the text could not be told from one that runs the code. Accuse and cure a longer stretch.",
    )
  return undefined
}

/** Every line the charge points at or replaces. */
const reach = ({ lines, cure }: Charge): [number, number] => [
  Math.min(lines[0], cure.start),
  Math.max(lines[1], cure.end),
]

export async function prove(accusation: Accusation, original: string | undefined, raise: Raise): Promise<Verdict> {
  const { file, repro, cure } = accusation
  const refused = objection(accusation, original)
  if (refused) return { ...refused, receipts: [] }
  const stray = strayFile(repro) ?? blurred(repro.bug, repro.fixed)
  if (stray) return { ruling: "inadmissible", reason: stray, receipts: [] }
  if (cure.text.includes(repro.fixed))
    return {
      ruling: "inadmissible",
      reason: "The cure contains the words the repro looks for. The repro must judge behaviour.",
      receipts: [],
    }
  const receipts: Sealed<Receipt>[] = []
  const trial = async (rewrite?: (text: string) => string): Promise<Echo> => {
    const echo = await fire(repro, () => raise(rewrite && ((path, text) => (path === file ? rewrite(text) : text))))
    receipts.push(echo.receipt)
    return echo
  }
  const ruled = (ruling: Ruling, reason: string): Verdict => ({ ruling, reason, receipts })
  const ending = ({ receipt }: Echo) => `exit ${receipt.exit}${receipt.timedOut ? ", timed out" : ""}`

  const first = await trial()
  if (first.said(repro.fixed)) return ruled("no-signal", `The untouched code already prints "${repro.fixed}".`)
  if (!first.said(repro.bug))
    return ruled("no-signal", `The untouched code never printed "${repro.bug}" (${ending(first)}).`)

  const cured = await trial((text) => applyCure(text, cure))
  if (cured.said(repro.bug))
    return ruled(
      "not-causal",
      "The bug is still reported after the accused lines were replaced, so they are not the cause.",
    )
  if (!cured.said(repro.fixed))
    return ruled(
      "not-causal",
      `With the cure applied the repro never printed "${repro.fixed}" (${ending(cured)}): it broke rather than passed.`,
    )

  const twin = await trial(() => twinOf(file, original!, reach(accusation))!)
  if (!twin.said(repro.bug) || twin.said(repro.fixed))
    return ruled(
      "reads-text",
      "The bug disappears when the file is only reformatted, so the repro inspects the text instead of running the code.",
    )

  const same = await steady(first, async () =>
    tellsApart(repro, await trial(), await trial((text) => applyCure(text, cure))),
  )
  if (!same) return ruled("flaky", "The same repro gave different answers on the same code when it was asked again.")
  return ruled(
    "proven",
    `Always printed "${repro.bug}" on the untouched code and "${repro.fixed}" once cured, in ${receipts.length} runs.`,
  )
}

const tellsApart = ({ bug, fixed }: Repro, raw: Echo, mended: Echo): boolean =>
  saidOnly(raw, bug, fixed) && saidOnly(mended, fixed, bug)

/** Whether a proven repro still gives both of its answers. */
export async function stillHolds({ file, repro, cure }: Accusation, raise: Raise): Promise<boolean> {
  const raw = await fire(repro, () => raise())
  return tellsApart(
    repro,
    raw,
    await fire(repro, () => raise((path, text) => (path === file ? applyCure(text, cure) : text))),
  )
}

export function applyCure(text: string, cure: Accusation["cure"]): string {
  const lines = text.split("\n")
  lines.splice(cure.start - 1, cure.end - cure.start + 1, ...cure.text.replace(/\n$/, "").split("\n"))
  return lines.join("\n")
}

/**
 * The same program written differently, or undefined when there is no other way to
 * write these lines. What Bun can print is printed anew. Then the spacing changes, and
 * where nothing was printed only on the lines given: that is where a repro would have to look.
 */
export function twinOf(path: string, text: string, lines: [number, number] = [1, Infinity]): string | undefined {
  const family = familyOf(path)
  const printable = family === "js" && !path.endsWith("x") && !text.startsWith("#!")
  const printed = printable ? compile(path, text) : undefined
  if (printed) {
    const wide = spread(printed, "js", [1, Infinity])
    const twin = sameProgram(path, text, wide) ? wide : printed
    return twin === text ? undefined : twin
  }
  const rewritten = (from: string, range: [number, number]) =>
    family ? spread(from, family, range) : respaced(path, from, range)
  const same = (twin: string) => (family ? sameProgram(path, text, twin) : sameData(path, text, twin))
  const twin = rewritten(text, lines)
  if (twin === text || same(twin)) return twin === text ? undefined : twin
  // Text between JSX tags looks like code from here, and a block of text in YAML like data. Keep the lines that are.
  let kept = text
  for (let line = lines[0]; line <= Math.min(lines[1], lines[0] + 120); line++) {
    const next = rewritten(kept, [line, line])
    if (same(next)) kept = next
  }
  return kept === text ? undefined : kept
}

const READERS: Record<string, ((text: string) => unknown) | undefined> = {
  toml: Bun.TOML.parse,
  yaml: Bun.YAML.parse,
  yml: Bun.YAML.parse,
}

/** Whether two files say the same, as far as anything here can read them. */
function sameData(path: string, a: string, b: string): boolean {
  const read = READERS[path.slice(path.lastIndexOf(".") + 1)]
  if (!read) return true
  let before: unknown
  try {
    before = read(a)
  } catch {
    return true
  }
  try {
    return Bun.deepEquals(before, read(b), true)
  } catch {
    return false
  }
}

/** Widens every gap between two pieces of code, and makes some where a language allows it. */
function spread(text: string, family: Family, [from, to]: [number, number]): string {
  const { zones } = lex(text, family)
  const loose = family === "js" || family === "c" || family === "nested" || family === "python"
  let start = 0
  return text
    .split("\n")
    .map((row, i) => {
      const here = zones.subarray(start, start + row.length)
      start += row.length + 1
      return i + 1 < from || i + 1 > to ? row : respace(row, here, loose)
    })
    .join("\n")
}

function respace(row: string, zones: Uint8Array, loose: boolean): string {
  const indent = /^[ \t]*/.exec(row)![0].length
  let out = row.slice(0, indent)
  for (let i = indent; i < row.length; i++) out += zones[i] === CODE ? widened(row, i, loose) : row[i]
  return out
}

function widened(row: string, i: number, loose: boolean): string {
  const ch = row[i]!
  const [before, after] = [row[i - 1] ?? " ", row[i + 1] ?? " "]
  if (ch === " " || ch === "\t") return /[\s\\]/.test(before) || /\s/.test(after) ? ch : ch + ch
  if (!loose) return ch
  const equals = ch === "=" && !/[=<>!+\-*/%&|^:.?~]/.test(before) && !/[=>~]/.test(after)
  // Two, because one is what the original may have had there.
  const left = (equals || ch === ")" || ch === "]") && !/\s/.test(before) ? "  " : ""
  const right = (equals || ch === "(" || ch === "[") && !/\s/.test(after) ? "  " : ""
  return left + ch + right
}

/** Data has no code in it, but the formats that programs read allow other spacing too. */
function respaced(path: string, text: string, [from, to]: [number, number]): string {
  if (path.endsWith(".json"))
    try {
      JSON.parse(text)
      // A long number would not survive being read and written, so only what is between the values changes.
      return text.replace(
        /("(?:\\.|[^"\\])*")|\s+|([,:{[])/g,
        (_, string, mark) => string ?? (mark ? `${mark}\t ` : ""),
      )
    } catch {
      return text
    }
  if (!/\.(ya?ml|toml|ini|cfg|conf|properties)$/.test(path)) return text
  return text
    .split("\n")
    .map((line, i) => (i + 1 < from || i + 1 > to ? line : line.replace(/^(\s*(?:- )?[\w."'-]+ ?[:=]) (?=\S)/, "$1  ")))
    .join("\n")
}

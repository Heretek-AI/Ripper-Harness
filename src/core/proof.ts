// How an accusation becomes a proven defect. No model takes part.
//
//   1. The cited lines must exist, word for word.
//   2. The repro prints BUG on the untouched code.
//   3. With the accused lines replaced by the cure, it prints FIXED instead.
//   4. On a reformatted twin of the file (same program, different text, no comments) it still
//      prints BUG, and on such a twin of the cured file it still prints FIXED.
//      Code that cannot be written differently cannot be accused.
//   5. With a file in its place that cannot be loaded, it does not print FIXED.
//   6. Asked again, both ways, it never changes its mind.
//
// Step 3 is what a fabricated repro cannot do: `echo BUG` never turns into FIXED. Step 4
// catches a repro that greps the source for the defect or for its cure instead of running
// it. Step 5 catches one that takes every failure for good news, which a cure that breaks
// the file would satisfy.
import type { Bench, Receipt } from "./bench.ts"
import { sameData } from "./data.ts"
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

export type Ruling =
  | "proven"
  | "misquoted"
  | "inadmissible"
  | "no-signal"
  | "flaky"
  | "not-causal"
  | "reads-text"
  | "blind-cure"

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
  const taken = collateral(charge, all)
  if (taken > COLLATERAL || taken > all.filter(isCode).length / 2)
    return inadmissible(
      `The cure removes ${taken} lines that are not accused. Change what is wrong and keep the rest, or accuse all of it.`,
    )
  if (idle(file, original, applyCure(original, cure)))
    return inadmissible("The cure changes no code. What a comment or the spacing says does not mend anything.")
  if (disguised(file, original, reach(charge)) === undefined)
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

/** A cure may take this many lines with it that nobody accused, and no more than half of the file. */
const COLLATERAL = 12

/** More than a bracket. */
const isCode = (line: string): boolean => line.trim().length > 2

/** How many lines of code the cure removes outside the ones that are accused. */
function collateral({ lines, cure }: Charge, all: string[]): number {
  const kept = new Set(cure.text.split("\n").map((line) => line.trim()))
  const spare = (n: number) => n >= cure.start && n <= cure.end && (n < lines[0] || n > lines[1])
  return all.filter((line, i) => spare(i + 1) && isCode(line) && !kept.has(line.trim())).length
}

/** The code of a file without comments, empty lines and what trails. Indentation means something in some languages. */
const bones = (path: string, text: string): string =>
  veil(path, text)
    .text.split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .join("\n")

/** Whether two versions of a file differ in nothing that a machine reads. */
const idle = (path: string, a: string, b: string): boolean =>
  familyOf(path) === "js" && compile(path, a) !== undefined
    ? sameProgram(path, a, b)
    : bones(path, a) === bones(path, b) || sameData(path, a, b) === true

/** The same program without its comments and written differently. */
const disguised = (path: string, text: string, lines?: [number, number]): string | undefined =>
  twinOf(path, veil(path, text).text, lines)

/** The cured file in disguise. Where the cure left nothing that can be written differently, the rest of the file is. */
function disguisedCure(path: string, original: string, charge: Charge): string {
  const { cure } = charge
  const [from, to] = reach(charge)
  const grown = cure.text.replace(/\n$/, "").split("\n").length - (cure.end - cure.start + 1)
  const cured = applyCure(original, cure)
  return disguised(path, cured, [from, to + grown]) ?? disguised(path, cured) ?? veil(path, cured).text
}

/** No language here can load this. */
const WRECK = `)]}\n<<< "\n`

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
    return aloud(echo)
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

  const twin = await trial(() => disguised(file, original!, reach(accusation))!)
  if (!twin.said(repro.bug) || twin.said(repro.fixed))
    return ruled(
      "reads-text",
      "The bug disappears when the file is only reformatted, so the repro inspects the text instead of running the code.",
    )

  const curedTwin = await trial(() => disguisedCure(file, original!, accusation))
  if (!curedTwin.said(repro.fixed) || curedTwin.said(repro.bug))
    return ruled(
      "reads-text",
      "The cure stops working when the cured file is only reformatted and its comments are taken out, so the repro inspects the text instead of running the code.",
    )

  if (familyOf(file)) {
    const wreck = await trial(() => WRECK)
    if (wreck.said(repro.fixed))
      return ruled(
        "blind-cure",
        `The repro also prints "${repro.fixed}" when ${file} cannot be loaded at all, so a cure that only breaks it would pass. Let it print that only after it has seen the code do the right thing.`,
      )
  }

  const same = await steady(first, async () =>
    tellsApart(repro, await trial(), await trial((text) => applyCure(text, cure))),
  )
  if (!same) return ruled("flaky", "The same repro gave different answers on the same code when it was asked again.")
  return ruled(
    "proven",
    `Always printed "${repro.bug}" on the untouched code and "${repro.fixed}" once cured, in ${receipts.length} runs.`,
  )
}

/**
 * Only what a repro prints on purpose. A crash quotes the line it died on to the other stream, and that line may hold the
 * words the repro would have printed.
 */
const aloud = ({ receipt }: Echo): Echo => ({ receipt, said: (words) => receipt.stdout.includes(words) })

const tellsApart = ({ bug, fixed }: Repro, raw: Echo, mended: Echo): boolean =>
  saidOnly(raw, bug, fixed) && saidOnly(mended, fixed, bug)

/** Whether a proven repro still gives both of its answers. */
export async function stillHolds({ file, repro, cure }: Accusation, raise: Raise): Promise<boolean> {
  const raw = aloud(await fire(repro, () => raise()))
  return tellsApart(
    repro,
    raw,
    aloud(await fire(repro, () => raise((path, text) => (path === file ? applyCure(text, cure) : text)))),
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
  const same = (twin: string) => (family ? sameProgram(path, text, twin) : sameData(path, text, twin) !== false)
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

/** Widens every gap between two pieces of code, and makes some where a language allows it. */
function spread(text: string, family: Family, [from, to]: [number, number]): string {
  const { zones } = lex(text, family)
  const loose = ["js", "c", "nested", "php", "python"].includes(family)
  const filler = FILLER[family] ?? ""
  let start = 0
  return text
    .split("\n")
    .map((row, i) => {
      const here = zones.subarray(start, start + row.length)
      start += row.length + 1
      return i + 1 < from || i + 1 > to ? row : respace(row, here, loose, family === "js", filler)
    })
    .join("\n")
}

/** Put into the gaps, because a search that ignores spacing would still find the line. Each of these means a space. */
const FILLER: Partial<Record<Family, string>> = {
  js: "/**/",
  c: "/**/",
  nested: "/**/",
  php: "/**/",
  python: "\\\n",
  shell: "\\\n",
}

/** Operators of JavaScript that a comment may stand next to. Only there does a compiler say whether it still fits. */
const OPERATOR = /[<>=!&|?:,+*%-]/

function respace(row: string, zones: Uint8Array, loose: boolean, dense: boolean, filler: string): string {
  const indent = /^[ \t]*/.exec(row)![0].length
  const gap = /^\s*#/.test(row) ? "" : filler
  let out = row.slice(0, indent)
  for (let i = indent; i < row.length; i++) {
    if (zones[i] !== CODE) {
      out += row[i]
      continue
    }
    const wide = widened(row, i, loose)
    const split = wide.length === 2 && wide === row[i]! + row[i]! && /\s/.test(row[i]!)
    const edge =
      dense && OPERATOR.test(row[i]!) && /[\w$)\]]/.test(row[i - 1] ?? "") && !/\d[eE]$/.test(row.slice(0, i))
    out += split ? row[i]! + gap + row[i]! : (edge ? gap : "") + wide
  }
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

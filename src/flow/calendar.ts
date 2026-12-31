// In what order the charges are tried.
//
// There are always more charges than anybody wants to pay for, and many say the same about the same few lines. So the
// lines that nothing has been shown about come first, wherever they are.
import { cutLots } from "../core/lots.ts"
import type { Tree } from "../core/tree.ts"
import { inTurn } from "../core/turns.ts"
import type { Finding } from "./events.ts"

/** The charges that share lines with each other, directly or through others. */
export function placesOf(findings: Finding[]): Finding[][] {
  const places: { file: string; end: number; own: Finding[] }[] = []
  const start = ({ accusation }: Finding) => accusation.lines[0]
  for (const finding of findings.toSorted((a, b) => start(a) - start(b))) {
    const { file, lines } = finding.accusation
    const place = places.findLast((one) => one.file === file)
    if (place && lines[0] <= place.end) {
      place.own.push(finding)
      place.end = Math.max(place.end, lines[1])
    } else places.push({ file, end: lines[1], own: [finding] })
  }
  return places.map(({ own }) => own)
}

const taking = <K>(findings: Finding[], by: (finding: Finding) => K): Finding[][] => [
  ...Map.groupBy(findings, by).values(),
]

/**
 * One charge from every place, then a second one from every place that has more, and so on. In a round every part of
 * the project gets its turn, and so does every kind of seat, or the loudest corner would use up the budget.
 */
export async function inOrder(tree: Tree, places: Finding[][], lot: number): Promise<Finding[]> {
  const themeOf = await themesOf(tree, places.flat(), lot)
  const rounds: Finding[][] = []
  for (const place of places)
    for (const [i, finding] of inTurn(taking(place, (f) => f.role)).entries()) {
      rounds[i] ??= []
      rounds[i].push(finding)
    }
  return rounds.flatMap((round) => inTurn(taking(round, themeOf).map((own) => inTurn(taking(own, (f) => f.role)))))
}

/** What a theme holds, in lots. */
const THEME_LOTS = 3

/** Tells which part of the project a finding is about: files that belong together, or what belongs together in a long one. */
async function themesOf(tree: Tree, findings: Finding[], lot: number): Promise<(finding: Finding) => string> {
  const themes = await cutLots(tree, [...new Set(findings.map((f) => f.accusation.file))], lot * THEME_LOTS)
  return ({ accusation: { file, lines } }) =>
    themes.find(({ files }) => files.some((f) => f.path === file && lines[0] >= f.from && lines[0] < f.from + f.lines))
      ?.id ?? file
}

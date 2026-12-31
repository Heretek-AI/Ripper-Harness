// In what order the charges are tried.
//
// There are always more charges than anybody wants to pay for, and many say the same about the same few lines. So the
// lines that nothing has been shown about come first, wherever they are.
import { cutLots } from "../core/lots.ts"
import { clusterPlaces, PLACE_GAP, type Placed, type RankedPlace, rankClusters, rankPlaces } from "../core/places.ts"
import type { Tree } from "../core/tree.ts"
import { inTurn } from "../core/turns.ts"
import type { Finding } from "./events.ts"

interface PlacedFinding extends Placed {
  finding: Finding
}

const toPlaced = (finding: Finding): PlacedFinding => ({
  id: finding.id,
  file: finding.accusation.file,
  lines: finding.accusation.lines,
  role: finding.role,
  by: finding.by,
  state: finding.state,
  finding,
})

/** Charges grouped into places (overlapping or within 10 lines), ranked by independent reviewer agreement. */
export function placesOf(findings: Finding[], gap = PLACE_GAP): Finding[][] {
  return rankClusters(clusterPlaces(findings.map(toPlaced), gap), "agreement").map((cluster) =>
    cluster.items.map((item) => item.finding),
  )
}

/** Ranked places for reporting, top-10 display, and arbitration priority. */
export function rankedPlacesOf(findings: Finding[], gap = PLACE_GAP): RankedPlace[] {
  return rankPlaces(findings.map(toPlaced), { gap, by: "agreement" })
}

const taking = <K>(findings: Finding[], by: (finding: Finding) => K): Finding[][] => [
  ...Map.groupBy(findings, by).values(),
]

const tierOf = (place: Finding[]): string =>
  `${new Set(place.map((f) => f.role)).size}:${new Set(place.map((f) => f.by)).size}`

/**
 * One charge from every place, then a second one from every place that has more, and so on.
 * Places with higher independent reviewer agreement run before lower-agreement ones so a capped
 * run tries the strongest leads first; within each tier, themes and seat roles take turns fairly.
 */
export async function inOrder(tree: Tree, places: Finding[][], lot: number): Promise<Finding[]> {
  const themeOf = await themesOf(tree, places.flat(), lot)
  const rounds: { finding: Finding; tier: string }[][] = []
  for (const place of places) {
    const tier = tierOf(place)
    for (const [i, finding] of inTurn(taking(place, (f) => f.role)).entries()) {
      rounds[i] ??= []
      rounds[i].push({ finding, tier })
    }
  }
  return rounds.flatMap((round) =>
    [...Map.groupBy(round, (entry) => entry.tier).values()].flatMap((group) =>
      inTurn(
        taking(
          group.map((entry) => entry.finding),
          themeOf,
        ).map((own) => inTurn(taking(own, (f) => f.role))),
      ),
    ),
  )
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

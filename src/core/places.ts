// Groups nearby accusations into places and ranks them by independent reviewer agreement (#14).
//
// An audit can return over a hundred findings and bury the real defects. A place is a stretch of
// code whose accusations overlap or lie within 10 lines of each other; ordering places by how many
// distinct kinds of reviewer accused them, then by distinct seats, brings independent agreement to
// the top before any single corner or noisy seat can crowd it out.

/** Maximum line gap between two accusations in the same file to merge into one place. */
export const PLACE_GAP = 10

export interface Placed {
  id: string
  file: string
  lines: [number, number]
  role: string
  by: string
  state: "accused" | "on-trial" | "proven" | "disputed" | "dismissed"
}

export interface PlaceCluster<T extends Placed = Placed> {
  file: string
  lines: [number, number]
  items: T[]
  roles: string[]
  seats: string[]
  proven: number
  disputed: number
  open: number
}

export interface RankedPlace {
  rank: number
  file: string
  lines: [number, number]
  roles: string[]
  seats: string[]
  findingIds: string[]
  proven: number
  disputed: number
  open: number
}

export type PlaceOrder = "agreement" | "length"

const byAlpha = (a: string, b: string) => a.localeCompare(b)

/** Merges items in the same file whose line spans overlap or lie within `gap` lines of each other. */
export function clusterPlaces<T extends Placed>(items: readonly T[], gap = PLACE_GAP): PlaceCluster<T>[] {
  const clusters: PlaceCluster<T>[] = []
  const ordered = items.toSorted((a, b) => a.file.localeCompare(b.file) || a.lines[0] - b.lines[0])
  for (const item of ordered) {
    const prev = clusters.at(-1)
    if (prev?.file === item.file && item.lines[0] <= prev.lines[1] + gap) {
      prev.lines = [prev.lines[0], Math.max(prev.lines[1], item.lines[1])]
      prev.items.push(item)
    } else {
      clusters.push({
        file: item.file,
        lines: [item.lines[0], item.lines[1]],
        items: [item],
        roles: [],
        seats: [],
        proven: 0,
        disputed: 0,
        open: 0,
      })
    }
  }
  for (const cluster of clusters) summarizeCluster(cluster)
  return clusters
}

function summarizeCluster<T extends Placed>(cluster: PlaceCluster<T>): void {
  cluster.roles = [...new Set(cluster.items.map((item) => item.role))].sort(byAlpha)
  cluster.seats = [...new Set(cluster.items.map((item) => item.by))].sort(byAlpha)
  cluster.proven = cluster.items.filter((item) => item.state === "proven").length
  cluster.disputed = cluster.items.filter((item) => item.state === "disputed").length
  cluster.open = cluster.items.filter((item) => item.state === "accused" || item.state === "on-trial").length
}

function compareAgreement<T extends Placed>(a: PlaceCluster<T>, b: PlaceCluster<T>): number {
  return (
    b.roles.length - a.roles.length ||
    b.seats.length - a.seats.length ||
    b.proven + b.disputed - (a.proven + a.disputed) ||
    b.items.length - a.items.length ||
    a.file.localeCompare(b.file) ||
    a.lines[0] - b.lines[0]
  )
}

function compareLength<T extends Placed>(a: PlaceCluster<T>, b: PlaceCluster<T>): number {
  return b.lines[1] - b.lines[0] - (a.lines[1] - a.lines[0]) || compareAgreement(a, b)
}

/** Orders place clusters by independent reviewer agreement (default) or span length (ablation). */
export function rankClusters<T extends Placed>(
  clusters: readonly PlaceCluster<T>[],
  by: PlaceOrder = "agreement",
): PlaceCluster<T>[] {
  return clusters.toSorted(by === "length" ? compareLength : compareAgreement)
}

/** Clusters items into places and assigns 1-based ranks for reporting and display. */
export function rankPlaces(items: readonly Placed[], options: { gap?: number; by?: PlaceOrder } = {}): RankedPlace[] {
  const { gap = PLACE_GAP, by = "agreement" } = options
  return rankClusters(clusterPlaces(items, gap), by).map((cluster, index) => ({
    rank: index + 1,
    file: cluster.file,
    lines: cluster.lines,
    roles: cluster.roles,
    seats: cluster.seats,
    findingIds: cluster.items.map((item) => item.id),
    proven: cluster.proven,
    disputed: cluster.disputed,
    open: cluster.open,
  }))
}

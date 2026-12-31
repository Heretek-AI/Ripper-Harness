// Measures slow seats and turn exhaustion from Ripper audit reports (#9).
//
//   bun trials/suite/seat-stats.ts <report.json>...
//
// Prints per-stage wall time, p50/p95/max seat latency, tail ratio (max / p50), turn-exhaustion
// counts, and the slowest individual seats so stage-wait bottlenecks are measured before tuning.
import type { AuditReport } from "../../src/flow/audit.ts"
import type { SeatMetrics } from "../../src/seats/run.ts"

export interface RoleStats {
  role: string
  seats: number
  exhausted: number
  p50Ms: number
  p95Ms: number
  maxMs: number
  tailRatio: number
  avgTurns: number
}

const percentile = (sorted: number[], p: number): number => {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))
  return sorted[idx]!
}

/** Summarizes seat latency and turn-exhaustion distribution grouped by seat role. */
export function summarizeSeatMetrics(metrics: SeatMetrics[]): RoleStats[] {
  const active = metrics.filter((m) => m.turns > 0)
  return [...Map.groupBy(active, (m) => m.role)].map(([role, own]) => {
    const times = own.map((m) => m.ms).sort((a, b) => a - b)
    const p50Ms = percentile(times, 0.5)
    const p95Ms = percentile(times, 0.95)
    const maxMs = times.at(-1) ?? 0
    const avgTurns = Number((own.reduce((sum, m) => sum + m.turns, 0) / own.length).toFixed(1))
    return {
      role,
      seats: own.length,
      exhausted: own.filter((m) => m.exhausted).length,
      p50Ms,
      p95Ms,
      maxMs,
      tailRatio: p50Ms > 0 ? Number((maxMs / p50Ms).toFixed(2)) : 0,
      avgTurns,
    }
  })
}

function printStageSummary(path: string, report: Partial<AuditReport>): void {
  console.log(`=== ${path} ===`)
  for (const stage of report.stages ?? []) {
    const ratio = stage.medianSeatMs > 0 ? (stage.maxSeatMs / stage.medianSeatMs).toFixed(2) : "-"
    console.log(
      `  stage ${stage.stage.padEnd(10)} wall=${stage.ms}ms  seats=${stage.seats}  exhausted=${stage.exhausted}  p50=${stage.medianSeatMs}ms  max=${stage.maxSeatMs}ms  tail=${ratio}x`,
    )
  }
}

function printRoleAndSlowest(allMetrics: SeatMetrics[]): void {
  const byRole = summarizeSeatMetrics(allMetrics)
  if (byRole.length === 0) return
  console.log("\nBy role (across all reports):")
  for (const r of byRole) {
    const pct = r.seats > 0 ? ((r.exhausted / r.seats) * 100).toFixed(1) : "0.0"
    console.log(
      `  ${r.role.padEnd(12)} seats=${String(r.seats).padEnd(4)} exhausted=${r.exhausted} (${pct}%)  avgTurns=${r.avgTurns}  p50=${r.p50Ms}ms  p95=${r.p95Ms}ms  max=${r.maxMs}ms  tail=${r.tailRatio}x`,
    )
  }
  const slowest = allMetrics
    .filter((m) => m.turns > 0)
    .toSorted((a, b) => b.ms - a.ms)
    .slice(0, 10)
  console.log("\nTop 10 slowest seats:")
  for (const s of slowest) {
    const flag = s.exhausted ? " [EXHAUSTED]" : ""
    console.log(`  ${s.ms}ms  turns=${s.turns}/${s.maxTurns}${flag}  ${s.end}  ${s.seat}`)
  }
}

async function main(): Promise<void> {
  const paths = process.argv.slice(2)
  if (paths.length === 0) {
    console.error("Usage: bun trials/suite/seat-stats.ts <report.json>...")
    process.exit(2)
  }
  const allMetrics: SeatMetrics[] = []
  for (const path of paths) {
    const report = (await Bun.file(path).json()) as Partial<AuditReport>
    printStageSummary(path, report)
    allMetrics.push(...(report.seatMetrics ?? []))
  }
  printRoleAndSlowest(allMetrics)
}

if (import.meta.main) await main()

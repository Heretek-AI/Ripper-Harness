// Shared types and validation for the repeatable evaluation suite (#10, #11, #12, #13).
//
// No real hidden bug lists or sealed keys live in this repository; manifests point to
// files under $SUITE on the host machine so public history never leaks held-out cases.
import type { Probe } from "../../src/core/probe.ts"

export type SplitHalf = "open" | "sealed"
export type SuiteSize = "small" | "full"
export type CaseKind = "later-fix" | "intent"

/** One evaluation target at a fixed pre-cutoff commit. */
export interface CaseSpec {
  id: string
  project: string
  kind: CaseKind
  half: SplitHalf
  /** Local path to a clean checkout at `baseSha` (relative to $SUITE or absolute). */
  repoPath: string
  baseSha: string
  /** Optional commit where the known bugs are repaired, for measuring false alarms. */
  repairedSha?: string
  /** Affordable scopes: `small` for reviewer iteration, `full` before a release. */
  scope: {
    small: string[]
    full: string[]
  }
  /** Path to the key JSON (relative to $SUITE or absolute). Never committed for sealed cases. */
  keyPath: string
  /** Optional path to preinstalled dependencies if kept separate from `repoPath`. */
  modulesPath?: string
  /** Optional project test command used by #12 Guard 3 to verify disguised copies behave identically. */
  testCmd?: string
  /** Optional recorded memory-guard report for this case (#12). */
  memoryGuardPath?: string
}

/** Top-level manifest stored outside git under $SUITE/manifest.json. */
export interface SuiteManifest {
  version: 1
  /** ISO-8601 cutoff date: every later-fix bug must have been fixed strictly after this instant. */
  cutoffDate: string
  /** Enforced in code: open and sealed halves partition by canonical project, never by bug or revision. */
  splitPolicy: "by-project"
  cases: CaseSpec[]
}

/** One verified bug in a later-fix key produced by build-keys.py (#11). */
export interface BugKeyEntry {
  id: string
  commit?: string
  /** ISO-8601 commit date of the real fix, verified against model release date by #12. */
  date: string
  title: string
  src: string[]
  testFiles?: string[]
  /** Test names that failed on baseSha and passed once only the real fix was applied, across both passes. */
  cured?: string[]
  /** Unified diff of ONLY the real fix (`src` paths), applied onto baseSha during forward-only grading. */
  fixDiff?: string
  /** Path to a `.patch` file containing `fixDiff` (relative to the key file directory or absolute). */
  fixPatch?: string
  /** Single-file snippet/cure fallback (used by legacy keys such as teamwork-fa59b71). */
  file?: string
  code?: string
  cure?: string
  /** Optional check script used only for blind judge context, never for reverse-cure grading. */
  check?: string
  bug?: string
  fixed?: string
  /** Models that recalled this bug without seeing the code (#12 Guard 2) and must exclude it. */
  quarantined?: { model: string; reason: string; at: string }[]
}

/** One verified statement in an intent case key (#13). */
export interface IntentStatementKey {
  id: string
  text: string
  quote: string
  expected: "holds" | "broken" | "not-built"
  /** For a statement that is broken from the start: the files at fault, so that it counts for a scope. */
  src?: string[]
  /** Runnable probe that demonstrates `expected` on baseSha without a model. */
  check?: Probe & { holds: string; fails: string }
}

/** A deliberate breakage of one intent statement that leaves the project's own tests green (#13). */
export interface PlantedBreak {
  id: string
  statementId: string
  /** Unified diff applied on a copy of baseSha. */
  patch: string
  note: string
}

/** Unrequested functionality injected to test #18's chaff detector (#13). */
export interface ChaffSpec {
  id: string
  kind: "door" | "command" | "setting"
  name: string
  patch: string
}

export interface IntentCaseKey {
  id: string
  repo: string
  baseSha: string
  intentFile: string
  /** Command that runs the project's own test suite, which must stay green under planted breaks. */
  testCmd: string
  statements: IntentStatementKey[]
  plantedBreaks: PlantedBreak[]
  chaff: ChaffSpec[]
}

/** Distribution across repeated runs (e.g. 3 passes), never hiding variance behind a sum. */
export interface SpreadStats {
  perRun: number[]
  min: number
  median: number
  max: number
  std: number
  union?: number
}

export interface RunGrade {
  run: string
  setup: "ripper" | "opencode" | "ripper-weakened"
  caseId: string
  findingsTotal: number
  /** Proven repros that still held 3x serially on a quiet machine. */
  quietHeld: number
  quietDropped: number
  /** How many known bugs of the key lie in the scope that was audited: the "of how many" of every score. */
  known?: number
  /** Known bugs that both blind judges see in the first 10 findings (primary metric, the same for every setup). */
  top10Known: string[]
  /** Known bugs that both blind judges see in any finding. */
  totalKnown: string[]
  /** Known bugs whose real fix silences a finding's own repro. Only setups that bring repros can have it. */
  byFix?: { top10: string[]; total: string[] }
  /** Findings that both judges matched to a known bug while their repro still fires with that bug's real fix. */
  survivesFix?: number
  /** Ids of the findings that held, in the order they count: one from every place, then the rest. */
  ranked?: string[]
  /** For each finding, the known bugs whose real fix silences its repro. */
  silencedBy?: Record<string, string[]>
  /** For each finding, the known bugs after whose real fix its repro still shows the bug. Crashes are in neither list. */
  firesAfter?: Record<string, string[]>
  /** Findings whose repro still fires on repaired code; undefined when not measured. */
  falseAlarmsOnRepaired?: number
  costUsd: number
  wallSeconds: number
  /** Rank-order ablation on the same findings (supports #14 validation). */
  rankAblation?: {
    agreementTop10: number
    lengthTop10: number
    severityTop10: number
  }
}

export interface SuiteGradeReport {
  generatedAt: string
  manifestCutoff: string
  half: SplitHalf
  size: SuiteSize
  model: string
  effort: string
  summaries: {
    setup: RunGrade["setup"]
    caseId: string
    runs: number
    known?: number
    top10Known: SpreadStats
    totalKnown: SpreadStats
    byFixTop10?: SpreadStats
    byFixTotal?: SpreadStats
    survivesFix?: SpreadStats
    /** Present only when at least one run measured repaired-code false alarms. */
    falseAlarmsOnRepaired?: SpreadStats
    costUsd: SpreadStats
    wallSeconds: SpreadStats
  }[]
  runs: RunGrade[]
}

/** Maps revision-qualified aliases back to their canonical upstream project identity (#11). */
const CANONICAL_PROJECTS: Record<string, string> = {
  "teamwork-fa59b71": "opencode-teamwork-v2",
  "teamwork-1620ade": "opencode-teamwork-v2",
}

export const canonicalProject = (name: string): string => CANONICAL_PROJECTS[name] ?? name

/**
 * Enforces #11's project-level split invariant: no upstream project (across any of its revisions)
 * may appear in both the open (tuning) half and the sealed (held-out) half.
 */
export function validateSplitByProject(manifest: SuiteManifest): void {
  if (manifest.splitPolicy !== "by-project")
    throw new Error(`Unsupported splitPolicy "${String(manifest.splitPolicy)}"; expected "by-project".`)
  const openProjects = new Set<string>()
  const sealedProjects = new Set<string>()
  for (const item of manifest.cases) {
    const project = canonicalProject(item.project)
    if (item.half === "open") openProjects.add(project)
    else sealedProjects.add(project)
  }
  const overlap = [...openProjects].filter((p) => sealedProjects.has(p))
  if (overlap.length > 0)
    throw new Error(`Project-level split violated: ${overlap.join(", ")} appear in both open and sealed halves.`)
}

/** Filters out bugs quarantined for `model` by #12 Guard 2, shared equally by Ripper and OpenCode. */
export const activeBugsForModel = (key: BugKeyEntry[], model?: string): BugKeyEntry[] =>
  key.filter((bug) => !model || !(bug.quarantined ?? []).some((q) => q.model === model))

/** The bugs that a run over `scope` could have found: a file of the real fix lies inside it. No scope is the whole project. */
export const bugsInScope = (key: BugKeyEntry[], scope: readonly string[]): BugKeyEntry[] =>
  key.filter(
    (bug) =>
      scope.length === 0 ||
      bug.src.some((file) =>
        scope.some((path) => {
          const clean = path.endsWith("/") ? path.slice(0, -1) : path
          return file === clean || file.startsWith(`${clean}/`)
        }),
      ),
  )

/** Computes spread statistics across runs (min, median, max, population std, optional union). */
export function spreadOf(perRun: number[], union?: number): SpreadStats {
  if (perRun.length === 0)
    return { perRun: [], min: 0, median: 0, max: 0, std: 0, ...(union !== undefined && { union }) }
  const sorted = [...perRun].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
  const mean = perRun.reduce((sum, n) => sum + n, 0) / perRun.length
  const variance = perRun.reduce((sum, n) => sum + (n - mean) ** 2, 0) / perRun.length
  return {
    perRun: [...perRun],
    min: sorted[0]!,
    median,
    max: sorted.at(-1)!,
    std: Number(Math.sqrt(variance).toFixed(3)),
    ...(union !== undefined && { union }),
  }
}

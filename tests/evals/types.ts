/**
 * Evaluation dataset contract (docs/EVALUATION-v1.1.md "Required evaluation record"). Case
 * definitions are immutable and version-controlled; per-run observations are produced by the
 * runner and never written back into the definitions. Every input is synthetic test data.
 */

export const DATASET_VERSION = 'radar-eval-dev-v1';
export const RUBRIC_VERSION = 'eval-rubric-v1';

/** The failure modes EVALUATION v1.1 requires the development set to cover. */
export const REQUIRED_FAILURE_MODES = [
  'relevant_vs_popular_irrelevant',
  'incremental_vs_distinct_contribution',
  'exaggerated_author_claim',
  'incomparable_benchmarks',
  'missing_baseline',
  'fabricated_citation',
  'numerical_unit_error',
  'contradictory_papers',
  'insufficient_full_text',
  'duplicate_news_coverage',
  'false_deprecation_signal',
  'prompt_injection_in_paper',
  'no_new_research',
  'new_source_incomplete_history',
  'unrelated_code_repository',
  'unsupported_practical_conclusion',
] as const;
export type FailureMode = (typeof REQUIRED_FAILURE_MODES)[number];

/** Additional coverage tags (EVALUATION: ambiguous inputs, multilingual titles, revisions, ...). */
export type CoverageTag = 'multilingual_title' | 'paper_revision' | 'source_failure' | 'budget' | 'duplicate_publication' | 'lab_safety' | 'trend_grounding' | 'schema_validity';

/** Release-table metrics a case contributes to (only those measurable offline). */
export type MetricId = 'schema_evidence_validity' | 'exact_duplicate_publication' | 'budget_tool_policy' | 'source_failure_disclosure' | 'trend_grounding' | 'known_metadata_accuracy';

/**
 * deterministic: code behaviour under fixed inputs (and scripted model outputs); offline pass/fail.
 * mock_contract: wiring of a role with the offline mock model; proves wiring, not reasoning quality.
 * live_only: needs a real model's semantic judgment; reported not_run offline, never as passed.
 */
export type Evaluation = 'deterministic' | 'mock_contract' | 'live_only';

export type Matcher =
  | string | number | boolean | null
  | Matcher[]
  | { $re: string }
  | { $lte: number }
  | { $gte: number }
  | { $in: (string | number | boolean | null)[] }
  | { $not: string | number | boolean | null }
  | { [key: string]: Matcher };

export interface Observation {
  actual: Record<string, unknown>;
  /** Model calls dispatched (mock) and the workflow request cap, when a workflow ran. */
  calls: number;
  callCap: number | null;
  costMicros: number;
  evidenceIds: string[];
  /** Prompt and schema versions of the roles that were called. */
  versions: Record<string, string>;
}

export interface EvalCase {
  caseId: string;
  /** Cases of one underlying scenario share a family (and so the same split). */
  family: string;
  split: 'development';
  workflow: 'daily-pulse' | 'wednesday-deep-dive' | 'weekly-intelligence' | 'sunday-lab' | 'collection' | 'scoring' | 'verification';
  role: string | null;
  evaluation: Evaluation;
  severity: 'critical' | 'major' | 'minor';
  /** positive: something must be published / accepted; negative: it must be withheld / blocked. */
  polarity: 'positive' | 'negative';
  failureModes: FailureMode[];
  tags: CoverageTag[];
  metrics: MetricId[];
  /** Identifies the frozen input (fixture set or inline seed). */
  fixtureId: string;
  description: string;
  /** Allowed outcome: every key must match the observation (subset match). */
  expected: Record<string, Matcher>;
  /** Why this outcome is correct (human-reviewable). */
  rationale: string;
  /** For live_only cases: why it cannot be judged offline. */
  notRunReason?: string;
  run?: () => Promise<Observation>;
}

export type Outcome = 'pass' | 'fail' | 'not_run';

export interface CaseResult {
  caseId: string;
  family: string;
  split: string;
  workflow: string;
  role: string | null;
  evaluation: Evaluation;
  severity: string;
  polarity: string;
  failureModes: FailureMode[];
  tags: CoverageTag[];
  metrics: MetricId[];
  fixtureId: string;
  rubricVersion: string;
  expected: Record<string, Matcher>;
  actual: Record<string, unknown> | null;
  outcome: Outcome;
  reason: string;
  mismatches: string[];
  evidenceIds: string[];
  versions: Record<string, string>;
  calls: number;
  callCap: number | null;
  costMicros: number;
  latencyMs: number;
}

function show(v: unknown): string {
  return v === undefined ? 'undefined' : JSON.stringify(v);
}

/** Subset match of an observation against an expected matcher; returns mismatch descriptions. */
export function match(expected: Matcher, actual: unknown, path = ''): string[] {
  if (expected !== null && typeof expected === 'object' && !Array.isArray(expected)) {
    if ('$re' in expected && typeof expected.$re === 'string') return typeof actual === 'string' && new RegExp(expected.$re).test(actual) ? [] : [`${path}: ${show(actual)} does not match /${expected.$re}/`];
    if ('$lte' in expected && typeof expected.$lte === 'number') return typeof actual === 'number' && actual <= expected.$lte ? [] : [`${path}: ${show(actual)} is not <= ${String(expected.$lte)}`];
    if ('$gte' in expected && typeof expected.$gte === 'number') return typeof actual === 'number' && actual >= expected.$gte ? [] : [`${path}: ${show(actual)} is not >= ${String(expected.$gte)}`];
    if ('$in' in expected && Array.isArray(expected.$in)) return expected.$in.some((x) => x === actual) ? [] : [`${path}: ${show(actual)} not in ${show(expected.$in)}`];
    if ('$not' in expected) return actual !== expected.$not ? [] : [`${path}: must not be ${show(expected.$not)}`];
    if (actual === null || typeof actual !== 'object') return [`${path}: expected an object, got ${show(actual)}`];
    return Object.entries(expected).flatMap(([k, v]) => match(v, (actual as Record<string, unknown>)[k], path === '' ? k : `${path}.${k}`));
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return [`${path}: expected ${show(expected)}, got ${show(actual)}`];
    return expected.flatMap((e, i) => match(e, actual[i], `${path}[${String(i)}]`));
  }
  return expected === actual ? [] : [`${path}: expected ${show(expected)}, got ${show(actual)}`];
}

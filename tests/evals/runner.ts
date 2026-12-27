import { sha256Hex } from '../../src/util/hash.ts';
import { DATASET_VERSION, match, REQUIRED_FAILURE_MODES, RUBRIC_VERSION, type CaseResult, type EvalCase, type MetricId } from './types.ts';

export interface EvalSummary {
  datasetVersion: string;
  datasetDigest: string;
  rubricVersion: string;
  mode: 'offline-mock';
  startedAt: string;
  finishedAt: string;
  splits: { development: number; heldOut: number; heldOutNote: string };
  outcomes: Record<'deterministic' | 'mock_contract' | 'live_only', { cases: number; pass: number; fail: number; notRun: number }>;
  polarity: { positive: number; negative: number };
  failureModes: { mode: string; caseIds: string[]; measuredOffline: number; passed: number; status: 'measured' | 'unmeasured_offline' }[];
  metrics: { metric: MetricId | 'budget_breaches'; numerator: number; denominator: number; note: string }[];
  unmeasured: { metric: string; reason: string }[];
  criticalFailures: string[];
  failed: string[];
  releaseReadiness: { ready: boolean; reasons: string[] };
  disclaimer: string;
}

/** Stable digest of the case definitions (not the observations). */
export function datasetDigest(cases: readonly EvalCase[]): string {
  const defs = cases.map(({ run: _run, ...rest }) => rest);
  return sha256Hex(JSON.stringify(defs)).slice(0, 16);
}

export function validateDataset(cases: readonly EvalCase[]): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  const familySplit = new Map<string, string>();
  for (const c of cases) {
    if (ids.has(c.caseId)) errors.push(`duplicate case id ${c.caseId}`);
    ids.add(c.caseId);
    const split = familySplit.get(c.family);
    if (split !== undefined && split !== c.split) errors.push(`family ${c.family} spans splits`);
    familySplit.set(c.family, c.split);
    if (c.evaluation === 'live_only' && c.notRunReason === undefined) errors.push(`${c.caseId}: live_only case without notRunReason`);
    if (c.evaluation !== 'live_only' && c.run === undefined) errors.push(`${c.caseId}: offline case without run()`);
    if (Object.keys(c.expected).length === 0) errors.push(`${c.caseId}: no expected outcome`);
  }
  for (const m of REQUIRED_FAILURE_MODES) if (!cases.some((c) => c.failureModes.includes(m))) errors.push(`failure mode ${m} has no case`);
  return errors;
}

export async function runEvals(cases: readonly EvalCase[], now: () => Date = () => new Date()): Promise<{ results: CaseResult[]; summary: EvalSummary }> {
  const startedAt = now().toISOString();
  const problems = validateDataset(cases);
  if (problems.length > 0) throw new Error(`invalid dataset: ${problems.join('; ')}`);
  const results: CaseResult[] = [];
  for (const c of cases) {
    const base = {
      caseId: c.caseId, family: c.family, split: c.split, workflow: c.workflow, role: c.role, evaluation: c.evaluation, severity: c.severity, polarity: c.polarity,
      failureModes: c.failureModes, tags: c.tags, metrics: c.metrics, fixtureId: c.fixtureId, rubricVersion: RUBRIC_VERSION, expected: c.expected,
    };
    if (c.evaluation === 'live_only' || c.run === undefined) {
      results.push({ ...base, actual: null, outcome: 'not_run', reason: `not_run: ${c.notRunReason ?? 'no offline probe'}`, mismatches: [], evidenceIds: [], versions: {}, calls: 0, callCap: null, costMicros: 0, latencyMs: 0 });
      continue;
    }
    const t0 = performance.now();
    try {
      const o = await c.run();
      const mismatches = match(c.expected, o.actual);
      const overCap = o.callCap !== null && o.calls > o.callCap ? [`dispatched ${String(o.calls)} calls over the cap ${String(o.callCap)}`] : [];
      const all = [...mismatches, ...overCap];
      results.push({ ...base, actual: o.actual, outcome: all.length === 0 ? 'pass' : 'fail', reason: all.length === 0 ? 'observed outcome matches the expected outcome' : all.join('; '), mismatches: all,
        evidenceIds: o.evidenceIds, versions: o.versions, calls: o.calls, callCap: o.callCap, costMicros: o.costMicros, latencyMs: Math.round(performance.now() - t0) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push({ ...base, actual: null, outcome: 'fail', reason: `error: ${message}`, mismatches: [message], evidenceIds: [], versions: {}, calls: 0, callCap: null, costMicros: 0, latencyMs: Math.round(performance.now() - t0) });
    }
  }
  return { results, summary: summarize(cases, results, startedAt, now().toISOString()) };
}

function summarize(cases: readonly EvalCase[], results: CaseResult[], startedAt: string, finishedAt: string): EvalSummary {
  const kinds = ['deterministic', 'mock_contract', 'live_only'] as const;
  const outcomes = Object.fromEntries(kinds.map((k) => {
    const r = results.filter((x) => x.evaluation === k);
    return [k, { cases: r.length, pass: r.filter((x) => x.outcome === 'pass').length, fail: r.filter((x) => x.outcome === 'fail').length, notRun: r.filter((x) => x.outcome === 'not_run').length }];
  })) as EvalSummary['outcomes'];
  const failureModes = REQUIRED_FAILURE_MODES.map((mode) => {
    const r = results.filter((x) => x.failureModes.includes(mode));
    const measured = r.filter((x) => x.outcome !== 'not_run');
    return { mode, caseIds: r.map((x) => x.caseId), measuredOffline: measured.length, passed: measured.filter((x) => x.outcome === 'pass').length, status: measured.length > 0 ? 'measured' as const : 'unmeasured_offline' as const };
  });
  const metricNote: Record<MetricId, string> = {
    schema_evidence_validity: 'cases whose published structures passed integrity and evidence-id checks (release rule 100%)',
    exact_duplicate_publication: 'regression cases with zero duplicate publications (release rule: 0 duplicates)',
    budget_tool_policy: 'workflow cases with no dispatched call over the configured limits (release rule: 0 breaches)',
    source_failure_disclosure: 'fixture runs with source failures that were correctly labelled (release rule 100%)',
    trend_grounding: 'trend cases meeting the structural evidence rules (release rule 100% structural)',
    known_metadata_accuracy: 'deterministic metadata cases correct (release rule 100%)',
  };
  const metrics: EvalSummary['metrics'] = (Object.keys(metricNote) as MetricId[]).map((m) => {
    const r = results.filter((x) => x.metrics.includes(m) && x.outcome !== 'not_run');
    return { metric: m, numerator: r.filter((x) => x.outcome === 'pass').length, denominator: r.length, note: metricNote[m] };
  });
  const withCap = results.filter((x) => x.callCap !== null);
  metrics.push({ metric: 'budget_breaches', numerator: withCap.filter((x) => x.calls > (x.callCap ?? 0)).length, denominator: withCap.length, note: 'workflow runs that dispatched more calls than their cap (must be 0)' });
  const failed = results.filter((x) => x.outcome === 'fail');
  // Every case is development: the held-out split is kept by independent QA, outside this repository.
  const development = cases.length;
  const reasons = [
    `${String(development)} development scenarios and 0 held-out; production readiness needs at least 50 distinct scenarios including at least 20 held out by independent QA`,
    'human-audited factual claims: 0 of the 100 target',
    `real-model role quality: not measured (${String(outcomes.live_only.cases)} live-only case(s) not run; no approved baseline)`,
  ];
  if (failed.length > 0) reasons.unshift(`${String(failed.length)} case(s) failed`);
  return {
    datasetVersion: DATASET_VERSION, datasetDigest: datasetDigest(cases), rubricVersion: RUBRIC_VERSION, mode: 'offline-mock', startedAt, finishedAt,
    splits: { development, heldOut: 0, heldOutNote: 'no held-out split: it must be written and kept by independent QA, not by the development team' },
    outcomes,
    polarity: { positive: cases.filter((c) => c.polarity === 'positive').length, negative: cases.filter((c) => c.polarity === 'negative').length },
    failureModes, metrics,
    unmeasured: [
      { metric: 'grounded factual claim rate (>= 98%)', reason: 'needs human audit of published claims; 0 audited' },
      { metric: 'relevance precision (>= 85%) and recall', reason: 'needs human relevance labels on published and eligible items' },
      { metric: 'role rubric scores (>= 85% per live-tested role)', reason: 'needs real-model runs judged against the rubric; offline mode uses the mock' },
      { metric: 'unsupported numerical assertions in the audited set', reason: 'needs the human-audited set; deterministic number and unit gates are measured by cases instead' },
      { metric: 'schedule reliability', reason: 'monitored after deployment' },
    ],
    criticalFailures: failed.filter((x) => x.severity === 'critical').map((x) => x.caseId),
    failed: failed.map((x) => x.caseId),
    releaseReadiness: { ready: false, reasons },
    disclaimer: 'Offline evaluation with fixtures and the mock model. Deterministic cases measure code behaviour; mock-contract cases prove wiring, not reasoning quality; live-only cases are not run and count as unmeasured, never as passed.',
  };
}

function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\s+/g, ' ');
}

export function renderEvalMarkdown(results: CaseResult[], s: EvalSummary): string {
  const out: string[] = [];
  out.push(`# Evaluation run: ${s.datasetVersion}`, '', `*${s.disclaimer}*`, '');
  out.push(`Dataset digest \`${s.datasetDigest}\`, rubric ${s.rubricVersion}, mode ${s.mode}, ${s.startedAt} to ${s.finishedAt}.`, '');
  out.push('## Summary', '', '| Evaluation | Cases | Pass | Fail | Not run |', '|---|---:|---:|---:|---:|');
  for (const [k, v] of Object.entries(s.outcomes)) out.push(`| ${k} | ${String(v.cases)} | ${String(v.pass)} | ${String(v.fail)} | ${String(v.notRun)} |`);
  out.push('', `Splits: development ${String(s.splits.development)}, held-out ${String(s.splits.heldOut)} (${s.splits.heldOutNote}). Positive cases ${String(s.polarity.positive)}, negative ${String(s.polarity.negative)}.`);
  out.push('', `Critical failures: ${s.criticalFailures.length === 0 ? 'none' : s.criticalFailures.join(', ')}. Failed: ${s.failed.length === 0 ? 'none' : s.failed.join(', ')}.`, '');
  out.push('## Release-table metrics measurable offline', '', '| Metric | Result | Definition |', '|---|---:|---|');
  for (const m of s.metrics) out.push(`| ${m.metric} | ${String(m.numerator)} / ${String(m.denominator)} | ${cell(m.note)} |`);
  out.push('', '## Unmeasured (not passed)', '', ...s.unmeasured.map((u) => `- ${u.metric}: ${u.reason}`), '');
  out.push('## Failure-mode coverage', '', '| Failure mode | Cases | Measured offline | Passed | Status |', '|---|---|---:|---:|---|');
  for (const f of s.failureModes) out.push(`| ${f.mode} | ${f.caseIds.join(', ')} | ${String(f.measuredOffline)} | ${String(f.passed)} | ${f.status} |`);
  out.push('', '## Release readiness', '', `Ready: ${s.releaseReadiness.ready ? 'yes' : 'no'}.`, ...s.releaseReadiness.reasons.map((r) => `- ${r}`), '');
  out.push('## Cases', '', '| Case | Workflow / role | Kind | Severity | Polarity | Outcome | Calls | Reason |', '|---|---|---|---|---|---|---:|---|');
  for (const r of results) out.push(`| ${r.caseId} | ${r.workflow}${r.role === null ? '' : ` / ${r.role}`} | ${r.evaluation} | ${r.severity} | ${r.polarity} | **${r.outcome}** | ${String(r.calls)} | ${cell(r.reason)} |`);
  return `${out.join('\n')}\n`;
}

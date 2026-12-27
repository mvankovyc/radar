import { describe, expect, it } from 'vitest';
import { CASES } from './cases.ts';
import { datasetDigest, renderEvalMarkdown, runEvals, validateDataset } from './runner.ts';
import { match, REQUIRED_FAILURE_MODES } from './types.ts';

describe('evaluation dataset', () => {
  it('is a valid development set of 20-30 scenarios covering every required failure mode', () => {
    expect(validateDataset(CASES)).toEqual([]);
    expect(CASES.length).toBeGreaterThanOrEqual(20);
    expect(CASES.length).toBeLessThanOrEqual(30);
    for (const m of REQUIRED_FAILURE_MODES) expect(CASES.some((c) => c.failureModes.includes(m))).toBe(true);
    expect(CASES.some((c) => c.polarity === 'positive')).toBe(true);
    expect(CASES.some((c) => c.polarity === 'negative')).toBe(true);
    expect(datasetDigest(CASES)).toBe(datasetDigest([...CASES]));
  });

  it('rejects a broken dataset: duplicate ids, live case without reason, offline case without probe', () => {
    const first = CASES[0];
    if (first === undefined) throw new Error('empty dataset');
    const noProbe = { ...first, run: undefined };
    expect(validateDataset([first, first]).join()).toMatch(/duplicate case id/);
    expect(validateDataset([noProbe]).join()).toMatch(/without run/);
    expect(validateDataset([{ ...noProbe, evaluation: 'live_only' }]).join()).toMatch(/without notRunReason/);
  });

  it('matcher reports mismatches instead of passing vacuously', () => {
    expect(match({ a: 1 }, { a: 1, b: 2 })).toEqual([]);
    expect(match({ a: 1 }, { a: 2 })).toHaveLength(1);
    expect(match({ a: 1 }, {})).toHaveLength(1);
    expect(match({ s: { $re: '^ok$' } }, { s: 'not ok' })).toHaveLength(1);
    expect(match({ n: { $gte: 1 } }, { n: 0 })).toHaveLength(1);
    expect(match({ x: { $in: ['a'] } }, { x: 'b' })).toHaveLength(1);
    expect(match({ x: { $not: 'a' } }, { x: 'a' })).toHaveLength(1);
    expect(match({ l: ['v1'] }, { l: ['v1', 'v2'] })).toHaveLength(1);
  });

  it('every offline case passes with no budget breach; live-only cases are not_run, never passed', async () => {
    const { results, summary } = await runEvals(CASES);
    expect(results.filter((r) => r.outcome === 'fail').map((r) => `${r.caseId}: ${r.reason}`)).toEqual([]);
    expect(summary.criticalFailures).toEqual([]);
    for (const r of results.filter((x) => x.evaluation === 'live_only')) expect(r.outcome).toBe('not_run');
    expect(summary.metrics.find((m) => m.metric === 'budget_breaches')?.numerator).toBe(0);
    expect(summary.releaseReadiness.ready).toBe(false);
    expect(summary.splits.heldOut).toBe(0);
    const md = renderEvalMarkdown(results, summary);
    expect(md).toContain('## Unmeasured (not passed)');
    expect(md).toContain('mock-contract cases prove wiring, not reasoning quality');
  }, 60_000);
});

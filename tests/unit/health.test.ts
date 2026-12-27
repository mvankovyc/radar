import { describe, expect, it } from 'vitest';
import { emptyResult, type CollectionResult } from '../../src/collectors/types.ts';
import type { SourceRecord } from '../../src/schemas/records.ts';
import { evaluateHealth, median, type HealthBaseline } from '../../src/services/health.ts';

const noBaseline: HealthBaseline = { runs: 0, medianUnits: null, medianDateCoverage: null };
const steady: HealthBaseline = { runs: 5, medianUnits: 20, medianDateCoverage: 1 };

const record = { title: 't', publishedAt: '2026-12-18T00:00:00.000Z' } as SourceRecord;

function result(patch: (r: CollectionResult) => void, min = 3): CollectionResult {
  const r = emptyResult(min);
  r.signals.documentsFetched = 1;
  r.signals.unitsFound = 20;
  r.signals.unitsParsed = 20;
  r.signals.withTitle = 20;
  r.signals.withDate = 20;
  patch(r);
  return r;
}

describe('evaluateHealth: empty vs broken', () => {
  it('healthy: structure as expected and new records', () => {
    expect(evaluateHealth(result((r) => { r.records = [record]; }), steady).status).toBe('healthy');
  });

  it('empty: structure as expected, nothing new in the window', () => {
    const h = evaluateHealth(result(() => undefined), steady);
    expect(h.status).toBe('empty');
    expect(h.message).toContain('nothing new');
  });

  it('structure_changed: page fetched but no matching article links', () => {
    const h = evaluateHealth(result((r) => { r.signals.unitsFound = 0; r.signals.unitsParsed = 0; }), steady);
    expect(h.status).toBe('structure_changed');
    expect(h.message).toContain('expected at least 3');
  });

  it('structure_changed: document unparseable', () => {
    const h = evaluateHealth(result((r) => { r.status = 'failed'; r.signals.parseErrors.push('malformed XML'); }), steady);
    expect(h.status).toBe('structure_changed');
  });

  it('structure_changed: links found but most yield no title', () => {
    expect(evaluateHealth(result((r) => { r.signals.unitsParsed = 3; }), steady).status).toBe('structure_changed');
  });

  it('structure_changed: article pages lost their metadata', () => {
    const h = evaluateHealth(result((r) => { r.signals.detailAttempted = 4; r.signals.detailParsed = 0; }), steady);
    expect(h.status).toBe('structure_changed');
    expect(h.message).toContain('article template');
  });

  it('fetch_failed: nothing could be fetched', () => {
    const r = emptyResult(3);
    r.status = 'failed';
    r.signals.fetchErrors.push('HTTP 503');
    expect(evaluateHealth(r, steady).status).toBe('fetch_failed');
  });

  it('blocked: robots/policy refusal is not a site fault', () => {
    const r = emptyResult(3);
    r.signals.blocked.push('robots.txt disallows /research');
    expect(evaluateHealth(r, steady).status).toBe('blocked');
  });

  it('not_modified: 304 without re-checking structure', () => {
    const r = emptyResult(3);
    r.signals.documentsNotModified = 1;
    expect(evaluateHealth(r, steady).status).toBe('not_modified');
  });
});

describe('evaluateHealth: regressions against the baseline', () => {
  it('degraded when link count halves against the usual count', () => {
    const h = evaluateHealth(result((r) => { r.signals.unitsFound = 8; r.signals.unitsParsed = 8; r.signals.withDate = 8; }), steady);
    expect(h.status).toBe('degraded');
    expect(h.message).toContain('usual 20');
  });

  it('degraded when dates stop being extracted', () => {
    expect(evaluateHealth(result((r) => { r.signals.withDate = 0; }), steady).message).toContain('dates');
  });

  it('degraded on truncation and partial request failures', () => {
    expect(evaluateHealth(result((r) => { r.truncated = true; }), steady).status).toBe('degraded');
    expect(evaluateHealth(result((r) => { r.signals.fetchErrors.push('HTTP 500 on one article'); }), steady).status).toBe('degraded');
  });

  it('does not compare against a baseline that does not exist yet', () => {
    const h = evaluateHealth(result((r) => { r.signals.unitsFound = 4; r.signals.unitsParsed = 4; }), noBaseline);
    expect(h.status).toBe('empty');
    expect(h.checks.find((c) => c.name === 'units-vs-baseline')?.detail).toContain('baseline unavailable');
  });
});

describe('median', () => {
  it('handles odd, even and empty inputs', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBeNull();
  });
});

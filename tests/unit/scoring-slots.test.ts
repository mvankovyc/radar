import { describe, expect, it } from 'vitest';
import { dailySlot, zonedTimeToUtc } from '../../src/scheduling/slots.ts';
import { band, communityScore, computeScore, scoreConfidence } from '../../src/services/scoring.ts';
import { deterministicClaimCheck, numbersIn } from '../../src/services/verification.ts';
import { testConfig } from '../helpers.ts';

const scoring = testConfig().settings.scoring;
const all = (v: number | null) => ({ relevance: v, novelty: v, applicability: v, evidence: v, reproducibility: v, community: v });

describe('computeScore (spec formula)', () => {
  it('weights known components and excludes unknown ones from the denominator', () => {
    expect(computeScore(all(10), scoring).total).toBe(100);
    expect(computeScore(all(0), scoring).total).toBe(0);
    // Community (5) and reproducibility (10) unknown: 100 * (30*.8 + 20*.6 + 25*.7 + 15*.5) / 90
    const r = computeScore({ relevance: 8, novelty: 6, applicability: 7, evidence: 5, reproducibility: null, community: null }, scoring);
    expect(r).toMatchObject({ rankable: true, knownWeight: 90 });
    expect(r.total).toBe(67.8); // 10 * 610 / 90 = 67.78
  });
  it('is unrankable without relevance or below 60% known weight', () => {
    expect(computeScore({ ...all(9), relevance: null }, scoring)).toMatchObject({ rankable: false, total: null, reason: 'relevance unknown' });
    expect(computeScore({ relevance: 9, novelty: null, applicability: null, evidence: null, reproducibility: null, community: 9 }, scoring).rankable).toBe(false);
    // Weights sum to 105. Known weight 60 is below 60% (63): the stricter reading (see status conflict note).
    expect(computeScore({ relevance: 9, novelty: null, applicability: 9, evidence: null, reproducibility: null, community: 9 }, scoring).rankable).toBe(false);
    expect(computeScore({ relevance: 9, novelty: null, applicability: 9, evidence: null, reproducibility: 9, community: null }, scoring).rankable).toBe(true);
  });
  it('rejects out-of-range components', () => {
    expect(() => computeScore({ ...all(5), novelty: 11 }, scoring)).toThrow(RangeError);
    expect(() => computeScore({ ...all(5), novelty: 2.5 }, scoring)).toThrow(RangeError);
  });
  it('bands and confidence', () => {
    expect(band(80, scoring.thresholds)).toBe('deep_dive_candidate');
    expect(band(65, scoring.thresholds)).toBe('daily_candidate');
    expect(band(null, scoring.thresholds)).toBe('unrankable');
    expect(scoreConfidence('high', { ...all(9), evidence: null }, true)).toBe('low');
    expect(scoreConfidence('high', { ...all(9), evidence: 4 }, true)).toBe('medium');
    expect(scoreConfidence('high', all(9), false)).toBe('low');
  });
  it('derives community interest only from a measured signal', () => {
    expect(communityScore({})).toBeNull();
    expect(communityScore({ upvotes: 0 })).toBe(0);
    expect(communityScore({ upvotes: 100 })).toBe(10);
    expect(communityScore({ upvotes: 'many' })).toBeNull();
  });
});

describe('schedule slots in Europe/Prague', () => {
  const tz = 'Europe/Prague';
  it('maps 07:00 local to UTC in winter and summer', () => {
    expect(dailySlot('07:00', tz, { date: '2026-12-20' })).toEqual({ date: '2026-12-20', at: '2026-12-20T06:00:00.000Z', previous: '2026-12-19T06:00:00.000Z' });
    expect(dailySlot('07:00', tz, { date: '2026-07-01' }).at).toBe('2026-07-01T05:00:00.000Z');
  });
  it('handles the DST transitions (23h and 25h intervals)', () => {
    const spring = dailySlot('07:00', tz, { date: '2026-03-29' });
    expect(spring).toMatchObject({ at: '2026-03-29T05:00:00.000Z', previous: '2026-03-28T06:00:00.000Z' });
    const autumn = dailySlot('07:00', tz, { date: '2026-10-25' });
    expect(autumn).toMatchObject({ at: '2026-10-25T06:00:00.000Z', previous: '2026-10-24T05:00:00.000Z' });
  });
  it('resolves non-existent and ambiguous local times', () => {
    expect(zonedTimeToUtc(2026, 3, 29, 2, 30, tz).toISOString()).toBe('2026-03-29T01:00:00.000Z'); // gap -> 03:00 CEST
    expect(zonedTimeToUtc(2026, 10, 25, 2, 30, tz).toISOString()).toBe('2026-10-25T00:30:00.000Z'); // overlap -> earlier
  });
  it('picks the latest slot at or before now', () => {
    expect(dailySlot('07:00', tz, { now: new Date('2026-12-20T05:59:00Z') }).date).toBe('2026-12-19');
    expect(dailySlot('07:00', tz, { now: new Date('2026-12-20T06:00:00Z') }).date).toBe('2026-12-20');
    // 00:30 on the 21st in Prague: that day's 07:00 slot has not happened yet.
    expect(dailySlot('07:00', tz, { now: new Date('2026-12-20T23:30:00Z') }).date).toBe('2026-12-20');
  });
});

describe('deterministic claim checks', () => {
  const ev = new Map([['ev1', 'On 3 suites the authors report 40% fewer flaky failures across 1,200 runs (p=0.05).']]);
  it('extracts numbers as written', () => {
    // Letter-attached tokens (v2.5, cs.AI-style ids) are names, not numeric claims.
    expect(numbersIn('3 suites, 40% fewer, 1,200 runs, v2.5')).toEqual(['3', '40', '1200']);
  });
  it('passes when every number appears in the cited evidence', () => {
    expect(deterministicClaimCheck({ text: 'The authors report 40% fewer flaky failures on 3 suites.', evidenceIds: ['ev1'] }, ev)).toBe('ok');
    expect(deterministicClaimCheck({ text: 'Across 1200 runs.', evidenceIds: ['ev1'] }, ev)).toBe('ok');
  });
  it('blocks unsupported numbers, URLs, foreign evidence and missing citations', () => {
    expect(deterministicClaimCheck({ text: 'The authors report 45% fewer failures.', evidenceIds: ['ev1'] }, ev)).toContain('45');
    expect(deterministicClaimCheck({ text: 'See https://evil.example', evidenceIds: ['ev1'] }, ev)).toContain('URL');
    expect(deterministicClaimCheck({ text: 'x', evidenceIds: ['ev9'] }, ev)).toContain('ev9');
    expect(deterministicClaimCheck({ text: 'x', evidenceIds: [] }, ev)).toContain('no evidence');
  });
});

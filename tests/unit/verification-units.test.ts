import { describe, expect, it } from 'vitest';
import { deterministicClaimCheck, quantitiesIn, unitMismatches } from '../../src/services/verification.ts';

describe('unit check for claimed figures', () => {
  it('reads number-unit pairs and ignores ordinary words', () => {
    expect(quantitiesIn('3.5 ms, 40%, 4x, 7B, 3 suites, 1,000 tokens, 12 percent')).toEqual([
      { value: '3.5', unit: 'ms' }, { value: '40', unit: '%' }, { value: '4', unit: 'x' }, { value: '7', unit: 'B' },
      { value: '3', unit: null }, { value: '1000', unit: 'tokens' }, { value: '12', unit: '%' },
    ]);
  });
  it('flags a different unit for the same number, never a missing or equivalent one', () => {
    expect(unitMismatches('Latency is 3.5 s.', 'latency of 3.5 ms')).toEqual(['3.5 s (evidence: 3.5 ms)']);
    expect(unitMismatches('a 40 percent gain', 'a 40% gain')).toEqual([]);
    expect(unitMismatches('4 times faster', '4x faster')).toEqual([]);
    expect(unitMismatches('3.5 s', 'we report 3.5 on the scale')).toEqual([]);
    expect(unitMismatches('7 billion parameters', 'a 7B model')).toEqual([]);
  });
  it('blocks the claim in the deterministic check', () => {
    expect(deterministicClaimCheck({ text: 'Training took 2 h.', evidenceIds: ['e'] }, new Map([['e', 'Training took 2 min on one GPU.']]))).toMatch(/^unit differs from cited evidence: 2 h/);
  });
});

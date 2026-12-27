import { describe, expect, it } from 'vitest';
import { trendAnalystRole, type TrendAnalystInput, type TrendAnalystOutput } from '../../src/agents/trend-analyst.ts';
import { loadPrompt } from '../../src/agents/runner.ts';
import { modelsFileSchema, settingsSchema } from '../../src/schemas/config.ts';
import { weeklySlot } from '../../src/scheduling/slots.ts';
import { distinctWorkCount, distinctWorks } from '../../src/services/trend-snapshot.ts';
import { testConfig } from '../helpers.ts';

const input = { items: [{ id: 'i1' }, { id: 'i2' }] } as unknown as TrendAnalystInput;
const theme = (over: Partial<TrendAnalystOutput['themes'][number]> = {}): TrendAnalystOutput['themes'][number] => ({
  id: 't1', title: 'A theme', hypothesis: 'h', observations: [{ id: 'o1', stance: 'supports', kind: 'source_fact', text: 'x', itemIds: ['i1'] }],
  evidenceStrength: 'weak', maturity: 'unknown', maturityBasis: null, implication: 'm', watchNext: [], changeFromPrevious: 'unknown', ...over,
});
const output = (over: Partial<TrendAnalystOutput> = {}): TrendAnalystOutput => ({ status: 'ok', themes: [theme()], changes: [], learningPriorities: [], suggestedReads: [], missingEvidence: [], ...over });

describe('Trend Analyst contract', () => {
  it('rejects unknown item ids, duplicate ids, unknown theme references and an empty ok answer', () => {
    expect(trendAnalystRole.validate(output(), input)).toEqual([]);
    expect(trendAnalystRole.validate(output({ themes: [theme({ observations: [{ id: 'o1', stance: 'supports', kind: 'source_fact', text: 'x', itemIds: ['i9'] }] })] }), input)).toContain('o1: unknown item id i9');
    expect(trendAnalystRole.validate(output({ themes: [theme(), theme()] }), input).join(';')).toContain('duplicate theme id t1');
    expect(trendAnalystRole.validate(output({ changes: [{ id: 'g1', kind: 'release', text: 'x', itemIds: ['i7'] }] }), input)).toContain('g1: unknown item id i7');
    expect(trendAnalystRole.validate(output({ learningPriorities: [{ text: 'x', themeIds: ['t4'] }] }), input)).toContain('learning priority cites unknown theme t4');
    expect(trendAnalystRole.validate(output({ suggestedReads: [{ itemId: 'i1', reason: 'r' }, { itemId: 'i1', reason: 'r' }] }), input)).toContain('suggested read i1 listed twice');
    expect(trendAnalystRole.validate(output({ themes: [] }), input)).toContain('status ok needs at least one theme (use insufficient_evidence otherwise)');
  });
  it('numbers observations within each theme (v2): o1 in two themes is fine, twice in one theme is not', () => {
    const obs = (id: string) => ({ id, stance: 'supports' as const, kind: 'source_fact' as const, text: 'x', itemIds: ['i1'] });
    expect(trendAnalystRole.validate(output({ themes: [theme({ observations: [obs('o1'), obs('o2')] }), theme({ id: 't2', observations: [obs('o1')] })] }), input)).toEqual([]);
    expect(trendAnalystRole.validate(output({ themes: [theme({ observations: [obs('o1'), obs('o1')] })] }), input)).toContain('t1: duplicate observation id o1');
  });
  it('schema caps themes at 5 and observations at 3, and only allows the spec maturity labels', () => {
    const s = trendAnalystRole.output;
    expect(s.safeParse(output({ themes: [1, 2, 3, 4, 5, 6].map((i) => theme({ id: `t${String(i)}` })) })).success).toBe(false);
    const four = [1, 2, 3, 4].map((i) => ({ id: `o${String(i)}`, stance: 'supports' as const, kind: 'source_fact' as const, text: 'x', itemIds: ['i1'] }));
    expect(s.safeParse(output({ themes: [theme({ observations: four })] })).success).toBe(false);
    expect(s.safeParse(output({ themes: [theme({ maturity: 'mainstream' as never })] })).success).toBe(false);
  });
  it('has a versioned prompt with the required sections', () => {
    const p = loadPrompt(trendAnalystRole.promptFile);
    expect(p.version).toBe('trend-analyst-v2');
    for (const section of ['## Purpose', '## Allowed input', '## Prohibited', '## Tool policy', '## Output contract', '## Uncertainty', '## Limits', '## Example: success', '## Example: insufficient evidence']) expect(p.text).toContain(section);
  });
});

describe('Saturday configuration', () => {
  it('rejects role caps that cannot fit the Saturday output budget', () => {
    const settings = structuredClone(testConfig().settings);
    expect(settingsSchema.safeParse(settings).success).toBe(true);
    settings.roles['trend-analyst'].maxOutputTokensPerCall = 6000;
    settings.weeklyIntelligence.factCheckerMaxOutputTokens = 4000; // 2 x 1500 + 6000 + 4000 > 12000
    const r = settingsSchema.safeParse(settings);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain('Saturday role output limits');
  });
  it('allows at most 15 Scout batches on Saturday, and only if they fit the output cap', () => {
    const settings = structuredClone(testConfig().settings);
    expect(settings.weeklyIntelligence.maxScoutBatches).toBe(15);
    settings.weeklyIntelligence.maxScoutBatches = 16;
    expect(settingsSchema.safeParse(settings).success).toBe(false);
    const tight = structuredClone(testConfig().settings);
    tight.budget.workflows['weekly-intelligence'].maxOutputTokens = 12_000;
    expect(settingsSchema.safeParse(tight).success).toBe(false);
  });
  it('accepts a per-workflow model override for the Saturday run and checks its pricing', () => {
    const models = testConfig().models;
    if (models === null) return;
    const withOverride = { ...models, workflowRoles: { ...models.workflowRoles, 'weekly-intelligence': { 'trend-analyst': { model: 'no-such-model', reasoningEffort: null } } } };
    expect(modelsFileSchema.safeParse(withOverride).success).toBe(false);
  });
  it('places the Saturday window from the previous Saturday slot to this one, across DST-free December', () => {
    const slot = weeklySlot('08:00', 'saturday', 'Europe/Prague', { date: '2026-12-26' }, 7);
    expect(slot).toEqual({ date: '2026-12-26', at: '2026-12-26T07:00:00.000Z', previous: '2026-12-19T07:00:00.000Z' });
    expect(() => weeklySlot('08:00', 'saturday', 'Europe/Prague', { date: '2026-12-25' }, 7)).toThrow(/not a saturday/);
  });
});

describe('distinct works', () => {
  const item = (id: string) => ({ itemId: id, versionId: `v${id}`, type: 'paper', discoveredAt: '2026-12-20T00:00:00.000Z', relevant: true, topics: [], sourceIds: [], sightingsInWindow: 1 });
  const start = '2026-12-19T07:00:00.000Z';
  it('counts transitive possible duplicates once and removes reposts of earlier items', () => {
    const pairs = [
      { a: 'a', b: 'b', aDiscoveredAt: '2026-12-20T00:00:00.000Z', bDiscoveredAt: '2026-12-20T00:00:00.000Z' },
      { a: 'b', b: 'c', aDiscoveredAt: '2026-12-20T00:00:00.000Z', bDiscoveredAt: '2026-12-20T00:00:00.000Z' },
      { a: 'd', b: 'old', aDiscoveredAt: '2026-12-21T00:00:00.000Z', bDiscoveredAt: '2026-12-01T00:00:00.000Z' },
    ];
    const r = distinctWorks(['a', 'b', 'c', 'd', 'e'].map(item), pairs, start);
    expect(r.works).toHaveLength(2); // {a, b, c} and {e}
    expect(r.merged).toBe(2);
    expect(r.reposts).toBe(1);
    expect(distinctWorkCount(['a', 'c'], pairs)).toBe(1);
    expect(distinctWorkCount(['a', 'e'], pairs)).toBe(2);
  });
});

import { describe, expect, it } from 'vitest';
import { createLogger, redact } from '../../src/observability/logger.ts';
import { budgetSchema, sourceSchema, topicsFileSchema } from '../../src/schemas/config.ts';
import { matchesTerm, pickExploration, prefilter, shortlist, type ShortlistInput } from '../../src/services/prefilter.ts';
import { collectionWindow, sourceEligibility } from '../../src/services/collect.ts';
import { testConfig } from '../helpers.ts';

const config = testConfig();

describe('prefilter', () => {
  it('matches whole terms (with plurals) and ranks by topic priority', () => {
    // "Benchmarking" counts for llm-evaluation in the title (title-only keyword), not in the abstract.
    const result = prefilter('Benchmarking tool calling for LLM agents', 'We test function calling.', config.topics);
    expect(result.status).toBe('candidate');
    const ids = result.topics.map((t) => t.topicId);
    expect(ids).toEqual(expect.arrayContaining(['agentic-ai', 'tool-calling-mcp', 'llm-evaluation']));
    // Ranked by configured priority, then weight (independent of how topics.json is tuned).
    const rank = { critical: 3, high: 2, medium: 1, low: 0 } as const;
    const byId = new Map(config.topics.topics.map((t) => [t.id, t]));
    const keys = ids.map((id) => { const t = byId.get(id); return t === undefined ? [-1, 0] : [rank[t.priority], t.weight]; });
    for (let i = 1; i < keys.length; i++) {
      const [pr = 0, pw = 0] = keys[i - 1] ?? [];
      const [r = 0, w = 0] = keys[i] ?? [];
      expect(pr > r || (pr === r && pw >= w)).toBe(true);
    }
    expect(matchesTerm('drag and drop', 'rag')).toBe(false);
    expect(matchesTerm('RAG pipelines', 'rag')).toBe(true);
  });

  it('counts title-only keywords only in the title and only with the required context', () => {
    const topics = topicsFileSchema.parse({ schemaVersion: 1, globalExclusions: [], topics: [
      { id: 'llm-evaluation', label: 'e', priority: 'critical', weight: 1, keywords: ['llm judge'], titleKeywords: { terms: ['benchmark'], requireAny: ['llm', 'agent'] } },
    ] });
    expect(prefilter('A benchmark for web agents', 'We test agents.', topics)).toMatchObject({ status: 'candidate', topics: [{ topicId: 'llm-evaluation', matchedTerms: ['title:benchmark'] }] });
    // In the abstract only, the same word does not count.
    expect(prefilter('Web agents in practice', 'We benchmark agents.', topics).status).toBe('filtered_out');
    // In the title but without the required context, it does not count either.
    expect(prefilter('A benchmark for protein folding', 'We fold proteins.', topics).status).toBe('filtered_out');
  });

  it('drops candidates below the minimum prefilter score, keeping the matched topics for audit', () => {
    const topics = topicsFileSchema.parse({ schemaVersion: 1, globalExclusions: [], minCandidateScore: 0.6, topics: [
      { id: 'hi', label: 'h', priority: 'high', weight: 0.8, keywords: ['agentic'] },
      { id: 'med', label: 'm', priority: 'medium', weight: 0.5, keywords: ['multimodal llm'] },
      { id: 'med2', label: 'm2', priority: 'medium', weight: 0.5, keywords: ['model serving'] },
    ] });
    expect(prefilter('Agentic search', null, topics)).toMatchObject({ status: 'candidate', score: 0.6 });
    const sole = prefilter('A multimodal LLM', null, topics);
    expect(sole).toMatchObject({ status: 'filtered_out', reason: 'below_min_score:0.375<0.6', topics: [{ topicId: 'med' }] });
    // Two medium topics are still below a high/critical match.
    expect(prefilter('Model serving for a multimodal LLM', null, topics).status).toBe('filtered_out');
    expect(prefilter('Agentic model serving', null, topics)).toMatchObject({ status: 'candidate', score: 0.7 });
    // Default 0: any match passes.
    expect(prefilter('A multimodal LLM', null, topicsFileSchema.parse({ ...topics, minCandidateScore: undefined })).status).toBe('candidate');
  });

  it('applies global exclusions before topics', () => {
    expect(prefilter('LLM agents predict stock price', null, config.topics)).toMatchObject({ status: 'filtered_out', reason: 'global_exclusion:stock price' });
  });

  it('marks unmatched records for the exploration pool', () => {
    expect(prefilter('Graph coloring bounds', 'Planar lattices.', config.topics)).toMatchObject({ status: 'filtered_out', reason: 'no_topic_match' });
  });
});

describe('shortlist', () => {
  const item = (id: string, score: number, extra: Partial<ShortlistInput> = {}): ShortlistInput => ({
    versionId: id, status: 'candidate', score, sourcePriority: 1, publishedAt: '2026-12-01T00:00:00.000Z', canonicalKey: id, ...extra,
  });

  it('caps candidates, reserves exploration slots and breaks ties stably', () => {
    const items = [
      item('b', 0.8), item('a', 0.8), item('c', 0.9), item('d', 0.8, { sourcePriority: 2 }),
      item('e', 0.8, { publishedAt: '2026-12-10T00:00:00.000Z' }), item('x', 0, { status: 'exploration' }), item('z', 0, { status: 'filtered_out' }),
    ];
    const { selected, omitted } = shortlist(items, 4, 1);
    expect(selected.map((s) => s.versionId)).toEqual(['c', 'e', 'a', 'x']);
    expect(omitted).toBe(2);
  });
});

describe('pickExploration', () => {
  it('is deterministic for a salt', () => {
    const pool = ['1', '2', '3', '4', '5'].map((versionId) => ({ versionId }));
    expect(pickExploration(pool, 2, 'run_1')).toEqual(pickExploration([...pool].reverse(), 2, 'run_1'));
    expect(pickExploration(pool, 2, 'run_1')).toHaveLength(2);
  });
});

describe('config validation', () => {
  it('loads the shipped config', () => {
    expect(config.sources.length).toBeGreaterThan(0);
    expect(config.settings.budget.liveEnabled).toBe(false);
  });

  it('rejects budgets above the hard limits in ARCHITECTURE.md', () => {
    const raised = structuredClone(config.settings.budget);
    raised.workflows['daily-pulse'].capMicros = 150_001;
    expect(budgetSchema.safeParse(raised).success).toBe(false);
    const monthly = { ...structuredClone(config.settings.budget), monthlyCapMicros: 25_000_000 };
    expect(budgetSchema.safeParse(monthly).success).toBe(false);
    expect(budgetSchema.safeParse({ ...config.settings.budget, monthlyCapMicros: 1.5 }).success).toBe(false);
  });

  it('rejects feed hosts outside approvedHosts and adapter/params mismatches', () => {
    const base = config.sources.find((s) => s.id === 'simon-willison');
    expect(base).toBeDefined();
    expect(sourceSchema.safeParse({ ...base, params: { feedUrl: 'https://evil.example/feed', itemType: 'other' } }).success).toBe(false);
    expect(sourceSchema.safeParse({ ...base, adapter: 'arxiv' }).success).toBe(false);
    expect(sourceSchema.safeParse({ ...base, params: { feedUrl: null, itemType: 'other' } }).success).toBe(false);
  });
});

describe('source eligibility and windows', () => {
  const byId = (id: string) => {
    const s = config.sources.find((x) => x.id === id);
    if (s === undefined) throw new Error(id);
    return s;
  };

  it('skips unverified contracts in live mode and unavailable sources always', () => {
    expect(sourceEligibility(byId('arxiv-cs-ai'), 'live', 'daily')).toBeNull();
    // Verified 2026-12-24: both run live.
    expect(sourceEligibility(byId('hf-daily-papers'), 'live', 'daily')).toBeNull();
    expect(sourceEligibility(byId('simon-willison'), 'live', 'daily')).toBeNull();
    expect(sourceEligibility({ ...byId('hf-daily-papers'), integrationStatus: 'unverified' }, 'live', 'daily')).toContain('unverified');
    expect(sourceEligibility({ ...byId('hf-daily-papers'), integrationStatus: 'unverified' }, 'fixture', 'daily')).toBeNull();
    expect(sourceEligibility(byId('anthropic-research'), 'live', 'daily')).toBeNull();
    expect(sourceEligibility({ ...byId('openai-research'), enabled: false }, 'fixture', 'daily')).toBe('disabled in config');
    expect(sourceEligibility({ ...byId('openai-research'), integrationStatus: 'unavailable' }, 'fixture', 'daily')).toBe('integration unavailable');
    expect(sourceEligibility(byId('arxiv-cs-ai'), 'fixture', 'weekly')).toContain('not a weekly');
  });

  it('backfills on first run and overlaps from the cursor afterwards', () => {
    const now = new Date('2026-12-20T06:00:00.000Z');
    expect(collectionWindow(null, now, 'daily', config)).toEqual({ start: '2026-12-13T06:00:00.000Z', end: '2026-12-20T06:00:00.000Z' });
    expect(collectionWindow(null, now, 'weekly', config).start).toBe('2026-12-06T06:00:00.000Z');
    expect(collectionWindow('2026-12-19T06:00:00.000Z', now, 'daily', config).start).toBe('2026-12-17T06:00:00.000Z');
    // A stale cursor never widens the window beyond the backfill limit.
    expect(collectionWindow('2026-01-01T00:00:00.000Z', now, 'daily', config).start).toBe('2026-12-13T06:00:00.000Z');
  });
});

describe('logger', () => {
  it('redacts secrets and truncates large values', () => {
    const lines: string[] = [];
    const logger = createLogger({ write: (l) => lines.push(l), now: () => new Date(0) });
    logger.info('req', { headers: { Authorization: 'Bearer sk-123', accept: 'x' }, apiKey: 'sk-456', body: 'y'.repeat(2000) });
    const line = lines[0] ?? '';
    expect(line).not.toContain('sk-123');
    expect(line).not.toContain('sk-456');
    expect(line).toContain('[redacted]');
    expect(line).toContain('[truncated]');
    expect(redact({ nested: { password: 'p' } })).toEqual({ nested: { password: '[redacted]' } });
  });
});

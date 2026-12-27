import { describe, expect, it } from 'vitest';
import { compileRules, decideItem, normalizeCategory, summarizeFeed, type FeedFilterRules } from '../../src/collectors/feed-filter.ts';
import { rssParamsSchema } from '../../src/schemas/config.ts';
import type { SourceRecord } from '../../src/schemas/records.ts';

const rec = (title: string, categories: string[] = [], abstract: string | null = null): SourceRecord =>
  ({ title, abstract, categories } as unknown as SourceRecord);
const decide = (r: SourceRecord, rules: FeedFilterRules) => decideItem(r, compileRules(rules));

describe('normalizeCategory', () => {
  it.each([
    ['Research', 'research'],
    ['  Safety   &  Alignment ', 'safety and alignment'],
    ['Safety & Alignment', 'safety and alignment'],
    ['Safety and Alignment', 'safety and alignment'],
    ['R&D', 'r and d'],
    ['Multi\tLine\nName', 'multi line name'],
  ])('%j -> %j', (input, expected) => { expect(normalizeCategory(input)).toBe(expected); });
});

describe('decideItem rules', () => {
  const rules: FeedFilterRules = { includeCategories: ['Research', 'Safety and Alignment'], includeKeywords: ['agents', 'API', 'tool calling'] };

  it('1. no filters: accept everything', () => {
    expect(decide(rec('x', ['Anything']), {})).toMatchObject({ accepted: true, rule: 'no_filter' });
  });
  it('2. accepted category wins, without needing a keyword', () => {
    expect(decide(rec('Crystal structures', ['Research']), rules)).toMatchObject({ accepted: true, rule: 'category', category: 'research', keyword: null });
  });
  it('2a. category matching uses normalization', () => {
    expect(decide(rec('x', ['SAFETY & ALIGNMENT']), rules)).toMatchObject({ accepted: true, category: 'safety and alignment' });
  });
  it('2b. any one accepted category among several suffices', () => {
    expect(decide(rec('x', ['Product', 'Research']), rules).rule).toBe('category');
  });
  it('3. keyword fallback for items in other categories (title or description)', () => {
    expect(decide(rec('New API', ['Product']), rules)).toMatchObject({ accepted: true, rule: 'keyword', keyword: 'API', reason: 'accepted: keyword "API" (categories [product] not accepted)' });
    expect(decide(rec('Launch', ['Product'], 'Better tool calling'), rules)).toMatchObject({ accepted: true, keyword: 'tool calling' });
  });
  it('3a. keyword fallback for uncategorized items', () => {
    expect(decide(rec('Coding agents'), rules)).toMatchObject({ accepted: true, rule: 'keyword', uncategorized: true, reason: 'accepted: keyword "agents" (uncategorized)' });
  });
  it('3b. keywords are whole-word: no match inside other words', () => {
    expect(decide(rec('Rapid reagents', ['Product']), rules).accepted).toBe(false);
  });
  it('4. otherwise rejected, with a reason', () => {
    expect(decide(rec('Office', ['Company']), rules)).toMatchObject({ accepted: false, rule: 'no_match', reason: 'rejected: categories [company] not accepted, no keyword match' });
    expect(decide(rec('Office'), rules)).toMatchObject({ accepted: false, uncategorized: true, reason: 'rejected: uncategorized, no keyword match' });
  });
  it('categories only: non-matching items are rejected', () => {
    expect(decide(rec('Agents API', ['Product']), { includeCategories: ['Research'] })).toMatchObject({ accepted: false, reason: 'rejected: categories [product] not accepted, no keyword fallback configured' });
  });
  it('keywords only: every item is judged by keyword', () => {
    expect(decide(rec('agents', ['Research']), { includeKeywords: ['agents'] }).rule).toBe('keyword');
    expect(decide(rec('other', ['Research']), { includeKeywords: ['agents'] }).accepted).toBe(false);
  });
  it('aliases map onto canonical categories, after normalization on both sides', () => {
    const aliased: FeedFilterRules = { includeCategories: ['Research'], categoryAliases: { 'Frontier  Science': 'RESEARCH' } };
    expect(decide(rec('x', ['frontier science']), aliased)).toMatchObject({ accepted: true, category: 'research' });
  });
  it('is deterministic', () => {
    const r = rec('Coding agents API', ['Product']);
    expect(decide(r, rules)).toEqual(decide(r, rules));
  });
});

describe('summarizeFeed', () => {
  it('counts distinct categories, variants and totals', () => {
    const rules = compileRules({ includeCategories: ['Research'], includeKeywords: ['agents'] });
    const records = [rec('a', ['Research']), rec('b', ['research', 'Product']), rec('agents', ['Safety & Alignment']), rec('c', ['Safety and Alignment']), rec('agents'), rec('d')];
    const d = summarizeFeed(records, records.map((r) => decideItem(r, rules)), rules);
    expect(d).toMatchObject({ items: 6, accepted: 4, rejected: 2, uncategorized: 2, uncategorizedAccepted: 1, acceptedByCategory: 2, acceptedByKeyword: 2 });
    expect(d.categories).toEqual([
      { name: 'research', display: 'Research', variants: ['Research', 'research'], count: 2, accepted: true },
      { name: 'safety and alignment', display: 'Safety & Alignment', variants: ['Safety & Alignment', 'Safety and Alignment'], count: 2, accepted: false },
      { name: 'product', display: 'Product', variants: ['Product'], count: 1, accepted: false },
    ]);
  });
  it('counts an item once per category even if repeated', () => {
    const rules = compileRules({});
    const records = [rec('a', ['X', 'x', ' X '])];
    expect(summarizeFeed(records, records.map((r) => decideItem(r, rules)), rules).categories[0]?.count).toBe(1);
  });
});

describe('config validation for aliases', () => {
  const base = { feedUrl: 'https://example.com/feed', itemType: 'research_post' as const };
  it('rejects self-maps, chains and normalized duplicates', () => {
    expect(rssParamsSchema.safeParse({ ...base, categoryAliases: { 'A & B': 'a and b' } }).success).toBe(false);
    expect(rssParamsSchema.safeParse({ ...base, categoryAliases: { a: 'b', b: 'c' } }).success).toBe(false);
    expect(rssParamsSchema.safeParse({ ...base, categoryAliases: { 'X & Y': 'z', 'x and y': 'z' } }).success).toBe(false);
    expect(rssParamsSchema.safeParse({ ...base, categoryAliases: { a: 'z', b: 'z' } }).success).toBe(true);
  });
});

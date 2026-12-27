import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { articleKey, extractArticleMeta, extractIndexLinks, parseHumanDate, pathMatches } from '../../src/collectors/html-extract.ts';
import { isAllowed, parseRobots } from '../../src/collectors/robots.ts';

const fixture = (p: string): string => readFileSync(`tests/fixtures/html/${p}`, 'utf8');
const anthropicRules = { approvedHosts: ['www.anthropic.com', 'anthropic.com'], includePathPrefixes: ['/research/'], excludePathPrefixes: ['/research/team/'] };
const alignmentRules = { approvedHosts: ['alignment.anthropic.com'], excludePathPrefixes: [], includePathPattern: '^/\\d{4}/[^/]+/(index\\.html)?$' };

describe('parseHumanDate', () => {
  it.each([
    ['Published July 8th, 2026', '2026-07-08T00:00:00.000Z'],
    ['Dec 15, 2026', '2026-12-15T00:00:00.000Z'],
    ['8 September 2026', '2026-09-08T00:00:00.000Z'],
    ['2026-12-17', '2026-12-17T00:00:00.000Z'],
    ['2026-12-17T09:00:00Z', '2026-12-17T09:00:00.000Z'],
  ])('%s', (input, expected) => { expect(parseHumanDate(input)).toBe(expected); });
  it.each(['February 30th, 2026', 'no date here', 'December 2026'])('rejects %s', (input) => {
    expect(parseHumanDate(input)).toBeNull();
  });
});

describe('index link extraction (no CSS class dependence)', () => {
  it('finds article links by path, merges duplicates and reads card dates', () => {
    const { links } = extractIndexLinks(fixture('anthropic-research-index.html'), 'https://www.anthropic.com/research', anthropicRules);
    expect(links.map((l) => l.url)).toEqual([
      'https://www.anthropic.com/research/synthetic-agent-eval-harness',
      'https://www.anthropic.com/research/synthetic-context-budgets',
      'https://www.anthropic.com/research/synthetic-undated-note',
      'https://www.anthropic.com/research/synthetic-old-post',
    ]);
    expect(links[0]).toMatchObject({ title: '[Synthetic] Evaluating agent harnesses at scale', publishedAt: '2026-12-18T00:00:00.000Z' });
    expect(links[2]?.publishedAt).toBeNull();
  });

  it('names empty overlay links by their accessible name (aria-label), and keeps only issue paths', () => {
    const rules = { approvedHosts: ['www.deeplearning.ai'], includePathPattern: '^/the-batch/issue-\\d+/?$', excludePathPrefixes: [] };
    const { links } = extractIndexLinks(fixture('batch-index.html'), 'https://www.deeplearning.ai/the-batch', rules);
    expect(links.map((l) => [l.url, l.title])).toEqual([
      ['https://www.deeplearning.ai/the-batch/issue-901', '[Synthetic] Replay Harnesses Go Mainstream, Agents Test Agents'],
      ['https://www.deeplearning.ai/the-batch/issue-900', '[Synthetic] Small Models, Long Contexts'],
      ['https://www.deeplearning.ai/the-batch/issue-899', '[Synthetic] Evaluation Debt'],
    ]);
  });

  it('excludes team pages, nav links and off-site hosts', () => {
    const { links } = extractIndexLinks(fixture('anthropic-research-index.html'), 'https://www.anthropic.com/research', anthropicRules);
    expect(links.some((l) => l.url.includes('/team/') || l.url.includes('elsewhere'))).toBe(false);
  });

  it('resolves relative links and folds index.html (static blog)', () => {
    const { links } = extractIndexLinks(fixture('alignment-index.html'), 'https://alignment.anthropic.com/', alignmentRules);
    expect(links.map((l) => [l.url, l.publishedAt])).toEqual([
      ['https://alignment.anthropic.com/2026/synthetic-monitor-evals/', '2026-12-17T00:00:00.000Z'],
      ['https://alignment.anthropic.com/2026/synthetic-sabotage/', '2026-11-03T00:00:00.000Z'],
      ['https://alignment.anthropic.com/2025/synthetic-old/', '2025-03-01T00:00:00.000Z'],
    ]);
  });

  it('finds nothing on a redesigned page (the health check turns this into structure_changed)', () => {
    expect(extractIndexLinks(fixture('anthropic-research-index-redesigned.html'), 'https://www.anthropic.com/research', anthropicRules).links).toEqual([]);
  });

  it('path rules', () => {
    expect(pathMatches('/research/', anthropicRules)).toBe(false); // the index itself
    expect(pathMatches('/research/x', anthropicRules)).toBe(true);
    expect(articleKey(new URL('https://A.example/2026/x/index.html?q=1#f'))).toBe('https://a.example/2026/x/');
  });
});

describe('article metadata', () => {
  it('prefers OpenGraph and article:published_time', () => {
    const meta = extractArticleMeta(fixture('anthropic-article-harness.html'), 'https://www.anthropic.com/research/synthetic-agent-eval-harness', anthropicRules.approvedHosts);
    expect(meta).toMatchObject({
      title: '[Synthetic] Evaluating agent harnesses at scale',
      publishedAt: '2026-12-18T00:00:00.000Z',
      modifiedAt: '2026-12-19T10:00:00.000Z',
      canonicalUrl: 'https://www.anthropic.com/research/synthetic-agent-eval-harness',
      authors: ['Fixture Lab'],
    });
  });

  it('falls back to JSON-LD and ignores an off-site canonical', () => {
    const meta = extractArticleMeta(fixture('anthropic-article-context.html'), 'https://www.anthropic.com/research/synthetic-context-budgets', anthropicRules.approvedHosts);
    expect(meta).toMatchObject({ title: '[Synthetic] Context budgets for long-running agents', publishedAt: '2026-12-16T09:00:00.000Z', canonicalUrl: null, authors: ['Fixture Researcher'] });
  });

  it('strips the site suffix from <title> and reports missing dates as null', () => {
    const meta = extractArticleMeta(fixture('anthropic-article-undated.html'), 'https://www.anthropic.com/research/x', anthropicRules.approvedHosts);
    expect(meta.title).toBe('[Synthetic] An undated research note');
    expect(meta.publishedAt).toBeNull();
  });

  it('returns no title for a template that lost its metadata', () => {
    expect(extractArticleMeta(fixture('article-broken-template.html'), 'https://www.anthropic.com/research/x', anthropicRules.approvedHosts).title).toBeNull();
  });
});

describe('robots.txt', () => {
  it('uses our own group when present, else *', () => {
    const rules = parseRobots(fixture('robots-disallow-us.txt'));
    expect(isAllowed(rules, '/research/x')).toBe(false);
    expect(isAllowed(rules, '/news')).toBe(true);
    expect(isAllowed(parseRobots(fixture('robots-allow.txt')), '/research/x')).toBe(true);
  });

  it('applies longest match, Allow on ties, wildcards and $', () => {
    const rules = parseRobots('User-agent: *\nDisallow: /private\nAllow: /private/ok\nDisallow: /*.pdf$\n');
    expect(isAllowed(rules, '/private/x')).toBe(false);
    expect(isAllowed(rules, '/private/ok/y')).toBe(true);
    expect(isAllowed(rules, '/a/b.pdf')).toBe(false);
    expect(isAllowed(rules, '/a/b.pdf?x=1')).toBe(true);
  });

  it('treats a missing file as allow-all and an unreachable one as disallow-all', () => {
    expect(isAllowed({ mode: 'full', rules: [] }, '/x')).toBe(true);
    expect(isAllowed({ mode: 'none', rules: [] }, '/x')).toBe(false);
  });

  it('ignores comments-only files (content-signal notices)', () => {
    expect(isAllowed(parseRobots('# ai-train: no\n# search: yes\n'), '/anything')).toBe(true);
  });
});

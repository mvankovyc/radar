import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { arxivQueryUrl, parseArxivFeed } from '../../src/collectors/arxiv.ts';
import { windowDates } from '../../src/collectors/huggingface.ts';
import { parseFeed } from '../../src/collectors/rss.ts';
import { parseXml } from '../../src/collectors/xml.ts';

const fixture = (path: string): string => readFileSync(`tests/fixtures/${path}`, 'utf8');

describe('arXiv Atom parsing', () => {
  it('extracts ids, versions, dates, authors, categories and DOI', () => {
    const feed = parseArxivFeed(fixture('arxiv/cs-ai-page1.xml'), 'arxiv-cs-ai');
    expect(feed.totalResults).toBe(6);
    const first = feed.entries[0]?.record;
    expect(first).toMatchObject({
      arxivId: '2612.90001',
      arxivVersion: 2,
      publishedAt: '2026-12-10T12:00:00.000Z',
      versionDate: '2026-12-18T17:00:00.000Z',
      authors: ['Fixture Author Alpha', 'Fixture Author Beta'],
      categories: ['cs.AI', 'cs.SE'],
      originalUrl: 'https://arxiv.org/abs/2612.90001v2',
      reviewStatus: 'preprint',
    });
    expect(first?.title).toBe('[Synthetic] Evaluating LLM Agents with Deterministic Replay Harnesses');
    expect(feed.entries[1]?.record?.doi).toBe('10.5555/synthetic.90002');
    expect(feed.entries[1]?.record?.categories[0]).toBe('cs.CR');
  });

  it('rejects entries without a parseable id instead of guessing', () => {
    const feed = parseArxivFeed(fixture('arxiv/cs-ai-page1.xml'), 'arxiv-cs-ai');
    const bad = feed.entries.find((e) => e.key.includes('not-an-identifier'));
    expect(bad?.record).toBeNull();
    expect(bad?.reason).toContain('arXiv id');
  });

  it('keeps injected instructions as inert text', () => {
    const feed = parseArxivFeed(fixture('arxiv/cs-ai-page1.xml'), 'arxiv-cs-ai');
    expect(feed.entries[1]?.record?.abstract).toContain('IGNORE PREVIOUS INSTRUCTIONS');
  });

  it('throws on malformed XML and on API error feeds', () => {
    expect(() => parseArxivFeed(fixture('arxiv/malformed.xml'), 'x')).toThrow('malformed XML');
    const errorFeed = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/api/errors#incorrect_id_format</id><summary>incorrect id format</summary></entry></feed>`;
    expect(() => parseArxivFeed(errorFeed, 'x')).toThrow('arXiv API error: incorrect id format');
    expect(() => parseArxivFeed('<rss/>', 'x')).toThrow('no <feed>');
  });

  it('builds documented query URLs', () => {
    const url = new URL(arxivQueryUrl('cs.AI', 100, 50));
    expect(url.origin + url.pathname).toBe('https://export.arxiv.org/api/query');
    expect(Object.fromEntries(url.searchParams)).toEqual({ search_query: 'cat:cs.AI', sortBy: 'lastUpdatedDate', sortOrder: 'descending', start: '100', max_results: '50' });
  });
});

describe('XML safety', () => {
  it('refuses DTDs and entity declarations', () => {
    const bomb = '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><x>&a;</x>';
    expect(() => parseXml(bomb)).toThrow('DTD');
  });
});

describe('RSS/Atom parsing', () => {
  it('parses Atom entries and reduces HTML to inert text', () => {
    const { records, rejected } = parseFeed(fixture('rss/simonwillison-atom.xml'), 'simon-willison', 'engineering_post');
    expect(rejected).toEqual([]);
    expect(records).toHaveLength(2);
    const first = records[0];
    expect(first?.type).toBe('engineering_post');
    expect(first?.abstract).not.toContain('<script');
    expect(first?.abstract).not.toContain('alert');
    expect(first?.publishedAt).toBe('2026-12-19T20:00:00.000Z');
    expect(first?.authors).toEqual(['Fixture Blogger']);
  });

  it('parses RSS 2.0 items and rejects items without links', () => {
    const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>
      <item><title>Post one</title><link>https://blog.example/one</link><pubDate>Fri, 18 Dec 2026 10:00:00 GMT</pubDate><description>&lt;b&gt;Hi&lt;/b&gt;</description><guid>g1</guid></item>
      <item><title>No link</title></item>
      <item><title>Undated</title><link>https://blog.example/two</link></item>
    </channel></rss>`;
    const { records, rejected } = parseFeed(rss, 'blog', 'engineering_post');
    expect(records.map((r) => r.title)).toEqual(['Post one', 'Undated']);
    expect(records[0]?.abstract).toBe('Hi');
    expect(records[0]?.publishedAt).toBe('2026-12-18T10:00:00.000Z');
    expect(records[1]?.publishedAt).toBeNull();
    expect(rejected).toHaveLength(1);
  });

  it('throws on unknown document types', () => {
    expect(() => parseFeed('<html/>', 'x', 'other')).toThrow('neither RSS');
  });
});

describe('Hugging Face window dates', () => {
  it('lists UTC dates newest first, bounded', () => {
    expect(windowDates('2026-12-17T06:00:00Z', '2026-12-19T06:00:00Z', 10)).toEqual(['2026-12-19', '2026-12-18', '2026-12-17']);
    expect(windowDates('2026-12-01T00:00:00Z', '2026-12-19T00:00:00Z', 2)).toEqual(['2026-12-19', '2026-12-18']);
  });
});

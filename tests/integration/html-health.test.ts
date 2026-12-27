import { describe, expect, it } from 'vitest';
import { count, defaultManifest, harness, withRoutes } from '../helpers.ts';

const html = { 'content-type': 'text/html' };
const anthropicOnly = { sourceIds: ['anthropic-research'] };

describe('HTML adapter', () => {
  it('collects new articles as research_post with article-page metadata and provenance', async () => {
    const h = harness();
    const summary = await h.collect(anthropicOnly);
    const cov = summary.coverage[0];
    expect(cov).toMatchObject({ status: 'ok', newItems: 3, cursorAdvanced: true });
    expect(cov?.health?.status).toBe('healthy');

    const rows = h.db.prepare(`SELECT type, canonical_url, title, published_at FROM research_items ORDER BY canonical_url`).all();
    expect(rows).toEqual([
      { type: 'research_post', canonical_url: 'https://anthropic.com/research/synthetic-agent-eval-harness', title: '[Synthetic] Evaluating agent harnesses at scale', published_at: '2026-12-18T00:00:00.000Z' },
      { type: 'research_post', canonical_url: 'https://anthropic.com/research/synthetic-context-budgets', title: '[Synthetic] Context budgets for long-running agents', published_at: '2026-12-16T09:00:00.000Z' },
      { type: 'research_post', canonical_url: 'https://anthropic.com/research/synthetic-undated-note', title: '[Synthetic] An undated research note', published_at: null },
    ]);
    // Old post: known from the index date, never fetched, not persisted.
    expect(h.requests.some((u) => u.endsWith('synthetic-old-post'))).toBe(false);
    expect(h.db.prepare(`SELECT state FROM source_index_links WHERE url LIKE '%synthetic-old-post'`).get()).toMatchObject({ state: 'out_of_window' });
    // Injected text in the page is stored as inert data at most, never acted upon.
    expect(h.llm.calls).toHaveLength(0);
  });

  it('fetches each article page once; a rerun is healthy-but-empty', async () => {
    const h = harness();
    await h.collect(anthropicOnly);
    const firstRequests = h.requests.length;
    const second = await h.collect(anthropicOnly);
    const newRequests = h.requests.slice(firstRequests);
    expect(newRequests.filter((u) => u.includes('/research/synthetic-'))).toEqual([]);
    expect(second.coverage[0]?.health?.status).toBe('empty');
    expect(second.coverage[0]?.health?.message).toContain('nothing new');
    expect(count(h.db, 'SELECT COUNT(*) AS n FROM research_items')).toBe(3);
  });

  it('defers links beyond maxDetailFetches and reports truncation', async () => {
    const config = (await import('../helpers.ts')).testConfig();
    const src = config.sources.find((s) => s.id === 'anthropic-research');
    if (src === undefined || !('indexUrl' in src.params)) throw new Error('config');
    src.params.maxDetailFetches = 1;
    const h = harness({ config });
    const summary = await h.collect(anthropicOnly);
    expect(summary.coverage[0]).toMatchObject({ newItems: 1, truncated: true });
    expect(summary.coverage[0]?.health?.status).toBe('degraded');
    expect(count(h.db, `SELECT COUNT(*) AS n FROM source_index_links WHERE state = 'pending'`)).toBe(2);
    // Next run picks up the deferred links.
    const next = await h.collect(anthropicOnly);
    expect(next.coverage[0]?.newItems).toBe(1);
  });

  it('reads dates from the static index when article pages have none (alignment blog)', async () => {
    const h = harness();
    const summary = await h.collect({ sourceIds: ['anthropic-alignment'] });
    expect(summary.coverage[0]).toMatchObject({ status: 'ok', newItems: 1 });
    expect(h.db.prepare('SELECT published_at, type FROM research_items').get()).toMatchObject({ published_at: '2026-12-17T00:00:00.000Z', type: 'research_post' });
    // robots.txt 404 means no restrictions (RFC 9309).
    expect(summary.coverage[0]?.health?.status).toBe('healthy');
  });
});

describe('health check: empty success vs structure change', () => {
  it('a normal page with nothing new is EMPTY, a redesigned page is STRUCTURE_CHANGED', async () => {
    const emptyOk = harness({ manifest: withRoutes(defaultManifest(), [{ host: 'www.anthropic.com', path: '/research', query: {}, status: 200, headers: html, file: 'html/anthropic-research-index-empty-ok.html' }]) });
    const ok = await emptyOk.collect(anthropicOnly);
    expect(ok.coverage[0]?.health?.status).toBe('empty');
    expect(ok.coverage[0]).toMatchObject({ status: 'ok', cursorAdvanced: true });
    expect(ok.status).toBe('success');

    const redesigned = harness({ manifest: withRoutes(defaultManifest(), [{ host: 'www.anthropic.com', path: '/research', query: {}, status: 200, headers: html, file: 'html/anthropic-research-index-redesigned.html' }]) });
    const broken = await redesigned.collect(anthropicOnly);
    const cov = broken.coverage[0];
    expect(cov?.health?.status).toBe('structure_changed');
    expect(cov?.health?.message).toContain('expected at least 3');
    expect(cov).toMatchObject({ status: 'failed', cursorAdvanced: false });
    expect(broken.status).toBe('failed');
    expect(redesigned.db.prepare(`SELECT status, message FROM source_health WHERE source_id = 'anthropic-research'`).get()).toMatchObject({ status: 'structure_changed' });
  });

  it('counts links titled by their own article page when index cards carry no title (LangChain-style)', async () => {
    const h = harness();
    const summary = await h.collect({ sourceIds: ['langchain-blog'] });
    expect(summary.coverage[0]).toMatchObject({ status: 'ok', newItems: 3 });
    expect(summary.coverage[0]?.health?.status).toBe('healthy');
    // Older posts are dated by their article page and kept out of the window, not stored.
    expect(count(h.db, `SELECT COUNT(*) AS n FROM source_index_links WHERE url LIKE '%synthetic-older%' AND state = 'out_of_window'`)).toBe(2);
    expect(h.db.prepare(`SELECT title, published_at FROM research_items WHERE canonical_url LIKE '%synthetic-agent-trajectories'`).get())
      .toMatchObject({ title: '[Synthetic] Evaluating agent trajectories', published_at: '2026-12-18T16:00:00.000Z' });
  });

  it('still flags a broken article template when index cards carry no title', async () => {
    const manifest = withRoutes(defaultManifest(), ['synthetic-agent-trajectories', 'synthetic-persistent-agents', 'synthetic-newsletter', 'synthetic-older-eval-post', 'synthetic-older-case-study'].map((slug) => ({
      host: 'www.langchain.com', path: `/blog/${slug}`, query: {}, status: 200, headers: html, file: 'html/article-broken-template.html',
    })));
    const h = harness({ manifest });
    const summary = await h.collect({ sourceIds: ['langchain-blog'] });
    expect(summary.coverage[0]?.health?.status).toBe('structure_changed');
    expect(count(h.db, 'SELECT COUNT(*) AS n FROM research_items')).toBe(0);
  });

  it('flags a broken article template even though links are still found', async () => {
    const manifest = withRoutes(defaultManifest(), ['synthetic-agent-eval-harness', 'synthetic-context-budgets', 'synthetic-undated-note'].map((slug) => ({
      host: 'www.anthropic.com', path: `/research/${slug}`, query: {}, status: 200, headers: html, file: 'html/article-broken-template.html',
    })));
    const h = harness({ manifest });
    const summary = await h.collect(anthropicOnly);
    expect(summary.coverage[0]?.health?.status).toBe('structure_changed');
    expect(summary.coverage[0]?.health?.message).toContain('article template');
    expect(count(h.db, 'SELECT COUNT(*) AS n FROM research_items')).toBe(0);
  });

  it('degrades when the link count collapses against the source baseline', async () => {
    const config = (await import('../helpers.ts')).testConfig();
    const src = config.sources.find((s) => s.id === 'anthropic-research');
    if (src === undefined || !('indexUrl' in src.params)) throw new Error('config');
    src.params.minIndexLinks = 1; // above the hard floor, so only the baseline can catch it
    const h = harness({ config });
    for (let i = 0; i < 3; i++) await h.collect(anthropicOnly); // baseline: 4 links per run
    const thin = harness({
      db: h.db, config,
      manifest: withRoutes(defaultManifest(), [{ host: 'www.anthropic.com', path: '/research', query: {}, status: 200, headers: html, file: 'html/anthropic-research-index-thin.html' }]),
    });
    const summary = await thin.collect(anthropicOnly);
    expect(summary.coverage[0]?.health?.status).toBe('degraded');
    expect(summary.coverage[0]?.health?.message).toContain('usual 4');
  });

  it('reports BLOCKED when robots.txt disallows us, without fetching the index', async () => {
    const h = harness({ manifest: withRoutes(defaultManifest(), [{ host: 'www.anthropic.com', path: '/robots.txt', query: {}, status: 200, headers: { 'content-type': 'text/plain' }, file: 'html/robots-disallow-us.txt' }]) });
    const summary = await h.collect(anthropicOnly);
    expect(summary.coverage[0]?.health?.status).toBe('blocked');
    expect(h.requests.some((u) => u === 'https://www.anthropic.com/research')).toBe(false);
  });

  it('reports FETCH_FAILED for server errors, distinct from structure problems', async () => {
    const h = harness({ manifest: withRoutes(defaultManifest(), [{ host: 'www.anthropic.com', path: '/research', query: {}, status: 503, headers: {}, file: null }]) });
    const summary = await h.collect(anthropicOnly);
    expect(summary.coverage[0]?.health?.status).toBe('fetch_failed');
  });

  it('treats an unreachable robots.txt as disallow-all (RFC 9309)', async () => {
    const h = harness({ manifest: withRoutes(defaultManifest(), [{ host: 'www.anthropic.com', path: '/robots.txt', query: {}, status: 500, headers: {}, file: null }]) });
    const summary = await h.collect(anthropicOnly);
    expect(summary.coverage[0]?.health?.status).toBe('blocked');
  });

  it('health-only mode records health but stores no records, links or cursors', async () => {
    const h = harness();
    const summary = await h.collect({ ...anthropicOnly, healthOnly: true });
    expect(summary.coverage[0]?.health?.status).toBe('healthy');
    expect(count(h.db, 'SELECT COUNT(*) AS n FROM research_items')).toBe(0);
    expect(count(h.db, 'SELECT COUNT(*) AS n FROM source_index_links')).toBe(0);
    expect(h.db.prepare(`SELECT cursor FROM sources WHERE id = 'anthropic-research'`).get()).toMatchObject({ cursor: null });
    expect(count(h.db, `SELECT COUNT(*) AS n FROM source_health WHERE source_id = 'anthropic-research'`)).toBe(1);
  });
});

describe('RSS relevance filter and category monitoring (OpenAI)', () => {
  const openaiOnly = { sourceIds: ['openai-research'] };
  const xml = { 'content-type': 'text/xml' };
  const feedRoute = (file: string) => ({ host: 'openai.com', path: '/news/rss.xml', query: {}, status: 200, headers: xml, file });
  const openaiConfig = async (patch: (p: Record<string, unknown>) => void) => {
    const config = (await import('../helpers.ts')).testConfig();
    const src = config.sources.find((s) => s.id === 'openai-research');
    if (src === undefined || !('feedUrl' in src.params)) throw new Error('config');
    patch(src.params);
    return { config, src };
  };
  const decisions = (h: ReturnType<typeof harness>) =>
    h.db.prepare('SELECT title, outcome, rule, reason FROM feed_item_decisions ORDER BY published_at DESC').all();

  it('accepts by category, falls back to keywords (including uncategorized items), records a reason per item', async () => {
    const h = harness();
    const summary = await h.collect(openaiOnly);
    expect(summary.coverage[0]).toMatchObject({ status: 'ok', newItems: 5 });
    expect(decisions(h)).toEqual([
      { title: '[Synthetic] A product launch', outcome: 'rejected', rule: 'no_match', reason: 'rejected: categories [product] not accepted, no keyword match' },
      { title: '[Synthetic] Building with the Responses API', outcome: 'accepted', rule: 'keyword', reason: 'accepted: keyword "API" (categories [product] not accepted)' },
      { title: '[Synthetic] A podcast episode', outcome: 'rejected', rule: 'no_match', reason: 'rejected: categories [podcast] not accepted, no keyword match' },
      { title: '[Synthetic] Measuring oversight of coding agents', outcome: 'accepted', rule: 'category', reason: 'accepted: category "research"' },
      { title: '[Synthetic] Reconstructing crystal structures with AI', outcome: 'accepted', rule: 'category', reason: 'accepted: category "research"' },
      { title: '[Synthetic] Notes from a team', outcome: 'accepted', rule: 'keyword', reason: 'accepted: keyword "agents" (uncategorized)' },
      { title: '[Synthetic] Office opening', outcome: 'rejected', rule: 'no_match', reason: 'rejected: uncategorized, no keyword match' },
      { title: '[Synthetic] Monitoring chain of thought', outcome: 'accepted', rule: 'category', reason: 'accepted: category "safety and alignment"' },
    ]);
  });

  it('reports distinct categories with counts and accepted/rejected/uncategorized totals for the whole feed', async () => {
    const summary = await harness().collect(openaiOnly);
    const feed = summary.coverage[0]?.health?.metrics.feed;
    expect(feed).toMatchObject({ items: 9, accepted: 6, rejected: 3, uncategorized: 2, uncategorizedAccepted: 1, acceptedByCategory: 4, acceptedByKeyword: 2 });
    expect(feed?.categories.map((c) => [c.name, c.count, c.accepted])).toEqual([
      ['research', 3, true],
      ['product', 2, false],
      ['podcast', 1, false],
      ['safety and alignment', 1, true],
    ]);
  });

  it('applies maxItems after relevance filtering, keeping the newest relevant items', async () => {
    const { config, src } = await openaiConfig(() => undefined);
    src.maxItems = 2;
    const h = harness({ config });
    const summary = await h.collect(openaiOnly);
    expect(summary.coverage[0]).toMatchObject({ newItems: 2, truncated: true });
    // The newer irrelevant "product launch" does not consume a slot.
    expect(h.db.prepare('SELECT title FROM research_items ORDER BY published_at DESC').all()).toEqual([
      { title: '[Synthetic] Building with the Responses API' },
      { title: '[Synthetic] Measuring oversight of coding agents' },
    ]);
    expect(h.db.prepare(`SELECT COUNT(*) AS n FROM feed_item_decisions WHERE outcome = 'dropped_max_items'`).get()).toEqual({ n: 3 });
  });

  it('flags previously unseen categories once, as degraded, then accepts them as known', async () => {
    const h = harness();
    const first = await h.collect(openaiOnly);
    expect(first.coverage[0]?.health?.checks.find((c) => c.name === 'feed-categories')?.detail).toContain('baseline recorded');
    const changed = harness({ db: h.db, manifest: withRoutes(defaultManifest(), [feedRoute('rss/openai-news-newcat.xml')]) });
    const second = await changed.collect(openaiOnly);
    expect(second.coverage[0]?.health?.status).toBe('degraded');
    expect(second.coverage[0]?.health?.message).toContain('"Frontier Science" (1)');
    expect(second.coverage[0]?.health?.metrics.newCategories).toEqual([{ name: 'frontier science', display: 'Frontier Science', count: 1, accepted: false }]);
    const third = await harness({ db: h.db, manifest: withRoutes(defaultManifest(), [feedRoute('rss/openai-news-newcat.xml')]) }).collect(openaiOnly);
    expect(third.coverage[0]?.health?.metrics.newCategories).toEqual([]);
  });

  it('an alias maps a new category onto a known accepted one', async () => {
    const { config } = await openaiConfig((p) => { p.categoryAliases = { 'Frontier Science': 'Research' }; });
    const h = harness({ config });
    await h.collect(openaiOnly);
    const s = await harness({ db: h.db, config, manifest: withRoutes(defaultManifest(), [feedRoute('rss/openai-news-newcat.xml')]) }).collect(openaiOnly);
    expect(s.coverage[0]?.health?.metrics.newCategories).toEqual([]);
    expect(h.db.prepare(`SELECT rule, reason FROM feed_item_decisions WHERE title LIKE '%Frontier%'`).get()).toEqual({ rule: 'category', reason: 'accepted: category "research"' });
  });

  it('zero keyword matches is a legitimate EMPTY result, not a structure change', async () => {
    const { config } = await openaiConfig((p) => { delete p.includeCategories; p.includeKeywords = ['quantum annealing']; });
    const summary = await harness({ config }).collect(openaiOnly);
    expect(summary.coverage[0]).toMatchObject({ status: 'ok', newItems: 0, cursorAdvanced: true });
    expect(summary.coverage[0]?.health?.status).toBe('empty');
  });

  it('reports STRUCTURE_CHANGED when no item carries any accepted category any more', async () => {
    const { config } = await openaiConfig((p) => { p.includeCategories = ['Renamed Research']; });
    const summary = await harness({ config }).collect(openaiOnly);
    expect(summary.coverage[0]?.health?.status).toBe('structure_changed');
    expect(summary.coverage[0]?.health?.message).toContain('taxonomy');
  });

  it('health-only mode records categories but no item decisions', async () => {
    const h = harness();
    await h.collect({ ...openaiOnly, healthOnly: true });
    expect(count(h.db, 'SELECT COUNT(*) AS n FROM source_categories')).toBe(4);
    expect(count(h.db, 'SELECT COUNT(*) AS n FROM feed_item_decisions')).toBe(0);
  });
});

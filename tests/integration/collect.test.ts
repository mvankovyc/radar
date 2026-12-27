import { describe, expect, it } from 'vitest';
import type { Transport } from '../../src/http/client.ts';
import { createFixtureTransport } from '../../src/http/fixture-transport.ts';
import { Repository } from '../../src/database/repository.ts';
import { transaction, type Db } from '../../src/database/db.ts';
import type { SourceRecord } from '../../src/schemas/records.ts';
import { sequentialIds } from '../../src/util/hash.ts';
import { fixedClock } from '../../src/util/time.ts';
import { count, defaultManifest, FIXTURE_NOW, harness, memoryDb, testConfig, withRoutes } from '../helpers.ts';

/** arXiv semantics: <published> is the v1 submission date, <updated> the date of this version. */
function arxivEntry(id: string, version: number, updated: string, title: string, published = updated): string {
  return `<entry><id>http://arxiv.org/abs/${id}v${version}</id><updated>${updated}</updated><published>${published}</published>
    <title>${title}</title><summary>Synthetic abstract about LLM agents.</summary><author><name>Fixture Author</name></author>
    <link href="http://arxiv.org/abs/${id}v${version}" rel="alternate"/></entry>`;
}
function arxivFeed(total: number, entries: string[]): string {
  return `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom"><opensearch:totalResults>${total}</opensearch:totalResults>${entries.join('')}</feed>`;
}

describe('fixture collection (default manifest)', () => {
  const PHASE1_SOURCES = ['arxiv-cs-ai', 'arxiv-cs-lg', 'arxiv-cs-cl', 'hf-daily-papers', 'simon-willison'];

  it('creates the expected unique records with provenance and makes zero LLM calls', async () => {
    const h = harness();
    const summary = await h.collect({ sourceIds: PHASE1_SOURCES });

    expect(h.llm.calls).toHaveLength(0);
    expect(summary.llmCalls).toBe(0);
    expect(summary.status).toBe('partial'); // cs.CL fixture is malformed on purpose
    expect(count(h.db, 'SELECT COUNT(*) AS n FROM research_items')).toBe(8);
    expect(count(h.db, 'SELECT COUNT(*) AS n FROM item_versions')).toBe(8);
    expect(count(h.db, 'SELECT COUNT(*) AS n FROM source_sightings')).toBe(10);

    // Same paper seen by three sources: one item, one version, three sightings.
    const sightings = h.db.prepare(`SELECT s.source_id FROM source_sightings s JOIN research_items i ON i.id = s.item_id WHERE i.arxiv_id = '2612.90001' ORDER BY s.source_id`).all();
    expect(sightings.map((r) => (r as { source_id: string }).source_id)).toEqual(['arxiv-cs-ai', 'arxiv-cs-lg', 'hf-daily-papers']);
    expect(count(h.db, `SELECT COUNT(DISTINCT version_id) AS n FROM source_sightings s JOIN research_items i ON i.id = s.item_id WHERE i.arxiv_id = '2612.90001'`)).toBe(1);

    // Dates are stored separately and never inferred.
    const item = h.db.prepare(`SELECT i.published_at, i.discovered_at, v.version_date, v.version_key FROM research_items i JOIN item_versions v ON v.item_id = i.id WHERE i.arxiv_id = '2612.90001'`).get();
    expect(item).toMatchObject({ published_at: '2026-12-10T12:00:00.000Z', version_date: '2026-12-18T17:00:00.000Z', version_key: 'v2', discovered_at: FIXTURE_NOW });

    // Similar title, different paper: separate records, flagged for review.
    expect(count(h.db, `SELECT COUNT(*) AS n FROM research_items WHERE arxiv_id IN ('2612.90001', '2612.90006')`)).toBe(2);
    expect(count(h.db, 'SELECT COUNT(*) AS n FROM possible_duplicates')).toBe(1);

    // Out-of-window and malformed entries are not persisted.
    expect(count(h.db, `SELECT COUNT(*) AS n FROM research_items WHERE arxiv_id LIKE '2611.%'`)).toBe(0);
    expect(summary.coverage.find((c) => c.sourceId === 'arxiv-cs-ai')?.rejected).toBe(1);
    expect(summary.coverage.find((c) => c.sourceId === 'hf-daily-papers')?.rejected).toBe(1);

    // Blog HTML is reduced to text.
    const blog = h.db.prepare(`SELECT abstract FROM item_versions WHERE title LIKE '%prompt caching%'`).get() as { abstract: string };
    expect(blog.abstract).not.toMatch(/<script|alert/);

    // Prefilter and exploration sample are persisted.
    // The robotics-only survey matches just a low-priority topic, below topics.json minCandidateScore.
    expect(count(h.db, `SELECT COUNT(*) AS n FROM item_versions WHERE prefilter_status = 'candidate'`)).toBe(6);
    expect(count(h.db, `SELECT COUNT(*) AS n FROM item_versions WHERE prefilter_reason LIKE 'below_min_score:%'`)).toBe(1);
    expect(count(h.db, `SELECT COUNT(*) AS n FROM item_versions WHERE prefilter_status = 'exploration'`)).toBe(1);
    expect(count(h.db, 'SELECT COUNT(*) AS n FROM item_topics')).toBeGreaterThan(0);
  });

  it('isolates a failing source: others succeed, its cursor stays put, failure is recorded', async () => {
    const h = harness();
    const summary = await h.collect();
    const failed = summary.coverage.find((c) => c.sourceId === 'arxiv-cs-cl');
    expect(failed).toMatchObject({ status: 'failed', cursorAdvanced: false });
    expect(failed?.reason).toContain('malformed XML');
    expect(h.db.prepare(`SELECT cursor, status FROM sources WHERE id = 'arxiv-cs-cl'`).get()).toMatchObject({ cursor: null, status: 'failed' });
    expect(h.db.prepare(`SELECT cursor FROM sources WHERE id = 'arxiv-cs-ai'`).get()).toMatchObject({ cursor: FIXTURE_NOW });
    expect(summary.coverage.filter((c) => c.status === 'ok').map((c) => c.sourceId)).toEqual(['andrew-ng', 'anthropic-alignment', 'anthropic-research', 'arxiv-cs-ai', 'arxiv-cs-lg', 'boris-cherny', 'chip-huyen', 'hf-daily-papers', 'karpathy-blog', 'karpathy-github', 'langchain-blog', 'lilian-weng', 'openai-research', 'sebastian-raschka', 'simon-willison']);
    expect(summary.coverage.filter((c) => c.status === 'failed').map((c) => c.sourceId)).toEqual(['arxiv-cs-cl']);
    expect(failed?.health?.status).toBe('structure_changed');
  });

  it('is idempotent: a repeated run persists the same canonical set', async () => {
    const h = harness();
    await h.collect();
    const snapshot = (): unknown => ({
      items: h.db.prepare('SELECT canonical_key, title, published_at FROM research_items ORDER BY canonical_key').all(),
      versions: h.db.prepare('SELECT item_id, version_key, content_hash FROM item_versions ORDER BY item_id, version_key').all(),
      sightings: count(h.db, 'SELECT COUNT(*) AS n FROM source_sightings'),
      authors: count(h.db, 'SELECT COUNT(*) AS n FROM item_authors'),
    });
    const before = snapshot();
    const second = await h.collect();
    expect(snapshot()).toEqual(before);
    for (const c of second.coverage) {
      expect(c.newItems + c.newVersions).toBe(0);
    }
    // The feed answered 304 to the conditional request.
    expect(count(h.db, `SELECT COUNT(*) AS n FROM source_fetches WHERE source_id = 'simon-willison' AND not_modified = 1`)).toBe(1);
    expect(second.explorationSampled).toBe(0);
    expect(h.llm.calls).toHaveLength(0);
  });

  it('records a new arXiv version as a version of the same item', async () => {
    const h = harness();
    await h.collect();
    const revised = withRoutes(defaultManifest(), []);
    const fallback = baseTransport(revised);
    const transport: Transport = (url, init) => {
      if (url.includes('cat%3Acs.AI')) {
        return Promise.resolve(new Response(arxivFeed(1, [arxivEntry('2612.90002', 2, '2026-12-21T08:00:00Z', '[Synthetic] Prompt Injection Resistance in Tool-Calling Agents (revised)', '2026-12-17T09:30:00Z')])));
      }
      return fallback(url, init);
    };
    const h2 = harness({ db: h.db, transport });
    const summary = await h2.collect({}, fixedClock('2026-12-21T09:00:00.000Z'));
    expect(summary.coverage.find((c) => c.sourceId === 'arxiv-cs-ai')).toMatchObject({ newItems: 0, newVersions: 1 });
    const versions = h.db.prepare(`SELECT version_key FROM item_versions v JOIN research_items i ON i.id = v.item_id WHERE i.arxiv_id = '2612.90002' ORDER BY version_key`).all();
    expect(versions.map((v) => (v as { version_key: string }).version_key)).toEqual(['v1', 'v2']);
    // First publication date is unchanged by a revision.
    expect(h.db.prepare(`SELECT published_at FROM research_items WHERE arxiv_id = '2612.90002'`).get()).toMatchObject({ published_at: '2026-12-17T09:30:00.000Z' });
  });

  it('skips unverified live contracts in live mode', async () => {
    const config = structuredClone(testConfig());
    for (const s of config.sources) if (s.id === 'hf-daily-papers' || s.id === 'simon-willison') s.integrationStatus = 'unverified';
    const h = harness({ config });
    const summary = await h.collect({ mode: 'live' });
    expect(summary.coverage.find((c) => c.sourceId === 'hf-daily-papers')).toMatchObject({ status: 'skipped', reason: 'live contract unverified; fixture only' });
    expect(summary.coverage.find((c) => c.sourceId === 'simon-willison')?.status).toBe('skipped');
    expect(h.requests.some((u) => u.includes('huggingface.co') || u.includes('simonwillison.net'))).toBe(false);
  });

  it('verified HF Daily Papers and Simon Willison run in live mode', async () => {
    const h = harness();
    const summary = await h.collect({ mode: 'live', sourceIds: ['hf-daily-papers', 'simon-willison'] });
    for (const id of ['hf-daily-papers', 'simon-willison']) expect(summary.coverage.find((c) => c.sourceId === id)?.status).not.toBe('skipped');
    expect(h.requests.some((u) => u.startsWith('https://huggingface.co/api/daily_papers?'))).toBe(true);
  });

  it('pages HF Daily Papers with the documented p/limit parameters until a short page', async () => {
    const manifest = withRoutes(defaultManifest(), [
      { host: 'huggingface.co', path: '/api/daily_papers', query: { date: '2026-12-18', p: '1' }, status: 200, headers: { 'content-type': 'application/json' }, file: 'huggingface/paged-p1.json' },
      { host: 'huggingface.co', path: '/api/daily_papers', query: { date: '2026-12-18' }, status: 200, headers: { 'content-type': 'application/json' }, file: 'huggingface/paged-p0.json' },
    ]);
    const h = harness({ manifest });
    const summary = await h.collect({ sourceIds: ['hf-daily-papers'] });
    const day = h.requests.filter((u) => u.includes('date=2026-12-18'));
    expect(day).toEqual(['https://huggingface.co/api/daily_papers?date=2026-12-18&limit=50', 'https://huggingface.co/api/daily_papers?date=2026-12-18&limit=50&p=1']);
    expect(count(h.db, `SELECT COUNT(*) AS n FROM research_items WHERE arxiv_id >= '2612.90100' AND arxiv_id <= '2612.90153'`)).toBe(54);
    expect(summary.coverage.find((c) => c.sourceId === 'hf-daily-papers')?.status).not.toBe('failed');
    // The listing date comes from paper.submittedOnDailyAt, not top-level publishedAt.
    expect(h.db.prepare(`SELECT v.source_updated_at AS d FROM item_versions v JOIN research_items i ON i.id = v.item_id WHERE i.arxiv_id = '2612.90100'`).get()).toMatchObject({ d: '2026-12-18T00:00:00.000Z' });
  });
});

function baseTransport(manifest = defaultManifest()): Transport {
  return createFixtureTransport(manifest, 'tests/fixtures').transport;
}

describe('retry, pagination, truncation and cursor recovery', () => {
  const onlyAi = { sourceIds: ['arxiv-cs-ai'] };

  it('keeps the cursor after a failed source and recovers on the next run', async () => {
    let calls = 0;
    const failing: Transport = () => { calls++; return Promise.resolve(new Response('', { status: 503 })); };
    const h = harness({ transport: failing });
    const first = await h.collect(onlyAi);
    expect(first.status).toBe('failed');
    expect(calls).toBe(3); // bounded retries
    expect(h.db.prepare(`SELECT cursor, last_error FROM sources WHERE id = 'arxiv-cs-ai'`).get()).toMatchObject({ cursor: null });
    expect(h.db.prepare(`SELECT attempts, status_code FROM source_fetches WHERE source_id = 'arxiv-cs-ai'`).get()).toMatchObject({ attempts: 3, status_code: 503 });

    const recovered = harness({ db: h.db, transport: baseTransport() });
    const second = await recovered.collect(onlyAi);
    const cov = second.coverage.find((c) => c.sourceId === 'arxiv-cs-ai');
    expect(cov).toMatchObject({ status: 'ok', newItems: 4, cursorAdvanced: true });
    // Window started from the initial backfill, not from the failed attempt.
    expect(cov?.window?.start).toBe('2026-12-13T06:00:00.000Z');
  });

  it('persists records from completed pages but does not advance the cursor when a later page fails', async () => {
    const config = testConfig();
    const ai = config.sources.find((s) => s.id === 'arxiv-cs-ai');
    if (ai === undefined || !('category' in ai.params)) throw new Error('fixture config');
    ai.params.pageSize = 2;
    const transport: Transport = (url) => {
      const start = new URL(url).searchParams.get('start');
      if (start === '0') {
        return Promise.resolve(new Response(arxivFeed(4, [
          arxivEntry('2612.91001', 1, '2026-12-19T10:00:00Z', '[Synthetic] Paged Agent Paper One'),
          arxivEntry('2612.91002', 1, '2026-12-19T09:00:00Z', '[Synthetic] Paged Agent Paper Two'),
        ])));
      }
      return Promise.resolve(new Response('', { status: 500 }));
    };
    const h = harness({ config, transport });
    const summary = await h.collect(onlyAi);
    expect(summary.coverage[0]).toMatchObject({ status: 'partial', newItems: 2, cursorAdvanced: false });
    expect(h.db.prepare(`SELECT cursor FROM sources WHERE id = 'arxiv-cs-ai'`).get()).toMatchObject({ cursor: null });
  });

  it('records truncation when maxItems is reached inside the window', async () => {
    const config = testConfig();
    const ai = config.sources.find((s) => s.id === 'arxiv-cs-ai');
    if (ai === undefined || !('category' in ai.params)) throw new Error('fixture config');
    ai.maxItems = 2;
    ai.params.pageSize = 2;
    const transport: Transport = () => Promise.resolve(new Response(arxivFeed(50, [
      arxivEntry('2612.92001', 1, '2026-12-19T10:00:00Z', '[Synthetic] Busy Day Agent Paper One'),
      arxivEntry('2612.92002', 1, '2026-12-19T09:00:00Z', '[Synthetic] Busy Day Agent Paper Two'),
    ])));
    const h = harness({ config, transport });
    const summary = await h.collect(onlyAi);
    expect(summary.coverage[0]).toMatchObject({ status: 'ok', truncated: true, newItems: 2 });
    expect(summary.coverage[0]?.notes.join(' ')).toContain('maxItems');
  });

  it('refuses redirects to unapproved hosts during collection', async () => {
    const transport: Transport = () => Promise.resolve(new Response('', { status: 302, headers: { location: 'https://evil.example/' } }));
    const h = harness({ transport });
    const summary = await h.collect(onlyAi);
    expect(summary.coverage[0]?.reason).toContain('not approved');
    expect(h.requests).toHaveLength(1);
  });
});

describe('repository identity rules', () => {
  const base: SourceRecord = {
    sourceId: 'arxiv-cs-ai', type: 'paper', title: 'A Careful Study of Agent Memory', abstract: 'x', authors: ['Ada Example'],
    originalUrl: 'https://arxiv.org/abs/2612.93001v1', arxivId: '2612.93001', arxivVersion: 1, doi: null,
    publishedAt: null, versionDate: null, sourceUpdatedAt: null, categories: [], popularity: {}, reviewStatus: 'preprint', sourceItemKey: 'k1',
  };

  function setup(): Repository {
    const db = memoryDb();
    const config = testConfig();
    const repo = new Repository(db, sequentialIds());
    repo.syncSources(config.sources, FIXTURE_NOW);
    repo.startRun({ id: 'run_1', workflowId: 'collect-daily', mode: 'fixture', configVersion: 'x', startedAt: FIXTURE_NOW });
    return repo;
  }
  const ctx = { runId: 'run_1', nowIso: FIXTURE_NOW, arxivAuthoritative: true };

  it('never merges distinct arXiv ids even with identical title and authors', () => {
    const repo = setup();
    const a = repo.persistRecord(base, ctx);
    const b = repo.persistRecord({ ...base, arxivId: '2612.93002', originalUrl: 'https://arxiv.org/abs/2612.93002v1', sourceItemKey: 'k2' }, ctx);
    expect(a.itemId).not.toBe(b.itemId);
    expect(b.outcome).toBe('new_item');
  });

  it('merges an identifier-less record by exact title+author signature', () => {
    const repo = setup();
    const a = repo.persistRecord(base, ctx);
    const c = repo.persistRecord({ ...base, sourceId: 'simon-willison', arxivId: null, arxivVersion: null, originalUrl: 'https://example.org/post', sourceItemKey: 'k3' }, ctx);
    expect(c.itemId).toBe(a.itemId);
  });

  it('promotes an aggregator placeholder to the arXiv version seen later (no second version)', () => {
    const repo = setup();
    const hf: SourceRecord = { ...base, sourceId: 'hf-daily-papers', arxivVersion: null, originalUrl: 'https://huggingface.co/papers/2612.93001', abstract: 'HF abstract text', sourceItemKey: 'd:2612.93001' };
    const first = repo.persistRecord(hf, ctx);
    expect(first).toMatchObject({ outcome: 'new_item', versionCreated: true });
    const later = repo.persistRecord({ ...base, abstract: 'arXiv abstract text', versionDate: '2026-12-19T10:00:00.000Z' }, ctx);
    expect(later).toMatchObject({ outcome: 'unchanged', versionCreated: false, contentChanged: true, versionId: first.versionId });
    const db = (repo as unknown as { db: Db }).db;
    expect(db.prepare('SELECT version_key, version_number, abstract, version_date FROM item_versions').all()).toEqual([
      { version_key: 'v1', version_number: 1, abstract: 'arXiv abstract text', version_date: '2026-12-19T10:00:00.000Z' },
    ]);
    expect(count(db, 'SELECT COUNT(*) AS n FROM source_sightings WHERE version_id = ?', first.versionId)).toBe(2);
    // A later HF sighting attaches to v1; a real revision is still a new version.
    expect(repo.persistRecord(hf, ctx)).toMatchObject({ outcome: 'unchanged', versionId: first.versionId });
    expect(repo.persistRecord({ ...base, arxivVersion: 2, sourceItemKey: 'k1v2' }, ctx)).toMatchObject({ outcome: 'new_version', versionCreated: true });
  });

  it('collects HF-before-arXiv as one version regardless of source order', async () => {
    const h = harness();
    await h.collect({ sourceIds: ['hf-daily-papers'] });
    await h.collect({ sourceIds: ['arxiv-cs-ai', 'arxiv-cs-lg'] });
    const rows = h.db.prepare(`SELECT i.arxiv_id AS a, COUNT(v.id) AS n FROM research_items i JOIN item_versions v ON v.item_id = i.id
      WHERE i.arxiv_id IS NOT NULL GROUP BY i.id HAVING n > 1`).all() as { a: string; n: number }[];
    // Only real revisions (v1 and v2 in the fixtures) may have two versions.
    expect(rows.every((r) => count(h.db, `SELECT COUNT(*) AS n FROM item_versions v JOIN research_items i ON i.id = v.item_id WHERE i.arxiv_id = ? AND v.version_key LIKE 'unversioned:%'`, r.a) === 0)).toBe(true);
    expect(count(h.db, `SELECT COUNT(*) AS n FROM item_versions v JOIN research_items i ON i.id = v.item_id WHERE i.arxiv_id = '2612.90001' AND v.version_key LIKE 'unversioned:%'`)).toBe(0);
  });

  it('keeps a DOI conflict separate and reports it', () => {
    const repo = setup();
    repo.persistRecord({ ...base, doi: '10.1/a' }, ctx);
    const other = repo.persistRecord({ ...base, arxivId: null, arxivVersion: null, doi: '10.1/b', originalUrl: 'https://example.org/b', sourceId: 'simon-willison', sourceItemKey: 'k4' }, ctx);
    expect(other.outcome).toBe('new_item');
    expect(other.identityConflict).toContain('DOI');
  });
});

describe('database', () => {
  it('migrations are idempotent and enforce foreign keys', async () => {
    const { migrate, openDatabase, currentSchemaVersion } = await import('../../src/database/db.ts');
    const db = openDatabase(':memory:');
    expect(migrate(db)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(migrate(db)).toEqual([]);
    expect(currentSchemaVersion(db)).toBe(13);
    expect(() => db.prepare(`INSERT INTO item_versions (id, item_id, version_key, title, content_hash, first_seen_at) VALUES ('v', 'missing', 'k', 't', 'h', 'now')`).run()).toThrow(/FOREIGN KEY/);
  });

  it('migration 2 upgrades an existing v1 database without losing rows or foreign keys', async () => {
    const { migrate, openDatabase } = await import('../../src/database/db.ts');
    const { migrations } = await import('../../src/database/migrations.ts');
    const db = openDatabase(':memory:');
    migrate(db, () => new Date(), migrations.slice(0, 1));
    db.exec(`INSERT INTO research_items (id, canonical_key, type, canonical_url, title, discovered_at, updated_at) VALUES ('i1', 'k1', 'paper', 'u', 't', 'n', 'n')`);
    db.exec(`INSERT INTO item_versions (id, item_id, version_key, title, content_hash, first_seen_at) VALUES ('v1', 'i1', 'k', 't', 'h', 'n')`);
    expect(migrate(db)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(count(db, 'SELECT COUNT(*) AS n FROM research_items')).toBe(1);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA foreign_keys').get()).toMatchObject({ foreign_keys: 1 });
    expect(() => { db.exec(`DELETE FROM research_items WHERE id = 'i1'`); }).toThrow(/FOREIGN KEY/);
    db.exec(`INSERT INTO research_items (id, canonical_key, type, canonical_url, title, discovered_at, updated_at) VALUES ('i2', 'k2', 'research_post', 'u', 't', 'n', 'n')`);
  });

  it('migration 7 merges duplicate aggregator placeholders but never rewrites published history', async () => {
    const { migrate, openDatabase } = await import('../../src/database/db.ts');
    const { migrations } = await import('../../src/database/migrations.ts');
    const db = openDatabase(':memory:');
    migrate(db, () => new Date(), migrations.filter((m) => m.version <= 6));
    db.exec(`
      INSERT INTO sources (id, name, adapter, enabled, integration_status, updated_at) VALUES ('hf', 'HF', 'huggingface-daily', 1, 'verified', 'n'), ('ax', 'arXiv', 'arxiv', 1, 'verified', 'n');
      INSERT INTO workflow_runs (id, workflow_id, mode, status, config_version, started_at) VALUES ('r', 'collect-daily', 'live', 'success', 'x', 'n');
      INSERT INTO research_items (id, canonical_key, type, canonical_url, title, discovered_at, updated_at) VALUES ('i1', 'k1', 'paper', 'u1', 't', 'n', 'n'), ('i2', 'k2', 'paper', 'u2', 't', 'n', 'n');
      INSERT INTO item_versions (id, item_id, version_key, version_number, title, content_hash, first_seen_at) VALUES
        ('u1', 'i1', 'unversioned:aa', NULL, 't', 'h', '2026-12-24T13:33:00.000Z'), ('n1', 'i1', 'v1', 1, 't', 'h', '2026-12-24T13:34:00.000Z'),
        ('u2', 'i2', 'unversioned:bb', NULL, 't', 'h', '2026-12-20T00:00:00.000Z'), ('n2', 'i2', 'v1', 1, 't', 'h', '2026-12-21T00:00:00.000Z');
      INSERT INTO source_sightings (source_id, item_id, version_id, source_item_key, original_url, first_observed_at, last_observed_at, first_run_id, last_run_id, categories_json, popularity_json) VALUES
        ('hf', 'i1', 'u1', 'hk', 'h', 'n', 'n', 'r', 'r', '[]', '{}'), ('ax', 'i1', 'n1', 'ak', 'a', 'n', 'n', 'r', 'r', '[]', '{}'), ('hf', 'i2', 'u2', 'hk2', 'h', 'n', 'n', 'r', 'r', '[]', '{}');
      INSERT INTO scores (version_id, cache_key, scoring_version, rankable, confidence, disposition, topics_json, rationale, brief_json, missing_evidence_json, created_at) VALUES
        ('u1', 'c1', 's', 1, 'medium', 'archive', '[]', 'r', '{}', '[]', 'n'), ('n1', 'c2', 's', 1, 'medium', 'deep_dive_candidate', '[]', 'r', '{}', '[]', 'n');
      INSERT INTO claims (id, run_id, version_id, field, text, kind, evidence_ids_json, deterministic_check, verification_status, published, created_at) VALUES
        ('c', 'r', 'u2', 'contribution', 'x', 'source_fact', '[]', 'ok', 'supported', 1, 'n');
    `);
    expect(migrate(db)).toEqual([7, 8, 9, 10, 11, 12, 13]);
    // i1: placeholder merged into v1, which keeps its own score and the earlier first sighting.
    expect(db.prepare(`SELECT id, first_seen_at FROM item_versions WHERE item_id = 'i1'`).all()).toEqual([{ id: 'n1', first_seen_at: '2026-12-24T13:33:00.000Z' }]);
    expect(db.prepare(`SELECT version_id, disposition FROM scores`).all()).toEqual([{ version_id: 'n1', disposition: 'deep_dive_candidate' }]);
    expect(count(db, `SELECT COUNT(*) AS n FROM source_sightings WHERE version_id = 'n1'`)).toBe(2);
    // i2: the placeholder has a published claim, so it is left untouched.
    expect(count(db, `SELECT COUNT(*) AS n FROM item_versions WHERE item_id = 'i2'`)).toBe(2);
    expect(count(db, `SELECT COUNT(*) AS n FROM source_sightings WHERE version_id = 'u2'`)).toBe(1);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('rolls back nested work without losing the outer transaction (dry-run semantics)', () => {
    const db = memoryDb();
    db.exec('SAVEPOINT dry_run');
    transaction(db, () => { db.prepare(`INSERT INTO topics (id, label, priority, weight) VALUES ('t1', 'T', 'low', 0.1)`).run(); });
    expect(() => transaction(db, () => {
      db.prepare(`INSERT INTO topics (id, label, priority, weight) VALUES ('t2', 'T', 'low', 0.1)`).run();
      throw new Error('boom');
    })).toThrow('boom');
    expect(count(db, 'SELECT COUNT(*) AS n FROM topics')).toBe(1);
    db.exec('ROLLBACK TO dry_run');
    db.exec('RELEASE dry_run');
    expect(count(db, 'SELECT COUNT(*) AS n FROM topics')).toBe(0);
  });
});

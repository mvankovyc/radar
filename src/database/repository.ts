import type { CategoryStat } from '../collectors/feed-filter.ts';
import type { FeedItemOutcome, FetchLog, IndexLinkState } from '../collectors/types.ts';
import { median, type HealthBaseline, type HealthReport } from '../services/health.ts';
import type { SourceConfig, TopicsFile } from '../schemas/config.ts';
import type { SourceRecord } from '../schemas/records.ts';
import { canonicalArxivUrl, normalizeUrl, titleAuthorSignature, titleSimilarity } from '../services/normalize.ts';
import { PREFILTER_VERSION, type PrefilterResult } from '../services/prefilter.ts';
import { sha256Hex, type IdGenerator } from '../util/hash.ts';
import type { Db, SqlParam } from './db.ts';

interface ItemRow {
  id: string;
  arxiv_id: string | null;
  doi: string | null;
  published_at: string | null;
  canonical_key: string;
}

export type PersistOutcome = 'new_item' | 'new_version' | 'unchanged';

export interface PersistResult {
  outcome: PersistOutcome;
  itemId: string;
  versionId: string;
  /** True when this version row was created by this call. */
  versionCreated: boolean;
  /**
   * True when an aggregator placeholder (`unversioned:*`, e.g. from Hugging Face before arXiv) was
   * promoted to the arXiv version now seen, and its title/abstract changed: re-run the prefilter.
   */
  contentChanged: boolean;
  identityConflict: string | null;
}

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed row projection
function get<T>(db: Db, sql: string, ...params: SqlParam[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}

export class Repository {
  private readonly db: Db;
  private readonly ids: IdGenerator;

  constructor(db: Db, ids: IdGenerator) {
    this.db = db;
    this.ids = ids;
  }

  syncSources(sources: readonly SourceConfig[], nowIso: string): void {
    const stmt = this.db.prepare(`
      INSERT INTO sources (id, name, adapter, enabled, integration_status, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, adapter = excluded.adapter,
        enabled = excluded.enabled, integration_status = excluded.integration_status, updated_at = excluded.updated_at`);
    for (const s of sources) stmt.run(s.id, s.name, s.adapter, s.enabled ? 1 : 0, s.integrationStatus, nowIso);
  }

  syncTopics(topics: TopicsFile): void {
    const stmt = this.db.prepare(`
      INSERT INTO topics (id, label, priority, weight) VALUES (?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET label = excluded.label, priority = excluded.priority, weight = excluded.weight`);
    for (const t of topics.topics) stmt.run(t.id, t.label, t.priority, t.weight);
  }

  sourceCursor(sourceId: string): string | null {
    return get<{ cursor: string | null }>(this.db, 'SELECT cursor FROM sources WHERE id = ?', sourceId)?.cursor ?? null;
  }

  lastValidators(url: string): { etag: string | null; lastModified: string | null } | null {
    const row = get<{ etag: string | null; last_modified: string | null }>(
      this.db,
      `SELECT etag, last_modified FROM source_fetches
       WHERE url = ? AND error IS NULL AND (etag IS NOT NULL OR last_modified IS NOT NULL)
       ORDER BY started_at DESC, id DESC LIMIT 1`,
      url,
    );
    return row === undefined ? null : { etag: row.etag, lastModified: row.last_modified };
  }

  knownLinks(sourceId: string): Map<string, IndexLinkState> {
    const rows = this.db.prepare('SELECT url, state, title, published_at, attempts FROM source_index_links WHERE source_id = ?').all(sourceId) as unknown as {
      url: string; state: IndexLinkState['state']; title: string | null; published_at: string | null; attempts: number;
    }[];
    return new Map(rows.map((r) => [r.url, { url: r.url, state: r.state, title: r.title, publishedAt: r.published_at, attempts: r.attempts }]));
  }

  upsertIndexLinks(sourceId: string, links: readonly IndexLinkState[], nowIso: string): void {
    const stmt = this.db.prepare(`
      INSERT INTO source_index_links (source_id, url, state, title, published_at, first_seen_at, last_seen_at, attempts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (source_id, url) DO UPDATE SET state = excluded.state, title = COALESCE(excluded.title, title),
        published_at = COALESCE(excluded.published_at, published_at), last_seen_at = excluded.last_seen_at, attempts = excluded.attempts`);
    for (const l of links) stmt.run(sourceId, l.url, l.state, l.title, l.publishedAt, nowIso, nowIso, l.attempts);
  }

  recordHealth(runId: string, sourceId: string, checkedAt: string, report: HealthReport): void {
    this.db.prepare(`INSERT INTO source_health (run_id, source_id, checked_at, status, message, metrics_json, checks_json) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(runId, sourceId, checkedAt, report.status, report.message, JSON.stringify(report.metrics), JSON.stringify(report.checks));
  }

  knownCategories(sourceId: string): Set<string> {
    const rows = this.db.prepare('SELECT name FROM source_categories WHERE source_id = ?').all(sourceId) as unknown as { name: string }[];
    return new Set(rows.map((r) => r.name));
  }

  upsertCategories(sourceId: string, stats: readonly CategoryStat[], at: string): void {
    const stmt = this.db.prepare(`INSERT INTO source_categories (source_id, name, display_name, first_seen_at, last_seen_at, last_count)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (source_id, name) DO UPDATE SET last_seen_at = excluded.last_seen_at, last_count = excluded.last_count`);
    for (const c of stats) stmt.run(sourceId, c.name, c.display, at, at, c.count);
  }

  recordItemOutcomes(runId: string, sourceId: string, outcomes: readonly FeedItemOutcome[]): void {
    const stmt = this.db.prepare(`INSERT OR REPLACE INTO feed_item_decisions (run_id, source_id, item_key, title, url, published_at, outcome, rule, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const o of outcomes) stmt.run(runId, sourceId, o.itemKey, o.title, o.url, o.publishedAt, o.outcome, o.rule, o.reason);
  }

  /** Median structure metrics over the last `window` healthy/empty runs of this source. */
  healthBaseline(sourceId: string, window = 10): HealthBaseline {
    const rows = this.db.prepare(`SELECT metrics_json FROM source_health WHERE source_id = ? AND status IN ('healthy', 'empty')
      ORDER BY checked_at DESC, id DESC LIMIT ?`).all(sourceId, window) as unknown as { metrics_json: string }[];
    const metrics = rows.map((r) => JSON.parse(r.metrics_json) as { unitsFound: number; dateCoverage: number | null });
    return {
      runs: metrics.length,
      medianUnits: median(metrics.map((m) => m.unitsFound)),
      medianDateCoverage: median(metrics.flatMap((m) => (m.dateCoverage === null ? [] : [m.dateCoverage]))),
    };
  }

  latestHealth(): { source_id: string; checked_at: string; status: string; message: string | null; metrics_json: string }[] {
    return this.db.prepare(`SELECT h.source_id, h.checked_at, h.status, h.message, h.metrics_json FROM source_health h
      WHERE h.id = (SELECT id FROM source_health h2 WHERE h2.source_id = h.source_id ORDER BY checked_at DESC, id DESC LIMIT 1)
      ORDER BY h.source_id`).all() as unknown as { source_id: string; checked_at: string; status: string; message: string | null; metrics_json: string }[];
  }

  startRun(run: { id: string; workflowId: string; mode: 'live' | 'fixture'; configVersion: string; startedAt: string }): void {
    this.db
      .prepare(`INSERT INTO workflow_runs (id, workflow_id, mode, config_version, started_at, status) VALUES (?, ?, ?, ?, ?, 'running')`)
      .run(run.id, run.workflowId, run.mode, run.configVersion, run.startedAt);
  }

  finishRun(id: string, status: string, finishedAt: string, summary: unknown, error: string | null): void {
    this.db
      .prepare('UPDATE workflow_runs SET status = ?, finished_at = ?, summary_json = ?, error = ? WHERE id = ?')
      .run(status, finishedAt, JSON.stringify(summary), error, id);
  }

  recordFetches(runId: string, sourceId: string, fetches: readonly FetchLog[]): void {
    const stmt = this.db.prepare(`
      INSERT INTO source_fetches (run_id, source_id, url, status_code, started_at, duration_ms, attempts, etag,
        last_modified, content_hash, bytes, not_modified, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const f of fetches) {
      stmt.run(runId, sourceId, f.url, f.statusCode, f.startedAt, Math.max(0, Math.round(f.durationMs)), f.attempts,
        f.etag, f.lastModified, f.contentHash, f.bytes, f.notModified ? 1 : 0, f.error);
    }
  }

  updateSourceAfterRun(update: {
    sourceId: string;
    status: 'ok' | 'partial' | 'failed' | 'skipped';
    attemptAt: string;
    /** New cursor; only set when every record of the window was persisted. */
    cursor: string | null;
    error: string | null;
    coverage: unknown;
  }): void {
    this.db
      .prepare(`UPDATE sources SET status = ?, last_attempt_at = ?, last_error = ?, coverage_json = ?,
        cursor = COALESCE(?, cursor),
        last_success_at = CASE WHEN ? IS NOT NULL THEN ? ELSE last_success_at END,
        updated_at = ? WHERE id = ?`)
      .run(update.status, update.attemptAt, update.error, JSON.stringify(update.coverage), update.cursor,
        update.cursor, update.attemptAt, update.attemptAt, update.sourceId);
  }

  /** Find an existing work for this record without merging distinct identifiers. */
  private resolveItem(record: SourceRecord, normalizedUrl: string | null, signature: string | null): { item: ItemRow | null; conflict: string | null } {
    const conflicts = (row: ItemRow): string | null => {
      if (record.arxivId !== null && row.arxiv_id !== null && row.arxiv_id !== record.arxivId) return `arXiv ${row.arxiv_id} vs ${record.arxivId}`;
      if (record.doi !== null && row.doi !== null && row.doi !== record.doi) return `DOI ${row.doi} vs ${record.doi}`;
      return null;
    };
    const cols = 'id, arxiv_id, doi, published_at, canonical_key';
    const lookups: [string, SqlParam][] = [];
    if (record.arxivId !== null) lookups.push([`SELECT ${cols} FROM research_items WHERE arxiv_id = ?`, record.arxivId]);
    if (record.doi !== null) lookups.push([`SELECT ${cols} FROM research_items WHERE doi = ?`, record.doi]);
    if (normalizedUrl !== null) lookups.push([`SELECT ${cols} FROM research_items WHERE normalized_url = ?`, normalizedUrl]);

    let conflict: string | null = null;
    for (const [sql, param] of lookups) {
      const row = get<ItemRow>(this.db, sql, param);
      if (row === undefined) continue;
      const c = conflicts(row);
      if (c === null) return { item: row, conflict: null };
      conflict ??= c;
    }
    if (signature !== null) {
      const rows = this.db.prepare(`SELECT ${cols} FROM research_items WHERE title_signature = ?`).all(signature) as unknown as ItemRow[];
      for (const row of rows) {
        const c = conflicts(row);
        if (c === null) return { item: row, conflict };
        conflict ??= c;
      }
    }
    return { item: null, conflict };
  }

  persistRecord(record: SourceRecord, ctx: { runId: string; nowIso: string; arxivAuthoritative: boolean }): PersistResult {
    const normalizedUrl = record.arxivId === null ? normalizeUrl(record.originalUrl) : null;
    const signature = titleAuthorSignature(record.title, record.authors);
    const { item: existing, conflict } = this.resolveItem(record, normalizedUrl, signature);

    let itemId: string;
    let createdItem = false;
    if (existing === null) {
      itemId = this.ids('item');
      createdItem = true;
      // Unique columns must not collide with a conflicting work; keep the identifier off this row.
      const doiTaken = record.doi !== null && get(this.db, 'SELECT 1 FROM research_items WHERE doi = ?', record.doi) !== undefined;
      const doi = doiTaken ? null : record.doi;
      const canonicalKey = record.arxivId !== null ? `arxiv:${record.arxivId}`
        : doi !== null ? `doi:${doi}`
        : normalizedUrl !== null ? `url:${normalizedUrl}`
        : `src:${record.sourceId}:${sha256Hex(record.sourceItemKey).slice(0, 24)}`;
      this.db.prepare(`
        INSERT INTO research_items (id, canonical_key, type, arxiv_id, doi, canonical_url, normalized_url, title,
          title_signature, published_at, discovered_at, review_status, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        itemId, canonicalKey, record.type, record.arxivId, doi,
        // Original URLs stay on each sighting; the canonical URL drops tracking parameters.
        record.arxivId !== null ? canonicalArxivUrl(record.arxivId) : (normalizedUrl ?? record.originalUrl),
        normalizedUrl, record.title, signature, record.publishedAt, ctx.nowIso, record.reviewStatus, ctx.nowIso,
      );
      this.insertAuthors(itemId, record.authors);
    } else {
      itemId = existing.id;
      // Fill identifiers learned from another source; arXiv's own v1 date is authoritative.
      this.db.prepare(`
        UPDATE research_items SET
          arxiv_id = COALESCE(arxiv_id, ?),
          doi = COALESCE(doi, CASE WHEN ? IS NULL OR EXISTS (SELECT 1 FROM research_items WHERE doi = ?) THEN NULL ELSE ? END),
          published_at = CASE WHEN ? = 1 AND ? IS NOT NULL THEN ? ELSE COALESCE(published_at, ?) END,
          updated_at = ?
        WHERE id = ?`).run(
        record.arxivId, record.doi, record.doi, record.doi,
        ctx.arxivAuthoritative ? 1 : 0, record.publishedAt, record.publishedAt, record.publishedAt,
        ctx.nowIso, itemId,
      );
      if (get(this.db, 'SELECT 1 FROM item_authors WHERE item_id = ? LIMIT 1', itemId) === undefined) {
        this.insertAuthors(itemId, record.authors);
      }
    }

    const contentHash = sha256Hex(`${record.title}\n${record.abstract ?? ''}`);
    let versionKey: string;
    if (record.arxivVersion !== null) {
      versionKey = `v${record.arxivVersion}`;
    } else if (record.arxivId !== null) {
      // Source names the paper but not its version (e.g. an aggregator): attach to the latest
      // known version rather than inventing one.
      const latest = get<{ version_key: string }>(this.db,
        `SELECT version_key FROM item_versions WHERE item_id = ? AND version_number IS NOT NULL
         ORDER BY version_number DESC LIMIT 1`, itemId);
      versionKey = latest?.version_key ?? `unversioned:${contentHash.slice(0, 16)}`;
    } else {
      versionKey = `hash:${contentHash.slice(0, 16)}`;
    }

    let version = get<{ id: string }>(this.db, 'SELECT id FROM item_versions WHERE item_id = ? AND version_key = ?', itemId, versionKey);
    let versionCreated = false;
    let contentChanged = false;
    if (version === undefined && record.arxivVersion !== null) {
      // An aggregator saw the paper before arXiv did (sources run concurrently): that placeholder
      // is this version, not another one. Promote it; arXiv's metadata is authoritative.
      const placeholder = get<{ id: string; content_hash: string }>(this.db,
        `SELECT id, content_hash FROM item_versions WHERE item_id = ? AND version_key LIKE 'unversioned:%'
           AND NOT EXISTS (SELECT 1 FROM item_versions n WHERE n.item_id = ? AND n.version_number IS NOT NULL)
         ORDER BY first_seen_at, id LIMIT 1`, itemId, itemId);
      if (placeholder !== undefined) {
        this.db.prepare(`
          UPDATE item_versions SET version_key = ?, version_number = ?, version_date = ?,
            source_updated_at = COALESCE(?, source_updated_at), title = ?, abstract = COALESCE(?, abstract), content_hash = ?,
            extraction_status = CASE WHEN extraction_status IN ('metadata_only', 'abstract_only') THEN ? ELSE extraction_status END
          WHERE id = ?`).run(
          versionKey, record.arxivVersion, record.versionDate, record.sourceUpdatedAt, record.title, record.abstract, contentHash,
          record.abstract === null ? 'metadata_only' : 'abstract_only', placeholder.id,
        );
        version = { id: placeholder.id };
        contentChanged = placeholder.content_hash !== contentHash;
      }
    }
    if (version === undefined) {
      const versionId = this.ids('ver');
      this.db.prepare(`
        INSERT INTO item_versions (id, item_id, version_key, version_number, version_date, source_updated_at, title,
          abstract, content_hash, extraction_status, first_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        versionId, itemId, versionKey, record.arxivVersion, record.versionDate, record.sourceUpdatedAt, record.title,
        record.abstract, contentHash, record.abstract === null ? 'metadata_only' : 'abstract_only', ctx.nowIso,
      );
      version = { id: versionId };
      versionCreated = true;
    }

    this.db.prepare(`
      INSERT INTO source_sightings (source_id, item_id, version_id, source_item_key, original_url, first_observed_at,
        last_observed_at, first_run_id, last_run_id, categories_json, popularity_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (source_id, version_id, source_item_key) DO UPDATE SET
        last_observed_at = excluded.last_observed_at, last_run_id = excluded.last_run_id,
        popularity_json = excluded.popularity_json, original_url = excluded.original_url`).run(
      record.sourceId, itemId, version.id, record.sourceItemKey, record.originalUrl, ctx.nowIso, ctx.nowIso,
      ctx.runId, ctx.runId, JSON.stringify(record.categories), JSON.stringify(record.popularity),
    );

    return {
      outcome: createdItem ? 'new_item' : versionCreated ? 'new_version' : 'unchanged',
      itemId,
      versionId: version.id,
      versionCreated,
      contentChanged,
      identityConflict: conflict,
    };
  }

  private insertAuthors(itemId: string, authors: readonly string[]): void {
    const upsert = this.db.prepare('INSERT INTO authors (name) VALUES (?) ON CONFLICT (name) DO NOTHING');
    const find = this.db.prepare('SELECT id FROM authors WHERE name = ?');
    const link = this.db.prepare('INSERT OR IGNORE INTO item_authors (item_id, position, author_id) VALUES (?, ?, ?)');
    authors.forEach((name, position) => {
      upsert.run(name);
      const row = find.get(name) as { id: number } | undefined;
      if (row !== undefined) link.run(itemId, position, row.id);
    });
  }

  savePrefilter(versionId: string, result: PrefilterResult): void {
    this.db.prepare(`UPDATE item_versions SET prefilter_status = ?, prefilter_reason = ?, prefilter_score = ?, prefilter_version = ? WHERE id = ?`)
      .run(result.status, result.reason, result.score, PREFILTER_VERSION, versionId);
    this.db.prepare('DELETE FROM item_topics WHERE version_id = ?').run(versionId);
    const stmt = this.db.prepare(`INSERT INTO item_topics (version_id, topic_id, matched_terms_json, method) VALUES (?, ?, ?, 'keyword')`);
    for (const t of result.topics) stmt.run(versionId, t.topicId, JSON.stringify(t.matchedTerms));
  }

  markExploration(versionIds: readonly string[]): void {
    const stmt = this.db.prepare(`UPDATE item_versions SET prefilter_status = 'exploration', prefilter_reason = 'exploration_sample' WHERE id = ? AND prefilter_status = 'filtered_out'`);
    for (const id of versionIds) stmt.run(id);
  }

  /** Versions first created in this run that matched no topic (exploration pool). */
  unmatchedVersionsFromRun(runId: string): { versionId: string }[] {
    return this.db.prepare(`
      SELECT DISTINCT v.id AS versionId FROM item_versions v
      JOIN source_sightings s ON s.version_id = v.id AND s.first_run_id = ?
      WHERE v.prefilter_status = 'filtered_out' AND v.prefilter_reason = 'no_topic_match'
        AND NOT EXISTS (SELECT 1 FROM source_sightings s2 WHERE s2.version_id = v.id AND s2.first_run_id <> ?)`)
      .all(runId, runId) as unknown as { versionId: string }[];
  }

  /** Flag lexically similar items of the same type; never merges them. */
  flagPossibleDuplicates(itemId: string, title: string, type: string, threshold: number, nowIso: string): number {
    const rows = this.db.prepare(`
      SELECT id, title FROM research_items WHERE id <> ? AND type = ? ORDER BY discovered_at DESC LIMIT 2000`)
      .all(itemId, type) as unknown as { id: string; title: string }[];
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO possible_duplicates (item_id, other_item_id, similarity, method, flagged_at) VALUES (?, ?, ?, 'title-jaccard', ?)`);
    let flagged = 0;
    for (const row of rows) {
      const similarity = titleSimilarity(title, row.title);
      if (similarity >= threshold) {
        const [a, b] = itemId < row.id ? [itemId, row.id] : [row.id, itemId];
        stmt.run(a, b, Math.round(similarity * 1000) / 1000, nowIso);
        flagged++;
      }
    }
    return flagged;
  }
}

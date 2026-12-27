import type { Db } from './db.ts';
import { sha256Hex } from '../util/hash.ts';

export interface CandidateRow {
  versionId: string;
  itemId: string;
  type: string;
  title: string;
  abstract: string | null;
  canonicalUrl: string;
  arxivId: string | null;
  publishedAt: string | null;
  versionDate: string | null;
  discoveredAt: string;
  firstSeenAt: string;
  prefilterStatus: string;
  prefilterScore: number | null;
  reviewStatus: string;
  /** True when another version of the same item was published before. */
  previouslyPublished: boolean;
}

export interface EvidenceRow {
  id: string;
  versionId: string;
  sourceUrl: string;
  retrievedAt: string;
  excerpt: string;
  access: 'abstract_only' | 'metadata_only';
}

export interface ArticleRow {
  itemId: string;
  type: string;
  title: string;
  url: string;
  publishedAt: string | null;
  discoveredAt: string;
  sourceIds: string[];
}

export interface StoredScore {
  relevance: number | null;
  novelty: number | null;
  applicability: number | null;
  evidence: number | null;
  reproducibility: number | null;
  confidence: string;
  disposition: string;
  topics: string[];
  rationale: string;
  brief: { contribution: string; engineeringRelevance: string; caveat: string; evidenceIds: string[] } | null;
  missingEvidence: string[];
  /** Cache key of the brief stage that produced `brief`/`rationale`, or null when not briefed. */
  briefCacheKey: string | null;
}

const PUBLISHED = `('published', 'partial')`;

export class PulseRepository {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /**
   * Unpublished candidate/exploration versions first seen after `after` (exclusive) up to
   * `until`. Versions already in a published daily report are never offered again.
   */
  candidates(after: string, until: string, papersOnly = false): CandidateRow[] {
    const rows = this.db.prepare(`
      SELECT v.id AS versionId, v.item_id AS itemId, i.type, v.title, v.abstract, i.canonical_url AS canonicalUrl, i.arxiv_id AS arxivId,
        i.published_at AS publishedAt, v.version_date AS versionDate, i.discovered_at AS discoveredAt, v.first_seen_at AS firstSeenAt,
        v.prefilter_status AS prefilterStatus, v.prefilter_score AS prefilterScore, i.review_status AS reviewStatus,
        EXISTS (SELECT 1 FROM report_items ri JOIN reports r ON r.id = ri.report_id
                WHERE ri.item_id = v.item_id AND r.workflow_id = 'daily-pulse' AND r.status IN ${PUBLISHED}) AS previouslyPublished
      FROM item_versions v JOIN research_items i ON i.id = v.item_id
      WHERE v.prefilter_status IN ('candidate', 'exploration') AND v.first_seen_at > ? AND v.first_seen_at <= ?
        AND (? = 0 OR i.type = 'paper')
        AND NOT EXISTS (SELECT 1 FROM report_items ri JOIN reports r ON r.id = ri.report_id
                        WHERE ri.version_id = v.id AND r.workflow_id = 'daily-pulse' AND r.status IN ${PUBLISHED})
      ORDER BY (v.prefilter_status = 'candidate') DESC, v.prefilter_score DESC, COALESCE(v.version_date, i.published_at) DESC, v.id`)
      .all(after, until, papersOnly ? 1 : 0) as unknown as (Omit<CandidateRow, 'previouslyPublished'> & { previouslyPublished: number })[];
    return rows.map((r) => ({ ...r, previouslyPublished: r.previouslyPublished === 1 }));
  }

  /**
   * Every non-paper item (blog, vendor and practitioner posts) first discovered in the window,
   * whatever the topic prefilter decided: the daily article list is complete, not ranked.
   * Sources are in first-sighting order; newest publication first, unknown dates last.
   */
  newArticles(after: string, until: string): ArticleRow[] {
    const rows = this.db.prepare(`
      SELECT i.id AS itemId, i.type, i.published_at AS publishedAt, i.discovered_at AS discoveredAt,
        -- The link exactly as the source published it (the canonical URL is normalized for dedupe).
        COALESCE((SELECT s.original_url FROM source_sightings s WHERE s.item_id = i.id ORDER BY s.first_observed_at, s.id LIMIT 1), i.canonical_url) AS url,
        (SELECT v.title FROM item_versions v WHERE v.item_id = i.id ORDER BY v.first_seen_at DESC, v.id DESC LIMIT 1) AS title,
        (SELECT json_group_array(source_id) FROM (SELECT s.source_id, MIN(s.first_observed_at) AS f FROM source_sightings s
           WHERE s.item_id = i.id GROUP BY s.source_id ORDER BY f, s.source_id)) AS sourceIdsJson
      FROM research_items i
      WHERE i.type <> 'paper' AND i.discovered_at > ? AND i.discovered_at <= ?
      ORDER BY i.published_at IS NULL, i.published_at DESC, i.discovered_at DESC, i.id`).all(after, until) as unknown as (Omit<ArticleRow, 'sourceIds'> & { sourceIdsJson: string })[];
    return rows.map(({ sourceIdsJson, ...r }) => ({ ...r, sourceIds: JSON.parse(sourceIdsJson) as string[] }));
  }

  topics(versionId: string): string[] {
    return (this.db.prepare('SELECT topic_id FROM item_topics WHERE version_id = ? ORDER BY topic_id').all(versionId) as unknown as { topic_id: string }[]).map((r) => r.topic_id);
  }

  sightings(versionId: string): { sourceId: string; originalUrl: string; popularity: Record<string, unknown>; observedAt: string }[] {
    const rows = this.db.prepare('SELECT source_id, original_url, popularity_json, last_observed_at FROM source_sightings WHERE version_id = ? ORDER BY source_id')
      .all(versionId) as unknown as { source_id: string; original_url: string; popularity_json: string; last_observed_at: string }[];
    return rows.map((r) => ({ sourceId: r.source_id, originalUrl: r.original_url, popularity: JSON.parse(r.popularity_json) as Record<string, unknown>, observedAt: r.last_observed_at }));
  }

  /** Evidence for the daily stage: the stored abstract, or the title alone. Stored once. */
  ensureEvidence(c: CandidateRow, sourceUrl: string, retrievedAt: string): EvidenceRow {
    const access = c.abstract === null ? 'metadata_only' : 'abstract_only';
    const excerpt = c.abstract ?? c.title;
    const hash = sha256Hex(excerpt);
    const id = `ev_${sha256Hex(`${c.versionId}|${hash}`).slice(0, 16)}`;
    this.db.prepare(`INSERT OR IGNORE INTO evidence (id, version_id, source_url, retrieved_at, locator, excerpt, content_hash, access) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, c.versionId, sourceUrl, retrievedAt, access === 'abstract_only' ? 'abstract' : 'title', excerpt, hash, access);
    const row = this.db.prepare('SELECT retrieved_at FROM evidence WHERE id = ?').get(id) as { retrieved_at: string };
    return { id, versionId: c.versionId, sourceUrl, retrievedAt: row.retrieved_at, excerpt, access };
  }

  cachedScore(versionId: string, cacheKey: string): StoredScore | null {
    const r = this.db.prepare('SELECT * FROM scores WHERE version_id = ? AND cache_key = ?').get(versionId, cacheKey) as Record<string, unknown> | undefined;
    if (r === undefined) return null;
    return {
      relevance: r.relevance as number | null, novelty: r.novelty as number | null, applicability: r.applicability as number | null,
      evidence: r.evidence as number | null, reproducibility: r.reproducibility as number | null,
      confidence: r.confidence as string, disposition: r.disposition as string, topics: JSON.parse(r.topics_json as string) as string[],
      rationale: r.rationale as string, brief: JSON.parse(r.brief_json as string) as StoredScore['brief'], missingEvidence: JSON.parse(r.missing_evidence_json as string) as string[],
      briefCacheKey: (r.brief_cache_key as string | null) ?? null,
    };
  }

  saveScore(versionId: string, cacheKey: string, scoringVersion: string, s: StoredScore, community: number | null, total: number | null, rankable: boolean, agentRunId: string | null, at: string): void {
    this.db.prepare(`INSERT OR REPLACE INTO scores (version_id, cache_key, scoring_version, relevance, novelty, applicability, evidence, reproducibility, community,
      total, rankable, confidence, disposition, topics_json, rationale, brief_json, missing_evidence_json, brief_cache_key, agent_run_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(versionId, cacheKey, scoringVersion, s.relevance, s.novelty, s.applicability, s.evidence, s.reproducibility, community, total, rankable ? 1 : 0,
        s.confidence, s.disposition, JSON.stringify(s.topics), s.rationale, JSON.stringify(s.brief), JSON.stringify(s.missingEvidence), s.briefCacheKey, agentRunId, at);
  }

  /** Stage-2 result attached to an existing score row (the score itself is unchanged). */
  saveBrief(versionId: string, cacheKey: string, briefCacheKey: string, b: { rationale: string; brief: StoredScore['brief']; missingEvidence: string[] }): void {
    this.db.prepare('UPDATE scores SET brief_cache_key = ?, rationale = ?, brief_json = ?, missing_evidence_json = ? WHERE version_id = ? AND cache_key = ?')
      .run(briefCacheKey, b.rationale, JSON.stringify(b.brief), JSON.stringify(b.missingEvidence), versionId, cacheKey);
  }

  saveClaim(c: { id: string; runId: string; versionId: string; field: string; text: string; kind: string; evidenceIds: string[]; deterministicCheck: string; status: string; explanation: string | null; published: boolean; at: string }): void {
    this.db.prepare(`INSERT INTO claims (id, run_id, version_id, field, text, kind, evidence_ids_json, deterministic_check, verification_status, explanation, published, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(c.id, c.runId, c.versionId, c.field, c.text, c.kind, JSON.stringify(c.evidenceIds), c.deterministicCheck, c.status, c.explanation, c.published ? 1 : 0, c.at);
  }

  existingReport(slot: string): { id: string; revision: number; status: string; jsonPath: string | null; markdownPath: string | null } | null {
    const r = this.db.prepare(`SELECT id, revision, status, json_path, markdown_path FROM reports WHERE workflow_id = 'daily-pulse' AND slot = ? ORDER BY revision DESC LIMIT 1`).get(slot) as
      | { id: string; revision: number; status: string; json_path: string | null; markdown_path: string | null }
      | undefined;
    return r === undefined ? null : { id: r.id, revision: r.revision, status: r.status, jsonPath: r.json_path, markdownPath: r.markdown_path };
  }

  insertReport(r: { id: string; slot: string; revision: number; runId: string; configVersion: string; status: string; windowStart: string; windowEnd: string; jsonPath: string | null; markdownPath: string | null; at: string }): void {
    this.db.prepare(`INSERT INTO reports (id, workflow_id, slot, revision, run_id, config_version, status, window_start, window_end, json_path, markdown_path, generated_at)
      VALUES (?, 'daily-pulse', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(r.id, r.slot, r.revision, r.runId, r.configVersion, r.status, r.windowStart, r.windowEnd, r.jsonPath, r.markdownPath, r.at);
  }

  insertReportItem(reportId: string, versionId: string, itemId: string, position: number, label: string): void {
    this.db.prepare('INSERT INTO report_items (report_id, version_id, item_id, position, label) VALUES (?, ?, ?, ?, ?)').run(reportId, versionId, itemId, position, label);
  }

  /** Atomic lease: succeeds when free or expired. Returns false when another run holds it. */
  acquireLease(slot: string, holder: string, now: string, expiresAt: string): boolean {
    const res = this.db.prepare(`INSERT INTO workflow_leases (workflow_id, slot, holder, expires_at) VALUES ('daily-pulse', ?, ?, ?)
      ON CONFLICT (workflow_id, slot) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at WHERE workflow_leases.expires_at <= ?`)
      .run(slot, holder, expiresAt, now);
    return res.changes > 0;
  }

  releaseLease(slot: string, holder: string): void {
    this.db.prepare(`DELETE FROM workflow_leases WHERE workflow_id = 'daily-pulse' AND slot = ? AND holder = ?`).run(slot, holder);
  }
}

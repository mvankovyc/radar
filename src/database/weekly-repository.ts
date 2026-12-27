import type { Db } from './db.ts';
import type { CandidateRow } from './pulse-repository.ts';

/**
 * Persistence for Saturday Weekly Intelligence. Everything here is a read-only projection of the
 * collected corpus (counts are computed by code from these rows) plus the weekly report, its
 * aggregate snapshot, trends and lab candidates.
 */

export const WEEKLY_WORKFLOW = 'weekly-intelligence';
const SHOWN = `('published', 'partial', 'limited')`;

export interface WindowItem {
  itemId: string;
  versionId: string;
  type: string;
  discoveredAt: string;
  relevant: boolean;
  topics: string[];
  /** Distinct sources that ever sighted the item (a repost on another source is the same item). */
  sourceIds: string[];
  /** Sightings first observed inside the window. */
  sightingsInWindow: number;
}

export interface SourceRunCount {
  sourceId: string;
  status: string;
  runs: number;
  lastCheckedAt: string;
}

export interface EvidenceCandidate extends CandidateRow {
  total: number | null;
  disposition: string | null;
  scoreTopics: string[];
  url: string;
  sourceIds: string[];
}

export interface Finding {
  versionId: string;
  workflowId: string;
  slot: string;
  text: string;
  kind: string;
}

export interface PreviousTheme {
  reportId: string;
  slot: string;
  title: string;
  maturity: string;
  evidenceStrength: string;
}

const CANDIDATE_COLUMNS = `
  v.id AS versionId, v.item_id AS itemId, i.type, v.title, v.abstract, i.canonical_url AS canonicalUrl, i.arxiv_id AS arxivId,
  i.published_at AS publishedAt, v.version_date AS versionDate, i.discovered_at AS discoveredAt, v.first_seen_at AS firstSeenAt,
  v.prefilter_status AS prefilterStatus, v.prefilter_score AS prefilterScore, i.review_status AS reviewStatus, 0 AS previouslyPublished,
  COALESCE((SELECT s.original_url FROM source_sightings s WHERE s.item_id = i.id ORDER BY s.first_observed_at, s.id LIMIT 1), i.canonical_url) AS url,
  (SELECT json_group_array(source_id) FROM (SELECT s.source_id, MIN(s.first_observed_at) AS f FROM source_sightings s
     WHERE s.item_id = i.id GROUP BY s.source_id ORDER BY f, s.source_id)) AS sourceIdsJson`;

type EvidenceRowRaw = Omit<EvidenceCandidate, 'previouslyPublished' | 'sourceIds' | 'scoreTopics'> & { previouslyPublished: number; sourceIdsJson: string; scoreTopicsJson: string | null };

function toEvidence(r: EvidenceRowRaw): EvidenceCandidate {
  const { sourceIdsJson, scoreTopicsJson, ...rest } = r;
  return { ...rest, previouslyPublished: false, sourceIds: JSON.parse(sourceIdsJson) as string[], scoreTopics: scoreTopicsJson === null ? [] : JSON.parse(scoreTopicsJson) as string[] };
}

export class WeeklyRepository {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /** Research items first discovered in (after, until], with their latest version's prefilter result. */
  windowItems(after: string, until: string): WindowItem[] {
    const rows = this.db.prepare(`
      SELECT i.id AS itemId, v.id AS versionId, i.type, i.discovered_at AS discoveredAt,
        v.prefilter_status IN ('candidate', 'exploration') AS relevant,
        (SELECT json_group_array(topic_id) FROM (SELECT topic_id FROM item_topics t WHERE t.version_id = v.id ORDER BY topic_id)) AS topicsJson,
        (SELECT json_group_array(source_id) FROM (SELECT DISTINCT source_id FROM source_sightings s WHERE s.item_id = i.id ORDER BY source_id)) AS sourcesJson,
        (SELECT COUNT(*) FROM source_sightings s WHERE s.item_id = i.id AND s.first_observed_at > ? AND s.first_observed_at <= ?) AS sightingsInWindow
      FROM research_items i
      JOIN item_versions v ON v.id = (SELECT v2.id FROM item_versions v2 WHERE v2.item_id = i.id ORDER BY v2.first_seen_at DESC, v2.id DESC LIMIT 1)
      WHERE i.discovered_at > ? AND i.discovered_at <= ?
      ORDER BY i.id`).all(after, until, after, until) as unknown as { itemId: string; versionId: string; type: string; discoveredAt: string; relevant: number | null; topicsJson: string; sourcesJson: string; sightingsInWindow: number }[];
    return rows.map((r) => ({
      itemId: r.itemId, versionId: r.versionId, type: r.type, discoveredAt: r.discoveredAt, relevant: r.relevant === 1,
      topics: JSON.parse(r.topicsJson) as string[], sourceIds: JSON.parse(r.sourcesJson) as string[], sightingsInWindow: r.sightingsInWindow,
    }));
  }

  /** New versions (revisions) of items first discovered before the window. */
  revisedItems(after: string, until: string): number {
    const r = this.db.prepare(`
      SELECT COUNT(DISTINCT v.item_id) AS n FROM item_versions v JOIN research_items i ON i.id = v.item_id
      WHERE v.first_seen_at > ? AND v.first_seen_at <= ? AND i.discovered_at <= ?`).get(after, until, after) as { n: number };
    return r.n;
  }

  /** Lexically similar pairs flagged at ingestion (never auto-merged), with both discovery times. */
  duplicatePairs(): { a: string; b: string; aDiscoveredAt: string; bDiscoveredAt: string }[] {
    return this.db.prepare(`
      SELECT d.item_id AS a, d.other_item_id AS b, ia.discovered_at AS aDiscoveredAt, ib.discovered_at AS bDiscoveredAt
      FROM possible_duplicates d JOIN research_items ia ON ia.id = d.item_id JOIN research_items ib ON ib.id = d.other_item_id
      ORDER BY d.item_id, d.other_item_id`).all() as unknown as { a: string; b: string; aDiscoveredAt: string; bDiscoveredAt: string }[];
  }

  /** Start instants of completed collection runs in (after, until]. */
  collectionRunStarts(after: string, until: string): string[] {
    return (this.db.prepare(`SELECT started_at AS at FROM workflow_runs WHERE workflow_id LIKE 'collect-%' AND status IN ('success', 'partial') AND started_at > ? AND started_at <= ? ORDER BY started_at`)
      .all(after, until) as unknown as { at: string }[]).map((r) => r.at);
  }

  /** Health outcomes of collection runs (not health-only checks) per source and status in (after, until]. */
  sourceRuns(after: string, until: string): SourceRunCount[] {
    return this.db.prepare(`
      SELECT h.source_id AS sourceId, h.status, COUNT(*) AS runs, MAX(h.checked_at) AS lastCheckedAt
      FROM source_health h JOIN workflow_runs r ON r.id = h.run_id
      WHERE r.workflow_id LIKE 'collect-%' AND h.checked_at > ? AND h.checked_at <= ?
      GROUP BY h.source_id, h.status ORDER BY h.source_id, h.status`).all(after, until) as unknown as SourceRunCount[];
  }

  /** First successful collection per source (the start of its tracked history). */
  firstSuccess(): Map<string, string> {
    const rows = this.db.prepare(`
      SELECT h.source_id AS sourceId, MIN(h.checked_at) AS first FROM source_health h JOIN workflow_runs r ON r.id = h.run_id
      WHERE r.workflow_id LIKE 'collect-%' AND h.status IN ('healthy', 'empty', 'not_modified', 'degraded')
      GROUP BY h.source_id`).all() as unknown as { sourceId: string; first: string }[];
    return new Map(rows.map((r) => [r.sourceId, r.first]));
  }

  /** Relevant papers first seen in the window with their latest rankable score, best first. */
  scoredPapers(after: string, until: string): EvidenceCandidate[] {
    const rows = this.db.prepare(`
      SELECT ${CANDIDATE_COLUMNS}, s.total, s.disposition, s.topics_json AS scoreTopicsJson
      FROM item_versions v JOIN research_items i ON i.id = v.item_id
      JOIN scores s ON s.id = (SELECT s2.id FROM scores s2 WHERE s2.version_id = v.id ORDER BY s2.created_at DESC, s2.id DESC LIMIT 1)
      WHERE i.type = 'paper' AND v.prefilter_status IN ('candidate', 'exploration') AND s.rankable = 1 AND s.total IS NOT NULL
        AND v.first_seen_at > ? AND v.first_seen_at <= ?
      ORDER BY s.total DESC, COALESCE(v.version_date, i.published_at) DESC, v.id`).all(after, until) as unknown as EvidenceRowRaw[];
    return rows.map(toEvidence);
  }

  /** Relevant (prefilter candidate) posts discovered in the window, newest first. */
  relevantPosts(after: string, until: string, limit: number): EvidenceCandidate[] {
    const rows = this.db.prepare(`
      SELECT ${CANDIDATE_COLUMNS}, NULL AS total, NULL AS disposition, NULL AS scoreTopicsJson
      FROM research_items i
      JOIN item_versions v ON v.id = (SELECT v2.id FROM item_versions v2 WHERE v2.item_id = i.id ORDER BY v2.first_seen_at DESC, v2.id DESC LIMIT 1)
      WHERE i.type <> 'paper' AND v.prefilter_status IN ('candidate', 'exploration') AND i.discovered_at > ? AND i.discovered_at <= ?
      ORDER BY v.prefilter_score DESC, i.published_at IS NULL, i.published_at DESC, i.id LIMIT ?`).all(after, until, limit) as unknown as EvidenceRowRaw[];
    return rows.map(toEvidence);
  }

  hasAnyScore(versionId: string): boolean {
    return this.db.prepare('SELECT 1 FROM scores WHERE version_id = ? LIMIT 1').get(versionId) !== undefined;
  }

  /** Verified, published findings from daily and deep-dive reports, reused instead of re-analysed. */
  findings(versionIds: readonly string[]): Finding[] {
    if (versionIds.length === 0) return [];
    const marks = versionIds.map(() => '?').join(', ');
    return this.db.prepare(`
      SELECT c.version_id AS versionId, r.workflow_id AS workflowId, r.slot, c.text, c.kind FROM claims c
      JOIN reports r ON r.run_id = c.run_id
      WHERE c.version_id IN (${marks}) AND c.published = 1 AND c.verification_status = 'supported'
        AND r.workflow_id IN ('daily-pulse', 'wednesday-deep-dive') AND r.status IN ${SHOWN}
      ORDER BY r.slot, c.id`).all(...versionIds) as unknown as Finding[];
  }

  /** Earlier daily / deep-dive reports that already featured an item. */
  coveredIn(itemIds: readonly string[]): { itemId: string; workflowId: string; slot: string }[] {
    if (itemIds.length === 0) return [];
    const marks = itemIds.map(() => '?').join(', ');
    return this.db.prepare(`
      SELECT DISTINCT ri.item_id AS itemId, r.workflow_id AS workflowId, r.slot FROM report_items ri JOIN reports r ON r.id = ri.report_id
      WHERE ri.item_id IN (${marks}) AND r.workflow_id IN ('daily-pulse', 'wednesday-deep-dive') AND r.status IN ${SHOWN}
      ORDER BY r.slot`).all(...itemIds) as unknown as { itemId: string; workflowId: string; slot: string }[];
  }

  /** Themes of the latest earlier weekly report that published any. */
  previousThemes(beforeSlot: string): PreviousTheme[] {
    const report = this.db.prepare(`
      SELECT r.id, r.slot FROM reports r WHERE r.workflow_id = '${WEEKLY_WORKFLOW}' AND r.slot < ? AND r.status IN ${SHOWN}
        AND EXISTS (SELECT 1 FROM trends t WHERE t.report_id = r.id)
      ORDER BY r.slot DESC, r.revision DESC LIMIT 1`).get(beforeSlot) as { id: string; slot: string } | undefined;
    if (report === undefined) return [];
    return (this.db.prepare('SELECT title, maturity, evidence_strength AS evidenceStrength FROM trends WHERE report_id = ? ORDER BY position').all(report.id) as unknown as Omit<PreviousTheme, 'reportId' | 'slot'>[])
      .map((t) => ({ ...t, reportId: report.id, slot: report.slot }));
  }

  existingReport(slot: string): { id: string; revision: number; status: string } | null {
    const r = this.db.prepare(`SELECT id, revision, status FROM reports WHERE workflow_id = '${WEEKLY_WORKFLOW}' AND slot = ? ORDER BY revision DESC LIMIT 1`).get(slot) as
      | { id: string; revision: number; status: string }
      | undefined;
    return r ?? null;
  }

  insertReport(r: { id: string; slot: string; revision: number; runId: string; configVersion: string; status: string; windowStart: string; windowEnd: string; jsonPath: string | null; markdownPath: string | null; at: string }): void {
    this.db.prepare(`INSERT INTO reports (id, workflow_id, slot, revision, run_id, config_version, status, window_start, window_end, json_path, markdown_path, generated_at)
      VALUES (?, '${WEEKLY_WORKFLOW}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(r.id, r.slot, r.revision, r.runId, r.configVersion, r.status, r.windowStart, r.windowEnd, r.jsonPath, r.markdownPath, r.at);
  }

  insertReportItem(reportId: string, versionId: string, itemId: string, position: number, label: string): void {
    this.db.prepare('INSERT OR IGNORE INTO report_items (report_id, version_id, item_id, position, label) VALUES (?, ?, ?, ?, ?)').run(reportId, versionId, itemId, position, label);
  }

  saveSnapshot(s: { id: string; runId: string; slot: string; windowStart: string; windowEnd: string; priorStart: string; baseline: 'available' | 'unavailable'; json: string; at: string }): void {
    this.db.prepare(`INSERT INTO trend_snapshots (id, run_id, slot, window_start, window_end, prior_start, baseline, snapshot_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(s.id, s.runId, s.slot, s.windowStart, s.windowEnd, s.priorStart, s.baseline, s.json, s.at);
  }

  saveTrend(t: { id: string; reportId: string; snapshotId: string; position: number; title: string; maturity: string; evidenceStrength: string; distinctWorks: number; smallSample: boolean; supporting: string[]; contradicting: string[]; at: string }): void {
    this.db.prepare(`INSERT INTO trends (id, report_id, snapshot_id, position, title, maturity, evidence_strength, distinct_works, small_sample, supporting_item_ids_json, contradicting_item_ids_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(t.id, t.reportId, t.snapshotId, t.position, t.title, t.maturity, t.evidenceStrength, t.distinctWorks, t.smallSample ? 1 : 0, JSON.stringify(t.supporting), JSON.stringify(t.contradicting), t.at);
  }

  saveLabCandidate(c: { id: string; reportId: string; trendId: string | null; title: string; rationale: string; itemIds: string[]; at: string }): void {
    this.db.prepare('INSERT INTO lab_candidates (id, report_id, trend_id, title, rationale, item_ids_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(c.id, c.reportId, c.trendId, c.title, c.rationale, JSON.stringify(c.itemIds), c.at);
  }

  acquireLease(slot: string, holder: string, now: string, expiresAt: string): boolean {
    const res = this.db.prepare(`INSERT INTO workflow_leases (workflow_id, slot, holder, expires_at) VALUES ('${WEEKLY_WORKFLOW}', ?, ?, ?)
      ON CONFLICT (workflow_id, slot) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at WHERE workflow_leases.expires_at <= ?`)
      .run(slot, holder, expiresAt, now);
    return res.changes > 0;
  }

  releaseLease(slot: string, holder: string): void {
    this.db.prepare(`DELETE FROM workflow_leases WHERE workflow_id = '${WEEKLY_WORKFLOW}' AND slot = ? AND holder = ?`).run(slot, holder);
  }
}

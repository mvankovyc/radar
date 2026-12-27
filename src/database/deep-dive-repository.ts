import type { Db } from './db.ts';

/**
 * Persistence for the Wednesday Deep Dive. Candidate selection reuses the Daily Pulse scores
 * (no re-ranking): the latest stored score per version. A version that already appeared in a
 * deep dive (published, partial or limited) is never analysed again; a new arXiv version is a new
 * version and becomes eligible.
 */

export const DEEP_DIVE_WORKFLOW = 'wednesday-deep-dive';
const COVERED = `('published', 'partial', 'limited')`;

export interface DeepDiveCandidate {
  versionId: string;
  itemId: string;
  arxivId: string;
  versionNumber: number | null;
  title: string;
  abstract: string | null;
  canonicalUrl: string;
  publishedAt: string | null;
  versionDate: string | null;
  reviewStatus: string;
  firstSeenAt: string;
  total: number | null;
  disposition: string | null;
}

const SELECT = `
  SELECT v.id AS versionId, v.item_id AS itemId, i.arxiv_id AS arxivId, v.version_number AS versionNumber, v.title, v.abstract,
    i.canonical_url AS canonicalUrl, i.published_at AS publishedAt, v.version_date AS versionDate, i.review_status AS reviewStatus,
    v.first_seen_at AS firstSeenAt, s.total, s.disposition
  FROM item_versions v
  JOIN research_items i ON i.id = v.item_id
  LEFT JOIN scores s ON s.id = (SELECT s2.id FROM scores s2 WHERE s2.version_id = v.id ORDER BY s2.created_at DESC, s2.id DESC LIMIT 1)
  WHERE i.type = 'paper' AND i.arxiv_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM report_items ri JOIN reports r ON r.id = ri.report_id
                    WHERE ri.version_id = v.id AND r.workflow_id = '${DEEP_DIVE_WORKFLOW}' AND r.status IN ${COVERED} AND r.slot <> ?)`;

const ORDER = `ORDER BY s.total DESC, (s.disposition = 'deep_dive_candidate') DESC, COALESCE(v.version_date, i.published_at) DESC, v.id`;

export class DeepDiveRepository {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /**
   * Ranked, unanalysed papers first seen in (after, until]. Only rankable scores qualify.
   * `sameSlot`: a forced re-run of a slot may study that slot's paper again (cached analysis).
   */
  windowCandidates(after: string, until: string, limit: number, sameSlot: string | null): DeepDiveCandidate[] {
    return this.db.prepare(`${SELECT} AND s.rankable = 1 AND v.first_seen_at > ? AND v.first_seen_at <= ? ${ORDER} LIMIT ?`).all(sameSlot ?? '', after, until, limit) as unknown as DeepDiveCandidate[];
  }

  /** Backlog fallback: the best older ranked paper never analysed. */
  backlogCandidates(before: string, limit: number, sameSlot: string | null): DeepDiveCandidate[] {
    return this.db.prepare(`${SELECT} AND s.rankable = 1 AND v.first_seen_at <= ? ${ORDER} LIMIT ?`).all(sameSlot ?? '', before, limit) as unknown as DeepDiveCandidate[];
  }

  /** Manual pick (user priority override): the latest stored version of an arXiv id, covered or not. */
  byArxivId(arxivId: string): DeepDiveCandidate | null {
    const row = this.db.prepare(`
      SELECT v.id AS versionId, v.item_id AS itemId, i.arxiv_id AS arxivId, v.version_number AS versionNumber, v.title, v.abstract,
        i.canonical_url AS canonicalUrl, i.published_at AS publishedAt, v.version_date AS versionDate, i.review_status AS reviewStatus,
        v.first_seen_at AS firstSeenAt,
        (SELECT total FROM scores WHERE version_id = v.id ORDER BY created_at DESC, id DESC LIMIT 1) AS total,
        (SELECT disposition FROM scores WHERE version_id = v.id ORDER BY created_at DESC, id DESC LIMIT 1) AS disposition
      FROM item_versions v JOIN research_items i ON i.id = v.item_id
      WHERE i.arxiv_id = ? ORDER BY v.version_number DESC, v.first_seen_at DESC LIMIT 1`).get(arxivId) as DeepDiveCandidate | undefined;
    return row ?? null;
  }

  existingReport(slot: string): { id: string; revision: number; status: string } | null {
    const r = this.db.prepare(`SELECT id, revision, status FROM reports WHERE workflow_id = '${DEEP_DIVE_WORKFLOW}' AND slot = ? ORDER BY revision DESC LIMIT 1`).get(slot) as
      | { id: string; revision: number; status: string }
      | undefined;
    return r ?? null;
  }

  insertReport(r: { id: string; slot: string; revision: number; runId: string; configVersion: string; status: string; windowStart: string; windowEnd: string; jsonPath: string | null; markdownPath: string | null; at: string }): void {
    this.db.prepare(`INSERT INTO reports (id, workflow_id, slot, revision, run_id, config_version, status, window_start, window_end, json_path, markdown_path, generated_at)
      VALUES (?, '${DEEP_DIVE_WORKFLOW}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(r.id, r.slot, r.revision, r.runId, r.configVersion, r.status, r.windowStart, r.windowEnd, r.jsonPath, r.markdownPath, r.at);
  }

  insertReportItem(reportId: string, versionId: string, itemId: string, label: string): void {
    this.db.prepare('INSERT INTO report_items (report_id, version_id, item_id, position, label) VALUES (?, ?, ?, 1, ?)').run(reportId, versionId, itemId, label);
  }

  saveClaim(c: { id: string; runId: string; versionId: string; field: string; text: string; kind: string; evidenceIds: string[]; deterministicCheck: string; status: string; explanation: string | null; published: boolean; at: string }): void {
    this.db.prepare(`INSERT INTO claims (id, run_id, version_id, field, text, kind, evidence_ids_json, deterministic_check, verification_status, explanation, published, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(c.id, c.runId, c.versionId, c.field, c.text, c.kind, JSON.stringify(c.evidenceIds), c.deterministicCheck, c.status, c.explanation, c.published ? 1 : 0, c.at);
  }

  acquireLease(slot: string, holder: string, now: string, expiresAt: string): boolean {
    const res = this.db.prepare(`INSERT INTO workflow_leases (workflow_id, slot, holder, expires_at) VALUES ('${DEEP_DIVE_WORKFLOW}', ?, ?, ?)
      ON CONFLICT (workflow_id, slot) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at WHERE workflow_leases.expires_at <= ?`)
      .run(slot, holder, expiresAt, now);
    return res.changes > 0;
  }

  releaseLease(slot: string, holder: string): void {
    this.db.prepare(`DELETE FROM workflow_leases WHERE workflow_id = '${DEEP_DIVE_WORKFLOW}' AND slot = ? AND holder = ?`).run(slot, holder);
  }
}

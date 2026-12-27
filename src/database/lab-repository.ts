import { z } from 'zod';
import type { DocPageStore, StoredDocPage } from '../collectors/claude-code-docs.ts';
import type { Db } from './db.ts';

export const LAB_WORKFLOW = 'sunday-lab';
export const LAB_STATUSES = ['not_started', 'in_progress', 'completed', 'abandoned'] as const;
export type LabStatus = (typeof LAB_STATUSES)[number];

/** Sunday reports whose lesson counts as covered (the next Sunday moves on). */
const COVERED = `('published', 'partial')`;
export interface StoredLab { id: string; reportId: string; slot: string; title: string; status: LabStatus; sourceWorkflow: string; createdAt: string; updatedAt: string; itemIds: string[]; outcomes: { metric: string; value: string; note: string | null; recordedAt: string }[] }

const ids = z.array(z.string());
const docPageRow = z.object({ id: z.string(), path: z.string(), body: z.string(), contentHash: z.string(), etag: z.string().nullable(), lastModified: z.string().nullable(), firstRetrievedAt: z.string(), lastRetrievedAt: z.string() });
const labRow = z.object({ id: z.string(), report_id: z.string(), slot: z.string(), title: z.string(), status: z.enum(LAB_STATUSES), source_workflow: z.string(), created_at: z.string(), updated_at: z.string(), item_ids_json: z.string() });

/** Reads and writes for the Sunday Lab: lessons, documentation pages, labs and progress (parameterized SQL only). */
export class LabRepository implements DocPageStore {
  readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  /** Curriculum lessons covered by a published or partial Sunday report of another slot. */
  coveredLessons(exceptSlot: string): Set<string> {
    const rows = this.db.prepare(`SELECT DISTINCT lesson_id AS id FROM lesson_reports WHERE status IN ${COVERED} AND slot <> ?`).all(exceptSlot) as { id: string }[];
    return new Set(rows.map((r) => r.id));
  }

  saveLessonReport(l: { reportId: string; lessonId: string; slot: string; status: string; at: string }): void {
    this.db.prepare('INSERT INTO lesson_reports (report_id, lesson_id, slot, status, created_at) VALUES (?, ?, ?, ?, ?)').run(l.reportId, l.lessonId, l.slot, l.status, l.at);
  }

  saveDocClaim(c: { id: string; runId: string; reportId: string; part: 'theory' | 'self_check' | 'lab'; ref: string; text: string; kind: 'source_fact' | 'interpretation' | 'illustrative_example'; sources: unknown; check: string; verification: string; explanation: string | null; published: boolean; at: string }): void {
    this.db.prepare(`INSERT INTO doc_claims (id, run_id, report_id, part, ref, text, kind, sources_json, deterministic_check, verification_status, explanation, published, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(c.id, c.runId, c.reportId, c.part, c.ref, c.text, c.kind, JSON.stringify(c.sources), c.check, c.verification, c.explanation, c.published ? 1 : 0, c.at);
  }

  existingReport(slot: string): { id: string; revision: number; status: string } | null {
    const r = this.db.prepare(`SELECT id, revision, status FROM reports WHERE workflow_id = '${LAB_WORKFLOW}' AND slot = ? ORDER BY revision DESC LIMIT 1`).get(slot) as { id: string; revision: number; status: string } | undefined;
    return r ?? null;
  }

  insertReport(r: { id: string; slot: string; revision: number; runId: string; configVersion: string; status: string; windowStart: string; windowEnd: string; jsonPath: string | null; markdownPath: string | null; at: string }): void {
    this.db.prepare(`INSERT INTO reports (id, workflow_id, slot, revision, run_id, config_version, status, window_start, window_end, json_path, markdown_path, generated_at)
      VALUES (?, '${LAB_WORKFLOW}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(r.id, r.slot, r.revision, r.runId, r.configVersion, r.status, r.windowStart, r.windowEnd, r.jsonPath, r.markdownPath, r.at);
  }


  saveLab(l: { id: string; reportId: string; slot: string; title: string; specJson: string; at: string }): void {
    this.db.prepare(`INSERT INTO labs (id, report_id, slot, title, source_workflow, source_report_id, item_ids_json, spec_json, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'claude-code-docs', NULL, '[]', ?, 'not_started', ?, ?)`).run(l.id, l.reportId, l.slot, l.title, l.specJson, l.at, l.at);
  }

  listLabs(limit: number): StoredLab[] {
    const rows = this.db.prepare('SELECT id, report_id, slot, title, status, source_workflow, created_at, updated_at, item_ids_json FROM labs ORDER BY slot DESC, created_at DESC LIMIT ?').all(limit);
    return rows.map((raw) => this.toLab(labRow.parse(raw)));
  }

  getLab(id: string): StoredLab | null {
    const raw = this.db.prepare('SELECT id, report_id, slot, title, status, source_workflow, created_at, updated_at, item_ids_json FROM labs WHERE id = ?').get(id);
    return raw === undefined ? null : this.toLab(labRow.parse(raw));
  }

  /** User action only: workflows never call this. */
  setStatus(id: string, status: LabStatus, at: string): boolean {
    return this.db.prepare('UPDATE labs SET status = ?, updated_at = ? WHERE id = ?').run(status, at, id).changes > 0;
  }

  /** User action only: a measured result the user reports. */
  addOutcome(o: { id: string; labId: string; metric: string; value: string; note: string | null; at: string }): void {
    this.db.prepare('INSERT INTO lab_outcomes (id, lab_id, metric, value, note, recorded_at) VALUES (?, ?, ?, ?, ?, ?)').run(o.id, o.labId, o.metric, o.value, o.note, o.at);
    this.db.prepare('UPDATE labs SET updated_at = ? WHERE id = ?').run(o.at, o.labId);
  }

  labMetrics(id: string): string[] {
    const raw = this.db.prepare('SELECT spec_json FROM labs WHERE id = ?').get(id) as { spec_json: string } | undefined;
    if (raw === undefined) return [];
    const spec = z.object({ metrics: z.array(z.object({ name: z.string() })) }).safeParse(JSON.parse(raw.spec_json));
    return spec.success ? spec.data.metrics.map((m) => m.name) : [];
  }

  acquireLease(slot: string, holder: string, now: string, expiresAt: string): boolean {
    const res = this.db.prepare(`INSERT INTO workflow_leases (workflow_id, slot, holder, expires_at) VALUES ('${LAB_WORKFLOW}', ?, ?, ?)
      ON CONFLICT (workflow_id, slot) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at WHERE workflow_leases.expires_at <= ?`).run(slot, holder, expiresAt, now);
    return res.changes > 0;
  }

  releaseLease(slot: string, holder: string): void {
    this.db.prepare(`DELETE FROM workflow_leases WHERE workflow_id = '${LAB_WORKFLOW}' AND slot = ? AND holder = ?`).run(slot, holder);
  }

  /** The most recently retrieved stored copy of a documentation path. */
  latestDocPage(path: string): StoredDocPage | null {
    const r = this.db.prepare(`SELECT id, path, body, content_hash AS contentHash, etag, last_modified AS lastModified, first_retrieved_at AS firstRetrievedAt, last_retrieved_at AS lastRetrievedAt
      FROM doc_pages WHERE path = ? ORDER BY last_retrieved_at DESC, first_retrieved_at DESC LIMIT 1`).get(path);
    return r === undefined ? null : docPageRow.parse(r);
  }

  /** Store a fetched body; the same content again only refreshes its retrieval time and validators. */
  saveDocPage(p: { path: string; url: string; contentHash: string; body: string; bytes: number; etag: string | null; lastModified: string | null; at: string }): string {
    const id = `doc_${p.contentHash.slice(0, 24)}`;
    this.db.prepare(`INSERT INTO doc_pages (id, path, url, content_hash, body, bytes, etag, last_modified, first_retrieved_at, last_retrieved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (path, content_hash) DO UPDATE SET etag = excluded.etag, last_modified = excluded.last_modified, last_retrieved_at = excluded.last_retrieved_at`)
      .run(`${id}_${p.path.replace(/[^a-z0-9]+/g, '-')}`, p.path, p.url, p.contentHash, p.body, p.bytes, p.etag, p.lastModified, p.at, p.at);
    const row = this.db.prepare('SELECT id FROM doc_pages WHERE path = ? AND content_hash = ?').get(p.path, p.contentHash) as { id: string };
    return row.id;
  }

  touchDocPage(id: string, p: { etag: string | null; lastModified: string | null; at: string }): void {
    this.db.prepare('UPDATE doc_pages SET etag = ?, last_modified = ?, last_retrieved_at = ? WHERE id = ?').run(p.etag, p.lastModified, p.at, id);
  }

  private toLab(r: z.infer<typeof labRow>): StoredLab {
    const outcomes = this.db.prepare('SELECT metric, value, note, recorded_at AS recordedAt FROM lab_outcomes WHERE lab_id = ? ORDER BY recorded_at, id').all(r.id) as unknown as StoredLab['outcomes'];
    return { id: r.id, reportId: r.report_id, slot: r.slot, title: r.title, status: r.status, sourceWorkflow: r.source_workflow, createdAt: r.created_at, updatedAt: r.updated_at, itemIds: ids.parse(JSON.parse(r.item_ids_json)), outcomes };
  }
}

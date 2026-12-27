import type { AppConfig } from '../config/load.ts';
import { transaction, type Db } from '../database/db.ts';

/**
 * Retention of operational records (ARCHITECTURE: "allow deletion/retention policies while
 * preserving provenance and audit status"). Dry run by default. Never deleted: research items,
 * versions, sightings, topics, scores, claims, reports and report items, paper texts and their
 * evidence units, the budget ledger, agent runs, source health, trends, labs and lab outcomes.
 */

export interface RetentionRule {
  rule: string;
  description: string;
  cutoff: string;
  count: number;
}

interface RuleDef {
  rule: string;
  description: (days: number) => string;
  days: (r: AppConfig['settings']['retention']) => number;
  /** SQL `WHERE` part selecting the rows to delete; `?` is the cutoff. */
  table: string;
  where: string;
}

/** Tables with a foreign key to workflow_runs, read from the schema (so new tables are covered). */
function runReferences(db: Db): { table: string; column: string }[] {
  const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as { name: string }[]).map((t) => t.name);
  const refs: { table: string; column: string }[] = [];
  for (const t of tables) {
    if (!/^[a-z_0-9]+$/.test(t)) continue;
    for (const fk of db.prepare(`PRAGMA foreign_key_list(${t})`).all() as { table: string; from: string }[]) {
      if (fk.table === 'workflow_runs' && /^[a-z_0-9]+$/.test(fk.from)) refs.push({ table: t, column: fk.from });
    }
  }
  return refs;
}

/**
 * Fail closed: evidence is kept if its id occurs anywhere in a stored JSON document (a substring
 * test, so any field that cites it counts), or if its item version is shown in a report or was studied.
 */
const EVIDENCE_UNREFERENCED = `version_id NOT IN (SELECT version_id FROM paper_texts)
  AND version_id NOT IN (SELECT version_id FROM report_items)
  AND NOT EXISTS (SELECT 1 FROM claims c WHERE instr(c.evidence_ids_json, evidence.id) > 0)
  AND NOT EXISTS (SELECT 1 FROM scores s WHERE instr(s.brief_json, evidence.id) > 0)
  AND NOT EXISTS (SELECT 1 FROM trend_snapshots t WHERE instr(t.snapshot_json, evidence.id) > 0)
  AND NOT EXISTS (SELECT 1 FROM labs l WHERE instr(l.spec_json, evidence.id) > 0)
  AND NOT EXISTS (SELECT 1 FROM agent_runs a WHERE a.output_json IS NOT NULL AND instr(a.output_json, evidence.id) > 0)
  AND NOT EXISTS (SELECT 1 FROM role_output_cache r WHERE instr(r.output_json, evidence.id) > 0)`;

function rules(db: Db): RuleDef[] {
  const unreferenced = runReferences(db).map((r) => `NOT EXISTS (SELECT 1 FROM ${r.table} x WHERE x.${r.column} = workflow_runs.id)`).join(' AND ');
  return [
    {
      rule: 'fetch-log', table: 'source_fetches', days: (r) => r.fetchLogDays,
      description: (d) => `HTTP fetch log rows older than ${String(d)} days, except the newest row and the newest validator (ETag / Last-Modified) row per URL`,
      where: `started_at < ? AND id NOT IN (SELECT MAX(id) FROM source_fetches GROUP BY url)
        AND id NOT IN (SELECT MAX(id) FROM source_fetches WHERE error IS NULL AND (etag IS NOT NULL OR last_modified IS NOT NULL) GROUP BY url)`,
    },
    {
      rule: 'feed-decisions', table: 'feed_item_decisions', days: (r) => r.feedDecisionDays,
      description: (d) => `per-run feed relevance decisions of runs started more than ${String(d)} days ago`,
      where: `run_id IN (SELECT id FROM workflow_runs WHERE started_at < ?)`,
    },
    {
      rule: 'uncited-evidence', table: 'evidence', days: (r) => r.uncitedEvidenceDays,
      description: (d) => `evidence excerpts retrieved more than ${String(d)} days ago that nothing cites: no claim, score brief, trend snapshot, lab, agent run or cached output names them, and their item is in no report and has no stored paper text`,
      where: `retrieved_at < ? AND ${EVIDENCE_UNREFERENCED}`,
    },
    {
      rule: 'role-cache', table: 'role_output_cache', days: (r) => r.roleCacheDays,
      description: (d) => `cached role outputs older than ${String(d)} days (the agent run that produced each stays)`,
      where: `created_at < ?`,
    },
    {
      rule: 'skipped-runs', table: 'workflow_runs', days: (r) => r.skippedRunDays,
      description: (d) => `skipped workflow runs older than ${String(d)} days with no dependent record`,
      where: `status = 'skipped' AND started_at < ?${unreferenced === '' ? '' : ` AND ${unreferenced}`}`,
    },
    {
      rule: 'expired-leases', table: 'workflow_leases', days: () => 0,
      description: () => 'expired run leases',
      where: `expires_at < ?`,
    },
  ];
}

export function planRetention(db: Db, config: AppConfig, now: Date): RetentionRule[] {
  return rules(db).map((r) => {
    const days = r.days(config.settings.retention);
    const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM ${r.table} WHERE ${r.where}`).get(cutoff) as { n: number };
    return { rule: r.rule, description: r.description(days), cutoff, count: n };
  });
}

/** Deletes what `planRetention` counts, in one transaction, and records the run. */
export function applyRetention(db: Db, config: AppConfig, now: Date, runId: string): RetentionRule[] {
  const out: RetentionRule[] = [];
  transaction(db, () => {
    for (const r of rules(db)) {
      const days = r.days(config.settings.retention);
      const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
      const res = db.prepare(`DELETE FROM ${r.table} WHERE ${r.where}`).run(cutoff);
      out.push({ rule: r.rule, description: r.description(days), cutoff, count: Number(res.changes) });
    }
    db.prepare(`INSERT INTO workflow_runs (id, workflow_id, mode, config_version, started_at, finished_at, status, summary_json) VALUES (?, 'retention', 'live', ?, ?, ?, 'success', ?)`)
      .run(runId, config.configVersion, now.toISOString(), now.toISOString(), JSON.stringify(Object.fromEntries(out.map((x) => [x.rule, x.count]))));
  });
  return out;
}

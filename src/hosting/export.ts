import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { z } from 'zod';
import { budgetMonth, BudgetLedger } from '../budget/ledger.ts';
import { openItems, reviewHistory } from '../budget/review.ts';
import { expenseSummary } from '../budget/summary.ts';
import type { AppConfig } from '../config/load.ts';
import { currentSchemaVersion, type Db } from '../database/db.ts';
import { SCHEDULED_WORKFLOWS } from '../scheduling/scheduler.ts';
import { headline, readReportMarkdown, reportRows, SECTIONS } from '../ui/reports.ts';
import type { IdGenerator } from '../util/hash.ts';
import {
  expensesSchema, haltSchema, indexSchema, labsSchema, manifestSchema, reportFilePath, reportFileSchema, SITE_FORMAT, SITE_PATH,
  type IndexEntry, type ReportFile, type SiteIndex, type SiteManifest,
} from './site-schema.ts';

/**
 * `radar export`: writes `site-data/` for the phone app from the database and the report files
 * (docs/GITHUB_HOSTING.md, "Data for the phone"). Every file is validated with its schema before it
 * is written; file names come from code (section, date, revision). The whole folder is rebuilt in a
 * temporary sibling and swapped in, so a failed export never leaves a half-written folder.
 */

export interface ExportOptions {
  db: Db;
  config: AppConfig;
  reportsDir: string;
  outDir: string;
  now: Date;
  ids: IdGenerator;
  source: SiteManifest['source'];
  stateSequence: number | null;
}

export class ExportError extends Error {
  override name = 'ExportError';
}

function labFor(db: Db, reportId: string): ReportFile['lab'] {
  const lab = db.prepare('SELECT id, title, status, updated_at AS updatedAt, spec_json AS spec FROM labs WHERE report_id = ?').get(reportId) as { id: string; title: string; status: string; updatedAt: string; spec: string } | undefined;
  if (lab === undefined) return null;
  const outcomes = db.prepare('SELECT metric, value, note, recorded_at AS recordedAt FROM lab_outcomes WHERE lab_id = ? ORDER BY recorded_at, metric').all(lab.id) as { metric: string; value: string; note: string | null; recordedAt: string }[];
  let totalMinutes: number | null;
  try {
    const spec = JSON.parse(lab.spec) as { totalMinutes?: unknown };
    totalMinutes = typeof spec.totalMinutes === 'number' ? spec.totalMinutes : null;
  } catch {
    totalMinutes = null;
  }
  return { id: lab.id, title: lab.title, status: lab.status, updatedAt: lab.updatedAt, totalMinutes, outcomes: outcomes.map((o) => ({ ...o })) };
}

function prepareOut(outDir: string): void {
  const out = resolve(outDir);
  if (basename(out) !== 'site-data') throw new ExportError(`the export folder must be named site-data (got ${out})`);
  if (existsSync(out)) {
    const entries = readdirSync(out);
    if (entries.length > 0 && !entries.includes('manifest.json')) throw new ExportError(`${out} is not empty and holds no manifest.json: refusing to replace it`);
  }
}

export function exportSiteData(opts: ExportOptions): SiteManifest {
  prepareOut(opts.outDir);
  const out = resolve(opts.outDir);
  const tmp = join(dirname(out), `.site-data-${opts.ids('export').replace(/[^A-Za-z0-9_-]/g, '')}`);
  rmSync(tmp, { recursive: true, force: true });
  const files: SiteManifest['files'] = [];
  const write = <S extends z.ZodType>(path: string, schema: S, value: z.input<S>): void => {
    if (!SITE_PATH.test(path)) throw new ExportError(`invalid site-data path ${path}`);
    const parsed = schema.parse(value);
    const body = `${JSON.stringify(parsed)}\n`;
    const full = join(tmp, ...path.split('/'));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body, { flag: 'wx' });
    files.push({ path, sha256: createHash('sha256').update(body).digest('hex'), bytes: Buffer.byteLength(body) });
  };

  const { db, config } = opts;
  const tz = config.settings.timezone;
  try {
    mkdirSync(tmp, { recursive: true });
    const sections: SiteIndex['sections'] = [];
    const labs: { id: string; reportId: string; date: string; title: string; status: string; updatedAt: string; outcomes: number }[] = [];
    for (const def of SECTIONS) {
      const rows = reportRows(db, def.workflowId, tz, 20_000);
      const seen = new Set<string>();
      const reports: IndexEntry[] = [];
      for (const r of rows) {
        const latest = !seen.has(r.slot);
        seen.add(r.slot);
        const md = readReportMarkdown(r.markdownPath, opts.reportsDir);
        const lab = def.workflowId === 'sunday-lab' ? labFor(db, r.id) : null;
        const path = reportFilePath(def.section, r.date, r.revision);
        write(path, reportFileSchema, {
          format: SITE_FORMAT, reportId: r.id, section: def.section, workflowId: def.workflowId, date: r.date, slot: r.slot, revision: r.revision,
          status: r.status, generatedAt: r.generatedAt, markdown: md.ok ? md.markdown : null, unavailable: md.ok ? null : md.reason, lab,
        });
        if (lab !== null && latest) labs.push({ id: lab.id, reportId: r.id, date: r.date, title: lab.title, status: lab.status, updatedAt: lab.updatedAt, outcomes: lab.outcomes.length });
        const head = md.ok ? headline(md.markdown) : null;
        reports.push({ reportId: r.id, date: r.date, slot: r.slot, revision: r.revision, status: r.status, generatedAt: r.generatedAt, headline: head === null ? null : head.slice(0, 400), latest, path });
      }
      sections.push({ section: def.section, workflowId: def.workflowId, title: def.title, cadence: def.cadence, reports });
    }
    write('index.json', indexSchema, { format: SITE_FORMAT, sections });
    write('labs.json', labsSchema, { format: SITE_FORMAT, labs });

    const ledger = new BudgetLedger({ db, config: config.settings.budget, timeZone: tz, now: () => opts.now, ids: opts.ids });
    const current = budgetMonth(opts.now, tz);
    const first = expenseSummary(db, config, current, ledger);
    const earlier = first.history.map((h) => h.month).filter((m) => m !== current).slice(0, 11);
    const months = [first, ...earlier.map((m) => expenseSummary(db, config, m, ledger))];
    write('expenses.json', expensesSchema, {
      format: SITE_FORMAT, currentMonth: current, liveEnabled: config.settings.budget.liveEnabled, hostingMode: config.settings.hosting.mode, months,
      caps: Object.entries(config.settings.budget.workflows).map(([workflowId, c]) => ({ workflowId, capMicros: c.capMicros, maxRequests: c.maxRequests, maxInputTokens: c.maxInputTokens, maxOutputTokens: c.maxOutputTokens, deadlineSeconds: c.deadlineSeconds })),
      schedules: SCHEDULED_WORKFLOWS.map((w) => ({ workflowId: w, enabled: config.schedules.workflows[w].enabled, days: config.schedules.workflows[w].days, time: config.schedules.workflows[w].time })),
    });
    write('halt.json', haltSchema, {
      format: SITE_FORMAT,
      halted: ledger.haltReason(),
      open: openItems(db).map((i) => ({
        kind: i.kind, excessMicros: i.excessMicros,
        row: { id: i.row.id, createdAt: i.row.created_at, runId: i.row.run_id, workflowId: i.row.workflow_id, roleId: i.row.role_id, provider: i.row.provider, model: i.row.model, status: i.row.status, reservedMicros: i.row.reserved_cost_micros, actualMicros: i.row.actual_cost_micros, requestId: i.row.request_id, note: i.row.note },
      })),
      history: reviewHistory(db, 50).map((h) => ({ createdAt: h.createdAt, action: h.action, ledgerId: h.ledgerId, via: h.via, note: h.note })),
    });

    const manifest: SiteManifest = manifestSchema.parse({
      format: SITE_FORMAT, generatedAt: opts.now.toISOString(), source: opts.source, schemaVersion: currentSchemaVersion(db), configVersion: config.configVersion,
      stateSequence: opts.stateSequence, timezone: tz, files: [...files].sort((a, b) => a.path.localeCompare(b.path)),
    });
    writeFileSync(join(tmp, 'manifest.json'), `${JSON.stringify(manifest)}\n`, { flag: 'wx' });

    const old = `${out}.old-${String(process.pid)}`;
    rmSync(old, { recursive: true, force: true });
    if (existsSync(out)) renameSync(out, old);
    renameSync(tmp, out);
    rmSync(old, { recursive: true, force: true });
    return manifest;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

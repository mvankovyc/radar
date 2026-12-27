import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type { Db } from '../database/db.ts';
import { relocateReportFile } from '../reporting/write.ts';
import { localDate } from '../scheduling/slots.ts';
import { badge, page, type Section } from './layout.ts';
import { esc, renderMarkdown } from './markdown.ts';

/**
 * The four report sections. The list comes from the `reports` table (the source of truth); the
 * selected report is shown from its Markdown file, which code wrote under the reports directory.
 * A stored path outside that directory, or a missing or oversized file, is shown as unavailable.
 */

export interface SectionDef {
  section: Exclude<Section, 'home' | 'config'>;
  workflowId: 'daily-pulse' | 'wednesday-deep-dive' | 'weekly-intelligence' | 'sunday-lab';
  path: string;
  title: string;
  cadence: string;
  empty: string;
}

export const SECTIONS: SectionDef[] = [
  { section: 'daily', workflowId: 'daily-pulse', path: '/daily', title: 'Daily Pulse', cadence: 'every day', empty: 'npm run radar -- daily-pulse --llm openai' },
  { section: 'deep-dive', workflowId: 'wednesday-deep-dive', path: '/deep-dive', title: 'Wednesday Deep Dive', cadence: 'Wednesdays', empty: 'npm run radar -- wednesday-deep-dive --llm openai' },
  { section: 'saturday', workflowId: 'weekly-intelligence', path: '/saturday', title: 'Saturday Intelligence', cadence: 'Saturdays', empty: 'npm run radar -- weekly-intelligence --llm openai' },
  { section: 'sunday', workflowId: 'sunday-lab', path: '/sunday', title: 'Sunday Lab', cadence: 'Sundays', empty: 'npm run radar -- sunday-lab --llm openai (the next Claude Code lesson)' },
];

export interface ReportRow {
  id: string;
  slot: string;
  revision: number;
  status: string;
  markdownPath: string | null;
  generatedAt: string;
  date: string;
}

const MAX_MD_BYTES = 2 * 1024 * 1024;
const LIST_LIMIT = 90;

export function reportRows(db: Db, workflowId: string, timeZone: string, limit = LIST_LIMIT * 4): ReportRow[] {
  const rows = db.prepare(`SELECT id, slot, revision, status, markdown_path AS markdownPath, generated_at AS generatedAt FROM reports
    WHERE workflow_id = ? ORDER BY slot DESC, revision DESC LIMIT ?`).all(workflowId, limit) as Omit<ReportRow, 'date'>[];
  return rows.map((r) => ({ ...r, date: localDate(new Date(r.slot), timeZone) }));
}

/** Latest revision per slot, newest slot first. */
export function latestPerSlot(rows: ReportRow[]): ReportRow[] {
  const seen = new Set<string>();
  const out: ReportRow[] = [];
  for (const r of rows) {
    if (seen.has(r.slot)) continue;
    seen.add(r.slot);
    out.push(r);
  }
  return out;
}

export type MarkdownFile = { ok: true; markdown: string } | { ok: false; reason: string };

export function readReportMarkdown(path: string | null, reportsDir: string): MarkdownFile {
  if (path === null) return { ok: false, reason: 'no Markdown file was recorded for this report' };
  const root = resolve(reportsDir);
  let full = resolve(path);
  // A path written on another machine (or folder) is looked up under this reports directory by name.
  if (!full.startsWith(root + sep)) full = relocateReportFile(path, root) ?? full;
  if (!full.startsWith(root + sep) || !full.endsWith('.md')) return { ok: false, reason: 'the recorded file is outside the reports directory, so it is not shown' };
  let size: number;
  try {
    size = statSync(full).size;
  } catch {
    return { ok: false, reason: 'the report file is missing (it may have been moved or deleted)' };
  }
  if (size > MAX_MD_BYTES) return { ok: false, reason: 'the report file is too large to show' };
  const buf = Buffer.alloc(size);
  const fd = openSync(full, 'r');
  try {
    readSync(fd, buf, 0, size, 0);
  } finally {
    closeSync(fd);
  }
  return { ok: true, markdown: buf.toString('utf8') };
}

/** The first second-level heading, unescaped and without list numbering: the report's lead item. */
export function headline(markdown: string): string | null {
  const line = markdown.split(/\r?\n/).find((l) => l.startsWith('## '));
  if (line === undefined) return null;
  return line.slice(3).replace(/\\(.)/g, '$1').replace(/^\d+\.\s+/, '').trim() || null;
}

function labPanel(db: Db, reportId: string): string {
  const lab = db.prepare('SELECT id, title, status, updated_at AS updatedAt, spec_json AS spec FROM labs WHERE report_id = ?').get(reportId) as { id: string; title: string; status: string; updatedAt: string; spec: string } | undefined;
  if (lab === undefined) return '';
  const outcomes = db.prepare('SELECT metric, value, note, recorded_at AS at FROM lab_outcomes WHERE lab_id = ? ORDER BY recorded_at').all(lab.id) as { metric: string; value: string; note: string | null; at: string }[];
  let minutes: number | null;
  try {
    const spec = JSON.parse(lab.spec) as { totalMinutes?: unknown };
    minutes = typeof spec.totalMinutes === 'number' ? spec.totalMinutes : null;
  } catch {
    minutes = null;
  }
  const rows = outcomes.length === 0 ? '<p class="muted small">No results recorded yet.</p>'
    : `<div class="table"><table><thead><tr><th>Metric</th><th>Your value</th><th>Note</th><th>Recorded (UTC)</th></tr></thead><tbody>${outcomes.map((o) => `<tr><td><code>${esc(o.metric)}</code></td><td>${esc(o.value)}</td><td>${esc(o.note ?? '')}</td><td>${esc(o.at.slice(0, 16))}</td></tr>`).join('')}</tbody></table></div>`;
  return `<section class="card"><h3>Your progress ${badge(lab.status)}</h3>
<p class="small">${esc(lab.title)}${minutes === null ? '' : ` · about ${String(minutes)} min`} · updated ${esc(lab.updatedAt.slice(0, 16))} UTC</p>${rows}
<p class="muted small">Record progress with <code>npm run radar -- lab --id ${esc(lab.id)} --status in_progress</code> or <code>--metric NAME --value V</code>.</p></section>`;
}

/** A section page: the list of report dates and the selected (default: newest) report. */
export function sectionPage(db: Db, def: SectionDef, opts: { timeZone: string; reportsDir: string; date: string | null; revision: number | null }): { status: number; html: string } {
  const rows = reportRows(db, def.workflowId, opts.timeZone);
  const slots = latestPerSlot(rows).slice(0, LIST_LIMIT);
  if (slots.length === 0) {
    return { status: 200, html: page(def.title, def.section, `<h1>${esc(def.title)}</h1><div class="card"><p>No ${esc(def.title)} report yet (${esc(def.cadence)}).</p><p class="muted small">Reports appear here once a run publishes one, for example <code>${esc(def.empty)}</code>, or when the scheduler is enabled.</p></div>`) };
  }
  const date = opts.date ?? slots[0]?.date ?? '';
  const ofDate = rows.filter((r) => r.date === date);
  if (ofDate.length === 0) return { status: 404, html: page(def.title, def.section, `<h1>${esc(def.title)}</h1><p>No report for ${esc(date)}. <a href="${def.path}">Show the latest</a></p>`) };
  const chosen = opts.revision === null ? ofDate[0] : ofDate.find((r) => r.revision === opts.revision);
  if (chosen === undefined) return { status: 404, html: page(def.title, def.section, `<h1>${esc(def.title)}</h1><p>No revision ${esc(opts.revision)} for ${esc(date)}. <a href="${def.path}/${esc(date)}">Show the latest revision</a></p>`) };

  const list = `<aside aria-label="${esc(def.title)} reports"><ol>${slots.map((s) => `<li><a href="${def.path}/${esc(s.date)}"${s.date === date ? ' aria-current="page"' : ''}><span class="date">${esc(s.date)}</span>${badge(s.status)}${s.revision > 1 ? ` <span class="muted small">rev ${String(s.revision)}</span>` : ''}</a></li>`).join('')}</ol>${slots.length === LIST_LIMIT ? `<p class="muted small">Newest ${String(LIST_LIMIT)} shown.</p>` : ''}</aside>`;
  const revs = ofDate.length < 2 ? '' : `<div class="revs" aria-label="Revisions"><span class="muted small">Revisions:</span>${[...ofDate].reverse().map((r) => (r.id === chosen.id ? `<span class="cur">${String(r.revision)} ${badge(r.status)}</span>` : `<a href="${def.path}/${esc(r.date)}?rev=${String(r.revision)}">${String(r.revision)} ${badge(r.status)}</a>`)).join('')}${chosen.revision !== ofDate[0]?.revision ? '<span class="muted small">(not the latest)</span>' : ''}</div>`;
  const file = readReportMarkdown(chosen.markdownPath, opts.reportsDir);
  const meta = `<p class="small muted">${badge(chosen.status)} · revision ${String(chosen.revision)} · generated ${esc(chosen.generatedAt.slice(0, 16).replace('T', ' '))} UTC · report <code>${esc(chosen.id)}</code></p>`;
  const body = file.ok ? `<article>${renderMarkdown(file.markdown)}</article>` : `<div class="banner warn" role="alert">This report cannot be shown: ${esc(file.reason)}.</div>`;
  const panel = def.workflowId === 'sunday-lab' ? labPanel(db, chosen.id) : '';
  return { status: 200, html: page(`${def.title} ${date}`, def.section, `<h1>${esc(def.title)}</h1><div class="layout">${list}<div>${revs}${meta}${panel}${body}</div></div>`) };
}

/** Home: the latest report of each section. */
export function sectionSummaries(db: Db, timeZone: string, reportsDir: string): { def: SectionDef; latest: ReportRow | null; headline: string | null; count: number }[] {
  return SECTIONS.map((def) => {
    const slots = latestPerSlot(reportRows(db, def.workflowId, timeZone));
    const latest = slots[0] ?? null;
    let head: string | null = null;
    if (latest !== null) {
      const f = readReportMarkdown(latest.markdownPath, reportsDir);
      head = f.ok ? headline(f.markdown) : null;
    }
    return { def, latest, headline: head, count: slots.length };
  });
}

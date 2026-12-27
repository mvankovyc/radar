import { budgetMonth, BudgetLedger, formatMicros } from '../budget/ledger.ts';
import { expenseSummary } from '../budget/summary.ts';
import { openItems, reviewHistory, type OpenItem } from '../budget/review.ts';
import { opsSummary } from '../commands/schedule.ts';
import type { AppConfig } from '../config/load.ts';
import type { Db } from '../database/db.ts';
import { SCHEDULED_WORKFLOWS } from '../scheduling/scheduler.ts';
import type { IdGenerator } from '../util/hash.ts';
import { haltBanner, page } from './layout.ts';
import { esc } from './markdown.ts';

/**
 * Configuration section: expenses, the halt state and the manual budget actions, the ledger
 * records, and the effective settings (read-only: edit the files in config/ and restart).
 */

export interface ConfigPageDeps {
  db: Db;
  config: AppConfig;
  now: () => Date;
  ids: IdGenerator;
  csrfToken: string;
  /** Set on a mirror PC (hosting.mode mirror): the page is read-only and says why. */
  mirrorNote?: string | null;
}


function itemCard(i: OpenItem, csrf: string, mirrorNote: string | null): string {
  const r = i.row;
  const rows: [string, string][] = [
    ['Ledger id', r.id], ['Created', r.created_at], ['Run', r.run_id], ['Workflow / role', `${r.workflow_id} / ${r.role_id}`],
    ['Model', `${r.provider} ${r.model} (prices ${r.pricing_version})`], ['Request id', r.request_id ?? 'none'],
    ['Reserved', `${formatMicros(r.reserved_cost_micros)}; ${String(r.reserved_input_tokens)} in / ${String(r.reserved_output_tokens)} out tokens`],
  ];
  if (i.kind === 'overage') {
    rows.push(['Actual', `${formatMicros(r.actual_cost_micros ?? 0)}; ${String(r.actual_input_tokens ?? 0)} in / ${String(r.actual_output_tokens ?? 0)} out tokens`]);
    rows.push(['Excess', `${formatMicros(i.excessMicros ?? 0)}; ${String(i.excessOutputTokens ?? 0)} output tokens over the maximum`]);
  }
  rows.push(['Note', r.note ?? '-']);
  const dl = `<dl>${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`;
  const hidden = `<input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="id" value="${esc(r.id)}">`;
  const form = mirrorNote !== null ? `<p class="muted small">Read-only on this mirror PC: ${esc(mirrorNote)}</p>` : i.kind === 'overage'
    ? `<form method="post" action="/budget/review">${hidden}
<label>What did you check or fix? (required)<br><textarea name="note" rows="2" minlength="3" maxlength="500" required placeholder="e.g. updated gpt-6-luna prices in config/models.json"></textarea></label>
<label><input type="checkbox" name="confirm" value="yes" required> I have checked the cause; release the halt. The actual cost keeps counting.</label>
<div class="buttons"><button type="submit">Mark reviewed and release halt</button></div></form>`
    : `<form method="post" action="/budget/settle">${hidden}
<label>Cost on the provider's usage page, USD (for "Settle with this cost")<br><input type="text" name="cost" inputmode="decimal" pattern="\\d{1,6}(\\.\\d{1,6})?" placeholder="0.0012"></label>
<label>Note (required)<br><textarea name="note" rows="2" minlength="3" maxlength="500" required placeholder="e.g. from the OpenAI usage page, 2026-12-26"></textarea></label>
<label><input type="checkbox" name="confirm" value="yes" required> I have checked the provider's usage page.</label>
<div class="buttons"><button type="submit" name="mode" value="cost">Settle with this cost</button><button class="secondary" type="submit" name="mode" value="not_billed">Not billed</button></div></form>`;
  const explain = i.kind === 'overage'
    ? '<p class="muted">The provider reported more than the worst-case reservation, so every paid call is refused. Fix the cause first (usually prices in config/models.json), then mark it reviewed. The ledger row is not changed.</p>'
    : '<p class="muted">The outcome of this request is unknown (timeout or transport error), so its full reservation counts against this month. Look it up on the provider\'s usage page and record the figure. A cost above the reservation becomes an overage.</p>';
  return `<section class="card"><div class="kind ${i.kind}">${i.kind === 'overage' ? 'OVERAGE - HALTS PAID CALLS' : 'UNCERTAIN'}</div>${explain}${dl}${form}</section>`;
}

function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y ?? 2000, (m ?? 1) - 1 + delta, 15));
  return budgetMonth(d, 'UTC');
}

function expenses(deps: ConfigPageDeps, month: string, ledger: BudgetLedger): string {
  const s = expenseSummary(deps.db, deps.config, month, ledger);
  const cap = s.monthlyCapMicros;
  const usage = s.usage;
  const pct = cap === 0 ? 0 : Math.min(100, Math.round((usage.committedCostMicros / cap) * 100));
  const byWorkflow = s.byWorkflow.map((r) => ({ w: r.workflowId, runs: r.runs, calls: r.calls, committed: r.committedMicros, actual: r.actualMicros, cap: r.capPerRunMicros }));
  const byModel = s.byModel.map((r) => ({ model: r.model, calls: r.calls, committed: r.committedMicros, tin: r.inputTokens, tout: r.outputTokens }));
  const history = s.history.map((h) => ({ month: h.month, calls: h.calls, committed: h.committedMicros }));
  const wfRows = byWorkflow.length === 0 ? '<p class="muted">No paid calls this month.</p>'
    : `<div class="table"><table><thead><tr><th>Workflow</th><th class="num">Runs</th><th class="num">Paid calls</th><th class="num">Committed</th><th class="num">Actual</th><th class="num">Avg per run</th><th class="num">Cap per run</th></tr></thead><tbody>${byWorkflow.map((r) => {
      const c = r.cap;
      return `<tr><td>${esc(r.w)}</td><td class="num">${String(r.runs)}</td><td class="num">${String(r.calls)}</td><td class="num">${esc(formatMicros(r.committed))}</td><td class="num">${esc(formatMicros(r.actual))}</td><td class="num">${esc(formatMicros(Math.round(r.committed / Math.max(1, r.runs))))}</td><td class="num">${c === null ? '-' : esc(formatMicros(c))}</td></tr>`;
    }).join('')}</tbody></table></div>`;
  const modelRows = byModel.length === 0 ? '' : `<h3>By model</h3><div class="table"><table><thead><tr><th>Model</th><th class="num">Paid calls</th><th class="num">Input tokens</th><th class="num">Output tokens</th><th class="num">Committed</th></tr></thead><tbody>${byModel.map((r) => `<tr><td>${esc(r.model)}</td><td class="num">${String(r.calls)}</td><td class="num">${r.tin.toLocaleString('en-US')}</td><td class="num">${r.tout.toLocaleString('en-US')}</td><td class="num">${esc(formatMicros(r.committed))}</td></tr>`).join('')}</tbody></table></div>`;
  const histRows = history.length === 0 ? '' : `<h3>By month</h3><div class="table"><table><thead><tr><th>Month</th><th class="num">Paid calls</th><th class="num">Committed</th><th class="num">Share of cap</th></tr></thead><tbody>${history.map((h) => `<tr><td><a href="/config?month=${esc(h.month)}#expenses">${esc(h.month)}</a></td><td class="num">${String(h.calls)}</td><td class="num">${esc(formatMicros(h.committed))}</td><td class="num">${cap === 0 ? '-' : `${((h.committed / cap) * 100).toFixed(1)}%`}</td></tr>`).join('')}</tbody></table></div>`;
  return `<h2 id="expenses">Expenses, ${esc(month)}</h2>
<p><a href="/config?month=${esc(shiftMonth(month, -1))}#expenses">&larr; ${esc(shiftMonth(month, -1))}</a> &nbsp; <a href="/config?month=${esc(shiftMonth(month, 1))}#expenses">${esc(shiftMonth(month, 1))} &rarr;</a></p>
<div class="card"><p style="margin:0">Committed <strong>${esc(formatMicros(usage.committedCostMicros))}</strong> of the monthly cap ${esc(formatMicros(cap))} (${String(pct)}%)</p>
<div class="meter" role="img" aria-label="${String(pct)}% of the monthly cap"><span style="width:${String(pct)}%"></span></div>
<p class="small muted" style="margin:0">Actual ${esc(formatMicros(usage.actualCostMicros))} · ${String(usage.requests)} paid call(s) · ${String(usage.uncertain)} uncertain · ${String(usage.overages)} overage(s). Committed counts the full reservation of calls still open or uncertain. Mock-model runs are free and not counted.</p></div>
<h3>By workflow</h3>${wfRows}${modelRows}${histRows}`;
}

function ledgerRecords(db: Db, month: string): string {
  const records = db.prepare(`SELECT id, created_at, workflow_id, role_id, provider, model, status, reserved_cost_micros, actual_cost_micros, actual_input_tokens, actual_output_tokens, note
    FROM budget_ledger WHERE month = ? ORDER BY created_at DESC, id DESC LIMIT 200`).all(month) as {
    id: string; created_at: string; workflow_id: string; role_id: string; provider: string; model: string; status: string; reserved_cost_micros: number;
    actual_cost_micros: number | null; actual_input_tokens: number | null; actual_output_tokens: number | null; note: string | null;
  }[];
  const head = `<h2 id="ledger">Ledger records, ${esc(month)} (${String(records.length)}${records.length === 200 ? ', newest 200' : ''})</h2>`;
  if (records.length === 0) return `${head}<p class="muted">No records this month.</p>`;
  return `${head}<div class="table"><table><thead><tr><th>Created (UTC)</th><th>Workflow / role</th><th>Model</th><th>Status</th><th class="num">Reserved</th><th class="num">Actual</th><th class="num">Tokens in / out</th><th>Note</th></tr></thead><tbody>${records.map((r) => `<tr><td>${esc(r.created_at.slice(0, 19))}</td><td>${esc(r.workflow_id)} / ${esc(r.role_id)}</td><td>${esc(r.provider)} ${esc(r.model)}</td><td>${esc(r.status)}</td><td class="num">${esc(formatMicros(r.reserved_cost_micros))}</td><td class="num">${r.actual_cost_micros === null ? '-' : esc(formatMicros(r.actual_cost_micros))}</td><td class="num">${r.actual_input_tokens === null ? '-' : `${String(r.actual_input_tokens)} / ${String(r.actual_output_tokens ?? 0)}`}</td><td>${esc((r.note ?? '').slice(0, 160))}</td></tr>`).join('')}</tbody></table></div>`;
}

function settings(config: AppConfig): string {
  const b = config.settings.budget;
  const caps = `<div class="table"><table><thead><tr><th>Workflow</th><th class="num">Cost cap per run</th><th class="num">Max paid calls</th><th class="num">Input / output tokens</th><th class="num">Deadline</th></tr></thead><tbody>${Object.entries(b.workflows).map(([w, c]) => `<tr><td>${esc(w)}</td><td class="num">${esc(formatMicros(c.capMicros))}</td><td class="num">${String(c.maxRequests)}</td><td class="num">${c.maxInputTokens.toLocaleString('en-US')} / ${c.maxOutputTokens.toLocaleString('en-US')}</td><td class="num">${String(c.deadlineSeconds)} s</td></tr>`).join('')}</tbody></table></div>`;
  const sch = config.schedules;
  const schedule = `<div class="table"><table><thead><tr><th>Workflow</th><th>Scheduled</th><th>Days</th><th>Local time</th></tr></thead><tbody>${SCHEDULED_WORKFLOWS.map((w) => { const s = sch.workflows[w]; return `<tr><td>${esc(w)}</td><td>${s.enabled ? 'enabled' : 'disabled'}</td><td>${esc(s.days)}</td><td>${esc(s.time)}</td></tr>`; }).join('')}</tbody></table></div>
<p class="small muted">Time zone ${esc(config.settings.timezone)} · catch-up ${esc(sch.catchUp)} · up to ${String(sch.runner.maxAttempts)} attempts per slot, ${String(sch.runner.retryAfterMinutes)} min apart.</p>`;
  const m = config.models;
  let models = '<p class="muted">No config/models.json: live model calls are refused.</p>';
  if (m !== null) {
    const roleRows = Object.entries(m.roles)
      .map(([role, r]) => `<tr><td>${esc(role)}</td><td>${esc(r.model ?? 'not set')}</td><td>${esc(r.reasoningEffort ?? '-')}</td><td>all workflows</td></tr>`);
    for (const [wf, roles] of Object.entries(m.workflowRoles ?? {})) {
      for (const [role, r] of Object.entries(roles)) roleRows.push(`<tr><td>${esc(role)}</td><td>${esc(r.model ?? 'not set')}</td><td>${esc(r.reasoningEffort ?? '-')}</td><td>${esc(wf)} only</td></tr>`);
    }
    const priceRows = Object.entries(m.pricing).map(([model, p]) => `<tr><td>${esc(model)}</td><td class="num">${esc(formatMicros(p.inputMicrosPerMillionTokens))}</td><td class="num">${p.cachedInputMicrosPerMillionTokens === null ? '-' : esc(formatMicros(p.cachedInputMicrosPerMillionTokens))}</td><td class="num">${esc(formatMicros(p.outputMicrosPerMillionTokens))}</td><td>${esc(p.verifiedAt)}</td><td><a href="${esc(p.sourceUrl)}" rel="noopener noreferrer">source</a></td></tr>`).join('');
    models = `<div class="table"><table><thead><tr><th>Role</th><th>Model</th><th>Reasoning effort</th><th>Applies to</th></tr></thead><tbody>${roleRows.join('')}</tbody></table></div>
<h3>Prices per million tokens (${esc(m.pricingVersion)})</h3><div class="table"><table><thead><tr><th>Model</th><th class="num">Input</th><th class="num">Cached input</th><th class="num">Output</th><th>Verified</th><th>Price page</th></tr></thead><tbody>${priceRows}</tbody></table></div>`;
  }
  return `<h2 id="settings">Settings</h2>
<div class="card"><dl><dt>Live paid calls</dt><dd>${b.liveEnabled ? '<strong>enabled</strong> (budget.liveEnabled)' : 'disabled (budget.liveEnabled is false): only mock runs are possible'}</dd>
<dt>Monthly cap</dt><dd>${esc(formatMicros(b.monthlyCapMicros))}</dd><dt>Config version</dt><dd><code>${esc(config.configVersion)}</code></dd></dl>
<p class="small muted" style="margin:0">Read-only. Change the files in <code>config/</code>, check them with <code>npm run radar -- config:check</code>, then restart <code>radar ui</code>.</p></div>
<h3>Caps per run</h3>${caps}<h3>Schedule</h3>${schedule}<h3>Models</h3>${models}`;
}

export const DONE_MESSAGES: Record<string, string> = {
  reviewed: 'Overage marked reviewed. Its actual cost still counts; the halt is lifted if no other overage is open.',
  settled: 'Uncertain reservation settled with the cost you entered.',
  settled_overage: 'The cost you entered is above the reservation, so it is now an overage and paid calls are halted until you review it.',
  not_billed: 'Uncertain reservation settled as not billed.',
};

export function configPage(deps: ConfigPageDeps, month: string, notice: { kind: 'ok' | 'error'; text: string } | null): string {
  const { db, config } = deps;
  const now = deps.now();
  const ledger = new BudgetLedger({ db, config: config.settings.budget, timeZone: config.settings.timezone, now: () => now, ids: deps.ids });
  const items = openItems(db);
  const history = reviewHistory(db, 50);
  const parts = ['<h1>Configuration</h1>', haltBanner(ledger.haltReason())];
  if (deps.mirrorNote != null) parts.push(`<div class="banner warn" role="status">${esc(deps.mirrorNote)}</div>`);
  if (notice !== null) parts.push(`<div class="banner ${notice.kind === 'ok' ? 'good' : 'bad'}" role="${notice.kind === 'ok' ? 'status' : 'alert'}">${esc(notice.text)}</div>`);
  parts.push(`<p class="small toc"><a href="#expenses">Expenses</a> · <a href="#review">Halt and review (${String(items.length)})</a> · <a href="#ledger">Ledger records</a> · <a href="#settings">Settings</a> · <a href="#operations">Operations</a></p>`);
  parts.push(expenses(deps, month, ledger));
  parts.push(`<h2 id="review">Halt and review: needs you (${String(items.length)})</h2>`, items.length === 0 ? '<p class="muted">Nothing needs review. An overage (the provider charged more than the reservation) halts all paid calls until you review it here; an uncertain call (timeout) keeps its reservation until you settle it.</p>' : items.map((i) => itemCard(i, deps.csrfToken, deps.mirrorNote ?? null)).join(''));
  parts.push('<h3>Your actions</h3>', history.length === 0 ? '<p class="muted">None yet.</p>' : `<div class="table"><table><thead><tr><th>When (UTC)</th><th>Action</th><th>Ledger id</th><th>Via</th><th>Note</th></tr></thead><tbody>${history.map((h) => `<tr><td>${esc(h.createdAt.slice(0, 19))}</td><td>${esc(h.action)}</td><td>${esc(h.ledgerId)}</td><td>${esc(h.via)}</td><td>${esc(h.note)}</td></tr>`).join('')}</tbody></table></div>`);
  parts.push(ledgerRecords(db, month));
  parts.push(settings(config));
  parts.push(`<h2 id="operations">Operations</h2><pre>${esc(opsSummary(db, config, now, 14).join('\n'))}</pre>`);
  return page('Configuration', 'config', parts.join('\n'));
}

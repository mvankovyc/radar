import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { budgetMonth, BudgetLedger, formatMicros } from '../budget/ledger.ts';
import { BudgetReviewError, openItems, reviewOverage, settleUncertain } from '../budget/review.ts';
import type { AppConfig } from '../config/load.ts';
import type { Db } from '../database/db.ts';
import type { IdGenerator } from '../util/hash.ts';
import { configPage, DONE_MESSAGES } from './config-page.ts';
import { badge, haltBanner, page } from './layout.ts';
import { esc } from './markdown.ts';
import { SECTIONS, sectionPage, sectionSummaries } from './reports.ts';

/**
 * Local MVP UI (user decisions 2026-12-25): Home, the four report sections (Daily Pulse, Wednesday
 * Deep Dive, Saturday Intelligence, Sunday Lab) and Configuration (expenses, halt and the manual
 * budget actions, ledger records, settings, operations). Server-rendered HTML, no scripts, no
 * external assets, no outbound requests. Bound to 127.0.0.1 only. Every state change is a POST that
 * needs the per-process CSRF token, a matching Host (DNS-rebinding guard) and, when the browser
 * sends them, a same-origin Origin / Sec-Fetch-Site. All stored and report text is escaped. The
 * only actions are the budget review / settle functions the CLI uses; everything else is read-only.
 */

export interface UiRequest {
  method: string;
  url: string;
  headers: Record<string, string | undefined>;
  body: string;
}

export interface UiResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface UiDeps {
  db: Db;
  config: AppConfig;
  now: () => Date;
  ids: IdGenerator;
  port: number;
  csrfToken: string;
  /** Root of the report files; stored report paths outside it are not shown. */
  reportsDir: string;
  /** Set on a mirror PC (hosting.mode mirror): budget actions are refused and the pages say why. */
  mirrorNote?: string | null;
}

const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

function homePage(deps: UiDeps): string {
  const now = deps.now();
  const tz = deps.config.settings.timezone;
  const ledger = new BudgetLedger({ db: deps.db, config: deps.config.settings.budget, timeZone: tz, now: () => now, ids: deps.ids });
  const usage = ledger.monthUsage();
  const pending = openItems(deps.db).length;
  const cards = sectionSummaries(deps.db, tz, deps.reportsDir).map(({ def, latest, headline, count }) => `<section class="card"><h2><a href="${def.path}">${esc(def.title)}</a></h2>${
    latest === null ? `<p class="muted">No report yet (${esc(def.cadence)}).</p>`
      : `<p style="margin:0 0 .4rem"><strong>${esc(latest.date)}</strong> ${badge(latest.status)}${latest.revision > 1 ? ` <span class="muted small">rev ${String(latest.revision)}</span>` : ''}</p>${headline === null ? '' : `<p style="margin:0 0 .4rem">${esc(headline)}</p>`}<p class="muted small" style="margin:0">${String(count)} report date(s) · <a href="${def.path}/${esc(latest.date)}">Read</a></p>`
  }</section>`).join('');
  const month = budgetMonth(now, tz);
  const money = `<section class="card"><h2><a href="/config">Configuration</a></h2><p style="margin:0 0 .4rem">${esc(month)}: <strong>${esc(formatMicros(usage.committedCostMicros))}</strong> of ${esc(formatMicros(deps.config.settings.budget.monthlyCapMicros))} · ${String(usage.requests)} paid call(s)</p><p class="small muted" style="margin:0">Live calls ${deps.config.settings.budget.liveEnabled ? 'enabled' : 'disabled'} · ${pending === 0 ? 'nothing to review' : `<a href="/config#review">${String(pending)} budget record(s) need your review</a>`}</p></section>`;
  const mirror = deps.mirrorNote == null ? '' : `<div class="banner warn" role="status">${esc(deps.mirrorNote)}</div>`;
  return page('Home', 'home', `<h1>AI Engineering Research Radar</h1>${haltBanner(ledger.haltReason())}${mirror}<div class="grid">${cards}${money}</div>`);
}

function html(status: number, body: string): UiResponse {
  return { status, headers: { ...SECURITY_HEADERS, 'content-type': 'text/html; charset=utf-8' }, body };
}

function text(status: number, body: string): UiResponse {
  return { status, headers: { ...SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8' }, body };
}

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function createUiHandler(deps: UiDeps): (req: UiRequest) => UiResponse {
  const allowedHosts = new Set([`127.0.0.1:${String(deps.port)}`, `localhost:${String(deps.port)}`]);
  const allowedOrigins = new Set([...allowedHosts].map((h) => `http://${h}`));
  return (req) => {
    if (!allowedHosts.has(req.headers.host ?? '')) return text(421, 'Unknown host. Open the address printed by radar ui.');
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
    const currentMonth = budgetMonth(deps.now(), deps.config.settings.timezone);
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (url.pathname === '/') return html(200, homePage(deps));
      if (url.pathname === '/budget') return { status: 308, headers: { ...SECURITY_HEADERS, location: `/config${url.search}` }, body: '' };
      if (url.pathname === '/config') {
        const m = url.searchParams.get('month') ?? currentMonth;
        if (!MONTH_RE.test(m)) return text(400, 'month must be YYYY-MM');
        const done = url.searchParams.get('done');
        const notice = done !== null && done in DONE_MESSAGES ? { kind: 'ok' as const, text: DONE_MESSAGES[done] ?? '' } : null;
        return html(200, configPage(deps, m, notice));
      }
      for (const def of SECTIONS) {
        const m = new RegExp(`^${def.path}(?:/(\\d{4}-\\d{2}-\\d{2}))?/?$`).exec(url.pathname);
        if (m === null) continue;
        const revText = url.searchParams.get('rev');
        if (revText !== null && !/^[1-9]\d{0,3}$/.test(revText)) return text(400, 'rev must be a revision number');
        const out = sectionPage(deps.db, def, { timeZone: deps.config.settings.timezone, reportsDir: deps.reportsDir, date: m[1] ?? null, revision: revText === null ? null : Number(revText) });
        return html(out.status, out.html);
      }
      return html(404, page('Not found', 'home', '<h1>Not found</h1><p><a href="/">Home</a></p>'));
    }
    if (req.method !== 'POST') return { ...text(405, 'Method not allowed'), headers: { ...SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD, POST' } };
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== 'null' && !allowedOrigins.has(origin)) return text(403, 'Cross-origin request refused');
    if (origin === 'null') return text(403, 'Cross-origin request refused');
    const site = req.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin' && site !== 'none') return text(403, 'Cross-site request refused');
    if (!(req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')) return text(415, 'Form data expected');
    const form = new URLSearchParams(req.body);
    if (!sameToken(form.get('csrf') ?? '', deps.csrfToken)) return text(403, 'Form expired or not from this page: reload the page and try again');
    if (deps.mirrorNote != null) return html(409, configPage(deps, currentMonth, { kind: 'error', text: `Not changed: ${deps.mirrorNote}` }));
    if (form.get('confirm') !== 'yes') return html(400, configPage(deps, currentMonth, { kind: 'error', text: 'Tick the confirmation box to continue.' }));
    const id = form.get('id') ?? '';
    const note = form.get('note') ?? undefined;
    try {
      if (url.pathname === '/budget/review') {
        reviewOverage(deps.db, { ledgerId: id, note, via: 'ui', now: deps.now(), ids: deps.ids });
        return { status: 303, headers: { ...SECURITY_HEADERS, location: '/config?done=reviewed#review' }, body: '' };
      }
      if (url.pathname === '/budget/settle') {
        const mode = form.get('mode');
        if (mode !== 'cost' && mode !== 'not_billed') return text(400, 'unknown action');
        const res = settleUncertain(deps.db, {
          ledgerId: id, cost: mode === 'cost' ? (form.get('cost') ?? '') : undefined, notBilled: mode === 'not_billed', note, via: 'ui', now: deps.now(), ids: deps.ids,
          monthlyCapMicros: deps.config.settings.budget.monthlyCapMicros,
        });
        const done = mode === 'not_billed' ? 'not_billed' : res.status === 'overage' ? 'settled_overage' : 'settled';
        return { status: 303, headers: { ...SECURITY_HEADERS, location: `/config?done=${done}#review` }, body: '' };
      }
    } catch (e) {
      if (e instanceof BudgetReviewError) return html(400, configPage(deps, currentMonth, { kind: 'error', text: e.message }));
      throw e;
    }
    return text(404, 'Not found');
  };
}

const MAX_BODY = 8 * 1024;

/** Starts the UI on 127.0.0.1 only. Resolves once listening; `port` 0 picks a free port. */
export function startUi(opts: Omit<UiDeps, 'port' | 'csrfToken'> & { port: number; onError: (e: unknown) => void }): Promise<{ server: Server; url: string }> {
  const csrfToken = randomBytes(32).toString('base64url');
  let handler: ((req: UiRequest) => UiResponse) | null = null;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        res.writeHead(413, { ...SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8' }).end('Request too large');
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (res.headersSent || handler === null) return;
      try {
        const headers: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(', ') : v;
        const out = handler({ method: req.method ?? 'GET', url: req.url ?? '/', headers, body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(out.status, out.headers).end(req.method === 'HEAD' ? undefined : out.body);
      } catch (e) {
        opts.onError(e);
        res.writeHead(500, { ...SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8' }).end('Internal error (see the terminal)');
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : opts.port;
      handler = createUiHandler({ ...opts, port, csrfToken });
      resolve({ server, url: `http://127.0.0.1:${String(port)}/` });
    });
  });
}

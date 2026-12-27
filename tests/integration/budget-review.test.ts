import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BudgetExceededError, BudgetLedger, runBudget } from '../../src/budget/ledger.ts';
import { openItems, reviewHistory, reviewOverage, settleUncertain } from '../../src/budget/review.ts';
import { commandBudget } from '../../src/commands/budget.ts';
import { CliUsageError } from '../../src/commands/daily-pulse.ts';
import type { ModelPricing } from '../../src/schemas/config.ts';
import { createUiHandler, startUi, type UiRequest } from '../../src/ui/server.ts';
import { sequentialIds } from '../../src/util/hash.ts';
import { count, memoryDb, testConfig } from '../helpers.ts';

const pricing: ModelPricing = { inputMicrosPerMillionTokens: 2_000_000, cachedInputMicrosPerMillionTokens: 500_000, outputMicrosPerMillionTokens: 8_000_000, sourceUrl: 'https://example.invalid/test', verifiedAt: '2026-01-01' };
const NOW = new Date('2026-12-20T07:00:00Z');

/** A ledger with one overage, one uncertain reservation and one normal call (6000 micros reserved each). */
function seeded() {
  const db = memoryDb();
  const config = testConfig();
  db.prepare(`INSERT INTO workflow_runs (id, workflow_id, mode, config_version, started_at, status) VALUES ('run1', 'daily-pulse', 'live', 'v', '2026-12-20T06:00:00Z', 'partial')`).run();
  const ledger = new BudgetLedger({ db, config: config.settings.budget, timeZone: 'Europe/Prague', now: () => NOW, ids: sequentialIds() });
  const req = { runId: 'run1', run: runBudget(config.settings.budget, 'daily-pulse'), roleId: 'research-scout', provider: 'openai', model: 'm', pricingVersion: 'p1', pricing, inputTokens: 1000, maxOutputTokens: 500 };
  const ok = ledger.reserve(req);
  ledger.reconcile(ok.id, { inputTokens: 900, cachedInputTokens: 0, outputTokens: 100 }, pricing, 'req-ok');
  const unsure = ledger.reserve(req);
  ledger.reconcile(unsure.id, 'unknown', pricing, null, 'timeout after 60 s <script>alert(1)</script>');
  const over = ledger.reserve(req);
  ledger.reconcile(over.id, { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 900 }, pricing, 'req-over');
  return { db, config, ledger, req, ids: { ok: ok.id, unsure: unsure.id, over: over.id } };
}

describe('budget review actions', () => {
  it('an overage halts paid calls; a review with a note lifts the halt without rewriting the row', () => {
    const s = seeded();
    expect(s.ledger.haltReason()).toMatch(/overage on .* needs review/);
    expect(() => s.ledger.reserve(s.req)).toThrow(BudgetExceededError);
    expect(openItems(s.db).map((i) => i.kind)).toEqual(['uncertain', 'overage']);
    const before = s.db.prepare('SELECT * FROM budget_ledger WHERE id = ?').get(s.ids.over);
    const committed = s.ledger.monthUsage().committedCostMicros;

    expect(() => reviewOverage(s.db, { ledgerId: s.ids.over, note: ' ', via: 'cli', now: NOW, ids: sequentialIds() })).toThrow(/note is required/);
    expect(() => reviewOverage(s.db, { ledgerId: s.ids.unsure, note: 'checked', via: 'cli', now: NOW, ids: sequentialIds() })).toThrow(/not an overage/);
    expect(() => reviewOverage(s.db, { ledgerId: 'nope', note: 'checked', via: 'cli', now: NOW, ids: sequentialIds() })).toThrow(/no ledger row/);

    reviewOverage(s.db, { ledgerId: s.ids.over, note: 'updated prices in models.json', via: 'cli', now: NOW, ids: sequentialIds() });
    expect(s.ledger.haltReason()).toBeNull();
    expect(s.db.prepare('SELECT * FROM budget_ledger WHERE id = ?').get(s.ids.over)).toEqual(before);
    expect(s.ledger.monthUsage().committedCostMicros).toBe(committed); // the actual cost still counts
    expect(() => s.ledger.reserve(s.req)).not.toThrow();
    expect(() => reviewOverage(s.db, { ledgerId: s.ids.over, note: 'again', via: 'cli', now: NOW, ids: sequentialIds() })).toThrow(/already reviewed/);
    expect(reviewHistory(s.db)).toMatchObject([{ action: 'overage_reviewed', ledgerId: s.ids.over, via: 'cli', note: 'updated prices in models.json', after: { haltLifted: true } }]);
  });

  it('settles an uncertain reservation with the late figure, or as not billed', () => {
    const s = seeded();
    const cap = s.config.settings.budget.monthlyCapMicros;
    const base = { via: 'cli' as const, now: NOW, ids: sequentialIds(), monthlyCapMicros: cap };
    const committed = s.ledger.monthUsage().committedCostMicros;
    expect(() => settleUncertain(s.db, { ...base, ledgerId: s.ids.unsure, cost: '0.001', notBilled: true, note: 'x y z' })).toThrow(/either a cost/);
    expect(() => settleUncertain(s.db, { ...base, ledgerId: s.ids.unsure, cost: undefined, notBilled: false, note: 'x y z' })).toThrow(/either a cost/);
    expect(() => settleUncertain(s.db, { ...base, ledgerId: s.ids.unsure, cost: '1e-3', notBilled: false, note: 'x y z' })).toThrow(/not a USD amount/);
    expect(() => settleUncertain(s.db, { ...base, ledgerId: s.ids.unsure, cost: '25', notBilled: false, note: 'x y z' })).toThrow(/more than the monthly cap/);
    expect(() => settleUncertain(s.db, { ...base, ledgerId: s.ids.ok, cost: '0.001', notBilled: false, note: 'x y z' })).toThrow(/not uncertain/);

    const res = settleUncertain(s.db, { ...base, ledgerId: s.ids.unsure, cost: '0.0012', notBilled: false, note: 'usage page' });
    expect(res).toMatchObject({ status: 'reconciled', costMicros: 1200 });
    expect(s.ledger.monthUsage()).toMatchObject({ committedCostMicros: committed - 6000 + 1200, uncertain: 0 });
    expect(s.db.prepare('SELECT status, note FROM budget_ledger WHERE id = ?').get(s.ids.unsure)).toMatchObject({ status: 'reconciled', note: expect.stringMatching(/^settled by user: \$0\.001200 \(was uncertain: timeout/) as unknown });
    expect(reviewHistory(s.db)[0]).toMatchObject({ action: 'uncertain_settled', before: { status: 'uncertain', reservedCostMicros: 6000 }, after: { status: 'reconciled', actualCostMicros: 1200 } });
  });

  it('a settled figure above the reservation becomes an overage and halts, like a provider report', () => {
    const s = seeded();
    const ids = sequentialIds();
    reviewOverage(s.db, { ledgerId: s.ids.over, note: 'checked', via: 'cli', now: NOW, ids });
    expect(s.ledger.haltReason()).toBeNull();
    const res = settleUncertain(s.db, { ledgerId: s.ids.unsure, cost: '0.0075', notBilled: false, note: 'usage page', via: 'cli', now: NOW, ids, monthlyCapMicros: 20_000_000 });
    expect(res.status).toBe('overage');
    expect(s.ledger.haltReason()).toContain(s.ids.unsure);
  });

  it('not billed counts zero', () => {
    const s = seeded();
    const committed = s.ledger.monthUsage().committedCostMicros;
    settleUncertain(s.db, { ledgerId: s.ids.unsure, cost: undefined, notBilled: true, note: 'not on the usage page', via: 'cli', now: NOW, ids: sequentialIds(), monthlyCapMicros: 20_000_000 });
    expect(s.ledger.monthUsage().committedCostMicros).toBe(committed - 6000);
    expect(reviewHistory(s.db)[0]?.action).toBe('uncertain_not_billed');
  });
});

describe('radar budget command', () => {
  let out: string[];
  beforeEach(() => { out = []; vi.spyOn(process.stdout, 'write').mockImplementation((t) => { out.push(String(t)); return true; }); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('lists what needs review, records an action, and reports errors as usage errors', () => {
    const s = seeded();
    const none = { review: undefined, settle: undefined, cost: undefined, notBilled: false, note: undefined };
    expect(commandBudget(s.db, s.config, NOW, none)).toBe(0);
    expect(out.join('')).toMatch(/PAID CALLS HALTED[\s\S]*Needs review \(2\)[\s\S]*OVERAGE[\s\S]*excess \$0\.003200, 400 tokens/);
    expect(() => commandBudget(s.db, s.config, NOW, { ...none, review: s.ids.over })).toThrow(CliUsageError);
    out.length = 0;
    expect(commandBudget(s.db, s.config, NOW, { ...none, review: s.ids.over, note: 'fixed prices' })).toBe(0);
    expect(out.join('')).toMatch(/marked reviewed[\s\S]*paid calls allowed[\s\S]*Needs review \(1\)[\s\S]*Recent actions:[\s\S]*overage_reviewed/);
    expect(() => commandBudget(s.db, s.config, NOW, { ...none, review: 'a', settle: 'b' })).toThrow(/not both/);
  });
});

describe('local UI', () => {
  const PORT = 4173;
  const TOKEN = 'test-token-0123456789';
  function ui() {
    const s = seeded();
    const handle = createUiHandler({ db: s.db, config: s.config, now: () => NOW, ids: sequentialIds(), port: PORT, csrfToken: TOKEN, reportsDir: 'reports' });
    const get = (url: string, headers: Record<string, string> = {}) => handle({ method: 'GET', url, headers: { host: `127.0.0.1:${String(PORT)}`, ...headers }, body: '' });
    const post = (url: string, fields: Record<string, string>, headers: Record<string, string> = {}) => handle({
      method: 'POST', url, body: new URLSearchParams(fields).toString(),
      headers: { host: `127.0.0.1:${String(PORT)}`, 'content-type': 'application/x-www-form-urlencoded', origin: `http://127.0.0.1:${String(PORT)}`, 'sec-fetch-site': 'same-origin', ...headers },
    } satisfies UiRequest);
    return { ...s, get, post };
  }

  it('shows the halt, the records and escaped provider text, with strict headers', () => {
    const u = ui();
    expect(u.get('/budget?month=2026-11')).toMatchObject({ status: 308, headers: { location: '/config?month=2026-11' } });
    const page = u.get('/config');
    expect(page.status).toBe(200);
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    expect(page.headers['x-frame-options']).toBe('DENY');
    expect(page.body).toContain('Paid calls halted.');
    expect(page.body).toContain('Mark reviewed and release halt');
    expect(page.body).toContain('Settle with this cost');
    expect(page.body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(page.body).not.toContain('<script>');
    expect(page.body).toContain(`name="csrf" value="${TOKEN}"`);
    expect(page.body).toContain('Ledger records, 2026-12 (3)');
    expect(page.body).toContain('Operations summary');
    expect(page.body).toMatch(/By workflow[\s\S]*daily-pulse/);
    const home = u.get('/');
    expect(home.status).toBe(200);
    expect(home.body).toMatch(/2 budget record\(s\) need your review/);
    expect(u.get('/config?month=2026-13').status).toBe(400);
    expect(u.get('/config?month=2026-11').body).toContain('No records this month.');
    expect(u.get('/nope').status).toBe(404);
  });

  it('refuses foreign hosts, cross-site posts, a missing token and a missing confirmation', () => {
    const u = ui();
    const form = { csrf: TOKEN, id: u.ids.over, note: 'checked prices', confirm: 'yes' };
    expect(u.get('/config', { host: 'evil.example:4173' }).status).toBe(421);
    expect(u.post('/budget/review', form, { host: 'radar.attacker.test' }).status).toBe(421);
    expect(u.post('/budget/review', form, { origin: 'https://attacker.test' }).status).toBe(403);
    expect(u.post('/budget/review', form, { origin: 'null' }).status).toBe(403);
    expect(u.post('/budget/review', form, { 'sec-fetch-site': 'cross-site' }).status).toBe(403);
    expect(u.post('/budget/review', { ...form, csrf: 'wrong' }).status).toBe(403);
    expect(u.post('/budget/review', form, { 'content-type': 'text/plain' }).status).toBe(415);
    const noConfirm = u.post('/budget/review', { ...form, confirm: '' });
    expect(noConfirm.status).toBe(400);
    expect(noConfirm.body).toContain('Tick the confirmation box');
    expect(u.ledger.haltReason()).not.toBeNull();
    expect(count(u.db, 'SELECT COUNT(*) AS n FROM budget_reviews')).toBe(0);
  });

  it('the buttons release the halt and settle the uncertain reservation', () => {
    const u = ui();
    const r1 = u.post('/budget/review', { csrf: TOKEN, id: u.ids.over, note: 'updated prices', confirm: 'yes' });
    expect(r1).toMatchObject({ status: 303, headers: { location: '/config?done=reviewed#review' } });
    expect(u.ledger.haltReason()).toBeNull();
    expect(u.get('/config?done=reviewed').body).toContain('Overage marked reviewed');
    const bad = u.post('/budget/settle', { csrf: TOKEN, id: u.ids.unsure, note: 'usage page', confirm: 'yes', mode: 'cost', cost: 'abc' });
    expect(bad.status).toBe(400);
    expect(bad.body).toContain('not a USD amount');
    const r2 = u.post('/budget/settle', { csrf: TOKEN, id: u.ids.unsure, note: 'usage page', confirm: 'yes', mode: 'cost', cost: '0.0010' });
    expect(r2.headers.location).toBe('/config?done=settled#review');
    expect(openItems(u.db)).toEqual([]);
    expect(reviewHistory(u.db).map((h) => [h.action, h.via])).toEqual([['uncertain_settled', 'ui'], ['overage_reviewed', 'ui']]);
    expect(u.get('/config').body).toContain('Paid calls allowed');
  });

  it('the server listens on 127.0.0.1 only and serves the page', async () => {
    const s = seeded();
    const { server, url } = await startUi({ db: s.db, config: s.config, now: () => NOW, ids: sequentialIds(), port: 0, reportsDir: 'reports', onError: () => undefined });
    try {
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
      const addr = server.address();
      expect(typeof addr === 'object' && addr !== null ? addr.address : '').toBe('127.0.0.1');
      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        request(`${url}config`, (r) => { let b = ''; r.on('data', (c: Buffer) => { b += c.toString(); }); r.on('end', () => { resolve({ status: r.statusCode ?? 0, body: b }); }); }).on('error', reject).end();
      });
      expect(res.status).toBe(200);
      expect(res.body).toContain('Halt and review: needs you (2)');
    } finally {
      server.close();
    }
  });
});

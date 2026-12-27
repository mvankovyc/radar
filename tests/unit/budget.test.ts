import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  actualCostMicros, budgetMonth, BudgetExceededError, BudgetLedger, estimateTokens, formatMicros, maxCostMicros, parseUsdToMicros, runBudget, tokenCostMicros,
} from '../../src/budget/ledger.ts';
import type { ModelPricing } from '../../src/schemas/config.ts';
import { migrate, openDatabase } from '../../src/database/db.ts';
import { sequentialIds } from '../../src/util/hash.ts';
import { memoryDb, testConfig } from '../helpers.ts';

const pricing: ModelPricing = { inputMicrosPerMillionTokens: 2_000_000, cachedInputMicrosPerMillionTokens: 500_000, outputMicrosPerMillionTokens: 8_000_000, sourceUrl: 'https://example.invalid/test', verifiedAt: '2026-01-01' };

function setup(now = '2026-12-20T06:00:00.000Z') {
  const db = memoryDb();
  const config = testConfig();
  let clock = new Date(now);
  const ledger = new BudgetLedger({ db, config: config.settings.budget, timeZone: 'Europe/Prague', now: () => clock, ids: sequentialIds() });
  const newRun = (id: string): string => {
    db.prepare(`INSERT INTO workflow_runs (id, workflow_id, mode, config_version, started_at, status) VALUES (?, 'daily-pulse', 'fixture', 'v', ?, 'running')`).run(id, now);
    return id;
  };
  const req = (runId: string, overrides: Partial<Parameters<BudgetLedger['reserve']>[0]> = {}) => ({
    runId, run: runBudget(config.settings.budget, 'daily-pulse'), roleId: 'research-scout', provider: 'test-paid', model: 'm', pricingVersion: 'p1', pricing,
    inputTokens: 1000, maxOutputTokens: 500, ...overrides,
  });
  return { db, config, ledger, newRun, req, setNow: (iso: string) => { clock = new Date(iso); } };
}

describe('integer money arithmetic', () => {
  it('rounds token costs up and never uses floats for totals', () => {
    expect(tokenCostMicros(1, 2_000_000)).toBe(2);
    expect(tokenCostMicros(333, 1)).toBe(1);
    expect(maxCostMicros(pricing, 1000, 500)).toBe(2000 + 4000);
    expect(actualCostMicros(pricing, { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 100 })).toBe(1200 + 200 + 800);
    expect(() => tokenCostMicros(1.5, 1)).toThrow(RangeError);
  });
  it('parses USD text exactly', () => {
    expect(parseUsdToMicros('0.05')).toBe(50_000);
    expect(parseUsdToMicros('1.000001')).toBe(1_000_001);
    expect(parseUsdToMicros('20')).toBe(20_000_000);
    expect(() => parseUsdToMicros('-1')).toThrow();
    expect(() => parseUsdToMicros('0.0000001')).toThrow();
    expect(formatMicros(150_000)).toBe('$0.150000');
  });
  it('--max-cost can only lower the run cap', () => {
    const b = testConfig().settings.budget;
    expect(runBudget(b, 'daily-pulse', 50_000).capMicros).toBe(50_000);
    expect(runBudget(b, 'daily-pulse', 9_000_000).capMicros).toBe(150_000);
  });
  it('estimates tokens conservatively (at least one token per 3 bytes)', () => {
    expect(estimateTokens('x'.repeat(3000))).toBeGreaterThanOrEqual(1000);
    expect(estimateTokens('é'.repeat(300))).toBeGreaterThanOrEqual(200);
  });
  it('uses the calendar month of the configured time zone', () => {
    expect(budgetMonth(new Date('2026-12-31T23:30:00Z'), 'Europe/Prague')).toBe('2027-01');
    expect(budgetMonth(new Date('2026-12-31T22:30:00Z'), 'Europe/Prague')).toBe('2026-12');
  });
});

describe('reservations', () => {
  it('reserves the upper bound and reconciles to actual usage', () => {
    const { ledger, newRun, req } = setup();
    const run = newRun('r1');
    const res = ledger.reserve(req(run));
    expect(res.costMicros).toBe(6000);
    expect(ledger.runUsage(run)).toMatchObject({ requests: 1, committedCostMicros: 6000 });
    ledger.reconcile(res.id, { inputTokens: 900, cachedInputTokens: 0, outputTokens: 100 }, pricing, 'req-1');
    expect(ledger.runUsage(run)).toMatchObject({ requests: 1, committedCostMicros: 1800 + 800, actualCostMicros: 2600, inputTokens: 900, outputTokens: 100 });
  });

  it('enforces request, token and cost caps including open reservations', () => {
    const { ledger, newRun, req } = setup();
    const run = newRun('r1');
    for (let i = 0; i < 20; i++) ledger.reserve(req(run, { inputTokens: 100, maxOutputTokens: 100 }));
    expect(() => ledger.reserve(req(run, { inputTokens: 100, maxOutputTokens: 100 }))).toThrow(/request cap 20/);
    const run2 = newRun('r2');
    expect(() => ledger.reserve(req(run2, { inputTokens: 160_001 }))).toThrow(/input token cap/);
    expect(() => ledger.reserve(req(run2, { maxOutputTokens: 28_001 }))).toThrow(/output token cap/);
    expect(() => ledger.reserve(req(run2, { inputTokens: 20_000, maxOutputTokens: 4_000, pricing: { ...pricing, inputMicrosPerMillionTokens: 10_000_000 } }))).toThrow(/run cost cap/);
  });

  it('honours a hold so a later verification call always fits', () => {
    const { ledger, newRun, req } = setup();
    const run = newRun('r1');
    const hold = { requests: 1, inputTokens: 5000, outputTokens: 1000, costMicros: 20_000 };
    expect(() => ledger.reserve(req(run, { inputTokens: 156_000, hold }))).toThrow(/input token cap .*held 5000/);
    ledger.reserve(req(run, { hold }));
    for (let i = 0; i < 18; i++) ledger.reserve(req(run, { inputTokens: 10, maxOutputTokens: 10, hold }));
    expect(() => ledger.reserve(req(run, { inputTokens: 10, maxOutputTokens: 10, hold }))).toThrow(/request cap 20 .*held 1/);
    expect(ledger.reserve(req(run, { inputTokens: 10, maxOutputTokens: 10 }))).toBeDefined();
  });

  it('enforces the monthly cap across runs and resets in the next month', () => {
    const { ledger, newRun, req, setNow, config } = setup('2026-12-31T20:00:00.000Z');
    config.settings.budget.monthlyCapMicros = 10_000;
    const big = { inputTokens: 1000, maxOutputTokens: 500 };
    ledger.reserve(req(newRun('a'), big));
    expect(() => ledger.reserve(req(newRun('b'), big))).toThrow(/monthly cap/);
    setNow('2026-12-31T23:30:00.000Z'); // already January in Prague
    expect(() => ledger.reserve(req(newRun('c'), big))).not.toThrow();
  });

  it('does not count synthetic mock pricing against the monthly cap', () => {
    const { ledger, newRun, req, config } = setup();
    config.settings.budget.monthlyCapMicros = 5000;
    for (let i = 0; i < 3; i++) ledger.reserve(req(newRun(`m${String(i)}`), { provider: 'mock' }));
    expect(ledger.monthUsage().committedCostMicros).toBe(0);
  });

  it('keeps uncertain reservations and halts all paid activity after an overage', () => {
    const { ledger, newRun, req } = setup();
    const run = newRun('r1');
    const a = ledger.reserve(req(run));
    ledger.reconcile(a.id, 'unknown', pricing, null, 'timeout');
    expect(ledger.runUsage(run)).toMatchObject({ uncertain: 1, committedCostMicros: 6000 });
    const b = ledger.reserve(req(run));
    ledger.reconcile(b.id, { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 900 }, pricing, 'req');
    expect(ledger.haltReason()).toContain('overage');
    expect(() => ledger.reserve(req(newRun('r2')))).toThrow(BudgetExceededError);
  });

  it('releases only requests that were never sent', () => {
    const { ledger, newRun, req } = setup();
    const run = newRun('r1');
    const a = ledger.reserve(req(run));
    ledger.release(a.id, 'refused locally');
    expect(ledger.runUsage(run)).toMatchObject({ requests: 0, committedCostMicros: 0 });
  });

  it('two processes on one database file share the monthly cap (a manual run during a scheduled run)', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'radar-budget-')), 'radar.db');
    const config = testConfig();
    config.settings.budget.monthlyCapMicros = 10_000;
    const now = (): Date => new Date('2026-12-20T07:00:00Z');
    const a = openDatabase(path);
    migrate(a, now);
    const b = openDatabase(path);
    try {
      for (const [db, id] of [[a, 'ra'], [b, 'rb']] as const) {
        db.prepare(`INSERT INTO workflow_runs (id, workflow_id, mode, config_version, started_at, status) VALUES (?, 'daily-pulse', 'live', 'v', '2026-12-20T07:00:00Z', 'running')`).run(id);
      }
      const ledgerA = new BudgetLedger({ db: a, config: config.settings.budget, timeZone: 'Europe/Prague', now, ids: (p) => `${p}_a` });
      const ledgerB = new BudgetLedger({ db: b, config: config.settings.budget, timeZone: 'Europe/Prague', now, ids: (p) => `${p}_b` });
      const req = (runId: string) => ({ runId, run: runBudget(config.settings.budget, 'daily-pulse'), roleId: 'research-scout', provider: 'test-paid', model: 'm', pricingVersion: 'p1', pricing, inputTokens: 1000, maxOutputTokens: 500 });
      ledgerA.reserve(req('ra')); // $0.006 of $0.01, still open (in flight)
      expect(() => ledgerB.reserve(req('rb'))).toThrow(/monthly cap .*committed \$0\.006000/);
      expect(ledgerB.monthUsage().requests).toBe(1);
    } finally {
      a.close();
      b.close();
    }
  });

  it('persists reservations across a restart (new ledger instance)', () => {
    const { db, ledger, newRun, req, config } = setup();
    const run = newRun('r1');
    ledger.reserve(req(run));
    const again = new BudgetLedger({ db, config: config.settings.budget, timeZone: 'Europe/Prague', now: () => new Date('2026-12-20T07:00:00Z'), ids: sequentialIds() });
    expect(again.runUsage(run).committedCostMicros).toBe(6000);
  });
});

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHttpClient } from '../../src/app.ts';
import { CliUsageError } from '../../src/commands/daily-pulse.ts';
import { commandOps, commandRetention, commandSchedule } from '../../src/commands/schedule.ts';
import type { AppConfig } from '../../src/config/load.ts';
import type { Db } from '../../src/database/db.ts';
import { createFixtureTransport } from '../../src/http/fixture-transport.ts';
import { silentLogger } from '../../src/observability/logger.ts';
import { acquireSchedulerLock, latestSlot, schedulerTick, type ScheduledWorkflow, type TickDeps } from '../../src/scheduling/scheduler.ts';
import { applyRetention, planRetention } from '../../src/services/retention.ts';
import { fixedClock } from '../../src/util/time.ts';
import { count, defaultManifest, FIXTURE_DIR, harness, memoryDb, testConfig } from '../helpers.ts';
import { pulseHarness } from '../pulse-helpers.ts';

const ALL: ScheduledWorkflow[] = ['daily-pulse', 'wednesday-deep-dive', 'weekly-intelligence', 'sunday-lab'];

function withSchedules(config: AppConfig, patch: Partial<AppConfig['schedules']>): AppConfig {
  return { ...config, schedules: { ...config.schedules, ...patch } };
}

let runSeq = 0;
function insertRun(db: Db, workflowId: string, status: string, startedAt: string, error: string | null = null): string {
  const id = `run_t${String(++runSeq)}`;
  db.prepare(`INSERT INTO workflow_runs (id, workflow_id, mode, config_version, started_at, finished_at, status, error) VALUES (?, ?, 'fixture', 'test', ?, ?, ?, ?)`)
    .run(id, workflowId, startedAt, status === 'running' ? null : startedAt, status, error);
  return id;
}

/** A scheduler with a settable clock and a fake workflow runner that records what ran. */
function rig(opts: { config?: AppConfig; db?: Db; outcome?: (w: ScheduledWorkflow, slotDate: string) => number | Error } = {}) {
  const config = opts.config ?? testConfig();
  const db = opts.db ?? memoryDb();
  let now = new Date('2026-12-27T12:00:00Z');
  const ran: string[] = [];
  const deps = (holder = 'A', extra: Partial<TickDeps> = {}): TickDeps => ({
    db, config, holder, logger: silentLogger, only: ALL, now: () => now,
    run: (w, slotDate) => {
      ran.push(`${w} ${slotDate}`);
      const out = opts.outcome?.(w, slotDate) ?? 0;
      if (out instanceof Error) return Promise.reject(out);
      insertRun(db, w, out === 0 ? 'success' : 'failed', now.toISOString(), out === 0 ? null : 'boom');
      return Promise.resolve({ exit: out });
    },
    ...extra,
  });
  return {
    db, config, ran, deps,
    tick: (holder = 'A', extra: Partial<TickDeps> = {}) => schedulerTick(deps(holder, extra)),
    at: (iso: string) => { now = new Date(iso); },
  };
}

describe('scheduler: catch-up, idempotency, retries', () => {
  it('after downtime runs only the latest slot of each workflow, in slot order, then nothing', async () => {
    const r = rig();
    const first = await r.tick();
    // Last run long ago: the daily slots of 12-24..12-26 are not replayed, only 12-27.
    expect(r.ran).toEqual(['wednesday-deep-dive 2026-12-23', 'weekly-intelligence 2026-12-26', 'daily-pulse 2026-12-27', 'sunday-lab 2026-12-27']);
    expect(first.actions.every((a) => a.action === 'ran' && a.runStatus === 'success')).toBe(true);
    r.at('2026-12-27T15:00:00Z');
    const second = await r.tick();
    expect(r.ran).toHaveLength(4);
    expect(second.actions.map((a) => a.action)).toEqual(['done_before', 'done_before', 'done_before', 'done_before']);
    r.at('2026-12-28T06:30:00Z'); // the next daily slot (07:00 Prague = 06:00Z)
    await r.tick();
    expect(r.ran.slice(4)).toEqual(['daily-pulse 2026-12-28']);
  });

  it('catch-up "none" runs a slot only while it is fresh', async () => {
    const r = rig({ config: withSchedules(testConfig(), { catchUp: 'none' }) });
    r.at('2026-12-27T06:30:00Z'); // 30 min after the daily slot; the latest Sunday slot (12-20) is old
    const res = await r.tick();
    expect(r.ran).toEqual(['daily-pulse 2026-12-27']);
    expect(res.actions.filter((a) => a.action === 'stale_not_run').map((a) => a.workflowId).sort()).toEqual(['sunday-lab', 'wednesday-deep-dive', 'weekly-intelligence']);
  });

  it('a failed slot is retried after the delay, at most maxAttempts times, then given up', async () => {
    const r = rig({ outcome: (w) => (w === 'daily-pulse' ? 2 : 0) });
    const runner = r.config.schedules.runner;
    expect(runner.maxAttempts).toBe(2);
    await r.tick();
    const slot = (): { status: string; attempts: number; last_reason: string | null; next_attempt_at: string | null } =>
      r.db.prepare(`SELECT status, attempts, last_reason, next_attempt_at FROM schedule_slots WHERE workflow_id = 'daily-pulse'`).get() as never;
    expect(slot()).toMatchObject({ status: 'retry', attempts: 1, last_reason: 'boom', next_attempt_at: '2026-12-27T12:30:00.000Z' });
    r.at('2026-12-27T12:10:00Z');
    const waiting = await r.tick();
    expect(waiting.actions.find((a) => a.workflowId === 'daily-pulse')?.action).toBe('waiting_retry');
    r.at('2026-12-27T12:31:00Z');
    await r.tick();
    expect(slot()).toMatchObject({ status: 'gave_up', attempts: 2 });
    r.at('2026-12-27T20:00:00Z');
    const after = await r.tick();
    expect(after.actions.find((a) => a.workflowId === 'daily-pulse')?.action).toBe('gave_up');
    expect(r.ran.filter((x) => x.startsWith('daily-pulse'))).toHaveLength(2);
    // The next day's slot starts fresh.
    r.at('2026-12-28T06:05:00Z');
    await r.tick();
    expect(r.ran.filter((x) => x.startsWith('daily-pulse'))).toHaveLength(3);
  });

  it('a thrown error counts as a failed attempt and its message is kept', async () => {
    const r = rig({ outcome: (w) => (w === 'sunday-lab' ? new Error('disk full') : 0) });
    const res = await r.tick();
    expect(res.actions.find((a) => a.workflowId === 'sunday-lab')).toMatchObject({ action: 'ran', exit: 2, reason: expect.stringMatching(/^disk full; retry after/) as unknown });
  });

  it('runs exactly once per local day across the spring-forward and fall-back nights', async () => {
    const tz = testConfig();
    for (const [time, from, days] of [['02:30', '2027-03-27T00:00:00Z', 3], ['02:30', '2026-10-24T00:00:00Z', 3], ['07:00', '2027-03-27T00:00:00Z', 3]] as const) {
      const config = withSchedules(tz, { workflows: { ...tz.schedules.workflows, 'daily-pulse': { enabled: true, days: 'every-day', time } } });
      const r = rig({ config });
      for (let m = 0; m < days * 24 * 60; m += 20) {
        r.at(new Date(Date.parse(from) + m * 60_000).toISOString());
        await r.tick('A', { only: ['daily-pulse'] });
      }
      const runs = r.ran.filter((x) => x.startsWith('daily-pulse')).map((x) => x.slice(-10));
      // The latest slot at the first tick (the previous day) plus one per day of the window.
      expect(new Set(runs).size).toBe(runs.length);
      expect(runs.length).toBe(days + 1);
    }
    // The non-existent 02:30 of 2027-03-28 moves to 03:00 CEST; the ambiguous 02:30 of 2026-10-25 is the earlier (CEST) instant.
    const c = withSchedules(tz, { workflows: { ...tz.schedules.workflows, 'daily-pulse': { enabled: true, days: 'every-day', time: '02:30' } } });
    expect(latestSlot(c, 'daily-pulse', new Date('2027-03-28T12:00:00Z')).at).toBe('2027-03-28T01:00:00.000Z');
    expect(latestSlot(c, 'daily-pulse', new Date('2026-10-25T12:00:00Z')).at).toBe('2026-10-25T00:30:00.000Z');
  });
});

describe('scheduler: single instance and restart recovery', () => {
  it('a second scheduler is refused while the lock is live, and takes over an expired lock', async () => {
    const r = rig();
    let inner: Awaited<ReturnType<typeof r.tick>> | null = null;
    // While A runs a workflow, B tries to tick.
    const deps = r.deps('A', {
      run: async () => {
        inner ??= await r.tick('B');
        insertRun(r.db, 'x', 'success', '2026-12-27T12:00:00Z');
        return { exit: 0 };
      },
    });
    await schedulerTick(deps);
    expect(inner).toMatchObject({ lock: 'held_elsewhere', actions: [] });
    expect(acquireSchedulerLock(r.db, 'B', new Date('2026-12-27T12:01:00Z'), 300)).toBe(false);
    expect(acquireSchedulerLock(r.db, 'A', new Date('2026-12-27T12:01:00Z'), 300)).toBe(true); // renewal by the holder
    expect(acquireSchedulerLock(r.db, 'B', new Date('2026-12-27T12:06:01Z'), 300)).toBe(true); // A stopped renewing
  });

  it('after a crash: an interrupted run is marked failed and its slot is retried; a fresh manual run is left alone', async () => {
    const r = rig();
    const stale = insertRun(r.db, 'daily-pulse', 'running', '2026-12-27T06:00:00Z');
    const fresh = insertRun(r.db, 'weekly-intelligence', 'running', '2026-12-27T11:55:00Z');
    r.db.prepare(`INSERT INTO schedule_slots (workflow_id, slot, slot_date, status, attempts, updated_at) VALUES ('daily-pulse', '2026-12-27T06:00:00.000Z', '2026-12-27', 'running', 1, '2026-12-27T06:00:00Z')`).run();
    // The crashed scheduler's lock has expired.
    acquireSchedulerLock(r.db, 'old', new Date('2026-12-27T06:00:00Z'), 300);
    const res = await r.tick('new');
    expect(res.lock).toBe('acquired');
    expect(res.recoveredRuns).toEqual([stale]);
    expect(res.interruptedSlots).toBe(1);
    expect(r.db.prepare('SELECT status, error FROM workflow_runs WHERE id = ?').get(stale)).toMatchObject({ status: 'failed', error: expect.stringMatching(/^interrupted:/) as unknown });
    expect(r.db.prepare('SELECT status FROM workflow_runs WHERE id = ?').get(fresh)).toMatchObject({ status: 'running' });
    expect(res.actions.find((a) => a.workflowId === 'daily-pulse')).toMatchObject({ action: 'ran', attempt: 2 });
  });

  it('stops between slots when aborted', async () => {
    const controller = new AbortController();
    const r = rig({ outcome: () => { controller.abort(); return 0; } });
    await r.tick('A', { signal: controller.signal });
    expect(r.ran).toHaveLength(1);
  });
});

describe('schedule command with the real workflows (fixtures, mock model)', () => {
  let out: string[];
  beforeEach(() => {
    out = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((s) => { out.push(String(s)); return true; });
    vi.spyOn(process.stderr, 'write').mockImplementation((s) => { out.push(String(s)); return true; });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  function ctx(config: AppConfig, db: Db, now: string) {
    const clock = fixedClock(now);
    const fx = createFixtureTransport(defaultManifest(), FIXTURE_DIR);
    const http = createHttpClient({ config, logger: silentLogger, clock, transport: fx.transport, resolver: null, sleep: () => Promise.resolve(), random: () => 0 });
    return { db, config, clock, http, logger: silentLogger, reportsDir: mkdtempSync(join(tmpdir(), 'radar-sched-')), signal: new AbortController().signal };
  }

  it('one tick runs all four workflows; the next tick runs none; ops reports them', async () => {
    const config = testConfig();
    const db = memoryDb();
    const c = ctx(config, db, '2026-12-27T09:00:00Z');
    expect(await commandSchedule({ once: true, fixture: true, llm: 'mock', workflows: ALL }, c)).toBe(0);
    expect(count(db, `SELECT COUNT(DISTINCT workflow_id) AS n FROM reports`)).toBe(4);
    expect(count(db, `SELECT COUNT(*) AS n FROM schedule_slots WHERE status = 'done'`)).toBe(4);
    const runs = count(db, 'SELECT COUNT(*) AS n FROM workflow_runs');
    expect(await commandSchedule({ once: true, fixture: true, llm: 'mock', workflows: ALL }, c)).toBe(0);
    expect(count(db, 'SELECT COUNT(*) AS n FROM workflow_runs')).toBe(runs);
    expect(count(db, 'SELECT COUNT(*) AS n FROM workflow_leases WHERE workflow_id = ?', 'scheduler')).toBe(0); // lock released
    out.length = 0;
    expect(commandOps(db, config, new Date('2026-12-27T10:00:00Z'), 7)).toBe(0);
    const text = out.join('');
    expect(text).toMatch(/sunday-lab\s+2026-12-27\s+report \w+ \(rev 1\); scheduler done, 1 attempt/);
    expect(text).toMatch(/Sources with a problem at their latest check: \d/);
    expect(text).toContain('Budget this month: committed $0.000000');
  }, 60_000);

  it('refuses live mode unless --llm openai and liveEnabled; refuses a second scheduler', async () => {
    const config = testConfig();
    const db = memoryDb();
    const c = ctx(config, db, '2026-12-27T09:00:00Z');
    await expect(commandSchedule({ once: true, fixture: false, llm: 'mock', workflows: undefined }, c)).rejects.toThrow(CliUsageError);
    await expect(commandSchedule({ once: true, fixture: false, llm: 'openai', workflows: undefined }, c)).rejects.toThrow(/liveEnabled is false/);
    await expect(commandSchedule({ once: true, fixture: true, llm: 'mock', workflows: ['nightly'] }, c)).rejects.toThrow(/unknown workflow/);
    // Shipped config enables nothing.
    expect(await commandSchedule({ once: true, fixture: true, llm: 'mock', workflows: undefined }, c)).toBe(0);
    expect(out.join('')).toContain('No workflow is enabled');
    acquireSchedulerLock(db, 'someone-else', new Date('2026-12-27T08:59:00Z'), 300);
    expect(await commandSchedule({ once: true, fixture: true, llm: 'mock', workflows: ['daily-pulse'] }, c)).toBe(3);
    expect(count(db, 'SELECT COUNT(*) AS n FROM workflow_runs')).toBe(0);
  });
});

describe('retention', () => {
  beforeEach(() => { vi.spyOn(process.stdout, 'write').mockImplementation(() => true); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('dry run deletes nothing; apply prunes only old operational rows and keeps the audit trail intact', async () => {
    const p = pulseHarness();
    await p.run();
    await p.run(); // second run is skipped (report exists)
    const db = p.db;
    await harness({ db, config: p.config }).collect(); // a second collection: older fetch rows per URL
    const later = new Date('2028-01-01T00:00:00Z');
    // Abstracts of candidates that were scored but not reported are cited by nothing.
    const uncitedBefore = planRetention(db, p.config, later).find((x) => x.rule === 'uncited-evidence')?.count ?? -1;
    // Plus one uncited evidence row for an item that is in no report.
    const loose = db.prepare(`SELECT v.id FROM item_versions v WHERE v.id NOT IN (SELECT version_id FROM report_items) AND v.id NOT IN (SELECT version_id FROM evidence) LIMIT 1`).get() as { id: string };
    db.prepare(`INSERT INTO evidence (id, version_id, source_url, retrieved_at, locator, excerpt, content_hash, access) VALUES ('ev_loose', ?, 'https://arxiv.org/abs/x', '2026-12-20T06:00:00Z', 'abstract', 'loose', 'h', 'abstract_only')`).run(loose.id);
    const keep = ['research_items', 'item_versions', 'source_sightings', 'scores', 'claims', 'reports', 'report_items', 'budget_ledger', 'agent_runs', 'source_health'];
    const before = Object.fromEntries(keep.map((t) => [t, count(db, `SELECT COUNT(*) AS n FROM ${t}`)]));
    const total = count(db, 'SELECT COUNT(*) AS n FROM evidence');
    const cited = total - uncitedBefore - 1;
    expect(cited).toBeGreaterThan(0);
    const fetches = count(db, 'SELECT COUNT(*) AS n FROM source_fetches');
    const urls = count(db, 'SELECT COUNT(DISTINCT url) AS n FROM source_fetches');
    expect(fetches).toBeGreaterThan(urls); // two collections: one fetch row per URL can go

    const plan = planRetention(db, p.config, later);
    expect(count(db, 'SELECT COUNT(*) AS n FROM source_fetches')).toBe(fetches);
    expect(plan.find((x) => x.rule === 'uncited-evidence')?.count).toBe(uncitedBefore + 1);
    expect(commandRetention(db, p.config, later, false)).toBe(0);
    expect(count(db, 'SELECT COUNT(*) AS n FROM evidence')).toBe(total);

    const applied = applyRetention(db, p.config, later, 'run_retention_1');
    expect(Object.fromEntries(applied.map((x) => [x.rule, x.count]))).toMatchObject({ 'fetch-log': fetches - urls, 'uncited-evidence': uncitedBefore + 1 });
    expect(count(db, 'SELECT COUNT(*) AS n FROM source_fetches')).toBe(urls); // newest per URL kept (conditional requests)
    expect(count(db, 'SELECT COUNT(*) AS n FROM feed_item_decisions')).toBe(0);
    expect(count(db, 'SELECT COUNT(*) AS n FROM evidence')).toBe(cited);
    // Every evidence id a claim cites still resolves.
    expect(count(db, `SELECT COUNT(*) AS n FROM claims c, json_each(c.evidence_ids_json) j WHERE j.value NOT IN (SELECT id FROM evidence)`)).toBe(0);
    for (const t of keep) expect(count(db, `SELECT COUNT(*) AS n FROM ${t}`), t).toBe(before[t]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(count(db, `SELECT COUNT(*) AS n FROM workflow_runs WHERE workflow_id = 'retention' AND status = 'success'`)).toBe(1);
    // Nothing is due within the retention windows.
    expect(planRetention(db, p.config, new Date('2026-12-21T00:00:00Z')).every((x) => x.count === 0)).toBe(true);
  });

  it('keeps a skipped run that other records reference, deletes an old unreferenced one', () => {
    const config = testConfig();
    const db = memoryDb();
    const lone = insertRun(db, 'daily-pulse', 'skipped', '2026-01-01T00:00:00Z');
    const referenced = insertRun(db, 'collect-daily', 'skipped', '2026-01-01T00:00:00Z');
    db.prepare(`INSERT INTO trend_snapshots (id, run_id, slot, window_start, window_end, prior_start, baseline, snapshot_json, created_at) VALUES ('ts1', ?, 's', 'a', 'b', 'c', 'unavailable', '{}', '2026-01-01T00:00:00Z')`).run(referenced);
    const res = applyRetention(db, config, new Date('2026-12-27T00:00:00Z'), 'run_r');
    expect(res.find((x) => x.rule === 'skipped-runs')?.count).toBe(1);
    expect(count(db, 'SELECT COUNT(*) AS n FROM workflow_runs WHERE id = ?', lone)).toBe(0);
    expect(count(db, 'SELECT COUNT(*) AS n FROM workflow_runs WHERE id = ?', referenced)).toBe(1);
  });
});

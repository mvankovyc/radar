import type { AppConfig } from '../config/load.ts';
import type { Db } from '../database/db.ts';
import type { Logger } from '../observability/logger.ts';
import { dailySlot, weeklySlot, type Slot } from './slots.ts';

/**
 * Single scheduling runner (ARCHITECTURE "Idempotency, scheduling and recovery"):
 * - one scheduler per database, enforced by a lease with a heartbeat (`workflow_leases`, id `scheduler`);
 * - at the start of every tick, runs left `running` by a stopped process are marked interrupted;
 * - catch-up runs only the latest slot of each workflow (no backlog), or with `none` only a fresh one;
 * - bounded attempts per slot with a retry delay; state in `schedule_slots` survives restarts;
 * - slots run in time order (the daily pulse before the deep dive of the same morning).
 * The workflows stay idempotent per slot; the scheduler never forces a revision.
 */

export const SCHEDULED_WORKFLOWS = ['daily-pulse', 'wednesday-deep-dive', 'weekly-intelligence', 'sunday-lab'] as const;
export type ScheduledWorkflow = (typeof SCHEDULED_WORKFLOWS)[number];

const LOCK_WORKFLOW = 'scheduler';
const LOCK_SLOT = 'global';
/** Extra time after a workflow's deadline before a `running` row counts as interrupted. */
const INTERRUPT_MARGIN_MS = 10 * 60_000;

export interface DueSlot {
  workflowId: ScheduledWorkflow;
  slot: Slot;
}

/** The latest slot at or before `now` for a workflow (the window length does not matter here). */
export function latestSlot(config: AppConfig, workflowId: ScheduledWorkflow, now: Date): Slot {
  const tz = config.settings.timezone;
  const s = config.schedules.workflows[workflowId];
  return s.days === 'every-day' ? dailySlot(s.time, tz, { now }) : weeklySlot(s.time, s.days, tz, { now });
}

/** Workflows to consider this tick: enabled ones (or an explicit selection), latest slot only. */
export function dueSlots(config: AppConfig, now: Date, only?: readonly ScheduledWorkflow[]): { due: DueSlot[]; stale: DueSlot[] } {
  const due: DueSlot[] = [];
  const stale: DueSlot[] = [];
  for (const workflowId of SCHEDULED_WORKFLOWS) {
    const selected = only === undefined ? config.schedules.workflows[workflowId].enabled : only.includes(workflowId);
    if (!selected) continue;
    const slot = latestSlot(config, workflowId, now);
    const ageMs = now.getTime() - Date.parse(slot.at);
    if (config.schedules.catchUp === 'none' && ageMs > config.schedules.runner.freshMinutes * 60_000) stale.push({ workflowId, slot });
    else due.push({ workflowId, slot });
  }
  due.sort((a, b) => a.slot.at.localeCompare(b.slot.at) || SCHEDULED_WORKFLOWS.indexOf(a.workflowId) - SCHEDULED_WORKFLOWS.indexOf(b.workflowId));
  return { due, stale };
}

export function acquireSchedulerLock(db: Db, holder: string, now: Date, lockSeconds: number): boolean {
  const expires = new Date(now.getTime() + lockSeconds * 1000).toISOString();
  const res = db.prepare(`INSERT INTO workflow_leases (workflow_id, slot, holder, expires_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (workflow_id, slot) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
    WHERE workflow_leases.holder = excluded.holder OR workflow_leases.expires_at <= ?`).run(LOCK_WORKFLOW, LOCK_SLOT, holder, expires, now.toISOString());
  return res.changes > 0;
}

export function releaseSchedulerLock(db: Db, holder: string): void {
  db.prepare('DELETE FROM workflow_leases WHERE workflow_id = ? AND slot = ? AND holder = ?').run(LOCK_WORKFLOW, LOCK_SLOT, holder);
}

export function schedulerLock(db: Db): { holder: string; expiresAt: string } | null {
  const r = db.prepare('SELECT holder, expires_at AS expiresAt FROM workflow_leases WHERE workflow_id = ? AND slot = ?').get(LOCK_WORKFLOW, LOCK_SLOT) as { holder: string; expiresAt: string } | undefined;
  return r ?? null;
}

/**
 * Marks workflow runs still `running` past their deadline (plus a margin) as failed: the process
 * stopped before it could record an outcome. Their budget reservations stay as they are (uncertain
 * until reconciled), as ARCHITECTURE requires. Returns the recovered run ids.
 */
export function recoverInterruptedRuns(db: Db, config: AppConfig, now: Date): string[] {
  const deadlines = config.settings.budget.workflows;
  const rows = db.prepare(`SELECT id, workflow_id AS workflowId, started_at AS startedAt FROM workflow_runs WHERE status = 'running'`).all() as { id: string; workflowId: string; startedAt: string }[];
  const recovered: string[] = [];
  for (const r of rows) {
    const deadlineS = r.workflowId in deadlines ? deadlines[r.workflowId as keyof typeof deadlines].deadlineSeconds : 1800;
    if (Date.parse(r.startedAt) + deadlineS * 1000 + INTERRUPT_MARGIN_MS > now.getTime()) continue;
    db.prepare(`UPDATE workflow_runs SET status = 'failed', finished_at = ?, error = ? WHERE id = ? AND status = 'running'`)
      .run(now.toISOString(), `interrupted: the process stopped before the run finished (found still running ${new Date(r.startedAt).toISOString()}; recovered ${now.toISOString()})`, r.id);
    recovered.push(r.id);
  }
  return recovered;
}

export interface RunOutcome {
  /** Command exit code: 0 success / partial / skipped, 2 failed, 4 cancelled, 1 usage error. */
  exit: number;
}

export interface TickDeps {
  db: Db;
  config: AppConfig;
  now: () => Date;
  holder: string;
  logger: Logger;
  run: (workflowId: ScheduledWorkflow, slotDate: string, signal: AbortSignal) => Promise<RunOutcome>;
  only?: readonly ScheduledWorkflow[];
  signal?: AbortSignal;
}

export interface TickAction {
  workflowId: ScheduledWorkflow;
  slotDate: string;
  action: 'ran' | 'done_before' | 'waiting_retry' | 'gave_up' | 'stale_not_run';
  attempt: number;
  exit: number | null;
  runId: string | null;
  runStatus: string | null;
  reason: string | null;
}

export interface TickResult {
  lock: 'acquired' | 'held_elsewhere';
  recoveredRuns: string[];
  interruptedSlots: number;
  actions: TickAction[];
}

interface SlotRow { status: 'running' | 'done' | 'retry' | 'gave_up'; attempts: number; next_attempt_at: string | null; last_reason: string | null }

export async function schedulerTick(deps: TickDeps): Promise<TickResult> {
  const { db, config } = deps;
  const runner = config.schedules.runner;
  const now = deps.now();
  if (!acquireSchedulerLock(db, deps.holder, now, runner.lockSeconds)) {
    return { lock: 'held_elsewhere', recoveredRuns: [], interruptedSlots: 0, actions: [] };
  }
  const recoveredRuns = recoverInterruptedRuns(db, config, now);
  // Holding the lock means no other scheduler is alive, and this one is between runs: any slot still
  // `running` was interrupted. It becomes a retry (the attempt counts).
  const interrupted = db.prepare(`UPDATE schedule_slots SET status = 'retry', next_attempt_at = ?, last_reason = 'interrupted: the scheduler stopped during this run', updated_at = ? WHERE status = 'running'`)
    .run(now.toISOString(), now.toISOString()).changes;

  const { due, stale } = dueSlots(config, now, deps.only);
  const actions: TickAction[] = stale.map((d) => ({ workflowId: d.workflowId, slotDate: d.slot.date, action: 'stale_not_run', attempt: 0, exit: null, runId: null, runStatus: null, reason: `catch-up is "none" and the slot is older than ${String(runner.freshMinutes)} minutes` }));
  for (const d of due) {
    if (deps.signal?.aborted === true) break;
    const at = deps.now();
    const row = db.prepare('SELECT status, attempts, next_attempt_at, last_reason FROM schedule_slots WHERE workflow_id = ? AND slot = ?').get(d.workflowId, d.slot.at) as SlotRow | undefined;
    const base = { workflowId: d.workflowId, slotDate: d.slot.date, exit: null, runId: null, runStatus: null };
    if (row?.status === 'done') {
      actions.push({ ...base, action: 'done_before', attempt: row.attempts, reason: null });
      continue;
    }
    if (row?.status === 'gave_up') {
      actions.push({ ...base, action: 'gave_up', attempt: row.attempts, reason: row.last_reason });
      continue;
    }
    if (row !== undefined && row.attempts >= runner.maxAttempts) {
      db.prepare(`UPDATE schedule_slots SET status = 'gave_up', updated_at = ? WHERE workflow_id = ? AND slot = ?`).run(at.toISOString(), d.workflowId, d.slot.at);
      actions.push({ ...base, action: 'gave_up', attempt: row.attempts, reason: row.last_reason });
      continue;
    }
    if (row?.status === 'retry' && row.next_attempt_at !== null && row.next_attempt_at > at.toISOString()) {
      actions.push({ ...base, action: 'waiting_retry', attempt: row.attempts, reason: `next attempt at ${row.next_attempt_at}` });
      continue;
    }
    const attempt = (row?.attempts ?? 0) + 1;
    db.prepare(`INSERT INTO schedule_slots (workflow_id, slot, slot_date, status, attempts, updated_at) VALUES (?, ?, ?, 'running', ?, ?)
      ON CONFLICT (workflow_id, slot) DO UPDATE SET status = 'running', attempts = excluded.attempts, updated_at = excluded.updated_at`)
      .run(d.workflowId, d.slot.at, d.slot.date, attempt, at.toISOString());
    const before = (db.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM workflow_runs').get() as { m: number }).m;
    const controller = new AbortController();
    const signal = deps.signal === undefined ? controller.signal : AbortSignal.any([deps.signal, controller.signal]);
    // Heartbeat: keep the lock while a long workflow runs.
    const heartbeat = setInterval(() => { acquireSchedulerLock(db, deps.holder, deps.now(), runner.lockSeconds); }, Math.max(5_000, (runner.lockSeconds * 1000) / 3));
    let exit: number;
    let error: string | null = null;
    try {
      exit = (await deps.run(d.workflowId, d.slot.date, signal)).exit;
    } catch (e) {
      exit = 2;
      error = e instanceof Error ? e.message : String(e);
    } finally {
      clearInterval(heartbeat);
    }
    const run = db.prepare(`SELECT id, status, error FROM workflow_runs WHERE rowid > ? AND workflow_id = ? ORDER BY rowid DESC LIMIT 1`).get(before, d.workflowId) as { id: string; status: string; error: string | null } | undefined;
    const reason = error ?? run?.error ?? null;
    const finished = deps.now();
    let status: SlotRow['status'];
    if (exit === 0) status = 'done';
    else if (attempt < runner.maxAttempts) status = 'retry';
    else status = 'gave_up';
    const next = status === 'retry' ? new Date(finished.getTime() + runner.retryAfterMinutes * 60_000).toISOString() : null;
    db.prepare(`UPDATE schedule_slots SET status = ?, last_run_id = ?, last_exit = ?, last_reason = ?, next_attempt_at = ?, updated_at = ? WHERE workflow_id = ? AND slot = ?`)
      .run(status, run?.id ?? null, exit, reason === null ? null : reason.slice(0, 500), next, finished.toISOString(), d.workflowId, d.slot.at);
    deps.logger.info('scheduled run finished', { workflowId: d.workflowId, slot: d.slot.at, attempt, exit, slotStatus: status, runId: run?.id ?? null });
    actions.push({ ...base, action: 'ran', attempt, exit, runId: run?.id ?? null, runStatus: run?.status ?? null, reason: status === 'retry' ? `${reason ?? 'failed'}; retry after ${next ?? ''}` : reason });
  }
  return { lock: 'acquired', recoveredRuns, interruptedSlots: Number(interrupted), actions };
}

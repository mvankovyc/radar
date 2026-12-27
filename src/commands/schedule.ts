import { BudgetLedger, formatMicros } from '../budget/ledger.ts';
import type { AppConfig } from '../config/load.ts';
import type { Db } from '../database/db.ts';
import type { HttpClient } from '../http/client.ts';
import type { Logger } from '../observability/logger.ts';
import { releaseSchedulerLock, SCHEDULED_WORKFLOWS, schedulerLock, schedulerTick, type ScheduledWorkflow, type TickResult } from '../scheduling/scheduler.ts';
import { dailySlot, localDate, weeklySlot, type Slot } from '../scheduling/slots.ts';
import { applyRetention, planRetention } from '../services/retention.ts';
import { randomIds } from '../util/hash.ts';
import type { Clock } from '../util/time.ts';
import { commandDailyPulse, CliUsageError } from './daily-pulse.ts';
import { commandDeepDive } from './deep-dive.ts';
import { commandSundayLab } from './sunday-lab.ts';
import { commandWeeklyIntelligence } from './weekly-intelligence.ts';

export interface ScheduleCliArgs {
  once: boolean;
  fixture: boolean;
  llm: string;
  workflows: string[] | undefined;
}

export interface ScheduleCtx {
  db: Db;
  config: AppConfig;
  clock: Clock;
  http: HttpClient;
  logger: Logger;
  reportsDir: string;
  signal: AbortSignal;
  /** Injected for tests; defaults to a timer that stops early on abort. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

function printTick(r: TickResult, at: Date): void {
  const lines = [`Scheduler tick ${at.toISOString()}: lock ${r.lock}`];
  if (r.recoveredRuns.length > 0) lines.push(`  recovered ${String(r.recoveredRuns.length)} interrupted run(s): ${r.recoveredRuns.join(', ')}`);
  if (r.interruptedSlots > 0) lines.push(`  ${String(r.interruptedSlots)} slot(s) interrupted earlier, now set to retry`);
  for (const a of r.actions) {
    lines.push(`  ${a.workflowId} ${a.slotDate}: ${a.action}${a.action === 'ran' ? ` (attempt ${String(a.attempt)}, exit ${String(a.exit)}, run ${a.runId ?? '-'} ${a.runStatus ?? ''})` : ''}${a.reason === null ? '' : ` - ${a.reason}`}`);
  }
  if (r.lock === 'acquired' && r.actions.length === 0) lines.push('  nothing due');
  process.stdout.write(`${lines.join('\n')}\n`);
}

/**
 * `radar schedule`: the single scheduling runner. Live runs need `--llm openai` and
 * `budget.liveEnabled` (no unattended paid mode by default); `--fixture` runs it offline. The
 * schedule comes from config/schedules.json (`enabled`); `--workflow` selects workflows in fixture
 * mode only. `--once` runs one tick (for an OS scheduler); otherwise it ticks until stopped.
 */
export async function commandSchedule(args: ScheduleCliArgs, ctx: ScheduleCtx): Promise<number> {
  const { config } = ctx;
  if (!args.fixture) {
    if (args.llm !== 'openai') throw new CliUsageError('the scheduler writes real reports: run it with --llm openai (and budget.liveEnabled), or try it offline with --fixture');
    if (!config.settings.budget.liveEnabled) throw new CliUsageError('budget.liveEnabled is false in config/settings.json: unattended paid runs are disabled');
    if (args.workflows !== undefined) throw new CliUsageError('--workflow is for --fixture runs; enable live workflows in config/schedules.json');
  }
  let only: ScheduledWorkflow[] | undefined;
  if (args.workflows !== undefined) {
    const bad = args.workflows.filter((w) => !(SCHEDULED_WORKFLOWS as readonly string[]).includes(w));
    if (bad.length > 0) throw new CliUsageError(`unknown workflow(s): ${bad.join(', ')}`);
    only = args.workflows as ScheduledWorkflow[];
  }
  const enabled = SCHEDULED_WORKFLOWS.filter((w) => (only === undefined ? config.schedules.workflows[w].enabled : only.includes(w)));
  if (enabled.length === 0) {
    process.stdout.write('No workflow is enabled in config/schedules.json; nothing to schedule.\n');
    return 0;
  }
  const holder = `scheduler:pid${String(process.pid)}:${randomIds('s').slice(-12)}`;
  const llm = args.fixture ? 'mock' : 'openai';
  const run = async (workflowId: ScheduledWorkflow, slotDate: string, signal: AbortSignal): Promise<{ exit: number }> => {
    const sub = { ...ctx, signal };
    const common = { fixture: args.fixture, dryRun: false, force: false, slotDate, maxCost: undefined, llm };
    switch (workflowId) {
      case 'daily-pulse': return { exit: await commandDailyPulse({ ...common, noCollect: false }, sub) };
      case 'wednesday-deep-dive': return { exit: await commandDeepDive({ ...common, paper: undefined }, sub) };
      case 'weekly-intelligence': return { exit: await commandWeeklyIntelligence({ ...common, noCollect: false }, sub) };
      case 'sunday-lab': return { exit: await commandSundayLab({ ...common, lesson: undefined }, sub) };
    }
  };
  process.stdout.write(`Scheduler ${holder} (${args.fixture ? 'fixture, mock model' : 'live, OpenAI'}): ${enabled.join(', ')}; catch-up ${config.schedules.catchUp}; ${args.once ? 'one tick' : `tick every ${String(config.schedules.runner.tickSeconds)} s`}\n`);
  const sleep = ctx.sleep ?? abortableSleep;
  try {
    for (;;) {
      const at = ctx.clock.now();
      const result = await schedulerTick({ db: ctx.db, config, now: () => ctx.clock.now(), holder, logger: ctx.logger, run, ...(only === undefined ? {} : { only }), signal: ctx.signal });
      printTick(result, at);
      if (result.lock === 'held_elsewhere') {
        const lock = schedulerLock(ctx.db);
        process.stderr.write(`Another scheduler holds the lock (${lock?.holder ?? 'unknown'}, until ${lock?.expiresAt ?? '?'}); only one may run.\n`);
        return 3;
      }
      const stopped = (): boolean => ctx.signal.aborted;
      if (args.once || stopped()) return 0;
      await sleep(config.schedules.runner.tickSeconds * 1000, ctx.signal);
      if (stopped()) return 0;
    }
  } finally {
    releaseSchedulerLock(ctx.db, holder);
  }
}

/** Slots of a workflow due in the last `days` days, newest first. */
function recentSlots(config: AppConfig, workflowId: ScheduledWorkflow, now: Date, days: number): Slot[] {
  const tz = config.settings.timezone;
  const s = config.schedules.workflows[workflowId];
  const out: Slot[] = [];
  for (let i = 0; i <= days; i++) {
    const date = localDate(new Date(now.getTime() - i * 86_400_000), tz);
    let slot: Slot;
    try {
      slot = s.days === 'every-day' ? dailySlot(s.time, tz, { date }) : weeklySlot(s.time, s.days, tz, { date });
    } catch {
      continue; // not this workflow's weekday
    }
    if (Date.parse(slot.at) <= now.getTime() && Date.parse(slot.at) > now.getTime() - days * 86_400_000 && !out.some((x) => x.at === slot.at)) out.push(slot);
  }
  return out;
}

/** Report statuses that published less than planned, and those that had nothing to publish. */
const INCOMPLETE = new Set(['partial', 'limited', 'withheld', 'operational_status']);
const NOTHING = new Set(['no_significant_updates', 'no_suitable_paper', 'no_input', 'no_new_research', 'insufficient_evidence']);

/** `radar ops`: one view of schedules, slots, runs, failures, source problems, budget and retention. */
export function commandOps(db: Db, config: AppConfig, now: Date, days: number): number {
  process.stdout.write(`${opsSummary(db, config, now, days).join('\n')}\n`);
  return 0;
}

/** The operations summary as text lines (also shown by the local UI). */
export function opsSummary(db: Db, config: AppConfig, now: Date, days: number): string[] {
  const tz = config.settings.timezone;
  const lines: string[] = [`Operations summary: last ${String(days)} day(s) to ${now.toISOString()} (${tz})`, ''];
  const lock = schedulerLock(db);
  const enabled = SCHEDULED_WORKFLOWS.filter((w) => config.schedules.workflows[w].enabled);
  lines.push(`Scheduler: ${lock === null ? 'not running' : Date.parse(lock.expiresAt) > now.getTime() ? `running (${lock.holder}, lock until ${lock.expiresAt})` : `stale lock (${lock.holder}, expired ${lock.expiresAt})`}; catch-up ${config.schedules.catchUp}; enabled: ${enabled.length === 0 ? 'none (config/schedules.json)' : enabled.join(', ')}; liveEnabled ${String(config.settings.budget.liveEnabled)}`);

  lines.push('', 'Slots (report = latest revision for the slot; scheduler = state of scheduled attempts):');
  const reliability: string[] = [];
  for (const w of SCHEDULED_WORKFLOWS) {
    const slots = recentSlots(config, w, now, days);
    let ok = 0;
    let nothing = 0;
    let incomplete = 0;
    let missing = 0;
    for (const slot of slots) {
      const rep = db.prepare(`SELECT status, revision FROM reports WHERE workflow_id = ? AND slot = ? ORDER BY revision DESC LIMIT 1`).get(w, slot.at) as { status: string; revision: number } | undefined;
      const sch = db.prepare('SELECT status, attempts, last_reason FROM schedule_slots WHERE workflow_id = ? AND slot = ?').get(w, slot.at) as { status: string; attempts: number; last_reason: string | null } | undefined;
      if (rep === undefined) missing++;
      else if (INCOMPLETE.has(rep.status)) incomplete++;
      else if (NOTHING.has(rep.status)) nothing++;
      else ok++;
      lines.push(`  ${w.padEnd(20)} ${slot.date}  report ${rep === undefined ? 'missing' : `${rep.status} (rev ${String(rep.revision)})`}${sch === undefined ? '' : `; scheduler ${sch.status}, ${String(sch.attempts)} attempt(s)${sch.last_reason === null ? '' : ` - ${sch.last_reason.slice(0, 120)}`}`}`);
    }
    reliability.push(`  ${w}: ${String(ok)} published, ${String(nothing)} nothing to publish, ${String(incomplete)} incomplete, ${String(missing)} missing of ${String(slots.length)} due slot(s)`);
  }
  lines.push('', 'Schedule reliability (manual and scheduled runs together; not a release metric until the scheduler has run for a while):', ...reliability);

  const since = new Date(now.getTime() - days * 86_400_000).toISOString();
  const runs = db.prepare(`SELECT id, workflow_id AS w, mode, status, started_at AS s, finished_at AS f, error FROM workflow_runs WHERE started_at >= ? ORDER BY started_at DESC, rowid DESC LIMIT 20`).all(since) as { id: string; w: string; mode: string; status: string; s: string; f: string | null; error: string | null }[];
  const byStatus = db.prepare(`SELECT status, COUNT(*) AS n FROM workflow_runs WHERE started_at >= ? GROUP BY status ORDER BY status`).all(since) as { status: string; n: number }[];
  lines.push('', `Runs in window: ${byStatus.map((r) => `${r.status} ${String(r.n)}`).join(', ') || 'none'}`);
  for (const r of runs) {
    const secs = r.f === null ? null : Math.round((Date.parse(r.f) - Date.parse(r.s)) / 1000);
    lines.push(`  ${r.s.slice(0, 16)}  ${r.w.padEnd(20)} ${r.mode.padEnd(7)} ${r.status.padEnd(9)} ${secs === null ? '   -' : `${String(secs).padStart(4)}s`}${r.error === null ? '' : `  ${r.error.replace(/\s+/g, ' ').slice(0, 140)}`}`);
  }
  const interrupted = db.prepare(`SELECT COUNT(*) AS n FROM workflow_runs WHERE error LIKE 'interrupted:%' AND started_at >= ?`).get(since) as { n: number };
  if (interrupted.n > 0) lines.push(`  ${String(interrupted.n)} run(s) were interrupted (process stopped) and recovered by the scheduler`);
  const stillRunning = db.prepare(`SELECT COUNT(*) AS n FROM workflow_runs WHERE status = 'running'`).get() as { n: number };
  if (stillRunning.n > 0) lines.push(`  ${String(stillRunning.n)} run(s) still marked running`);

  const problems = db.prepare(`SELECT h.source_id AS id, h.status, h.message, h.checked_at AS at FROM source_health h
    WHERE h.id = (SELECT id FROM source_health h2 WHERE h2.source_id = h.source_id ORDER BY checked_at DESC, id DESC LIMIT 1)
      AND h.status IN ('structure_changed', 'fetch_failed', 'blocked') ORDER BY h.source_id`).all() as { id: string; status: string; message: string | null; at: string }[];
  lines.push('', `Sources with a problem at their latest check: ${problems.length === 0 ? 'none' : String(problems.length)}`);
  for (const p of problems) lines.push(`  ${p.id.padEnd(22)} ${p.status.padEnd(17)} ${p.at.slice(0, 16)}  ${(p.message ?? '').slice(0, 120)}`);

  const ledger = new BudgetLedger({ db, config: config.settings.budget, timeZone: tz, now: () => now, ids: randomIds });
  const month = ledger.monthUsage();
  lines.push('', `Budget this month: committed ${formatMicros(month.committedCostMicros)} of ${formatMicros(config.settings.budget.monthlyCapMicros)}; ${String(month.requests)} paid call(s); uncertain reservations ${String(month.uncertain)}`);
  const halted = ledger.haltReason();
  if (halted !== null) lines.push(`  PAID CALLS HALTED: ${halted}`);
  if (month.uncertain > 0) lines.push(`  ${String(month.uncertain)} uncertain reservation(s): settle them with radar budget or the Budget page of radar ui`);

  const lastRetention = db.prepare(`SELECT started_at AS at, summary_json AS s FROM workflow_runs WHERE workflow_id = 'retention' ORDER BY started_at DESC LIMIT 1`).get() as { at: string; s: string | null } | undefined;
  const pending = planRetention(db, config, now).filter((r) => r.count > 0);
  lines.push(`Retention: last applied ${lastRetention === undefined ? 'never' : `${lastRetention.at.slice(0, 16)} ${lastRetention.s ?? ''}`}; prunable now: ${pending.length === 0 ? 'nothing' : pending.map((r) => `${r.rule} ${String(r.count)}`).join(', ')}`);
  return lines;
}

/** `radar retention [--apply]`: dry run by default. */
export function commandRetention(db: Db, config: AppConfig, now: Date, apply: boolean): number {
  const result = apply ? applyRetention(db, config, now, randomIds('run')) : planRetention(db, config, now);
  const lines = [`Retention ${apply ? 'applied' : 'dry run (nothing deleted; add --apply)'} at ${now.toISOString()}`];
  for (const r of result) lines.push(`  ${r.rule.padEnd(17)} ${String(r.count).padStart(7)}  ${r.description} (cutoff ${r.cutoff.slice(0, 10)})`);
  lines.push('Never pruned: research items, versions, sightings, scores, claims, reports, paper texts, ledger, agent runs, source health, trends, labs.');
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

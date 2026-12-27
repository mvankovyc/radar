import { formatMicros, parseUsdToMicros, runBudget } from '../budget/ledger.ts';
import type { AppConfig } from '../config/load.ts';
import type { Db } from '../database/db.ts';
import type { HttpClient } from '../http/client.ts';
import { createDenyingLlmClient } from '../llm/types.ts';
import type { Logger } from '../observability/logger.ts';
import { weeklySlot } from '../scheduling/slots.ts';
import { runCollection } from '../services/collect.ts';
import { randomIds } from '../util/hash.ts';
import type { Clock } from '../util/time.ts';
import { runWeeklyIntelligence, WEEKLY_ROLES, type WeeklyResult } from '../workflows/weekly-intelligence.ts';
import { CliUsageError, selectLlm } from './daily-pulse.ts';

export interface WeeklyCliArgs {
  fixture: boolean;
  dryRun: boolean;
  force: boolean;
  noCollect: boolean;
  slotDate: string | undefined;
  maxCost: string | undefined;
  llm: string;
}

export async function commandWeeklyIntelligence(args: WeeklyCliArgs, ctx: { db: Db; config: AppConfig; clock: Clock; http: HttpClient; logger: Logger; reportsDir: string; signal: AbortSignal }): Promise<number> {
  const { config } = ctx;
  if (args.slotDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(args.slotDate)) throw new CliUsageError('--slot must be YYYY-MM-DD (a Saturday)');
  const maxCost = args.maxCost === undefined ? undefined : parseUsdToMicros(args.maxCost);
  const budget = runBudget(config.settings.budget, 'weekly-intelligence', maxCost);
  const { llm, models } = selectLlm(args.llm, config, args.dryRun, process.env, WEEKLY_ROLES, 'weekly-intelligence');
  const schedule = config.schedules.workflows['weekly-intelligence'];
  let slot;
  try {
    slot = weeklySlot(schedule.time, schedule.days, config.settings.timezone, args.slotDate === undefined ? { now: ctx.clock.now() } : { date: args.slotDate }, config.settings.weeklyIntelligence.windowDays);
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error));
  }
  const mode = args.fixture ? 'fixture' : 'live';
  const weeklySources = config.sources.filter((s) => s.enabled && s.cadences.includes('weekly'));

  if (args.dryRun) ctx.db.exec('SAVEPOINT weekly_dry_run');
  let result: WeeklyResult;
  try {
    result = await runWeeklyIntelligence(
      {
        db: ctx.db, config, llm, models, ids: randomIds, now: () => ctx.clock.now(), logger: ctx.logger, reportsDir: ctx.reportsDir,
        collect: async (signal) => {
          // Daily sources are collected by the daily runs; only weekly-only sources are fetched here.
          if (args.noCollect || weeklySources.length === 0) return null;
          const deny = createDenyingLlmClient();
          const summary = await runCollection({ db: ctx.db, config, http: ctx.http, clock: ctx.clock, ids: randomIds, logger: ctx.logger, llm: deny }, { mode, cadence: 'weekly', signal });
          if (deny.calls.length > 0) throw new Error('collection attempted an LLM call');
          return summary;
        },
      },
      { mode, slot, budget, force: args.force, dryRun: args.dryRun, signal: ctx.signal },
    );
  } finally {
    if (args.dryRun) {
      ctx.db.exec('ROLLBACK TO weekly_dry_run');
      ctx.db.exec('RELEASE weekly_dry_run');
    }
  }

  const lines = [`Saturday Intelligence ${slot.date} (window ${slot.previous} to ${slot.at})${args.dryRun ? ' [DRY RUN: nothing saved]' : ''}`, `Run ${result.runId}: ${result.status}${result.reason === null ? '' : ` (${result.reason})`}`];
  const r = result.report;
  if (r !== null) {
    const t = r.snapshot.totals.current;
    lines.push(`Report ${r.reportId} rev ${String(r.revision)}: ${r.status}${r.statusReason === null ? '' : ` (${r.statusReason})`}; LLM ${r.llm.provider}${r.llm.synthetic ? ' (synthetic mock)' : ''}`);
    lines.push(`Distinct relevant works ${String(t.distinctWorks)} (${String(t.papers)} papers, ${String(t.posts)} posts); baseline ${r.snapshot.history.baseline}; evidence items ${String(r.candidates.evidenceItems)}`);
    lines.push(`Themes ${String(r.themes.length)}, changes ${String(r.changes.length)}, suggested reads ${String(r.suggestedReads.length)}, omitted ${String(r.omissions.length)}`);
    lines.push(`Calls ${String(r.usageSummary.paidCalls)} (+${String(r.usageSummary.cacheHits)} cached), committed ${formatMicros(r.usageSummary.committedCostMicros)} of cap ${formatMicros(budget.capMicros)}; month to date ${formatMicros(r.usageSummary.monthToDateCommittedMicros)}`);
    for (const w of r.warnings) lines.push(`  warning: ${w}`);
    if (result.paths !== null) lines.push(`Written: ${result.paths.markdown}`, `         ${result.paths.json}`);
    else if (args.dryRun && result.markdown !== null) lines.push('', result.markdown);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return result.status === 'success' || result.status === 'partial' || result.status === 'skipped' ? 0 : result.status === 'failed' ? 2 : 4;
}

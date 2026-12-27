import { formatMicros, parseUsdToMicros, runBudget } from '../budget/ledger.ts';
import type { AppConfig } from '../config/load.ts';
import type { Db } from '../database/db.ts';
import type { HttpClient } from '../http/client.ts';
import type { Logger } from '../observability/logger.ts';
import { weeklySlot } from '../scheduling/slots.ts';
import { randomIds } from '../util/hash.ts';
import type { Clock } from '../util/time.ts';
import { DEEP_DIVE_ROLES, runDeepDive, type DeepDiveResult } from '../workflows/deep-dive.ts';
import { CliUsageError, selectLlm } from './daily-pulse.ts';

export interface DeepDiveCliArgs {
  fixture: boolean;
  dryRun: boolean;
  force: boolean;
  slotDate: string | undefined;
  maxCost: string | undefined;
  llm: string;
  paper: string | undefined;
}

export async function commandDeepDive(args: DeepDiveCliArgs, ctx: { db: Db; config: AppConfig; clock: Clock; http: HttpClient; logger: Logger; reportsDir: string; signal: AbortSignal }): Promise<number> {
  const { config } = ctx;
  if (args.slotDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(args.slotDate)) throw new CliUsageError('--slot must be YYYY-MM-DD (a Wednesday)');
  if (args.paper !== undefined && !/^\d{4}\.\d{4,5}$/.test(args.paper)) throw new CliUsageError('--paper must be an arXiv id without version, e.g. 2612.34363');
  const maxCost = args.maxCost === undefined ? undefined : parseUsdToMicros(args.maxCost);
  const budget = runBudget(config.settings.budget, 'wednesday-deep-dive', maxCost);
  const { llm, models } = selectLlm(args.llm, config, args.dryRun, process.env, DEEP_DIVE_ROLES, 'wednesday-deep-dive');
  const schedule = config.schedules.workflows['wednesday-deep-dive'];
  let slot;
  try {
    slot = weeklySlot(schedule.time, schedule.days, config.settings.timezone, args.slotDate === undefined ? { now: ctx.clock.now() } : { date: args.slotDate }, config.settings.deepDive.windowDays);
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error));
  }

  if (args.dryRun) ctx.db.exec('SAVEPOINT deep_dive_dry_run');
  let result: DeepDiveResult;
  try {
    result = await runDeepDive(
      { db: ctx.db, config, llm, models, http: ctx.http, ids: randomIds, now: () => ctx.clock.now(), logger: ctx.logger, reportsDir: ctx.reportsDir },
      { mode: args.fixture ? 'fixture' : 'live', slot, budget, force: args.force, dryRun: args.dryRun, signal: ctx.signal, ...(args.paper === undefined ? {} : { arxivId: args.paper }) },
    );
  } finally {
    if (args.dryRun) {
      ctx.db.exec('ROLLBACK TO deep_dive_dry_run');
      ctx.db.exec('RELEASE deep_dive_dry_run');
    }
  }

  const lines = [`Wednesday Deep Dive ${slot.date} (slot ${slot.at}, window from ${slot.previous})${args.dryRun ? ' [DRY RUN: nothing saved]' : ''}`, `Run ${result.runId}: ${result.status}${result.reason === null ? '' : ` (${result.reason})`}`];
  const r = result.report;
  if (r !== null) {
    const paper = r.items[0];
    lines.push(`Report ${r.reportId} rev ${String(r.revision)}: ${r.status}${r.statusReason === null ? '' : ` (${r.statusReason})`}; LLM ${r.llm.provider}${r.llm.synthetic ? ' (synthetic mock)' : ''}`);
    if (paper !== undefined) lines.push(`Paper: ${paper.title} [arXiv ${paper.arxivId}${paper.version === null ? '' : `v${String(paper.version)}`}, ${paper.access}, ${paper.selection}]`);
    lines.push(`Claims published ${String(r.claims.length)}, omitted ${String(r.omissions.length)}; quiz ${String(r.learning.quiz.length)}`);
    lines.push(`Calls ${String(r.usageSummary.paidCalls)} (+${String(r.usageSummary.cacheHits)} cached), committed ${formatMicros(r.usageSummary.committedCostMicros)} of cap ${formatMicros(budget.capMicros)}; month to date ${formatMicros(r.usageSummary.monthToDateCommittedMicros)}`);
    for (const w of r.warnings) lines.push(`  warning: ${w}`);
    if (result.paths !== null) lines.push(`Written: ${result.paths.markdown}`, `         ${result.paths.json}`);
    else if (args.dryRun && result.markdown !== null) lines.push('', result.markdown);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return result.status === 'success' || result.status === 'partial' || result.status === 'skipped' ? 0 : result.status === 'failed' ? 2 : 4;
}

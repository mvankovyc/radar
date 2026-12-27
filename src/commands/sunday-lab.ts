import { formatMicros, parseUsdToMicros, runBudget } from '../budget/ledger.ts';
import type { AppConfig } from '../config/load.ts';
import type { Db } from '../database/db.ts';
import type { HttpClient } from '../http/client.ts';
import { LAB_STATUSES, LabRepository, type LabStatus } from '../database/lab-repository.ts';
import type { Logger } from '../observability/logger.ts';
import { localDate, weeklySlot } from '../scheduling/slots.ts';
import { randomIds } from '../util/hash.ts';
import type { Clock } from '../util/time.ts';
import { LAB_ROLES, runSundayLab, type LabResult } from '../workflows/sunday-lab.ts';
import { CliUsageError, selectLlm } from './daily-pulse.ts';

export interface LabCliArgs {
  fixture: boolean;
  dryRun: boolean;
  force: boolean;
  slotDate: string | undefined;
  maxCost: string | undefined;
  llm: string;
  lesson: string | undefined;
}

export async function commandSundayLab(args: LabCliArgs, ctx: { db: Db; config: AppConfig; clock: Clock; http: HttpClient; logger: Logger; reportsDir: string; signal: AbortSignal }): Promise<number> {
  const { config } = ctx;
  if (args.lesson !== undefined && !config.curriculum.lessons.some((l) => l.id === args.lesson)) {
    throw new CliUsageError(`--lesson must be a lesson id of config/curriculum.json: ${config.curriculum.lessons.map((l) => l.id).join(', ')}`);
  }
  if (args.slotDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(args.slotDate)) throw new CliUsageError('--slot must be YYYY-MM-DD (a Sunday)');
  const maxCost = args.maxCost === undefined ? undefined : parseUsdToMicros(args.maxCost);
  const budget = runBudget(config.settings.budget, 'sunday-lab', maxCost);
  const { llm, models } = selectLlm(args.llm, config, args.dryRun, process.env, LAB_ROLES, 'sunday-lab');
  const schedule = config.schedules.workflows['sunday-lab'];
  let slot;
  try {
    slot = weeklySlot(schedule.time, schedule.days, config.settings.timezone, args.slotDate === undefined ? { now: ctx.clock.now() } : { date: args.slotDate });
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error));
  }
  const mode = args.fixture ? 'fixture' : 'live';
  if (args.dryRun) ctx.db.exec('SAVEPOINT lab_dry_run');
  let result: LabResult;
  try {
    result = await runSundayLab(
      { db: ctx.db, config, llm, models, ids: randomIds, now: () => ctx.clock.now(), logger: ctx.logger, reportsDir: ctx.reportsDir, http: ctx.http },
      { mode, slot, budget, force: args.force, dryRun: args.dryRun, signal: ctx.signal, ...(args.lesson === undefined ? {} : { lessonId: args.lesson }) },
    );
  } finally {
    if (args.dryRun) {
      ctx.db.exec('ROLLBACK TO lab_dry_run');
      ctx.db.exec('RELEASE lab_dry_run');
    }
  }
  const lines = [`Sunday Lab ${slot.date}${args.dryRun ? ' [DRY RUN: nothing saved]' : ''}`, `Run ${result.runId}: ${result.status}${result.reason === null ? '' : ` (${result.reason})`}`];
  const r = result.report;
  if (r !== null) {
    lines.push(`Report ${r.reportId} rev ${String(r.revision)}: ${r.status}${r.statusReason === null ? '' : ` (${r.statusReason})`}; LLM ${r.llm.provider}${r.llm.synthetic ? ' (synthetic mock)' : ''}`);
    if (r.lesson !== null) lines.push(`Lesson ${String(r.lesson.number)} of ${String(r.lesson.total)}: ${r.lesson.title} (${r.lesson.id}, level ${String(r.lesson.level)} ${r.lesson.levelTitle})${r.lesson.chosenBy === 'user' ? ' [--lesson]' : ''}`);
    for (const p of r.documentation.pages) lines.push(`  docs ${p.path}: ${p.outcome}${p.contentHash === null ? '' : ` ${p.contentHash.slice(0, 12)}`}; ${String(p.sectionsUsed)} section(s) used, ${String(p.sectionsNotUsed.length)} not used${p.note === null ? '' : ` (${p.note})`}`);
    if (r.theory !== null) lines.push(`Theory: "${r.theory.title}": ${String(r.theory.parts.reduce((n, p) => n + p.paragraphs.length, 0))} verified paragraph(s), ${String(r.theory.selfCheck.length)} self-check question(s)`);
    lines.push(`Lab: ${r.labOutcome.status}${r.labOutcome.reason === null ? '' : ` (${r.labOutcome.reason})`}${r.labOutcome.correctedFor === null ? '' : `; corrected once for ${r.labOutcome.correctedFor.join(', ')}`}; checks ${String(r.safety.filter((c) => c.passed).length)}/${String(r.safety.length)} passed`);
    if (r.lab !== null) lines.push(`Lab ${r.lab.labId}: "${r.lab.title}" (${String(r.lab.labMinutes)} min; lesson ${String(r.lab.totalMinutes)} min), status not_started`);
    if (r.omissions.length > 0) lines.push(`Omitted ${String(r.omissions.length)} statement(s) that were not verified (see the report's run details)`);
    for (const c of r.safety.filter((x) => !x.passed)) lines.push(`  failed: ${c.name}: ${c.detail}`);
    lines.push(`Calls ${String(r.usageSummary.paidCalls)} (+${String(r.usageSummary.cacheHits)} cached), committed ${formatMicros(r.usageSummary.committedCostMicros)} of cap ${formatMicros(budget.capMicros)}; month to date ${formatMicros(r.usageSummary.monthToDateCommittedMicros)}`);
    for (const w of r.warnings) lines.push(`  warning: ${w}`);
    if (result.paths !== null) lines.push(`Written: ${result.paths.markdown}`, `         ${result.paths.json}`);
    else if (args.dryRun && result.markdown !== null) lines.push('', result.markdown);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return result.status === 'success' || result.status === 'skipped' ? 0 : result.status === 'failed' ? 2 : 4;
}

/** User progress on labs: list, change status, record a measured outcome. Never automatic. */
export function commandLab(db: Db, config: AppConfig, clock: Clock, args: { id: string | undefined; status: string | undefined; metric: string | undefined; value: string | undefined; note: string | undefined }): number {
  const repo = new LabRepository(db);
  const at = clock.now().toISOString();
  if (args.id === undefined) {
    const labs = repo.listLabs(20);
    if (labs.length === 0) {
      process.stdout.write('No labs yet. Run `npm run radar -- sunday-lab` for the next Claude Code lesson.\n');
      return 0;
    }
    for (const l of labs) {
      process.stdout.write(`${l.id}  ${localDate(new Date(l.slot), config.settings.timezone)}  ${l.status.padEnd(11)}  ${l.title}${l.outcomes.length === 0 ? '' : `  (${String(l.outcomes.length)} outcome(s))`}\n`);
    }
    return 0;
  }
  const lab = repo.getLab(args.id);
  if (lab === null) throw new CliUsageError(`no lab with id ${args.id}`);
  if (args.status !== undefined) {
    if (!(LAB_STATUSES as readonly string[]).includes(args.status)) throw new CliUsageError(`--status must be one of ${LAB_STATUSES.join(', ')}`);
    repo.setStatus(lab.id, args.status as LabStatus, at);
  }
  if (args.metric !== undefined || args.value !== undefined) {
    if (args.metric === undefined || args.value === undefined) throw new CliUsageError('--metric and --value go together');
    const metrics = repo.labMetrics(lab.id);
    if (!metrics.includes(args.metric)) throw new CliUsageError(`unknown metric ${args.metric}; this lab defines: ${metrics.join(', ')}`);
    if (args.value.length > 200 || (args.note?.length ?? 0) > 1000) throw new CliUsageError('--value is limited to 200 characters and --note to 1000');
    repo.addOutcome({ id: randomIds('outcome'), labId: lab.id, metric: args.metric, value: args.value, note: args.note ?? null, at });
  }
  const now = repo.getLab(lab.id) ?? lab;
  process.stdout.write(`${now.id}  ${now.status}  ${now.title}\n`);
  for (const o of now.outcomes) process.stdout.write(`  ${o.recordedAt.slice(0, 16)}  ${o.metric} = ${o.value}${o.note === null ? '' : `  (${o.note})`}  [measured by you]\n`);
  return 0;
}

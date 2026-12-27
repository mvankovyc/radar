import type { ModelChoice } from '../agents/runner.ts';
import { formatMicros, parseUsdToMicros, runBudget } from '../budget/ledger.ts';
import type { AppConfig } from '../config/load.ts';
import type { Db } from '../database/db.ts';
import type { HttpClient } from '../http/client.ts';
import { systemResolver } from '../http/client.ts';
import { createProviderFetch } from '../http/provider-transport.ts';
import { createMockLlmClient, MOCK_MODEL, MOCK_PRICING, MOCK_PRICING_VERSION } from '../llm/mock.ts';
import { MOCK_ROLE_HANDLERS } from '../llm/mock-roles.ts';
import { createOpenAiClient } from '../llm/openai.ts';
import { createDenyingLlmClient, type LlmClient } from '../llm/types.ts';
import type { Logger } from '../observability/logger.ts';
import type { RoleId } from '../schemas/config.ts';
import { dailySlot } from '../scheduling/slots.ts';
import { runCollection } from '../services/collect.ts';
import { randomIds } from '../util/hash.ts';
import type { Clock } from '../util/time.ts';
import { runDailyPulse, type DailyPulseResult } from '../workflows/daily-pulse.ts';

export class CliUsageError extends Error {
  override name = 'CliUsageError';
}

/**
 * Model selection. The mock is the default. OpenAI requires all of: --llm openai, not a dry run,
 * settings.budget.liveEnabled, a user-supplied config/models.json with model ids and prices for
 * both roles, and the API key in the configured environment variable.
 */
export type RoleModels = Partial<Record<RoleId, ModelChoice>>;

export const DAILY_ROLES: readonly RoleId[] = ['research-scout', 'fact-checker'];

export function selectLlm(choice: string, config: AppConfig, dryRun: boolean, env: NodeJS.ProcessEnv, roles: readonly RoleId[] = DAILY_ROLES, workflow: 'daily-pulse' | 'wednesday-deep-dive' | 'weekly-intelligence' | 'sunday-lab' = 'daily-pulse'): { llm: LlmClient; models: RoleModels } {
  if (choice === 'mock') {
    const mock: ModelChoice = { provider: 'mock', model: MOCK_MODEL, reasoningEffort: null, pricing: MOCK_PRICING, pricingVersion: MOCK_PRICING_VERSION };
    return { llm: createMockLlmClient(MOCK_ROLE_HANDLERS), models: Object.fromEntries(roles.map((r) => [r, mock])) };
  }
  if (choice !== 'openai') throw new CliUsageError(`unknown --llm ${choice} (mock | openai)`);
  if (config.settings.hosting.mode === 'mirror') throw new CliUsageError('this PC is a mirror of the hosted database (hosting.mode is mirror): paid calls run only in GitHub Actions, never here');
  if (dryRun) throw new CliUsageError('dry runs make no live model calls; drop --llm openai or --dry-run');
  if (!config.settings.budget.liveEnabled) throw new CliUsageError('live model calls are disabled: set budget.liveEnabled to true in config/settings.json');
  const models = config.models;
  if (models === null) throw new CliUsageError('config/models.json is missing: copy config/models.example.json and fill in verified model ids and prices');
  const pick = (role: RoleId): ModelChoice => {
    // A per-workflow override wins over the role's default model.
    const r = models.workflowRoles?.[workflow]?.[role] ?? models.roles[role];
    if (r === undefined || r.model === null) throw new CliUsageError(`config/models.json: no model configured for ${role}`);
    const pricing = models.pricing[r.model];
    if (pricing === undefined) throw new CliUsageError(`config/models.json: no pricing for ${r.model}`);
    return { provider: 'openai', model: r.model, reasoningEffort: r.reasoningEffort, pricing, pricingVersion: models.pricingVersion };
  };
  const key = env[models.apiKeyEnvVar];
  if (key === undefined || key.trim() === '') throw new CliUsageError(`environment variable ${models.apiKeyEnvVar} is not set`);
  const llm = createOpenAiClient({ apiKey: key, timeoutMs: models.requestTimeoutMs, fetch: createProviderFetch(models.endpoint, systemResolver) });
  return { llm, models: Object.fromEntries(roles.map((r) => [r, pick(r)])) };
}

export interface PulseCliArgs {
  fixture: boolean;
  dryRun: boolean;
  force: boolean;
  noCollect: boolean;
  slotDate: string | undefined;
  maxCost: string | undefined;
  llm: string;
}

export async function commandDailyPulse(args: PulseCliArgs, ctx: { db: Db; config: AppConfig; clock: Clock; http: HttpClient; logger: Logger; reportsDir: string; signal: AbortSignal }): Promise<number> {
  const { config } = ctx;
  if (args.slotDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(args.slotDate)) throw new CliUsageError('--slot must be YYYY-MM-DD');
  const maxCost = args.maxCost === undefined ? undefined : parseUsdToMicros(args.maxCost);
  const budget = runBudget(config.settings.budget, 'daily-pulse', maxCost);
  const { llm, models } = selectLlm(args.llm, config, args.dryRun, process.env);
  const time = config.schedules.workflows['daily-pulse'].time;
  const slot = dailySlot(time, config.settings.timezone, args.slotDate === undefined ? { now: ctx.clock.now() } : { date: args.slotDate });
  const mode = args.fixture ? 'fixture' : 'live';

  if (args.dryRun) ctx.db.exec('SAVEPOINT pulse_dry_run');
  let result: DailyPulseResult;
  try {
    result = await runDailyPulse(
      {
        db: ctx.db, config, llm, models, ids: randomIds, now: () => ctx.clock.now(), logger: ctx.logger, reportsDir: ctx.reportsDir,
        collect: async (signal) => {
          if (args.noCollect) return null;
          const deny = createDenyingLlmClient();
          const summary = await runCollection({ db: ctx.db, config, http: ctx.http, clock: ctx.clock, ids: randomIds, logger: ctx.logger, llm: deny }, { mode, cadence: 'daily', signal });
          if (deny.calls.length > 0) throw new Error('collection attempted an LLM call');
          return summary;
        },
      },
      { mode, slot, budget, force: args.force, dryRun: args.dryRun, signal: ctx.signal },
    );
  } finally {
    if (args.dryRun) {
      ctx.db.exec('ROLLBACK TO pulse_dry_run');
      ctx.db.exec('RELEASE pulse_dry_run');
    }
  }

  const lines = [`Daily Pulse ${slot.date} (slot ${slot.at}, window from ${slot.previous})${args.dryRun ? ' [DRY RUN: nothing saved]' : ''}`, `Run ${result.runId}: ${result.status}${result.reason === null ? '' : ` (${result.reason})`}`];
  const r = result.report;
  if (r !== null) {
    lines.push(`Report ${r.reportId} rev ${String(r.revision)}: ${r.status}; ${String(r.items.length)} item(s); LLM ${r.llm.provider}${r.llm.synthetic ? ' (synthetic mock)' : ''}`);
    lines.push(`Calls ${String(r.usageSummary.paidCalls)}, committed ${formatMicros(r.usageSummary.committedCostMicros)} of cap ${formatMicros(budget.capMicros)}; month to date ${formatMicros(r.usageSummary.monthToDateCommittedMicros)}`);
    for (const w of r.warnings) lines.push(`  warning: ${w}`);
    if (result.paths !== null) lines.push(`Written: ${result.paths.markdown}`, `         ${result.paths.json}`);
    else if (args.dryRun && result.markdown !== null) lines.push('', result.markdown);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return result.status === 'success' || result.status === 'partial' || result.status === 'skipped' ? 0 : result.status === 'failed' ? 2 : 4;
}

export function commandCosts(db: Db, month: string): number {
  const rows = db.prepare(`SELECT provider, model, role_id, status, COUNT(*) AS n,
      SUM(reserved_cost_micros) AS reserved, SUM(COALESCE(actual_cost_micros, 0)) AS actual,
      SUM(COALESCE(actual_input_tokens, reserved_input_tokens)) AS input, SUM(COALESCE(actual_output_tokens, reserved_output_tokens)) AS output
    FROM budget_ledger WHERE month = ? GROUP BY provider, model, role_id, status ORDER BY provider, model, role_id, status`).all(month) as unknown as
    { provider: string; model: string; role_id: string; status: string; n: number; reserved: number; actual: number; input: number; output: number }[];
  const lines = [`Budget ledger for ${month} (committed = actual when reconciled, reservation when open or uncertain)`, '', 'provider  model                role             status      calls   reserved       actual      tokens in/out'];
  let committed = 0;
  for (const r of rows) {
    committed += r.status === 'reconciled' || r.status === 'overage' ? r.actual : r.status === 'released' ? 0 : r.reserved;
    lines.push(`${r.provider.padEnd(9)} ${r.model.padEnd(20)} ${r.role_id.padEnd(16)} ${r.status.padEnd(10)} ${String(r.n).padStart(5)} ${formatMicros(r.reserved).padStart(12)} ${formatMicros(r.actual).padStart(12)}   ${String(r.input)}/${String(r.output)}`);
  }
  lines.push('', `Month committed: ${formatMicros(committed)}`);
  const open = db.prepare(`SELECT id, status, note FROM budget_ledger WHERE month = ? AND status IN ('uncertain', 'overage') ORDER BY created_at`).all(month) as unknown as { id: string; status: string; note: string | null }[];
  for (const o of open) lines.push(`  ${o.status}: ${o.id} ${o.note ?? ''}`);
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

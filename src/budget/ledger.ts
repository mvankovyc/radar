import type { BudgetConfig, ModelPricing } from '../schemas/config.ts';
import type { Db } from '../database/db.ts';
import { transaction } from '../database/db.ts';
import type { IdGenerator } from '../util/hash.ts';

/**
 * Budget ledger in integer USD microdollars (1 USD = 1,000,000). Every model request reserves a
 * conservative upper bound of cost, input tokens, output tokens and one call slot, atomically,
 * against both the workflow run caps and the monthly cap, before it is dispatched. Reconciliation
 * replaces the reservation with actual usage; unknown outcomes keep the reservation.
 */

/** Provider name of the offline mock; its synthetic prices are excluded from monthly spend. */
export const MOCK_PROVIDER = 'mock';

export type WorkflowId = keyof BudgetConfig['workflows'];

export interface RunBudget {
  workflowId: WorkflowId;
  capMicros: number;
  maxRequests: number;
  maxInputTokens: number;
  maxOutputTokens: number;
}

/** Capacity that must stay free after this reservation (e.g. the verification allocation). */
export interface BudgetHold {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
}

export const NO_HOLD: BudgetHold = { requests: 0, inputTokens: 0, outputTokens: 0, costMicros: 0 };

export interface ReservationRequest {
  runId: string;
  run: RunBudget;
  roleId: string;
  provider: string;
  model: string;
  pricingVersion: string;
  pricing: ModelPricing;
  inputTokens: number;
  maxOutputTokens: number;
  hold?: BudgetHold;
}

export interface Reservation {
  id: string;
  costMicros: number;
  inputTokens: number;
  outputTokens: number;
}

export interface ProviderUsage {
  inputTokens: number;
  cachedInputTokens: number;
  /** Includes reasoning tokens (billed as output). */
  outputTokens: number;
}

export class BudgetExceededError extends Error {
  override name = 'BudgetExceededError';
}

/** Conservative token estimate without a provider tokenizer: 1 token per 3 UTF-8 bytes, +10%, +32 overhead. */
export function estimateTokens(text: string): number {
  return Math.ceil((Buffer.byteLength(text, 'utf8') / 3) * 1.1) + 32;
}

/** ceil(tokens * microsPerMillion / 1e6) in integer arithmetic. */
export function tokenCostMicros(tokens: number, microsPerMillion: number): number {
  if (!Number.isSafeInteger(tokens) || !Number.isSafeInteger(microsPerMillion) || tokens < 0 || microsPerMillion < 0) {
    throw new RangeError('token cost inputs must be non-negative safe integers');
  }
  return Math.ceil((tokens * microsPerMillion) / 1_000_000);
}

/** Upper bound: all input billed at the full (uncached) rate, all output tokens used. */
export function maxCostMicros(pricing: ModelPricing, inputTokens: number, maxOutputTokens: number): number {
  return tokenCostMicros(inputTokens, pricing.inputMicrosPerMillionTokens) + tokenCostMicros(maxOutputTokens, pricing.outputMicrosPerMillionTokens);
}

export function actualCostMicros(pricing: ModelPricing, usage: ProviderUsage): number {
  const cached = Math.min(usage.cachedInputTokens, usage.inputTokens);
  const cachedRate = pricing.cachedInputMicrosPerMillionTokens ?? pricing.inputMicrosPerMillionTokens;
  return (
    tokenCostMicros(usage.inputTokens - cached, pricing.inputMicrosPerMillionTokens) +
    tokenCostMicros(cached, cachedRate) +
    tokenCostMicros(usage.outputTokens, pricing.outputMicrosPerMillionTokens)
  );
}

/** Workflow caps from config, optionally lowered (never raised) by --max-cost. */
export function runBudget(config: BudgetConfig, workflowId: WorkflowId, maxCostMicros?: number): RunBudget {
  const w = config.workflows[workflowId];
  if (maxCostMicros !== undefined && (!Number.isSafeInteger(maxCostMicros) || maxCostMicros < 0)) throw new RangeError('--max-cost must be a non-negative amount');
  return {
    workflowId,
    capMicros: maxCostMicros === undefined ? w.capMicros : Math.min(w.capMicros, maxCostMicros),
    maxRequests: w.maxRequests,
    maxInputTokens: w.maxInputTokens,
    maxOutputTokens: w.maxOutputTokens,
  };
}

/** Calendar month in the configured time zone, e.g. "2026-12". */
export function budgetMonth(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }).formatToParts(at);
  const y = parts.find((p) => p.type === 'year')?.value ?? '';
  const m = parts.find((p) => p.type === 'month')?.value ?? '';
  return `${y}-${m}`;
}

/** Converts USD text such as "0.05" into micros without floating point. */
export function parseUsdToMicros(text: string): number {
  const match = /^(\d{1,6})(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (match === null) throw new RangeError(`not a USD amount: ${text}`);
  return Number(match[1]) * 1_000_000 + Number((match[2] ?? '').padEnd(6, '0'));
}

export function formatMicros(micros: number): string {
  const sign = micros < 0 ? '-' : '';
  const abs = Math.abs(micros);
  return `${sign}$${Math.floor(abs / 1_000_000)}.${String(abs % 1_000_000).padStart(6, '0')}`;
}

export interface UsageTotals {
  requests: number;
  committedCostMicros: number;
  actualCostMicros: number;
  inputTokens: number;
  outputTokens: number;
  uncertain: number;
  overages: number;
}

/** Committed = actual for reconciled rows, the full reservation for open or uncertain rows. */
const COMMITTED_SQL = `
  COUNT(*) AS requests,
  COALESCE(SUM(CASE WHEN status IN ('reconciled', 'overage') THEN actual_cost_micros ELSE reserved_cost_micros END), 0) AS committedCostMicros,
  COALESCE(SUM(CASE WHEN status IN ('reconciled', 'overage') THEN actual_cost_micros ELSE 0 END), 0) AS actualCostMicros,
  COALESCE(SUM(CASE WHEN status IN ('reconciled', 'overage') THEN actual_input_tokens ELSE reserved_input_tokens END), 0) AS inputTokens,
  COALESCE(SUM(CASE WHEN status IN ('reconciled', 'overage') THEN actual_output_tokens ELSE reserved_output_tokens END), 0) AS outputTokens,
  COALESCE(SUM(CASE WHEN status = 'uncertain' THEN 1 ELSE 0 END), 0) AS uncertain,
  COALESCE(SUM(CASE WHEN status = 'overage' THEN 1 ELSE 0 END), 0) AS overages`;

export class BudgetLedger {
  private readonly db: Db;
  private readonly config: BudgetConfig;
  private readonly timeZone: string;
  private readonly now: () => Date;
  private readonly ids: IdGenerator;

  constructor(opts: { db: Db; config: BudgetConfig; timeZone: string; now: () => Date; ids: IdGenerator }) {
    this.db = opts.db;
    this.config = opts.config;
    this.timeZone = opts.timeZone;
    this.now = opts.now;
    this.ids = opts.ids;
  }

  runUsage(runId: string): UsageTotals {
    return this.db.prepare(`SELECT ${COMMITTED_SQL} FROM budget_ledger WHERE run_id = ? AND status <> 'released'`).get(runId) as unknown as UsageTotals;
  }

  /** Real-provider spend for the month. Synthetic mock pricing never counts against the monthly cap. */
  monthUsage(month = budgetMonth(this.now(), this.timeZone)): UsageTotals {
    return this.db.prepare(`SELECT ${COMMITTED_SQL} FROM budget_ledger WHERE month = ? AND status <> 'released' AND provider <> '${MOCK_PROVIDER}'`).get(month) as unknown as UsageTotals;
  }

  /** Non-null when paid activity is halted: an overage exists that the user has not reviewed. */
  haltReason(): string | null {
    const row = this.db.prepare(`SELECT id, note FROM budget_ledger b WHERE status = 'overage'
      AND NOT EXISTS (SELECT 1 FROM budget_reviews r WHERE r.ledger_id = b.id AND r.action = 'overage_reviewed') ORDER BY created_at LIMIT 1`).get() as { id: string; note: string | null } | undefined;
    return row === undefined ? null : `paid activity halted: overage on ${row.id} (${row.note ?? 'actual cost exceeded reservation'}) needs review (radar budget, or the Budget page of radar ui)`;
  }

  /**
   * Reserve atomically. Throws BudgetExceededError, naming the binding limit, when any remaining
   * capacity (after open reservations and the requested hold) is insufficient.
   */
  reserve(req: ReservationRequest): Reservation {
    const hold = req.hold ?? NO_HOLD;
    const cost = maxCostMicros(req.pricing, req.inputTokens, req.maxOutputTokens);
    return this.atomically(() => {
      const halted = this.haltReason();
      if (halted !== null) throw new BudgetExceededError(halted);
      const run = this.runUsage(req.runId);
      const month = budgetMonth(this.now(), this.timeZone);
      const monthly = this.monthUsage(month);
      const checks: [boolean, string][] = [
        [run.requests + 1 + hold.requests <= req.run.maxRequests, `request cap ${req.run.maxRequests} (used ${run.requests}, held ${hold.requests})`],
        [run.inputTokens + req.inputTokens + hold.inputTokens <= req.run.maxInputTokens, `input token cap ${req.run.maxInputTokens} (used ${run.inputTokens}, need ${req.inputTokens}, held ${hold.inputTokens})`],
        [run.outputTokens + req.maxOutputTokens + hold.outputTokens <= req.run.maxOutputTokens, `output token cap ${req.run.maxOutputTokens} (used ${run.outputTokens}, need ${req.maxOutputTokens}, held ${hold.outputTokens})`],
        [run.committedCostMicros + cost + hold.costMicros <= req.run.capMicros, `run cost cap ${formatMicros(req.run.capMicros)} (committed ${formatMicros(run.committedCostMicros)}, need ${formatMicros(cost)}, held ${formatMicros(hold.costMicros)})`],
        [req.provider === MOCK_PROVIDER || monthly.committedCostMicros + cost <= this.config.monthlyCapMicros, `monthly cap ${formatMicros(this.config.monthlyCapMicros)} (committed ${formatMicros(monthly.committedCostMicros)}, need ${formatMicros(cost)})`],
      ];
      const failed = checks.find(([ok]) => !ok);
      if (failed !== undefined) throw new BudgetExceededError(`budget exceeded: ${failed[1]}`);
      const id = this.ids('budget');
      this.db
        .prepare(`INSERT INTO budget_ledger (id, run_id, workflow_id, month, provider, model, role_id, pricing_version, status,
          reserved_cost_micros, reserved_input_tokens, reserved_output_tokens, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?, ?)`)
        .run(id, req.runId, req.run.workflowId, month, req.provider, req.model, req.roleId, req.pricingVersion, cost, req.inputTokens, req.maxOutputTokens, this.now().toISOString());
      return { id, costMicros: cost, inputTokens: req.inputTokens, outputTokens: req.maxOutputTokens };
    });
  }

  /**
   * Replace a reservation with actual usage. 'unknown' (timeout, transport error, unparseable
   * response) keeps the full reservation as `uncertain`: no refund is assumed. Actual usage above
   * the reservation is recorded as `overage` and halts further paid activity.
   */
  reconcile(id: string, usage: ProviderUsage | 'unknown', pricing: ModelPricing, requestId: string | null, note?: string): void {
    const row = this.db.prepare('SELECT reserved_cost_micros, reserved_input_tokens, reserved_output_tokens, status FROM budget_ledger WHERE id = ?').get(id) as
      | { reserved_cost_micros: number; reserved_input_tokens: number; reserved_output_tokens: number; status: string }
      | undefined;
    if (row === undefined) throw new Error(`unknown reservation ${id}`);
    const at = this.now().toISOString();
    if (usage === 'unknown') {
      this.db.prepare(`UPDATE budget_ledger SET status = 'uncertain', request_id = ?, note = ?, reconciled_at = ? WHERE id = ?`).run(requestId, note ?? 'outcome unknown; reservation retained', at, id);
      return;
    }
    const cost = actualCostMicros(pricing, usage);
    const over = cost > row.reserved_cost_micros || usage.outputTokens > row.reserved_output_tokens;
    this.db
      .prepare(`UPDATE budget_ledger SET status = ?, actual_cost_micros = ?, actual_input_tokens = ?, actual_cached_input_tokens = ?, actual_output_tokens = ?,
        request_id = ?, reconciled_at = ?, note = ? WHERE id = ?`)
      .run(over ? 'overage' : 'reconciled', cost, usage.inputTokens, usage.cachedInputTokens, usage.outputTokens, requestId, at,
        over ? `actual ${formatMicros(cost)} / ${usage.outputTokens} output tokens exceeded reservation ${formatMicros(row.reserved_cost_micros)} / ${row.reserved_output_tokens}` : (note ?? null), id);
  }

  /** Only for requests that were certainly never sent. */
  release(id: string, note: string): void {
    this.db.prepare(`UPDATE budget_ledger SET status = 'released', note = ?, reconciled_at = ? WHERE id = ? AND status = 'reserved'`).run(note, this.now().toISOString(), id);
  }

  /** BEGIN IMMEDIATE at top level so concurrent processes serialize; a savepoint when nested. */
  private atomically<T>(fn: () => T): T {
    if (this.db.isTransaction) return transaction(this.db, fn);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}

import { z } from 'zod';
import type { Db } from '../database/db.ts';
import type { IdGenerator } from '../util/hash.ts';
import { formatMicros, parseUsdToMicros } from './ledger.ts';

/**
 * The user's manual budget actions (ARCHITECTURE "Budget guard": halt on overage until reviewed,
 * do not rewrite history; reconcile late charges against the original reservation).
 * - review an overage: the ledger row stays `overage` with its actual cost; a review row lifts the halt;
 * - settle an uncertain reservation with the figure from the provider's usage page, or as not billed.
 * Never called by a workflow or the scheduler. Caps are never changed here.
 */

export const REVIEW_ACTIONS = ['overage_reviewed', 'uncertain_settled', 'uncertain_not_billed'] as const;
export type ReviewAction = (typeof REVIEW_ACTIONS)[number];
export type Via = 'cli' | 'ui';

export class BudgetReviewError extends Error {}

const ledgerRowSchema = z.object({
  id: z.string(),
  run_id: z.string(),
  workflow_id: z.string(),
  month: z.string(),
  provider: z.string(),
  model: z.string(),
  role_id: z.string(),
  pricing_version: z.string(),
  status: z.enum(['reserved', 'reconciled', 'uncertain', 'released', 'overage']),
  reserved_cost_micros: z.number().int(),
  reserved_input_tokens: z.number().int(),
  reserved_output_tokens: z.number().int(),
  actual_cost_micros: z.number().int().nullable(),
  actual_input_tokens: z.number().int().nullable(),
  actual_output_tokens: z.number().int().nullable(),
  request_id: z.string().nullable(),
  created_at: z.string(),
  reconciled_at: z.string().nullable(),
  note: z.string().nullable(),
});
export type LedgerRow = z.infer<typeof ledgerRowSchema>;

export interface OpenItem {
  row: LedgerRow;
  kind: 'overage' | 'uncertain';
  /** Overage only: actual minus reserved cost. */
  excessMicros: number | null;
  /** Overage only: actual output tokens above the reserved maximum. */
  excessOutputTokens: number | null;
}

export interface ReviewRecord {
  id: string;
  ledgerId: string;
  action: ReviewAction;
  note: string;
  before: unknown;
  after: unknown;
  via: Via;
  createdAt: string;
}

const COLUMNS = `id, run_id, workflow_id, month, provider, model, role_id, pricing_version, status, reserved_cost_micros, reserved_input_tokens,
  reserved_output_tokens, actual_cost_micros, actual_input_tokens, actual_output_tokens, request_id, created_at, reconciled_at, note`;

function readRow(db: Db, id: string): LedgerRow | null {
  const r = db.prepare(`SELECT ${COLUMNS} FROM budget_ledger WHERE id = ?`).get(id);
  return r === undefined ? null : ledgerRowSchema.parse({ ...r });
}

/** Overages not yet reviewed (they halt paid calls) and uncertain reservations, oldest first. */
export function openItems(db: Db): OpenItem[] {
  const rows = db.prepare(`SELECT ${COLUMNS} FROM budget_ledger b WHERE status = 'uncertain'
    OR (status = 'overage' AND NOT EXISTS (SELECT 1 FROM budget_reviews r WHERE r.ledger_id = b.id AND r.action = 'overage_reviewed'))
    ORDER BY created_at, id`).all();
  return rows.map((r) => {
    const row = ledgerRowSchema.parse({ ...r });
    const over = row.status === 'overage';
    return {
      row,
      kind: over ? 'overage' : 'uncertain',
      excessMicros: over ? (row.actual_cost_micros ?? 0) - row.reserved_cost_micros : null,
      excessOutputTokens: over ? Math.max(0, (row.actual_output_tokens ?? 0) - row.reserved_output_tokens) : null,
    };
  });
}

export function reviewHistory(db: Db, limit = 50): ReviewRecord[] {
  const rows = db.prepare(`SELECT id, ledger_id, action, note, before_json, after_json, via, created_at FROM budget_reviews ORDER BY created_at DESC, id DESC LIMIT ?`).all(limit) as {
    id: string; ledger_id: string; action: ReviewAction; note: string; before_json: string; after_json: string; via: Via; created_at: string;
  }[];
  return rows.map((r) => ({ id: r.id, ledgerId: r.ledger_id, action: r.action, note: r.note, before: JSON.parse(r.before_json) as unknown, after: JSON.parse(r.after_json) as unknown, via: r.via, createdAt: r.created_at }));
}

function checkedNote(note: string | undefined): string {
  const n = (note ?? '').replace(/\s+/g, ' ').trim();
  if (n.length < 3) throw new BudgetReviewError('a note is required (at least 3 characters): say what you checked');
  if (n.length > 500) throw new BudgetReviewError('the note is longer than 500 characters');
  return n;
}

/** BEGIN IMMEDIATE so a concurrent reservation (scheduler, manual run) is serialized with the action. */
function immediate<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function snapshot(r: LedgerRow): Record<string, unknown> {
  return { status: r.status, reservedCostMicros: r.reserved_cost_micros, actualCostMicros: r.actual_cost_micros, actualInputTokens: r.actual_input_tokens, actualOutputTokens: r.actual_output_tokens, reconciledAt: r.reconciled_at, note: r.note };
}

function record(db: Db, ids: IdGenerator, ledgerId: string, action: ReviewAction, note: string, before: unknown, after: unknown, via: Via, at: string): string {
  const id = ids('review');
  db.prepare(`INSERT INTO budget_reviews (id, ledger_id, action, note, before_json, after_json, via, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, ledgerId, action, note, JSON.stringify(before), JSON.stringify(after), via, at);
  return id;
}

/** Marks an overage reviewed. The ledger row is unchanged; its actual cost keeps counting. */
export function reviewOverage(db: Db, opts: { ledgerId: string; note: string | undefined; via: Via; now: Date; ids: IdGenerator }): { reviewId: string; row: LedgerRow } {
  const note = checkedNote(opts.note);
  return immediate(db, () => {
    const row = readRow(db, opts.ledgerId);
    if (row === null) throw new BudgetReviewError(`no ledger row ${opts.ledgerId}`);
    if (row.status !== 'overage') throw new BudgetReviewError(`${row.id} is ${row.status}, not an overage`);
    if (db.prepare(`SELECT 1 FROM budget_reviews WHERE ledger_id = ? AND action = 'overage_reviewed'`).get(row.id) !== undefined) throw new BudgetReviewError(`${row.id} was already reviewed`);
    const reviewId = record(db, opts.ids, row.id, 'overage_reviewed', note, snapshot(row), { ...snapshot(row), haltLifted: true }, opts.via, opts.now.toISOString());
    return { reviewId, row };
  });
}

/**
 * Settles an uncertain reservation: with the cost the provider reports (`cost` in USD, e.g. "0.0012"),
 * or as not billed. Token counts stay at the reserved bounds (the usage page may not show them per
 * request). A figure above the reservation is recorded as an overage, which halts paid calls until
 * reviewed, exactly as if the provider had reported it.
 */
export function settleUncertain(db: Db, opts: { ledgerId: string; cost: string | undefined; notBilled: boolean; note: string | undefined; via: Via; now: Date; ids: IdGenerator; monthlyCapMicros: number }): { reviewId: string; status: 'reconciled' | 'overage'; costMicros: number } {
  const note = checkedNote(opts.note);
  if (opts.notBilled === (opts.cost !== undefined && opts.cost !== '')) throw new BudgetReviewError('give either a cost (USD, e.g. 0.0012) or "not billed", not both');
  let costMicros = 0;
  if (!opts.notBilled) {
    try {
      costMicros = parseUsdToMicros(opts.cost ?? '');
    } catch {
      throw new BudgetReviewError(`not a USD amount: ${opts.cost ?? ''} (use e.g. 0.0012, at most 6 decimals)`);
    }
    if (costMicros > opts.monthlyCapMicros) throw new BudgetReviewError(`${formatMicros(costMicros)} is more than the monthly cap ${formatMicros(opts.monthlyCapMicros)} for one request; check the figure`);
  }
  return immediate(db, () => {
    const row = readRow(db, opts.ledgerId);
    if (row === null) throw new BudgetReviewError(`no ledger row ${opts.ledgerId}`);
    if (row.status !== 'uncertain') throw new BudgetReviewError(`${row.id} is ${row.status}, not uncertain`);
    const at = opts.now.toISOString();
    const status = costMicros > row.reserved_cost_micros ? 'overage' : 'reconciled';
    const ledgerNote = `${opts.notBilled ? 'settled by user: not billed' : `settled by user: ${formatMicros(costMicros)}`} (was uncertain: ${row.note ?? 'outcome unknown'})`.slice(0, 1000);
    db.prepare(`UPDATE budget_ledger SET status = ?, actual_cost_micros = ?, actual_input_tokens = ?, actual_cached_input_tokens = 0, actual_output_tokens = ?, reconciled_at = ?, note = ? WHERE id = ? AND status = 'uncertain'`)
      .run(status, costMicros, opts.notBilled ? 0 : row.reserved_input_tokens, opts.notBilled ? 0 : row.reserved_output_tokens, at, status === 'overage' ? `${ledgerNote}; exceeds reservation ${formatMicros(row.reserved_cost_micros)}` : ledgerNote, row.id);
    const after = readRow(db, row.id);
    if (after === null) throw new Error('ledger row vanished');
    const reviewId = record(db, opts.ids, row.id, opts.notBilled ? 'uncertain_not_billed' : 'uncertain_settled', note, snapshot(row), snapshot(after), opts.via, at);
    return { reviewId, status, costMicros };
  });
}

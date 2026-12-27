import type { AppConfig } from '../config/load.ts';
import type { Db } from '../database/db.ts';
import { BudgetLedger, MOCK_PROVIDER, type UsageTotals } from './ledger.ts';

/**
 * Month expenses as data, shared by the local UI (Configuration page) and the phone export, so both
 * show the same numbers. Same rule as the ledger: actual cost for settled rows, the full
 * reservation for open or uncertain ones; released rows and the free mock model never count.
 */

const COMMITTED = `COALESCE(SUM(CASE WHEN status IN ('reconciled', 'overage') THEN actual_cost_micros ELSE reserved_cost_micros END), 0)`;

export interface WorkflowExpense { workflowId: string; runs: number; calls: number; committedMicros: number; actualMicros: number; capPerRunMicros: number | null }
export interface ModelExpense { model: string; calls: number; committedMicros: number; inputTokens: number; outputTokens: number }
export interface MonthExpense { month: string; calls: number; committedMicros: number }

export interface ExpenseSummary {
  month: string;
  monthlyCapMicros: number;
  usage: UsageTotals;
  byWorkflow: WorkflowExpense[];
  byModel: ModelExpense[];
  /** Newest month first, at most 12. */
  history: MonthExpense[];
}

export function expenseSummary(db: Db, config: AppConfig, month: string, ledger: BudgetLedger): ExpenseSummary {
  const caps = config.settings.budget.workflows;
  const byWorkflow = (db.prepare(`SELECT workflow_id AS w, COUNT(DISTINCT run_id) AS runs, COUNT(*) AS calls, ${COMMITTED} AS committed,
      COALESCE(SUM(CASE WHEN status IN ('reconciled', 'overage') THEN actual_cost_micros ELSE 0 END), 0) AS actual
    FROM budget_ledger WHERE month = ? AND status <> 'released' AND provider <> ? GROUP BY workflow_id ORDER BY committed DESC, workflow_id`).all(month, MOCK_PROVIDER) as { w: string; runs: number; calls: number; committed: number; actual: number }[])
    .map((r) => ({ workflowId: r.w, runs: r.runs, calls: r.calls, committedMicros: r.committed, actualMicros: r.actual, capPerRunMicros: r.w in caps ? caps[r.w as keyof typeof caps].capMicros : null }));
  const byModel = (db.prepare(`SELECT model, COUNT(*) AS calls, ${COMMITTED} AS committed, COALESCE(SUM(actual_input_tokens), 0) AS tin, COALESCE(SUM(actual_output_tokens), 0) AS tout
    FROM budget_ledger WHERE month = ? AND status <> 'released' AND provider <> ? GROUP BY model ORDER BY committed DESC, model`).all(month, MOCK_PROVIDER) as { model: string; calls: number; committed: number; tin: number; tout: number }[])
    .map((r) => ({ model: r.model, calls: r.calls, committedMicros: r.committed, inputTokens: r.tin, outputTokens: r.tout }));
  const history = (db.prepare(`SELECT month, COUNT(*) AS calls, ${COMMITTED} AS committed FROM budget_ledger WHERE status <> 'released' AND provider <> ? GROUP BY month ORDER BY month DESC LIMIT 12`).all(MOCK_PROVIDER) as { month: string; calls: number; committed: number }[])
    .map((h) => ({ month: h.month, calls: h.calls, committedMicros: h.committed }));
  return { month, monthlyCapMicros: config.settings.budget.monthlyCapMicros, usage: { ...ledger.monthUsage(month) }, byWorkflow, byModel, history };
}

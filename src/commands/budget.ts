import { BudgetLedger, formatMicros } from '../budget/ledger.ts';
import { BudgetReviewError, openItems, reviewHistory, reviewOverage, settleUncertain, type OpenItem } from '../budget/review.ts';
import type { AppConfig } from '../config/load.ts';
import type { Db } from '../database/db.ts';
import { randomIds } from '../util/hash.ts';
import { CliUsageError } from './daily-pulse.ts';

export interface BudgetCliArgs {
  review: string | undefined;
  settle: string | undefined;
  cost: string | undefined;
  notBilled: boolean;
  note: string | undefined;
}

export function describeItem(i: OpenItem): string {
  const r = i.row;
  const head = `${r.id}  ${i.kind.toUpperCase()}  ${r.created_at.slice(0, 16)}  ${r.workflow_id} / ${r.role_id}  ${r.provider} ${r.model} (prices ${r.pricing_version})  run ${r.run_id}`;
  const detail = i.kind === 'overage'
    ? `reserved ${formatMicros(r.reserved_cost_micros)} / ${String(r.reserved_output_tokens)} output tokens; actual ${formatMicros(r.actual_cost_micros ?? 0)} / ${String(r.actual_output_tokens ?? 0)} output tokens (excess ${formatMicros(i.excessMicros ?? 0)}, ${String(i.excessOutputTokens ?? 0)} tokens)`
    : `reservation ${formatMicros(r.reserved_cost_micros)} kept and counted (outcome unknown); request id ${r.request_id ?? 'none'}`;
  return `${head}\n    ${detail}\n    note: ${r.note ?? '-'}`;
}

/** `radar budget`: list what needs the user, or record one manual action. */
export function commandBudget(db: Db, config: AppConfig, now: Date, args: BudgetCliArgs): number {
  if (args.review !== undefined && args.settle !== undefined) throw new CliUsageError('use --review or --settle, not both');
  try {
    if (args.review !== undefined) {
      const { reviewId } = reviewOverage(db, { ledgerId: args.review, note: args.note, via: 'cli', now, ids: randomIds });
      process.stdout.write(`Overage ${args.review} marked reviewed (${reviewId}). Its actual cost still counts.\n`);
    } else if (args.settle !== undefined) {
      const res = settleUncertain(db, { ledgerId: args.settle, cost: args.cost, notBilled: args.notBilled, note: args.note, via: 'cli', now, ids: randomIds, monthlyCapMicros: config.settings.budget.monthlyCapMicros });
      process.stdout.write(`Uncertain ${args.settle} settled at ${formatMicros(res.costMicros)} (${res.reviewId}): ${res.status}${res.status === 'overage' ? ' - above the reservation, so paid calls are halted until you review it' : ''}.\n`);
    }
  } catch (e) {
    if (e instanceof BudgetReviewError) throw new CliUsageError(e.message);
    throw e;
  }
  const ledger = new BudgetLedger({ db, config: config.settings.budget, timeZone: config.settings.timezone, now: () => now, ids: randomIds });
  const month = ledger.monthUsage();
  const halt = ledger.haltReason();
  const items = openItems(db);
  const lines = [
    `Budget: ${halt === null ? 'paid calls allowed' : `PAID CALLS HALTED - ${halt}`}`,
    `This month: committed ${formatMicros(month.committedCostMicros)} of ${formatMicros(config.settings.budget.monthlyCapMicros)}; ${String(month.requests)} paid call(s); uncertain ${String(month.uncertain)}`,
    '',
    items.length === 0 ? 'Nothing needs review.' : `Needs review (${String(items.length)}):`,
    ...items.map(describeItem),
  ];
  if (items.length > 0) {
    lines.push('', 'Actions (a note is required; nothing changes the caps):',
      '  overage:   radar budget --review ID --note "what you checked / fixed (e.g. updated prices in config/models.json)"',
      '  uncertain: radar budget --settle ID --cost 0.0012 --note "from the OpenAI usage page"',
      '             radar budget --settle ID --not-billed --note "not on the OpenAI usage page"');
  }
  const history = reviewHistory(db, 10);
  if (history.length > 0) {
    lines.push('', 'Recent actions:');
    for (const h of history) lines.push(`  ${h.createdAt.slice(0, 16)}  ${h.action.padEnd(20)} ${h.ledgerId}  via ${h.via}  ${h.note}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

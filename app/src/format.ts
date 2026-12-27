/** Integer microdollars as $0.000000 (same format as the radar's ledger). */
export function formatMicros(micros: number): string {
  const sign = micros < 0 ? '-' : '';
  const abs = Math.abs(micros);
  return `${sign}$${String(Math.floor(abs / 1_000_000))}.${String(abs % 1_000_000).padStart(6, '0')}`;
}

/** Report status -> label and tone, as in the local UI. Unknown statuses are shown as written. */
const STATUS: Record<string, [string, 'good' | 'warn' | 'bad' | 'none']> = {
  published: ['Published', 'good'],
  partial: ['Partial', 'warn'],
  limited: ['Limited', 'warn'],
  withheld: ['Withheld', 'bad'],
  operational_status: ['Operational status only', 'bad'],
  no_significant_updates: ['No significant updates', 'none'],
  no_suitable_paper: ['No suitable paper', 'none'],
  no_new_research: ['No new research', 'none'],
  no_input: ['No input', 'none'],
  insufficient_evidence: ['Insufficient evidence', 'none'],
  not_started: ['Not started', 'none'],
  in_progress: ['In progress', 'warn'],
  completed: ['Completed', 'good'],
  abandoned: ['Abandoned', 'none'],
};

export function statusOf(status: string): { label: string; tone: string } {
  const [label, tone] = STATUS[status] ?? [status, 'none'];
  return { label, tone };
}

export function utc(iso: string): string {
  return `${iso.slice(0, 16).replace('T', ' ')} UTC`;
}

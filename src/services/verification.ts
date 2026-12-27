/**
 * Deterministic claim checks, run before any semantic (model) verification. A claim failing here
 * is blocked without spending a model call.
 */

/** Numbers as written (12, 3.5, 40%, 1,000), normalized: commas removed, trailing ".0" kept distinct. */
export function numbersIn(text: string): string[] {
  return [...text.matchAll(/(?<![\p{L}\d])\d{1,3}(?:,\d{3})+(?:\.\d+)?|(?<![\p{L}\d.])\d+(?:\.\d+)?/gu)].map((m) => m[0].replace(/,/g, ''));
}

/** Units recognised directly after a number, mapped to one canonical spelling. */
const UNIT_CANON: [RegExp, string][] = [
  [/^(?:%|percent|per cent)$/i, '%'],
  [/^(?:ms|msec|milliseconds?)$/i, 'ms'],
  [/^(?:s|sec|secs|seconds?)$/i, 's'],
  [/^(?:min|mins|minutes?)$/i, 'min'],
  [/^(?:h|hrs?|hours?)$/i, 'h'],
  [/^(?:x|×|times)$/i, 'x'],
  [/^(?:k|thousand)$/i, 'k'],
  [/^(?:m|million)$/, 'M'],
  [/^(?:M)$/, 'M'],
  [/^(?:b|bn|billion|B)$/, 'B'],
  [/^(?:kb)$/i, 'KB'], [/^(?:mb)$/i, 'MB'], [/^(?:gb)$/i, 'GB'], [/^(?:tb)$/i, 'TB'],
  [/^(?:tokens?)$/i, 'tokens'],
];
const QUANTITY_RE = /(?<![\p{L}\d.])(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?:\s?(%|×|per cent|[A-Za-z]+))?/gu;

/** Number-unit pairs as written ("3.5 ms", "40%", "4x"); unit null when none is recognised. */
export function quantitiesIn(text: string): { value: string; unit: string | null }[] {
  return [...text.matchAll(QUANTITY_RE)].map((m) => {
    const word = m[2];
    const unit = word === undefined ? null : (UNIT_CANON.find(([re]) => re.test(word))?.[1] ?? null);
    return { value: (m[1] ?? '').replace(/,/g, ''), unit };
  });
}

/**
 * A claimed number whose unit differs from every use of that number in the evidence ("3.5 s" when
 * the evidence only says "3.5 ms"). Evidence without a unit for the number is not a mismatch.
 */
export function unitMismatches(claim: string, evidence: string): string[] {
  const ev = quantitiesIn(evidence);
  const out: string[] = [];
  for (const q of quantitiesIn(claim)) {
    if (q.unit === null) continue;
    const same = ev.filter((e) => e.value === q.value);
    if (same.length === 0 || same.some((e) => e.unit === q.unit || e.unit === null)) continue;
    out.push(`${q.value} ${q.unit} (evidence: ${[...new Set(same.map((e) => `${e.value} ${e.unit ?? ''}`.trim()))].join(', ')})`);
  }
  return out;
}

export interface ClaimCheckInput {
  text: string;
  evidenceIds: string[];
}

export function deterministicClaimCheck(claim: ClaimCheckInput, itemEvidence: ReadonlyMap<string, string>): string {
  if (claim.text.trim() === '') return 'empty claim';
  if (/https?:\/\/|www\./i.test(claim.text)) return 'claim contains a URL (citations come from stored evidence only)';
  if (claim.evidenceIds.length === 0) return 'claim cites no evidence';
  const unknown = claim.evidenceIds.filter((id) => !itemEvidence.has(id));
  if (unknown.length > 0) return `claim cites evidence not belonging to the item: ${unknown.join(', ')}`;
  const available = new Set(claim.evidenceIds.flatMap((id) => numbersIn(itemEvidence.get(id) ?? '')));
  const missing = numbersIn(claim.text).filter((n) => !available.has(n));
  if (missing.length > 0) return `numbers not found in cited evidence: ${[...new Set(missing)].join(', ')}`;
  const units = unitMismatches(claim.text, claim.evidenceIds.map((id) => itemEvidence.get(id) ?? '').join('\n'));
  if (units.length > 0) return `unit differs from cited evidence: ${[...new Set(units)].join('; ')}`;
  return 'ok';
}

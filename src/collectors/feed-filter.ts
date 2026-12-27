import type { SourceRecord } from '../schemas/records.ts';
import { normalizeCategory } from '../services/normalize.ts';
import { matchesTerm } from '../services/prefilter.ts';

/**
 * Deterministic relevance filtering of feed items by category and keyword. No LLM involvement.
 *
 * Rules, in order:
 * 1. No includeCategories and no includeKeywords: every item is accepted (`no_filter`).
 * 2. An item carrying an accepted category (after normalization and aliasing) is accepted (`category`).
 * 3. Otherwise, including uncategorized items, it is accepted if its title or description contains
 *    one of includeKeywords (`keyword`).
 * 4. Otherwise it is rejected (`no_match`).
 */

export interface FeedFilterRules {
  includeCategories?: readonly string[] | undefined;
  includeKeywords?: readonly string[] | undefined;
  /** Raw alias name -> raw canonical name; both are normalized before use. */
  categoryAliases?: Readonly<Record<string, string>> | undefined;
}

export type DecisionRule = 'no_filter' | 'category' | 'keyword' | 'no_match';

export interface ItemDecision {
  accepted: boolean;
  rule: DecisionRule;
  /** Canonical category that admitted the item. */
  category: string | null;
  /** Keyword that admitted the item. */
  keyword: string | null;
  uncategorized: boolean;
  reason: string;
}

export interface CategoryStat {
  /** Canonical (normalized, alias-resolved) name, used for comparison and storage. */
  name: string;
  /** First spelling seen in this document, for display. */
  display: string;
  /** Spellings seen in this document that normalize to the same name. */
  variants: string[];
  count: number;
  accepted: boolean;
}

export interface FeedDiagnostics {
  items: number;
  accepted: number;
  rejected: number;
  uncategorized: number;
  uncategorizedAccepted: number;
  acceptedByCategory: number;
  acceptedByKeyword: number;
  /** Sorted by count descending, then name. */
  categories: CategoryStat[];
}

export { normalizeCategory };

export interface CompiledRules {
  canonical: (name: string) => string;
  accepted: ReadonlySet<string>;
  categoryFilter: boolean;
  keywords: readonly string[];
}

export function compileRules(rules: FeedFilterRules): CompiledRules {
  const aliases = new Map<string, string>();
  for (const [alias, target] of Object.entries(rules.categoryAliases ?? {})) {
    aliases.set(normalizeCategory(alias), normalizeCategory(target));
  }
  // One level of aliasing: an alias maps to a canonical name, never to another alias.
  const canonical = (name: string): string => {
    const n = normalizeCategory(name);
    return aliases.get(n) ?? n;
  };
  return {
    canonical,
    accepted: new Set((rules.includeCategories ?? []).map(canonical)),
    categoryFilter: rules.includeCategories !== undefined,
    keywords: rules.includeKeywords ?? [],
  };
}

export function decideItem(record: SourceRecord, rules: CompiledRules): ItemDecision {
  const cats = [...new Set(record.categories.map(rules.canonical).filter((c) => c !== ''))];
  const uncategorized = cats.length === 0;
  const base = { uncategorized, category: null, keyword: null };
  if (!rules.categoryFilter && rules.keywords.length === 0) {
    return { ...base, accepted: true, rule: 'no_filter', reason: 'accepted: no filter configured' };
  }
  const hit = cats.find((c) => rules.accepted.has(c));
  if (hit !== undefined) {
    return { ...base, accepted: true, rule: 'category', category: hit, reason: `accepted: category "${hit}"` };
  }
  const where = uncategorized ? 'uncategorized' : `categories [${cats.join(', ')}] not accepted`;
  const text = `${record.title}\n${record.abstract ?? ''}`;
  const keyword = rules.keywords.find((k) => matchesTerm(text, k));
  if (keyword !== undefined) {
    return { ...base, accepted: true, rule: 'keyword', keyword, reason: `accepted: keyword "${keyword}" (${where})` };
  }
  const tail = rules.keywords.length > 0 ? 'no keyword match' : 'no keyword fallback configured';
  return { ...base, accepted: false, rule: 'no_match', reason: `rejected: ${where}, ${tail}` };
}

export function summarizeFeed(records: readonly SourceRecord[], decisions: readonly ItemDecision[], rules: CompiledRules): FeedDiagnostics {
  const stats = new Map<string, CategoryStat>();
  const d: FeedDiagnostics = { items: records.length, accepted: 0, rejected: 0, uncategorized: 0, uncategorizedAccepted: 0, acceptedByCategory: 0, acceptedByKeyword: 0, categories: [] };
  records.forEach((record, i) => {
    const decision = decisions[i];
    if (decision === undefined) return;
    if (decision.accepted) d.accepted++;
    else d.rejected++;
    if (decision.rule === 'category') d.acceptedByCategory++;
    if (decision.rule === 'keyword') d.acceptedByKeyword++;
    if (decision.uncategorized) {
      d.uncategorized++;
      if (decision.accepted) d.uncategorizedAccepted++;
    }
    const seen = new Set<string>();
    for (const raw of record.categories) {
      const name = rules.canonical(raw);
      if (name === '' || seen.has(name)) continue;
      seen.add(name);
      const stat = stats.get(name) ?? { name, display: raw, variants: [], count: 0, accepted: rules.accepted.has(name) };
      stat.count++;
      if (!stat.variants.includes(raw)) stat.variants.push(raw);
      stats.set(name, stat);
    }
  });
  d.categories = [...stats.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return d;
}

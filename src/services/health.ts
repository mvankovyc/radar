import type { FeedDiagnostics } from '../collectors/feed-filter.ts';
import type { CollectionResult, StructureSignals } from '../collectors/types.ts';

/**
 * Collector health, separating "the source is fine and had nothing new" from "we could not
 * read the source" and from "we read it, but its structure no longer matches the adapter".
 *
 * - healthy:            structure as expected, new in-window records found
 * - empty:              structure as expected, nothing in the window (a real "no news")
 * - not_modified:       the server answered 304; structure not re-checked this time
 * - degraded:           records extracted, but a signal regressed (fewer links than usual, lost
 *                       dates, failed article pages, truncation)
 * - structure_changed:  document fetched but unparseable, too few structural units, or most
 *                       units/pages no longer yield required fields: the adapter needs updating
 * - fetch_failed:       network/HTTP failure; nothing to judge
 * - blocked:            refused by URL policy or robots.txt
 * - skipped:            not run (disabled, unverified in live mode, wrong cadence)
 */
export type HealthStatus = 'healthy' | 'empty' | 'not_modified' | 'degraded' | 'structure_changed' | 'fetch_failed' | 'blocked' | 'skipped';

export interface HealthCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface HealthMetrics {
  documentsFetched: number;
  documentsNotModified: number;
  unitsFound: number;
  unitsParsed: number;
  expectedMinUnits: number;
  inWindow: number;
  titleCoverage: number | null;
  dateCoverage: number | null;
  detailAttempted: number;
  detailParsed: number;
  truncated: boolean;
  /** Feed adapters: category and relevance statistics for the whole document. */
  feed: FeedDiagnostics | null;
  /** Categories not seen in any earlier run of this source (null: no history to compare with). */
  newCategories: { name: string; display: string; count: number; accepted: boolean }[] | null;
}

export interface HealthReport {
  status: HealthStatus;
  message: string;
  metrics: HealthMetrics;
  checks: HealthCheck[];
}

/** Summary of the source's recent healthy/empty runs. Null fields mean "no history yet". */
export interface HealthBaseline {
  runs: number;
  medianUnits: number | null;
  medianDateCoverage: number | null;
}

export const HEALTH_THRESHOLDS = {
  /** Fewer than this share of units parsing into records means the format changed. */
  minParsedShare: 0.5,
  /** Article pages: fewer than this share yielding a title means the page template changed. */
  minDetailShare: 0.5,
  /** Units below this share of the baseline median = degraded. */
  minUnitsVsBaseline: 0.5,
  /** Baseline date coverage above this, now zero = degraded (dates stopped extracting). */
  datesExpectedAbove: 0.5,
  /** Baseline needs this many runs before it is used. */
  minBaselineRuns: 3,
} as const;

function ratio(part: number, whole: number): number | null {
  return whole === 0 ? null : Math.round((part / whole) * 1000) / 1000;
}

export function metricsFrom(signals: StructureSignals, inWindow: number, truncated: boolean, feed: FeedDiagnostics | null = null): HealthMetrics {
  return {
    documentsFetched: signals.documentsFetched,
    documentsNotModified: signals.documentsNotModified,
    unitsFound: signals.unitsFound,
    unitsParsed: signals.unitsParsed,
    expectedMinUnits: signals.expectedMinUnits,
    inWindow,
    titleCoverage: ratio(signals.withTitle, signals.unitsParsed),
    dateCoverage: ratio(signals.withDate, signals.unitsParsed),
    detailAttempted: signals.detailAttempted,
    detailParsed: signals.detailParsed,
    truncated,
    feed,
    newCategories: null,
  };
}

export interface HealthContext {
  /** Canonical category names recorded for this source in earlier runs. */
  knownCategories?: ReadonlySet<string> | undefined;
}

export function evaluateHealth(result: CollectionResult, baseline: HealthBaseline, context: HealthContext = {}): HealthReport {
  const s = result.signals;
  const metrics = metricsFrom(s, result.records.length, result.truncated, result.feed);
  const checks: HealthCheck[] = [];
  const add = (name: string, ok: boolean, detail: string): boolean => {
    checks.push({ name, ok, detail });
    return ok;
  };

  // 1. Could we reach the source at all?
  if (s.blocked.length > 0 && s.documentsFetched === 0) {
    add('access', false, s.blocked[0] ?? 'blocked');
    return { status: 'blocked', message: `refused by policy: ${s.blocked[0] ?? ''}`, metrics, checks };
  }
  if (s.documentsFetched === 0 && s.documentsNotModified === 0) {
    add('fetch', false, s.fetchErrors[0] ?? result.error ?? 'no document fetched');
    return { status: 'fetch_failed', message: s.fetchErrors[0] ?? result.error ?? 'no document fetched', metrics, checks };
  }
  add('fetch', true, `${s.documentsFetched} fetched, ${s.documentsNotModified} not modified`);

  // 2. Is the document still the structure the adapter understands?
  if (s.parseErrors.length > 0) {
    add('document-parse', false, s.parseErrors[0] ?? '');
    return { status: 'structure_changed', message: `document could not be parsed: ${s.parseErrors[0] ?? ''}`, metrics, checks };
  }
  add('document-parse', true, 'parsed');

  if (s.documentsFetched === 0) {
    return { status: 'not_modified', message: 'server reported no change (304); structure not re-checked', metrics, checks };
  }

  if (!add('structural-units', s.unitsFound >= s.expectedMinUnits, `${s.unitsFound} found, expected >= ${s.expectedMinUnits}`)) {
    return { status: 'structure_changed', message: `found ${s.unitsFound} entries/links, expected at least ${s.expectedMinUnits}: page or feed layout likely changed`, metrics, checks };
  }
  if (s.unitsFound > 0) {
    const share = s.unitsParsed / s.unitsFound;
    if (!add('units-parse', share >= HEALTH_THRESHOLDS.minParsedShare, `${s.unitsParsed}/${s.unitsFound} units yielded valid records`)) {
      return { status: 'structure_changed', message: `only ${s.unitsParsed} of ${s.unitsFound} entries/links yielded valid records`, metrics, checks };
    }
  }
  if (s.detailAttempted > 0) {
    const share = s.detailParsed / s.detailAttempted;
    if (!add('article-pages', share >= HEALTH_THRESHOLDS.minDetailShare, `${s.detailParsed}/${s.detailAttempted} article pages yielded a title`)) {
      return { status: 'structure_changed', message: `only ${s.detailParsed} of ${s.detailAttempted} article pages yielded required metadata: article template likely changed`, metrics, checks };
    }
  }

  // 3. Regressions against this source's own history.
  const warnings: string[] = [];
  const useBaseline = baseline.runs >= HEALTH_THRESHOLDS.minBaselineRuns;
  if (useBaseline && baseline.medianUnits !== null && baseline.medianUnits > 0) {
    const ok = s.unitsFound >= baseline.medianUnits * HEALTH_THRESHOLDS.minUnitsVsBaseline;
    if (!add('units-vs-baseline', ok, `${s.unitsFound} vs median ${baseline.medianUnits} over ${baseline.runs} runs`)) {
      warnings.push(`only ${s.unitsFound} entries/links vs usual ${baseline.medianUnits}`);
    }
  } else {
    add('units-vs-baseline', true, `baseline unavailable (${baseline.runs} prior runs)`);
  }
  if (useBaseline && baseline.medianDateCoverage !== null && baseline.medianDateCoverage > HEALTH_THRESHOLDS.datesExpectedAbove && s.unitsParsed > 0) {
    if (!add('date-extraction', s.withDate > 0, `${s.withDate}/${s.unitsParsed} with dates; usual coverage ${baseline.medianDateCoverage}`)) {
      warnings.push('dates are no longer being extracted');
    }
  }
  if (result.feed !== null) {
    const f = result.feed;
    const known = context.knownCategories;
    add('relevance', true, `${f.accepted} accepted (${f.acceptedByCategory} category, ${f.acceptedByKeyword} keyword), ${f.rejected} rejected, ${f.uncategorized} uncategorized of ${f.items}`);
    if (known === undefined || known.size === 0) {
      add('feed-categories', true, `baseline recorded: ${f.categories.length} categories`);
    } else {
      const fresh = f.categories.filter((c) => !known.has(c.name));
      metrics.newCategories = fresh.map((c) => ({ name: c.name, display: c.display, count: c.count, accepted: c.accepted }));
      const unaccepted = fresh.filter((c) => !c.accepted);
      const list = (cs: typeof fresh): string => cs.map((c) => `"${c.display}" (${c.count})`).join(', ');
      if (unaccepted.length > 0) {
        // Not a parse failure, but a taxonomy change that may hide relevant items: review the config.
        add('feed-categories', false, `previously unseen categories outside includeCategories: ${list(unaccepted)}`);
        warnings.push(`new feed categories not in includeCategories: ${list(unaccepted)}`);
      } else {
        add('feed-categories', true, fresh.length > 0 ? `previously unseen accepted categories: ${list(fresh)}` : 'no new categories');
      }
    }
  }
  if (s.fetchErrors.length > 0) {
    add('partial-fetch', false, `${s.fetchErrors.length} request(s) failed: ${s.fetchErrors[0] ?? ''}`);
    warnings.push(`${s.fetchErrors.length} request(s) failed`);
  }
  if (s.blocked.length > 0) {
    add('partial-access', false, `${s.blocked.length} URL(s) refused: ${s.blocked[0] ?? ''}`);
    warnings.push(`${s.blocked.length} URL(s) refused by policy`);
  }
  if (result.truncated) {
    add('coverage', false, 'collection truncated at maxItems/maxDetailFetches');
    warnings.push('coverage truncated');
  }
  if (warnings.length > 0) return { status: 'degraded', message: warnings.join('; '), metrics, checks };

  if (result.records.length === 0) {
    return { status: 'empty', message: 'source structure looks normal; nothing new in the window', metrics, checks };
  }
  return { status: 'healthy', message: `${result.records.length} records in window`, metrics, checks };
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] ?? null) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

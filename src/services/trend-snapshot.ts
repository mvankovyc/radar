import { z } from 'zod';
import type { AppConfig } from '../config/load.ts';
import type { WeeklyRepository, WindowItem } from '../database/weekly-repository.ts';
import { localDate } from '../scheduling/slots.ts';

/**
 * Saturday aggregate snapshot, computed by code only (ARCHITECTURE: trend counts, denominators and
 * time windows are never produced by a model).
 *
 * - Counting unit: a distinct work. Reposts of one item on several sources are already one record;
 *   records flagged as possible duplicates of each other count once, and a record that is a
 *   possible duplicate of one discovered before the window is a repost, not a new work.
 * - Week-over-week changes use only sources tracked through both weeks with a successful
 *   collection in each ("comparable" sources). Without that history the baseline is unavailable
 *   and no change is computed. No percentages: absolute counts only, small samples marked.
 * - 30/90/180-day horizons appear only once that much tracked history exists.
 */

export const HORIZONS = [30, 90, 180] as const;
export const SMALL_SAMPLE = 5;
const OK_HEALTH = new Set(['healthy', 'empty', 'not_modified', 'degraded']);
const PROBLEM_HEALTH = new Set(['structure_changed', 'fetch_failed', 'blocked']);
/** Source kinds that publish first-party announcements (releases, deprecations). */
export const OFFICIAL_KINDS = new Set(['vendor-research', 'lab-blog', 'code-host']);
const DAY_MS = 86_400_000;

const totalsSchema = z.strictObject({
  items: z.int().min(0),
  relevant: z.int().min(0),
  distinctWorks: z.int().min(0),
  papers: z.int().min(0),
  posts: z.int().min(0),
  revisedItems: z.int().min(0),
  sightings: z.int().min(0),
  mergedPossibleDuplicates: z.int().min(0),
  repostsOfEarlierItems: z.int().min(0),
  collectionDays: z.int().min(0),
});
export type PeriodTotals = z.infer<typeof totalsSchema>;

export const snapshotSchema = z.strictObject({
  window: z.strictObject({ start: z.iso.datetime(), end: z.iso.datetime(), priorStart: z.iso.datetime() }),
  history: z.strictObject({
    trackedSince: z.iso.datetime().nullable(),
    daysOfHistory: z.int().min(0),
    baseline: z.enum(['available', 'unavailable']),
    baselineReason: z.string().nullable(),
    horizons: z.array(z.strictObject({
      days: z.int(),
      available: z.boolean(),
      reason: z.string().nullable(),
      topicCounts: z.record(z.string(), z.int().min(0)).nullable(),
    })),
  }),
  totals: z.strictObject({ current: totalsSchema, prior: totalsSchema }),
  topics: z.array(z.strictObject({
    topicId: z.string(),
    label: z.string(),
    priority: z.string(),
    current: z.int().min(0),
    prior: z.int().min(0),
    comparableCurrent: z.int().min(0).nullable(),
    comparablePrior: z.int().min(0).nullable(),
    change: z.enum(['no_baseline', 'none_before', 'up', 'down', 'flat']),
    smallSample: z.boolean(),
  })),
  sources: z.array(z.strictObject({
    sourceId: z.string(),
    name: z.string(),
    kind: z.string(),
    official: z.boolean(),
    trackedSince: z.iso.datetime().nullable(),
    current: z.strictObject({ runs: z.int().min(0), okRuns: z.int().min(0), problemRuns: z.int().min(0), newItems: z.int().min(0) }),
    prior: z.strictObject({ runs: z.int().min(0), okRuns: z.int().min(0), problemRuns: z.int().min(0), newItems: z.int().min(0) }),
    comparable: z.boolean(),
  })),
  coverageNotes: z.array(z.string()),
});
export type TrendSnapshot = z.infer<typeof snapshotSchema>;

/** Union-find clusters of possible duplicates. */
function clusters(pairs: { a: string; b: string }[]): (id: string) => string {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let root = x;
    while ((parent.get(root) ?? root) !== root) root = parent.get(root) ?? root;
    parent.set(x, root);
    return root;
  };
  for (const { a, b } of pairs) {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb);
  }
  return find;
}

interface Work {
  root: string;
  members: WindowItem[];
}

/** Distinct works among items of one window (reposts of earlier items removed). */
export function distinctWorks(items: WindowItem[], pairs: { a: string; b: string; aDiscoveredAt: string; bDiscoveredAt: string }[], windowStart: string): { works: Work[]; merged: number; reposts: number } {
  const find = clusters(pairs);
  const earlier = new Set<string>();
  for (const p of pairs) {
    if (p.aDiscoveredAt <= windowStart) earlier.add(find(p.a));
    if (p.bDiscoveredAt <= windowStart) earlier.add(find(p.b));
  }
  const byRoot = new Map<string, WindowItem[]>();
  let reposts = 0;
  for (const item of items) {
    const root = find(item.itemId);
    if (earlier.has(root)) {
      reposts++;
      continue;
    }
    byRoot.set(root, [...(byRoot.get(root) ?? []), item]);
  }
  const works = [...byRoot].map(([root, members]) => ({ root, members }));
  return { works, merged: items.length - reposts - works.length, reposts };
}

export function computeSnapshot(repo: WeeklyRepository, config: AppConfig, window: { start: string; end: string }): TrendSnapshot {
  const { settings } = config;
  const startMs = Date.parse(window.start);
  const endMs = Date.parse(window.end);
  const priorStart = new Date(startMs - (endMs - startMs)).toISOString();
  const pairs = repo.duplicatePairs();
  const firstSuccess = repo.firstSuccess();
  const trackedSince = [...firstSuccess.values()].sort()[0] ?? null;
  const daysOfHistory = trackedSince === null ? 0 : Math.max(0, Math.floor((endMs - Date.parse(trackedSince)) / DAY_MS));
  const baselineAvailable = trackedSince !== null && trackedSince <= priorStart;
  const sourceById = new Map(config.sources.map((s) => [s.id, s]));

  // Sources: collection outcomes per period.
  const runsOf = (after: string, until: string): Map<string, { runs: number; okRuns: number; problemRuns: number }> => {
    const out = new Map<string, { runs: number; okRuns: number; problemRuns: number }>();
    for (const r of repo.sourceRuns(after, until)) {
      if (r.status === 'skipped') continue;
      const cur = out.get(r.sourceId) ?? { runs: 0, okRuns: 0, problemRuns: 0 };
      cur.runs += r.runs;
      if (OK_HEALTH.has(r.status)) cur.okRuns += r.runs;
      if (PROBLEM_HEALTH.has(r.status)) cur.problemRuns += r.runs;
      out.set(r.sourceId, cur);
    }
    return out;
  };
  const currentRuns = runsOf(window.start, window.end);
  const priorRuns = runsOf(priorStart, window.start);
  const comparableSources = new Set<string>();
  for (const s of config.sources) {
    const since = firstSuccess.get(s.id);
    if (since !== undefined && since <= priorStart && (currentRuns.get(s.id)?.okRuns ?? 0) > 0 && (priorRuns.get(s.id)?.okRuns ?? 0) > 0) comparableSources.add(s.id);
  }

  const period = (after: string, until: string): { items: WindowItem[]; totals: PeriodTotals; works: Work[] } => {
    const items = repo.windowItems(after, until);
    const relevant = items.filter((i) => i.relevant);
    const { works, merged, reposts } = distinctWorks(relevant, pairs, after);
    const days = new Set(repo.collectionRunStarts(after, until).map((at) => localDate(new Date(at), settings.timezone)));
    return {
      items,
      works,
      totals: {
        items: items.length, relevant: relevant.length, distinctWorks: works.length,
        papers: items.filter((i) => i.type === 'paper').length, posts: items.filter((i) => i.type !== 'paper').length,
        revisedItems: repo.revisedItems(after, until), sightings: items.reduce((n, i) => n + i.sightingsInWindow, 0),
        mergedPossibleDuplicates: merged, repostsOfEarlierItems: reposts, collectionDays: days.size,
      },
    };
  };
  const current = period(window.start, window.end);
  const prior = period(priorStart, window.start);

  const topicCount = (works: Work[], topicId: string, comparableOnly: boolean): number => works.filter((w) => w.members.some((m) =>
    m.topics.includes(topicId) && (!comparableOnly || m.sourceIds.some((s) => comparableSources.has(s))))).length;
  const topics = config.topics.topics.map((t) => {
    const cur = topicCount(current.works, t.id, false);
    const pri = topicCount(prior.works, t.id, false);
    const cc = baselineAvailable ? topicCount(current.works, t.id, true) : null;
    const cp = baselineAvailable ? topicCount(prior.works, t.id, true) : null;
    const change = cc === null || cp === null ? 'no_baseline' as const : cp === 0 && cc > 0 ? 'none_before' as const : cc > cp ? 'up' as const : cc < cp ? 'down' as const : 'flat' as const;
    return { topicId: t.id, label: t.label, priority: t.priority, current: cur, prior: pri, comparableCurrent: cc, comparablePrior: cp, change, smallSample: Math.max(cc ?? cur, cp ?? 0) < SMALL_SAMPLE };
  }).sort((a, b) => b.current - a.current || a.topicId.localeCompare(b.topicId));

  const newItemsBySource = (items: WindowItem[]): Map<string, number> => {
    const m = new Map<string, number>();
    for (const i of items) for (const s of i.sourceIds) m.set(s, (m.get(s) ?? 0) + 1);
    return m;
  };
  const curNew = newItemsBySource(current.items);
  const priNew = newItemsBySource(prior.items);
  const known = new Set([...currentRuns.keys(), ...priorRuns.keys(), ...curNew.keys(), ...priNew.keys()]);
  const sources = [...known].sort().map((id) => {
    const src = sourceById.get(id);
    const zero = { runs: 0, okRuns: 0, problemRuns: 0 };
    return {
      sourceId: id, name: src?.name ?? id, kind: src?.kind ?? 'unknown', official: src !== undefined && OFFICIAL_KINDS.has(src.kind),
      trackedSince: firstSuccess.get(id) ?? null,
      current: { ...(currentRuns.get(id) ?? zero), newItems: curNew.get(id) ?? 0 },
      prior: { ...(priorRuns.get(id) ?? zero), newItems: priNew.get(id) ?? 0 },
      comparable: comparableSources.has(id),
    };
  });

  const day = (iso: string): string => iso.slice(0, 10);
  const notes: string[] = [];
  if (!baselineAvailable) {
    notes.push(trackedSince === null
      ? 'No successful collection is recorded yet: no baseline.'
      : `Tracked history starts ${day(trackedSince)}; the prior week (${day(priorStart)} to ${day(window.start)}) is not fully covered, so no week-over-week change is computed.`);
  }
  if (current.totals.collectionDays !== prior.totals.collectionDays && baselineAvailable) {
    notes.push(`Collection ran on ${String(current.totals.collectionDays)} day(s) this week and ${String(prior.totals.collectionDays)} the week before; compare counts with care.`);
  }
  for (const s of sources) {
    if (!config.sources.some((c) => c.id === s.sourceId && c.enabled)) continue;
    if (s.current.problemRuns > 0 && s.current.okRuns > 0) notes.push(`${s.name}: ${String(s.current.problemRuns)} of ${String(s.current.runs)} collection run(s) this week failed, were blocked or found a changed page structure.`);
    if (s.current.runs > 0 && s.current.okRuns === 0) notes.push(`${s.name}: no successful collection this week (${String(s.current.problemRuns)} failed, blocked or changed-structure run(s)); its items may be missing.`);
    else if (s.current.runs === 0 && s.prior.runs > 0) notes.push(`${s.name}: not collected this week.`);
    if (baselineAvailable && !s.comparable && s.current.okRuns > 0) {
      notes.push(s.trackedSince !== null && s.trackedSince > priorStart
        ? `${s.name}: tracked since ${day(s.trackedSince)}; excluded from week-over-week comparisons.`
        : `${s.name}: no successful collection in the prior week; excluded from week-over-week comparisons.`);
    }
  }

  const horizons = HORIZONS.map((days) => {
    if (daysOfHistory < days) return { days, available: false, reason: `${String(daysOfHistory)} day(s) of tracked history`, topicCounts: null };
    const since = new Date(endMs - days * DAY_MS).toISOString();
    const items = repo.windowItems(since, window.end).filter((i) => i.relevant);
    const { works } = distinctWorks(items, pairs, since);
    return { days, available: true, reason: null, topicCounts: Object.fromEntries(config.topics.topics.map((t) => [t.id, topicCount(works, t.id, false)])) };
  });

  return snapshotSchema.parse({
    window: { start: window.start, end: window.end, priorStart },
    history: {
      trackedSince, daysOfHistory, baseline: baselineAvailable ? 'available' : 'unavailable',
      baselineReason: baselineAvailable ? null : notes[0] ?? null, horizons,
    },
    totals: { current: current.totals, prior: prior.totals },
    topics, sources, coverageNotes: notes,
  });
}

/** Distinct works among a set of item ids (for the "at least two distinct works" rule). */
export function distinctWorkCount(itemIds: readonly string[], pairs: { a: string; b: string }[]): number {
  const find = clusters(pairs);
  return new Set(itemIds.map(find)).size;
}

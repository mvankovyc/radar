import type { TopicsFile } from '../schemas/config.ts';
import { sha256Hex } from '../util/hash.ts';

/** Deterministic keyword prefilter. Its score is a routing heuristic, not a quality rating. */
export const PREFILTER_VERSION = 'prefilter-v3';

export interface TopicMatch {
  topicId: string;
  matchedTerms: string[];
}

export interface PrefilterResult {
  status: 'candidate' | 'filtered_out';
  reason: string;
  score: number;
  topics: TopicMatch[];
}

const PRIORITY_RANK = { critical: 4, high: 3, medium: 2, low: 1 } as const;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const termCache = new Map<string, RegExp>();
function termRegex(term: string): RegExp {
  let re = termCache.get(term);
  if (re === undefined) {
    re = new RegExp(`(?<![a-z0-9])${escapeRegex(term.toLowerCase())}(?:s|es)?(?![a-z0-9])`, 'i');
    termCache.set(term, re);
  }
  return re;
}

export function matchesTerm(text: string, term: string): boolean {
  return termRegex(term).test(text);
}

export function prefilter(title: string, abstract: string | null, topics: TopicsFile): PrefilterResult {
  const text = `${title}\n${abstract ?? ''}`;
  for (const term of topics.globalExclusions) {
    if (matchesTerm(text, term)) return { status: 'filtered_out', reason: `global_exclusion:${term}`, score: 0, topics: [] };
  }
  const matches: (TopicMatch & { weight: number; rank: number })[] = [];
  for (const topic of topics.topics) {
    if (topic.exclusions.some((term) => matchesTerm(text, term))) continue;
    const matched = topic.keywords.filter((term) => matchesTerm(text, term));
    if (topic.titleKeywords !== undefined && topic.titleKeywords.requireAny.some((term) => matchesTerm(text, term))) {
      for (const term of topic.titleKeywords.terms) if (matchesTerm(title, term)) matched.push(`title:${term}`);
    }
    if (matched.length > 0) matches.push({ topicId: topic.id, matchedTerms: matched, weight: topic.weight, rank: PRIORITY_RANK[topic.priority] });
  }
  if (matches.length === 0) return { status: 'filtered_out', reason: 'no_topic_match', score: 0, topics: [] };

  matches.sort((a, b) => b.rank - a.rank || b.weight - a.weight || a.topicId.localeCompare(b.topicId));
  const best = matches[0]?.weight ?? 0;
  // 0.75 x best topic weight, +0.1 per corroborating topic (max two). Range 0..0.95.
  const score = Math.round((0.75 * best + 0.1 * Math.min(2, matches.length - 1)) * 1000) / 1000;
  const topicMatches = matches.map(({ topicId, matchedTerms }) => ({ topicId, matchedTerms }));
  if (score < topics.minCandidateScore) {
    return { status: 'filtered_out', reason: `below_min_score:${String(score)}<${String(topics.minCandidateScore)}`, score, topics: topicMatches };
  }
  return {
    status: 'candidate',
    reason: `topics:${matches.map((m) => m.topicId).join(',')}`,
    score,
    topics: topicMatches,
  };
}

export interface ShortlistInput {
  versionId: string;
  status: 'candidate' | 'exploration' | 'filtered_out';
  score: number;
  /** Highest source priority (1 = highest) among sightings. */
  sourcePriority: number;
  publishedAt: string | null;
  canonicalKey: string;
}

/**
 * Candidate cap with stable tie-breaks: score desc, source priority asc, verified publication
 * recency desc (unknown dates last), canonical key asc. Exploration items are reserved slots.
 */
export function shortlist(items: readonly ShortlistInput[], cap: number, explorationSlots: number): { selected: ShortlistInput[]; omitted: number } {
  const compare = (a: ShortlistInput, b: ShortlistInput): number =>
    b.score - a.score ||
    a.sourcePriority - b.sourcePriority ||
    (b.publishedAt ?? '').localeCompare(a.publishedAt ?? '') ||
    a.canonicalKey.localeCompare(b.canonicalKey);

  const exploration = items.filter((i) => i.status === 'exploration').sort(compare).slice(0, Math.min(explorationSlots, cap));
  const candidates = items.filter((i) => i.status === 'candidate').sort(compare).slice(0, cap - exploration.length);
  const selected = [...candidates, ...exploration];
  const eligible = items.filter((i) => i.status !== 'filtered_out').length;
  return { selected, omitted: eligible - selected.length };
}

/**
 * Deterministic exploration sample among records that matched no topic, so new categories are
 * not invisible. Order is by a salted hash, stable for a given run id.
 */
export function pickExploration<T extends { versionId: string }>(pool: readonly T[], size: number, salt: string): T[] {
  return [...pool]
    .map((item) => ({ item, key: sha256Hex(`${salt}:${item.versionId}`) }))
    .sort((a, b) => a.key.localeCompare(b.key))
    .slice(0, size)
    .map((x) => x.item);
}

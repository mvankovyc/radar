import type { Settings } from '../schemas/config.ts';

/**
 * Deterministic score totals (PROJECT_SPEC "Research taxonomy and ranking"). The model supplies
 * component scores 0-10 or null; code computes the weighted total. Unknown components are left
 * out of the denominator. Missing relevance, or known weight below the configured share, makes
 * the candidate unrankable. Scores are heuristics, not scientific quality ratings.
 */

export type Dimension = 'relevance' | 'novelty' | 'applicability' | 'evidence' | 'reproducibility' | 'community';
export type Components = Record<Dimension, number | null>;

export interface ScoreResult {
  total: number | null;
  knownWeight: number;
  totalWeight: number;
  rankable: boolean;
  reason: string;
}

export function computeScore(components: Components, scoring: Settings['scoring']): ScoreResult {
  const weights = scoring.weights;
  const dims = Object.keys(weights) as Dimension[];
  const totalWeight = dims.reduce((sum, d) => sum + weights[d], 0);
  let known = 0;
  let weighted = 0;
  for (const d of dims) {
    const v = components[d];
    if (v === null) continue;
    if (!Number.isInteger(v) || v < 0 || v > 10) throw new RangeError(`component ${d} out of range: ${String(v)}`);
    known += weights[d];
    weighted += weights[d] * v;
  }
  if (components.relevance === null) return { total: null, knownWeight: known, totalWeight, rankable: false, reason: 'relevance unknown' };
  // Integer comparison: known/total >= pct/100.
  if (known * 100 < scoring.minKnownWeightPercent * totalWeight) {
    return { total: null, knownWeight: known, totalWeight, rankable: false, reason: `known weight ${known}/${totalWeight} below ${scoring.minKnownWeightPercent}%` };
  }
  // 100 * sum(w * c/10) / sum(known w) == 10 * sum(w * c) / known; rounded to one decimal.
  const total = Math.round((100 * weighted) / known) / 10;
  return { total, knownWeight: known, totalWeight, rankable: true, reason: 'ok' };
}

/**
 * Community interest from a measurable signal only (Hugging Face upvotes): 0-10 on a log scale,
 * 100+ upvotes = 10. No signal means null, never zero.
 */
export function communityScore(popularity: Record<string, unknown>): number | null {
  const upvotes = popularity.upvotes;
  if (typeof upvotes !== 'number' || !Number.isFinite(upvotes) || upvotes < 0) return null;
  return Math.min(10, Math.round(5 * Math.log10(1 + upvotes)));
}

export type Confidence = 'high' | 'medium' | 'low';

/** Limited evidence always lowers confidence; the model cannot raise it above what is known. */
export function scoreConfidence(modelConfidence: Confidence, components: Components, abstractAvailable: boolean): Confidence {
  if (!abstractAvailable || components.evidence === null || components.reproducibility === null) return 'low';
  return modelConfidence === 'high' && components.evidence < 6 ? 'medium' : modelConfidence;
}

export function band(total: number | null, thresholds: Settings['scoring']['thresholds']): 'deep_dive_candidate' | 'daily_candidate' | 'archive' | 'low_priority' | 'unrankable' {
  if (total === null) return 'unrankable';
  if (total >= thresholds.deepDive) return 'deep_dive_candidate';
  if (total >= thresholds.daily) return 'daily_candidate';
  if (total >= thresholds.archive) return 'archive';
  return 'low_priority';
}

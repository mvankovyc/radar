import { SCOUT_BRIEF_SCHEMA_VERSION, SCOUT_SCORE_SCHEMA_VERSION, type ScoutCandidate, type ScoutScoreItem } from '../agents/scout.ts';
import type { CandidateRow, EvidenceRow, PulseRepository, StoredScore } from '../database/pulse-repository.ts';
import type { Settings } from '../schemas/config.ts';
import { sha256Hex } from '../util/hash.ts';
import { truncate } from './normalize.ts';
import { communityScore } from './scoring.ts';

/**
 * Score-only Scout input for one candidate, shared by the Daily Pulse and the Saturday run so a
 * version scored by either is reused by the other (same input, same cache key).
 */

export function scoutCacheKey(promptHash: string, model: string, scoringVersion: string, candidate: Omit<ScoutCandidate, 'id'>): string {
  return sha256Hex([promptHash, model, SCOUT_SCORE_SCHEMA_VERSION, scoringVersion, JSON.stringify(candidate)].join('|')).slice(0, 24);
}

/** A brief is valid only for the score row (input and scores) it was written from. */
export function briefCacheKey(promptHash: string, model: string, scoreCacheKey: string): string {
  return sha256Hex([promptHash, model, SCOUT_BRIEF_SCHEMA_VERSION, scoreCacheKey].join('|')).slice(0, 24);
}

export interface PreparedCandidate {
  candidate: CandidateRow;
  evidence: EvidenceRow;
  input: Omit<ScoutCandidate, 'id'>;
  cacheKey: string;
  community: number | null;
}

export function prepareScoutCandidate(repo: PulseRepository, candidate: CandidateRow, settings: Settings, promptHash: string, model: string): PreparedCandidate {
  const sightings = repo.sightings(candidate.versionId);
  const evidence = repo.ensureEvidence(candidate, candidate.canonicalUrl, sightings[0]?.observedAt ?? candidate.firstSeenAt);
  const community = sightings.reduce<number | null>((best, s) => {
    const c = communityScore(s.popularity);
    return c === null ? best : Math.max(best ?? 0, c);
  }, null);
  const abstract = candidate.abstract === null ? null : truncate(candidate.abstract, settings.dailyPulse.scoutAbstractChars);
  const input: Omit<ScoutCandidate, 'id'> = {
    type: candidate.type, title: candidate.title, source: sightings.map((s) => s.sourceId).join(', '),
    publishedAt: candidate.publishedAt, versionDate: candidate.versionDate, abstract,
    abstractTruncated: candidate.abstract !== null && abstract !== candidate.abstract,
    prefilterTopics: repo.topics(candidate.versionId), evidenceIds: [evidence.id],
  };
  return { candidate, evidence, input, cacheKey: scoutCacheKey(promptHash, model, settings.scoring.version, input), community };
}

/** A stage-1 score row (rationale, brief and missing evidence come from the brief stage). */
export function storedFromScoutItem(item: ScoutScoreItem): StoredScore {
  const [relevance, novelty, applicability, evidence, reproducibility] = item.scores;
  return { relevance, novelty, applicability, evidence, reproducibility, confidence: item.confidence, disposition: item.disposition, topics: item.topics, rationale: '', brief: null, missingEvidence: [], briefCacheKey: null };
}

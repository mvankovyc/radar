import { z } from 'zod';
import type { RoleDefinition } from './runner.ts';

/**
 * Research Scout, two bounded stages under one logical role (AGENTS.md Role A):
 *  1. score-only batches for every candidate (compact output, many candidates per call);
 *  2. briefs, rationale and missing evidence only for the shortlist code selects from stage 1.
 * Code computes totals and the shortlist between the stages. Both stages share the role's
 * invocation limits (AGENTS.md: Scout 1-4 batches per daily run).
 */
export const SCOUT_SCORE_SCHEMA_VERSION = 'scout-score-v1';
export const SCOUT_BRIEF_SCHEMA_VERSION = 'scout-brief-v1';

export interface ScoutCandidate {
  id: string;
  type: string;
  title: string;
  source: string;
  publishedAt: string | null;
  versionDate: string | null;
  abstract: string | null;
  abstractTruncated: boolean;
  prefilterTopics: string[];
  evidenceIds: string[];
}

export interface ScoutInput {
  taxonomy: { id: string; priority: string }[];
  rubric: string;
  candidates: ScoutCandidate[];
}

/** Score order in the compact `scores` array. */
export const SCORE_DIMENSIONS = ['relevance', 'novelty', 'applicability', 'evidence', 'reproducibility'] as const;
export type ScoreDimension = (typeof SCORE_DIMENSIONS)[number];

const score = z.int().min(0).max(10).nullable();
const scoreItemSchema = z.strictObject({
  id: z.string(),
  topics: z.array(z.string()).max(4),
  scores: z.tuple([score, score, score, score, score]),
  confidence: z.enum(['high', 'medium', 'low']),
  disposition: z.enum(['deep_dive_candidate', 'daily', 'archive', 'skip']),
});
export type ScoutScoreItem = z.infer<typeof scoreItemSchema>;

export const scoutScoreOutputSchema = z.strictObject({
  status: z.enum(['ok', 'insufficient_evidence', 'invalid_input']),
  items: z.array(scoreItemSchema).max(25),
});
export type ScoutScoreOutput = z.infer<typeof scoutScoreOutputSchema>;

const nullableInt = { type: ['integer', 'null'] };
const scoreJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'items'],
  properties: {
    status: { type: 'string', enum: ['ok', 'insufficient_evidence', 'invalid_input'] },
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'topics', 'scores', 'confidence', 'disposition'],
        properties: {
          id: { type: 'string' },
          topics: { type: 'array', items: { type: 'string' } },
          scores: { type: 'array', items: nullableInt },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
          disposition: { type: 'string', enum: ['deep_dive_candidate', 'daily', 'archive', 'skip'] },
        },
      },
    },
  },
} as const;

export const SCOUT_RUBRIC =
  'scores = [relevance, novelty, applicability, evidence, reproducibility], each 0-10 or null: relevance (AI engineering priorities), novelty (distinct vs minor variant), applicability (usable in practice), evidence (strength described in the abstract; author-reported is not independent), reproducibility (stated code/data). Unknown is null. Popularity is not quality.';

function idErrors(ids: string[], candidates: { id: string }[]): string[] {
  const errors: string[] = [];
  const known = new Set(candidates.map((c) => c.id));
  const seen = new Set<string>();
  for (const id of ids) {
    if (!known.has(id)) errors.push(`unknown candidate id ${id}`);
    else if (seen.has(id)) errors.push(`duplicate candidate id ${id}`);
    seen.add(id);
  }
  for (const c of candidates) if (!seen.has(c.id)) errors.push(`missing candidate id ${c.id}`);
  return errors;
}

export const scoutScoreRole: RoleDefinition<ScoutInput, ScoutScoreOutput> = {
  roleId: 'research-scout',
  promptFile: 'research-scout.md',
  schemaVersion: SCOUT_SCORE_SCHEMA_VERSION,
  jsonSchema: { name: 'research_scout_scores', schema: scoreJsonSchema },
  output: scoutScoreOutputSchema,
  validate(output, input) {
    const errors = idErrors(output.items.map((i) => i.id), input.candidates);
    const topics = new Set(input.taxonomy.map((t) => t.id));
    for (const item of output.items) for (const t of item.topics) if (!topics.has(t)) errors.push(`${item.id}: unknown topic ${t}`);
    return errors;
  },
};

/** Stage 2 input: shortlisted candidates with the stage-1 judgment they were selected on. */
export interface ScoutBriefCandidate extends ScoutCandidate {
  topics: string[];
  disposition: string;
}

export interface ScoutBriefInput {
  candidates: ScoutBriefCandidate[];
}

const briefItemSchema = z.strictObject({
  id: z.string(),
  rationale: z.string().min(1).max(300),
  missingEvidence: z.array(z.string().max(100)).max(3),
  brief: z
    .strictObject({
      contribution: z.string().min(1).max(450),
      engineeringRelevance: z.string().min(1).max(350),
      caveat: z.string().min(1).max(250),
      evidenceIds: z.array(z.string()).min(1).max(4),
    })
    .nullable(),
});
export type ScoutBriefItem = z.infer<typeof briefItemSchema>;

export const scoutBriefOutputSchema = z.strictObject({
  status: z.enum(['ok', 'insufficient_evidence', 'invalid_input']),
  items: z.array(briefItemSchema).max(6),
});
export type ScoutBriefOutput = z.infer<typeof scoutBriefOutputSchema>;

const briefJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'items'],
  properties: {
    status: { type: 'string', enum: ['ok', 'insufficient_evidence', 'invalid_input'] },
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'rationale', 'missingEvidence', 'brief'],
        properties: {
          id: { type: 'string' },
          rationale: { type: 'string' },
          missingEvidence: { type: 'array', items: { type: 'string' } },
          brief: {
            anyOf: [
              {
                type: 'object',
                additionalProperties: false,
                required: ['contribution', 'engineeringRelevance', 'caveat', 'evidenceIds'],
                properties: {
                  contribution: { type: 'string' },
                  engineeringRelevance: { type: 'string' },
                  caveat: { type: 'string' },
                  evidenceIds: { type: 'array', items: { type: 'string' } },
                },
              },
              { type: 'null' },
            ],
          },
        },
      },
    },
  },
} as const;

export const scoutBriefRole: RoleDefinition<ScoutBriefInput, ScoutBriefOutput> = {
  roleId: 'research-scout',
  promptFile: 'research-scout-brief.md',
  schemaVersion: SCOUT_BRIEF_SCHEMA_VERSION,
  jsonSchema: { name: 'research_scout_briefs', schema: briefJsonSchema },
  output: scoutBriefOutputSchema,
  validate(output, input) {
    const errors = idErrors(output.items.map((i) => i.id), input.candidates);
    const byId = new Map(input.candidates.map((c) => [c.id, c]));
    for (const item of output.items) {
      const candidate = byId.get(item.id);
      if (candidate === undefined || item.brief === null) continue;
      for (const e of item.brief.evidenceIds) if (!candidate.evidenceIds.includes(e)) errors.push(`${item.id}: evidence id ${e} does not belong to this candidate`);
    }
    return errors;
  },
};

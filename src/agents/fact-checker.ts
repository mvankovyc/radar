import { z } from 'zod';
import type { RoleDefinition } from './runner.ts';

export const FACT_CHECK_SCHEMA_VERSION = 'fact-check-output-v4';

export const claimKindSchema = z.enum(['source_fact', 'author_reported_result', 'independent_result', 'interpretation', 'recommendation', 'hypothesis', 'illustrative_example']);
export type ClaimKind = z.infer<typeof claimKindSchema>;

export interface FactCheckInput {
  claims: { claimId: string; text: string; kind: ClaimKind; evidenceIds: string[] }[];
  evidence: { evidenceId: string; itemTitle: string; access: string; excerpt: string; locator?: string }[];
  /** Section headings of the paper (deep dive), so absence claims can be checked against its structure. */
  outline?: string[];
}

const assessmentSchema = z.strictObject({
  claimId: z.string(),
  status: z.enum(['supported', 'partially_supported', 'contradicted', 'unverifiable', 'not_applicable']),
  // Lesson statements build on several claims, so they can rest on many excerpts (live run 2026-12-24).
  evidenceIds: z.array(z.string()).max(12),
  /** Empty for supported / not_applicable (the evidence ids show the support); required otherwise. */
  explanation: z.string().max(200),
  proposedCorrection: z.string().max(450).nullable(),
});
export type ClaimAssessment = z.infer<typeof assessmentSchema>;

export const factCheckOutputSchema = z.strictObject({
  status: z.enum(['ok', 'insufficient_evidence', 'invalid_input']),
  assessments: z.array(assessmentSchema).max(30),
});
export type FactCheckOutput = z.infer<typeof factCheckOutputSchema>;

const strictJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'assessments'],
  properties: {
    status: { type: 'string', enum: ['ok', 'insufficient_evidence', 'invalid_input'] },
    assessments: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['claimId', 'status', 'evidenceIds', 'explanation', 'proposedCorrection'],
        properties: {
          claimId: { type: 'string' },
          status: { type: 'string', enum: ['supported', 'partially_supported', 'contradicted', 'unverifiable', 'not_applicable'] },
          evidenceIds: { type: 'array', items: { type: 'string' } },
          explanation: { type: 'string' },
          proposedCorrection: { type: ['string', 'null'] },
        },
      },
    },
  },
} as const;

const INTERPRETIVE = new Set<ClaimKind>(['interpretation', 'recommendation', 'illustrative_example']);

export const factCheckerRole: RoleDefinition<FactCheckInput, FactCheckOutput> = {
  roleId: 'fact-checker',
  promptFile: 'fact-checker.md',
  schemaVersion: FACT_CHECK_SCHEMA_VERSION,
  jsonSchema: { name: 'fact_checker_output', schema: strictJsonSchema },
  output: factCheckOutputSchema,
  validate(output, input) {
    const errors: string[] = [];
    const claims = new Map(input.claims.map((c) => [c.claimId, c]));
    const seen = new Set<string>();
    for (const a of output.assessments) {
      const claim = claims.get(a.claimId);
      if (claim === undefined) {
        errors.push(`unknown claim id ${a.claimId}`);
        continue;
      }
      if (seen.has(a.claimId)) errors.push(`duplicate claim id ${a.claimId}`);
      seen.add(a.claimId);
      for (const e of a.evidenceIds) if (!claim.evidenceIds.includes(e)) errors.push(`${a.claimId}: evidence id ${e} not supplied for this claim`);
      if ((a.status === 'supported' || a.status === 'partially_supported') && a.evidenceIds.length === 0) errors.push(`${a.claimId}: ${a.status} without evidence ids`);
      if (a.status === 'not_applicable' && !INTERPRETIVE.has(claim.kind)) errors.push(`${a.claimId}: not_applicable is only for interpretive claims, not ${claim.kind}`);
    }
    for (const c of input.claims) if (!seen.has(c.claimId)) errors.push(`missing claim id ${c.claimId}`);
    return errors;
  },
};

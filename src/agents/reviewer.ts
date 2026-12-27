import { z } from 'zod';
import type { AnalystClaim } from './analyst.ts';
import type { RoleDefinition } from './runner.ts';

export const REVIEWER_SCHEMA_VERSION = 'critical-review-output-v1';

export const REVIEW_RUBRIC =
  'For each analyst claim check: is it stated in the cited excerpt with its scope, numbers, units and baseline; is the inference stronger than the text; are benchmarks comparable; are baselines missing; are there confounders, narrow samples or generalization risks. Distinguish absent evidence from negative evidence. A preprint is not a defect by itself. Prefer a concrete narrower wording over broad criticism.';

export interface ReviewerInput {
  paper: { title: string; access: string };
  outline: { id: string; heading: string }[];
  claims: Pick<AnalystClaim, 'id' | 'section' | 'kind' | 'text' | 'evidenceIds' | 'result'>[];
  evidence: { evidenceId: string; locator: string; text: string }[];
  rubric: string;
}

const critiqueSchema = z.strictObject({
  claimId: z.string(),
  severity: z.enum(['minor', 'major', 'critical']),
  issue: z.enum(['unsupported_inference', 'overstated', 'missing_baseline', 'benchmark_comparability', 'confounder', 'sample_coverage', 'generalization', 'other']),
  note: z.string().min(1).max(200),
  action: z.enum(['keep', 'narrow', 'remove']),
  correctedText: z.string().min(1).max(300).nullable(),
});
export type Critique = z.infer<typeof critiqueSchema>;

const pointSchema = z.strictObject({
  id: z.string().regex(/^r\d{1,2}$/),
  kind: z.enum(['limitation', 'confounder', 'comparability', 'generalization', 'replication', 'missing_evidence']),
  text: z.string().min(1).max(250),
  evidenceIds: z.array(z.string()).max(3),
});
export type ReviewPoint = z.infer<typeof pointSchema>;

export const reviewerOutputSchema = z.strictObject({
  status: z.enum(['ok', 'insufficient_evidence', 'invalid_input']),
  critiques: z.array(critiqueSchema).max(24),
  points: z.array(pointSchema).max(6),
});
export type ReviewerOutput = z.infer<typeof reviewerOutputSchema>;

const strictJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'critiques', 'points'],
  properties: {
    status: { type: 'string', enum: ['ok', 'insufficient_evidence', 'invalid_input'] },
    critiques: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['claimId', 'severity', 'issue', 'note', 'action', 'correctedText'],
        properties: {
          claimId: { type: 'string' },
          severity: { type: 'string', enum: ['minor', 'major', 'critical'] },
          issue: { type: 'string', enum: ['unsupported_inference', 'overstated', 'missing_baseline', 'benchmark_comparability', 'confounder', 'sample_coverage', 'generalization', 'other'] },
          note: { type: 'string' },
          action: { type: 'string', enum: ['keep', 'narrow', 'remove'] },
          correctedText: { type: ['string', 'null'] },
        },
      },
    },
    points: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'kind', 'text', 'evidenceIds'],
        properties: {
          id: { type: 'string' },
          kind: { type: 'string', enum: ['limitation', 'confounder', 'comparability', 'generalization', 'replication', 'missing_evidence'] },
          text: { type: 'string' },
          evidenceIds: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
} as const;

export const reviewerRole: RoleDefinition<ReviewerInput, ReviewerOutput> = {
  roleId: 'critical-reviewer',
  promptFile: 'critical-reviewer.md',
  schemaVersion: REVIEWER_SCHEMA_VERSION,
  jsonSchema: { name: 'critical_reviewer_output', schema: strictJsonSchema },
  output: reviewerOutputSchema,
  validate(output, input) {
    const errors: string[] = [];
    const claims = new Set(input.claims.map((c) => c.id));
    const evidence = new Set(input.evidence.map((e) => e.evidenceId));
    const seen = new Set<string>();
    for (const c of output.critiques) {
      if (!claims.has(c.claimId)) errors.push(`unknown claim id ${c.claimId}`);
      if (seen.has(c.claimId)) errors.push(`more than one critique for ${c.claimId}`);
      seen.add(c.claimId);
      if (c.action === 'narrow' && c.correctedText === null) errors.push(`${c.claimId}: narrow needs correctedText`);
      if (c.action !== 'narrow' && c.correctedText !== null) errors.push(`${c.claimId}: correctedText is only for narrow`);
    }
    const ids = new Set<string>();
    for (const p of output.points) {
      if (ids.has(p.id)) errors.push(`duplicate point id ${p.id}`);
      ids.add(p.id);
      for (const e of p.evidenceIds) if (!evidence.has(e)) errors.push(`${p.id}: unknown evidence id ${e}`);
    }
    return errors;
  },
};

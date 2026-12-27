import { z } from 'zod';
import { numbersIn } from '../services/verification.ts';
import type { RoleDefinition } from './runner.ts';

export const ANALYST_SCHEMA_VERSION = 'analyst-output-v1';

export const ANALYSIS_SECTIONS = ['problem', 'prior_approaches', 'innovation', 'mechanism', 'methodology', 'results', 'limitations', 'artifacts', 'implications'] as const;
export type AnalysisSection = (typeof ANALYSIS_SECTIONS)[number];

export interface AnalystEvidence {
  evidenceId: string;
  locator: string;
  kind: string;
  text: string;
}

export interface AnalystInput {
  paper: { title: string; arxivId: string; version: number | null; access: string; accessNote: string; publishedAt: string | null; versionDate: string | null };
  outline: { id: string; heading: string }[];
  evidence: AnalystEvidence[];
}

const resultSchema = z.strictObject({
  metric: z.string().min(1).max(80),
  value: z.string().min(1).max(40),
  unit: z.string().max(40).nullable(),
  baseline: z.string().max(120).nullable(),
  condition: z.string().max(160).nullable(),
});

const analystClaimSchema = z.strictObject({
  id: z.string().regex(/^a\d{1,2}$/),
  section: z.enum(ANALYSIS_SECTIONS),
  kind: z.enum(['source_fact', 'author_reported_result', 'interpretation', 'recommendation', 'hypothesis']),
  text: z.string().min(1).max(300),
  evidenceIds: z.array(z.string()).min(1).max(3),
  result: resultSchema.nullable(),
});
export type AnalystClaim = z.infer<typeof analystClaimSchema>;

export const analystOutputSchema = z.strictObject({
  status: z.enum(['ok', 'insufficient_evidence', 'invalid_input']),
  claims: z.array(analystClaimSchema).max(24),
  missingInformation: z.array(z.string().min(1).max(150)).max(6),
});
export type AnalystOutput = z.infer<typeof analystOutputSchema>;

const nullableString = { type: ['string', 'null'] };
const strictJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'claims', 'missingInformation'],
  properties: {
    status: { type: 'string', enum: ['ok', 'insufficient_evidence', 'invalid_input'] },
    claims: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'section', 'kind', 'text', 'evidenceIds', 'result'],
        properties: {
          id: { type: 'string' },
          section: { type: 'string', enum: [...ANALYSIS_SECTIONS] },
          kind: { type: 'string', enum: ['source_fact', 'author_reported_result', 'interpretation', 'recommendation', 'hypothesis'] },
          text: { type: 'string' },
          evidenceIds: { type: 'array', items: { type: 'string' } },
          result: {
            anyOf: [
              {
                type: 'object',
                additionalProperties: false,
                required: ['metric', 'value', 'unit', 'baseline', 'condition'],
                properties: { metric: { type: 'string' }, value: { type: 'string' }, unit: nullableString, baseline: nullableString, condition: nullableString },
              },
              { type: 'null' },
            ],
          },
        },
      },
    },
    missingInformation: { type: 'array', items: { type: 'string' } },
  },
} as const;

const INTERPRETIVE = new Set(['interpretation', 'recommendation', 'hypothesis']);

/**
 * The structured value must be stated in the claim. Numbers are compared as numbers, so
 * "2.1 – 7.6×" matches "2.1–7.6x" (live run 2026-12-24); a value without digits must appear verbatim.
 */
export function resultValueInText(value: string, text: string): boolean {
  const wanted = numbersIn(value);
  if (wanted.length === 0) return text.toLowerCase().includes(value.trim().toLowerCase());
  const present = new Set(numbersIn(text));
  return wanted.every((n) => present.has(n));
}

export const analystRole: RoleDefinition<AnalystInput, AnalystOutput> = {
  roleId: 'research-analyst',
  promptFile: 'research-analyst.md',
  schemaVersion: ANALYST_SCHEMA_VERSION,
  jsonSchema: { name: 'research_analyst_output', schema: strictJsonSchema },
  output: analystOutputSchema,
  validate(output, input) {
    const errors: string[] = [];
    const known = new Set(input.evidence.map((e) => e.evidenceId));
    const seen = new Set<string>();
    for (const c of output.claims) {
      if (seen.has(c.id)) errors.push(`duplicate claim id ${c.id}`);
      seen.add(c.id);
      for (const e of c.evidenceIds) if (!known.has(e)) errors.push(`${c.id}: unknown evidence id ${e}`);
      if (c.result !== null && c.section !== 'results') errors.push(`${c.id}: result details are only allowed in the results section`);
      if (c.section === 'results' && c.kind === 'author_reported_result' && c.result === null) errors.push(`${c.id}: a reported result needs metric/value details`);
      if (c.result !== null && !resultValueInText(c.result.value, c.text)) errors.push(`${c.id}: result value "${c.result.value}" does not appear in the claim text`);
      if (c.section === 'implications' && !INTERPRETIVE.has(c.kind)) errors.push(`${c.id}: implications must be interpretation, recommendation or hypothesis`);
      if (c.section !== 'implications' && INTERPRETIVE.has(c.kind) && c.section !== 'limitations') errors.push(`${c.id}: ${c.kind} belongs in implications, not ${c.section}`);
    }
    if (output.status === 'ok' && !output.claims.some((c) => c.section === 'innovation')) errors.push('no innovation claim: state the contribution or return insufficient_evidence');
    return errors;
  },
};

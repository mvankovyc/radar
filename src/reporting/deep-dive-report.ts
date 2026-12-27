import { z } from 'zod';
import { claimKindSchema } from '../agents/fact-checker.ts';
import { coverageEntrySchema } from './daily-report.ts';

/**
 * Structured Wednesday Deep Dive record (EVALUATION "Report metadata contract"). Markdown is
 * rendered from this record only. Every published sentence is a claim with verification status
 * and stored evidence ids; sections and quiz items reference claims, never free text.
 */

export const DEEP_DIVE_REPORT_SCHEMA_VERSION = 'deep-dive-report-v1';

const iso = z.iso.datetime();
const access = z.enum(['full_text', 'partial_text', 'abstract_only']);

export const DEEP_DIVE_SECTIONS = [
  ['takeaway', 'Executive takeaway'],
  ['problem', 'Problem and prerequisites'],
  ['prior_approaches', 'Existing approaches'],
  ['innovation', 'Innovation'],
  ['mechanism', 'Architecture and mechanism'],
  ['methodology', 'Methodology'],
  ['results', 'Benchmark results'],
  ['critique', 'Critique and limitations'],
  ['artifacts', 'Artifacts and reproducibility'],
  ['implications', 'Practical engineering and QA implications'],
] as const;
export type DeepDiveSectionId = (typeof DEEP_DIVE_SECTIONS)[number][0];
const sectionIdSchema = z.enum(DEEP_DIVE_SECTIONS.map(([id]) => id) as [DeepDiveSectionId, ...DeepDiveSectionId[]]);

/** Sections a complete (non-partial) deep dive must contain. */
export const REQUIRED_SECTIONS: readonly DeepDiveSectionId[] = ['takeaway', 'innovation', 'methodology', 'results', 'critique', 'implications'];

export const deepDiveClaimSchema = z.strictObject({
  claimId: z.string(),
  section: z.string(),
  origin: z.enum(['analyst', 'reviewer', 'educator']),
  text: z.string().min(1),
  kind: claimKindSchema,
  verification: z.enum(['supported', 'partially_supported', 'contradicted', 'unverifiable', 'not_applicable', 'pending']),
  evidenceIds: z.array(z.string()),
  revisedBy: z.enum(['reviewer', 'fact_checker']).nullable(),
  /** Claims an educator text is derived from. */
  basedOn: z.array(z.string()),
});
export type DeepDiveClaim = z.infer<typeof deepDiveClaimSchema>;

export const deepDivePaperSchema = z.strictObject({
  itemId: z.string(),
  versionId: z.string(),
  arxivId: z.string(),
  version: z.int().nullable(),
  title: z.string(),
  absUrl: z.url({ protocol: /^https$/ }),
  textUrl: z.url({ protocol: /^https$/ }).nullable(),
  access,
  accessReason: z.string(),
  publishedAt: iso.nullable(),
  versionDate: iso.nullable(),
  reviewStatus: z.string(),
  score: z.number().nullable(),
  selection: z.enum(['window', 'backlog', 'manual']),
});
export type DeepDivePaper = z.infer<typeof deepDivePaperSchema>;

export const deepDiveReportSchema = z.strictObject({
  schemaVersion: z.literal(DEEP_DIVE_REPORT_SCHEMA_VERSION),
  reportId: z.string(),
  workflowId: z.literal('wednesday-deep-dive'),
  runId: z.string(),
  revision: z.int().min(1),
  generatedAt: iso,
  slotDate: z.iso.date(),
  windowStart: iso,
  windowEnd: iso,
  timezone: z.string(),
  status: z.enum(['published', 'partial', 'limited', 'no_suitable_paper', 'withheld']),
  statusReason: z.string().nullable(),
  llm: z.strictObject({ provider: z.string(), synthetic: z.boolean(), models: z.record(z.string(), z.string()) }),
  items: z.array(deepDivePaperSchema).max(1),
  sections: z.array(z.strictObject({ id: sectionIdSchema, title: z.string(), textClaimId: z.string().nullable(), pointClaimIds: z.array(z.string()), note: z.string().nullable() })),
  results: z.array(z.strictObject({ claimId: z.string(), metric: z.string(), value: z.string(), unit: z.string().nullable(), baseline: z.string().nullable(), condition: z.string().nullable() })),
  learning: z.strictObject({
    readingMinutes: z.int().nullable(),
    prerequisites: z.array(z.strictObject({ term: z.string(), claimId: z.string() })),
    example: z.strictObject({ title: z.string(), claimId: z.string(), code: z.string().nullable() }).nullable(),
    quiz: z.array(z.strictObject({ position: z.int().min(1), question: z.string(), answerClaimId: z.string(), explanationClaimId: z.string() })).max(3),
  }),
  claims: z.array(deepDiveClaimSchema),
  sources: z.array(z.strictObject({ evidenceId: z.string(), locator: z.string(), url: z.url({ protocol: /^https?$/ }), access: z.enum(['full_text', 'partial_text', 'abstract_only', 'metadata_only']), retrievedAt: iso })),
  coverage: z.array(coverageEntrySchema),
  candidates: z.strictObject({ considered: z.int(), attempts: z.array(z.strictObject({ versionId: z.string(), title: z.string(), outcome: z.string() })) }),
  omissions: z.array(z.strictObject({ claimId: z.string(), origin: z.string(), section: z.string(), reason: z.string() })),
  warnings: z.array(z.string()),
  usageSummary: z.strictObject({
    paidCalls: z.int(),
    cacheHits: z.int(),
    committedCostMicros: z.int(),
    actualCostMicros: z.int(),
    inputTokens: z.int(),
    outputTokens: z.int(),
    uncertainReservations: z.int(),
    monthToDateCommittedMicros: z.int(),
    pricing: z.enum(['configured', 'synthetic']),
  }),
});
export type DeepDiveReport = z.infer<typeof deepDiveReportSchema>;

const PUBLISHABLE = new Set(['supported', 'not_applicable']);

/** Referential and gate checks beyond the schema. Any error blocks publication. */
export function deepDiveIntegrityErrors(r: DeepDiveReport): string[] {
  const errors: string[] = [];
  const claims = new Map(r.claims.map((c) => [c.claimId, c]));
  const sources = new Set(r.sources.map((s) => s.evidenceId));
  const need = (id: string, where: string): void => {
    if (!claims.has(id)) errors.push(`${where} references unknown claim ${id}`);
  };
  for (const c of r.claims) {
    if (!PUBLISHABLE.has(c.verification)) errors.push(`claim ${c.claimId} is ${c.verification}`);
    if (c.verification === 'not_applicable' && !['interpretation', 'recommendation', 'hypothesis', 'illustrative_example'].includes(c.kind)) errors.push(`claim ${c.claimId}: not_applicable on factual kind ${c.kind}`);
    if (c.kind !== 'illustrative_example' && c.origin !== 'educator' && c.evidenceIds.length === 0 && c.kind !== 'interpretation') errors.push(`claim ${c.claimId} has no evidence`);
    for (const e of c.evidenceIds) if (!sources.has(e)) errors.push(`claim ${c.claimId} cites unlisted evidence ${e}`);
    for (const b of c.basedOn) need(b, `claim ${c.claimId}`);
    if (/https?:\/\//i.test(c.text)) errors.push(`claim ${c.claimId} contains a URL`);
  }
  for (const s of r.sections) {
    if (s.textClaimId !== null) need(s.textClaimId, `section ${s.id}`);
    for (const id of s.pointClaimIds) need(id, `section ${s.id}`);
  }
  for (const row of r.results) need(row.claimId, 'results');
  for (const q of r.learning.quiz) {
    need(q.answerClaimId, `quiz ${String(q.position)}`);
    need(q.explanationClaimId, `quiz ${String(q.position)}`);
  }
  for (const p of r.learning.prerequisites) need(p.claimId, 'prerequisites');
  if (r.learning.example !== null) need(r.learning.example.claimId, 'example');
  const paper = r.items[0];
  if (['published', 'partial', 'limited'].includes(r.status) && paper === undefined) errors.push(`status ${r.status} without a paper`);
  if (r.status === 'published' && paper?.access === 'abstract_only') errors.push('abstract-only access cannot be published as a full deep dive');
  if (r.status === 'published' && r.learning.quiz.length !== 3) errors.push('a published deep dive needs exactly 3 quiz questions');
  return errors;
}

import { z } from 'zod';
import { claimKindSchema } from '../agents/fact-checker.ts';
import { MATURITY } from '../agents/trend-analyst.ts';
import { snapshotSchema } from '../services/trend-snapshot.ts';
import { coverageEntrySchema } from './daily-report.ts';

/**
 * Structured Saturday Weekly Intelligence record (EVALUATION "Report metadata contract"). Markdown
 * is rendered from this record only. Counts come from the code-computed snapshot; every model
 * sentence shown is a claim with its verification status, or an explicitly labelled
 * interpretation / open question that passed the deterministic checks.
 */

export const WEEKLY_REPORT_SCHEMA_VERSION = 'weekly-intelligence-report-v1';

const iso = z.iso.datetime();
const httpUrl = z.url({ protocol: /^https?$/ });

export const WEEKLY_SECTIONS = [
  ['glance', 'Week at a glance'],
  ['developments', 'Key developments'],
  ['themes', 'Trends'],
  ['contradictions', 'Contradictions and uncertainty'],
  ['changes', 'Framework and tool changes, official deprecations'],
  ['maturity', 'Maturity overview'],
  ['learning', 'Learning priorities'],
  ['reads', 'Suggested reads'],
  ['coverage', 'Source coverage and methodology'],
] as const;

const verification = z.enum(['pending', 'supported', 'partially_supported', 'contradicted', 'unverifiable', 'not_applicable']);

export const weeklyItemSchema = z.strictObject({
  ref: z.string().regex(/^i\d{1,2}$/),
  itemId: z.string(),
  versionId: z.string(),
  title: z.string(),
  type: z.string(),
  url: httpUrl,
  sourceIds: z.array(z.string()),
  official: z.boolean(),
  publishedAt: iso.nullable(),
  score: z.number().nullable(),
  role: z.enum(['top_ranked', 'counterexample', 'post']),
  coveredIn: z.array(z.strictObject({ workflowId: z.string(), slot: iso })),
});
export type WeeklyItem = z.infer<typeof weeklyItemSchema>;

export const weeklyClaimSchema = z.strictObject({
  claimId: z.string(),
  role: z.enum(['hypothesis', 'observation', 'counterevidence', 'implication', 'change']),
  text: z.string(),
  kind: claimKindSchema,
  verification,
  itemRefs: z.array(z.string()),
  evidenceIds: z.array(z.string()),
});
export type WeeklyClaim = z.infer<typeof weeklyClaimSchema>;

export const weeklyThemeSchema = z.strictObject({
  themeId: z.string(),
  position: z.int().min(1),
  title: z.string(),
  hypothesisClaimId: z.string(),
  observationClaimIds: z.array(z.string()).min(1),
  counterevidenceClaimIds: z.array(z.string()),
  implicationClaimId: z.string().nullable(),
  /** Open questions (not facts); passed the deterministic checks. */
  watchNext: z.array(z.string()),
  maturity: z.enum(MATURITY),
  maturityNote: z.string().nullable(),
  evidenceStrength: z.enum(['weak', 'moderate', 'strong']),
  strengthNote: z.string().nullable(),
  distinctWorks: z.int().min(2),
  smallSample: z.boolean(),
  changeFromPrevious: z.enum(['new', 'continuing', 'strengthened', 'weakened', 'unknown']),
  supportingItemRefs: z.array(z.string()).min(2),
  contradictingItemRefs: z.array(z.string()),
});
export type WeeklyTheme = z.infer<typeof weeklyThemeSchema>;

export const weeklyReportSchema = z.strictObject({
  schemaVersion: z.literal(WEEKLY_REPORT_SCHEMA_VERSION),
  reportId: z.string(),
  workflowId: z.literal('weekly-intelligence'),
  runId: z.string(),
  revision: z.int().min(1),
  generatedAt: iso,
  slotDate: z.iso.date(),
  windowStart: iso,
  windowEnd: iso,
  timezone: z.string(),
  status: z.enum(['published', 'partial', 'insufficient_evidence', 'no_new_research']),
  statusReason: z.string().nullable(),
  llm: z.strictObject({ provider: z.string(), synthetic: z.boolean(), models: z.record(z.string(), z.string()) }),
  snapshot: snapshotSchema,
  items: z.array(weeklyItemSchema),
  keyDevelopments: z.array(z.strictObject({ itemRef: z.string(), alreadyReported: z.string().nullable() })),
  themes: z.array(weeklyThemeSchema).max(5),
  changes: z.array(z.strictObject({ claimId: z.string(), kind: z.enum(['release', 'deprecation', 'framework_change', 'policy']), itemRefs: z.array(z.string()).min(1) })),
  learningPriorities: z.array(z.strictObject({ text: z.string(), themeIds: z.array(z.string()).min(1) })),
  openQuestions: z.array(z.string()),
  suggestedReads: z.array(z.strictObject({ itemRef: z.string(), reason: z.string(), reasonSource: z.enum(['model', 'code']) })).max(5),
  labCandidates: z.array(z.strictObject({ title: z.string(), rationale: z.string(), themeId: z.string().nullable(), itemRefs: z.array(z.string()) })),
  claims: z.array(weeklyClaimSchema),
  sources: z.array(z.strictObject({ evidenceId: z.string(), itemRef: z.string(), url: httpUrl, access: z.enum(['abstract_only', 'metadata_only']), retrievedAt: iso })),
  coverage: z.array(coverageEntrySchema),
  sections: z.array(z.strictObject({ id: z.string(), title: z.string() })),
  candidates: z.strictObject({ evidenceItems: z.int().min(0), scoutedThisRun: z.int().min(0), unscoredRemaining: z.int().min(0) }),
  omissions: z.array(z.strictObject({ ref: z.string(), reason: z.string() })),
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
export type WeeklyReport = z.infer<typeof weeklyReportSchema>;

const PUBLISHABLE = new Set(['supported', 'not_applicable']);
const FACTUAL_ROLES = new Set(['observation', 'counterevidence', 'change']);

/** Referential and gate checks beyond the schema. Any error blocks publication. */
export function weeklyIntegrityErrors(r: WeeklyReport): string[] {
  const errors: string[] = [];
  const items = new Map(r.items.map((i) => [i.ref, i]));
  const claims = new Map(r.claims.map((c) => [c.claimId, c]));
  const evidence = new Map(r.sources.map((s) => [s.evidenceId, s]));
  const claim = (id: string, where: string): void => {
    if (!claims.has(id)) errors.push(`${where} references unknown claim ${id}`);
  };
  const item = (ref: string, where: string): void => {
    if (!items.has(ref)) errors.push(`${where} references unknown item ${ref}`);
  };
  for (const c of r.claims) {
    if (!PUBLISHABLE.has(c.verification)) errors.push(`claim ${c.claimId} is ${c.verification}`);
    if (FACTUAL_ROLES.has(c.role) && c.verification !== 'supported') errors.push(`factual claim ${c.claimId} is not supported`);
    for (const ref of c.itemRefs) item(ref, `claim ${c.claimId}`);
    for (const e of c.evidenceIds) {
      const src = evidence.get(e);
      if (src === undefined) errors.push(`claim ${c.claimId} cites evidence ${e} that is not listed`);
      else if (!c.itemRefs.includes(src.itemRef)) errors.push(`claim ${c.claimId} cites evidence of another item`);
    }
    if (FACTUAL_ROLES.has(c.role) && c.evidenceIds.length === 0) errors.push(`factual claim ${c.claimId} has no evidence`);
  }
  for (const t of r.themes) {
    claim(t.hypothesisClaimId, `theme ${t.themeId}`);
    for (const id of [...t.observationClaimIds, ...t.counterevidenceClaimIds]) claim(id, `theme ${t.themeId}`);
    if (t.implicationClaimId !== null) claim(t.implicationClaimId, `theme ${t.themeId}`);
    for (const ref of [...t.supportingItemRefs, ...t.contradictingItemRefs]) item(ref, `theme ${t.themeId}`);
    if (t.distinctWorks < 2) errors.push(`theme ${t.themeId} rests on fewer than two distinct works`);
  }
  for (const c of r.changes) {
    claim(c.claimId, 'change');
    if (c.kind === 'deprecation' || c.kind === 'release') {
      if (!c.itemRefs.some((ref) => items.get(ref)?.official === true)) errors.push(`${c.kind} ${c.claimId} has no official source`);
    }
  }
  const themeIds = new Set(r.themes.map((t) => t.themeId));
  for (const p of r.learningPriorities) for (const id of p.themeIds) if (!themeIds.has(id)) errors.push(`learning priority cites unpublished theme ${id}`);
  for (const s of r.suggestedReads) item(s.itemRef, 'suggested read');
  for (const d of r.keyDevelopments) item(d.itemRef, 'key development');
  for (const s of r.sources) item(s.itemRef, `source ${s.evidenceId}`);
  if (r.status === 'published' && r.themes.length === 0) errors.push('a published weekly report needs at least one theme');
  return errors;
}

import { z } from 'zod';
import { claimKindSchema } from '../agents/fact-checker.ts';

/**
 * Daily Pulse report record (EVALUATION "Report metadata contract"). Markdown is rendered from
 * this structure only; the JSON is the published artifact, the database the source of truth.
 */

export const DAILY_REPORT_SCHEMA_VERSION = 'daily-pulse-report-v2';

const iso = z.iso.datetime();
const verification = z.enum(['pending', 'supported', 'partially_supported', 'contradicted', 'unverifiable', 'not_applicable']);

export const reportClaimSchema = z.strictObject({
  claimId: z.string(),
  itemId: z.string(),
  field: z.enum(['contribution', 'engineeringRelevance', 'caveat']),
  text: z.string(),
  kind: claimKindSchema,
  verification,
  evidenceIds: z.array(z.string()),
});

export const reportSourceSchema = z.strictObject({
  evidenceId: z.string(),
  itemId: z.string(),
  title: z.string(),
  url: z.url({ protocol: /^https?$/ }),
  access: z.enum(['full_text', 'partial_text', 'abstract_only', 'metadata_only']),
  retrievedAt: iso,
});

export const reportItemSchema = z.strictObject({
  position: z.int().min(1).max(5),
  itemId: z.string(),
  versionId: z.string(),
  title: z.string(),
  type: z.string(),
  url: z.url({ protocol: /^https?$/ }),
  label: z.enum(['new', 'updated']),
  late: z.boolean(),
  publishedAt: iso.nullable(),
  versionDate: iso.nullable(),
  discoveredAt: iso,
  sourceIds: z.array(z.string()),
  topics: z.array(z.string()),
  score: z.strictObject({ total: z.number(), confidence: z.enum(['high', 'medium', 'low']), deepDiveCandidate: z.boolean() }),
  /** Claim ids of published sentences, in render order. */
  claimIds: z.array(z.string()),
  /** Code-generated caveats (access level, preprint status, late discovery). */
  caveats: z.array(z.string()),
  summaryWithheld: z.string().nullable(),
});

export const coverageEntrySchema = z.strictObject({
  sourceId: z.string(),
  status: z.string(),
  health: z.string().nullable(),
  newItems: z.int(),
  reason: z.string().nullable(),
});

/** A new post from a watched source: listed with its link only, never ranked or summarized. */
export const reportArticleSchema = z.strictObject({
  itemId: z.string(),
  type: z.string(),
  title: z.string().min(1),
  url: z.url({ protocol: /^https?$/ }),
  sourceId: z.string(),
  sourceName: z.string(),
  alsoSeenOn: z.array(z.string()),
  publishedAt: iso.nullable(),
  discoveredAt: iso,
});
export type ReportArticle = z.infer<typeof reportArticleSchema>;

export const dailyReportSchema = z.strictObject({
  schemaVersion: z.literal(DAILY_REPORT_SCHEMA_VERSION),
  reportId: z.string(),
  workflowId: z.literal('daily-pulse'),
  runId: z.string(),
  revision: z.int().min(1),
  generatedAt: iso,
  slotDate: z.iso.date(),
  windowStart: iso,
  windowEnd: iso,
  timezone: z.string(),
  status: z.enum(['published', 'partial', 'no_significant_updates', 'operational_status']),
  llm: z.strictObject({ provider: z.string(), synthetic: z.boolean(), models: z.record(z.string(), z.string()) }),
  coverage: z.array(coverageEntrySchema),
  articles: z.strictObject({
    entries: z.array(reportArticleSchema),
    /** New posts beyond the listing cap (counted, not shown). */
    omitted: z.int().min(0),
    /** Article sources that did not run cleanly in this window, so the list may be incomplete. */
    incompleteSources: z.array(z.string()),
  }),
  items: z.array(reportItemSchema).max(5),
  claims: z.array(reportClaimSchema),
  sources: z.array(reportSourceSchema),
  sections: z.array(z.strictObject({ id: z.string(), title: z.string() })),
  candidates: z.strictObject({
    considered: z.int(),
    overCap: z.int(),
    scored: z.int(),
    cacheHits: z.int(),
    unrankable: z.int(),
    notScoredBudget: z.int(),
    belowThreshold: z.int(),
    withheldAfterVerification: z.int(),
    trimmedForLength: z.int(),
  }),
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
export type DailyReport = z.infer<typeof dailyReportSchema>;
export type ReportItem = z.infer<typeof reportItemSchema>;
export type ReportClaim = z.infer<typeof reportClaimSchema>;

/**
 * Referential checks beyond the schema: every published claim belongs to a listed item and cites
 * only evidence that is listed in sources for that same item; every item claim id exists.
 */
export function reportIntegrityErrors(report: DailyReport): string[] {
  const errors: string[] = [];
  const items = new Set(report.items.map((i) => i.itemId));
  const sources = new Map(report.sources.map((s) => [s.evidenceId, s]));
  const claims = new Map(report.claims.map((c) => [c.claimId, c]));
  for (const c of report.claims) {
    if (!items.has(c.itemId)) errors.push(`claim ${c.claimId} references unlisted item ${c.itemId}`);
    if (c.verification !== 'supported' && c.verification !== 'not_applicable') errors.push(`claim ${c.claimId} is ${c.verification}`);
    for (const e of c.evidenceIds) {
      const s = sources.get(e);
      if (s === undefined) errors.push(`claim ${c.claimId} cites unknown evidence ${e}`);
      else if (s.itemId !== c.itemId) errors.push(`claim ${c.claimId} cites evidence of another item`);
    }
  }
  for (const i of report.items) for (const id of i.claimIds) if (!claims.has(id)) errors.push(`item ${i.itemId} lists unknown claim ${id}`);
  return errors;
}

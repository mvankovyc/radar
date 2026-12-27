import { z } from 'zod';

/**
 * The files under `site-data/` in the private content repository, which the phone app reads
 * (docs/GITHUB_HOSTING.md, "Data for the phone"). Written by `radar export`, validated before
 * writing, and validated again by the app after download. This module imports only Zod, so the
 * phone app can import it unchanged.
 */

export const SITE_FORMAT = 1;
export const SITE_SECTIONS = ['daily', 'deep-dive', 'saturday', 'sunday'] as const;
export type SiteSection = (typeof SITE_SECTIONS)[number];

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
/** Every path the export writes, relative to site-data/: fixed names or ones built from a section, a date and a revision. */
export const SITE_PATH = /^(manifest|index|expenses|halt|labs)\.json$|^reports\/(daily|deep-dive|saturday|sunday)\/\d{4}-\d{2}-\d{2}-r[1-9]\d{0,3}\.json$/;

const micros = z.int().min(0);
const text = (max: number) => z.string().max(max);

export const manifestSchema = z.strictObject({
  format: z.literal(SITE_FORMAT),
  generatedAt: z.iso.datetime(),
  /** local, mirror, hosted, or fixture (synthetic test data). */
  source: z.enum(['local', 'mirror', 'hosted', 'fixture']),
  schemaVersion: z.int().min(0),
  configVersion: text(64),
  stateSequence: z.int().min(1).nullable(),
  timezone: text(64),
  files: z.array(z.strictObject({ path: z.string().regex(SITE_PATH), sha256: z.string().regex(/^[0-9a-f]{64}$/), bytes: z.int().min(1) })).max(20_000),
});
export type SiteManifest = z.infer<typeof manifestSchema>;

export const indexEntrySchema = z.strictObject({
  reportId: text(200),
  date: z.string().regex(DATE),
  slot: text(40),
  revision: z.int().min(1).max(9999),
  status: text(40),
  generatedAt: text(40),
  /** First second-level heading of the report (its lead item), or null. */
  headline: text(400).nullable(),
  /** The newest revision of its date. */
  latest: z.boolean(),
  path: z.string().regex(SITE_PATH),
});
export type IndexEntry = z.infer<typeof indexEntrySchema>;

export const indexSchema = z.strictObject({
  format: z.literal(SITE_FORMAT),
  sections: z.array(z.strictObject({
    section: z.enum(SITE_SECTIONS),
    workflowId: text(64),
    title: text(80),
    cadence: text(80),
    /** Newest date first, revisions of a date newest first. */
    reports: z.array(indexEntrySchema).max(5000),
  })).length(SITE_SECTIONS.length),
});
export type SiteIndex = z.infer<typeof indexSchema>;

export const labOutcomeSchema = z.strictObject({ metric: text(200), value: text(2000), note: text(2000).nullable(), recordedAt: text(40) });

export const reportFileSchema = z.strictObject({
  format: z.literal(SITE_FORMAT),
  reportId: text(200),
  section: z.enum(SITE_SECTIONS),
  workflowId: text(64),
  date: z.string().regex(DATE),
  slot: text(40),
  revision: z.int().min(1).max(9999),
  status: text(40),
  generatedAt: text(40),
  /** The report's Markdown (the same file `radar ui` shows), or null with a reason. */
  markdown: z.string().max(2 * 1024 * 1024).nullable(),
  unavailable: text(400).nullable(),
  lab: z.strictObject({ id: text(200), title: text(400), status: text(40), updatedAt: text(40), totalMinutes: z.number().nullable(), outcomes: z.array(labOutcomeSchema).max(500) }).nullable(),
});
export type ReportFile = z.infer<typeof reportFileSchema>;

const usageSchema = z.strictObject({
  requests: z.int().min(0), committedCostMicros: micros, actualCostMicros: micros, inputTokens: z.int().min(0), outputTokens: z.int().min(0), uncertain: z.int().min(0), overages: z.int().min(0),
});

export const monthExpensesSchema = z.strictObject({
  month: z.string().regex(MONTH),
  monthlyCapMicros: micros,
  usage: usageSchema,
  byWorkflow: z.array(z.strictObject({ workflowId: text(64), runs: z.int().min(0), calls: z.int().min(0), committedMicros: micros, actualMicros: micros, capPerRunMicros: micros.nullable() })),
  byModel: z.array(z.strictObject({ model: text(200), calls: z.int().min(0), committedMicros: micros, inputTokens: z.int().min(0), outputTokens: z.int().min(0) })),
  history: z.array(z.strictObject({ month: z.string().regex(MONTH), calls: z.int().min(0), committedMicros: micros })).max(12),
});

export const expensesSchema = z.strictObject({
  format: z.literal(SITE_FORMAT),
  currentMonth: z.string().regex(MONTH),
  liveEnabled: z.boolean(),
  hostingMode: z.enum(['local', 'mirror', 'hosted']),
  /** The current month first, then earlier months that have spend (at most 12 in all). */
  months: z.array(monthExpensesSchema).min(1).max(12),
  caps: z.array(z.strictObject({ workflowId: text(64), capMicros: micros, maxRequests: z.int().min(0), maxInputTokens: z.int().min(0), maxOutputTokens: z.int().min(0), deadlineSeconds: z.int().min(0) })),
  schedules: z.array(z.strictObject({ workflowId: text(64), enabled: z.boolean(), days: text(80), time: text(20) })),
});
export type SiteExpenses = z.infer<typeof expensesSchema>;

const ledgerViewSchema = z.strictObject({
  id: text(200), createdAt: text(40), runId: text(200), workflowId: text(64), roleId: text(64), provider: text(40), model: text(200), status: text(40),
  reservedMicros: micros, actualMicros: micros.nullable(), requestId: text(200).nullable(), note: text(2000).nullable(),
});

export const haltSchema = z.strictObject({
  format: z.literal(SITE_FORMAT),
  /** Non-null when paid calls are halted (an unreviewed overage). */
  halted: text(1000).nullable(),
  open: z.array(z.strictObject({ kind: z.enum(['overage', 'uncertain']), row: ledgerViewSchema, excessMicros: micros.nullable() })).max(500),
  history: z.array(z.strictObject({ createdAt: text(40), action: text(40), ledgerId: text(200), via: text(20), note: text(600) })).max(50),
});
export type SiteHalt = z.infer<typeof haltSchema>;

export const labsSchema = z.strictObject({
  format: z.literal(SITE_FORMAT),
  labs: z.array(z.strictObject({ id: text(200), reportId: text(200), date: z.string().regex(DATE), title: text(400), status: text(40), updatedAt: text(40), outcomes: z.int().min(0) })).max(2000),
});
export type SiteLabs = z.infer<typeof labsSchema>;

export function reportFilePath(section: SiteSection, date: string, revision: number): string {
  const p = `reports/${section}/${date}-r${String(revision)}.json`;
  if (!SITE_PATH.test(p)) throw new Error('invalid site-data report path');
  return p;
}

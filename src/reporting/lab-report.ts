import { z } from 'zod';
import { labDesignOutputSchema } from '../agents/lab-designer.ts';

/** The Sunday report: one Claude Code lesson, theory then lab (docs/SUNDAY_CLAUDE_CODE.md). */
export const LAB_REPORT_SCHEMA_VERSION = 'sunday-lesson-report-v1';

const iso = z.iso.datetime({ offset: true });
const verification = z.enum(['pending', 'supported', 'partially_supported', 'contradicted', 'unverifiable', 'not_applicable']);
const design = labDesignOutputSchema.shape;
const docUrl = z.url({ protocol: /^https$/, hostname: /^code\.claude\.com$/ });

/** Where a statement comes from: a page and a section heading, as code built it. */
const sourceRef = z.strictObject({ path: z.string(), page: z.string(), heading: z.string() });

export const lessonTheorySchema = z.strictObject({
  title: z.string(),
  summary: z.string(),
  minutes: z.int().min(1).max(60),
  objectives: z.array(z.string()).min(1),
  parts: z.array(z.strictObject({
    heading: z.string(),
    paragraphs: z.array(z.strictObject({ ref: z.string(), kind: z.enum(['doc_fact', 'explanation', 'example']), text: z.string(), verification, sources: z.array(sourceRef).min(1) })).min(1),
  })).min(1),
  readNext: z.array(z.strictObject({ path: z.string(), page: z.string(), url: docUrl, headings: z.array(z.string()).min(1) })),
  selfCheck: z.array(z.strictObject({ ref: z.string(), question: z.string(), answer: z.string(), verification, sources: z.array(sourceRef).min(1) })),
});
export type LessonTheory = z.infer<typeof lessonTheorySchema>;

export const labSpecSchema = z.strictObject({
  labId: z.string(),
  title: z.string(),
  summary: z.string(),
  progressStatus: z.literal('not_started'),
  /** Whole lesson: theory minutes plus the lab steps. */
  totalMinutes: z.int().min(1).max(60),
  labMinutes: z.int().min(1).max(30),
  objectives: design.objectives,
  prerequisites: design.prerequisites,
  setup: design.setup,
  steps: design.steps,
  files: design.files,
  metrics: design.metrics,
  acceptanceCriteria: design.acceptanceCriteria,
  pitfalls: design.pitfalls,
  stretch: z.string().nullable(),
  docClaims: z.array(z.strictObject({ ref: z.string(), text: z.string(), verification, sources: z.array(sourceRef).min(1) })).min(1),
});
export type LabSpec = z.infer<typeof labSpecSchema>;

export const labReportSchema = z.strictObject({
  schemaVersion: z.literal(LAB_REPORT_SCHEMA_VERSION),
  reportId: z.string(),
  workflowId: z.literal('sunday-lab'),
  runId: z.string(),
  revision: z.int().min(1),
  generatedAt: iso,
  slotDate: z.iso.date(),
  timezone: z.string(),
  status: z.enum(['published', 'partial', 'insufficient_evidence', 'source_unavailable', 'no_input']),
  statusReason: z.string().nullable(),
  llm: z.strictObject({ provider: z.string(), synthetic: z.boolean(), models: z.record(z.string(), z.string()) }),
  lesson: z.strictObject({ id: z.string(), title: z.string(), level: z.int(), levelTitle: z.string(), number: z.int().min(1), total: z.int().min(1), chosenBy: z.enum(['curriculum', 'user']) }).nullable(),
  documentation: z.strictObject({
    asOf: z.iso.date().nullable(),
    index: z.strictObject({ outcome: z.enum(['fetched', 'not_modified', 'stored_copy', 'unavailable']), note: z.string().nullable() }),
    pages: z.array(z.strictObject({
      path: z.string(), title: z.string(), url: docUrl,
      outcome: z.enum(['fetched', 'not_modified', 'stored_copy', 'unavailable']), note: z.string().nullable(),
      retrievedAt: iso.nullable(), contentHash: z.string().nullable(),
      sectionsUsed: z.int().min(0), sectionsNotUsed: z.array(z.string()),
    })),
  }),
  theory: lessonTheorySchema.nullable(),
  lab: labSpecSchema.nullable(),
  labOutcome: z.strictObject({
    status: z.enum(['published', 'withheld', 'not_verified', 'not_designed', 'not_attempted']),
    reason: z.string().nullable(),
    /** Wording checks that triggered the one correction call, or null when none was made. */
    correctedFor: z.array(z.string()).nullable(),
  }),
  safety: z.array(z.strictObject({ name: z.string(), passed: z.boolean(), detail: z.string(), kind: z.enum(['hard', 'wording']) })),
  omissions: z.array(z.strictObject({ ref: z.string(), reason: z.string() })),
  warnings: z.array(z.string()),
  usageSummary: z.strictObject({
    paidCalls: z.int().min(0), cacheHits: z.int().min(0), committedCostMicros: z.int().min(0), actualCostMicros: z.int().min(0),
    inputTokens: z.int().min(0), outputTokens: z.int().min(0), uncertainReservations: z.int().min(0), monthToDateCommittedMicros: z.int().min(0),
    pricing: z.enum(['synthetic', 'configured']),
  }),
});
export type LabReport = z.infer<typeof labReportSchema>;

const PUBLISHABLE: Record<'doc_fact' | 'explanation' | 'example', readonly string[]> = {
  doc_fact: ['supported'],
  explanation: ['supported', 'not_applicable'],
  example: ['supported', 'not_applicable'],
};

/** Structural rules every lesson report must satisfy before it is saved. */
export function labIntegrityErrors(r: LabReport): string[] {
  const errors: string[] = [];
  const wantTheory = r.status === 'published' || r.status === 'partial';
  if (wantTheory !== (r.theory !== null)) errors.push(`status ${r.status} with${r.theory === null ? 'out' : ''} theory`);
  if ((r.status === 'published') !== (r.lab !== null)) errors.push(`status ${r.status} with${r.lab === null ? 'out' : ''} a lab`);
  if ((r.lab !== null) !== (r.labOutcome.status === 'published')) errors.push(`lab outcome ${r.labOutcome.status} does not match the lab`);
  if (r.lab !== null && r.safety.some((c) => !c.passed)) errors.push('published lab failed a safety check');
  for (const p of r.theory?.parts.flatMap((x) => x.paragraphs) ?? []) {
    if (!PUBLISHABLE[p.kind].includes(p.verification)) errors.push(`theory ${p.ref} (${p.kind}) is ${p.verification}`);
  }
  for (const q of r.theory?.selfCheck ?? []) if (q.verification !== 'supported') errors.push(`self-check ${q.ref} is ${q.verification}`);
  for (const d of r.lab?.docClaims ?? []) if (d.verification !== 'supported') errors.push(`lab statement ${d.ref} is ${d.verification}`);
  if (r.lab !== null) {
    const minutes = r.lab.steps.reduce((n, s) => n + s.minutes, 0);
    if (minutes !== r.lab.labMinutes) errors.push('labMinutes does not match the steps');
    if (r.theory !== null && r.lab.totalMinutes !== r.theory.minutes + r.lab.labMinutes) errors.push('totalMinutes is not theory plus lab minutes');
  }
  const known = new Set(r.documentation.pages.map((p) => p.path));
  const refs = [...(r.theory?.parts.flatMap((x) => x.paragraphs) ?? []), ...(r.theory?.selfCheck ?? []), ...(r.lab?.docClaims ?? [])].flatMap((x) => x.sources);
  for (const s of refs) if (!known.has(s.path)) errors.push(`statement cites ${s.path}, which is not a source page of this lesson`);
  if (r.theory !== null && r.documentation.asOf === null) errors.push('a lesson with theory must state the documentation date');
  return errors;
}

import { z } from 'zod';
import type { RoleDefinition } from './runner.ts';

export const TREND_ANALYST_SCHEMA_VERSION = 'trend-analysis-v1';

export const MATURITY = ['experimental', 'emerging_practice', 'established', 'declining', 'unknown'] as const;
export type Maturity = (typeof MATURITY)[number];

export const TREND_RUBRIC =
  'A theme needs at least two distinct works (one paper seen on several sources is one work). Counts in the input are computed by code from the tracked corpus only; they are not market-wide adoption and you must not compute or restate other counts. Use maturity "declining" only when an item documents a deprecation, replacement or negative signal; "established" only when items document production use, not when many papers exist. When unsure, use "unknown". Report counterexamples as contradicting observations. Without a baseline, do not describe changes over time.';

export interface TrendItem {
  id: string;
  title: string;
  type: string;
  sources: string[];
  /** Seen on a first-party (vendor / lab / code host) source. */
  official: boolean;
  publishedAt: string | null;
  topics: string[];
  score: number | null;
  /** Why code put the item in the evidence set. */
  role: 'top_ranked' | 'counterexample' | 'post';
  excerpt: string;
  /** Verified findings already published in a daily or deep-dive report. */
  verifiedFindings: string[];
  coveredIn: string[];
}

export interface TrendAnalystInput {
  period: { start: string; end: string; baseline: 'available' | 'unavailable'; baselineNote: string | null; daysOfHistory: number };
  counts: { topicId: string; label: string; current: number; prior: number; comparableCurrent: number | null; comparablePrior: number | null; change: string; smallSample: boolean }[];
  coverageNotes: string[];
  items: TrendItem[];
  previousThemes: { title: string; maturity: string }[];
  rubric: string;
}

const observationSchema = z.strictObject({
  id: z.string().regex(/^o\d{1,2}$/),
  stance: z.enum(['supports', 'contradicts']),
  kind: z.enum(['source_fact', 'author_reported_result']),
  text: z.string().min(1).max(300),
  itemIds: z.array(z.string()).min(1).max(3),
});
export type TrendObservation = z.infer<typeof observationSchema>;

const themeSchema = z.strictObject({
  id: z.string().regex(/^t[1-5]$/),
  title: z.string().min(3).max(90),
  hypothesis: z.string().min(1).max(400),
  observations: z.array(observationSchema).min(1).max(3),
  evidenceStrength: z.enum(['weak', 'moderate', 'strong']),
  maturity: z.enum(MATURITY),
  maturityBasis: z.string().min(1).max(300).nullable(),
  implication: z.string().min(1).max(300),
  watchNext: z.array(z.string().min(1).max(160)).max(3),
  changeFromPrevious: z.enum(['new', 'continuing', 'strengthened', 'weakened', 'unknown']),
});
export type TrendTheme = z.infer<typeof themeSchema>;

const changeSchema = z.strictObject({
  id: z.string().regex(/^g\d$/),
  kind: z.enum(['release', 'deprecation', 'framework_change', 'policy']),
  text: z.string().min(1).max(300),
  itemIds: z.array(z.string()).min(1).max(3),
});
export type TrendChange = z.infer<typeof changeSchema>;

export const trendAnalystOutputSchema = z.strictObject({
  status: z.enum(['ok', 'insufficient_evidence']),
  themes: z.array(themeSchema).max(5),
  changes: z.array(changeSchema).max(4),
  learningPriorities: z.array(z.strictObject({ text: z.string().min(1).max(250), themeIds: z.array(z.string()).min(1).max(3) })).max(5),
  suggestedReads: z.array(z.strictObject({ itemId: z.string(), reason: z.string().min(1).max(200) })).max(5),
  missingEvidence: z.array(z.string().min(1).max(200)).max(5),
});
export type TrendAnalystOutput = z.infer<typeof trendAnalystOutputSchema>;

const str = { type: 'string' } as const;
const strArray = { type: 'array', items: str } as const;
const strictJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'themes', 'changes', 'learningPriorities', 'suggestedReads', 'missingEvidence'],
  properties: {
    status: { type: 'string', enum: ['ok', 'insufficient_evidence'] },
    themes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title', 'hypothesis', 'observations', 'evidenceStrength', 'maturity', 'maturityBasis', 'implication', 'watchNext', 'changeFromPrevious'],
        properties: {
          id: str,
          title: str,
          hypothesis: str,
          observations: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'stance', 'kind', 'text', 'itemIds'],
              properties: { id: str, stance: { type: 'string', enum: ['supports', 'contradicts'] }, kind: { type: 'string', enum: ['source_fact', 'author_reported_result'] }, text: str, itemIds: strArray },
            },
          },
          evidenceStrength: { type: 'string', enum: ['weak', 'moderate', 'strong'] },
          maturity: { type: 'string', enum: [...MATURITY] },
          maturityBasis: { type: ['string', 'null'] },
          implication: str,
          watchNext: strArray,
          changeFromPrevious: { type: 'string', enum: ['new', 'continuing', 'strengthened', 'weakened', 'unknown'] },
        },
      },
    },
    changes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'kind', 'text', 'itemIds'],
        properties: { id: str, kind: { type: 'string', enum: ['release', 'deprecation', 'framework_change', 'policy'] }, text: str, itemIds: strArray },
      },
    },
    learningPriorities: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['text', 'themeIds'], properties: { text: str, themeIds: strArray } },
    },
    suggestedReads: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['itemId', 'reason'], properties: { itemId: str, reason: str } },
    },
    missingEvidence: strArray,
  },
} as const;

export const trendAnalystRole: RoleDefinition<TrendAnalystInput, TrendAnalystOutput> = {
  roleId: 'trend-analyst',
  promptFile: 'trend-analyst.md',
  schemaVersion: TREND_ANALYST_SCHEMA_VERSION,
  jsonSchema: { name: 'trend_analyst_output', schema: strictJsonSchema },
  output: trendAnalystOutputSchema,
  validate(output, input) {
    const errors: string[] = [];
    const items = new Set(input.items.map((i) => i.id));
    const themeIds = new Set<string>();
    for (const t of output.themes) {
      if (themeIds.has(t.id)) errors.push(`duplicate theme id ${t.id}`);
      themeIds.add(t.id);
      // Observation ids are numbered within each theme (o1-o3); code qualifies them with the theme id.
      const obsIds = new Set<string>();
      for (const o of t.observations) {
        if (obsIds.has(o.id)) errors.push(`${t.id}: duplicate observation id ${o.id}`);
        obsIds.add(o.id);
        for (const id of o.itemIds) if (!items.has(id)) errors.push(`${o.id}: unknown item id ${id}`);
      }
    }
    const changeIds = new Set<string>();
    for (const c of output.changes) {
      if (changeIds.has(c.id)) errors.push(`duplicate change id ${c.id}`);
      changeIds.add(c.id);
      for (const id of c.itemIds) if (!items.has(id)) errors.push(`${c.id}: unknown item id ${id}`);
    }
    for (const p of output.learningPriorities) for (const id of p.themeIds) if (!themeIds.has(id)) errors.push(`learning priority cites unknown theme ${id}`);
    const reads = new Set<string>();
    for (const r of output.suggestedReads) {
      if (!items.has(r.itemId)) errors.push(`suggested read cites unknown item ${r.itemId}`);
      if (reads.has(r.itemId)) errors.push(`suggested read ${r.itemId} listed twice`);
      reads.add(r.itemId);
    }
    if (output.status === 'ok' && output.themes.length === 0) errors.push('status ok needs at least one theme (use insufficient_evidence otherwise)');
    return errors;
  },
};

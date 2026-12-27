import { z } from 'zod';
import { itemTypeSchema } from './records.ts';
import { normalizeCategory } from '../services/normalize.ts';

const idSchema = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase kebab-case id');
const hostSchema = z
  .string()
  .regex(/^(?!-)[a-z0-9.-]+$/, 'lowercase hostname without scheme or port');

export const cadenceSchema = z.enum(['daily', 'weekly']);
export type Cadence = z.infer<typeof cadenceSchema>;

export const adapterSchema = z.enum(['arxiv', 'huggingface-daily', 'rss', 'html']);
export type AdapterId = z.infer<typeof adapterSchema>;

/**
 * Contract status of a live integration:
 * - verified: request/response contract checked against official documentation
 * - unverified: adapter exists but the contract is not (fully) documented; live runs skip it
 * - unavailable: no permitted source is known; live and fixture runs skip it
 */
export const integrationStatusSchema = z.enum(['verified', 'unverified', 'unavailable']);
export type IntegrationStatus = z.infer<typeof integrationStatusSchema>;

const arxivParamsSchema = z.strictObject({
  category: z.string().regex(/^[a-z-]+(\.[A-Z]{2})?$/),
  pageSize: z.int().min(1).max(2000),
});

const hfParamsSchema = z.strictObject({
  maxDays: z.int().min(1).max(15),
});

export const rssParamsSchema = z.strictObject({
  /** null when no documented feed is known; such a source must be `unavailable`. */
  feedUrl: z.url({ protocol: /^https?$/ }).nullable(),
  itemType: itemTypeSchema,
  /** Accept items carrying one of these categories (compared after normalization and aliasing). */
  includeCategories: z.array(z.string().min(1)).min(1).optional(),
  /**
   * Keyword fallback: an item outside includeCategories (or uncategorized) is accepted when its
   * title or description contains one of these terms (whole word, case-insensitive, simple plurals).
   */
  includeKeywords: z.array(z.string().min(2)).min(1).optional(),
  /** Category alias -> canonical category, e.g. {"Safety": "Safety and Alignment"}. */
  categoryAliases: z.record(z.string().min(1), z.string().min(1)).optional(),
}).superRefine((p, ctx) => {
  const aliases = Object.entries(p.categoryAliases ?? {}).map(([a, t]) => [normalizeCategory(a), normalizeCategory(t)] as const);
  const keys = new Set(aliases.map(([a]) => a));
  for (const [alias, target] of aliases) {
    if (alias === target) ctx.addIssue({ code: 'custom', message: `category alias "${alias}" maps to itself` });
    if (keys.has(target)) ctx.addIssue({ code: 'custom', message: `category alias target "${target}" is itself an alias (chains are not allowed)` });
  }
  if (keys.size !== aliases.length) ctx.addIssue({ code: 'custom', message: 'two category aliases normalize to the same name' });
});

const pathPrefixSchema = z.string().regex(/^\//, 'path prefix must start with /');

/**
 * Index page of a site without a feed. Article links are found by URL path rules (never CSS
 * classes, which change on redeploy); article metadata comes from standard tags on the article page.
 */
const htmlParamsSchema = z
  .strictObject({
    indexUrl: z.url({ protocol: /^https?$/ }),
    itemType: itemTypeSchema,
    includePathPrefixes: z.array(pathPrefixSchema).min(1).optional(),
    excludePathPrefixes: z.array(pathPrefixSchema).default([]),
    /** Regular expression tested against the URL pathname. */
    includePathPattern: z.string().min(1).optional(),
    /** Fetch article pages for links not seen before (title/date/description metadata). */
    detailPages: z.boolean().default(true),
    maxDetailFetches: z.int().min(0).max(50).default(10),
    /** Health floor: fewer matching article links than this means the page structure changed. */
    minIndexLinks: z.int().min(1).max(200).default(3),
  })
  .superRefine((params, ctx) => {
    if (params.includePathPrefixes === undefined && params.includePathPattern === undefined) {
      ctx.addIssue({ code: 'custom', message: 'html sources need includePathPrefixes or includePathPattern (fail closed: not every link is an article)' });
    }
    if (params.includePathPattern !== undefined) {
      try {
        new RegExp(params.includePathPattern);
      } catch {
        ctx.addIssue({ code: 'custom', message: 'includePathPattern is not a valid regular expression' });
      }
    }
  });

export const sourceSchema = z
  .strictObject({
    id: idSchema,
    name: z.string().min(1),
    kind: z.enum(['preprint-server', 'paper-aggregator', 'lab-blog', 'vendor-research', 'practitioner-blog', 'code-host', 'venue']),
    homepage: z.url({ protocol: /^https?$/ }),
    adapter: adapterSchema,
    enabled: z.boolean(),
    integrationStatus: integrationStatusSchema,
    cadences: z.array(cadenceSchema).min(1),
    priority: z.int().min(1).max(5),
    topics: z.array(idSchema),
    rateLimit: z.strictObject({
      /** Sources sharing a group share one request queue (e.g. all arXiv categories). */
      group: idSchema,
      minIntervalMs: z.int().min(0),
      maxConcurrent: z.int().min(1).max(5),
    }),
    timeoutMs: z.int().min(1000).max(120_000),
    maxItems: z.int().min(1).max(2000),
    approvedHosts: z.array(hostSchema).min(1),
    authEnvVar: z.string().regex(/^[A-Z][A-Z0-9_]*$/).optional(),
    licenseNotes: z.string().optional(),
    lastVerifiedAt: z.iso.date().optional(),
    params: z.union([arxivParamsSchema, hfParamsSchema, rssParamsSchema, htmlParamsSchema]),
  })
  .superRefine((source, ctx) => {
    const ok =
      (source.adapter === 'arxiv' && 'category' in source.params) ||
      (source.adapter === 'huggingface-daily' && 'maxDays' in source.params) ||
      (source.adapter === 'rss' && 'feedUrl' in source.params) ||
      (source.adapter === 'html' && 'indexUrl' in source.params);
    if (!ok) ctx.addIssue({ code: 'custom', message: `params do not match adapter ${source.adapter}` });
    if ('feedUrl' in source.params && source.params.feedUrl === null && source.integrationStatus !== 'unavailable') {
      ctx.addIssue({ code: 'custom', message: 'an rss source without feedUrl must be unavailable' });
    }
    const entryUrl = 'feedUrl' in source.params ? source.params.feedUrl : 'indexUrl' in source.params ? source.params.indexUrl : null;
    if (entryUrl !== null) {
      const host = new URL(entryUrl).hostname;
      if (!source.approvedHosts.includes(host)) {
        ctx.addIssue({ code: 'custom', message: `entry URL host ${host} is not in approvedHosts` });
      }
    }
  });
export type SourceConfig = z.infer<typeof sourceSchema>;
export type ArxivParams = z.infer<typeof arxivParamsSchema>;
export type HfParams = z.infer<typeof hfParamsSchema>;
export type RssParams = z.infer<typeof rssParamsSchema>;
export type HtmlParams = z.infer<typeof htmlParamsSchema>;

export const sourcesFileSchema = z
  .strictObject({ schemaVersion: z.literal(1), sources: z.array(sourceSchema) })
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    for (const s of file.sources) {
      if (seen.has(s.id)) ctx.addIssue({ code: 'custom', message: `duplicate source id ${s.id}` });
      seen.add(s.id);
    }
  });

export const topicPrioritySchema = z.enum(['critical', 'high', 'medium', 'low']);
export const topicSchema = z.strictObject({
  id: idSchema,
  label: z.string().min(1),
  priority: topicPrioritySchema,
  weight: z.number().min(0).max(1),
  keywords: z.array(z.string().min(2)).min(1),
  exclusions: z.array(z.string().min(2)).default([]),
  /**
   * Terms that count only in the title (e.g. "benchmark": in a title it marks an evaluation paper,
   * in an abstract it appears almost everywhere), and only when the title or abstract also contains
   * one of `requireAny`.
   */
  titleKeywords: z.strictObject({ terms: z.array(z.string().min(2)).min(1), requireAny: z.array(z.string().min(2)).min(1) }).optional(),
});
export type TopicConfig = z.infer<typeof topicSchema>;

export const topicsFileSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    /** Records whose title/abstract match these terms are rejected before topic matching. */
    globalExclusions: z.array(z.string().min(2)),
    /**
     * Candidates need at least this prefilter score (0-0.95; one critical topic = 0.75, one high =
     * 0.6, one medium = 0.375, +0.1 per corroborating topic up to two). Default 0: any match passes.
     */
    minCandidateScore: z.number().min(0).max(0.95).default(0),
    topics: z.array(topicSchema).min(1),
  })
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    for (const t of file.topics) {
      if (seen.has(t.id)) ctx.addIssue({ code: 'custom', message: `duplicate topic id ${t.id}` });
      seen.add(t.id);
    }
  });
export type TopicsFile = z.infer<typeof topicsFileSchema>;

const micros = z.int().min(0);
const workflowBudgetSchema = z.strictObject({
  capMicros: micros,
  maxRequests: z.int().min(0),
  maxInputTokens: z.int().min(0),
  maxOutputTokens: z.int().min(0),
  deadlineSeconds: z.int().min(1),
});

export const workflowIdSchema = z.enum(['daily-pulse', 'wednesday-deep-dive', 'weekly-intelligence', 'sunday-lab']);
export type WorkflowId = z.infer<typeof workflowIdSchema>;

/** Hard limits from docs/ARCHITECTURE.md. Configuration may lower them, never raise them. */
export const HARD_BUDGET_LIMITS = {
  monthlyCapMicros: 20_000_000,
  workflows: {
    // Raised 2026-12-25 by user decision (measured live usage; see IMPLEMENTATION_STATUS.md).
    'daily-pulse': { capMicros: 150_000, maxRequests: 20, maxInputTokens: 160_000, maxOutputTokens: 28_000, deadlineSeconds: 600 },
    'wednesday-deep-dive': { capMicros: 1_000_000, maxRequests: 7, maxInputTokens: 60_000, maxOutputTokens: 15_000, deadlineSeconds: 900 },
    // Requests and tokens raised 2026-12-26 by user decision: Saturday Scout up to 15 batches (cost cap unchanged).
    'weekly-intelligence': { capMicros: 1_250_000, maxRequests: 21, maxInputTokens: 260_000, maxOutputTokens: 32_000, deadlineSeconds: 900 },
    // Raised 2026-12-26 by user decision for the Claude Code lesson (docs/SUNDAY_CLAUDE_CODE.md):
    // Educator, Lab Designer, one wording correction, Fact Checker, one schema repair. Cost cap unchanged.
    'sunday-lab': { capMicros: 500_000, maxRequests: 6, maxInputTokens: 70_000, maxOutputTokens: 24_000, deadlineSeconds: 600 },
  },
} as const;

export const budgetSchema = z
  .strictObject({
    currency: z.literal('USD'),
    monthlyCapMicros: micros,
    externalPaidToolsCapMicros: micros,
    liveEnabled: z.boolean(),
    maxSchemaRepairsPerInvocation: z.int().min(0).max(1),
    maxContentCorrectionsPerWorkflow: z.int().min(0).max(1),
    workflows: z.strictObject({
      'daily-pulse': workflowBudgetSchema,
      'wednesday-deep-dive': workflowBudgetSchema,
      'weekly-intelligence': workflowBudgetSchema,
      'sunday-lab': workflowBudgetSchema,
    }),
  })
  .superRefine((budget, ctx) => {
    if (budget.monthlyCapMicros > HARD_BUDGET_LIMITS.monthlyCapMicros) {
      ctx.addIssue({ code: 'custom', message: 'monthlyCapMicros exceeds the hard limit' });
    }
    for (const id of workflowIdSchema.options) {
      const configured = budget.workflows[id];
      const hard = HARD_BUDGET_LIMITS.workflows[id];
      for (const key of Object.keys(hard) as (keyof typeof hard)[]) {
        if (configured[key] > hard[key]) {
          ctx.addIssue({ code: 'custom', message: `${id}.${key} exceeds the hard limit ${hard[key]}` });
        }
      }
    }
  });
export type BudgetConfig = z.infer<typeof budgetSchema>;

export const settingsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  timezone: z.string().min(1),
  collection: z.strictObject({
    overlapHours: z.int().min(0).max(168),
    dailyBackfillDays: z.int().min(1).max(31),
    weeklyBackfillDays: z.int().min(1).max(62),
    globalConcurrency: z.int().min(1).max(10),
    maxRedirects: z.int().min(0).max(5),
    maxResponseBytes: z.int().min(1024).max(50 * 1024 * 1024),
    retry: z.strictObject({
      maxAttempts: z.int().min(1).max(5),
      baseDelayMs: z.int().min(0),
      maxDelayMs: z.int().min(0).max(120_000),
    }),
  }),
  prefilter: z.strictObject({
    dailyCandidateCap: z.int().min(1).max(300),
    explorationSample: z.int().min(0).max(20),
    possibleDuplicateSimilarity: z.number().min(0.5).max(1),
    maxAbstractChars: z.int().min(200).max(10_000),
  }),
  scoring: z.strictObject({
    version: z.string().min(1),
    minKnownWeightPercent: z.int().min(0).max(100),
    weights: z.strictObject({
      relevance: z.int().min(0),
      novelty: z.int().min(0),
      applicability: z.int().min(0),
      evidence: z.int().min(0),
      reproducibility: z.int().min(0),
      community: z.int().min(0),
    }),
    thresholds: z.strictObject({
      deepDive: z.int().min(0).max(100),
      daily: z.int().min(0).max(100),
      archive: z.int().min(0).max(100),
    }),
  }),
  budget: budgetSchema,
  dailyPulse: z.strictObject({
    /** Spec: at most 5 items. */
    maxItems: z.int().min(0).max(5),
    /** Score-only Scout batch size. AGENTS.md: hard maximum 25 per Scout batch. */
    scoutBatchSize: z.int().min(1).max(25),
    /** Score-only Scout calls per run (AGENTS.md: up to 15, plus one brief call). */
    maxScoutBatches: z.int().min(0).max(15),
    /** Shortlist size for the brief stage (one call; the brief schema allows at most 6). */
    briefCandidates: z.int().min(1).max(6),
    /**
     * false (default): posts from blog/vendor sources are listed with their link only and not sent
     * to the Scout; true: they are also ranked and summarized like papers.
     */
    rankArticles: z.boolean(),
    /** Cap on listed new posts per report (the rest are counted). */
    maxListedArticles: z.int().min(1).max(300),
    /** Output cap of the brief call (the score calls use roles.research-scout). */
    scoutBriefMaxOutputTokens: z.int().min(256).max(4000),
    scoutAbstractChars: z.int().min(200).max(4000),
    maxWords: z.int().min(100).max(900),
    leaseSeconds: z.int().min(30).max(3600),
  }),
  deepDive: z.strictObject({
    /** ARCHITECTURE: the Wednesday deep dive considers discoveries from the last seven days. */
    windowDays: z.int().min(1).max(14),
    /** Candidates tried for full text before falling back to an abstract-only note. */
    fullTextAttempts: z.int().min(1).max(5),
    /** Bounded excerpt budget sent to the Analyst (characters of source text). */
    maxEvidenceChars: z.int().min(2000).max(60_000),
    maxUnitChars: z.int().min(300).max(3000),
    /** Evidence units stored per paper version (permitted excerpts, not the whole paper). */
    maxStoredUnits: z.int().min(5).max(200),
    /** PROJECT_SPEC: approximately 1,400-2,000 words if justified. */
    maxWords: z.int().min(300).max(2600),
    leaseSeconds: z.int().min(30).max(3600),
    /** Deep-dive Fact Checker output limit (one call covers every claim of a stage). */
    factCheckerMaxOutputTokens: z.int().min(256).max(4000),
    fullText: z.strictObject({
      approvedHosts: z.array(z.string().regex(/^[a-z0-9.-]+$/)).min(1),
      rateLimit: z.strictObject({ group: z.string().min(1), minIntervalMs: z.int().min(1000), maxConcurrent: z.literal(1) }),
      timeoutMs: z.int().min(1000).max(120_000),
    }),
  }),
  weeklyIntelligence: z.strictObject({
    /** ARCHITECTURE: the interval from the preceding Saturday slot (exclusive) to this one. */
    windowDays: z.literal(7),
    /** AGENTS.md Saturday plan: Scout only new (unscored) items; at most 15 batches (raised from 2 on 2026-12-26 by user decision). */
    maxScoutBatches: z.int().min(0).max(15),
    scoutBatchSize: z.int().min(1).max(25),
    /** ARCHITECTURE: bounded evidence set, default top 20 relevant items plus counterexamples. */
    evidenceItems: z.int().min(3).max(30),
    counterexampleItems: z.int().min(0).max(8),
    /** Relevant blog/vendor posts of the week offered as signals (not ranked). */
    maxPosts: z.int().min(0).max(12),
    /** Excerpt the Trend Analyst and the Fact Checker both see per item. */
    excerptChars: z.int().min(300).max(2000),
    factCheckerMaxOutputTokens: z.int().min(256).max(4000),
    /** PROJECT_SPEC: approximately 1,300-2,000 words if justified. */
    maxWords: z.int().min(500).max(2600),
    leaseSeconds: z.int().min(30).max(3600),
  }),
  /** Sunday: one Claude Code lesson from the official documentation (docs/SUNDAY_CLAUDE_CODE.md). */
  sundayLab: z.strictObject({
    docs: z.strictObject({
      /** The documentation index; only pages it lists are fetched, never a URL from a model. */
      indexUrl: z.literal('https://code.claude.com/docs/llms.txt'),
      /** Pages are fetched as Markdown: <pageBaseUrl><path>.md */
      pageBaseUrl: z.literal('https://code.claude.com/docs/en/'),
      approvedHosts: z.tuple([z.literal('code.claude.com')]),
      rateLimit: z.strictObject({ group: z.string().min(1), minIntervalMs: z.int().min(500).max(60_000), maxConcurrent: z.literal(1) }),
      timeoutMs: z.int().min(1000).max(120_000),
    }),
    /** Documentation text given to the models per lesson, in page and section order. */
    maxDocChars: z.int().min(4000).max(40_000),
    /** One section longer than this is cut (and marked) before it is used. */
    maxSectionChars: z.int().min(1000).max(8000),
    /** PROJECT_SPEC (user decision 2026-12-26): theory about 30 minutes, then a lab of about 30 minutes. */
    theoryMinutes: z.literal(30),
    labMinutes: z.literal(30),
    /** Fewer verified documentation statements than this and the lesson is not published. */
    minSupportedTheoryParagraphs: z.int().min(1).max(10),
    educatorMaxOutputTokens: z.int().min(1000).max(8000),
    labDesignerMaxOutputTokens: z.int().min(1000).max(8000),
    factCheckerMaxOutputTokens: z.int().min(256).max(4000),
    leaseSeconds: z.int().min(30).max(3600),
  }),
  /**
   * Retention of operational records only (ARCHITECTURE: retention policies that keep provenance and
   * audit status). Research records, claims, reports, the ledger, agent runs and labs are never pruned.
   */
  retention: z.strictObject({
    /** HTTP fetch log; the newest row per URL (conditional-request state) is always kept. */
    fetchLogDays: z.int().min(14).max(3650),
    /** Per-run feed relevance decisions (diagnostics). */
    feedDecisionDays: z.int().min(14).max(3650),
    /** Cached role outputs (a later identical input calls the model again). */
    roleCacheDays: z.int().min(30).max(3650),
    /** Skipped workflow runs with no dependent records. */
    skippedRunDays: z.int().min(7).max(3650),
    /** Evidence excerpts that no claim cites. */
    uncitedEvidenceDays: z.int().min(90).max(3650),
  }),
  /**
   * Where this database sits (docs/GITHUB_HOSTING.md). `local`: the PC is the only database.
   * `hosted`: GitHub Actions runs against the database restored from the private content repository.
   * `mirror`: the PC holds a pulled copy of the hosted database; it never makes paid calls and never
   * changes that copy (only one database may spend against the monthly cap).
   */
  hosting: z.strictObject({ mode: z.enum(['local', 'mirror', 'hosted']) }),
  roles: z.strictObject({
    'research-scout': z.strictObject({ maxOutputTokensPerCall: z.int().min(256).max(4000) }),
    'fact-checker': z.strictObject({ maxOutputTokensPerCall: z.int().min(256).max(4000) }),
    'research-analyst': z.strictObject({ maxOutputTokensPerCall: z.int().min(256).max(6000) }),
    'critical-reviewer': z.strictObject({ maxOutputTokensPerCall: z.int().min(256).max(6000) }),
    'technical-educator': z.strictObject({ maxOutputTokensPerCall: z.int().min(256).max(6000) }),
    'trend-analyst': z.strictObject({ maxOutputTokensPerCall: z.int().min(256).max(6000) }),
    'lab-designer': z.strictObject({ maxOutputTokensPerCall: z.int().min(256).max(6000) }),
  }),
}).superRefine((s, ctx) => {
  // The normal deep-dive plan (Analyst, Reviewer, Fact Checker, Educator, Fact Checker) must fit the workflow output cap.
  const planned = s.roles['research-analyst'].maxOutputTokensPerCall + s.roles['critical-reviewer'].maxOutputTokensPerCall
    + s.roles['technical-educator'].maxOutputTokensPerCall + 2 * s.deepDive.factCheckerMaxOutputTokens;
  const cap = s.budget.workflows['wednesday-deep-dive'].maxOutputTokens;
  if (planned > cap) ctx.addIssue({ code: 'custom', path: ['roles'], message: `deep-dive role output limits (${String(planned)}) exceed the workflow output cap ${String(cap)}` });
  // The normal daily plan (all score batches, one brief call, one Fact Checker call) must fit the daily output cap.
  const daily = s.dailyPulse.maxScoutBatches * s.roles['research-scout'].maxOutputTokensPerCall + s.dailyPulse.scoutBriefMaxOutputTokens
    + s.roles['fact-checker'].maxOutputTokensPerCall;
  const dailyCap = s.budget.workflows['daily-pulse'].maxOutputTokens;
  if (daily > dailyCap) ctx.addIssue({ code: 'custom', path: ['dailyPulse'], message: `daily role output limits (${String(daily)}) exceed the workflow output cap ${String(dailyCap)}` });
  // The normal Saturday plan (Scout batches, one Trend Analyst call, one Fact Checker call) must fit its output cap.
  const weekly = s.weeklyIntelligence.maxScoutBatches * s.roles['research-scout'].maxOutputTokensPerCall + s.roles['trend-analyst'].maxOutputTokensPerCall
    + s.weeklyIntelligence.factCheckerMaxOutputTokens;
  const weeklyCap = s.budget.workflows['weekly-intelligence'].maxOutputTokens;
  if (weekly > weeklyCap) ctx.addIssue({ code: 'custom', path: ['weeklyIntelligence'], message: `Saturday role output limits (${String(weekly)}) exceed the workflow output cap ${String(weeklyCap)}` });
  // The Sunday plan (Educator, Lab Designer, one wording correction, Fact Checker) plus one schema
  // repair of the larger design call must fit its output cap.
  const sl = s.sundayLab;
  const sunday = sl.educatorMaxOutputTokens + 2 * sl.labDesignerMaxOutputTokens + sl.factCheckerMaxOutputTokens
    + s.budget.maxSchemaRepairsPerInvocation * Math.max(sl.educatorMaxOutputTokens, sl.labDesignerMaxOutputTokens);
  const sundayCap = s.budget.workflows['sunday-lab'].maxOutputTokens;
  if (sunday > sundayCap) ctx.addIssue({ code: 'custom', path: ['sundayLab'], message: `Sunday role output limits (${String(sunday)}) exceed the workflow output cap ${String(sundayCap)}` });
});
export type Settings = z.infer<typeof settingsSchema>;

/**
 * User-supplied provider configuration (config/models.json, not shipped). Model IDs and prices
 * must be copied from the provider's official pages; nothing here is a default or a guess.
 */
const reasoningEffortSchema = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const ROLE_IDS = z.enum(['research-scout', 'fact-checker', 'research-analyst', 'critical-reviewer', 'technical-educator', 'trend-analyst', 'lab-designer']);
const roleModelSchema = z.strictObject({ model: z.string().min(1).nullable(), reasoningEffort: reasoningEffortSchema.nullable() });
export const modelsFileSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    provider: z.literal('openai'),
    endpoint: z.literal('https://api.openai.com/v1/responses'),
    apiKeyEnvVar: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
    requestTimeoutMs: z.int().min(1000).max(120_000),
    pricingVersion: z.string().min(1),
    roles: z.strictObject({
      'research-scout': roleModelSchema,
      'fact-checker': roleModelSchema,
      // Phase 3 roles: optional so a daily-only configuration stays valid.
      'research-analyst': roleModelSchema.optional(),
      'critical-reviewer': roleModelSchema.optional(),
      'technical-educator': roleModelSchema.optional(),
      // Phase 4 role.
      'trend-analyst': roleModelSchema.optional(),
      // Phase 5 role.
      'lab-designer': roleModelSchema.optional(),
    }),
    /** Optional per-workflow overrides, e.g. a stronger model for the deep dive only. */
    workflowRoles: z.strictObject({
      'daily-pulse': z.partialRecord(ROLE_IDS, roleModelSchema).optional(),
      'wednesday-deep-dive': z.partialRecord(ROLE_IDS, roleModelSchema).optional(),
      'weekly-intelligence': z.partialRecord(ROLE_IDS, roleModelSchema).optional(),
      'sunday-lab': z.partialRecord(ROLE_IDS, roleModelSchema).optional(),
    }).optional(),
    pricing: z.record(
      z.string().min(1),
      z.strictObject({
        inputMicrosPerMillionTokens: z.int().min(0),
        cachedInputMicrosPerMillionTokens: z.int().min(0).nullable(),
        outputMicrosPerMillionTokens: z.int().min(0),
        sourceUrl: z.url({ protocol: /^https$/ }),
        verifiedAt: z.iso.date(),
      }),
    ),
  })
  .superRefine((file, ctx) => {
    const all: [string, { model: string | null }][] = [
      ...Object.entries(file.roles),
      ...Object.entries(file.workflowRoles ?? {}).flatMap(([wf, roles]) => Object.entries(roles).map(([r, c]): [string, { model: string | null }] => [`${wf}/${r}`, c])),
    ];
    for (const [role, cfg] of all) {
      if (cfg.model !== null && !(cfg.model in file.pricing)) {
        ctx.addIssue({ code: 'custom', message: `role ${role} uses model ${cfg.model} without a pricing entry` });
      }
    }
  });
export type ModelsFile = z.infer<typeof modelsFileSchema>;
export type ModelPricing = ModelsFile['pricing'][string];
export type RoleId = keyof Settings['roles'];

const timeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const schedulesFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  timezone: z.string().min(1),
  /** ARCHITECTURE: default last missed slot only, no unbounded backlog. `none` runs a slot only while it is fresh. */
  catchUp: z.enum(['last-missed-slot', 'none']),
  runner: z.strictObject({
    /** Seconds between scheduler ticks in the long-running mode. */
    tickSeconds: z.int().min(15).max(3600),
    /** With catchUp `none`, a slot is run only within this many minutes of its time. */
    freshMinutes: z.int().min(1).max(720),
    /** Attempts per slot (first run plus retries of a failed or cancelled run). */
    maxAttempts: z.int().min(1).max(3),
    retryAfterMinutes: z.int().min(5).max(720),
    /** Single-scheduler lock: expires unless renewed (heartbeat) within this time. */
    lockSeconds: z.int().min(60).max(3600),
  }),
  workflows: z.strictObject({
    'daily-pulse': z.strictObject({ enabled: z.boolean(), days: z.literal('every-day'), time: timeSchema }),
    'wednesday-deep-dive': z.strictObject({ enabled: z.boolean(), days: z.literal('wednesday'), time: timeSchema }),
    'weekly-intelligence': z.strictObject({ enabled: z.boolean(), days: z.literal('saturday'), time: timeSchema }),
    'sunday-lab': z.strictObject({ enabled: z.boolean(), days: z.literal('sunday'), time: timeSchema }),
  }),
});
export type SchedulesFile = z.infer<typeof schedulesFileSchema>;

/**
 * config/curriculum.json: the ordered Claude Code lessons, easiest first (docs/SUNDAY_CLAUDE_CODE.md).
 * Code picks the lesson; each names 1-3 documentation pages by path, checked against the index.
 */
const docPathSchema = z.string().regex(/^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*){0,2}$/);
export const curriculumFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  levels: z.array(z.strictObject({ level: z.int().min(1).max(20), title: z.string().min(1).max(60) })).min(1),
  lessons: z.array(z.strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,59}$/),
    level: z.int().min(1).max(20),
    title: z.string().min(1).max(80),
    pages: z.array(docPathSchema).min(1).max(3),
  })).min(1).max(200),
}).superRefine((c, ctx) => {
  const levels = new Set(c.levels.map((l) => l.level));
  const ids = new Set<string>();
  let last = 0;
  c.lessons.forEach((l, i) => {
    if (ids.has(l.id)) ctx.addIssue({ code: 'custom', path: ['lessons', i, 'id'], message: `duplicate lesson id ${l.id}` });
    ids.add(l.id);
    if (!levels.has(l.level)) ctx.addIssue({ code: 'custom', path: ['lessons', i, 'level'], message: `unknown level ${String(l.level)}` });
    if (l.level < last) ctx.addIssue({ code: 'custom', path: ['lessons', i, 'level'], message: 'lessons must be ordered from easy to advanced (non-decreasing level)' });
    last = l.level;
    if (new Set(l.pages).size !== l.pages.length) ctx.addIssue({ code: 'custom', path: ['lessons', i, 'pages'], message: 'a page is listed twice' });
  });
});
export type CurriculumFile = z.infer<typeof curriculumFileSchema>;
export type CurriculumLesson = CurriculumFile['lessons'][number];

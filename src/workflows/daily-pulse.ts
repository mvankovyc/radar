import { factCheckerRole, type ClaimKind, type FactCheckInput } from '../agents/fact-checker.ts';
import { invokeRole, loadPrompt, modelFor, type ModelChoice, type RoleContext } from '../agents/runner.ts';
import { SCOUT_RUBRIC, scoutBriefRole, scoutScoreRole, type ScoutCandidate } from '../agents/scout.ts';
import { BudgetLedger, estimateTokens, maxCostMicros, type BudgetHold, type RunBudget } from '../budget/ledger.ts';
import type { AppConfig } from '../config/load.ts';
import { transaction, type Db } from '../database/db.ts';
import { PulseRepository, type CandidateRow, type EvidenceRow, type StoredScore } from '../database/pulse-repository.ts';
import type { LlmClient } from '../llm/types.ts';
import type { Logger } from '../observability/logger.ts';
import { dailyReportSchema, DAILY_REPORT_SCHEMA_VERSION, reportIntegrityErrors, type DailyReport, type ReportClaim, type ReportItem } from '../reporting/daily-report.ts';
import { bodyWordCount, renderDailyMarkdown } from '../reporting/markdown.ts';
import { reportPaths, writeReportFiles } from '../reporting/write.ts';
import type { RoleId } from '../schemas/config.ts';
import type { Slot } from '../scheduling/slots.ts';
import type { CollectSummary, SourceCoverage } from '../services/collect.ts';
import { truncate } from '../services/normalize.ts';
import { briefCacheKey, prepareScoutCandidate, storedFromScoutItem } from '../services/scout-input.ts';
import { band, computeScore, scoreConfidence, type Components } from '../services/scoring.ts';
import { deterministicClaimCheck } from '../services/verification.ts';
import type { IdGenerator } from '../util/hash.ts';

/**
 * Daily Pulse (ARCHITECTURE "Daily Pulse"): collect -> deterministic candidate selection ->
 * Scout scores (compact batches, cached per version) -> code totals and shortlist -> Scout briefs
 * for the shortlist (one call, cached) -> code selection -> deterministic and
 * semantic claim verification -> code-rendered report -> atomic publication.
 */

export type PulseRunStatus = 'success' | 'partial' | 'failed' | 'skipped' | 'budget_exceeded' | 'cancelled';

export interface DailyPulseDeps {
  db: Db;
  config: AppConfig;
  llm: LlmClient;
  models: Partial<Record<RoleId, ModelChoice>>;
  ids: IdGenerator;
  now: () => Date;
  logger: Logger;
  /** Runs (or skips) collection; returns its summary or null when collection was skipped. */
  collect: (signal: AbortSignal) => Promise<CollectSummary | null>;
  reportsDir: string;
}

export interface DailyPulseOptions {
  mode: 'live' | 'fixture';
  slot: Slot;
  budget: RunBudget;
  force: boolean;
  /** No files are written (the caller rolls back the database). */
  dryRun: boolean;
  signal?: AbortSignal;
}

export interface DailyPulseResult {
  runId: string;
  status: PulseRunStatus;
  reason: string | null;
  report: DailyReport | null;
  markdown: string | null;
  paths: { json: string; markdown: string } | null;
}

/** Upper bound on the abstract text given to the brief call (arXiv abstracts are far shorter). */
const BRIEF_ABSTRACT_CHARS = 4000;

const PRIORITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

interface Scored {
  candidate: CandidateRow;
  evidence: EvidenceRow;
  score: StoredScore;
  total: number | null;
  rankable: boolean;
  confidence: 'high' | 'medium' | 'low';
  topics: string[];
  /** Stage-1 input and cache key, reused by the brief stage. */
  input: Omit<ScoutCandidate, 'id'>;
  cacheKey: string;
}

/**
 * Whether a source's run could have lost posts, which makes the article list possibly incomplete.
 * A "degraded" health caused only by category monitoring (new feed tags, every entry accepted)
 * loses nothing; failures, broken structure, truncation and unparsed units can.
 */
export function mayHaveMissedPosts(c: Pick<SourceCoverage, 'status' | 'health'>): boolean {
  if (c.status === 'skipped') return false;
  if (c.status !== 'ok' || c.health === null) return true;
  const { status, metrics } = c.health;
  return status === 'structure_changed' || status === 'fetch_failed' || status === 'blocked' || metrics.truncated || metrics.unitsParsed < metrics.unitsFound;
}

export async function runDailyPulse(deps: DailyPulseDeps, opts: DailyPulseOptions): Promise<DailyPulseResult> {
  const { db, config } = deps;
  const settings = config.settings;
  const repo = new PulseRepository(db);
  const runId = deps.ids('run');
  const startedAt = deps.now().toISOString();
  const log = deps.logger.child({ runId, workflow: 'daily-pulse', slot: opts.slot.at });
  const deadline = AbortSignal.timeout(settings.budget.workflows['daily-pulse'].deadlineSeconds * 1000);
  const signal = opts.signal === undefined ? deadline : AbortSignal.any([opts.signal, deadline]);
  const warnings: string[] = [];

  db.prepare(`INSERT INTO workflow_runs (id, workflow_id, mode, config_version, started_at, status) VALUES (?, 'daily-pulse', ?, ?, ?, 'running')`)
    .run(runId, opts.mode, config.configVersion, startedAt);
  const finish = (status: PulseRunStatus, reason: string | null, extra: Partial<DailyPulseResult> = {}): DailyPulseResult => {
    db.prepare('UPDATE workflow_runs SET status = ?, finished_at = ?, summary_json = ?, error = ? WHERE id = ?')
      .run(status, deps.now().toISOString(), JSON.stringify({ slot: opts.slot, reportId: extra.report?.reportId ?? null, status: extra.report?.status ?? null }), reason, runId);
    return { runId, status, reason, report: null, markdown: null, paths: null, ...extra };
  };

  // Idempotency: one published report per slot unless a new revision is explicitly forced.
  const existing = repo.existingReport(opts.slot.at);
  // A slot whose sources all failed may be retried without --force (as a new revision).
  if (existing !== null && existing.status !== 'operational_status' && !opts.force) {
    return finish('skipped', `report ${existing.id} (revision ${String(existing.revision)}, ${existing.status}) already exists for this slot; use --force for a new revision`);
  }
  const holder = runId;
  const nowIso = deps.now().toISOString();
  if (!repo.acquireLease(opts.slot.at, holder, nowIso, new Date(deps.now().getTime() + settings.dailyPulse.leaseSeconds * 1000).toISOString())) {
    return finish('skipped', 'another daily-pulse run holds the lease for this slot');
  }

  try {
    // 1. Collection (bounded parallelism, health and coverage recorded by the collector).
    const collection = await deps.collect(signal);
    const coverage = (collection?.coverage ?? []).map((c) => ({ sourceId: c.sourceId, status: c.status, health: c.health?.status ?? null, newItems: c.newItems, reason: c.reason }));
    const ran = coverage.filter((c) => c.status !== 'skipped');
    const sourceProblems = ran.filter((c) => c.status !== 'ok' || (c.health !== null && !['healthy', 'empty', 'not_modified'].includes(c.health)));
    const allFailed = collection !== null && ran.length > 0 && ran.every((c) => c.status === 'failed');
    if (collection === null) warnings.push('collection skipped for this run (--no-collect); candidates come from earlier collections');
    for (const p of sourceProblems) warnings.push(`source ${p.sourceId}: ${p.status}${p.health === null ? '' : `/${p.health}`}${p.reason === null ? '' : ` (${truncate(p.reason, 160)})`}`);

    // 2. Deterministic candidates: unpublished, prefiltered, discovered since the previous slot.
    const until = deps.now().toISOString() > opts.slot.at ? deps.now().toISOString() : opts.slot.at;
    const all = allFailed ? [] : repo.candidates(opts.slot.previous, until, !settings.dailyPulse.rankArticles);

    // 2b. New posts from blog/vendor sources: a complete, unranked list with links (no model calls).
    const sourceName = new Map(config.sources.map((s) => [s.id, s.name]));
    const articleSources = new Set(config.sources.filter((s) => s.adapter === 'rss' || s.adapter === 'html').map((s) => s.id));
    const isoDate = (v: string | null): string | null => (v !== null && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
    const newArticles = (allFailed ? [] : repo.newArticles(opts.slot.previous, until)).filter((a) => /^https?:\/\//.test(a.url) && a.title.trim() !== '');
    const listed = newArticles.slice(0, settings.dailyPulse.maxListedArticles);
    const articles: DailyReport['articles'] = {
      entries: listed.map((a) => {
        const [first = 'unknown', ...rest] = a.sourceIds;
        return { itemId: a.itemId, type: a.type, title: a.title, url: a.url, sourceId: first, sourceName: sourceName.get(first) ?? first, alsoSeenOn: rest, publishedAt: isoDate(a.publishedAt), discoveredAt: isoDate(a.discoveredAt) ?? until };
      }),
      omitted: newArticles.length - listed.length,
      incompleteSources: (collection?.coverage ?? []).filter((c) => articleSources.has(c.sourceId) && mayHaveMissedPosts(c)).map((c) => c.sourceId),
    };
    const cap = settings.prefilter.dailyCandidateCap;
    const pool = all.slice(0, cap);
    const counts = { considered: all.length, overCap: all.length - pool.length, scored: 0, cacheHits: 0, unrankable: 0, notScoredBudget: 0, belowThreshold: 0, withheldAfterVerification: 0, trimmedForLength: 0 };
    if (counts.overCap > 0) warnings.push(`${String(counts.overCap)} candidates beyond the daily cap of ${String(cap)} were not ranked`);

    const ledger = new BudgetLedger({ db, config: settings.budget, timeZone: settings.timezone, now: deps.now, ids: deps.ids });
    const roleCtx: RoleContext = {
      db, runId, llm: deps.llm, ledger, budget: opts.budget,
      model: (r) => modelFor(deps.models, r),
      maxOutputTokens: (r) => settings.roles[r].maxOutputTokensPerCall,
      maxRepairs: settings.budget.maxSchemaRepairsPerInvocation,
      ids: deps.ids, now: deps.now, logger: log, signal,
    };

    // Verification allocation is reserved first: ranking may never consume it.
    const fcPrompt = loadPrompt(factCheckerRole.promptFile);
    const fcModel = modelFor(deps.models, 'fact-checker');
    const fcOutput = settings.roles['fact-checker'].maxOutputTokensPerCall;
    const fcInputEstimate = estimateTokens(fcPrompt.text) + settings.dailyPulse.maxItems * estimateTokens('x'.repeat(settings.prefilter.maxAbstractChars + 3 * 450 + 400));
    const verificationHold: BudgetHold = { requests: 1, inputTokens: fcInputEstimate, outputTokens: fcOutput, costMicros: maxCostMicros(fcModel.pricing, fcInputEstimate, fcOutput) };

    // The brief call is planned too: score batches may not consume its allocation either.
    const briefPrompt = loadPrompt(scoutBriefRole.promptFile);
    const briefOutput = settings.dailyPulse.scoutBriefMaxOutputTokens;
    const scoutModel = modelFor(deps.models, 'research-scout');
    // Upper bound from the longest abstract actually in the pool (any of them may be shortlisted).
    const longestAbstract = Math.min(BRIEF_ABSTRACT_CHARS * 3, Math.max(0, ...pool.map((c) => Buffer.byteLength(c.abstract ?? '', 'utf8'))));
    const briefInputEstimate = estimateTokens(briefPrompt.text) + settings.dailyPulse.briefCandidates * estimateTokens('x'.repeat(longestAbstract + 700));
    const rankingHold: BudgetHold = {
      requests: verificationHold.requests + 1,
      inputTokens: verificationHold.inputTokens + briefInputEstimate,
      outputTokens: verificationHold.outputTokens + briefOutput,
      costMicros: verificationHold.costMicros + maxCostMicros(scoutModel.pricing, briefInputEstimate, briefOutput),
    };
    const briefCtx: RoleContext = { ...roleCtx, maxOutputTokens: (r) => (r === 'research-scout' ? briefOutput : roleCtx.maxOutputTokens(r)) };

    // 3a. Scout scores: cached scores first, then bounded compact batches within the remaining budget.
    const scoutPrompt = loadPrompt(scoutScoreRole.promptFile);
    const taxonomy = config.topics.topics.map((t) => ({ id: t.id, priority: t.priority }));
    const priorityOf = new Map(config.topics.topics.map((t) => [t.id, t.priority]));
    const scored: Scored[] = [];
    const pending: { candidate: CandidateRow; evidence: EvidenceRow; input: Omit<ScoutCandidate, 'id'>; cacheKey: string; community: number | null }[] = [];
    let briefCacheHits = 0;
    let briefsFailed = false;
    let scoutCalls = 0;
    let budgetStopped = false;

    for (const candidate of pool) {
      const { evidence, input, cacheKey, community } = prepareScoutCandidate(repo, candidate, settings, scoutPrompt.hash, scoutModel.model);
      const cached = repo.cachedScore(candidate.versionId, cacheKey);
      if (cached !== null) {
        counts.cacheHits++;
        // A brief from another brief prompt/model is not reused; the score still is.
        const valid = cached.briefCacheKey === briefCacheKey(briefPrompt.hash, scoutModel.model, cacheKey);
        const score = valid ? cached : { ...cached, brief: null, briefCacheKey: null };
        scored.push(toScored(candidate, evidence, score, community, input.abstract !== null, input, cacheKey));
      } else pending.push({ candidate, evidence, input, cacheKey, community });
    }

    let batchSize = settings.dailyPulse.scoutBatchSize;
    let offset = 0;
    while (offset < pending.length && scoutCalls < settings.dailyPulse.maxScoutBatches) {
      if (signal.aborted) throw new Error('deadline reached');
      const batch = pending.slice(offset, offset + batchSize);
      const input = { taxonomy, rubric: SCOUT_RUBRIC, candidates: batch.map((b, i) => ({ id: `c${String(i + 1)}`, ...b.input })) };
      const result = await invokeRole(scoutScoreRole, input, roleCtx, rankingHold);
      if (result.status === 'budget_exceeded') {
        // Shrink the batch to fit the remaining budget; stop below 3 candidates.
        if (batchSize > 3) {
          batchSize = Math.max(3, Math.floor(batchSize / 2));
          continue;
        }
        budgetStopped = true;
        warnings.push(`Scout stopped by budget: ${result.errors[0] ?? ''}`);
        break;
      }
      scoutCalls++;
      if (result.data === null && batch.length > 3 && result.errors.some((e) => e.includes('incomplete: max_output_tokens'))) {
        // Output did not fit the per-call token limit: retry the same candidates in a smaller batch.
        batchSize = Math.max(3, Math.floor(batch.length / 2));
        warnings.push(`Scout output for ${String(batch.length)} candidates exceeded the output token limit; retrying with batches of ${String(batchSize)}`);
        continue;
      }
      offset += batch.length;
      if (result.data === null) {
        warnings.push(`Scout batch of ${String(batch.length)} produced no valid output (${result.status}): ${truncate(result.errors.join('; '), 200)}`);
        continue;
      }
      const byId = new Map(result.data.items.map((it) => [it.id, it]));
      batch.forEach((b, i) => {
        const item = byId.get(`c${String(i + 1)}`);
        if (item === undefined) return;
        const stored = storedFromScoutItem(item);
        const s = toScored(b.candidate, b.evidence, stored, b.community, b.input.abstract !== null, b.input, b.cacheKey);
        repo.saveScore(b.candidate.versionId, b.cacheKey, settings.scoring.version, stored, b.community, s.total, s.rankable, result.agentRunIds.at(-1) ?? null, deps.now().toISOString());
        scored.push(s);
      });
    }
    counts.notScoredBudget = pending.length - offset;
    if (counts.notScoredBudget > 0 && !budgetStopped) warnings.push(`${String(counts.notScoredBudget)} candidates not scored: Scout batch limit ${String(settings.dailyPulse.maxScoutBatches)} reached`);
    counts.scored = scored.length;
    counts.unrankable = scored.filter((s) => !s.rankable).length;

    // 3b. Code shortlist with stable tie-breaks (total, topic priority, recency, version id), then
    // one Scout brief call for the shortlisted candidates that have no valid cached brief.
    const threshold = settings.scoring.thresholds.daily;
    const bestPriority = (s: Scored): number => Math.min(4, ...s.topics.map((t) => PRIORITY_RANK[priorityOf.get(t) ?? 'low'] ?? 4));
    const recency = (s: Scored): string => s.candidate.versionDate ?? s.candidate.publishedAt ?? '';
    const byRank = (a: Scored, b: Scored): number => (b.total ?? 0) - (a.total ?? 0) || bestPriority(a) - bestPriority(b) || recency(b).localeCompare(recency(a)) || a.candidate.versionId.localeCompare(b.candidate.versionId);
    const qualifies = (s: Scored): boolean => s.rankable && s.total !== null && s.total >= threshold && (s.score.disposition === 'daily' || s.score.disposition === 'deep_dive_candidate');
    const shortlist = scored.filter(qualifies).sort(byRank).slice(0, settings.dailyPulse.briefCandidates);
    const needBrief = shortlist.filter((s) => s.score.briefCacheKey === null);
    briefCacheHits = shortlist.length - needBrief.length;
    if (needBrief.length > 0) {
      if (signal.aborted) throw new Error('deadline reached');
      // Briefs are written from the same abstract the Fact Checker verifies against (score batches
      // see a shorter cut; a caveat about that cut was unverifiable, live finding 2026-12-25).
      const briefInput = { candidates: needBrief.map((s, i) => {
        const full = s.candidate.abstract === null ? null : truncate(s.candidate.abstract, BRIEF_ABSTRACT_CHARS);
        return { id: `c${String(i + 1)}`, ...s.input, abstract: full, abstractTruncated: s.candidate.abstract !== null && full !== s.candidate.abstract, topics: s.topics, disposition: s.score.disposition };
      }) };
      const result = await invokeRole(scoutBriefRole, briefInput, briefCtx, verificationHold);
      if (result.data === null) {
        briefsFailed = true;
        warnings.push(`Scout briefs unavailable (${result.status}) for ${String(needBrief.length)} shortlisted candidate(s): ${truncate(result.errors.join('; '), 200)}`);
      } else {
        const byId = new Map(result.data.items.map((it) => [it.id, it]));
        needBrief.forEach((s, i) => {
          const item = byId.get(`c${String(i + 1)}`);
          if (item === undefined) return;
          const key = briefCacheKey(briefPrompt.hash, scoutModel.model, s.cacheKey);
          s.score = { ...s.score, rationale: item.rationale, brief: item.brief, missingEvidence: item.missingEvidence, briefCacheKey: key };
          repo.saveBrief(s.candidate.versionId, s.cacheKey, key, item);
        });
      }
    }

    // 4. Code selection: shortlisted candidates with a brief, in rank order.
    const eligible = shortlist.filter((s) => s.score.brief !== null);
    counts.belowThreshold = scored.filter((s) => s.rankable && !qualifies(s)).length;
    const selected = eligible.slice(0, settings.dailyPulse.maxItems);

    // 5. Verification: deterministic checks, then one batched Fact Checker call.
    interface DraftClaim { id: string; s: Scored; field: ReportClaim['field']; text: string; kind: ClaimKind; evidenceIds: string[]; check: string; status: ReportClaim['verification']; explanation: string | null }
    const drafts: DraftClaim[] = [];
    for (const s of selected) {
      const brief = s.score.brief;
      if (brief === null) continue;
      const evidenceMap = new Map([[s.evidence.id, s.evidence.excerpt]]);
      const fields: [ReportClaim['field'], string, ClaimKind][] = [
        ['contribution', brief.contribution, /\d/.test(brief.contribution) ? 'author_reported_result' : 'source_fact'],
        ['engineeringRelevance', brief.engineeringRelevance, 'interpretation'],
        ['caveat', brief.caveat, 'interpretation'],
      ];
      for (const [field, text, kind] of fields) {
        const check = deterministicClaimCheck({ text, evidenceIds: brief.evidenceIds }, evidenceMap);
        drafts.push({ id: deps.ids('claim'), s, field, text, kind, evidenceIds: brief.evidenceIds, check, status: check === 'ok' ? 'pending' : 'contradicted', explanation: check === 'ok' ? null : `deterministic check: ${check}` });
      }
    }
    const toCheck = drafts.filter((d) => d.check === 'ok');
    let verificationRan = false;
    if (toCheck.length > 0) {
      const evidenceById = new Map(selected.map((s) => [s.evidence.id, s]));
      // Short per-call aliases (k1, e1) instead of stored ids: echoed ids cost output tokens.
      const evidenceIds = [...new Set(toCheck.flatMap((d) => d.evidenceIds))];
      const evAlias = new Map(evidenceIds.map((id, i) => [id, `e${String(i + 1)}`]));
      const evReal = new Map(evidenceIds.map((id, i) => [`e${String(i + 1)}`, id]));
      const fcInput: FactCheckInput = {
        claims: toCheck.map((d, i) => ({ claimId: `k${String(i + 1)}`, text: d.text, kind: d.kind, evidenceIds: d.evidenceIds.map((id) => evAlias.get(id) ?? id) })),
        evidence: evidenceIds.map((id) => {
          const s = evidenceById.get(id);
          return { evidenceId: evAlias.get(id) ?? id, itemTitle: s?.candidate.title ?? '', access: s?.evidence.access ?? 'metadata_only', excerpt: s?.evidence.excerpt ?? '' };
        }),
      };
      const fc = await invokeRole(factCheckerRole, fcInput, roleCtx);
      if (fc.data !== null) {
        verificationRan = true;
        const byClaim = new Map(fc.data.assessments.map((a) => [a.claimId, a]));
        toCheck.forEach((d, i) => {
          const a = byClaim.get(`k${String(i + 1)}`);
          if (a === undefined) return;
          d.status = a.status;
          d.explanation = a.explanation;
          // Validation guarantees the aliases are the claim's own; map back to stored ids.
          const used = a.evidenceIds.map((e) => evReal.get(e)).filter((e): e is string => e !== undefined);
          d.evidenceIds = used.length > 0 ? used : d.evidenceIds;
        });
      } else warnings.push(`verification unavailable (${fc.status}): ${truncate(fc.errors.join('; '), 200)}; unverified summaries withheld`);
    }

    // 6. Assemble report items from approved claims only.
    // Normal publication lag (e.g. arXiv announcements) within the collection overlap is not "late".
    const lateBefore = new Date(Date.parse(opts.slot.previous) - settings.collection.overlapHours * 3_600_000).toISOString();
    const publishable = (d: DraftClaim): boolean => d.status === 'supported' || (d.status === 'not_applicable' && d.kind === 'interpretation');
    const items: ReportItem[] = [];
    const claims: ReportClaim[] = [];
    const sources: DailyReport['sources'] = [];
    for (const s of selected) {
      const mine = drafts.filter((d) => d.s === s);
      const contribution = mine.find((d) => d.field === 'contribution');
      if (verificationRan && (contribution === undefined || !publishable(contribution))) {
        counts.withheldAfterVerification++;
        continue;
      }
      const approved = verificationRan ? mine.filter(publishable) : [];
      const c = s.candidate;
      const dated = c.versionDate ?? c.publishedAt;
      const caveats = [
        s.evidence.access === 'abstract_only' ? 'Assessed from the abstract only.' : 'Assessed from metadata only; no abstract was available.',
        ...(c.type === 'paper' && c.reviewStatus === 'unknown' && c.arxivId !== null ? ['arXiv preprint; peer-review status not verified.'] : []),
        ...(c.type === 'research_post' ? ['Vendor publication; results are reported by the publisher.'] : []),
        ...(dated !== null && dated < lateBefore ? [`Late discovery: dated ${dated.slice(0, 10)}, well before this window.`] : []),
      ];
      const position = items.length + 1;
      items.push({
        position, itemId: c.itemId, versionId: c.versionId, title: c.title, type: c.type, url: c.canonicalUrl,
        label: c.previouslyPublished ? 'updated' : 'new', late: caveats.some((x) => x.startsWith('Late discovery')),
        publishedAt: c.publishedAt, versionDate: c.versionDate, discoveredAt: c.discoveredAt,
        sourceIds: repo.sightings(c.versionId).map((x) => x.sourceId), topics: s.topics,
        score: { total: s.total ?? 0, confidence: s.confidence, deepDiveCandidate: band(s.total, settings.scoring.thresholds) === 'deep_dive_candidate' },
        claimIds: approved.map((d) => d.id), caveats,
        summaryWithheld: verificationRan ? null : 'verification could not run within budget, so the generated summary is not shown',
      });
      for (const d of approved) claims.push({ claimId: d.id, itemId: c.itemId, field: d.field, text: d.text, kind: d.kind, verification: d.status, evidenceIds: d.evidenceIds });
      sources.push({ evidenceId: s.evidence.id, itemId: c.itemId, title: c.title, url: c.canonicalUrl, access: s.evidence.access, retrievedAt: s.evidence.retrievedAt });
    }
    for (const d of drafts) {
      repo.saveClaim({ id: d.id, runId, versionId: d.s.candidate.versionId, field: d.field, text: d.text, kind: d.kind, evidenceIds: d.evidenceIds, deterministicCheck: d.check, status: d.status, explanation: d.explanation, published: claims.some((c) => c.claimId === d.id), at: deps.now().toISOString() });
    }

    // 7. Build, validate and render; trim lowest-ranked items to respect the word limit.
    const revision = existing === null ? 1 : existing.revision + 1;
    const reportId = deps.ids('report');
    const build = (): DailyReport => {
      const run = ledger.runUsage(runId);
      const month = ledger.monthUsage();
      // "No significant updates" only when the run was complete; any gap makes the report partial.
      const incomplete = sourceProblems.length > 0 || budgetStopped || briefsFailed || counts.notScoredBudget > 0 || counts.withheldAfterVerification > 0 || (selected.length > 0 && !verificationRan);
      const status: DailyReport['status'] = allFailed ? 'operational_status' : incomplete ? 'partial' : items.length === 0 ? 'no_significant_updates' : 'published';
      return dailyReportSchema.parse({
        schemaVersion: DAILY_REPORT_SCHEMA_VERSION, reportId, workflowId: 'daily-pulse', runId, revision, generatedAt: deps.now().toISOString(),
        slotDate: opts.slot.date, windowStart: opts.slot.previous, windowEnd: opts.slot.at, timezone: settings.timezone, status,
        llm: { provider: deps.llm.provider, synthetic: deps.llm.synthetic, models: { 'research-scout': scoutModel.model, 'fact-checker': fcModel.model } },
        coverage, articles, items, claims, sources,
        sections: [{ id: 'items', title: 'Items' }, { id: 'articles', title: 'New articles on watched sources' }, { id: 'coverage', title: 'Source coverage' }, { id: 'run', title: 'Run details' }],
        candidates: counts, warnings,
        usageSummary: {
          paidCalls: run.requests, cacheHits: counts.cacheHits + briefCacheHits, committedCostMicros: run.committedCostMicros, actualCostMicros: run.actualCostMicros,
          inputTokens: run.inputTokens, outputTokens: run.outputTokens, uncertainReservations: run.uncertain, monthToDateCommittedMicros: month.committedCostMicros,
          pricing: deps.llm.synthetic ? 'synthetic' : 'configured',
        },
      });
    };
    let report = build();
    let markdown = renderDailyMarkdown(report);
    while (bodyWordCount(markdown) > settings.dailyPulse.maxWords && items.length > 0) {
      const dropped = items.pop();
      if (dropped !== undefined) {
        for (let i = claims.length - 1; i >= 0; i--) if (claims[i]?.itemId === dropped.itemId) claims.splice(i, 1);
        for (let i = sources.length - 1; i >= 0; i--) if (sources[i]?.itemId === dropped.itemId) sources.splice(i, 1);
      }
      counts.trimmedForLength++;
      report = build();
      markdown = renderDailyMarkdown(report);
    }
    const integrity = reportIntegrityErrors(report);
    if (integrity.length > 0) throw new Error(`report failed integrity checks: ${integrity.join('; ')}`);

    // 8. Publish atomically: files via temp+rename inside the DB transaction that marks items.
    const paths = opts.dryRun ? null : reportPaths(deps.reportsDir, 'daily', opts.slot.date, revision);
    transaction(db, () => {
      repo.insertReport({ id: reportId, slot: opts.slot.at, revision, runId, configVersion: config.configVersion, status: report.status, windowStart: opts.slot.previous, windowEnd: opts.slot.at, jsonPath: paths?.json ?? null, markdownPath: paths?.markdown ?? null, at: report.generatedAt });
      for (const item of report.items) repo.insertReportItem(reportId, item.versionId, item.itemId, item.position, item.label);
      if (paths !== null) writeReportFiles(paths, `${JSON.stringify(report, null, 2)}\n`, markdown);
    });
    const runStatus: PulseRunStatus = report.status === 'operational_status' ? 'failed'
      : budgetStopped && counts.scored === 0 ? 'budget_exceeded'
        : report.status === 'partial' ? 'partial' : 'success';
    log.info('daily pulse finished', { status: runStatus, reportStatus: report.status, items: report.items.length, paidCalls: report.usageSummary.paidCalls });
    return finish(runStatus, null, { report, markdown, paths });
  } catch (error) {
    const cancelled = signal.aborted;
    const message = error instanceof Error ? error.message : String(error);
    log.error('daily pulse failed', { error: message });
    return finish(cancelled ? 'cancelled' : 'failed', cancelled ? `deadline or cancellation: ${message}` : message);
  } finally {
    repo.releaseLease(opts.slot.at, holder);
  }

  function toScored(candidate: CandidateRow, evidence: EvidenceRow, score: StoredScore, community: number | null, abstractAvailable: boolean, input: Omit<ScoutCandidate, 'id'>, cacheKey: string): Scored {
    const components: Components = { relevance: score.relevance, novelty: score.novelty, applicability: score.applicability, evidence: score.evidence, reproducibility: score.reproducibility, community };
    const result = computeScore(components, settings.scoring);
    const conf = score.confidence === 'high' || score.confidence === 'medium' ? score.confidence : 'low';
    return { candidate, evidence, score, total: result.total, rankable: result.rankable, confidence: scoreConfidence(conf, components, abstractAvailable), topics: score.topics, input, cacheKey };
  }
}

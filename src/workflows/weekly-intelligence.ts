import { factCheckerRole, type ClaimKind, type FactCheckInput } from '../agents/fact-checker.ts';
import { invokeRole, loadPrompt, modelFor, type ModelChoice, type RoleContext, type RoleDefinition } from '../agents/runner.ts';
import { SCOUT_RUBRIC, scoutScoreRole } from '../agents/scout.ts';
import { TREND_RUBRIC, trendAnalystRole, type TrendAnalystOutput, type TrendItem } from '../agents/trend-analyst.ts';
import { BudgetLedger, estimateTokens, maxCostMicros, type BudgetHold, type RunBudget } from '../budget/ledger.ts';
import type { AppConfig } from '../config/load.ts';
import { transaction, type Db } from '../database/db.ts';
import { PulseRepository, type EvidenceRow } from '../database/pulse-repository.ts';
import { WeeklyRepository, type EvidenceCandidate } from '../database/weekly-repository.ts';
import type { LlmClient } from '../llm/types.ts';
import type { Logger } from '../observability/logger.ts';
import { renderWeeklyMarkdown, weeklyWordCount } from '../reporting/weekly-markdown.ts';
import {
  WEEKLY_REPORT_SCHEMA_VERSION, WEEKLY_SECTIONS, weeklyIntegrityErrors, weeklyReportSchema,
  type WeeklyClaim, type WeeklyItem, type WeeklyReport, type WeeklyTheme,
} from '../reporting/weekly-report.ts';
import { reportPaths, writeReportFiles } from '../reporting/write.ts';
import type { RoleId } from '../schemas/config.ts';
import { localDate, type Slot } from '../scheduling/slots.ts';
import type { CollectSummary } from '../services/collect.ts';
import { truncate } from '../services/normalize.ts';
import { prepareScoutCandidate, storedFromScoutItem } from '../services/scout-input.ts';
import { computeScore } from '../services/scoring.ts';
import { computeSnapshot, distinctWorkCount, OFFICIAL_KINDS, type TrendSnapshot } from '../services/trend-snapshot.ts';
import { deterministicClaimCheck, numbersIn } from '../services/verification.ts';
import { factCheckCapacity } from './deep-dive.ts';
import type { IdGenerator } from '../util/hash.ts';

/**
 * Saturday Weekly Intelligence (ARCHITECTURE "Saturday Weekly Intelligence"): collect weekly-only
 * sources (if any) -> code snapshot (distinct-work counts, coverage, prior-week comparison only
 * with history) -> Scout only unscored items (at most 2 batches) -> bounded evidence set reusing
 * stored scores and verified daily / deep-dive findings -> Trend Analyst (one call) -> code gates
 * -> Fact Checker (one call) -> code-rendered report, persisted with snapshot, trends and lab
 * candidates. Normal plan: 1-4 calls of the 8 allowed.
 */

export const WEEKLY_ROLES: readonly RoleId[] = ['research-scout', 'trend-analyst', 'fact-checker'];

export type WeeklyRunStatus = 'success' | 'partial' | 'failed' | 'skipped' | 'cancelled';

export interface WeeklyDeps {
  db: Db;
  config: AppConfig;
  llm: LlmClient;
  models: Partial<Record<RoleId, ModelChoice>>;
  ids: IdGenerator;
  now: () => Date;
  logger: Logger;
  /** Collects weekly-only sources; null when there are none or collection was skipped. */
  collect: (signal: AbortSignal) => Promise<CollectSummary | null>;
  reportsDir: string;
}

export interface WeeklyOptions {
  mode: 'live' | 'fixture';
  slot: Slot;
  budget: RunBudget;
  force: boolean;
  dryRun: boolean;
  signal?: AbortSignal;
}

export interface WeeklyResult {
  runId: string;
  status: WeeklyRunStatus;
  reason: string | null;
  report: WeeklyReport | null;
  markdown: string | null;
  paths: { json: string; markdown: string } | null;
}

type Role = WeeklyClaim['role'];

interface Draft {
  id: string;
  alias: string;
  role: Role;
  themeAlias: string | null;
  kind: ClaimKind;
  text: string;
  itemRefs: string[];
  stance: 'supports' | 'contradicts' | null;
  check: string;
  status: WeeklyClaim['verification'];
  explanation: string | null;
}

interface EvidenceItem {
  ref: string;
  candidate: EvidenceCandidate;
  evidence: EvidenceRow;
  excerpt: string;
  topics: string[];
  official: boolean;
  role: TrendItem['role'];
  findings: string[];
  coveredIn: { workflowId: string; slot: string }[];
}

/** Adoption, popularity or deprecation wording: allowed only inside verified observations. */
const ADOPTION_RE = /\b(widely (?:adopted|used|deployed)|industry[- ]standard|de facto|mainstream|adoption|adopted by|deprecat\w*|sunset\w*|abandon\w*|obsolete|replaced by|end of life)\b/i;
/** Deprecation / retirement wording: as a fact, only from a first-party source (never commentary or rumor). */
const DEPRECATION_RE = /\b(deprecat\w*|sunset\w*|retir(?:e|ed|es|ing)|end of life|discontinu\w*|going away|replaced by|no longer supported)\b/i;
/** Change-over-time wording: needs a prior-week baseline. */
const CHANGE_RE = /\b(grow\w*|rising|rise|increas\w*|decreas\w*|declin\w*|accelerat\w*|surg\w*|more than last week|fewer than last week|this week than)\b/i;
const INTERPRETIVE = new Set<ClaimKind>(['interpretation', 'recommendation', 'hypothesis', 'illustrative_example']);
/** At most this many statements fit one Fact Checker answer (its schema allows 30). */
const FC_SCHEMA_MAX = 30;
const VERIFY_ORDER: Role[] = ['hypothesis', 'observation', 'counterevidence', 'change', 'implication'];

const publishable = (d: Draft): boolean => d.check === 'ok' && (d.status === 'supported' || (d.status === 'not_applicable' && INTERPRETIVE.has(d.kind)));

export async function runWeeklyIntelligence(deps: WeeklyDeps, opts: WeeklyOptions): Promise<WeeklyResult> {
  const { db, config } = deps;
  const settings = config.settings;
  const wk = settings.weeklyIntelligence;
  const repo = new WeeklyRepository(db);
  const pulse = new PulseRepository(db);
  const runId = deps.ids('run');
  const log = deps.logger.child({ runId, workflow: 'weekly-intelligence', slot: opts.slot.at });
  const deadline = AbortSignal.timeout(settings.budget.workflows['weekly-intelligence'].deadlineSeconds * 1000);
  const signal = opts.signal === undefined ? deadline : AbortSignal.any([opts.signal, deadline]);
  const warnings: string[] = [];

  db.prepare(`INSERT INTO workflow_runs (id, workflow_id, mode, config_version, started_at, status) VALUES (?, 'weekly-intelligence', ?, ?, ?, 'running')`)
    .run(runId, opts.mode, config.configVersion, deps.now().toISOString());
  const finish = (status: WeeklyRunStatus, reason: string | null, extra: Partial<WeeklyResult> = {}): WeeklyResult => {
    db.prepare('UPDATE workflow_runs SET status = ?, finished_at = ?, summary_json = ?, error = ? WHERE id = ?')
      .run(status, deps.now().toISOString(), JSON.stringify({ slot: opts.slot, reportId: extra.report?.reportId ?? null, status: extra.report?.status ?? null }), reason, runId);
    return { runId, status, reason, report: null, markdown: null, paths: null, ...extra };
  };

  const existing = repo.existingReport(opts.slot.at);
  if (existing !== null && existing.status !== 'no_new_research' && !opts.force) {
    return finish('skipped', `report ${existing.id} (revision ${String(existing.revision)}, ${existing.status}) already exists for this slot; use --force for a new revision`);
  }
  const holder = runId;
  if (!repo.acquireLease(opts.slot.at, holder, deps.now().toISOString(), new Date(deps.now().getTime() + wk.leaseSeconds * 1000).toISOString())) {
    return finish('skipped', 'another weekly-intelligence run holds the lease for this slot');
  }

  try {
    // 1. Weekly-only sources (daily sources were collected by the daily runs and are reused).
    const collection = await deps.collect(signal);
    if (collection === null) warnings.push('no weekly-only source was collected in this run; the report uses records from earlier collections');
    for (const c of collection?.coverage ?? []) {
      if (c.status !== 'ok' && c.status !== 'skipped') warnings.push(`weekly source ${c.sourceId}: ${c.status}${c.reason === null ? '' : ` (${truncate(c.reason, 160)})`}`);
    }

    // 2. Code snapshot of the window (previous Saturday slot, exclusive, to this slot, inclusive).
    const window = { start: opts.slot.previous, end: opts.slot.at };
    const sourceKind = new Map(config.sources.map((s) => [s.id, s.kind]));
    const ledger = new BudgetLedger({ db, config: settings.budget, timeZone: settings.timezone, now: deps.now, ids: deps.ids });
    const roleCtx: RoleContext = {
      db, runId, llm: deps.llm, ledger, budget: opts.budget,
      model: (r) => modelFor(deps.models, r),
      maxOutputTokens: (r) => (r === 'fact-checker' ? wk.factCheckerMaxOutputTokens : settings.roles[r].maxOutputTokensPerCall),
      maxRepairs: settings.budget.maxSchemaRepairsPerInvocation,
      ids: deps.ids, now: deps.now, logger: log, signal, useCache: true,
    };
    let cacheHits = 0;
    const call = async <I, O>(def: RoleDefinition<I, O>, input: I, hold?: BudgetHold): Promise<O | null> => {
      const res = await invokeRole(def, input, roleCtx, hold);
      if (res.cacheHit === true) cacheHits++;
      if (res.data === null) warnings.push(`${def.roleId} produced no usable output (${res.status}): ${truncate(res.errors.join('; '), 200)}`);
      return res.data;
    };

    // Verification and synthesis capacity are reserved before the Scout may use the budget.
    const holdFor = (role: RoleId, inputChars: number, promptFile: string): BudgetHold => {
      const input = estimateTokens(loadPrompt(promptFile).text) + estimateTokens('x'.repeat(inputChars));
      const out = roleCtx.maxOutputTokens(role);
      return { requests: 1, inputTokens: input, outputTokens: out, costMicros: maxCostMicros(modelFor(deps.models, role).pricing, input, out) };
    };
    const maxItems = wk.evidenceItems + wk.counterexampleItems + wk.maxPosts;
    const fcHold = holdFor('fact-checker', maxItems * (wk.excerptChars + 200) + FC_SCHEMA_MAX * 450, factCheckerRole.promptFile);
    const taHold = holdFor('trend-analyst', maxItems * (wk.excerptChars + 900) + 6000, trendAnalystRole.promptFile);
    const both = (a: BudgetHold, b: BudgetHold): BudgetHold => ({ requests: a.requests + b.requests, inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens, costMicros: a.costMicros + b.costMicros });

    // 3. Scout only items no daily run has scored (same input and cache key as the Daily Pulse).
    const scoutPrompt = loadPrompt(scoutScoreRole.promptFile);
    const scoutModel = modelFor(deps.models, 'research-scout');
    const unscored = pulse.candidates(window.start, window.end, true).filter((c) => !repo.hasAnyScore(c.versionId));
    const pending = unscored.slice(0, wk.maxScoutBatches * wk.scoutBatchSize).map((c) => prepareScoutCandidate(pulse, c, settings, scoutPrompt.hash, scoutModel.model));
    const taxonomy = config.topics.topics.map((t) => ({ id: t.id, priority: t.priority }));
    let scouted = 0;
    for (let offset = 0; offset < pending.length; offset += wk.scoutBatchSize) {
      if (signal.aborted) throw new Error('deadline reached');
      const batch = pending.slice(offset, offset + wk.scoutBatchSize);
      const input = { taxonomy, rubric: SCOUT_RUBRIC, candidates: batch.map((b, i) => ({ id: `c${String(i + 1)}`, ...b.input })) };
      const result = await invokeRole(scoutScoreRole, input, roleCtx, both(taHold, fcHold));
      if (result.cacheHit === true) cacheHits++;
      if (result.data === null) {
        warnings.push(`Scout batch of ${String(batch.length)} produced no valid output (${result.status}): ${truncate(result.errors.join('; '), 200)}`);
        if (result.status === 'budget_exceeded') break;
        continue;
      }
      const byId = new Map(result.data.items.map((it) => [it.id, it]));
      batch.forEach((b, i) => {
        const item = byId.get(`c${String(i + 1)}`);
        if (item === undefined) return;
        const stored = storedFromScoutItem(item);
        const score = computeScore({ relevance: stored.relevance, novelty: stored.novelty, applicability: stored.applicability, evidence: stored.evidence, reproducibility: stored.reproducibility, community: b.community }, settings.scoring);
        pulse.saveScore(b.candidate.versionId, b.cacheKey, settings.scoring.version, stored, b.community, score.total, score.rankable, result.agentRunIds.at(-1) ?? null, deps.now().toISOString());
        scouted++;
      });
    }
    const unscoredRemaining = unscored.length - scouted;
    if (unscoredRemaining > 0) warnings.push(`${String(unscoredRemaining)} relevant paper(s) of the week have no Scout score and are not in the evidence set (Saturday Scout limit ${String(wk.maxScoutBatches)} batch(es) of ${String(wk.scoutBatchSize)})`);

    const snapshot = computeSnapshot(repo, config, window);

    // 4. Bounded evidence set: top-ranked papers, same-topic counterexample candidates, relevant posts.
    const ranked = repo.scoredPapers(window.start, window.end).filter((c) => (c.total ?? 0) >= settings.scoring.thresholds.archive && /^https?:\/\//.test(c.url));
    const top = ranked.slice(0, wk.evidenceItems);
    const topTopics = new Set(top.flatMap((c) => c.scoreTopics));
    const counter = ranked.slice(wk.evidenceItems).filter((c) => c.scoreTopics.some((t) => topTopics.has(t))).slice(0, wk.counterexampleItems);
    const posts = repo.relevantPosts(window.start, window.end, wk.maxPosts).filter((c) => /^https?:\/\//.test(c.url));
    const chosen: { c: EvidenceCandidate; role: TrendItem['role'] }[] = [...top.map((c) => ({ c, role: 'top_ranked' as const })), ...counter.map((c) => ({ c, role: 'counterexample' as const })), ...posts.map((c) => ({ c, role: 'post' as const }))];
    const findings = repo.findings(chosen.map((x) => x.c.versionId));
    const covered = repo.coveredIn(chosen.map((x) => x.c.itemId));
    const items: EvidenceItem[] = chosen.map(({ c, role }, i) => ({
      ref: `i${String(i + 1)}`, candidate: c, role,
      evidence: pulse.ensureEvidence(c, c.canonicalUrl, c.firstSeenAt),
      excerpt: truncate(c.abstract ?? c.title, wk.excerptChars),
      topics: c.scoreTopics.length > 0 ? c.scoreTopics : pulse.topics(c.versionId),
      official: c.sourceIds.some((s) => OFFICIAL_KINDS.has(sourceKind.get(s) ?? '')),
      findings: findings.filter((f) => f.versionId === c.versionId).slice(0, 3).map((f) => truncate(f.text, 300)),
      coveredIn: covered.filter((x) => x.itemId === c.itemId).map((x) => ({ workflowId: x.workflowId, slot: x.slot })),
    }));
    const byRef = new Map(items.map((it) => [it.ref, it]));
    const excerptByRef = new Map(items.map((it) => [it.ref, it.excerpt]));
    const pairs = repo.duplicatePairs();
    const worksOf = (refs: Iterable<string>): number => distinctWorkCount([...new Set(refs)].map((r) => byRef.get(r)?.candidate.itemId ?? r), pairs);

    // 5. Trend Analyst (one call; verification capacity stays reserved).
    const sourceName = new Map(config.sources.map((s) => [s.id, s.name]));
    const previous = repo.previousThemes(opts.slot.at);
    let analysis: TrendAnalystOutput | null = null;
    if (items.length > 0) {
      if (signal.aborted) throw new Error('deadline reached');
      analysis = await call(trendAnalystRole, {
        period: { start: window.start, end: window.end, baseline: snapshot.history.baseline, baselineNote: snapshot.history.baselineReason, daysOfHistory: snapshot.history.daysOfHistory },
        counts: snapshot.topics.filter((t) => t.current > 0 || t.prior > 0).map((t) => ({ topicId: t.topicId, label: t.label, current: t.current, prior: t.prior, comparableCurrent: t.comparableCurrent, comparablePrior: t.comparablePrior, change: t.change, smallSample: t.smallSample })),
        coverageNotes: snapshot.coverageNotes,
        items: items.map((it) => ({
          id: it.ref, title: it.candidate.title, type: it.candidate.type, sources: it.candidate.sourceIds.map((s) => sourceName.get(s) ?? s), official: it.official,
          publishedAt: it.candidate.publishedAt, topics: it.topics, score: it.candidate.total, role: it.role, excerpt: it.excerpt, verifiedFindings: it.findings,
          coveredIn: it.coveredIn.map((x) => `${x.workflowId} ${localDate(new Date(x.slot), settings.timezone)}`),
        })),
        previousThemes: previous.map((t) => ({ title: t.title, maturity: t.maturity })),
        rubric: TREND_RUBRIC,
      }, fcHold);
    }

    // 6. Deterministic gates, then one Fact Checker call on what passed.
    const baseline = snapshot.history.baseline === 'available';
    const interpretiveCheck = (text: string, refs: string[]): string => {
      if (/https?:\/\/|www\./i.test(text)) return 'contains a URL';
      if (ADOPTION_RE.test(text)) return 'adoption or deprecation wording outside a verified observation';
      if (!baseline && CHANGE_RE.test(text)) return 'describes change over time without a prior-week baseline';
      const allowed = new Set(refs.flatMap((r) => numbersIn(excerptByRef.get(r) ?? '')));
      const extra = numbersIn(text).filter((n) => !allowed.has(n));
      if (extra.length > 0) return `numbers not in the cited excerpts (counts come from code only): ${[...new Set(extra)].join(', ')}`;
      return 'ok';
    };
    const drafts: Draft[] = [];
    const omissions: WeeklyReport['omissions'] = [];
    const add = (d: Omit<Draft, 'id' | 'status' | 'explanation'>): Draft => {
      const full: Draft = { ...d, id: deps.ids('claim'), status: 'pending', explanation: null };
      drafts.push(full);
      return full;
    };
    const themeDrafts = new Map<string, { hypothesis: Draft; observations: Draft[]; implication: Draft }>();
    for (const t of analysis?.themes ?? []) {
      const observations = t.observations.map((o) => {
        const base = deterministicClaimCheck({ text: o.text, evidenceIds: o.itemIds }, excerptByRef);
        const rumor = base === 'ok' && DEPRECATION_RE.test(o.text) && !o.itemIds.some((r) => byRef.get(r)?.official === true);
        return add({
          // Unique across the answer: the role numbers observations within each theme.
          alias: `${t.id}-${o.id}`, role: o.stance === 'supports' ? 'observation' : 'counterevidence', themeAlias: t.id, kind: o.kind, text: o.text, itemRefs: o.itemIds, stance: o.stance,
          check: rumor ? 'deprecation wording without a first-party source (commentary or rumor is not reported as fact)' : base,
        });
      });
      const supportRefs = observations.filter((o) => o.stance === 'supports').flatMap((o) => o.itemRefs);
      const hypothesis = add({ alias: `${t.id}h`, role: 'hypothesis', themeAlias: t.id, kind: 'interpretation', text: t.hypothesis, itemRefs: [...new Set(supportRefs)], stance: null, check: interpretiveCheck(t.hypothesis, supportRefs) });
      const implication = add({ alias: `${t.id}m`, role: 'implication', themeAlias: t.id, kind: 'interpretation', text: t.implication, itemRefs: [...new Set(supportRefs)], stance: null, check: interpretiveCheck(t.implication, supportRefs) });
      themeDrafts.set(t.id, { hypothesis, observations, implication });
      // A theme that cannot reach two distinct works is not sent to verification at all.
      const works = worksOf(observations.filter((o) => o.stance === 'supports' && o.check === 'ok').flatMap((o) => o.itemRefs));
      const blockedBy = works < 2 ? `theme rests on ${String(works)} distinct work(s); at least two are required` : hypothesis.check !== 'ok' ? 'theme hypothesis was blocked' : null;
      if (blockedBy !== null) {
        for (const d of [hypothesis, implication, ...observations]) {
          if (d.check === 'ok') d.check = blockedBy;
        }
      }
    }
    for (const g of analysis?.changes ?? []) {
      const official = g.itemIds.some((r) => byRef.get(r)?.official === true);
      const base = deterministicClaimCheck({ text: g.text, evidenceIds: g.itemIds }, excerptByRef);
      add({
        alias: g.id, role: 'change', themeAlias: null, kind: 'source_fact', text: g.text, itemRefs: g.itemIds, stance: null,
        check: base !== 'ok' ? base : (g.kind === 'deprecation' || g.kind === 'release') && !official ? `${g.kind} stated only by non-official source(s); not reported as an official change` : 'ok',
      });
    }

    const capacity = Math.min(FC_SCHEMA_MAX, factCheckCapacity(wk.factCheckerMaxOutputTokens));
    const toVerify = drafts.filter((d) => d.check === 'ok').sort((a, b) => VERIFY_ORDER.indexOf(a.role) - VERIFY_ORDER.indexOf(b.role));
    for (const d of toVerify.slice(capacity)) d.check = 'not verified: more statements than one verification call can answer';
    const verifying = toVerify.slice(0, capacity);
    let verified = verifying.length === 0;
    if (verifying.length > 0) {
      if (signal.aborted) throw new Error('deadline reached');
      const refs = [...new Set(verifying.flatMap((d) => d.itemRefs))];
      const fcInput: FactCheckInput = {
        claims: verifying.map((d) => ({ claimId: d.alias, text: d.text, kind: d.kind, evidenceIds: d.itemRefs })),
        evidence: refs.flatMap((r) => {
          const it = byRef.get(r);
          return it === undefined ? [] : [{ evidenceId: r, itemTitle: it.candidate.title, access: it.evidence.access, excerpt: it.excerpt }];
        }),
      };
      const fc = await call(factCheckerRole, fcInput);
      verified = fc !== null;
      const byAlias = new Map((fc?.assessments ?? []).map((a) => [a.claimId, a]));
      for (const d of verifying) {
        const a = byAlias.get(d.alias);
        if (a === undefined) continue;
        d.status = a.status;
        d.explanation = a.explanation === '' ? null : a.explanation;
      }
    }

    // 7. Published themes: verified hypothesis and at least two distinct works among verified support.
    const changes = drafts.filter((d) => d.role === 'change' && publishable(d));
    const changeKinds = new Map((analysis?.changes ?? []).map((g) => [g.id, g.kind]));
    const themes: WeeklyTheme[] = [];
    const themeRefs = new Map<string, string[]>();
    for (const t of analysis?.themes ?? []) {
      const td = themeDrafts.get(t.id);
      if (td === undefined) continue;
      const support = td.observations.filter((o) => o.stance === 'supports' && publishable(o));
      const counterObs = td.observations.filter((o) => o.stance === 'contradicts' && publishable(o));
      const supportingRefs = [...new Set(support.flatMap((o) => o.itemRefs))];
      const works = worksOf(supportingRefs);
      if (!publishable(td.hypothesis) || works < 2) {
        omissions.push({ ref: t.id, reason: !publishable(td.hypothesis) ? `theme "${truncate(t.title, 60)}" not published: hypothesis ${td.hypothesis.check === 'ok' ? td.hypothesis.status : td.hypothesis.check}` : `theme "${truncate(t.title, 60)}" not published: ${String(works)} distinct verified work(s); at least two are required` });
        continue;
      }
      const contradictingRefs = [...new Set(counterObs.flatMap((o) => o.itemRefs))];
      const themeItems = new Set([...supportingRefs, ...contradictingRefs]);
      let maturity = t.maturity;
      let maturityNote: string | null = t.maturityBasis !== null && interpretiveCheck(t.maturityBasis, supportingRefs) === 'ok' ? t.maturityBasis : null;
      if (maturity === 'declining' && !changes.some((g) => changeKinds.get(g.alias) === 'deprecation' && g.itemRefs.some((r) => themeItems.has(r)))) {
        maturity = 'unknown';
        maturityNote = '"Declining" needs a documented deprecation or replacement from an official source among the cited items; none was verified.';
      }
      if (maturity === 'established' && (works < 3 || !baseline || !support.some((o) => o.itemRefs.some((r) => byRef.get(r)?.official === true)))) {
        maturity = 'unknown';
        maturityNote = '"Established" needs at least three distinct works, a prior-week baseline and a verified first-party source; tracked paper counts are not adoption.';
      }
      let strength = t.evidenceStrength;
      let strengthNote: string | null = null;
      if (strength === 'strong' && (works < 3 || counterObs.length > 0)) {
        strength = 'moderate';
        strengthNote = `capped at moderate: ${[works < 3 ? 'fewer than three distinct works' : null, counterObs.length > 0 ? 'verified counterevidence' : null].filter((x) => x !== null).join(' and ')}`;
      }
      const changeFromPrevious = previous.length === 0 ? 'unknown' : !baseline && (t.changeFromPrevious === 'strengthened' || t.changeFromPrevious === 'weakened') ? 'unknown' : t.changeFromPrevious;
      const watchNext = t.watchNext.filter((q) => interpretiveCheck(q, supportingRefs) === 'ok');
      themes.push({
        themeId: t.id, position: themes.length + 1, title: t.title, hypothesisClaimId: td.hypothesis.id,
        observationClaimIds: support.map((o) => o.id), counterevidenceClaimIds: counterObs.map((o) => o.id),
        implicationClaimId: publishable(td.implication) ? td.implication.id : null, watchNext,
        maturity, maturityNote, evidenceStrength: strength, strengthNote, distinctWorks: works, smallSample: works < 3, changeFromPrevious,
        supportingItemRefs: supportingRefs, contradictingItemRefs: contradictingRefs,
      });
      themeRefs.set(t.id, supportingRefs);
    }
    for (const d of drafts) {
      if (d.role === 'change' && !publishable(d)) omissions.push({ ref: d.alias, reason: `change not reported: ${d.check !== 'ok' ? d.check : d.status}${d.explanation === null ? '' : ` (${d.explanation})`}` });
      else if ((d.role === 'observation' || d.role === 'counterevidence') && !publishable(d)) omissions.push({ ref: d.alias, reason: `observation not shown: ${d.check !== 'ok' ? d.check : d.status}${d.explanation === null ? '' : ` (${d.explanation})`}` });
    }

    // 8. Learning priorities, open questions and suggested reads (deterministic checks; labelled).
    const learning = (analysis?.learningPriorities ?? []).map((p) => ({ text: p.text, themeIds: p.themeIds.filter((id) => themeRefs.has(id)) }))
      .filter((p) => p.themeIds.length > 0 && interpretiveCheck(p.text, p.themeIds.flatMap((id) => themeRefs.get(id) ?? [])) === 'ok');
    const allRefs = items.map((it) => it.ref);
    const openQuestions = (analysis?.missingEvidence ?? []).filter((q) => interpretiveCheck(q, allRefs) === 'ok');
    const reads: WeeklyReport['suggestedReads'] = [];
    for (const r of analysis?.suggestedReads ?? []) {
      if (byRef.has(r.itemId) && !reads.some((x) => x.itemRef === r.itemId) && interpretiveCheck(r.reason, [r.itemId]) === 'ok') reads.push({ itemRef: r.itemId, reason: r.reason, reasonSource: 'model' });
    }
    for (const it of items) {
      if (reads.length >= 3) break;
      if (it.role !== 'top_ranked' || reads.some((x) => x.itemRef === it.ref)) continue;
      reads.push({ itemRef: it.ref, reason: `Ranked ${String(it.candidate.total ?? 'n/a')} of 100 by the Scout this week.`, reasonSource: 'code' });
    }
    reads.splice(5);

    const nonRepeated = items.filter((it) => it.role === 'top_ranked').sort((a, b) => Number(a.coveredIn.length > 0) - Number(b.coveredIn.length > 0)).slice(0, 5);
    const officialPosts = items.filter((it) => it.role === 'post' && it.official).slice(0, 3);
    const keyDevelopments = [...nonRepeated, ...officialPosts].map((it) => {
      const first = it.coveredIn[0];
      return { itemRef: it.ref, alreadyReported: first === undefined ? null : `${first.workflowId === 'daily-pulse' ? 'Daily Pulse' : 'Deep Dive'} ${localDate(new Date(first.slot), settings.timezone)}` };
    });

    // 9. Status.
    let status: WeeklyReport['status'];
    let statusReason: string | null = null;
    if (items.length === 0) {
      status = 'no_new_research';
      statusReason = snapshot.totals.current.relevant === 0 ? 'no relevant item was collected in this window' : 'no relevant item of the window has a usable Scout score';
    } else if (analysis === null) {
      status = 'partial';
      statusReason = 'trend synthesis unavailable; counts, coverage and ranked items only';
    } else if (!verified) {
      status = 'partial';
      statusReason = 'verification did not run; no theme is published';
    } else if (themes.length === 0) {
      status = 'insufficient_evidence';
      statusReason = analysis.status === 'insufficient_evidence' ? 'the Trend Analyst found no repeated pattern' : 'no proposed theme passed the evidence rules';
    } else status = 'published';

    // 10. Assemble the report from published statements only; trim to the word target.
    const reportId = deps.ids('report');
    const revision = existing === null ? 1 : existing.revision + 1;
    const models = Object.fromEntries(WEEKLY_ROLES.map((r) => [r, deps.models[r]?.model ?? 'none']));
    const coverage = snapshot.sources.map((s) => ({
      sourceId: s.sourceId, status: s.current.okRuns > 0 ? (s.current.problemRuns > 0 ? 'partial' : 'ok') : s.current.runs > 0 ? 'failed' : 'not_collected',
      health: null, newItems: s.current.newItems, reason: null,
    }));
    const build = (keepThemes: number, keepQuestions: boolean): WeeklyReport => {
      const shownThemes = themes.slice(0, keepThemes).map((t) => (keepQuestions ? t : { ...t, watchNext: [] }));
      const shownThemeIds = new Set(shownThemes.map((t) => t.themeId));
      const claimIds = new Set<string>([
        ...shownThemes.flatMap((t) => [t.hypothesisClaimId, ...t.observationClaimIds, ...t.counterevidenceClaimIds, ...(t.implicationClaimId === null ? [] : [t.implicationClaimId])]),
        ...changes.map((g) => g.id),
      ]);
      const published = drafts.filter((d) => claimIds.has(d.id));
      const claims: WeeklyClaim[] = published.map((d) => ({
        claimId: d.id, role: d.role, text: d.text, kind: d.kind, verification: d.status, itemRefs: d.itemRefs,
        evidenceIds: d.role === 'hypothesis' || d.role === 'implication' ? [] : d.itemRefs.flatMap((r) => { const e = byRef.get(r)?.evidence.id; return e === undefined ? [] : [e]; }),
      }));
      const cited = new Set(claims.flatMap((c) => c.evidenceIds));
      const sources = items.filter((it) => cited.has(it.evidence.id)).map((it) => ({ evidenceId: it.evidence.id, itemRef: it.ref, url: it.candidate.url, access: it.evidence.access, retrievedAt: new Date(it.evidence.retrievedAt).toISOString() }));
      const learningShown = learning.map((p) => ({ ...p, themeIds: p.themeIds.filter((id) => shownThemeIds.has(id)) })).filter((p) => p.themeIds.length > 0);
      const labCandidates = shownThemes.slice(0, 3).map((t) => {
        const lp = learningShown.find((p) => p.themeIds.includes(t.themeId));
        const implication = t.implicationClaimId === null ? undefined : drafts.find((d) => d.id === t.implicationClaimId);
        return { title: t.title, rationale: lp?.text ?? implication?.text ?? drafts.find((d) => d.id === t.hypothesisClaimId)?.text ?? t.title, themeId: t.themeId, itemRefs: t.supportingItemRefs };
      });
      const run = ledger.runUsage(runId);
      return weeklyReportSchema.parse({
        schemaVersion: WEEKLY_REPORT_SCHEMA_VERSION, reportId, workflowId: 'weekly-intelligence', runId, revision, generatedAt: deps.now().toISOString(),
        slotDate: opts.slot.date, windowStart: window.start, windowEnd: window.end, timezone: settings.timezone, status, statusReason,
        llm: { provider: deps.llm.provider, synthetic: deps.llm.synthetic, models },
        snapshot,
        items: items.map((it): WeeklyItem => ({
          ref: it.ref, itemId: it.candidate.itemId, versionId: it.candidate.versionId, title: it.candidate.title, type: it.candidate.type, url: it.candidate.url,
          sourceIds: it.candidate.sourceIds, official: it.official, publishedAt: it.candidate.publishedAt === null || Number.isNaN(Date.parse(it.candidate.publishedAt)) ? null : new Date(it.candidate.publishedAt).toISOString(),
          score: it.candidate.total, role: it.role, coveredIn: it.coveredIn.map((x) => ({ workflowId: x.workflowId, slot: new Date(x.slot).toISOString() })),
        })),
        keyDevelopments, themes: shownThemes,
        changes: changes.map((g) => ({ claimId: g.id, kind: changeKinds.get(g.alias) ?? 'framework_change', itemRefs: g.itemRefs })),
        learningPriorities: learningShown, openQuestions, suggestedReads: reads, labCandidates, claims, sources, coverage,
        sections: WEEKLY_SECTIONS.map(([id, title]) => ({ id, title })),
        candidates: { evidenceItems: items.length, scoutedThisRun: scouted, unscoredRemaining },
        omissions, warnings,
        usageSummary: {
          paidCalls: run.requests, cacheHits, committedCostMicros: run.committedCostMicros, actualCostMicros: run.actualCostMicros, inputTokens: run.inputTokens, outputTokens: run.outputTokens,
          uncertainReservations: run.uncertain, monthToDateCommittedMicros: ledger.monthUsage().committedCostMicros, pricing: deps.llm.synthetic ? 'synthetic' : 'configured',
        },
      });
    };
    let keep = themes.length;
    let questions = true;
    let report = build(keep, questions);
    let markdown = renderWeeklyMarkdown(report);
    while (weeklyWordCount(markdown) > wk.maxWords && (questions || keep > 1)) {
      if (questions) {
        questions = false;
        warnings.push(`report over ${String(wk.maxWords)} words: dropped the watch-next questions`);
      } else {
        keep--;
        warnings.push(`report over ${String(wk.maxWords)} words: dropped theme ${String(keep + 1)}`);
      }
      report = build(keep, questions);
      markdown = renderWeeklyMarkdown(report);
    }
    const integrity = weeklyIntegrityErrors(report);
    if (integrity.length > 0) throw new Error(`report failed integrity checks: ${integrity.join('; ')}`);

    // 11. Persist snapshot, claims, trends, lab candidates and the report atomically.
    const at = deps.now().toISOString();
    const publishedIds = new Set(report.claims.map((c) => c.claimId));
    const paths = opts.dryRun ? null : reportPaths(deps.reportsDir, 'weekly', opts.slot.date, revision);
    const snapshotId = deps.ids('snapshot');
    transaction(db, () => {
      repo.saveSnapshot({ id: snapshotId, runId, slot: opts.slot.at, windowStart: window.start, windowEnd: window.end, priorStart: snapshot.window.priorStart, baseline: snapshot.history.baseline, json: JSON.stringify(snapshot), at });
      for (const d of drafts) {
        const first = byRef.get(d.itemRefs[0] ?? '');
        if (first === undefined) continue;
        pulse.saveClaim({
          id: d.id, runId, versionId: first.candidate.versionId, field: `weekly:${d.role}${d.themeAlias === null ? '' : `:${d.themeAlias}`}`, text: d.text, kind: d.kind,
          evidenceIds: d.itemRefs.flatMap((r) => { const e = byRef.get(r)?.evidence.id; return e === undefined ? [] : [e]; }),
          deterministicCheck: d.check, status: d.status, explanation: d.explanation, published: publishedIds.has(d.id), at,
        });
      }
      repo.insertReport({ id: reportId, slot: opts.slot.at, revision, runId, configVersion: config.configVersion, status: report.status, windowStart: window.start, windowEnd: window.end, jsonPath: paths?.json ?? null, markdownPath: paths?.markdown ?? null, at: report.generatedAt });
      const trendIds = new Map<string, string>();
      for (const t of report.themes) {
        const id = deps.ids('trend');
        trendIds.set(t.themeId, id);
        const itemIdOf = (ref: string): string => byRef.get(ref)?.candidate.itemId ?? ref;
        repo.saveTrend({ id, reportId, snapshotId, position: t.position, title: t.title, maturity: t.maturity, evidenceStrength: t.evidenceStrength, distinctWorks: t.distinctWorks, smallSample: t.smallSample, supporting: t.supportingItemRefs.map(itemIdOf), contradicting: t.contradictingItemRefs.map(itemIdOf), at });
      }
      for (const lc of report.labCandidates) {
        repo.saveLabCandidate({ id: deps.ids('lab'), reportId, trendId: lc.themeId === null ? null : trendIds.get(lc.themeId) ?? null, title: lc.title, rationale: lc.rationale, itemIds: lc.itemRefs.map((r) => byRef.get(r)?.candidate.itemId ?? r), at });
      }
      const readRefs = new Set(report.suggestedReads.map((r) => r.itemRef));
      const themeItemRefs = new Set(report.themes.flatMap((t) => [...t.supportingItemRefs, ...t.contradictingItemRefs]));
      items.forEach((it, i) => {
        const label = readRefs.has(it.ref) ? 'suggested_read' : themeItemRefs.has(it.ref) ? 'theme_evidence' : `evidence_${it.role}`;
        repo.insertReportItem(reportId, it.candidate.versionId, it.candidate.itemId, i + 1, label);
      });
      if (paths !== null) writeReportFiles(paths, `${JSON.stringify(report, null, 2)}\n`, markdown);
    });
    const runStatus: WeeklyRunStatus = report.status === 'partial' ? 'partial' : 'success';
    log.info('weekly intelligence finished', { status: runStatus, reportStatus: report.status, themes: report.themes.length, paidCalls: report.usageSummary.paidCalls });
    return finish(runStatus, null, { report, markdown, paths });
  } catch (error) {
    const cancelled = signal.aborted;
    const message = error instanceof Error ? error.message : String(error);
    log.error('weekly intelligence failed', { error: message });
    return finish(cancelled ? 'cancelled' : 'failed', cancelled ? `deadline or cancellation: ${message}` : message);
  } finally {
    repo.releaseLease(opts.slot.at, holder);
  }
}

export type { TrendSnapshot };

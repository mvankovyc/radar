import { analystRole, type AnalystClaim, type AnalystInput } from '../agents/analyst.ts';
import { educatorRole, LEARNER_PROFILE, type EducatorOutput } from '../agents/educator.ts';
import { factCheckerRole, type ClaimAssessment, type ClaimKind, type FactCheckInput } from '../agents/fact-checker.ts';
import { REVIEW_RUBRIC, reviewerRole } from '../agents/reviewer.ts';
import { invokeRole, loadPrompt, modelFor, type ModelChoice, type RoleContext, type RoleDefinition } from '../agents/runner.ts';
import { BudgetLedger, estimateTokens, maxCostMicros, type BudgetHold, type RunBudget } from '../budget/ledger.ts';
import type { AppConfig } from '../config/load.ts';
import { transaction, type Db } from '../database/db.ts';
import { DeepDiveRepository, type DeepDiveCandidate } from '../database/deep-dive-repository.ts';
import type { HttpClient } from '../http/client.ts';
import type { LlmClient } from '../llm/types.ts';
import type { Logger } from '../observability/logger.ts';
import { deepDiveWordCount, renderDeepDiveMarkdown } from '../reporting/deep-dive-markdown.ts';
import {
  DEEP_DIVE_REPORT_SCHEMA_VERSION, DEEP_DIVE_SECTIONS, REQUIRED_SECTIONS, deepDiveIntegrityErrors, deepDiveReportSchema,
  type DeepDiveClaim, type DeepDivePaper, type DeepDiveReport, type DeepDiveSectionId,
} from '../reporting/deep-dive-report.ts';
import { reportPaths, writeReportFiles } from '../reporting/write.ts';
import type { RoleId } from '../schemas/config.ts';
import type { Slot } from '../scheduling/slots.ts';
import { truncate } from '../services/normalize.ts';
import { PaperTextService, TransientRetrievalError, type EvidenceUnit, type PaperText } from '../services/paper-text.ts';
import { deterministicClaimCheck, numbersIn } from '../services/verification.ts';
import type { IdGenerator } from '../util/hash.ts';

/**
 * Wednesday Deep Dive (ARCHITECTURE "Wednesday Deep Dive"): select the best unanalysed paper from
 * stored daily scores -> retrieve its text once -> Analyst -> Critical Reviewer (corrections applied
 * by code) -> deterministic checks -> Fact Checker -> Technical Educator on verified claims only ->
 * Fact Checker on the lesson (plus the single correction re-verification) -> code-rendered report.
 * Normal plan: 5 calls of the 6 allowed; the sixth is left for at most one schema repair.
 */

export const DEEP_DIVE_ROLES: readonly RoleId[] = ['research-analyst', 'critical-reviewer', 'technical-educator', 'fact-checker'];

export type DeepDiveRunStatus = 'success' | 'partial' | 'failed' | 'skipped' | 'cancelled';

export interface DeepDiveDeps {
  db: Db;
  config: AppConfig;
  llm: LlmClient;
  models: Partial<Record<RoleId, ModelChoice>>;
  http: HttpClient;
  ids: IdGenerator;
  now: () => Date;
  logger: Logger;
  reportsDir: string;
}

export interface DeepDiveOptions {
  mode: 'live' | 'fixture';
  slot: Slot;
  budget: RunBudget;
  force: boolean;
  dryRun: boolean;
  /** Manual pick (user priority override). */
  arxivId?: string;
  signal?: AbortSignal;
}

export interface DeepDiveResult {
  runId: string;
  status: DeepDiveRunStatus;
  reason: string | null;
  report: DeepDiveReport | null;
  markdown: string | null;
  paths: { json: string; markdown: string } | null;
}

type Verification = DeepDiveClaim['verification'];

/** A statement on its way to publication (analyst, reviewer or educator). */
interface Draft {
  id: string;
  alias: string;
  origin: DeepDiveClaim['origin'];
  section: string;
  kind: ClaimKind;
  text: string;
  /** Evidence aliases (e1...). */
  evidence: string[];
  basedOn: string[];
  result: AnalystClaim['result'];
  check: string;
  status: Verification;
  explanation: string | null;
  revisedBy: DeepDiveClaim['revisedBy'];
  correction: string | null;
}

const INTERPRETIVE = new Set<ClaimKind>(['interpretation', 'recommendation', 'hypothesis', 'illustrative_example']);
/**
 * Fact Checker output grows with the number of claims; a truncated answer verifies nothing.
 * Conservative estimate from live runs (2026-12-24: ≈ 52 tokens per claim with explanations;
 * v4 leaves supported explanations empty), plus fixed overhead and a reasoning margin.
 */
const FC_TOKENS_PER_CLAIM = 45;
const FC_TOKENS_OVERHEAD = 250;
export function factCheckCapacity(maxOutputTokens: number): number {
  return Math.max(0, Math.floor((maxOutputTokens - FC_TOKENS_OVERHEAD) / FC_TOKENS_PER_CLAIM));
}
/** Sections a published lesson needs are verified first when not every claim fits. */
const VERIFY_PRIORITY = ['innovation', 'methodology', 'results', 'limitations', 'critique', 'implications', 'mechanism', 'problem', 'prior_approaches', 'artifacts'];
function byVerifyPriority(a: Draft, b: Draft): number {
  const rank = (d: Draft): number => { const i = VERIFY_PRIORITY.indexOf(d.section); return i === -1 ? VERIFY_PRIORITY.length : i; };
  return rank(a) - rank(b);
}
/** Word-set overlap at which two critique points say the same thing (keep the first). */
const DUPLICATE_OVERLAP = 0.7;
function wordSet(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\d]+/gu) ?? []);
}
export function withoutNearDuplicates<T extends { text: string }>(items: T[]): T[] {
  const kept: { item: T; words: Set<string> }[] = [];
  for (const item of items) {
    const words = wordSet(item.text);
    const dup = kept.some((k) => {
      const shared = [...words].filter((w) => k.words.has(w)).length;
      return shared / Math.max(1, Math.min(words.size, k.words.size)) >= DUPLICATE_OVERLAP;
    });
    if (!dup) kept.push({ item, words });
  }
  return kept.map((k) => k.item);
}
const NOT_VERIFIED_BUDGET = 'not verified: more claims than one verification call can answer';

const publishable = (d: Draft): boolean => d.check === 'ok' && (d.status === 'supported' || (d.status === 'not_applicable' && INTERPRETIVE.has(d.kind)));

export async function runDeepDive(deps: DeepDiveDeps, opts: DeepDiveOptions): Promise<DeepDiveResult> {
  const { db, config } = deps;
  const settings = config.settings;
  const dd = settings.deepDive;
  const repo = new DeepDiveRepository(db);
  const runId = deps.ids('run');
  const log = deps.logger.child({ runId, workflow: 'wednesday-deep-dive', slot: opts.slot.at });
  const deadline = AbortSignal.timeout(settings.budget.workflows['wednesday-deep-dive'].deadlineSeconds * 1000);
  const signal = opts.signal === undefined ? deadline : AbortSignal.any([opts.signal, deadline]);
  const warnings: string[] = [];

  db.prepare(`INSERT INTO workflow_runs (id, workflow_id, mode, config_version, started_at, status) VALUES (?, 'wednesday-deep-dive', ?, ?, ?, 'running')`)
    .run(runId, opts.mode, config.configVersion, deps.now().toISOString());
  const finish = (status: DeepDiveRunStatus, reason: string | null, extra: Partial<DeepDiveResult> = {}): DeepDiveResult => {
    db.prepare('UPDATE workflow_runs SET status = ?, finished_at = ?, summary_json = ?, error = ? WHERE id = ?')
      .run(status, deps.now().toISOString(), JSON.stringify({ slot: opts.slot, reportId: extra.report?.reportId ?? null, status: extra.report?.status ?? null }), reason, runId);
    return { runId, status, reason, report: null, markdown: null, paths: null, ...extra };
  };

  const existing = repo.existingReport(opts.slot.at);
  if (existing !== null && existing.status !== 'no_suitable_paper' && !opts.force) {
    return finish('skipped', `report ${existing.id} (revision ${String(existing.revision)}, ${existing.status}) already exists for this slot; use --force for a new revision`);
  }
  const holder = runId;
  if (!repo.acquireLease(opts.slot.at, holder, deps.now().toISOString(), new Date(deps.now().getTime() + dd.leaseSeconds * 1000).toISOString())) {
    return finish('skipped', 'another wednesday-deep-dive run holds the lease for this slot');
  }

  try {
    const ledger = new BudgetLedger({ db, config: settings.budget, timeZone: settings.timezone, now: deps.now, ids: deps.ids });
    const roleCtx: RoleContext = {
      db, runId, llm: deps.llm, ledger, budget: opts.budget,
      model: (r) => modelFor(deps.models, r),
      maxOutputTokens: (r) => (r === 'fact-checker' ? dd.factCheckerMaxOutputTokens : settings.roles[r].maxOutputTokensPerCall),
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

    // 1. Selection from stored daily scores (no re-ranking).
    const attempts: DeepDiveReport['candidates']['attempts'] = [];
    let selection: DeepDivePaper['selection'] = 'window';
    let pool: DeepDiveCandidate[];
    if (opts.arxivId !== undefined) {
      const picked = repo.byArxivId(opts.arxivId);
      pool = picked === null ? [] : [picked];
      selection = 'manual';
      if (picked === null) warnings.push(`arXiv ${opts.arxivId} is not in the database; collect it first`);
    } else {
      const sameSlot = opts.force ? opts.slot.at : null;
      pool = repo.windowCandidates(opts.slot.previous, opts.slot.at, dd.fullTextAttempts, sameSlot);
      if (pool.length === 0) {
        pool = repo.backlogCandidates(opts.slot.previous, dd.fullTextAttempts, sameSlot);
        selection = 'backlog';
        if (pool.length > 0) warnings.push('no ranked, unanalysed paper was first seen in the last 7 days; using the best older candidate');
      }
    }

    // 2. Text retrieval: first candidate with full or partial text, else an abstract-only note.
    const texts = new PaperTextService({ db, http: deps.http, settings, now: deps.now, logger: log });
    let chosen: { candidate: DeepDiveCandidate; text: PaperText } | null = null;
    let fallback: { candidate: DeepDiveCandidate; text: PaperText } | null = null;
    for (const candidate of pool) {
      if (signal.aborted) throw new Error('deadline reached');
      const ref = { versionId: candidate.versionId, arxivId: candidate.arxivId, versionNumber: candidate.versionNumber, abstract: candidate.abstract, title: candidate.title };
      try {
        const text = await texts.retrieve(ref, signal);
        attempts.push({ versionId: candidate.versionId, title: candidate.title, outcome: `${text.access}${text.fromStore ? ', stored earlier' : ''}: ${text.reason}` });
        if (text.access !== 'abstract_only') {
          chosen = { candidate, text };
          break;
        }
        fallback ??= { candidate, text };
      } catch (error) {
        if (!(error instanceof TransientRetrievalError)) throw error;
        attempts.push({ versionId: candidate.versionId, title: candidate.title, outcome: `unavailable (temporary): ${truncate(error.message, 160)}` });
        fallback ??= { candidate, text: texts.abstractOnly(ref, `full text temporarily unavailable: ${truncate(error.message, 120)}`) };
      }
    }
    chosen ??= fallback;

    const reportId = deps.ids('report');
    const revision = existing === null ? 1 : existing.revision + 1;
    const models = Object.fromEntries(DEEP_DIVE_ROLES.map((r) => [r, deps.models[r]?.model ?? 'none']));
    const drafts: Draft[] = [];
    const omissions: DeepDiveReport['omissions'] = [];
    let status: DeepDiveReport['status'] = 'no_suitable_paper';
    let statusReason: string | null = pool.length === 0 ? 'no ranked, unanalysed paper with an arXiv id is stored; run the Daily Pulse first' : null;
    let lesson: EducatorOutput | null = null;
    const lessonIds = new Map<string, Draft>();
    let lessonVerified = false;

    let paper: DeepDivePaper | null = null;
    let evidenceByAlias = new Map<string, EvidenceUnit>();
    if (chosen !== null) {
      const { candidate: c, text } = chosen;
      paper = {
        itemId: c.itemId, versionId: c.versionId, arxivId: c.arxivId, version: c.versionNumber, title: c.title, absUrl: text.absUrl, textUrl: text.textUrl,
        access: text.access, accessReason: text.reason, publishedAt: c.publishedAt, versionDate: c.versionDate, reviewStatus: c.reviewStatus, score: c.total, selection,
      };
      evidenceByAlias = new Map(text.evidence.map((e, i) => [`e${String(i + 1)}`, e]));
      const excerpt = new Map([...evidenceByAlias].map(([alias, e]) => [alias, e.text]));
      const outline = text.outline.map((o) => ({ id: o.id, heading: o.heading }));
      const evidenceFor = (aliases: Iterable<string>) => [...new Set(aliases)].flatMap((a) => {
        const e = evidenceByAlias.get(a);
        return e === undefined ? [] : [{ evidenceId: a, locator: e.locator, text: e.text }];
      });

      // Holds: verification and authoring capacity are reserved before analysis may use it.
      const est = (role: RoleId, extraChars: number): number => estimateTokens(loadPrompt(promptOf(role)).text) + estimateTokens('x'.repeat(extraChars));
      const holdOf = (parts: { role: RoleId; chars: number }[]): BudgetHold => parts.reduce<BudgetHold>((h, p) => {
        const input = est(p.role, p.chars);
        const out = roleCtx.maxOutputTokens(p.role);
        return { requests: h.requests + 1, inputTokens: h.inputTokens + input, outputTokens: h.outputTokens + out, costMicros: h.costMicros + maxCostMicros(modelFor(deps.models, p.role).pricing, input, out) };
      }, { requests: 0, inputTokens: 0, outputTokens: 0, costMicros: 0 });
      const evidenceChars = text.evidence.reduce((n, e) => n + e.text.length, 0);
      const fc1 = { role: 'fact-checker' as const, chars: Math.min(evidenceChars, 16_000) + 9000 };
      const edu = { role: 'technical-educator' as const, chars: 9000 };
      const fc2 = { role: 'fact-checker' as const, chars: Math.min(evidenceChars, 12_000) + 9000 };

      // 3. Analyst.
      const analystInput: AnalystInput = {
        paper: { title: c.title, arxivId: c.arxivId, version: c.versionNumber, access: text.access, accessNote: text.reason, publishedAt: c.publishedAt, versionDate: c.versionDate },
        outline,
        evidence: [...evidenceByAlias].map(([alias, e]) => ({ evidenceId: alias, locator: e.locator, kind: e.kind, text: e.text })),
      };
      const analysis = await call(analystRole, analystInput, holdOf([fc1, edu, fc2]));
      for (const a of analysis?.claims ?? []) {
        drafts.push({
          id: deps.ids('claim'), alias: a.id, origin: 'analyst', section: a.section, kind: a.kind, text: a.text, evidence: a.evidenceIds, basedOn: [], result: a.result,
          check: deterministicClaimCheck({ text: a.text, evidenceIds: a.evidenceIds }, excerpt), status: 'pending', explanation: null, revisedBy: null, correction: null,
        });
      }
      for (const m of analysis?.missingInformation ?? []) warnings.push(`analyst: missing information: ${truncate(m, 150)}`);

      // 4. Critical Reviewer on claims that passed the deterministic checks; corrections applied by code.
      const checked = drafts.filter((d) => d.check === 'ok');
      if (checked.length > 0) {
        const review = await call(reviewerRole, {
          paper: { title: c.title, access: text.access }, outline,
          claims: checked.map((d) => ({ id: d.alias, section: d.section as AnalystClaim['section'], kind: d.kind as AnalystClaim['kind'], text: d.text, evidenceIds: d.evidence, result: d.result })),
          evidence: evidenceFor(checked.flatMap((d) => d.evidence)), rubric: REVIEW_RUBRIC,
        }, holdOf([fc1, edu, fc2]));
        if (review === null) warnings.push('the critical review did not run; claims go to verification unreviewed');
        for (const cr of review?.critiques ?? []) {
          const d = drafts.find((x) => x.alias === cr.claimId);
          if (d === undefined) continue;
          if (cr.action === 'remove') {
            d.check = `removed by reviewer: ${cr.note}`;
          } else if (cr.action === 'narrow' && cr.correctedText !== null) {
            d.text = cr.correctedText;
            d.revisedBy = 'reviewer';
            d.check = deterministicClaimCheck({ text: d.text, evidenceIds: d.evidence }, excerpt);
            if (d.result !== null && !d.text.includes(d.result.value)) d.result = null;
          }
        }
        for (const p of review?.points ?? []) {
          drafts.push({
            id: deps.ids('claim'), alias: p.id, origin: 'reviewer', section: 'critique', kind: 'interpretation', text: p.text, evidence: p.evidenceIds, basedOn: [], result: null,
            check: p.evidenceIds.length === 0 ? (numbersIn(p.text).length > 0 || /https?:\/\//.test(p.text) ? 'reviewer point without evidence states figures or links' : 'ok') : deterministicClaimCheck({ text: p.text, evidenceIds: p.evidenceIds }, excerpt),
            status: 'pending', explanation: null, revisedBy: null, correction: null,
          });
        }
      }

      // 5. Fact Checker on the claims that passed deterministic checks: one call, sized so its
      //    answer fits the output cap (required sections first; the rest are omitted, not guessed).
      const capacity = factCheckCapacity(dd.factCheckerMaxOutputTokens);
      const candidatesToVerify = drafts.filter((d) => d.check === 'ok').sort(byVerifyPriority);
      const toVerify = candidatesToVerify.slice(0, capacity);
      for (const d of candidatesToVerify.slice(capacity)) d.check = NOT_VERIFIED_BUDGET;
      if (candidatesToVerify.length > capacity) warnings.push(`${String(candidatesToVerify.length - capacity)} claim(s) not verified: at most ${String(capacity)} fit one Fact Checker answer`);
      if (toVerify.length > 0) {
        const fc = await call(factCheckerRole, factInput(toVerify, evidenceFor, outline), holdOf([edu, fc2]));
        applyAssessments(toVerify, fc?.assessments ?? null);
      }

      // 6. Technical Educator on verified claims only.
      const verified = drafts.filter(publishable);
      const verifiedAnalysis = verified.filter((d) => d.origin === 'analyst');
      if (verifiedAnalysis.length > 0) {
        lesson = await call(educatorRole, {
          paper: { title: c.title, access: text.access }, learner: LEARNER_PROFILE,
          claims: verified.map((d) => ({ id: d.alias, section: d.section, kind: d.kind, text: d.text })),
        }, holdOf([fc2]));
      }

      // 7. Lesson statements: deterministic checks, then one Fact Checker call that also re-verifies
      //    the single correction cycle (narrowed wording proposed by the first verification).
      const byAlias = new Map(verified.map((d) => [d.alias, d]));
      const addLesson = (key: string, section: string, kind: ClaimKind, textValue: string, basedOn: string[]): void => {
        const sources = basedOn.map((a) => byAlias.get(a)).filter((d): d is Draft => d !== undefined);
        const evidence = [...new Set(sources.flatMap((d) => d.evidence))];
        const allowedNumbers = new Set(sources.flatMap((d) => numbersIn(d.text)));
        const extra = numbersIn(textValue).filter((n) => !allowedNumbers.has(n));
        const check = sources.length !== basedOn.length ? 'cites claims that are not verified'
          : /https?:\/\/|www\./i.test(textValue) ? 'contains a URL'
            : extra.length > 0 ? `numbers not in the cited verified claims: ${[...new Set(extra)].join(', ')}` : 'ok';
        const d: Draft = { id: deps.ids('claim'), alias: `u${String(lessonIds.size + 1)}`, origin: 'educator', section, kind, text: textValue, evidence, basedOn, result: null, check, status: 'pending', explanation: null, revisedBy: null, correction: null };
        lessonIds.set(key, d);
        drafts.push(d);
      };
      if (lesson !== null) {
        addLesson('takeaway', 'takeaway', 'source_fact', lesson.takeaway.text, lesson.takeaway.claimIds);
        lesson.prerequisites.forEach((p, i) => { addLesson(`prereq:${String(i)}`, 'problem', 'interpretation', p.explanation, p.claimIds); });
        for (const s of lesson.sections) addLesson(`section:${s.section}`, s.section, 'interpretation', s.text, s.claimIds);
        if (lesson.example !== null) addLesson('example', 'example', 'illustrative_example', lesson.example.text, lesson.takeaway.claimIds);
        // Answer (factual) and explanation (interpretive) are verified separately; at most 4 items.
        lesson.quiz.slice(0, 4).forEach((q, i) => {
          addLesson(`quiz:${String(i)}`, 'quiz', 'source_fact', q.answer, q.claimIds);
          addLesson(`quizx:${String(i)}`, 'quiz', 'interpretation', q.explanation, q.claimIds);
        });
      }
      const allLessonDrafts = [...lessonIds.values()].filter((d) => d.check === 'ok');
      const lessonDrafts = allLessonDrafts.slice(0, capacity);
      for (const d of allLessonDrafts.slice(capacity)) d.check = NOT_VERIFIED_BUDGET;
      const corrections = drafts.filter((d) => d.origin !== 'educator' && d.status === 'partially_supported' && d.correction !== null)
        .slice(0, Math.max(0, capacity - lessonDrafts.length));
      const correctionDrafts = corrections.map((d) => ({ ...d, alias: `${d.alias}c`, text: d.correction ?? d.text }));
      const second = [...lessonDrafts, ...correctionDrafts];
      if (second.length > 0) {
        const fc = await call(factCheckerRole, factInput(second, evidenceFor, outline));
        lessonVerified = fc !== null;
        applyAssessments(second, fc?.assessments ?? null);
        for (const cd of correctionDrafts) {
          const original = drafts.find((d) => d.id === cd.id);
          if (original !== undefined && cd.status === 'supported') {
            original.text = cd.text;
            original.status = 'supported';
            original.revisedBy = 'fact_checker';
            original.explanation = cd.explanation;
            if (original.result !== null && !original.text.includes(original.result.value)) original.result = null;
          }
        }
        if (fc === null && lessonDrafts.length > 0) warnings.push('the lesson text could not be verified; sections show verified claims instead and the quiz is omitted');
      }

      // 8. Status.
      const verifiedNow = drafts.filter(publishable);
      const analystOk = verifiedNow.filter((d) => d.origin === 'analyst');
      if (analystOk.length < 3 || !analystOk.some((d) => d.section === 'innovation')) {
        status = 'withheld';
        statusReason = `${String(analystOk.length)} verified analysis statement(s)${analystOk.some((d) => d.section === 'innovation') ? '' : ', none stating the contribution'}`;
      } else if (text.access === 'abstract_only') {
        status = 'limited';
        statusReason = `Full text not available (${text.reason}).`;
      } else status = 'published';
    }

    for (const d of drafts) {
      if (d.check === NOT_VERIFIED_BUDGET) omissions.push({ claimId: d.id, origin: d.origin, section: d.section, reason: NOT_VERIFIED_BUDGET });
      else if (d.check !== 'ok') omissions.push({ claimId: d.id, origin: d.origin, section: d.section, reason: `blocked before model verification: ${d.check}` });
      else if (!publishable(d)) omissions.push({ claimId: d.id, origin: d.origin, section: d.section, reason: d.status === 'pending' ? 'not verified (verification did not run)' : `${d.status}${d.explanation === null || d.explanation === '' ? '' : `: ${d.explanation}`}` });
    }

    // 9. Assemble the structured report from publishable statements only.
    const build = (opt: { example: boolean; prerequisites: boolean; skipSections: Set<string> }): DeepDiveReport => {
      const ok = drafts.filter(publishable);
      const showable = status === 'published' || status === 'limited';
      const lessonOk = (key: string): Draft | undefined => {
        const d = lessonIds.get(key);
        return d !== undefined && publishable(d) ? d : undefined;
      };
      const sections: DeepDiveReport['sections'] = [];
      const missing: DeepDiveSectionId[] = [];
      if (showable) {
        for (const [id, title] of DEEP_DIVE_SECTIONS) {
          if (opt.skipSections.has(id)) continue;
          const text = id === 'takeaway' ? lessonOk('takeaway') : lessonOk(`section:${id}`);
          const own = ok.filter((d) => d.origin !== 'educator' && (d.section === id || (id === 'critique' && d.section === 'limitations')));
          const points = id === 'critique' ? withoutNearDuplicates(own)
            : id === 'results' ? own.filter((d) => d.result === null && text === undefined)
              : text === undefined ? (id === 'takeaway' ? ok.filter((d) => d.section === 'innovation').slice(0, 1) : own) : [];
          const hasResults = id === 'results' && own.some((d) => d.result !== null);
          if (text === undefined && points.length === 0 && !hasResults) {
            missing.push(id);
            if (paper?.access === 'abstract_only') sections.push({ id, title, textClaimId: null, pointClaimIds: [], note: 'Not available from the abstract.' });
            continue;
          }
          sections.push({ id, title, textClaimId: text?.id ?? null, pointClaimIds: points.map((d) => d.id), note: null });
        }
      }
      const quizItems = showable ? (lesson?.quiz ?? []).slice(0, 4).map((q, i) => ({ q, d: lessonOk(`quiz:${String(i)}`), x: lessonOk(`quizx:${String(i)}`) }))
        .filter((it): it is { q: typeof it.q; d: Draft; x: Draft } => it.d !== undefined && it.x !== undefined).slice(0, 3) : [];
      const quiz = quizItems.map((it, i) => ({ position: i + 1, question: it.q.question, answerClaimId: it.d.id, explanationClaimId: it.x.id }));
      const prerequisites = showable && opt.prerequisites ? (lesson?.prerequisites ?? []).flatMap((p, i) => {
        const d = lessonOk(`prereq:${String(i)}`);
        return d === undefined ? [] : [{ term: p.term, claimId: d.id }];
      }) : [];
      const exampleDraft = lessonOk('example');
      const example = showable && opt.example && lesson?.example != null && exampleDraft !== undefined ? { title: lesson.example.title, claimId: exampleDraft.id, code: lesson.example.code } : null;

      const referenced = new Set<string>([
        ...sections.flatMap((s) => [...(s.textClaimId === null ? [] : [s.textClaimId]), ...s.pointClaimIds]),
        ...quiz.flatMap((q) => [q.answerClaimId, q.explanationClaimId]), ...prerequisites.map((p) => p.claimId), ...(example === null ? [] : [example.claimId]),
      ]);
      const results = showable ? ok.filter((d) => d.origin === 'analyst' && d.result !== null && !opt.skipSections.has('results'))
        .map((d) => ({ claimId: d.id, metric: d.result?.metric ?? '', value: d.result?.value ?? '', unit: d.result?.unit ?? null, baseline: d.result?.baseline ?? null, condition: d.result?.condition ?? null })) : [];
      for (const r of results) referenced.add(r.claimId);
      // Lesson text is published with the verified claims it was derived from.
      for (const id of [...referenced]) for (const b of drafts.find((d) => d.id === id)?.basedOn ?? []) {
        const src = drafts.find((d) => d.alias === b && d.origin !== 'educator');
        if (src !== undefined) referenced.add(src.id);
      }
      const published = drafts.filter((d) => referenced.has(d.id));
      const realEvidence = (aliases: string[]): string[] => [...new Set(aliases.map((a) => evidenceByAlias.get(a)?.id).filter((x): x is string => x !== undefined))];
      const claims: DeepDiveClaim[] = published.map((d) => ({
        claimId: d.id, section: d.section, origin: d.origin, text: d.text, kind: d.kind, verification: d.status, evidenceIds: realEvidence(d.evidence), revisedBy: d.revisedBy,
        basedOn: d.basedOn.map((b) => drafts.find((x) => x.alias === b && x.origin !== 'educator')?.id).filter((x): x is string => x !== undefined),
      }));
      const cited = new Set(claims.flatMap((c) => c.evidenceIds));
      const sources = [...evidenceByAlias.values()].filter((e) => cited.has(e.id)).map((e) => ({ evidenceId: e.id, locator: e.locator, url: e.url, access: e.access, retrievedAt: e.retrievedAt }));

      let finalStatus: DeepDiveReport['status'] = status;
      let reason = statusReason;
      const lacking = missing.filter((m) => REQUIRED_SECTIONS.includes(m));
      if (status === 'published' && (lacking.length > 0 || quiz.length < 3 || !lessonVerified)) {
        finalStatus = 'partial';
        reason = [lacking.length > 0 ? `missing verified sections: ${lacking.join(', ')}` : null, quiz.length < 3 ? `${String(quiz.length)} verified quiz question(s)` : null, !lessonVerified ? 'lesson text not verified' : null].filter((x) => x !== null).join('; ');
      }
      const run = ledger.runUsage(runId);
      return deepDiveReportSchema.parse({
        schemaVersion: DEEP_DIVE_REPORT_SCHEMA_VERSION, reportId, workflowId: 'wednesday-deep-dive', runId, revision, generatedAt: deps.now().toISOString(),
        slotDate: opts.slot.date, windowStart: opts.slot.previous, windowEnd: opts.slot.at, timezone: settings.timezone, status: finalStatus, statusReason: reason,
        llm: { provider: deps.llm.provider, synthetic: deps.llm.synthetic, models },
        items: paper === null ? [] : [paper], sections, results,
        learning: { readingMinutes: showable ? (lesson?.readingMinutes ?? null) : null, prerequisites, example, quiz },
        claims, sources,
        coverage: paper === null ? [] : [{ sourceId: 'arxiv-paper-text', status: paper.access === 'abstract_only' ? 'abstract_only' : 'ok', health: null, newItems: 0, reason: paper.accessReason }],
        candidates: { considered: pool.length, attempts }, omissions, warnings,
        usageSummary: {
          paidCalls: run.requests, cacheHits, committedCostMicros: run.committedCostMicros, actualCostMicros: run.actualCostMicros, inputTokens: run.inputTokens, outputTokens: run.outputTokens,
          uncertainReservations: run.uncertain, monthToDateCommittedMicros: ledger.monthUsage().committedCostMicros, pricing: deps.llm.synthetic ? 'synthetic' : 'configured',
        },
      });
    };

    // Word target: drop optional material first (example, prerequisites, then optional sections).
    const steps: { example: boolean; prerequisites: boolean; skipSections: Set<string> }[] = [
      { example: true, prerequisites: true, skipSections: new Set() },
      { example: false, prerequisites: true, skipSections: new Set() },
      { example: false, prerequisites: false, skipSections: new Set() },
      { example: false, prerequisites: false, skipSections: new Set(['prior_approaches', 'artifacts']) },
    ];
    let report = build(steps[0] ?? { example: true, prerequisites: true, skipSections: new Set() });
    let markdown = renderDeepDiveMarkdown(report);
    for (const step of steps.slice(1)) {
      if (deepDiveWordCount(markdown) <= dd.maxWords) break;
      warnings.push(`lesson over ${String(dd.maxWords)} words: dropped ${step.skipSections.size > 0 ? 'optional sections' : step.prerequisites ? 'the example' : 'the prerequisites'}`);
      report = build(step);
      markdown = renderDeepDiveMarkdown(report);
    }
    const integrity = deepDiveIntegrityErrors(report);
    if (integrity.length > 0) throw new Error(`report failed integrity checks: ${integrity.join('; ')}`);

    // 10. Persist claims and publish atomically.
    const at = deps.now().toISOString();
    const publishedIds = new Set(report.claims.map((c) => c.claimId));
    const paths = opts.dryRun ? null : reportPaths(deps.reportsDir, 'deep-dives', opts.slot.date, revision);
    transaction(db, () => {
      if (paper !== null) {
        for (const d of drafts) {
          repo.saveClaim({ id: d.id, runId, versionId: paper.versionId, field: `${d.origin}:${d.section}`, text: d.text, kind: d.kind, evidenceIds: d.evidence.map((a) => evidenceByAlias.get(a)?.id ?? a), deterministicCheck: d.check, status: d.status, explanation: d.explanation, published: publishedIds.has(d.id), at });
        }
      }
      repo.insertReport({ id: reportId, slot: opts.slot.at, revision, runId, configVersion: config.configVersion, status: report.status, windowStart: opts.slot.previous, windowEnd: opts.slot.at, jsonPath: paths?.json ?? null, markdownPath: paths?.markdown ?? null, at: report.generatedAt });
      if (paper !== null && ['published', 'partial', 'limited'].includes(report.status)) repo.insertReportItem(reportId, paper.versionId, paper.itemId, paper.access);
      if (paths !== null) writeReportFiles(paths, `${JSON.stringify(report, null, 2)}\n`, markdown);
    });
    const runStatus: DeepDiveRunStatus = report.status === 'published' || report.status === 'no_suitable_paper' ? 'success' : 'partial';
    log.info('deep dive finished', { status: runStatus, reportStatus: report.status, paidCalls: report.usageSummary.paidCalls });
    return finish(runStatus, null, { report, markdown, paths });
  } catch (error) {
    const cancelled = signal.aborted;
    const message = error instanceof Error ? error.message : String(error);
    log.error('deep dive failed', { error: message });
    return finish(cancelled ? 'cancelled' : 'failed', cancelled ? `deadline or cancellation: ${message}` : message);
  } finally {
    repo.releaseLease(opts.slot.at, holder);
  }
}

function promptOf(role: RoleId): string {
  return { 'research-scout': 'research-scout.md', 'fact-checker': 'fact-checker.md', 'research-analyst': 'research-analyst.md', 'critical-reviewer': 'critical-reviewer.md', 'technical-educator': 'technical-educator.md', 'trend-analyst': 'trend-analyst.md', 'lab-designer': 'lab-designer.md' }[role];
}

function factInput(list: Draft[], evidenceFor: (aliases: Iterable<string>) => { evidenceId: string; locator: string; text: string }[], outline: { heading: string }[]): FactCheckInput {
  return {
    claims: list.map((d) => ({ claimId: d.alias, text: d.text, kind: d.kind, evidenceIds: d.evidence })),
    evidence: evidenceFor(list.flatMap((d) => d.evidence)).map((e) => ({ evidenceId: e.evidenceId, itemTitle: '', access: 'excerpt', excerpt: e.text, locator: e.locator })),
    outline: outline.map((o) => o.heading),
  };
}

function applyAssessments(list: Draft[], assessments: ClaimAssessment[] | null): void {
  if (assessments === null) return;
  const byId = new Map(assessments.map((a) => [a.claimId, a]));
  for (const d of list) {
    const a = byId.get(d.alias);
    if (a === undefined) continue;
    d.status = a.status;
    d.explanation = a.explanation;
    d.correction = a.status === 'partially_supported' ? a.proposedCorrection : null;
  }
}

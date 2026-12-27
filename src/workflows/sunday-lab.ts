import { factCheckerRole, type FactCheckInput } from '../agents/fact-checker.ts';
import { LAB_RULES, labDesignerRole, type LabDesignerInput, type LabDesignOutput } from '../agents/lab-designer.ts';
import { LESSON_LEARNER, lessonEducatorRole, THEORY_RULES, type DocSectionInput, type LessonContext, type LessonTheoryOutput } from '../agents/lesson-educator.ts';
import { invokeRole, loadPrompt, modelFor, type ModelChoice, type RoleContext } from '../agents/runner.ts';
import { BudgetLedger, estimateTokens, maxCostMicros, type BudgetHold, type RunBudget } from '../budget/ledger.ts';
import { cleanDocMarkdown, fetchDocs, readerUrl, splitSections, type DocsFetchResult, type FetchedDoc } from '../collectors/claude-code-docs.ts';
import { ROBOTS_PRODUCT_TOKEN } from '../collectors/robots.ts';
import type { AppConfig } from '../config/load.ts';
import { transaction, type Db } from '../database/db.ts';
import { LabRepository } from '../database/lab-repository.ts';
import type { HttpClient } from '../http/client.ts';
import type { LlmClient } from '../llm/types.ts';
import type { Logger } from '../observability/logger.ts';
import { renderLabMarkdown } from '../reporting/lab-markdown.ts';
import { LAB_REPORT_SCHEMA_VERSION, labIntegrityErrors, labReportSchema, type LabReport, type LabSpec, type LessonTheory } from '../reporting/lab-report.ts';
import { reportPaths, writeReportFiles } from '../reporting/write.ts';
import type { CurriculumLesson, RoleId } from '../schemas/config.ts';
import { localDate, type Slot } from '../scheduling/slots.ts';
import { labSafetyChecks, theoryTextProblem, type SafetyCheck } from '../services/lab-safety.ts';
import { truncate } from '../services/normalize.ts';
import { deterministicClaimCheck } from '../services/verification.ts';
import type { IdGenerator } from '../util/hash.ts';

/**
 * Sunday Lab: one Claude Code lesson from the official documentation (docs/SUNDAY_CLAUDE_CODE.md).
 * Code picks the next curriculum lesson and fetches its pages -> Technical Educator writes the
 * theory from the page sections (1 call) -> Lab Designer designs a 30-minute hands-on lab (1 call)
 * -> code checks the lab; one correction call when only wording checks failed -> Fact Checker
 * verifies theory, self-check and lab statements against the sections (1 call) -> code keeps only
 * verified text, renders the report and saves the lab as `not_started`. Normal plan: 3 calls of 6.
 */

export const LAB_ROLES: readonly RoleId[] = ['technical-educator', 'lab-designer', 'fact-checker'];

export type LabRunStatus = 'success' | 'failed' | 'skipped' | 'cancelled';

export interface LabDeps {
  db: Db;
  config: AppConfig;
  llm: LlmClient;
  models: Partial<Record<RoleId, ModelChoice>>;
  ids: IdGenerator;
  now: () => Date;
  logger: Logger;
  reportsDir: string;
  http: HttpClient;
}

export interface LabOptions {
  mode: 'live' | 'fixture';
  slot: Slot;
  budget: RunBudget;
  force: boolean;
  dryRun: boolean;
  /** A lesson chosen by the user (`--lesson`); otherwise the first lesson not yet covered. */
  lessonId?: string;
  signal?: AbortSignal;
}

export interface LabResult {
  runId: string;
  status: LabRunStatus;
  reason: string | null;
  report: LabReport | null;
  markdown: string | null;
  paths: { json: string; markdown: string } | null;
}

interface Section extends DocSectionInput {
  path: string;
}

interface Statement {
  ref: string;
  part: 'theory' | 'self_check' | 'lab';
  text: string;
  kind: 'source_fact' | 'interpretation' | 'illustrative_example';
  sectionIds: string[];
  check: string;
  verification: LessonTheory['parts'][number]['paragraphs'][number]['verification'];
  explanation: string | null;
}

const KIND: Record<'doc_fact' | 'explanation' | 'example', Statement['kind']> = { doc_fact: 'source_fact', explanation: 'interpretation', example: 'illustrative_example' };
const MIN_SUPPORTED_SHARE = 0.5;

/** The lesson's text for the models: sections in page order, each page an equal share of the limit. */
function buildSections(fetched: DocsFetchResult, lesson: CurriculumLesson, maxChars: number, maxSectionChars: number): { sections: Section[]; perPage: Map<string, { title: string; used: number; notUsed: string[] }> } {
  const sections: Section[] = [];
  const perPage = new Map<string, { title: string; used: number; notUsed: string[] }>();
  const share = Math.floor(maxChars / lesson.pages.length);
  for (const doc of fetched.pages) {
    if (doc.page === null) continue;
    const split = splitSections(cleanDocMarkdown(doc.page.body));
    const title = fetched.entries?.find((e) => e.path === doc.path)?.title ?? split.title ?? doc.path;
    const info = { title, used: 0, notUsed: [] as string[] };
    perPage.set(doc.path, info);
    let used = 0;
    let full = false;
    for (const s of split.sections) {
      const text = s.text.length > maxSectionChars ? `${s.text.slice(0, maxSectionChars)}\n[section cut here for length]` : s.text;
      if (full || used + text.length > share || sections.length >= 99) {
        full = true;
        info.notUsed.push(s.heading);
        continue;
      }
      used += text.length;
      info.used++;
      sections.push({ id: `s${String(sections.length + 1)}`, path: doc.path, page: title, heading: s.heading, text });
    }
  }
  return { sections, perPage };
}

export async function runSundayLab(deps: LabDeps, opts: LabOptions): Promise<LabResult> {
  const { db, config } = deps;
  const settings = config.settings;
  const sl = settings.sundayLab;
  const repo = new LabRepository(db);
  const runId = deps.ids('run');
  const log = deps.logger.child({ runId, workflow: 'sunday-lab', slot: opts.slot.at });
  const deadline = AbortSignal.timeout(settings.budget.workflows['sunday-lab'].deadlineSeconds * 1000);
  const signal = opts.signal === undefined ? deadline : AbortSignal.any([opts.signal, deadline]);
  const warnings: string[] = [];
  const omissions: LabReport['omissions'] = [];

  db.prepare(`INSERT INTO workflow_runs (id, workflow_id, mode, config_version, started_at, status) VALUES (?, 'sunday-lab', ?, ?, ?, 'running')`)
    .run(runId, opts.mode, config.configVersion, deps.now().toISOString());
  const finish = (status: LabRunStatus, reason: string | null, extra: Partial<LabResult> = {}): LabResult => {
    db.prepare('UPDATE workflow_runs SET status = ?, finished_at = ?, summary_json = ?, error = ? WHERE id = ?')
      .run(status, deps.now().toISOString(), JSON.stringify({ slot: opts.slot, reportId: extra.report?.reportId ?? null, status: extra.report?.status ?? null, lesson: extra.report?.lesson?.id ?? null }), reason, runId);
    return { runId, status, reason, report: null, markdown: null, paths: null, ...extra };
  };

  const existing = repo.existingReport(opts.slot.at);
  if (existing !== null && existing.status !== 'no_input' && !opts.force) {
    return finish('skipped', `report ${existing.id} (revision ${String(existing.revision)}, ${existing.status}) already exists for this slot; use --force for a new revision`);
  }
  const holder = runId;
  if (!repo.acquireLease(opts.slot.at, holder, deps.now().toISOString(), new Date(deps.now().getTime() + sl.leaseSeconds * 1000).toISOString())) {
    return finish('skipped', 'another sunday-lab run holds the lease for this slot');
  }

  try {
    const day = (iso: string): string => localDate(new Date(iso), settings.timezone);
    // 1. Lesson (code): the user's choice, else the first curriculum lesson not yet covered.
    const curriculum = config.curriculum;
    const covered = repo.coveredLessons(opts.slot.at);
    const lesson = opts.lessonId === undefined ? curriculum.lessons.find((l) => !covered.has(l.id)) ?? null : curriculum.lessons.find((l) => l.id === opts.lessonId) ?? null;
    if (opts.lessonId !== undefined && lesson === null) throw new Error(`unknown lesson ${opts.lessonId}`);
    const number = lesson === null ? 0 : curriculum.lessons.indexOf(lesson) + 1;
    const levelTitle = (level: number): string => curriculum.levels.find((l) => l.level === level)?.title ?? `Level ${String(level)}`;
    const previousLessons = curriculum.lessons.filter((l) => covered.has(l.id) && l.id !== lesson?.id).map((l) => l.title).slice(-6);

    // 2. Documentation (code): index and pages, with stored copies when a fetch fails.
    let fetched: DocsFetchResult | null = null;
    if (lesson !== null) {
      fetched = await fetchDocs({ http: deps.http, docs: sl.docs, store: repo, now: deps.now, signal, userAgentToken: ROBOTS_PRODUCT_TOKEN }, lesson.pages);
      for (const p of [fetched.index, ...fetched.pages]) if (p.outcome === 'stored_copy' || p.outcome === 'unavailable') warnings.push(`${p.path}: ${p.outcome.replace('_', ' ')}${p.note === null ? '' : ` (${p.note})`}`);
    }
    const missingPages = fetched?.pages.filter((p) => p.page === null) ?? [];
    const { sections, perPage } = fetched === null || missingPages.length > 0 ? { sections: [] as Section[], perPage: new Map<string, { title: string; used: number; notUsed: string[] }>() } : buildSections(fetched, lesson as CurriculumLesson, sl.maxDocChars, sl.maxSectionChars);
    const sectionById = new Map(sections.map((s) => [s.id, s]));
    const sectionInput: DocSectionInput[] = sections.map((s) => ({ id: s.id, page: s.page, heading: s.heading, text: s.text }));
    const sourcesOf = (ids: readonly string[]): { path: string; page: string; heading: string }[] => ids.map((id) => sectionById.get(id)).filter((s) => s !== undefined).map((s) => ({ path: s.path, page: s.page, heading: s.heading }));

    const ledger = new BudgetLedger({ db, config: settings.budget, timeZone: settings.timezone, now: deps.now, ids: deps.ids });
    const roleCtx: RoleContext = {
      db, runId, llm: deps.llm, ledger, budget: opts.budget,
      model: (r) => modelFor(deps.models, r),
      maxOutputTokens: (r) => (r === 'technical-educator' ? sl.educatorMaxOutputTokens : r === 'lab-designer' ? sl.labDesignerMaxOutputTokens : sl.factCheckerMaxOutputTokens),
      maxRepairs: settings.budget.maxSchemaRepairsPerInvocation,
      ids: deps.ids, now: deps.now, logger: log, signal, useCache: true,
    };
    let cacheHits = 0;
    // Every design call keeps room for the Fact Checker, so whatever is written can be verified.
    const fcInputTokens = estimateTokens(loadPrompt(factCheckerRole.promptFile).text) + estimateTokens('x'.repeat(sl.maxDocChars + 20 * 450));
    const fcHold: BudgetHold = { requests: 1, inputTokens: fcInputTokens, outputTokens: sl.factCheckerMaxOutputTokens, costMicros: maxCostMicros(modelFor(deps.models, 'fact-checker').pricing, fcInputTokens, sl.factCheckerMaxOutputTokens) };
    const lessonCtx: LessonContext | null = lesson === null ? null : { title: lesson.title, level: lesson.level, levelTitle: levelTitle(lesson.level), position: `lesson ${String(number)} of ${String(curriculum.lessons.length)}` };

    // 3. Theory (Technical Educator).
    let theoryOut: LessonTheoryOutput | null = null;
    if (lessonCtx !== null && sections.length > 0) {
      if (signal.aborted) throw new Error('deadline reached');
      const res = await invokeRole(lessonEducatorRole, { lesson: lessonCtx, learner: LESSON_LEARNER, minutes: sl.theoryMinutes, previousLessons, sections: sectionInput, rules: THEORY_RULES }, roleCtx, fcHold);
      if (res.cacheHit === true) cacheHits++;
      if (res.data === null) warnings.push(`technical-educator produced no usable theory (${res.status}): ${truncate(res.errors.join('; '), 200)}`);
      else if (res.data.status === 'insufficient_evidence') warnings.push(`the Educator found the documentation insufficient for this lesson${res.data.missingEvidence.length === 0 ? '' : `: ${truncate(res.data.missingEvidence.join('; '), 200)}`}`);
      else theoryOut = res.data;
    }

    // 4. Lab (Lab Designer), code checks, one correction for wording-only failures.
    let design: LabDesignOutput | null = null;
    let safety: SafetyCheck[] = [];
    let correctedFor: string[] | null = null;
    let labNote: string | null = null;
    if (theoryOut !== null && lessonCtx !== null) {
      const labInput: LabDesignerInput = {
        lesson: lessonCtx, learner: LESSON_LEARNER, minutes: sl.labMinutes,
        theory: { title: theoryOut.title, objectives: theoryOut.objectives, headings: theoryOut.parts.map((p) => p.heading) },
        previousLessons, sections: sectionInput, rules: LAB_RULES, correction: null,
      };
      if (signal.aborted) throw new Error('deadline reached');
      const res = await invokeRole(labDesignerRole, labInput, roleCtx, fcHold);
      if (res.cacheHit === true) cacheHits++;
      if (res.data === null) labNote = `the Lab Designer produced no usable design (${res.status}): ${truncate(res.errors.join('; '), 200)}`;
      else if (res.data.status === 'insufficient_evidence') labNote = 'the Lab Designer found no feasible 30-minute exercise in these sections';
      else {
        design = res.data;
        safety = labSafetyChecks(design, { labMinutes: sl.labMinutes });
        const failed = safety.filter((c) => !c.passed);
        if (failed.length > 0 && failed.every((c) => c.kind === 'wording')) {
          correctedFor = failed.map((c) => c.name);
          const fix = await invokeRole(labDesignerRole, { ...labInput, correction: { previous: design, failedChecks: failed.map((c) => ({ name: c.name, detail: c.detail })) } }, roleCtx, fcHold);
          if (fix.cacheHit === true) cacheHits++;
          if (fix.data !== null && fix.data.status === 'ok') {
            design = fix.data;
            safety = labSafetyChecks(design, { labMinutes: sl.labMinutes });
          } else warnings.push(`the correction produced no usable design (${fix.status})${fix.errors.length === 0 ? '' : `: ${truncate(fix.errors.join('; '), 160)}`}`);
        }
      }
    }
    const labSafe = design !== null && safety.length > 0 && safety.every((c) => c.passed);

    // 5. Verification (code first, then one Fact Checker call).
    const statements: Statement[] = [];
    const add = (s: Omit<Statement, 'check' | 'verification' | 'explanation'>, problem: string | null): void => {
      const check = problem ?? deterministicClaimCheck({ text: s.text, evidenceIds: s.sectionIds }, new Map(s.sectionIds.filter((id) => sectionById.has(id)).map((id) => [id, sectionById.get(id)?.text ?? ''])));
      statements.push({ ...s, check, verification: 'pending', explanation: null });
    };
    if (theoryOut !== null) {
      for (const p of theoryOut.parts.flatMap((x) => x.paragraphs)) add({ ref: p.id, part: 'theory', text: p.text, kind: KIND[p.kind], sectionIds: p.sectionIds }, theoryTextProblem(p.text));
      for (const q of theoryOut.selfCheck) add({ ref: q.id, part: 'self_check', text: q.answer, kind: 'source_fact', sectionIds: q.sectionIds }, theoryTextProblem(`${q.question} ${q.answer}`));
    }
    if (design !== null && labSafe) for (const d of design.docClaims) add({ ref: d.id, part: 'lab', text: d.text, kind: 'source_fact', sectionIds: d.sectionIds }, null);
    const toVerify = statements.filter((s) => s.check === 'ok');
    let verified = false;
    if (toVerify.length > 0) {
      if (signal.aborted) throw new Error('deadline reached');
      const cited = new Set(toVerify.flatMap((s) => s.sectionIds));
      const fcInput: FactCheckInput = {
        claims: toVerify.map((s) => ({ claimId: s.ref, text: s.text, kind: s.kind, evidenceIds: s.sectionIds })),
        evidence: sections.filter((s) => cited.has(s.id)).map((s) => ({ evidenceId: s.id, itemTitle: `${s.page} › ${s.heading}`, access: 'full_text', excerpt: s.text, locator: s.heading })),
      };
      const fc = await invokeRole(factCheckerRole, fcInput, roleCtx);
      if (fc.cacheHit === true) cacheHits++;
      if (fc.data === null) warnings.push(`fact-checker produced no usable output (${fc.status}): ${truncate(fc.errors.join('; '), 200)}`);
      else {
        verified = true;
        const byRef = new Map(fc.data.assessments.map((a) => [a.claimId, a]));
        for (const s of toVerify) {
          const a = byRef.get(s.ref);
          if (a === undefined) continue;
          s.verification = a.status;
          s.explanation = a.explanation === '' ? null : truncate(a.explanation, 200);
        }
      }
    }
    const publishable = (s: Statement): boolean => s.verification === 'supported' || (s.kind !== 'source_fact' && s.verification === 'not_applicable');
    for (const s of statements) {
      if (!publishable(s)) omissions.push({ ref: s.ref, reason: `${s.part.replace('_', '-')} statement not used: ${s.check !== 'ok' ? s.check : s.verification}${s.explanation === null ? '' : ` (${s.explanation})`}` });
    }

    // 6. Theory as published: verified paragraphs only.
    const byRef = new Map(statements.map((s) => [s.ref, s]));
    const facts = statements.filter((s) => s.part === 'theory' && s.kind === 'source_fact');
    const supportedFacts = facts.filter((s) => s.verification === 'supported').length;
    const theoryOk = theoryOut !== null && verified && supportedFacts >= sl.minSupportedTheoryParagraphs && supportedFacts >= MIN_SUPPORTED_SHARE * facts.length;
    let theory: LessonTheory | null = null;
    if (theoryOk && theoryOut !== null) {
      const parts = theoryOut.parts.map((part) => ({
        heading: part.heading,
        paragraphs: part.paragraphs.filter((p) => { const s = byRef.get(p.id); return s !== undefined && publishable(s); })
          .map((p) => ({ ref: p.id, kind: p.kind, text: p.text, verification: byRef.get(p.id)?.verification ?? 'pending', sources: sourcesOf(p.sectionIds) })),
      })).filter((p) => p.paragraphs.length > 0);
      const readNext = [...new Set(theoryOut.readNext)].map((id) => sectionById.get(id)).filter((s) => s !== undefined);
      const pagesRead = [...new Set(readNext.map((s) => s.path))].map((path) => ({ path, page: readNext.find((s) => s.path === path)?.page ?? path, url: readerUrl(sl.docs, path), headings: readNext.filter((s) => s.path === path).map((s) => s.heading) }));
      theory = {
        title: theoryOut.title, summary: theoryOut.summary, minutes: sl.theoryMinutes, objectives: theoryOut.objectives, parts, readNext: pagesRead,
        selfCheck: theoryOut.selfCheck.filter((q) => byRef.get(q.id)?.verification === 'supported').map((q) => ({ ref: q.id, question: q.question, answer: q.answer, verification: 'supported' as const, sources: sourcesOf(q.sectionIds) })),
      };
    }

    // 7. Lab outcome and status.
    const labStatements = statements.filter((s) => s.part === 'lab');
    let labOutcome: LabReport['labOutcome'];
    if (theoryOut === null) labOutcome = { status: 'not_attempted', reason: 'no theory to build on', correctedFor };
    else if (design === null) labOutcome = { status: 'not_designed', reason: labNote ?? 'no lab was designed', correctedFor };
    else if (!labSafe) labOutcome = { status: 'withheld', reason: `failed checks: ${safety.filter((c) => !c.passed).map((c) => c.name).join(', ')}`, correctedFor };
    else if (labStatements.some((s) => s.verification === 'contradicted') || !labStatements.some((s) => s.verification === 'supported')) labOutcome = { status: 'not_verified', reason: 'its statements about Claude Code were not verified against the documentation', correctedFor };
    else if (!theoryOk) labOutcome = { status: 'not_verified', reason: 'the theory was not verified, so the lesson is not published', correctedFor };
    else labOutcome = { status: 'published', reason: null, correctedFor };

    let status: LabReport['status'];
    let statusReason: string | null = null;
    if (lesson === null) {
      status = 'no_input';
      statusReason = `every lesson of the curriculum (${String(curriculum.lessons.length)}) is covered; add lessons to config/curriculum.json or repeat one with --lesson`;
    } else if (missingPages.length > 0) {
      status = 'source_unavailable';
      statusReason = missingPages.map((p) => `${p.path}: ${p.note ?? 'unavailable'}`).join('; ');
    } else if (!theoryOk) {
      status = 'insufficient_evidence';
      statusReason = theoryOut === null ? 'no theory was written' : !verified ? 'verification did not run' : `${String(supportedFacts)} of ${String(facts.length)} documentation statements verified (at least ${String(sl.minSupportedTheoryParagraphs)} and half are required)`;
    } else if (labOutcome.status === 'published') status = 'published';
    else {
      status = 'partial';
      statusReason = `lab ${labOutcome.status.replace('_', ' ')}${labOutcome.reason === null ? '' : `: ${labOutcome.reason}`}`;
    }

    // 8. Assemble.
    const reportId = deps.ids('report');
    const revision = existing === null ? 1 : existing.revision + 1;
    const labId = deps.ids('lab');
    const models = Object.fromEntries(LAB_ROLES.map((r) => [r, deps.models[r]?.model ?? 'none']));
    let spec: LabSpec | null = null;
    if (status === 'published' && design !== null && theory !== null) {
      const labMinutes = design.steps.reduce((n, s) => n + s.minutes, 0);
      const metricNames = new Set(design.metrics.map((m) => m.name));
      spec = {
        labId, title: design.title, summary: design.summary, progressStatus: 'not_started', totalMinutes: theory.minutes + labMinutes, labMinutes,
        objectives: design.objectives, prerequisites: design.prerequisites, setup: design.setup, steps: design.steps, files: design.files, metrics: design.metrics,
        acceptanceCriteria: design.acceptanceCriteria.map((a) => ({ text: a.text, metric: a.metric !== null && metricNames.has(a.metric) ? a.metric : null })),
        pitfalls: design.pitfalls, stretch: design.stretch,
        docClaims: labStatements.filter((s) => s.verification === 'supported').map((s) => ({ ref: s.ref, text: s.text, verification: 'supported' as const, sources: sourcesOf(s.sectionIds) })),
      };
    }
    const docPage = (d: FetchedDoc): LabReport['documentation']['pages'][number] => {
      const info = perPage.get(d.path);
      return {
        path: d.path, title: info?.title ?? fetched?.entries?.find((e) => e.path === d.path)?.title ?? d.path, url: d.url, outcome: d.outcome, note: d.note,
        retrievedAt: d.page === null ? null : new Date(d.page.lastRetrievedAt).toISOString(), contentHash: d.page?.contentHash ?? null,
        sectionsUsed: info?.used ?? 0, sectionsNotUsed: info?.notUsed ?? [],
      };
    };
    const retrieved = (fetched?.pages ?? []).flatMap((p) => (p.page === null ? [] : [p.page.lastRetrievedAt])).sort();
    const run = ledger.runUsage(runId);
    const report = labReportSchema.parse({
      schemaVersion: LAB_REPORT_SCHEMA_VERSION, reportId, workflowId: 'sunday-lab', runId, revision, generatedAt: deps.now().toISOString(),
      slotDate: opts.slot.date, timezone: settings.timezone, status, statusReason,
      llm: { provider: deps.llm.provider, synthetic: deps.llm.synthetic, models },
      lesson: lesson === null ? null : { id: lesson.id, title: lesson.title, level: lesson.level, levelTitle: levelTitle(lesson.level), number, total: curriculum.lessons.length, chosenBy: opts.lessonId === undefined ? 'curriculum' : 'user' },
      documentation: {
        asOf: retrieved.length === 0 || missingPages.length > 0 ? null : day(retrieved[retrieved.length - 1] ?? ''),
        index: { outcome: fetched?.index.outcome ?? 'unavailable', note: fetched === null ? 'not needed: no lesson' : fetched.index.note },
        pages: (fetched?.pages ?? []).map(docPage),
      },
      theory, lab: spec, labOutcome, safety, omissions, warnings,
      usageSummary: {
        paidCalls: run.requests, cacheHits, committedCostMicros: run.committedCostMicros, actualCostMicros: run.actualCostMicros, inputTokens: run.inputTokens, outputTokens: run.outputTokens,
        uncertainReservations: run.uncertain, monthToDateCommittedMicros: ledger.monthUsage().committedCostMicros, pricing: deps.llm.synthetic ? 'synthetic' : 'configured',
      },
    });
    const integrity = labIntegrityErrors(report);
    if (integrity.length > 0) throw new Error(`report failed integrity checks: ${integrity.join('; ')}`);
    const markdown = renderLabMarkdown(report);

    // 9. Persist the report, the lesson, every checked statement and the lab (not_started) atomically.
    const at = deps.now().toISOString();
    const paths = opts.dryRun ? null : reportPaths(deps.reportsDir, 'labs', opts.slot.date, revision);
    const shown = new Set([...(theory?.parts.flatMap((p) => p.paragraphs.map((x) => x.ref)) ?? []), ...(theory?.selfCheck.map((q) => q.ref) ?? []), ...(spec?.docClaims.map((d) => d.ref) ?? [])]);
    transaction(db, () => {
      repo.insertReport({ id: reportId, slot: opts.slot.at, revision, runId, configVersion: config.configVersion, status: report.status, windowStart: opts.slot.previous, windowEnd: opts.slot.at, jsonPath: paths?.json ?? null, markdownPath: paths?.markdown ?? null, at: report.generatedAt });
      if (lesson !== null) repo.saveLessonReport({ reportId, lessonId: lesson.id, slot: opts.slot.at, status: report.status, at });
      for (const s of statements) {
        repo.saveDocClaim({ id: deps.ids('claim'), runId, reportId, part: s.part, ref: s.ref, text: s.text, kind: s.kind, sources: s.sectionIds.map((id) => ({ section: id, ...sourcesOf([id])[0], pageId: fetched?.pages.find((p) => p.path === sectionById.get(id)?.path)?.page?.id ?? null })), check: s.check, verification: s.verification, explanation: s.explanation, published: shown.has(s.ref), at });
      }
      if (spec !== null) repo.saveLab({ id: labId, reportId, slot: opts.slot.at, title: spec.title, specJson: JSON.stringify(spec), at });
      if (paths !== null) writeReportFiles(paths, `${JSON.stringify(report, null, 2)}\n`, markdown);
    });
    log.info('sunday lab finished', { reportStatus: report.status, lesson: lesson?.id ?? null, paidCalls: report.usageSummary.paidCalls });
    return finish('success', null, { report, markdown, paths });
  } catch (error) {
    const cancelled = signal.aborted;
    const message = error instanceof Error ? error.message : String(error);
    log.error('sunday lab failed', { error: message });
    return finish(cancelled ? 'cancelled' : 'failed', cancelled ? `deadline or cancellation: ${message}` : message);
  } finally {
    repo.releaseLease(opts.slot.at, holder);
  }
}

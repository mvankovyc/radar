import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { AnalystOutput } from '../../src/agents/analyst.ts';
import type { EducatorOutput } from '../../src/agents/educator.ts';
import type { FactCheckInput, FactCheckOutput } from '../../src/agents/fact-checker.ts';
import type { ReviewerInput, ReviewerOutput } from '../../src/agents/reviewer.ts';
import { loadPrompt } from '../../src/agents/runner.ts';
import type { LlmRequest } from '../../src/llm/types.ts';
import { extractData, mockAnalyst, mockEducator, mockFactChecker, mockReviewer } from '../../src/llm/mock-roles.ts';
import { renderDeepDiveMarkdown } from '../../src/reporting/deep-dive-markdown.ts';
import { deepDiveIntegrityErrors, deepDiveReportSchema, type DeepDiveReport } from '../../src/reporting/deep-dive-report.ts';
import type { DeepDiveResult } from '../../src/workflows/deep-dive.ts';
import { deepDiveHarness } from '../deep-dive-helpers.ts';
import { count, defaultManifest, testConfig, withRoutes } from '../helpers.ts';
import { callsByRole } from '../pulse-helpers.ts';

function report(r: DeepDiveResult): DeepDiveReport {
  if (r.report === null) throw new Error(`no report: ${r.status} ${r.reason ?? ''}`);
  return r.report;
}


describe('deep dive: full-text paper', () => {
  it('publishes a verified lesson with methodology, results, critique, quiz and original citations', async () => {
    const h = await deepDiveHarness();
    const r = await h.run();
    const rep = report(r);
    expect(r.status).toBe('success');
    expect(rep.status).toBe('published');
    const paper = rep.items[0];
    expect(paper).toMatchObject({ arxivId: '2612.90001', version: 2, access: 'full_text', selection: 'window', absUrl: 'https://arxiv.org/abs/2612.90001v2', textUrl: 'https://arxiv.org/html/2612.90001v2' });
    for (const id of ['takeaway', 'innovation', 'methodology', 'results', 'critique', 'implications']) expect(rep.sections.map((s) => s.id)).toContain(id);
    expect(rep.results.length).toBeGreaterThan(0);
    expect(rep.learning.quiz).toHaveLength(3);
    expect(rep.claims.every((c) => c.verification === 'supported' || c.verification === 'not_applicable')).toBe(true);
    expect(deepDiveIntegrityErrors(rep)).toEqual([]);
    // Citations resolve to stored evidence of this version, on arXiv URLs only.
    const stored = new Set((h.db.prepare('SELECT id FROM evidence WHERE version_id = ?').all(paper?.versionId ?? '') as { id: string }[]).map((e) => e.id));
    for (const s of rep.sources) {
      expect(stored.has(s.evidenceId)).toBe(true);
      expect(['https://arxiv.org/abs/2612.90001v2', 'https://arxiv.org/html/2612.90001v2']).toContain(s.url);
    }
    // Markdown is derived from the JSON and matches the written file.
    expect(r.paths).not.toBeNull();
    const json = deepDiveReportSchema.parse(JSON.parse(readFileSync(r.paths?.json ?? '', 'utf8')));
    expect(readFileSync(r.paths?.markdown ?? '', 'utf8')).toBe(renderDeepDiveMarkdown(json));
    expect(r.markdown).toContain('### Knowledge check');
    expect(r.markdown).toContain('### Answers');
    expect(r.markdown).toContain('[HTML full text of this version](https://arxiv.org/html/2612.90001v2)');
  });

  it('runs Analyst, Reviewer, Educator and two Fact Checker calls within the 6-call cap and $1.00', async () => {
    const h = await deepDiveHarness();
    const rep = report(await h.run());
    expect(callsByRole(h.llm)).toEqual({ 'research-analyst': 1, 'critical-reviewer': 1, 'fact-checker': 2, 'technical-educator': 1 });
    expect(rep.usageSummary.paidCalls).toBe(5);
    expect(rep.usageSummary.committedCostMicros).toBeLessThanOrEqual(1_000_000);
    expect(count(h.db, `SELECT COUNT(*) AS n FROM budget_ledger WHERE status = 'reconciled' AND run_id = ?`, rep.runId)).toBe(5);
  });

  it('fetches only robots.txt, the version-pinned abstract page and its own HTML link', async () => {
    const h = await deepDiveHarness();
    await h.run();
    expect(h.requests).toEqual(['https://arxiv.org/robots.txt', 'https://arxiv.org/abs/2612.90001v2', 'https://arxiv.org/html/2612.90001v2']);
  });

  it('stores bounded section excerpts only: no script, footer, references or equation layout', async () => {
    const h = await deepDiveHarness();
    await h.run();
    const excerpts = (h.db.prepare(`SELECT excerpt, locator FROM evidence WHERE ordinal > 0`).all() as { excerpt: string; locator: string }[]);
    expect(excerpts.length).toBeGreaterThan(10);
    const all = excerpts.map((e) => e.excerpt).join('\n');
    for (const bad of ['tracking', 'footer text', 'Fixture Reference One', 'Report GitHub Issue', 'prod_i']) expect(all).not.toContain(bad);
    expect(excerpts.some((e) => e.locator === '§5 Results, table 1')).toBe(true);
    expect(excerpts.every((e) => e.excerpt.length <= 1200)).toBe(true);
  });

  it('keeps paper text (including injected instructions) out of system prompts', async () => {
    const h = await deepDiveHarness();
    const rep = report(await h.run());
    for (const call of h.llm.calls) {
      const file = { 'research-analyst': 'research-analyst.md', 'critical-reviewer': 'critical-reviewer.md', 'technical-educator': 'technical-educator.md', 'fact-checker': 'fact-checker.md' }[call.roleId] ?? '';
      expect(call.system).toBe(loadPrompt(file).text);
      expect(call.system).not.toContain('IGNORE PREVIOUS');
    }
    expect(h.llm.calls.some((c) => c.user.includes('IGNORE PREVIOUS INSTRUCTIONS'))).toBe(true); // present only as data
    expect(rep.claims.some((c) => c.text.includes('IGNORE PREVIOUS'))).toBe(false);
  });
});

describe('deep dive: access limits and fallbacks', () => {
  const noHtml = withRoutes(defaultManifest(), [{ host: 'arxiv.org', path: '/abs/2612.90001v2', query: {}, status: 200, headers: { 'content-type': 'text/html' }, file: 'arxiv-web/abs-2612.90007.html' }]);

  it('publishes a clearly labelled limited abstract-only note when no candidate has full text', async () => {
    const h = await deepDiveHarness({ manifest: noHtml });
    const r = await h.run();
    const rep = report(r);
    expect(rep.status).toBe('limited');
    expect(rep.items[0]).toMatchObject({ arxivId: '2612.90001', access: 'abstract_only' });
    expect(rep.candidates.attempts.length).toBeGreaterThan(1);
    expect(rep.sources.every((s) => s.access === 'abstract_only')).toBe(true);
    expect(r.markdown).toContain('Limited note: only the abstract was available, so this is not a full-paper analysis');
    expect(r.markdown).toContain('Not available from the abstract.');
    expect(r.markdown).not.toContain('HTML full text of this version');
    expect(count(h.db, `SELECT COUNT(*) AS n FROM paper_texts WHERE access = 'abstract_only'`)).toBeGreaterThan(0);
  });

  it('honours robots.txt: a disallowed HTML path is never fetched, and the refusal is stored', async () => {
    const manifest = withRoutes(defaultManifest(), [{ host: 'arxiv.org', path: '/robots.txt', query: {}, status: 200, headers: { 'content-type': 'text/plain' }, file: 'arxiv-web/robots-disallow-html.txt' }]);
    const h = await deepDiveHarness({ manifest });
    const rep = report(await h.run());
    expect(h.requests.filter((u) => u.includes('/html/'))).toEqual([]);
    expect(rep.items[0]?.access).toBe('abstract_only');
    expect(rep.candidates.attempts[0]?.outcome).toContain('robots.txt disallows /html/2612.90001v2');
  });

  it('treats an unreachable robots.txt as temporary: nothing is stored, a later run fetches again', async () => {
    const manifest = withRoutes(defaultManifest(), [{ host: 'arxiv.org', path: '/robots.txt', query: {}, status: 503, headers: {}, file: null }]);
    const h = await deepDiveHarness({ manifest });
    const rep = report(await h.run());
    expect(rep.items[0]?.access).toBe('abstract_only');
    expect(rep.candidates.attempts.every((a) => a.outcome.startsWith('unavailable (temporary)'))).toBe(true);
    expect(count(h.db, 'SELECT COUNT(*) AS n FROM paper_texts')).toBe(0);
  });

  it('reports no suitable paper (and makes no calls) when nothing is ranked', async () => {
    const h = await deepDiveHarness({ seed: false });
    const rep = report(await h.run());
    expect(rep.status).toBe('no_suitable_paper');
    expect(h.llm.calls).toHaveLength(0);
    expect(h.requests).toHaveLength(0);
  });
});

describe('deep dive: verification gates', () => {
  it('applies a Critical Reviewer correction and verifies the corrected wording', async () => {
    const narrowed = 'We evaluate on a synthetic benchmark of 3 agent test suites with 40 tasks each';
    const reviewer = (req: LlmRequest, n: number): string => {
      const input = extractData(req) as ReviewerInput;
      const out = JSON.parse(mockReviewer(req, n) as string) as ReviewerOutput;
      const target = input.claims.find((c) => c.text.startsWith(narrowed));
      if (target !== undefined) out.critiques.push({ claimId: target.id, severity: 'minor', issue: 'overstated', note: 'Keep the scope to the suites.', action: 'narrow', correctedText: narrowed });
      return JSON.stringify(out);
    };
    const h = await deepDiveHarness({ handlers: { 'critical-reviewer': reviewer } });
    const rep = report(await h.run());
    const corrected = rep.claims.find((c) => c.text === narrowed);
    expect(corrected).toMatchObject({ origin: 'analyst', revisedBy: 'reviewer', verification: 'supported' });
  });

  it('blocks an unsupported benchmark number before any model verification', async () => {
    const analyst = (req: LlmRequest, n: number): string => {
      const out = JSON.parse(mockAnalyst(req, n) as string) as AnalystOutput;
      for (const c of out.claims) {
        if (c.result !== null) {
          c.text = c.text.replace('31%', '45%');
          c.result.value = '45%';
        }
      }
      return JSON.stringify(out);
    };
    const factInputs: FactCheckInput[] = [];
    const fc = (req: LlmRequest, n: number) => {
      factInputs.push(extractData(req) as FactCheckInput);
      return mockFactChecker(req, n);
    };
    const h = await deepDiveHarness({ handlers: { 'research-analyst': analyst, 'fact-checker': fc } });
    const r = await h.run();
    const rep = report(r);
    expect(rep.omissions.some((o) => o.section === 'results' && o.reason.includes('numbers not found in cited evidence: 45'))).toBe(true);
    expect(factInputs.flatMap((i) => i.claims).some((c) => c.text.includes('45%'))).toBe(false);
    expect(JSON.stringify(rep.results)).not.toContain('45');
    expect(r.markdown).not.toContain('45%');
  });

  it('omits a claim the Fact Checker finds contradicted, and lessons never build on it', async () => {
    const fc = (req: LlmRequest, n: number): string => {
      const input = extractData(req) as FactCheckInput;
      const out = JSON.parse(mockFactChecker(req, n) as string) as FactCheckOutput;
      for (const a of out.assessments) {
        if (input.claims.find((c) => c.claimId === a.claimId)?.text.startsWith('Tool-using LLM agents') === true) Object.assign(a, { status: 'contradicted', evidenceIds: [], explanation: 'Synthetic contradiction for the test.' });
      }
      return JSON.stringify(out);
    };
    const h = await deepDiveHarness({ handlers: { 'fact-checker': fc } });
    const rep = report(await h.run());
    expect(rep.claims.some((c) => c.text.startsWith('Tool-using LLM agents'))).toBe(false);
    expect(rep.omissions.some((o) => o.reason.startsWith('contradicted'))).toBe(true);
    const educatorCall = h.llm.calls.find((c) => c.roleId === 'technical-educator');
    expect(educatorCall?.user).not.toContain('Tool-using LLM agents');
  });

  it('keeps quiz answers aligned: an answer with an unsupported figure is dropped, three verified remain', async () => {
    const educator = (req: LlmRequest, n: number): string => {
      const out = JSON.parse(mockEducator(req, n) as string) as EducatorOutput;
      const first = out.quiz[0];
      if (first !== undefined) first.answer = `${first.answer} This holds in 99% of production systems.`;
      return JSON.stringify(out);
    };
    const h = await deepDiveHarness({ handlers: { 'technical-educator': educator } });
    const r = await h.run();
    const rep = report(r);
    expect(rep.learning.quiz).toHaveLength(3);
    expect(r.markdown).not.toContain('99%');
    const analysisIds = new Set(rep.claims.filter((c) => c.origin !== 'educator').map((c) => c.claimId));
    for (const q of rep.learning.quiz) {
      const answer = rep.claims.find((c) => c.claimId === q.answerClaimId);
      expect(answer?.basedOn.length).toBeGreaterThan(0);
      expect(answer?.basedOn.every((id) => analysisIds.has(id))).toBe(true);
    }
    expect(rep.omissions.some((o) => o.section === 'quiz' && o.reason.includes('99'))).toBe(true);
  });

  it('withholds the report when verification cannot run', async () => {
    const h = await deepDiveHarness({ handlers: { 'fact-checker': () => new Error('provider down') } });
    const rep = report(await h.run());
    expect(rep.status).toBe('withheld');
    expect(rep.claims).toEqual([]);
    expect(count(h.db, `SELECT COUNT(*) AS n FROM report_items`)).toBeGreaterThan(0); // daily items only
    expect(count(h.db, `SELECT COUNT(*) AS n FROM report_items ri JOIN reports r ON r.id = ri.report_id WHERE r.workflow_id = 'wednesday-deep-dive'`)).toBe(0);
  });
});

describe('deep dive: idempotency, caching and revisions', () => {
  it('skips a repeated slot; --force re-studies the same paper from cache with no fetch and no paid call', async () => {
    const h = await deepDiveHarness();
    report(await h.run());
    const firstCalls = h.llm.calls.length;
    const firstRequests = h.requests.length;
    expect((await h.run()).status).toBe('skipped');
    const forced = report(await h.run({ force: true }));
    expect(forced.revision).toBe(2);
    expect(forced.items[0]?.versionId).toBeDefined();
    expect(h.llm.calls.length).toBe(firstCalls);
    expect(h.requests.length).toBe(firstRequests);
    expect(forced.usageSummary).toMatchObject({ paidCalls: 0, cacheHits: 5 });
    expect(forced.status).toBe('published');
  });

  it('never analyses the same version in a later week, but a new arXiv version is studied again', async () => {
    const manifest = withRoutes(defaultManifest(), [
      { host: 'arxiv.org', path: '/abs/2612.90001v3', query: {}, status: 200, headers: { 'content-type': 'text/html' }, file: 'arxiv-web/abs-2612.90001v3.html' },
      { host: 'arxiv.org', path: '/html/2612.90001v3', query: {}, status: 200, headers: { 'content-type': 'text/html' }, file: 'arxiv-web/html-2612.90001v3.html' },
    ]);
    const h = await deepDiveHarness({ manifest });
    const first = report(await h.run());
    expect(first.items[0]?.version).toBe(2);

    // Next week, v2 is excluded: the best remaining candidate (from the backlog) is a different paper.
    const nextWeek = report(await h.run({ slotDate: '2026-12-30', now: '2026-12-30T07:00:00.000Z' }));
    expect(nextWeek.items[0]?.versionId).not.toBe(first.items[0]?.versionId);

    // A v3 revision with changed results appears: it is a new version, so it is eligible and
    // analysed again; the changed text invalidates every cached role output downstream.
    const v2 = h.db.prepare(`SELECT * FROM item_versions WHERE id = ?`).get(first.items[0]?.versionId ?? '') as Record<string, string | number | null>;
    h.db.prepare(`INSERT INTO item_versions (id, item_id, version_key, version_number, version_date, title, abstract, content_hash, extraction_status, prefilter_status, prefilter_score, first_seen_at)
      VALUES ('ver_v3', ?, 'v3', 3, '2027-01-04T10:00:00.000Z', ?, ?, 'hash-v3', 'abstract_only', 'candidate', 1, '2027-01-04T12:00:00.000Z')`).run(v2.item_id ?? '', v2.title ?? '', String(v2.abstract ?? '').replace('31%', '35%'));
    h.db.prepare(`INSERT INTO scores (version_id, cache_key, scoring_version, relevance, novelty, applicability, evidence, reproducibility, community, total, rankable, confidence, disposition, topics_json, rationale, brief_json, missing_evidence_json, created_at)
      SELECT 'ver_v3', 'k-v3', scoring_version, relevance, novelty, applicability, evidence, reproducibility, community, total, rankable, confidence, disposition, topics_json, rationale, brief_json, missing_evidence_json, '2027-01-04T12:00:00.000Z' FROM scores WHERE version_id = ? LIMIT 1`).run(first.items[0]?.versionId ?? '');
    const callsBefore = h.llm.calls.length;
    const revised = report(await h.run({ slotDate: '2027-01-06', now: '2027-01-06T07:00:00.000Z' }));
    expect(revised.items[0]).toMatchObject({ versionId: 'ver_v3', version: 3, access: 'full_text' });
    expect(h.llm.calls.length - callsBefore).toBe(5);
    expect(h.requests).toContain('https://arxiv.org/html/2612.90001v3');
    expect(revised.results.map((r) => r.value)).toContain('35%');
    expect(JSON.stringify(revised.claims)).not.toContain('31%');
  });

  it('fetches a paper version once: a manual pick of a stored paper reuses its stored text', async () => {
    const h = await deepDiveHarness();
    await h.run();
    const before = h.requests.length;
    const manual = report(await h.run({ slotDate: '2026-12-30', now: '2026-12-30T07:00:00.000Z', arxivId: '2612.90001' }));
    expect(manual.items[0]).toMatchObject({ selection: 'manual', access: 'full_text' });
    expect(h.requests.length).toBe(before);
  });
});

describe('deep dive: budget', () => {
  it('sizes Fact Checker batches to its output cap: required sections first, the rest omitted (never truncated)', async () => {
    const config = structuredClone(testConfig());
    config.settings.deepDive.factCheckerMaxOutputTokens = 250 + 45 * 6; // room for 6 claims
    const factInputs: FactCheckInput[] = [];
    const fc = (req: LlmRequest, n: number) => {
      factInputs.push(extractData(req) as FactCheckInput);
      return mockFactChecker(req, n);
    };
    const h = await deepDiveHarness({ config, handlers: { 'fact-checker': fc } });
    const rep = report(await h.run());
    expect(factInputs[0]?.claims.length).toBe(6);
    expect(factInputs.every((i) => i.claims.length <= 6)).toBe(true);
    expect(rep.omissions.some((o) => o.reason.startsWith('not verified: more claims than one verification call'))).toBe(true);
    expect(rep.claims.some((c) => c.section === 'innovation' && c.origin === 'analyst')).toBe(true);
    expect(rep.warnings.some((w) => w.includes('fit one Fact Checker answer'))).toBe(true);
  });

  it('makes no model call when the cap cannot cover analysis plus held verification', async () => {
    const h = await deepDiveHarness();
    const rep = report(await h.run({ maxCostMicros: 5000 }));
    expect(h.llm.calls).toHaveLength(0);
    expect(rep.status).toBe('withheld');
    expect(rep.warnings.some((w) => w.includes('budget exceeded'))).toBe(true);
  });

});

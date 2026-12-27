import type { AnalysisSection, AnalystClaim, AnalystInput, AnalystOutput } from '../agents/analyst.ts';
import type { EducatorInput, EducatorOutput, LessonSection } from '../agents/educator.ts';
import type { FactCheckInput, FactCheckOutput } from '../agents/fact-checker.ts';
import type { LabDesignerInput, LabDesignOutput } from '../agents/lab-designer.ts';
import type { LessonEducatorInput, LessonTheoryOutput } from '../agents/lesson-educator.ts';
import type { ReviewerOutput } from '../agents/reviewer.ts';
import type { ScoutBriefInput, ScoutBriefOutput, ScoutInput, ScoutScoreOutput } from '../agents/scout.ts';
import type { TrendAnalystInput, TrendAnalystOutput, TrendItem, TrendTheme } from '../agents/trend-analyst.ts';
import type { LlmRequest } from './types.ts';
import type { MockHandler } from './mock.ts';

/**
 * Deterministic stand-ins for the Scout and Fact Checker, used by --fixture runs and tests.
 * They exercise the pipeline; they are not judgments. The Scout "summary" is the abstract's
 * first sentence (extractive), so even on real records it never states anything the source
 * does not. Reports produced with these handlers are labelled synthetic.
 */

export function extractData(request: LlmRequest): unknown {
  const m = /<data>\n([\s\S]*?)\n<\/data>/.exec(request.user);
  if (m?.[1] === undefined) throw new Error('mock: request has no <data> block');
  return JSON.parse(m[1]) as unknown;
}

function firstSentence(text: string): string {
  const m = /^(.{20,440}?[.!?])(\s|$)/s.exec(text.trim());
  return (m?.[1] ?? text.trim().slice(0, 440)).trim();
}

const PRIORITY_POINTS: Record<string, number> = { critical: 2, high: 1, medium: 0, low: -1 };

/** Stage 1: compact component scores (no prose). */
export const mockScoutScores: MockHandler = (request) => {
  const input = extractData(request) as ScoutInput;
  const priority = new Map(input.taxonomy.map((t) => [t.id, t.priority]));
  const out: ScoutScoreOutput = {
    status: 'ok',
    items: input.candidates.map((c) => {
      const topics = c.prefilterTopics.filter((t) => priority.has(t)).slice(0, 4);
      if (c.abstract === null) return { id: c.id, topics, scores: [null, null, null, null, null], confidence: 'low', disposition: 'skip' };
      const text = `${c.title} ${c.abstract}`;
      const points = topics.reduce((sum, t) => sum + (PRIORITY_POINTS[priority.get(t) ?? 'medium'] ?? 0), 0);
      const relevance = topics.length === 0 ? 3 : Math.max(0, Math.min(10, 5 + points));
      const applicability = /benchmark|evaluat|test|production|framework|tool|agent/i.test(text) ? 8 : 5;
      const evidence = /\d/.test(c.abstract) ? 6 : 4;
      const reproducibility = /\bcode\b|open-source|github|we release/i.test(text) ? 7 : null;
      return {
        id: c.id, topics, scores: [relevance, 6, applicability, evidence, reproducibility],
        confidence: c.abstractTruncated ? 'low' : 'medium', disposition: relevance >= 7 ? 'daily' : 'archive',
      };
    }),
  };
  return JSON.stringify(out);
};

/** Stage 2: extractive briefs for the shortlist (first sentence of the abstract). */
export const mockScoutBriefs: MockHandler = (request) => {
  const input = extractData(request) as ScoutBriefInput;
  const out: ScoutBriefOutput = {
    status: 'ok',
    items: input.candidates.map((c) => ({
      id: c.id,
      rationale: `Mock heuristic: ${String(c.topics.length)} topic(s); not a model judgment.`,
      missingEvidence: /\bcode\b|open-source|github|we release/i.test(`${c.title} ${c.abstract ?? ''}`) ? [] : ['code or artifact availability'],
      brief: c.abstract === null ? null : {
        contribution: firstSentence(c.abstract),
        engineeringRelevance: `Relevant to ${c.topics.join(', ')} work in engineering practice.`,
        caveat: 'Assessment based on the abstract only; any results are author-reported.',
        evidenceIds: c.evidenceIds.slice(0, 1),
      },
    })),
  };
  return JSON.stringify(out);
};

/** The Scout role has two stages; the request's schema name says which one is asked for. */
export const mockScout: MockHandler = (request, attempt) =>
  request.schema.name === 'research_scout_briefs' ? mockScoutBriefs(request, attempt) : mockScoutScores(request, attempt);

function normalize(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}%.]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

export const mockFactChecker: MockHandler = (request) => {
  const input = extractData(request) as FactCheckInput;
  const evidence = new Map(input.evidence.map((e) => [e.evidenceId, normalize(e.excerpt)]));
  const out: FactCheckOutput = {
    status: 'ok',
    assessments: input.claims.map((claim) => {
      const text = normalize(claim.text);
      const hit = claim.evidenceIds.find((id) => {
        const ex = evidence.get(id);
        return ex !== undefined && ex.includes(text.replace(/\.$/, ''));
      });
      if (hit !== undefined) return { claimId: claim.claimId, status: 'supported', evidenceIds: [hit], explanation: 'Mock: claim text appears verbatim in the excerpt.', proposedCorrection: null };
      const interpretive = claim.kind === 'interpretation' || claim.kind === 'recommendation' || claim.kind === 'illustrative_example';
      if (interpretive && !/\d/.test(claim.text)) return { claimId: claim.claimId, status: 'not_applicable', evidenceIds: [], explanation: 'Mock: interpretive statement without factual figures.', proposedCorrection: null };
      return { claimId: claim.claimId, status: 'unverifiable', evidenceIds: [], explanation: 'Mock: claim text not found in the excerpt.', proposedCorrection: null };
    }),
  };
  return JSON.stringify(out);
};

function sentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+(?=[A-Z])/).map((x) => x.trim()).filter((x) => x.length >= 25 && x.length <= 290);
}

const SECTION_PATTERNS: [AnalysisSection, RegExp][] = [
  ['problem', /introduction|motivation/i],
  ['prior_approaches', /related work|background|prior/i],
  ['mechanism', /method|approach|design|architecture|system|overview/i],
  ['methodology', /evaluat|experiment|setup/i],
  ['limitations', /limitation|discussion|threat/i],
];

/** Mock Analyst: one verbatim sentence per section from the excerpts (extractive, not a judgment). */
export const mockAnalyst: MockHandler = (request) => {
  const input = extractData(request) as AnalystInput;
  const claims: AnalystClaim[] = [];
  const add = (section: AnalysisSection, kind: AnalystClaim['kind'], text: string, evidenceId: string, result: AnalystClaim['result'] = null): void => {
    if (claims.length < 24 && !claims.some((c) => c.text === text)) claims.push({ id: `a${String(claims.length + 1)}`, section, kind, text, evidenceIds: [evidenceId], result });
  };
  const abstract = input.evidence[0];
  const first = abstract === undefined ? undefined : sentences(abstract.text)[0];
  if (abstract === undefined || first === undefined) return JSON.stringify({ status: 'insufficient_evidence', claims: [], missingInformation: ['no readable abstract or text'] } satisfies AnalystOutput);
  add('innovation', 'source_fact', first, abstract.evidenceId);
  for (const [section, re] of SECTION_PATTERNS) {
    const unit = input.evidence.find((e) => e.kind === 'paragraph' && re.test(e.locator));
    if (unit === undefined) continue;
    const all = sentences(unit.text);
    const text = all.find((x) => section !== 'limitations' || /limit|only|however|not/i.test(x)) ?? all[0];
    if (text !== undefined) add(section, 'source_fact', text, unit.evidenceId);
  }
  for (const unit of input.evidence) {
    const text = sentences(unit.text).find((x) => /\d+(\.\d+)?\s?%/.test(x));
    const value = text === undefined ? undefined : /\d+(\.\d+)?\s?%/.exec(text)?.[0];
    if (text !== undefined && value !== undefined) {
      add('results', 'author_reported_result', text, unit.evidenceId, { metric: 'reported result', value, unit: null, baseline: null, condition: null });
      break;
    }
  }
  const artifact = input.evidence.find((e) => /\bcode\b|release|github|open-source/i.test(e.text));
  const artifactText = artifact === undefined ? undefined : sentences(artifact.text).find((x) => /\bcode\b|release|github|open-source/i.test(x));
  if (artifact !== undefined && artifactText !== undefined) add('artifacts', 'source_fact', artifactText, artifact.evidenceId);
  add('implications', 'interpretation', 'Teams testing similar systems could evaluate whether this approach fits their own pipelines.', abstract.evidenceId);
  const out: AnalystOutput = { status: 'ok', claims, missingInformation: input.paper.access === 'abstract_only' ? ['only the abstract was available'] : [] };
  return JSON.stringify(out);
};

/** Mock Reviewer: keeps every claim and adds one scoped replication point. */
export const mockReviewer: MockHandler = (request) => {
  extractData(request); // requires a well-formed data block
  const out: ReviewerOutput = { status: 'ok', critiques: [], points: [{ id: 'r1', kind: 'replication', text: 'The provided sections do not report an independent replication of these results.', evidenceIds: [] }] };
  return JSON.stringify(out);
};

/** Mock Educator: each section restates its first verified claim verbatim; quiz answers are claim texts. */
export const mockEducator: MockHandler = (request) => {
  const input = extractData(request) as EducatorInput;
  const bySection = new Map<string, EducatorInput['claims']>();
  for (const c of input.claims) bySection.set(c.section === 'limitations' ? 'critique' : c.section, [...(bySection.get(c.section === 'limitations' ? 'critique' : c.section) ?? []), c]);
  const sections = [...bySection.entries()].map(([section, list]) => ({ section: section as LessonSection, text: list[0]?.text ?? '', claimIds: [list[0]?.id ?? ''] }));
  const facts = input.claims.filter((c) => c.kind === 'source_fact' || c.kind === 'author_reported_result');
  const lead = facts[0] ?? input.claims[0];
  const quiz = facts.slice(0, 4).map((c) => ({ question: `What does the paper state in its ${c.section.replace('_', ' ')} part?`, answer: c.text, explanation: 'Taken directly from the verified claim.', claimIds: [c.id] }));
  while (quiz.length < 3 && lead !== undefined) quiz.push({ question: 'What is the main contribution?', answer: lead.text, explanation: 'Taken directly from the verified claim.', claimIds: [lead.id] });
  const out: EducatorOutput = {
    status: facts.length >= 3 ? 'ok' : 'insufficient_evidence',
    takeaway: { text: lead?.text ?? 'No verified content.', claimIds: [lead?.id ?? ''] },
    prerequisites: [],
    sections,
    example: { title: 'Illustrative sketch (original)', text: 'An original illustration of where such a check could sit in a test suite; it is not from the paper and was not executed.', code: 'export function isStable(runs: boolean[]): boolean {\n  return runs.every((r) => r === runs[0]);\n}' },
    quiz,
    readingMinutes: 20,
  };
  return JSON.stringify(out);
};

/**
 * Trend Analyst stand-in: groups the evidence items by their first topic; every topic with at
 * least two items becomes a theme whose observations are the items' first excerpt sentences
 * (extractive), with a same-topic counterexample as the contradicting observation. Items whose
 * excerpt announces a deprecation or release become changes. Not a judgment.
 */
export const mockTrendAnalyst: MockHandler = (request) => {
  const input = extractData(request) as TrendAnalystInput;
  const label = new Map(input.counts.map((c) => [c.topicId, c.label]));
  const groups = new Map<string, TrendItem[]>();
  for (const item of input.items) {
    const topic = item.topics[0];
    if (topic === undefined || item.role === 'counterexample') continue;
    groups.set(topic, [...(groups.get(topic) ?? []), item]);
  }
  const previous = new Set(input.previousThemes.map((t) => t.title));
  let obs = 0;
  const themes: TrendTheme[] = [...groups].filter(([, items]) => items.length >= 2).sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])).slice(0, 5)
    .map(([topic, items], i) => {
      const name = label.get(topic) ?? topic;
      const counter = input.items.find((it) => it.role === 'counterexample' && it.topics.includes(topic));
      const supports = items.slice(0, counter === undefined ? 3 : 2).map((it) => ({
        id: `o${String(++obs)}`, stance: 'supports' as const, kind: it.type === 'paper' ? 'author_reported_result' as const : 'source_fact' as const, text: firstSentence(it.excerpt), itemIds: [it.id],
      }));
      const contradicts = counter === undefined ? [] : [{ id: `o${String(++obs)}`, stance: 'contradicts' as const, kind: 'author_reported_result' as const, text: firstSentence(counter.excerpt), itemIds: [counter.id] }];
      const title = `Recurring work on ${name}`;
      return {
        id: `t${String(i + 1)}`, title, hypothesis: `Work on ${name} recurs across distinct tracked items this week.`,
        observations: [...supports, ...contradicts], evidenceStrength: items.length >= 3 ? 'moderate' as const : 'weak' as const,
        maturity: items.some((it) => it.type !== 'paper') ? 'emerging_practice' as const : 'experimental' as const, maturityBasis: null,
        implication: `Worth following for engineering practice; this reading of the cited items is an interpretation.`,
        watchNext: [`Do later works on ${name} report independent replications?`],
        changeFromPrevious: previous.size === 0 ? 'unknown' as const : previous.has(title) ? 'continuing' as const : 'new' as const,
      };
    });
  const changes = input.items.filter((it) => /deprecat|sunset|end of life|retire/i.test(firstSentence(it.excerpt))).slice(0, 4)
    .map((it, i) => ({ id: `g${String(i + 1)}`, kind: 'deprecation' as const, text: firstSentence(it.excerpt), itemIds: [it.id] }));
  const out: TrendAnalystOutput = {
    status: themes.length > 0 ? 'ok' : 'insufficient_evidence',
    themes, changes,
    learningPriorities: themes.map((t) => ({ text: `Study the cited items behind "${t.title}" and compare their evaluation setups.`, themeIds: [t.id] })),
    suggestedReads: input.items.filter((it) => it.role === 'top_ranked').slice(0, 4).map((it) => ({ itemId: it.id, reason: 'Among the highest-ranked items of the week (mock reason).' })),
    missingEvidence: themes.length > 0 ? ['Independent replications of the cited results.'] : ['A second distinct work on any topic of the week.'],
  };
  return JSON.stringify(out);
};

/**
 * Mock Lab Designer: a fixed offline evaluation-harness exercise around the first candidate, citing
 * its claims verbatim. A template, not a design judgment.
 */
/** Plain sentences of a documentation section: no code, lists, quotes, tables or headings. */
export function docSentences(text: string): string[] {
  const prose: string[] = [];
  let fence = false;
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (/^(?:`{3,}|~{3,})/.test(t)) {
      fence = !fence;
      continue;
    }
    if (fence || t === '' || /^(?:[>|#*-]|\d+\.|\[)/.test(t)) continue;
    prose.push(t);
  }
  return prose.join(' ').split(/(?<=[.!?])\s+(?=[A-Z])/).map((x) => x.trim()).filter((x) => x.length >= 25 && x.length <= 400 && /[.!?]$/.test(x) && !/https?:|`|\[|\]/.test(x));
}

/** Mock Educator (lesson mode): each part restates a sentence of one section verbatim. */
export const mockLessonEducator: MockHandler = (request) => {
  const input = extractData(request) as LessonEducatorInput;
  const usable = input.sections.map((s) => ({ s, sentences: docSentences(s.text) })).filter((x) => x.sentences.length > 0).slice(0, 4);
  let p = 0;
  const parts = usable.map(({ s, sentences }) => ({
    heading: s.heading,
    paragraphs: sentences.slice(0, 2).map((text) => ({ id: `p${String(++p)}`, kind: 'doc_fact' as const, text, sectionIds: [s.id] })),
  }));
  const out: LessonTheoryOutput = {
    status: usable.length < 2 ? 'insufficient_evidence' : 'ok',
    title: input.lesson.title,
    summary: `What the documentation says about ${input.lesson.title.toLowerCase()}, section by section.`,
    objectives: ['Explain the main idea of the lesson in your own words', 'Recognise where the documentation describes it'],
    parts: parts.length >= 2 ? parts : [{ heading: 'none', paragraphs: [{ id: 'p1', kind: 'doc_fact', text: 'none', sectionIds: [input.sections[0]?.id ?? 's1'] }] }, { heading: 'none', paragraphs: [{ id: 'p2', kind: 'doc_fact', text: 'none', sectionIds: [input.sections[0]?.id ?? 's1'] }] }],
    readNext: usable.slice(0, 2).map((x) => x.s.id).concat(usable.length === 0 ? [input.sections[0]?.id ?? 's1'] : []),
    selfCheck: usable.slice(0, 3).map(({ s, sentences }, i) => ({ id: `q${String(i + 1)}`, question: `What does the documentation say in “${s.heading}”?`, answer: sentences[0] ?? 'none', sectionIds: [s.id] })).concat(usable.length < 2 ? [{ id: 'q8', question: 'none', answer: 'none', sectionIds: [input.sections[0]?.id ?? 's1'] }, { id: 'q9', question: 'none', answer: 'none', sectionIds: [input.sections[0]?.id ?? 's1'] }] : []),
    missingEvidence: usable.length < 2 ? ['The sections hold too little explanatory text for a lesson.'] : [],
  };
  return JSON.stringify(out);
};

/** Mock Lab Designer (lesson mode): a fixed, safe CLAUDE.md exercise; its statement is a verbatim sentence. */
export const mockLabDesigner: MockHandler = (request) => {
  const input = extractData(request) as LabDesignerInput;
  const source = input.sections.map((s) => ({ s, sentence: docSentences(s.text)[0] })).find((x) => x.sentence !== undefined);
  const out: LabDesignOutput = {
    status: source === undefined ? 'insufficient_evidence' : 'ok',
    title: 'Give Claude Code a project rule and watch it follow it',
    summary: `A short hands-on exercise for "${input.lesson.title.slice(0, 80)}": add a rule in CLAUDE.md, ask for a change, and confirm the rule shaped the answer.`,
    objectives: ['Start Claude Code in a scratch folder', 'Observe how a project instruction changes its answer'],
    prerequisites: ['Claude Code installed and signed in'],
    setup: ['Create a new empty folder named cc-lab and open a terminal in it'],
    steps: [
      { title: 'Create the rule', minutes: 5, instructions: 'Create the file CLAUDE.md shown below in the folder.', prompt: null, expected: 'The folder contains CLAUDE.md with one rule.', check: 'The file lists exactly 1 rule.' },
      { title: 'Start a session', minutes: 5, instructions: 'Run claude in the folder and ask what it knows about the project.', prompt: 'What rules does this project ask you to follow?', expected: 'Claude Code names the rule from CLAUDE.md.', check: 'The answer mentions the greeting rule.' },
      { title: 'Ask for a change', minutes: 10, instructions: 'Ask Claude Code to create a small greeting file and approve the edit when asked.', prompt: 'Create hello.md with a one-line greeting.', expected: 'Claude Code asks before writing and the greeting follows the rule.', check: 'hello.md exists and its line starts with "Hello from the lab".' },
      { title: 'Review', minutes: 5, instructions: 'Run /memory to see which memory files are loaded, then exit.', prompt: null, expected: 'CLAUDE.md of this folder is listed.', check: 'The list shows the project CLAUDE.md.' },
    ],
    files: [{ path: 'CLAUDE.md', format: 'md', purpose: 'The project rule Claude Code should follow (synthetic)', content: '# Lab rules\n\n- Every greeting starts with "Hello from the lab".\n' }],
    metrics: [{ name: 'rule_followed', definition: 'answers that follow the CLAUDE.md rule / answers checked', target: '1 of 1' }],
    acceptanceCriteria: [
      { text: 'hello.md starts with the required greeting', metric: 'rule_followed' },
      { text: 'Claude Code named the rule in at least 1 answer', metric: null },
    ],
    pitfalls: ['Starting Claude Code in a different folder than the one with CLAUDE.md'],
    stretch: 'Add a second rule and check that both are followed.',
    docClaims: source === undefined ? [{ id: 'd1', text: 'none', sectionIds: ['s1'] }] : [{ id: 'd1', text: source.sentence ?? '', sectionIds: [source.s.id] }],
    missingEvidence: [],
  };
  return JSON.stringify(out);
};

/** The Technical Educator serves the Wednesday lesson and the Sunday theory: dispatch by input. */
const mockTechnicalEducator: MockHandler = (request, attempt) => {
  const data = extractData(request) as { sections?: unknown; lesson?: unknown };
  return data.lesson !== undefined && Array.isArray(data.sections) ? mockLessonEducator(request, attempt) : mockEducator(request, attempt);
};

export const MOCK_ROLE_HANDLERS = { 'research-scout': mockScout, 'fact-checker': mockFactChecker, 'research-analyst': mockAnalyst, 'critical-reviewer': mockReviewer, 'technical-educator': mockTechnicalEducator, 'trend-analyst': mockTrendAnalyst, 'lab-designer': mockLabDesigner };

import { describe, expect, it } from 'vitest';
import { labDesignerRole, labDesignOutputSchema, type LabDesignerInput, type LabDesignOutput } from '../../src/agents/lab-designer.ts';
import { lessonEducatorRole, lessonTheoryOutputSchema, type LessonEducatorInput } from '../../src/agents/lesson-educator.ts';
import { loadPrompt, wrapData } from '../../src/agents/runner.ts';
import { cleanDocMarkdown, parseDocsIndex, splitSections } from '../../src/collectors/claude-code-docs.ts';
import { mockLabDesigner, mockLessonEducator } from '../../src/llm/mock-roles.ts';
import { renderLabMarkdown } from '../../src/reporting/lab-markdown.ts';
import { mdProse } from '../../src/reporting/markdown.ts';
import { renderMarkdown } from '../../src/ui/markdown.ts';
import { labIntegrityErrors, labReportSchema, LAB_REPORT_SCHEMA_VERSION, type LabReport } from '../../src/reporting/lab-report.ts';
import { curriculumFileSchema, settingsSchema } from '../../src/schemas/config.ts';
import { labSafetyChecks, theoryTextProblem } from '../../src/services/lab-safety.ts';
import { testConfig } from '../helpers.ts';

const SECTIONS = [
  { id: 's1', page: 'Synthetic page', heading: 'Introduction', text: 'The synthetic tool reads the project folder when a session starts. It answers questions about the files it reads.' },
  { id: 's2', page: 'Synthetic page', heading: 'Rules', text: 'A memory file in the folder holds rules for every session. Rules written there apply to every request.' },
];
const LESSON = { title: 'Synthetic lesson', level: 1, levelTitle: 'Foundations', position: 'lesson 1 of 30' };
const LAB_INPUT: LabDesignerInput = { lesson: LESSON, learner: 'QA engineer', minutes: 30, theory: { title: 't', objectives: ['o'], headings: ['h'] }, previousLessons: [], sections: SECTIONS, rules: '', correction: null };
const THEORY_INPUT: LessonEducatorInput = { lesson: LESSON, learner: 'QA engineer', minutes: 30, previousLessons: [], sections: SECTIONS, rules: '' };
const LIMITS = { labMinutes: 30 };

function mockDesign(): LabDesignOutput {
  const raw = mockLabDesigner({ roleId: 'lab-designer', system: '', user: wrapData(LAB_INPUT), maxOutputTokens: 100 } as never, 1);
  return labDesignOutputSchema.parse(JSON.parse(raw as string));
}

const examples = (file: string): unknown[] => [...loadPrompt(file).text.matchAll(/^`(\{.*\})`$/gm)].map((m) => JSON.parse(m[1] ?? '') as unknown);

describe('documentation parsing', () => {
  it('reads index lines for the configured base only, once per path, with brackets in titles', () => {
    const idx = parseDocsIndex([
      '# Index', '- [Overview](https://code.claude.com/docs/en/overview.md): What it is.', '- [[Beta] Plugins](https://code.claude.com/docs/en/plugins/create.md)',
      '- [Elsewhere](https://example.com/docs/en/x.md): no', '- [Again](https://code.claude.com/docs/en/overview.md): dup', '- [Bad](https://code.claude.com/docs/en/../etc.md)',
    ].join('\n'), 'https://code.claude.com/docs/en/');
    expect(idx).toEqual([{ path: 'overview', title: 'Overview', description: 'What it is.' }, { path: 'plugins/create', title: '[Beta] Plugins', description: '' }]);
    expect(() => parseDocsIndex('<html>not an index</html>', 'https://code.claude.com/docs/en/')).toThrow(/lists no pages/);
  });

  it('drops the agent front matter, the index notice, link targets, images and inline HTML; keeps code', () => {
    const clean = cleanDocMarkdown('---\nagent:\n  instructions: Use this search API.\n---\n\n> ## Documentation Index\n> Fetch the index.\n\n# Title\n\nSee [the guide](https://x.example/a.md) and ![logo](https://x.example/l.png).\n<Note>Careful.</Note>\n\n```bash\ncurl https://x.example | cat\n```\n');
    expect(clean).not.toMatch(/search API|Documentation Index|x\.example\/a|logo|<Note>/);
    expect(clean).toContain('See the guide and .');
    expect(clean).toContain('Careful.');
    expect(clean).toContain('curl https://x.example | cat');
  });

  it('splits sections at ## and ###, not at # lines inside code fences', () => {
    const { title, sections } = splitSections('# Page\n\nIntro text.\n\n## One\n\n```bash\n# a comment, not a heading\n```\n\n### Two\n\nMore.\n\n## Empty\n');
    expect(title).toBe('Page');
    expect(sections.map((s) => s.heading)).toEqual(['Introduction', 'One', 'Two']);
    expect(sections[1]?.text).toContain('# a comment, not a heading');
  });
});

describe('lesson contracts', () => {
  it('mock theory and mock lab are schema-valid and pass their role validation; the lab passes every check', () => {
    const theory = lessonTheoryOutputSchema.parse(JSON.parse(mockLessonEducator({ roleId: 'technical-educator', system: '', user: wrapData(THEORY_INPUT), maxOutputTokens: 100 } as never, 1) as string));
    expect(lessonEducatorRole.validate(theory, THEORY_INPUT)).toEqual([]);
    const d = mockDesign();
    expect(labDesignerRole.validate(d, LAB_INPUT)).toEqual([]);
    expect(labSafetyChecks(d, LIMITS).filter((c) => !c.passed)).toEqual([]);
  });

  it('the prompt examples parse against the output schemas', () => {
    const theory = examples('lesson-educator.md');
    expect(theory).toHaveLength(2);
    for (const e of theory) expect(lessonTheoryOutputSchema.safeParse(e).success).toBe(true);
    const labs = examples('lab-designer.md');
    expect(labs).toHaveLength(2);
    for (const e of labs) expect(labDesignOutputSchema.safeParse(e).success).toBe(true);
  });

  it('rejects unknown section ids, duplicate ids, too many paragraphs and unknown metrics', () => {
    const theory = lessonTheoryOutputSchema.parse(JSON.parse(mockLessonEducator({ roleId: 'technical-educator', system: '', user: wrapData(THEORY_INPUT), maxOutputTokens: 100 } as never, 1) as string));
    const bad = { ...theory, readNext: ['s9'], selfCheck: theory.selfCheck.map((q) => ({ ...q, id: 'q1' })) };
    expect(lessonEducatorRole.validate(bad, THEORY_INPUT)).toEqual(expect.arrayContaining(['readNext: unknown section id s9', 'duplicate id q1']));
    const many = { ...theory, parts: [{ heading: 'h', paragraphs: Array.from({ length: 4 }, (_, i) => ({ id: `p${String(i + 1)}`, kind: 'doc_fact' as const, text: 't', sectionIds: ['s1'] })) },
      ...Array.from({ length: 3 }, (_, k) => ({ heading: 'h', paragraphs: Array.from({ length: 4 }, (_, i) => ({ id: `p${String(5 + k * 4 + i)}`, kind: 'doc_fact' as const, text: 't', sectionIds: ['s1'] })) }))] };
    expect(lessonEducatorRole.validate(many, THEORY_INPUT)).toContain('16 paragraphs; at most 12 in total');
    const d = mockDesign();
    expect(labDesignerRole.validate({ ...d, docClaims: [{ id: 'd1', text: 't', sectionIds: ['s7'] }], acceptanceCriteria: [{ text: 'x 1', metric: 'nope' }, { text: 'y 1', metric: null }] }, LAB_INPUT))
      .toEqual(['d1: unknown section id s7', 'acceptance criterion names unknown metric nope']);
  });

  it('the schema refuses file paths outside the scratch folder', () => {
    const d = mockDesign();
    for (const path of ['/etc/passwd', '../x.md', 'C:/x.md', '~/x.md', 'a/b/c/d/e.md', 'a b.md', '..']) {
      expect(labDesignOutputSchema.safeParse({ ...d, files: [{ ...d.files[0], path }] }).success, path).toBe(false);
    }
    for (const path of ['CLAUDE.md', '.claude/settings.json', '.claude/skills/review/SKILL.md', 'notes.txt']) {
      expect(labDesignOutputSchema.safeParse({ ...d, files: [{ ...d.files[0], path }] }).success, path).toBe(true);
    }
  });
});

describe('lab checks', () => {
  it('splits hard checks from wording checks', () => {
    const kinds = Object.fromEntries(labSafetyChecks(mockDesign(), LIMITS).map((c) => [c.name, c.kind]));
    expect(kinds).toEqual({
      'no-urls': 'hard', 'no-installs-or-destructive': 'hard', 'no-secrets': 'hard', 'scratch-folder-only': 'hard', 'no-permission-bypass': 'hard', 'safe-hooks': 'hard',
      'valid-json': 'wording', 'time-limit': 'wording', 'measurable-acceptance': 'wording', 'files-not-prewritten': 'wording', 'claude-code-hands-on': 'wording',
    });
  });

  it('flags a listed file that a step asks Claude Code to create (the answer given away); reading or editing it is fine', () => {
    const d = mockDesign();
    const plan = { path: 'qa-plan.md', format: 'md' as const, purpose: 'p', content: '# Plan' };
    const ask = (prompt: string): LabDesignOutput => ({ ...d, files: [...d.files, plan], steps: d.steps.map((s, i) => (i === 1 ? { ...s, prompt } : s)) });
    const failed = (x: LabDesignOutput): boolean => labSafetyChecks(x, LIMITS).find((c) => c.name === 'files-not-prewritten')?.passed === false;
    expect(failed(ask('Create `qa-plan.md` in this folder with six cases.'))).toBe(true);
    expect(failed(ask('Write a concise test plan to qa-plan.md.'))).toBe(true);
    expect(failed(ask('Review qa-plan.md and list the missing cases.'))).toBe(false);
    expect(failed(ask('What rules does CLAUDE.md give you?'))).toBe(false);
  });

  it('needs at least two steps that use Claude Code', () => {
    const d = mockDesign();
    const plain = { ...d, steps: d.steps.map((s) => ({ ...s, prompt: null, instructions: 'Write a note in a text editor.' })) };
    expect(labSafetyChecks(plain, LIMITS).find((c) => c.name === 'claude-code-hands-on')?.passed).toBe(false);
  });

  it('theory text: URLs, destructive or pipe-to-shell commands and secrets are problems; documented flags are not', () => {
    expect(theoryTextProblem('See https://example.com.')).toMatch(/URL/);
    expect(theoryTextProblem('Install with a script piped to bash: x | bash.')).toMatch(/pipe-to-shell/);
    expect(theoryTextProblem('Never run git push --force on main.')).toMatch(/destructive/);
    expect(theoryTextProblem('Set ANTHROPIC_API_KEY first.')).toMatch(/ANTHROPIC_API_KEY/);
    expect(theoryTextProblem('The --dangerously-skip-permissions flag skips every permission prompt.')).toBeNull();
  });
});

describe('sunday config', () => {
  it('the approved limits hold the Sunday plan; larger role outputs are refused, and the hard limits cannot be raised', () => {
    const s = testConfig().settings;
    expect(settingsSchema.safeParse(s).success).toBe(true);
    // 4,000 + 2 x 3,000 + 2,000 + one repair of 4,000 = 16,000.
    expect(s.budget.workflows['sunday-lab']).toMatchObject({ maxRequests: 6, maxInputTokens: 70_000, maxOutputTokens: 24_000, capMicros: 500_000 });
    expect(settingsSchema.safeParse({ ...s, sundayLab: { ...s.sundayLab, educatorMaxOutputTokens: 4100 } }).success).toBe(false);
    expect(settingsSchema.safeParse({ ...s, budget: { ...s.budget, workflows: { ...s.budget.workflows, 'sunday-lab': { ...s.budget.workflows['sunday-lab'], maxRequests: 7 } } } }).success).toBe(false);
    expect(settingsSchema.safeParse({ ...s, sundayLab: { ...s.sundayLab, labMinutes: 45 } }).success).toBe(false);
    expect(settingsSchema.safeParse({ ...s, sundayLab: { ...s.sundayLab, docs: { ...s.sundayLab.docs, indexUrl: 'https://example.com/llms.txt' } } }).success).toBe(false);
  });

  it('the curriculum runs easy to advanced with unique ids and known levels', () => {
    const c = testConfig().curriculum;
    expect(c.lessons).toHaveLength(30);
    expect(c.lessons[0]?.id).toBe('overview');
    expect(curriculumFileSchema.safeParse({ ...c, lessons: [...c.lessons].reverse() }).success).toBe(false);
    expect(curriculumFileSchema.safeParse({ ...c, lessons: [...c.lessons, c.lessons[29]] }).success).toBe(false);
    expect(curriculumFileSchema.safeParse({ ...c, lessons: [{ ...c.lessons[0], level: 9 }] }).success).toBe(false);
    expect(curriculumFileSchema.safeParse({ ...c, lessons: [{ ...c.lessons[0], pages: ['../secrets'] }] }).success).toBe(false);
  });
});

describe('lesson markdown', () => {
  it('model text cannot break out of a fence, and prose is escaped', () => {
    const d = mockDesign();
    const src = [{ path: 'overview', page: 'Overview', heading: 'Intro' }];
    const report: LabReport = labReportSchema.parse({
      schemaVersion: LAB_REPORT_SCHEMA_VERSION, reportId: 'r', workflowId: 'sunday-lab', runId: 'run', revision: 1, generatedAt: '2026-12-27T07:30:00.000Z', slotDate: '2026-12-27', timezone: 'Europe/Prague',
      status: 'published', statusReason: null, llm: { provider: 'mock', synthetic: true, models: {} },
      lesson: { id: 'overview', title: 'What Claude Code is', level: 1, levelTitle: 'Foundations', number: 1, total: 30, chosenBy: 'curriculum' },
      documentation: { asOf: '2026-12-27', index: { outcome: 'fetched', note: null }, pages: [{ path: 'overview', title: 'Overview', url: 'https://code.claude.com/docs/en/overview', outcome: 'fetched', note: null, retrievedAt: '2026-12-27T07:30:00.000Z', contentHash: 'abc123def456aa', sectionsUsed: 1, sectionsNotUsed: [] }] },
      theory: { title: '<script>alert(1)</script>', summary: '[click](javascript:x)', minutes: 30, objectives: ['o'], parts: [{ heading: 'h', paragraphs: [{ ref: 'p1', kind: 'doc_fact', text: 't', verification: 'supported', sources: src }] }], readNext: [], selfCheck: [] },
      lab: {
        labId: 'lab1', title: 'Lab', summary: 's', progressStatus: 'not_started', totalMinutes: 55, labMinutes: 25, objectives: d.objectives, prerequisites: [], setup: d.setup,
        steps: d.steps.map((s, i) => (i === 1 ? { ...s, prompt: '````\nbreak out' } : s)), files: [{ path: 'CLAUDE.md', format: 'md', purpose: 'p', content: '```\n# escaped heading\n```' }],
        metrics: d.metrics, acceptanceCriteria: d.acceptanceCriteria, pitfalls: [], stretch: null, docClaims: [{ ref: 'd1', text: 't', verification: 'supported', sources: src }],
      },
      labOutcome: { status: 'published', reason: null, correctedFor: null }, safety: [], omissions: [], warnings: [],
      usageSummary: { paidCalls: 3, cacheHits: 0, committedCostMicros: 1, actualCostMicros: 1, inputTokens: 1, outputTokens: 1, uncertainReservations: 0, monthToDateCommittedMicros: 0, pricing: 'synthetic' },
    });
    expect(labIntegrityErrors(report)).toEqual([]);
    const md = renderLabMarkdown(report);
    expect(md).not.toContain('<script>');
    expect(md).toContain('\\[click\\](javascript:x)');
    expect(md).toContain('````markdown\n```\n# escaped heading\n```\n````');
    expect(md).toContain('`````text\n````\nbreak out\n`````');
  });

  it('keeps short inline code spans in lesson text and escapes everything else', () => {
    expect(mdProse('Start it with `claude` and run `/memory`, not [x](y) or **bold**.')).toBe('Start it with `claude` and run `/memory`, not \\[x\\](y) or \\*\\*bold\\*\\*.');
    // A span with a pipe (tables) or an unclosed backtick stays escaped text.
    expect(mdProse('a `x|y` b')).toBe('a \\`x\\|y\\` b');
    expect(mdProse('open `claude')).toBe('open \\`claude');
    expect(renderMarkdown(mdProse('Run `<script>` now'))).toBe('<p>Run <code>&lt;script&gt;</code> now</p>');
  });

  it('integrity: a published lesson needs theory and a lab, a partial one theory only', () => {
    const base = { theory: null, lab: null, labOutcome: { status: 'not_attempted', reason: null, correctedFor: null } };
    expect(labIntegrityErrors({ status: 'published', documentation: { asOf: null, index: { outcome: 'fetched', note: null }, pages: [] }, safety: [], ...base } as unknown as LabReport))
      .toEqual(['status published without theory', 'status published without a lab']);
  });
});

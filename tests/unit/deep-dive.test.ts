import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { analystRole, resultValueInText, type AnalystInput, type AnalystOutput } from '../../src/agents/analyst.ts';
import { educatorRole, type EducatorInput, type EducatorOutput } from '../../src/agents/educator.ts';
import { reviewerRole, type ReviewerInput } from '../../src/agents/reviewer.ts';
import { extractionQuality, parseAbsPage, parsePaperHtml, type TextUnit } from '../../src/collectors/arxiv-fulltext.ts';
import { renderDeepDiveMarkdown } from '../../src/reporting/deep-dive-markdown.ts';
import { deepDiveIntegrityErrors, deepDiveReportSchema, type DeepDiveReport } from '../../src/reporting/deep-dive-report.ts';
import { settingsSchema } from '../../src/schemas/config.ts';
import { weeklySlot } from '../../src/scheduling/slots.ts';
import { selectUnits } from '../../src/services/paper-text.ts';
import { withoutNearDuplicates } from '../../src/workflows/deep-dive.ts';
import { testConfig } from '../helpers.ts';

const fixture = (name: string): string => readFileSync(`tests/fixtures/arxiv-web/${name}`, 'utf8');

describe('arXiv abstract page', () => {
  it('finds the HTML link of the same paper on an approved host only', () => {
    const info = parseAbsPage(fixture('abs-2612.90001v2.html'), 'https://arxiv.org/abs/2612.90001v2', ['arxiv.org']);
    expect(info).toMatchObject({ arxivId: '2612.90001', htmlUrl: 'https://arxiv.org/html/2612.90001v2', htmlVersion: 2 });
  });
  it('reports no HTML version when the page lists none', () => {
    expect(parseAbsPage(fixture('abs-2612.90007.html'), 'https://arxiv.org/abs/2612.90007', ['arxiv.org']).htmlUrl).toBeNull();
  });
  it('ignores HTML links on hosts that are not approved', () => {
    const html = '<html><head><meta name="citation_arxiv_id" content="2612.90001"></head><body><a href="https://evil.example/html/2612.90001v2">x</a><a href="http://arxiv.org/html/2612.90001v2">plain http</a></body></html>';
    expect(parseAbsPage(html, 'https://arxiv.org/abs/2612.90001v2', ['arxiv.org']).htmlUrl).toBeNull();
  });
});

describe('arXiv HTML paper extraction', () => {
  const paper = parsePaperHtml(fixture('html-2612.90001v2.html'), 1200);

  it('extracts sections, paragraphs, results table and captions from the article only', () => {
    expect(paper.outline.map((o) => o.id)).toEqual(['S1', 'S2', 'S3', 'S3.SS1', 'S3.SS2', 'S4', 'S5', 'S5.SS1', 'S6', 'S7', 'S8']);
    expect(paper.units.some((u) => u.kind === 'table' && u.text.includes('Replay harness | 284'))).toBe(true);
    expect(paper.units.some((u) => u.kind === 'caption' && u.locator === '§5 Results, caption 1')).toBe(true);
    const all = paper.units.map((u) => u.text).join('\n');
    for (const bad of ['window.tracking', 'footer text', 'Fixture Reference One', 'Report GitHub Issue']) expect(all).not.toContain(bad);
    expect(all).toContain('k = h(\\mathrm{norm}(a))'); // inline math kept as its alt text
    expect(paper.units.every((u) => /^§\d+(\.\d+)? .+, (¶|table |caption )\d+$/.test(u.locator))).toBe(true);
  });

  it('truncates long units at the configured bound and marks them', () => {
    const long = `<article><section id="S1"><h2>1 Introduction</h2><p>${'word '.repeat(400)}</p></section></article>`;
    const unit = parsePaperHtml(long, 200).units[0];
    expect(unit?.truncated).toBe(true);
    expect(unit?.text.length).toBeLessThanOrEqual(200);
  });

  it('grades extraction quality from counts, never from parse success alone', () => {
    expect(extractionQuality(paper.stats).access).toBe('full_text');
    expect(extractionQuality({ sections: 2, paragraphs: 4, tables: 0, captions: 0, chars: 2000 }).access).toBe('partial_text');
    expect(extractionQuality({ sections: 0, paragraphs: 0, tables: 0, captions: 0, chars: 0 }).access).toBeNull();
    // A page without an <article> (e.g. an error page) yields nothing rather than navigation text.
    expect(parsePaperHtml('<html><body><nav>Menu</nav><p>Sorry, this HTML version is not available.</p></body></html>', 1200).units).toEqual([]);
  });
});

describe('excerpt selection', () => {
  const unit = (ordinal: number, heading: string, text: string, kind: TextUnit['kind'] = 'paragraph'): TextUnit => ({ ordinal, sectionId: `S${String(ordinal)}`, sectionHeading: heading, kind, text, truncated: false, locator: `§${heading}, ¶1` });

  it('balances sections within the budget and keeps document order', () => {
    const units = [
      ...Array.from({ length: 10 }, (_, i) => unit(i + 1, '1 Introduction', 'x'.repeat(100))),
      unit(11, '3 Method', 'm'.repeat(100)),
      unit(12, '5 Results', 'results 42%'.padEnd(100, '.')),
      unit(13, '6 Limitations', 'limitations only'.padEnd(100, '.')),
    ];
    const chosen = selectUnits(units, [], 600, 80);
    expect(chosen.map((u) => u.ordinal)).toEqual([...chosen.map((u) => u.ordinal)].sort((a, b) => a - b));
    for (const o of [11, 12, 13]) expect(chosen.map((u) => u.ordinal)).toContain(o);
    expect(chosen.reduce((n, u) => n + u.text.length, 0)).toBeLessThanOrEqual(600);
  });

  it('respects the unit cap', () => {
    const units = Array.from({ length: 20 }, (_, i) => unit(i + 1, '3 Method', 'm'.repeat(50)));
    expect(selectUnits(units, [], 100_000, 5)).toHaveLength(5);
  });
});

describe('critique de-duplication', () => {
  it('keeps the first of two points that say the same thing (live run 2026-12-24)', () => {
    const points = [
      { text: 'The evaluation covers same-family model pairs with defined layer correspondence and KV projections; support for unrelated base models is left to future work.' },
      { text: 'Evaluation covers same-family model pairs with defined layer correspondence and KV projections; support for unrelated base models is left to future work.' },
      { text: 'Abrupt resource fluctuations can invalidate compiled plans.' },
    ];
    expect(withoutNearDuplicates(points)).toEqual([points[0], points[2]]);
  });
});

describe('weekly slots', () => {
  it('uses the configured local time and a 7-day window that stays on local time across DST', () => {
    const slot = weeklySlot('07:30', 'wednesday', 'Europe/Kyiv', { date: '2026-11-04' }, 7);
    expect(slot.at).toBe('2026-11-04T05:30:00.000Z'); // EET (UTC+2)
    expect(slot.previous).toBe('2026-10-28T05:30:00.000Z'); // after the change on 25 October
    const spring = weeklySlot('07:30', 'wednesday', 'Europe/Kyiv', { date: '2026-04-01' }, 7);
    expect(spring.at).toBe('2026-04-01T04:30:00.000Z'); // EEST (UTC+3)
    expect(spring.previous).toBe('2026-03-25T05:30:00.000Z'); // still EET a week earlier
  });
  it('rejects a date that is not the configured weekday, and finds the latest slot from now', () => {
    expect(() => weeklySlot('07:30', 'wednesday', 'UTC', { date: '2026-12-24' })).toThrow(/thursday, not a wednesday/);
    expect(weeklySlot('07:30', 'wednesday', 'UTC', { now: new Date('2026-12-23T07:00:00Z') }).date).toBe('2026-12-16');
    expect(weeklySlot('07:30', 'wednesday', 'UTC', { now: new Date('2026-12-24T00:00:00Z') }).date).toBe('2026-12-23');
  });
});

describe('deep-dive configuration', () => {
  it('rejects role output caps that cannot fit inside the deep-dive output budget', () => {
    const settings = structuredClone(testConfig().settings);
    settings.roles['research-analyst'].maxOutputTokensPerCall = 6000;
    settings.roles['technical-educator'].maxOutputTokensPerCall = 6000;
    expect(settingsSchema.safeParse(settings).success).toBe(false);
  });
  it('rejects Scout and Fact Checker caps that cannot fit inside the daily output budget', () => {
    const settings = structuredClone(testConfig().settings);
    expect(settingsSchema.safeParse(settings).success).toBe(true);
    settings.roles['research-scout'].maxOutputTokensPerCall = 2500; // 15 x 2500 + 1800 + 2000 > 28000
    const r = settingsSchema.safeParse(settings);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain('daily role output limits');
  });
  it('requires a polite arXiv fetch interval and a single connection', () => {
    const settings = structuredClone(testConfig().settings);
    settings.deepDive.fullText.rateLimit.minIntervalMs = 200;
    expect(settingsSchema.safeParse(settings).success).toBe(false);
  });
});

describe('deep-dive role validators', () => {
  const evidence = [{ evidenceId: 'e1', locator: '§5 Results, ¶1', kind: 'paragraph', text: 'We report 31% fewer flaky failures.' }];
  const analystInput = { paper: { title: 't', access: 'full_text' }, outline: [], evidence } as unknown as AnalystInput;
  const claim = (over: Partial<AnalystOutput['claims'][number]>): AnalystOutput['claims'][number] => ({ id: 'a1', section: 'innovation', kind: 'source_fact', text: 'A replay harness.', evidenceIds: ['e1'], result: null, ...over });

  it('Analyst: results must carry structured values that appear in the text; interpretations stay in implications', () => {
    const ok: AnalystOutput = { status: 'ok', claims: [claim({}), claim({ id: 'a2', section: 'results', kind: 'author_reported_result', text: 'The authors report 31% fewer flaky failures.', result: { metric: 'flaky failures', value: '31%', unit: null, baseline: null, condition: null } })], missingInformation: [] };
    expect(analystRole.validate(ok, analystInput)).toEqual([]);
    const bad: AnalystOutput = { status: 'ok', claims: [claim({ section: 'results', kind: 'author_reported_result', text: 'Big gains.', result: { metric: 'm', value: '31%', unit: null, baseline: null, condition: null } }), claim({ id: 'a2', section: 'methodology', kind: 'interpretation' }), claim({ id: 'a3', evidenceIds: ['e9'] })], missingInformation: [] };
    const errors = analystRole.validate(bad, analystInput);
    expect(errors.join('\n')).toMatch(/does not appear in the claim text/);
    expect(errors.join('\n')).toMatch(/belongs in implications/);
    expect(errors.join('\n')).toMatch(/unknown evidence id e9/);
  });

  it('Analyst: result values match the claim by their numbers, not by exact spelling', () => {
    expect(resultValueInText('2.1 – 7.6×', 'Migration is 2.1–7.6x faster than recomputation.')).toBe(true); // live run 2026-12-24
    expect(resultValueInText('1,200 runs', 'Across 1200 runs the harness ...')).toBe(true);
    expect(resultValueInText('2.1 – 7.6×', 'Migration is 2.1–7.9x faster.')).toBe(false);
    expect(resultValueInText('state of the art', 'The method is state of the art on the suite.')).toBe(true);
    expect(resultValueInText('state of the art', 'The method is strong.')).toBe(false);
  });

  it('Reviewer: narrow needs corrected text; claims must exist', () => {
    const input = { claims: [{ id: 'a1' }], evidence } as unknown as ReviewerInput;
    const errors = reviewerRole.validate({ status: 'ok', critiques: [{ claimId: 'a1', severity: 'minor', issue: 'overstated', note: 'n', action: 'narrow', correctedText: null }, { claimId: 'a7', severity: 'minor', issue: 'other', note: 'n', action: 'keep', correctedText: null }], points: [] }, input);
    expect(errors).toEqual(['a1: narrow needs correctedText', 'unknown claim id a7']);
  });

  it('Educator: lessons cite known claims and example code never runs commands', () => {
    const input = { claims: [{ id: 'a1', section: 'innovation', kind: 'source_fact', text: 'x' }] } as unknown as EducatorInput;
    const lesson: EducatorOutput = {
      status: 'ok', takeaway: { text: 't', claimIds: ['a1'] }, prerequisites: [], sections: [], readingMinutes: 20,
      example: { title: 'x', text: 'y', code: "import { execSync } from 'node:child_process';" },
      quiz: [1, 2, 3].map((n) => ({ question: `q${String(n)}`, answer: 'a', explanation: 'e', claimIds: [n === 3 ? 'a9' : 'a1'] })),
    };
    expect(educatorRole.validate(lesson, input)).toEqual(['quiz[2]: unknown claim id a9', 'example code must not run commands or evaluate strings']);
  });
});

describe('deep-dive report rendering', () => {
  const base = (): DeepDiveReport => deepDiveReportSchema.parse(JSON.parse(readFileSync('examples/deep-dive.fixture.json', 'utf8')));

  it('the synthetic example passes the integrity checks and renders to the committed Markdown', () => {
    const r = base();
    expect(deepDiveIntegrityErrors(r)).toEqual([]);
    expect(renderDeepDiveMarkdown(r)).toBe(readFileSync('examples/deep-dive.fixture.md', 'utf8'));
  });

  it('escapes Markdown and HTML in paper-derived text', () => {
    const r = base();
    const takeawayId = r.sections.find((s) => s.id === 'takeaway')?.textClaimId;
    const first = r.claims.find((c) => c.claimId === takeawayId);
    if (first === undefined) throw new Error('example has no takeaway');
    first.text = '<script>alert(1)</script> [click](javascript:alert(1)) *bold*';
    const md = renderDeepDiveMarkdown(r);
    expect(md).not.toContain('<script>');
    expect(md).toContain('\\[click\\]'); // brackets escaped: no link is formed
    expect(md).not.toMatch(/(?<!\\)\]\(javascript:/);
    expect(md).toContain('\\*bold\\*');
  });

  it('integrity checks reject a published report that rests on the abstract alone or cites a URL', () => {
    const r = base();
    const item = r.items[0];
    if (item === undefined) throw new Error('example has no paper');
    item.access = 'abstract_only';
    expect(deepDiveIntegrityErrors(r).join('\n')).toMatch(/abstract/);
    const r2 = base();
    const c = r2.claims[0];
    if (c !== undefined) c.text = 'See https://example.com for details.';
    expect(deepDiveIntegrityErrors(r2).join('\n')).toMatch(/URL/i);
  });
});

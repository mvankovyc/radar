import { formatMicros } from '../budget/ledger.ts';
import { DEEP_DIVE_SECTIONS, type DeepDiveClaim, type DeepDiveReport } from './deep-dive-report.ts';
import { mdLink, mdText } from './markdown.ts';

/** Markdown for a Wednesday Deep Dive, derived only from the structured record. */

const STATUS_LINE: Record<DeepDiveReport['status'], string> = {
  published: 'Published: every statement below passed verification',
  partial: 'Partial: some required parts could not be verified and are missing (see Run details)',
  limited: 'Limited note: only the abstract was available, so this is not a full-paper analysis',
  no_suitable_paper: 'No suitable paper in this window',
  withheld: 'Withheld: too little verified material for a research report',
};

const ACCESS_LINE: Record<string, string> = {
  full_text: 'full text (HTML) of this version, analysed from a bounded selection of its sections',
  partial_text: 'partial text: only some sections could be extracted',
  abstract_only: 'abstract only',
};

function day(iso: string | null): string {
  return iso === null ? 'unknown' : iso.slice(0, 10);
}

export function renderDeepDiveMarkdown(r: DeepDiveReport): string {
  const claims = new Map(r.claims.map((c) => [c.claimId, c]));
  const locators = new Map(r.sources.map((s) => [s.evidenceId, s.locator]));
  const cite = (ids: Iterable<string>): string => {
    const locs = [...new Set([...ids].flatMap((id) => claims.get(id)?.evidenceIds ?? []).map((e) => locators.get(e) ?? e))];
    return locs.length === 0 ? '' : ` *(${locs.map(mdText).join('; ')})*`;
  };
  const evidenceOf = (c: DeepDiveClaim): string[] => (c.origin === 'educator' ? c.basedOn : [c.claimId]);
  // Interpretations are marked (EVALUATION gate 4). Lesson text checked as interpretive but found
  // supported by the excerpts is factual explanation and stays unlabelled.
  const interpretive = (c: DeepDiveClaim): boolean => ['interpretation', 'recommendation', 'hypothesis'].includes(c.kind) && (c.origin !== 'educator' || c.verification === 'not_applicable');
  const label = (c: DeepDiveClaim): string => (c.origin === 'reviewer' ? '*Reviewer note:* ' : interpretive(c) ? '*Interpretation:* ' : '');
  const paper = r.items[0];
  const out: string[] = [];

  out.push(`# Wednesday Deep Dive: ${r.slotDate}`, '');
  if (paper !== undefined) out.push(`## ${mdText(paper.title)}`, '');
  out.push(`Status: ${STATUS_LINE[r.status]}.${r.statusReason === null ? '' : ` ${mdText(r.statusReason)}`}`);
  if (r.llm.synthetic) out.push('', '> Generated with the offline mock model: the analysis and lesson are extractive placeholders, not model reasoning.');
  if (paper !== undefined) {
    out.push('', `*arXiv ${mdText(paper.arxivId)}${paper.version === null ? '' : `v${String(paper.version)}`} · first published ${day(paper.publishedAt)} · this version ${day(paper.versionDate)} · ${paper.reviewStatus === 'unknown' || paper.reviewStatus === 'preprint' ? 'preprint (not peer reviewed as far as recorded)' : mdText(paper.reviewStatus)} · source access: ${ACCESS_LINE[paper.access] ?? paper.access}${paper.selection === 'backlog' ? ' · backlog pick: no eligible paper in the last 7 days' : paper.selection === 'manual' ? ' · selected manually' : ''}${r.learning.readingMinutes === null ? '' : ` · about ${String(r.learning.readingMinutes)} min`}*`);
  }
  out.push('');

  if (paper === undefined || r.status === 'withheld' || r.status === 'no_suitable_paper') {
    if (r.status === 'withheld') out.push('No research report is published for this paper: the verified material was not enough for a trustworthy lesson.', '');
  } else {
    for (const [id, title] of DEEP_DIVE_SECTIONS) {
      const s = r.sections.find((x) => x.id === id);
      if (s === undefined) continue;
      out.push(`### ${title}`, '');
      const text = s.textClaimId === null ? undefined : claims.get(s.textClaimId);
      if (text !== undefined) out.push(`${label(text)}${mdText(text.text)}${cite(evidenceOf(text))}`, '');
      if (id === 'problem') for (const p of r.learning.prerequisites) {
        const c = claims.get(p.claimId);
        if (c !== undefined) out.push(`- **${mdText(p.term)}**: ${mdText(c.text)}${cite(evidenceOf(c))}`);
      }
      if (id === 'results' && r.results.length > 0) {
        out.push('| Metric | Value | Unit | Baseline | Condition | Source |', '|---|---|---|---|---|---|');
        for (const row of r.results) out.push(`| ${mdText(row.metric)} | ${mdText(row.value)} | ${mdText(row.unit ?? '-')} | ${mdText(row.baseline ?? 'not stated')} | ${mdText(row.condition ?? '-')} |${cite([row.claimId]).replace(/^ \*\(|\)\*$/g, ' ')}|`);
        out.push('', 'Results are reported by the authors; they are not independent measurements.', '');
      }
      const points = s.pointClaimIds.map((cid) => claims.get(cid)).filter((c): c is DeepDiveClaim => c !== undefined && c.text !== text?.text);
      for (const c of points) out.push(`- ${label(c)}${mdText(c.text)}${cite([c.claimId])}`);
      if (points.length > 0 || (id === 'problem' && r.learning.prerequisites.length > 0)) out.push('');
      if (s.note !== null) out.push(`*${mdText(s.note)}*`, '');
    }

    const ex = r.learning.example;
    const exClaim = ex === null ? undefined : claims.get(ex.claimId);
    if (ex !== null && exClaim !== undefined) {
      out.push(`### ${mdText(ex.title)}`, '', `*Illustrative example written for this lesson: not from the paper, not executed.* ${mdText(exClaim.text)}`, '');
      if (ex.code !== null) out.push('```ts', ex.code.replace(/```/g, "'''"), '```', '');
    }

    if (r.learning.quiz.length > 0) {
      out.push('### Knowledge check', '');
      for (const q of r.learning.quiz) out.push(`${String(q.position)}. ${mdText(q.question)}`);
      out.push('', '### Answers', '');
      for (const q of r.learning.quiz) {
        const a = claims.get(q.answerClaimId);
        const x = claims.get(q.explanationClaimId);
        if (a !== undefined) out.push(`${String(q.position)}. ${mdText(a.text)}${x === undefined ? '' : ` *Why:* ${mdText(x.text)}`}${cite(evidenceOf(a))}`);
      }
      out.push('');
    }
  }

  out.push('## Original sources', '');
  if (paper !== undefined) {
    out.push(`- ${mdLink(`${paper.title} (arXiv abstract page)`, paper.absUrl)}`);
    if (paper.textUrl !== null) out.push(`- ${mdLink('HTML full text of this version', paper.textUrl)}`);
    out.push(`- Access: ${ACCESS_LINE[paper.access] ?? paper.access}. ${mdText(paper.accessReason)}`);
    const cited = new Set(r.claims.flatMap((c) => c.evidenceIds));
    const used = r.sources.filter((s) => cited.has(s.evidenceId)).map((s) => mdText(s.locator));
    if (used.length > 0) out.push(`- Sections cited: ${used.join('; ')}`);
  }
  out.push('');

  out.push('## Run details', '');
  out.push(`Candidates considered: ${String(r.candidates.considered)}.${r.candidates.attempts.length > 0 ? ` Full-text attempts: ${r.candidates.attempts.map((a) => `${mdText(a.title)} (${mdText(a.outcome)})`).join('; ')}.` : ''}`);
  if (r.omissions.length > 0) {
    out.push('', `Statements not published (${String(r.omissions.length)}):`);
    for (const o of r.omissions.slice(0, 20)) out.push(`- ${mdText(o.origin)} ${mdText(o.section)}: ${mdText(o.reason)}`);
  }
  const u = r.usageSummary;
  out.push('', `Model calls: ${String(u.paidCalls)} (${mdText(r.llm.provider)}${u.cacheHits > 0 ? `, ${String(u.cacheHits)} cached` : ''}); cost committed ${formatMicros(u.committedCostMicros)}, actual ${formatMicros(u.actualCostMicros)}${u.pricing === 'synthetic' ? ' (synthetic pricing)' : ''}; tokens ${String(u.inputTokens)} in / ${String(u.outputTokens)} out; month to date ${formatMicros(u.monthToDateCommittedMicros)}.`);
  if (r.warnings.length > 0) {
    out.push('', '## Warnings', '');
    for (const w of r.warnings) out.push(`- ${mdText(w)}`);
  }
  out.push('', `<!-- report ${r.reportId} rev ${String(r.revision)} run ${r.runId} schema ${r.schemaVersion} -->`, '');
  return out.join('\n');
}

/** Words in the lesson body (sources, run details and warnings excluded). */
export function deepDiveWordCount(markdown: string): number {
  const body = markdown.split('\n## Original sources')[0] ?? markdown;
  return body.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

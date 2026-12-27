import { formatMicros } from '../budget/ledger.ts';
import { localDate } from '../scheduling/slots.ts';
import { mdLink, mdText } from './markdown.ts';
import type { WeeklyClaim, WeeklyItem, WeeklyReport } from './weekly-report.ts';

/** Markdown for Saturday Weekly Intelligence, derived only from the structured record. */

const STATUS_LINE: Record<WeeklyReport['status'], string> = {
  published: 'Published: every trend statement below passed the evidence rules and verification',
  partial: 'Partial: part of the synthesis or its verification did not run (see Run details)',
  insufficient_evidence: 'No trend this week: no theme met the evidence rules (two distinct verified works)',
  no_new_research: 'No new research in this window',
};

const MATURITY_LABEL: Record<string, string> = {
  experimental: 'experimental',
  emerging_practice: 'emerging practice',
  established: 'established',
  declining: 'declining',
  unknown: 'unknown',
};

const CHANGE_LABEL: Record<string, string> = {
  no_baseline: 'no baseline',
  none_before: 'none in prior week',
  up: 'more',
  down: 'fewer',
  flat: 'same',
};

const COVERAGE_HEADING = '## Source coverage and methodology';

export function renderWeeklyMarkdown(r: WeeklyReport): string {
  const claims = new Map(r.claims.map((c) => [c.claimId, c]));
  const items = new Map(r.items.map((i) => [i.ref, i]));
  const s = r.snapshot;
  const day = (iso: string): string => localDate(new Date(iso), r.timezone);
  const ref = (refId: string): string => {
    const it = items.get(refId);
    return it === undefined ? '' : mdLink(it.title, it.url);
  };
  const cite = (c: WeeklyClaim): string => (c.itemRefs.length === 0 ? '' : ` *(${c.itemRefs.map(ref).filter((x) => x !== '').join('; ')})*`);
  const itemLine = (it: WeeklyItem): string => {
    const where = it.sourceIds.join(', ');
    return `${mdLink(it.title, it.url)} · ${mdText(where)}${it.score === null ? '' : ` · score ${String(it.score)}`}${it.publishedAt === null ? '' : ` · ${it.publishedAt.slice(0, 10)}`}`;
  };
  const out: string[] = [];

  out.push(`# Saturday Intelligence: ${r.slotDate}`, '');
  out.push(`Status: ${STATUS_LINE[r.status]}.${r.statusReason === null ? '' : ` ${mdText(r.statusReason)}.`}`);
  out.push('', `*Window: ${day(r.windowStart)} to ${day(r.windowEnd)} (${r.windowStart} exclusive to ${r.windowEnd} inclusive, ${mdText(r.timezone)}).*`);
  if (r.llm.synthetic) out.push('', '> Generated with the offline mock model: themes and observations are extractive placeholders, not model reasoning.');
  out.push('');

  // Week at a glance: code-computed counts only.
  const cur = s.totals.current;
  const pri = s.totals.prior;
  out.push('## Week at a glance', '');
  out.push(`- Distinct relevant works: ${String(cur.distinctWorks)} (${String(cur.relevant)} relevant records of ${String(cur.items)} collected: ${String(cur.papers)} papers, ${String(cur.posts)} posts).`);
  out.push(`- Revised earlier papers: ${String(cur.revisedItems)}; possible duplicates counted once: ${String(cur.mergedPossibleDuplicates)}; reposts of earlier items not counted: ${String(cur.repostsOfEarlierItems)}.`);
  out.push(`- Collection ran on ${String(cur.collectionDays)} day(s) of this window.`);
  if (s.history.baseline === 'available') out.push(`- Prior week: ${String(pri.distinctWorks)} distinct relevant works (collection on ${String(pri.collectionDays)} day(s)).`);
  else out.push(`- Baseline unavailable: ${mdText(s.history.baselineReason ?? 'not enough tracked history')}`);
  const topics = s.topics.filter((t) => t.current > 0 || t.prior > 0).slice(0, 10);
  if (topics.length > 0) {
    out.push('', s.history.baseline === 'available'
      ? '| Topic | This week | Prior week | Comparable sources (this / prior) | Change |'
      : '| Topic | This week |');
    out.push(s.history.baseline === 'available' ? '|---|---:|---:|---:|---|' : '|---|---:|');
    for (const t of topics) {
      out.push(s.history.baseline === 'available'
        ? `| ${mdText(t.label)} | ${String(t.current)} | ${String(t.prior)} | ${String(t.comparableCurrent ?? 0)} / ${String(t.comparablePrior ?? 0)} | ${CHANGE_LABEL[t.change] ?? t.change}${t.smallSample ? ' (small sample)' : ''} |`
        : `| ${mdText(t.label)} | ${String(t.current)} |`);
    }
    out.push('', '*Counts are distinct works in the tracked corpus by first discovery, not market-wide activity or adoption.*');
  }
  out.push('');

  out.push('## Key developments', '');
  if (r.keyDevelopments.length === 0) out.push('No ranked item this week.');
  for (const d of r.keyDevelopments) {
    const it = items.get(d.itemRef);
    if (it !== undefined) out.push(`- ${itemLine(it)}${d.alreadyReported === null ? '' : ` · already in ${mdText(d.alreadyReported)}`}`);
  }
  out.push('');

  out.push('## Trends', '');
  if (r.themes.length === 0) out.push(r.status === 'no_new_research' ? 'No items to compare.' : 'No theme met the evidence rules this week (at least two distinct works with verified observations).');
  for (const t of r.themes) {
    const hyp = claims.get(t.hypothesisClaimId);
    out.push(`### ${String(t.position)}. ${mdText(t.title)}`, '');
    out.push(`*Maturity: ${MATURITY_LABEL[t.maturity] ?? t.maturity} · evidence: ${t.evidenceStrength}${t.strengthNote === null ? '' : ` (${mdText(t.strengthNote)})`} · ${String(t.distinctWorks)} distinct works${t.smallSample ? ', small sample' : ''} · vs last week: ${t.changeFromPrevious}*`, '');
    if (hyp !== undefined) out.push(`*Interpretation:* ${mdText(hyp.text)}`, '');
    out.push('Evidence:');
    for (const id of t.observationClaimIds) {
      const c = claims.get(id);
      if (c !== undefined) out.push(`- ${mdText(c.text)}${cite(c)}`);
    }
    if (t.counterevidenceClaimIds.length > 0) {
      out.push('', 'Counterevidence:');
      for (const id of t.counterevidenceClaimIds) {
        const c = claims.get(id);
        if (c !== undefined) out.push(`- ${mdText(c.text)}${cite(c)}`);
      }
    }
    const imp = t.implicationClaimId === null ? undefined : claims.get(t.implicationClaimId);
    if (imp !== undefined) out.push('', `*Implication (interpretation):* ${mdText(imp.text)}`);
    if (t.watchNext.length > 0) {
      out.push('', 'Watch next (open questions):');
      for (const q of t.watchNext) out.push(`- ${mdText(q)}`);
    }
    out.push('');
  }

  out.push('## Contradictions and uncertainty', '');
  const contra = r.themes.flatMap((t) => t.counterevidenceClaimIds.map((id) => ({ t, c: claims.get(id) })));
  if (contra.length === 0) out.push('No verified counterevidence among the cited items.');
  for (const { t, c } of contra) if (c !== undefined) out.push(`- ${mdText(t.title)}: ${mdText(c.text)}${cite(c)}`);
  if (r.openQuestions.length > 0) {
    out.push('', 'What would confirm or reject these themes (open questions, not findings):');
    for (const q of r.openQuestions) out.push(`- ${mdText(q)}`);
  }
  out.push('');

  out.push('## Framework and tool changes, official deprecations', '');
  if (r.changes.length === 0) out.push('None stated by a tracked first-party source this week.');
  for (const g of r.changes) {
    const c = claims.get(g.claimId);
    if (c !== undefined) out.push(`- **${g.kind.replace('_', ' ')}**: ${mdText(c.text)}${cite(c)}`);
  }
  out.push('');

  out.push('## Maturity overview', '');
  if (r.themes.length === 0) out.push('No published themes.');
  for (const t of r.themes) out.push(`- ${mdText(t.title)}: ${MATURITY_LABEL[t.maturity] ?? t.maturity}${t.maturityNote === null ? '' : ` (${mdText(t.maturityNote)})`}`);
  out.push('');

  out.push('## Learning priorities', '');
  if (r.learningPriorities.length === 0) out.push('None this week.');
  for (const p of r.learningPriorities) out.push(`- *Recommendation:* ${mdText(p.text)}`);
  out.push('');

  out.push('## Suggested reads', '');
  if (r.suggestedReads.length === 0) out.push('None this week.');
  r.suggestedReads.forEach((rd, i) => {
    const it = items.get(rd.itemRef);
    if (it !== undefined) out.push(`${String(i + 1)}. ${itemLine(it)}. ${mdText(rd.reason)}`);
  });
  out.push('');

  out.push(COVERAGE_HEADING, '');
  for (const n of s.coverageNotes) out.push(`- ${mdText(n)}`);
  if (s.coverageNotes.length === 0) out.push('- Every tracked source had a successful collection this week and the prior week.');
  out.push('', '| Source | Runs this week (ok / problems) | New items | Prior week runs (ok) | Comparable |', '|---|---:|---:|---:|---|');
  for (const src of s.sources) out.push(`| ${mdText(src.name)}${src.official ? ' (first-party)' : ''} | ${String(src.current.runs)} (${String(src.current.okRuns)} / ${String(src.current.problemRuns)}) | ${String(src.current.newItems)} | ${String(src.prior.runs)} (${String(src.prior.okRuns)}) | ${src.comparable ? 'yes' : 'no'} |`);
  out.push('', `Tracked history: ${s.history.trackedSince === null ? 'none' : `since ${s.history.trackedSince.slice(0, 10)} (${String(s.history.daysOfHistory)} days)`}. ${s.history.horizons.map((h) => `${String(h.days)}-day comparison ${h.available ? 'available' : `not yet available (${mdText(h.reason ?? '')})`}`).join('; ')}.`);
  out.push('', 'Method: counts, windows, duplicates and coverage are computed by code. A theme needs at least two distinct works (a paper reposted on several sources, or a flagged near-duplicate, counts once) with observations verified against the item excerpts. Week-over-week changes use only sources tracked through both weeks. "Declining" needs a verified official deprecation; "established" needs first-party evidence, not paper counts.');
  out.push('');

  out.push('## Run details', '');
  out.push(`Evidence items: ${String(r.candidates.evidenceItems)}; scored by the Scout in this run: ${String(r.candidates.scoutedThisRun)}; relevant papers left unscored: ${String(r.candidates.unscoredRemaining)}.`);
  if (r.omissions.length > 0) {
    out.push('', `Not published (${String(r.omissions.length)}):`);
    for (const o of r.omissions.slice(0, 20)) out.push(`- ${mdText(o.reason)}`);
  }
  const u = r.usageSummary;
  out.push('', `Model calls: ${String(u.paidCalls)} (${mdText(r.llm.provider)}${u.cacheHits > 0 ? `, ${String(u.cacheHits)} cached` : ''}); cost committed ${formatMicros(u.committedCostMicros)}, actual ${formatMicros(u.actualCostMicros)}${u.pricing === 'synthetic' ? ' (synthetic pricing)' : ''}; tokens ${String(u.inputTokens)} in / ${String(u.outputTokens)} out; month to date ${formatMicros(u.monthToDateCommittedMicros)}.`);
  for (const w of r.warnings) out.push(`- Warning: ${mdText(w)}`);
  out.push('');
  return out.join('\n');
}

/** Words of the reader-facing body (coverage, methodology and run details excluded). */
export function weeklyWordCount(markdown: string): number {
  const body = markdown.split(`\n${COVERAGE_HEADING}`)[0] ?? markdown;
  return body.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

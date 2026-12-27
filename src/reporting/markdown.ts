import { formatMicros } from '../budget/ledger.ts';
import type { DailyReport } from './daily-report.ts';

/** Escape untrusted text for Markdown: no links, emphasis, HTML or table breaks from content. */
export function mdText(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/([\\`*_[\]<>#|~!])/g, '\\$1').trim();
}

/**
 * Like mdText, but a short inline code span written in the text (`claude`, `/memory`) stays a code
 * span: code spans are not interpreted as Markdown and the renderers escape their HTML. A span may
 * not hold a backtick or a pipe (tables), and is at most 100 characters; anything else is escaped.
 */
export function mdProse(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const escape = (t: string): string => t.replace(/([\\`*_[\]<>#|~!])/g, '\\$1');
  let out = '';
  let last = 0;
  for (const m of flat.matchAll(/`([^`|]{1,100})`/g)) {
    out += `${escape(flat.slice(last, m.index))}\`${m[1] ?? ''}\``;
    last = m.index + m[0].length;
  }
  return out + escape(flat.slice(last));
}

/** Only http(s) URLs that came from the database; parentheses and spaces encoded. */
export function mdLink(label: string, url: string): string {
  const u = new URL(url);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('refusing non-http link');
  return `[${mdText(label)}](${u.href.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/ /g, '%20')})`;
}

function day(iso: string | null): string {
  return iso === null ? 'unknown' : iso.slice(0, 10);
}

const TYPE_LABEL: Record<string, string> = { paper: 'Paper', research_post: 'Research post', engineering_post: 'Engineering post', release: 'Release', review: 'Review', other: 'Item' };

const STATUS_LINE: Record<DailyReport['status'], string> = {
  published: 'Published',
  partial: 'Partial: some sources or verification steps were incomplete (see below)',
  no_significant_updates: 'No significant updates',
  operational_status: 'Operational status only: no research could be collected',
};

export function renderDailyMarkdown(r: DailyReport): string {
  const claims = new Map(r.claims.map((c) => [c.claimId, c]));
  const out: string[] = [];
  out.push(`# Daily Pulse: ${r.slotDate}`, '');
  out.push(`Window ${r.windowStart} to ${r.windowEnd} (UTC; slot time zone ${r.timezone}). Status: ${STATUS_LINE[r.status]}.`);
  if (r.llm.synthetic) out.push('', '> Generated with the offline mock model: scores and summaries are deterministic placeholders, not model analysis.');
  out.push('');

  if (r.items.length === 0) {
    out.push(r.status === 'operational_status'
      ? 'No sources could be collected for this window, so there is nothing to report. This is not evidence that nothing was published.'
      : r.status === 'partial'
        ? 'No items are reported, but this run was incomplete (see warnings): this is not evidence that nothing significant was published.'
        : 'No significant updates passed the relevance and verification gates in this window.', '');
  }
  for (const item of r.items) {
    out.push(`## ${String(item.position)}. ${mdText(item.title)}`, '');
    const meta = [
      TYPE_LABEL[item.type] ?? 'Item',
      item.label === 'updated' ? 'Updated version' : 'New',
      `published ${day(item.publishedAt)}`,
      ...(item.versionDate !== null && item.versionDate !== item.publishedAt ? [`revised ${day(item.versionDate)}`] : []),
      `score ${item.score.total.toFixed(1)} (${item.score.confidence} confidence)`,
      ...(item.score.deepDiveCandidate ? ['deep-dive candidate'] : []),
    ];
    out.push(`*${meta.join(' · ')}*`, '');
    if (item.summaryWithheld !== null) out.push(`Summary withheld: ${mdText(item.summaryWithheld)}`, '');
    const sentence = (field: string, prefix: string): void => {
      for (const id of item.claimIds) {
        const c = claims.get(id);
        if (c?.field === field) out.push(`${prefix}${mdText(c.text)}`, '');
      }
    };
    sentence('contribution', '');
    sentence('engineeringRelevance', '**Why it matters:** ');
    const caveats = [...item.claimIds.map((id) => claims.get(id)).filter((c) => c?.field === 'caveat').map((c) => c?.text ?? ''), ...item.caveats];
    if (caveats.length > 0) out.push(`**Caveat:** ${caveats.map(mdText).join(' ')}`, '');
    const evidence = r.sources.filter((s) => s.itemId === item.itemId);
    out.push(`Source: ${mdLink(item.title, item.url)} (${item.sourceIds.join(', ')}${evidence.length > 0 ? `; evidence: ${evidence.map((e) => e.access.replace('_', ' ')).join(', ')}` : ''})`, '');
  }

  out.push(...renderArticles(r.articles));

  out.push('## Source coverage', '', '| Source | Status | Health | New items | Note |', '|---|---|---|---:|---|');
  for (const c of r.coverage) out.push(`| ${mdText(c.sourceId)} | ${c.status} | ${c.health ?? '-'} | ${String(c.newItems)} | ${mdText(c.reason ?? '')} |`);
  out.push('');
  const k = r.candidates;
  out.push('## Run details', '');
  out.push(`Candidates considered: ${String(k.considered)} (over cap: ${String(k.overCap)}); scored: ${String(k.scored)} (cached: ${String(k.cacheHits)}); unrankable: ${String(k.unrankable)}; not scored for budget: ${String(k.notScoredBudget)}; below threshold: ${String(k.belowThreshold)}; withheld after verification: ${String(k.withheldAfterVerification)}; trimmed for length: ${String(k.trimmedForLength)}.`, '');
  const u = r.usageSummary;
  out.push(`Model calls: ${String(u.paidCalls)} (${r.llm.provider}${u.pricing === 'synthetic' ? ', synthetic pricing' : ''}); cost committed ${formatMicros(u.committedCostMicros)}, actual ${formatMicros(u.actualCostMicros)}; tokens ${String(u.inputTokens)} in / ${String(u.outputTokens)} out; month to date ${formatMicros(u.monthToDateCommittedMicros)}.${u.uncertainReservations > 0 ? ` ${String(u.uncertainReservations)} reservation(s) with uncertain billing.` : ''}`, '');
  if (r.warnings.length > 0) {
    out.push('## Warnings', '');
    for (const w of r.warnings) out.push(`- ${mdText(w)}`);
    out.push('');
  }
  out.push(`<!-- report ${r.reportId} rev ${String(r.revision)} run ${r.runId} schema ${r.schemaVersion} -->`, '');
  return out.join('\n');
}

/** Words in the reader-facing body (items section), excluding coverage tables and run details. */
export const ARTICLES_HEADING = '## New articles on watched sources';

/**
 * The plain list of new posts, grouped by the source that first published them. Titles and
 * links come from the source; nothing here is ranked, summarized or verified by a model.
 */
export function renderArticles(a: DailyReport['articles']): string[] {
  const out = [ARTICLES_HEADING, ''];
  out.push('Every new post first seen on the blog and vendor sources in this window, newest first. Titles are as published; not ranked or summarized.', '');
  if (a.incompleteSources.length > 0) out.push(`> Possibly incomplete: ${a.incompleteSources.map(mdText).join(', ')} did not run cleanly (see Source coverage).`, '');
  if (a.entries.length === 0) {
    out.push(a.incompleteSources.length > 0 ? 'No new posts were found from the sources that ran.' : 'No new posts on the watched sources in this window.', '');
    return out;
  }
  const groups = new Map<string, DailyReport['articles']['entries']>();
  for (const e of a.entries) groups.set(e.sourceId, [...(groups.get(e.sourceId) ?? []), e]);
  for (const entries of groups.values()) {
    const first = entries[0];
    if (first === undefined) continue;
    out.push(`### ${mdText(first.sourceName)} (${String(entries.length)})`, '');
    for (const e of entries) {
      const date = e.publishedAt === null ? 'date unknown' : e.publishedAt.slice(0, 10);
      const also = e.alsoSeenOn.length > 0 ? ` · also on ${e.alsoSeenOn.map(mdText).join(', ')}` : '';
      out.push(`- ${mdLink(e.title, e.url)} · ${date}${also}`);
    }
    out.push('');
  }
  if (a.omitted > 0) out.push(`${String(a.omitted)} more new post(s) beyond the listing cap are not shown.`, '');
  return out;
}

/** Words in the research items only: the article list and appendix sections do not count. */
export function bodyWordCount(markdown: string): number {
  const body = markdown.split(/\n## (?:New articles on watched sources|Source coverage)/)[0] ?? markdown;
  return body.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

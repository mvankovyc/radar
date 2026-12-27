import type { ArxivParams } from '../schemas/config.ts';
import { sourceRecordSchema, type SourceRecord } from '../schemas/records.ts';
import { canonicalArxivUrl, cleanText, normalizeDoi, parseArxivRef } from '../services/normalize.ts';
import { parseSourceDate } from '../util/time.ts';
import { fetchLogged, recordFailure } from './fetch.ts';
import { countFields, emptyResult, type CollectionRequest, type CollectionResult, type Collector } from './types.ts';
import { asArray, attr, child, parseXml, textOf } from './xml.ts';

/** arXiv query API, https://info.arxiv.org/help/api/user-manual.html (verified 2026-12-22). */
export const ARXIV_API = 'https://export.arxiv.org/api/query';

export function arxivQueryUrl(category: string, start: number, maxResults: number): string {
  const params = new URLSearchParams({
    search_query: `cat:${category}`,
    sortBy: 'lastUpdatedDate',
    sortOrder: 'descending',
    start: String(start),
    max_results: String(maxResults),
  });
  return `${ARXIV_API}?${params.toString()}`;
}

export interface ParsedArxivFeed {
  totalResults: number | null;
  entries: { record: SourceRecord | null; key: string; reason: string | null }[];
}

/** Parse an arXiv Atom response. Throws on malformed XML or an API error feed. */
export function parseArxivFeed(xml: string, sourceId: string): ParsedArxivFeed {
  const root = parseXml(xml);
  const feed = child(root, 'feed');
  if (feed === undefined) throw new Error('arXiv response has no <feed> element');
  const total = textOf(child(feed, 'opensearch:totalResults'));
  const entries = asArray(child(feed, 'entry'));

  // Errors are returned as a feed with a single entry whose id points at /api/errors.
  const first = entries[0];
  if (entries.length === 1 && (textOf(child(first, 'id')) ?? '').includes('/api/errors')) {
    throw new Error(`arXiv API error: ${cleanText(textOf(child(first, 'summary')) ?? 'unknown')}`);
  }

  return {
    totalResults: total !== null && /^\d+$/.test(total) ? Number(total) : null,
    entries: entries.map((entry) => {
      const idText = textOf(child(entry, 'id')) ?? '';
      const links = asArray(child(entry, 'link'));
      const alternate = links.find((l) => attr(l, 'rel') === 'alternate');
      const ref = parseArxivRef(attr(alternate, 'href') ?? '') ?? parseArxivRef(idText);
      const key = idText || 'unknown-entry';
      if (ref === null) return { record: null, key, reason: 'no parseable arXiv id' };

      const primary = attr(child(entry, 'arxiv:primary_category'), 'term');
      const categories = asArray(child(entry, 'category'))
        .map((c) => attr(c, 'term'))
        .filter((c): c is string => c !== null);
      const ordered = primary === null ? categories : [primary, ...categories.filter((c) => c !== primary)];
      const journalRef = textOf(child(entry, 'arxiv:journal_ref'));

      const candidate = {
        sourceId,
        type: 'paper' as const,
        title: cleanText(textOf(child(entry, 'title')) ?? ''),
        abstract: ((): string | null => {
          const s = textOf(child(entry, 'summary'));
          return s === null || cleanText(s) === '' ? null : cleanText(s);
        })(),
        authors: asArray(child(entry, 'author'))
          .map((a) => cleanText(textOf(child(a, 'name')) ?? ''))
          .filter((n) => n !== ''),
        originalUrl: canonicalArxivUrl(ref.id) + (ref.version === null ? '' : `v${ref.version}`),
        arxivId: ref.id,
        arxivVersion: ref.version,
        doi: normalizeDoi(textOf(child(entry, 'arxiv:doi'))),
        publishedAt: parseSourceDate(textOf(child(entry, 'published'))),
        versionDate: parseSourceDate(textOf(child(entry, 'updated'))),
        sourceUpdatedAt: null,
        categories: ordered,
        popularity: {},
        // A journal reference is author-supplied; it is not verified peer review.
        reviewStatus: journalRef === null ? ('preprint' as const) : ('unknown' as const),
        sourceItemKey: key,
      };
      const parsed = sourceRecordSchema.safeParse(candidate);
      if (!parsed.success) {
        return { record: null, key, reason: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
      }
      return { record: parsed.data, key, reason: null };
    }),
  };
}

/**
 * Pages through a category sorted by last update (newest first) and keeps entries whose
 * version date falls in the window. Stops at the window start, at maxItems (truncated), or
 * when the API has no more results.
 */
export const arxivCollector: Collector = {
  async collect(request: CollectionRequest, signal: AbortSignal): Promise<CollectionResult> {
    const params = request.source.params as ArxivParams;
    // A category listing always has entries (sorted newest first), so zero entries = changed API.
    const result = emptyResult(1);
    const windowStart = Date.parse(request.window.start);
    const windowEnd = Date.parse(request.window.end);
    let start = 0;
    let scanned = 0;

    try {
      for (;;) {
        const pageSize = Math.min(params.pageSize, request.source.maxItems - scanned);
        const url = arxivQueryUrl(params.category, start, pageSize);
        const response = await fetchLogged(request, url, { accept: 'application/atom+xml', conditional: false }, result.fetches, signal);
        if (response.kind !== 'ok') throw new Error('unexpected 304 from arXiv without a conditional request');
        result.signals.documentsFetched++;
        const feed = parseArxivFeed(response.body, request.source.id);
        result.signals.unitsFound += feed.entries.length;
        const valid = feed.entries.flatMap((e) => (e.record === null ? [] : [e.record]));
        result.signals.unitsParsed += valid.length;
        countFields(result.signals, valid);

        let reachedWindowStart = false;
        for (const entry of feed.entries) {
          scanned++;
          if (entry.record === null) {
            result.rejected.push({ key: entry.key, reason: entry.reason ?? 'invalid' });
            continue;
          }
          const date = Date.parse(entry.record.versionDate ?? entry.record.publishedAt ?? '');
          if (Number.isNaN(date)) {
            result.rejected.push({ key: entry.key, reason: 'missing version date' });
            continue;
          }
          if (date < windowStart) {
            reachedWindowStart = true;
            continue;
          }
          if (date > windowEnd) continue;
          result.records.push(entry.record);
        }

        start += feed.entries.length;
        const exhausted = feed.entries.length === 0 || (feed.totalResults !== null && start >= feed.totalResults);
        if (reachedWindowStart || exhausted) break;
        if (scanned >= request.source.maxItems) {
          result.truncated = true;
          result.notes.push(`stopped after ${scanned} entries (maxItems) before reaching the window start`);
          break;
        }
      }
    } catch (error) {
      if (signal.aborted) throw error;
      recordFailure(result, error);
    }
    return result;
  },
};

import type { HtmlParams } from '../schemas/config.ts';
import { sourceRecordSchema, type SourceRecord } from '../schemas/records.ts';
import { errorMessage, fetchLogged, recordFailure } from './fetch.ts';
import { extractArticleMeta, extractIndexLinks, type IndexLink } from './html-extract.ts';
import { RobotsBlockedError, RobotsCache } from './robots.ts';
import { emptyResult, type CollectionRequest, type CollectionResult, type Collector } from './types.ts';

/** Links that failed this many times stop being retried automatically. */
const MAX_LINK_ATTEMPTS = 3;

/**
 * Sites without a feed: read one index page, find article links by URL path rules, and fetch
 * article pages only for links not seen before (bounded by maxDetailFetches). Every link's state
 * is persisted, so an article page is normally fetched once.
 */
export const htmlCollector: Collector = {
  async collect(request: CollectionRequest, signal: AbortSignal): Promise<CollectionResult> {
    const params = request.source.params as HtmlParams;
    const result = emptyResult(params.minIndexLinks);
    const robots = new RobotsCache(request, result.fetches, signal);
    const start = Date.parse(request.window.start);
    const end = Date.parse(request.window.end);

    try {
      await robots.assertAllowed(params.indexUrl, request.source);
      const index = await fetchLogged(request, params.indexUrl, { accept: 'text/html', conditional: true }, result.fetches, signal);
      if (index.kind === 'not_modified') {
        result.signals.documentsNotModified++;
        result.notes.push('index page not modified since last fetch');
        return result;
      }
      result.signals.documentsFetched++;
      const { links, anchorsTotal } = extractIndexLinks(index.body, index.finalUrl, {
        approvedHosts: request.source.approvedHosts,
        includePathPrefixes: params.includePathPrefixes,
        excludePathPrefixes: params.excludePathPrefixes,
        includePathPattern: params.includePathPattern,
      });
      result.signals.unitsFound = links.length;
      result.notes.push(`${links.length} article links among ${anchorsTotal} anchors`);

      const known = request.knownLinks();
      const toFetch: IndexLink[] = [];
      for (const link of links) {
        const state = known.get(link.url);
        if (state !== undefined && (state.state === 'collected' || state.state === 'out_of_window' || state.state === 'blocked' || state.attempts >= MAX_LINK_ATTEMPTS)) {
          continue; // already handled; nothing new
        }
        // A dated index entry older than the window needs no article fetch.
        if (link.publishedAt !== null && Date.parse(link.publishedAt) < start) {
          result.linkUpdates.push({ url: link.url, state: 'out_of_window', title: link.title, publishedAt: link.publishedAt, attempts: state?.attempts ?? 0 });
          continue;
        }
        toFetch.push(link);
      }

      const limit = params.detailPages ? params.maxDetailFetches : Number.POSITIVE_INFINITY;
      const selected = toFetch.slice(0, limit);
      for (const link of toFetch.slice(selected.length)) {
        result.linkUpdates.push({ url: link.url, state: 'pending', title: link.title, publishedAt: link.publishedAt, attempts: known.get(link.url)?.attempts ?? 0 });
      }
      if (toFetch.length > selected.length) {
        result.truncated = true;
        result.notes.push(`${toFetch.length - selected.length} new links deferred to later runs (maxDetailFetches=${params.maxDetailFetches})`);
      }

      // Links whose own article page supplied a title/date in this run (index cards may carry none).
      const titledByPage = new Set<string>();
      const datedByPage = new Set<string>();
      for (const link of selected) {
        const attempts = (known.get(link.url)?.attempts ?? 0) + 1;
        let title = link.title;
        let publishedAt = link.publishedAt;
        let description: string | null = null;
        let authors: string[] = [];
        let modifiedAt: string | null = null;
        let url = link.url;

        if (params.detailPages) {
          try {
            await robots.assertAllowed(link.url, request.source);
            // Counted only once allowed: a robots refusal is never evidence of a template change.
            result.signals.detailAttempted++;
            const page = await fetchLogged(request, link.url, { accept: 'text/html', conditional: false }, result.fetches, signal);
            if (page.kind !== 'ok') throw new Error('unexpected 304 for an unconditional request');
            const meta = extractArticleMeta(page.body, page.finalUrl, request.source.approvedHosts);
            if (meta.title === null) {
              result.linkUpdates.push({ url: link.url, state: 'failed', title, publishedAt, attempts });
              result.rejected.push({ key: link.url, reason: 'article page has no title metadata' });
              continue;
            }
            result.signals.detailParsed++;
            titledByPage.add(link.url);
            if (meta.publishedAt !== null) datedByPage.add(link.url);
            title = meta.title;
            publishedAt = meta.publishedAt ?? publishedAt;
            modifiedAt = meta.modifiedAt;
            description = meta.description;
            authors = meta.authors;
            url = meta.canonicalUrl ?? link.url;
          } catch (error) {
            if (signal.aborted) throw error;
            const blocked = error instanceof RobotsBlockedError;
            if (blocked) result.signals.blocked.push(errorMessage(error));
            else result.signals.fetchErrors.push(errorMessage(error));
            result.linkUpdates.push({ url: link.url, state: blocked ? 'blocked' : 'failed', title, publishedAt, attempts });
            continue;
          }
        }

        if (title === null) {
          result.linkUpdates.push({ url: link.url, state: 'failed', title, publishedAt, attempts });
          result.rejected.push({ key: link.url, reason: 'no title on index or article page' });
          continue;
        }
        if (publishedAt !== null && Date.parse(publishedAt) < start) {
          result.linkUpdates.push({ url: link.url, state: 'out_of_window', title, publishedAt, attempts });
          continue;
        }
        if (publishedAt === null) result.notes.push(`undated article kept: ${link.url}`);
        else if (Date.parse(publishedAt) > end) result.notes.push(`article dated after the window end kept: ${link.url}`);

        const record = sourceRecordSchema.safeParse({
          sourceId: request.source.id,
          type: params.itemType,
          title,
          abstract: description,
          authors,
          originalUrl: url,
          arxivId: null,
          arxivVersion: null,
          doi: null,
          publishedAt,
          versionDate: modifiedAt,
          sourceUpdatedAt: modifiedAt,
          categories: [],
          popularity: {},
          reviewStatus: 'unknown',
          sourceItemKey: link.url,
        } satisfies Record<keyof SourceRecord, unknown>);
        if (!record.success) {
          result.rejected.push({ key: link.url, reason: record.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
          result.linkUpdates.push({ url: link.url, state: 'failed', title, publishedAt, attempts });
          continue;
        }
        result.records.push(record.data);
        result.linkUpdates.push({ url: link.url, state: 'collected', title, publishedAt, attempts });
      }

      // Structural coverage of the index itself (independent of what is new).
      // A link counts as parsed when the index, an earlier run or its article page gave it a title.
      result.signals.unitsParsed = links.filter((l) => (l.title ?? known.get(l.url)?.title ?? null) !== null || titledByPage.has(l.url)).length;
      result.signals.withTitle = result.signals.unitsParsed;
      result.signals.withDate = links.filter((l) => (l.publishedAt ?? known.get(l.url)?.publishedAt ?? null) !== null || datedByPage.has(l.url)).length;
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof RobotsBlockedError) {
        result.status = 'failed';
        result.error = errorMessage(error);
        result.signals.blocked.push(result.error);
      } else {
        recordFailure(result, error);
      }
    }
    return result;
  },
};

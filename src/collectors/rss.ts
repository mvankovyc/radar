import type { RssParams } from '../schemas/config.ts';
import { sourceRecordSchema, type ItemType, type SourceRecord } from '../schemas/records.ts';
import { cleanText, htmlToText, normalizeDoi, parseArxivRef, truncate } from '../services/normalize.ts';
import { compileRules, decideItem, summarizeFeed } from './feed-filter.ts';
import { parseSourceDate } from '../util/time.ts';
import { fetchLogged, recordFailure } from './fetch.ts';
import { countFields, emptyResult, type CollectionRequest, type CollectionResult, type Collector, type RejectedRecord } from './types.ts';
import { asArray, attr, child, parseXml, textOf } from './xml.ts';

const MAX_EXCERPT = 2000;

interface RawFeedItem {
  key: string;
  title: string | null;
  link: string | null;
  published: string | null;
  updated: string | null;
  summaryHtml: string | null;
  authors: string[];
  categories: string[];
}

function rssItems(channel: unknown): RawFeedItem[] {
  return asArray(child(channel, 'item')).map((item) => {
    // <link>, <author>, <category> and <dc:creator> are parsed as arrays (shared tag names with Atom).
    const link = textOf(asArray(child(item, 'link'))[0]);
    const guid = textOf(child(item, 'guid'));
    const creators = asArray(child(item, 'dc:creator')).map(textOf);
    const authors = asArray(child(item, 'author')).map(textOf);
    return {
      key: guid ?? link ?? textOf(child(item, 'title')) ?? 'unknown-item',
      title: textOf(child(item, 'title')),
      link,
      published: textOf(child(item, 'pubDate')) ?? textOf(child(item, 'dc:date')),
      updated: null,
      summaryHtml: textOf(child(item, 'description')) ?? textOf(child(item, 'content:encoded')),
      authors: [...creators, ...authors].filter((a): a is string => a !== null && a.trim() !== ''),
      categories: asArray(child(item, 'category')).map(textOf).filter((c): c is string => c !== null && c.trim() !== '').map(cleanText),
    };
  });
}

function atomEntries(feed: unknown): RawFeedItem[] {
  return asArray(child(feed, 'entry')).map((entry) => {
    const links = asArray(child(entry, 'link'));
    const alternate = links.find((l) => attr(l, 'rel') === null || attr(l, 'rel') === 'alternate');
    const id = textOf(child(entry, 'id'));
    const href = attr(alternate, 'href');
    return {
      key: id ?? href ?? textOf(child(entry, 'title')) ?? 'unknown-entry',
      title: textOf(child(entry, 'title')),
      link: href,
      published: textOf(child(entry, 'published')),
      updated: textOf(child(entry, 'updated')),
      summaryHtml: textOf(child(entry, 'summary')) ?? textOf(child(entry, 'content')),
      authors: asArray(child(entry, 'author'))
        .map((a) => textOf(child(a, 'name')))
        .filter((a): a is string => a !== null && a.trim() !== ''),
      categories: asArray(child(entry, 'category')).map((c) => attr(c, 'term')).filter((c): c is string => c !== null && c.trim() !== '').map(cleanText),
    };
  });
}

export interface ParsedFeed {
  /** Number of <item>/<entry> elements in the document (structural units). */
  units: number;
  records: SourceRecord[];
  rejected: RejectedRecord[];
}

/** Parse RSS 2.0 or Atom into source records. Feed content is untrusted: HTML is reduced to text. */
export function parseFeed(xml: string, sourceId: string, itemType: ItemType): ParsedFeed {
  const root = parseXml(xml);
  const rss = child(root, 'rss');
  const atom = child(root, 'feed');
  let items: RawFeedItem[];
  if (rss !== undefined) {
    const channel = child(rss, 'channel');
    if (channel === undefined) throw new Error('RSS document has no <channel>');
    items = rssItems(channel);
  } else if (atom !== undefined) items = atomEntries(atom);
  else throw new Error('document is neither RSS 2.0 nor Atom');

  const records: SourceRecord[] = [];
  const rejected: RejectedRecord[] = [];
  for (const item of items) {
    if (item.link === null) {
      rejected.push({ key: item.key, reason: 'item has no link' });
      continue;
    }
    const summary = item.summaryHtml === null ? null : truncate(htmlToText(item.summaryHtml), MAX_EXCERPT);
    const ref = parseArxivRef(item.link);
    const published = parseSourceDate(item.published);
    const updated = parseSourceDate(item.updated);
    const parsed = sourceRecordSchema.safeParse({
      sourceId,
      type: ref === null ? itemType : 'paper',
      title: cleanText(htmlToText(item.title ?? '')),
      abstract: summary === '' ? null : summary,
      authors: item.authors.map(cleanText),
      originalUrl: item.link.trim(),
      arxivId: ref?.id ?? null,
      arxivVersion: ref?.version ?? null,
      doi: normalizeDoi(item.link),
      publishedAt: published ?? updated,
      versionDate: updated,
      sourceUpdatedAt: updated,
      categories: item.categories.slice(0, 50),
      popularity: {},
      reviewStatus: 'unknown',
      sourceItemKey: truncate(item.key, 2000),
    });
    if (parsed.success) records.push(parsed.data);
    else rejected.push({ key: item.key, reason: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
  }
  return { units: items.length, records, rejected };
}

/** Sort key: newest first; undated items sort last. */
function dateKey(record: SourceRecord): string {
  return record.versionDate ?? record.publishedAt ?? '';
}

export const rssCollector: Collector = {
  async collect(request: CollectionRequest, signal: AbortSignal): Promise<CollectionResult> {
    const params = request.source.params as RssParams;
    // A live feed always lists recent items, even when none are new to us.
    const result = emptyResult(1);
    if (params.feedUrl === null) {
      result.status = 'failed';
      result.error = 'no verified feed URL configured';
      result.signals.blocked.push(result.error);
      return result;
    }
    try {
      const response = await fetchLogged(
        request,
        params.feedUrl,
        { accept: 'application/atom+xml, application/rss+xml, application/xml;q=0.9, text/xml;q=0.8', conditional: true },
        result.fetches,
        signal,
      );
      if (response.kind === 'not_modified') {
        result.signals.documentsNotModified++;
        result.notes.push('feed not modified since last fetch');
        return result;
      }
      result.signals.documentsFetched++;
      const { units, records, rejected } = parseFeed(response.body, request.source.id, params.itemType);
      result.signals.unitsFound = units;
      result.signals.unitsParsed = records.length;
      countFields(result.signals, records);
      result.rejected.push(...rejected);

      // 1. Relevance: deterministic category/keyword rules over the whole document (no LLM).
      const rules = compileRules(params);
      const decisions = records.map((r) => decideItem(r, rules));
      const feed = summarizeFeed(records, decisions, rules);
      result.feed = feed;

      // If no item at all carries a wanted category, the feed's taxonomy probably changed.
      if (rules.categoryFilter && feed.acceptedByCategory === 0 && records.length > 0) {
        result.signals.parseErrors.push(`feed taxonomy changed: none of ${records.length} items carries any of [${params.includeCategories?.join(', ') ?? ''}]`);
      }

      // 2. Window, then 3. maxItems over relevant items only, newest first.
      const start = Date.parse(request.window.start);
      const end = Date.parse(request.window.end);
      const inWindow: { record: SourceRecord; decision: (typeof decisions)[number] }[] = [];
      records.forEach((record, i) => {
        const decision = decisions[i];
        if (decision === undefined) return;
        const date = record.versionDate ?? record.publishedAt;
        if (date !== null) {
          const t = Date.parse(date);
          if (t < start || t > end) return;
        }
        inWindow.push({ record, decision });
      });
      const relevant = inWindow.filter((x) => x.decision.accepted).sort((a, b) => dateKey(b.record).localeCompare(dateKey(a.record)));
      const kept = new Set(relevant.slice(0, request.source.maxItems).map((x) => x.record));
      if (relevant.length > kept.size) {
        result.truncated = true;
        result.notes.push(`maxItems=${request.source.maxItems} reached: ${relevant.length - kept.size} relevant items dropped`);
      }
      for (const { record, decision } of inWindow) {
        const isKept = kept.has(record);
        if (isKept) {
          result.records.push(record);
          if (record.publishedAt === null && record.versionDate === null) {
            result.notes.push(`item without a date kept as undated: ${truncate(record.sourceItemKey, 120)}`);
          }
        }
        result.itemOutcomes.push({
          itemKey: record.sourceItemKey,
          title: truncate(record.title, 300),
          url: record.originalUrl,
          publishedAt: record.publishedAt,
          outcome: !decision.accepted ? 'rejected' : isKept ? 'accepted' : 'dropped_max_items',
          rule: decision.rule,
          reason: isKept || !decision.accepted ? decision.reason : `${decision.reason}; dropped by maxItems`,
        });
      }
      if (params.includeCategories !== undefined || params.includeKeywords !== undefined) {
        result.notes.push(`relevance: ${feed.accepted} accepted (${feed.acceptedByCategory} by category, ${feed.acceptedByKeyword} by keyword), ${feed.rejected} rejected, ${feed.uncategorized} uncategorized of ${feed.items} items`);
      }
    } catch (error) {
      if (signal.aborted) throw error;
      recordFailure(result, error);
    }
    return result;
  },
};

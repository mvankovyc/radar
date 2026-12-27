import type { HttpClient } from '../http/client.ts';
import type { Logger } from '../observability/logger.ts';
import type { SourceConfig } from '../schemas/config.ts';
import type { SourceRecord } from '../schemas/records.ts';
import type { DecisionRule, FeedDiagnostics } from './feed-filter.ts';

export interface CollectionWindow {
  /** Inclusive UTC start. */
  start: string;
  /** Inclusive UTC end. */
  end: string;
}

/** One HTTP exchange, persisted to source_fetches. */
export interface FetchLog {
  url: string;
  statusCode: number | null;
  startedAt: string;
  durationMs: number;
  attempts: number;
  etag: string | null;
  lastModified: string | null;
  contentHash: string | null;
  bytes: number | null;
  notModified: boolean;
  error: string | null;
}

/** State of an article link discovered on an HTML index page. */
export interface IndexLinkState {
  url: string;
  state: 'pending' | 'collected' | 'out_of_window' | 'failed' | 'blocked';
  title: string | null;
  publishedAt: string | null;
  attempts: number;
}

export interface CollectionRequest {
  source: SourceConfig;
  window: CollectionWindow;
  http: HttpClient;
  logger: Logger;
  now: () => Date;
  /** Cached validators of the last successful fetch of a URL, for conditional GET; null disables. */
  lastValidators(url: string): { etag: string | null; lastModified: string | null } | null;
  /** Links already known for this source (HTML adapter), keyed by canonical URL. */
  knownLinks(): ReadonlyMap<string, IndexLinkState>;
}

/** Relevance decision for one in-window feed item, persisted with the run. */
export interface FeedItemOutcome {
  itemKey: string;
  title: string;
  url: string;
  publishedAt: string | null;
  outcome: 'accepted' | 'rejected' | 'dropped_max_items';
  rule: DecisionRule;
  reason: string;
}

export interface RejectedRecord {
  key: string;
  reason: string;
}

/**
 * Structural evidence gathered by a collector, used to tell an empty-but-healthy result apart
 * from a fetch failure or a change in the source's document structure.
 */
export interface StructureSignals {
  documentsFetched: number;
  documentsNotModified: number;
  /** Structural units found: feed entries, JSON array entries, or matching article links. */
  unitsFound: number;
  /** Units that yielded a valid record (before the window filter). */
  unitsParsed: number;
  /** Below this many units, the document no longer has the expected structure. */
  expectedMinUnits: number;
  /** Among parsed records: how many carried a title / a publication or version date. */
  withTitle: number;
  withDate: number;
  /** Detail pages attempted / that yielded required metadata (HTML adapter). */
  detailAttempted: number;
  detailParsed: number;
  /** Document-level failures: malformed XML/JSON, missing root, wrong shape. */
  parseErrors: string[];
  /** Network/HTTP failures. */
  fetchErrors: string[];
  /** Refused by URL policy or robots.txt. */
  blocked: string[];
}

export interface CollectionResult {
  /** `failed` means coverage is incomplete; records obtained before the failure are still returned. */
  status: 'ok' | 'failed';
  records: SourceRecord[];
  rejected: RejectedRecord[];
  fetches: FetchLog[];
  truncated: boolean;
  notes: string[];
  error: string | null;
  signals: StructureSignals;
  /** HTML adapter: link states to persist with the records. */
  linkUpdates: IndexLinkState[];
  /** Feed adapters: whole-document category and relevance statistics. */
  feed: FeedDiagnostics | null;
  /** Feed adapters: per-item relevance decisions for items inside the window. */
  itemOutcomes: FeedItemOutcome[];
}

export interface Collector {
  collect(request: CollectionRequest, signal: AbortSignal): Promise<CollectionResult>;
}

export function emptySignals(expectedMinUnits: number): StructureSignals {
  return {
    documentsFetched: 0, documentsNotModified: 0, unitsFound: 0, unitsParsed: 0, expectedMinUnits,
    withTitle: 0, withDate: 0, detailAttempted: 0, detailParsed: 0, parseErrors: [], fetchErrors: [], blocked: [],
  };
}

export function emptyResult(expectedMinUnits = 0): CollectionResult {
  return { status: 'ok', records: [], rejected: [], fetches: [], truncated: false, notes: [], error: null, signals: emptySignals(expectedMinUnits), linkUpdates: [], feed: null, itemOutcomes: [] };
}

/** Count title/date coverage of parsed records into the signals. */
export function countFields(signals: StructureSignals, records: readonly SourceRecord[]): void {
  for (const r of records) {
    if (r.title.trim() !== '') signals.withTitle++;
    if (r.publishedAt !== null || r.versionDate !== null) signals.withDate++;
  }
}

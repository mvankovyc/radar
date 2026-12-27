import { collectors as defaultCollectors } from '../collectors/registry.ts';
import { emptyResult, type CollectionResult, type CollectionWindow, type Collector } from '../collectors/types.ts';
import type { AppConfig } from '../config/load.ts';
import { transaction, type Db } from '../database/db.ts';
import { Repository } from '../database/repository.ts';
import type { HttpClient } from '../http/client.ts';
import { Semaphore } from '../http/rate-limit.ts';
import type { LlmClient } from '../llm/types.ts';
import type { Logger } from '../observability/logger.ts';
import type { AdapterId, Cadence, SourceConfig } from '../schemas/config.ts';
import type { IdGenerator } from '../util/hash.ts';
import { DAY_MS, HOUR_MS, type Clock } from '../util/time.ts';
import { evaluateHealth, type HealthReport } from './health.ts';
import { pickExploration, prefilter } from './prefilter.ts';
import { errorMessage, recordFailure } from '../collectors/fetch.ts';

export type CollectionMode = 'live' | 'fixture';

export interface CollectDeps {
  db: Db;
  config: AppConfig;
  http: HttpClient;
  clock: Clock;
  ids: IdGenerator;
  logger: Logger;
  /** Never called during collection; injected so tests can prove zero LLM calls. */
  llm: LlmClient;
  collectors?: Record<AdapterId, Collector>;
}

export interface CollectOptions {
  mode: CollectionMode;
  cadence: Cadence;
  /** Restrict to these source ids (still subject to enablement and integration status). */
  sourceIds?: readonly string[];
  signal?: AbortSignal;
  /** Health check only: fetch and parse, record health and fetch logs, but no records/cursors/links. */
  healthOnly?: boolean;
}

export interface SourceCoverage {
  sourceId: string;
  status: 'ok' | 'partial' | 'failed' | 'skipped';
  reason: string | null;
  window: CollectionWindow | null;
  fetched: number;
  newItems: number;
  newVersions: number;
  unchanged: number;
  rejected: number;
  possibleDuplicates: number;
  identityConflicts: number;
  candidates: number;
  truncated: boolean;
  cursorAdvanced: boolean;
  health: HealthReport | null;
  notes: string[];
}

export interface CollectSummary {
  runId: string;
  mode: CollectionMode;
  cadence: Cadence;
  status: 'success' | 'partial' | 'failed' | 'skipped';
  healthOnly: boolean;
  startedAt: string;
  finishedAt: string;
  coverage: SourceCoverage[];
  explorationSampled: number;
  llmCalls: 0;
}

/** Decide whether a source runs, and why not. Pure for testability. */
export function sourceEligibility(source: SourceConfig, mode: CollectionMode, cadence: Cadence): string | null {
  if (!source.enabled) return 'disabled in config';
  if (!source.cadences.includes(cadence)) return `not a ${cadence} source`;
  if (source.integrationStatus === 'unavailable') return 'integration unavailable';
  if (mode === 'live' && source.integrationStatus === 'unverified') return 'live contract unverified; fixture only';
  return null;
}

/** Window from the last successful cursor minus overlap, or the initial backfill. */
export function collectionWindow(cursor: string | null, now: Date, cadence: Cadence, config: AppConfig): CollectionWindow {
  const { overlapHours, dailyBackfillDays, weeklyBackfillDays } = config.settings.collection;
  const backfillStart = now.getTime() - (cadence === 'daily' ? dailyBackfillDays : weeklyBackfillDays) * DAY_MS;
  const start = cursor === null ? backfillStart : Math.max(backfillStart, Date.parse(cursor) - overlapHours * HOUR_MS);
  return { start: new Date(start).toISOString(), end: now.toISOString() };
}

function emptyCoverage(sourceId: string, status: SourceCoverage['status'], reason: string | null, window: CollectionWindow | null): SourceCoverage {
  return { sourceId, status, reason, window, fetched: 0, newItems: 0, newVersions: 0, unchanged: 0, rejected: 0, possibleDuplicates: 0, identityConflicts: 0, candidates: 0, truncated: false, cursorAdvanced: false, health: null, notes: [] };
}

export async function runCollection(deps: CollectDeps, options: CollectOptions): Promise<CollectSummary> {
  const { db, config, clock, logger } = deps;
  const registry = deps.collectors ?? defaultCollectors;
  const repo = new Repository(db, deps.ids);
  const signal = options.signal ?? new AbortController().signal;
  const runId = deps.ids('run');
  const healthOnly = options.healthOnly === true;
  const startedAt = clock.now().toISOString();
  const log = logger.child({ runId, workflow: 'collect', mode: options.mode });

  transaction(db, () => {
    repo.syncSources(config.sources, startedAt);
    repo.syncTopics(config.topics);
    repo.startRun({ id: runId, workflowId: options.healthOnly === true ? `health-${options.cadence}` : `collect-${options.cadence}`, mode: options.mode, configVersion: config.configVersion, startedAt });
  });

  const selected = config.sources.filter((s) => options.sourceIds === undefined || options.sourceIds.includes(s.id));
  const coverage: SourceCoverage[] = [];
  const global = new Semaphore(config.settings.collection.globalConcurrency);

  await Promise.all(selected.map((source) => global.use(async () => {
    const skip = sourceEligibility(source, options.mode, options.cadence);
    if (skip !== null) {
      coverage.push(emptyCoverage(source.id, 'skipped', skip, null));
      log.info('source skipped', { sourceId: source.id, reason: skip });
      return;
    }
    const now = clock.now();
    const window = collectionWindow(repo.sourceCursor(source.id), now, options.cadence, config);
    const sourceLog = log.child({ sourceId: source.id });
    sourceLog.info('collecting', { window });

    let result: CollectionResult;
    try {
      result = await registry[source.adapter].collect(
        {
          source, window, http: deps.http, logger: sourceLog, now: () => clock.now(),
          // A health check must see the real document, so it never sends conditional requests.
          lastValidators: (url) => (healthOnly ? null : repo.lastValidators(url)),
          knownLinks: () => repo.knownLinks(source.id),
        },
        signal,
      );
    } catch (error) {
      if (signal.aborted) throw error;
      result = emptyResult();
      recordFailure(result, error);
    }
    const health = evaluateHealth(result, repo.healthBaseline(source.id), { knownCategories: repo.knownCategories(source.id) });

    const cov = emptyCoverage(source.id, 'ok', null, window);
    cov.health = health;
    cov.fetched = result.records.length;
    cov.rejected = result.rejected.length;
    cov.truncated = result.truncated;
    cov.notes = [...result.notes.slice(0, 20), ...result.rejected.slice(0, 10).map((r) => `rejected ${r.key}: ${r.reason}`)];

    const attemptAt = clock.now().toISOString();
    // A structure change is a failure even if the collector "succeeded" with nothing parsed.
    const structurallyOk = health.status !== 'structure_changed';
    if (healthOnly) {
      transaction(db, () => {
        repo.recordFetches(runId, source.id, result.fetches);
        repo.recordHealth(runId, source.id, attemptAt, health);
        // Categories are diagnostics, not records: a health check also updates what has been seen.
        if (result.feed !== null) repo.upsertCategories(source.id, result.feed.categories, attemptAt);
      });
      cov.status = result.status === 'ok' && structurallyOk ? 'ok' : 'failed';
      cov.reason = structurallyOk ? result.error : health.message;
      coverage.push(cov);
      sourceLog.info('health checked', { health: health.status, message: health.message });
      return;
    }
    try {
      transaction(db, () => {
        repo.recordFetches(runId, source.id, result.fetches);
        repo.recordHealth(runId, source.id, attemptAt, health);
        repo.upsertIndexLinks(source.id, result.linkUpdates, attemptAt);
        if (result.feed !== null) repo.upsertCategories(source.id, result.feed.categories, attemptAt);
        repo.recordItemOutcomes(runId, source.id, result.itemOutcomes);
        for (const record of result.records) {
          const persisted = repo.persistRecord(record, { runId, nowIso: attemptAt, arxivAuthoritative: source.adapter === 'arxiv' });
          if (persisted.outcome === 'new_item') cov.newItems++;
          else if (persisted.outcome === 'new_version') cov.newVersions++;
          else cov.unchanged++;
          if (persisted.identityConflict !== null) {
            cov.identityConflicts++;
            cov.notes.push(`identity conflict kept separate: ${persisted.identityConflict}`);
          }
          if (persisted.outcome === 'new_item') {
            cov.possibleDuplicates += repo.flagPossibleDuplicates(persisted.itemId, record.title, record.type, config.settings.prefilter.possibleDuplicateSimilarity, attemptAt);
          }
          if (persisted.versionCreated || persisted.contentChanged) {
            const pf = prefilter(record.title, record.abstract, config.topics);
            repo.savePrefilter(persisted.versionId, pf);
            if (pf.status === 'candidate') cov.candidates++;
          }
        }
        // The cursor advances only when the source completed and everything above committed.
        const complete = result.status === 'ok' && structurallyOk;
        cov.status = complete ? 'ok' : result.records.length > 0 ? 'partial' : 'failed';
        cov.reason = structurallyOk ? result.error : health.message;
        cov.cursorAdvanced = complete;
        repo.updateSourceAfterRun({ sourceId: source.id, status: cov.status, attemptAt, cursor: complete ? window.end : null, error: result.error, coverage: cov });
      });
    } catch (error) {
      cov.status = 'failed';
      cov.reason = `persistence failed: ${errorMessage(error)}`;
      cov.cursorAdvanced = false;
      cov.newItems = cov.newVersions = cov.unchanged = cov.candidates = 0;
      transaction(db, () => {
        repo.recordFetches(runId, source.id, result.fetches);
        repo.recordHealth(runId, source.id, attemptAt, health);
        repo.updateSourceAfterRun({ sourceId: source.id, status: 'failed', attemptAt, cursor: null, error: cov.reason, coverage: cov });
      });
    }
    const fields = { status: cov.status, health: health.status, reason: cov.reason, fetched: cov.fetched, newItems: cov.newItems, newVersions: cov.newVersions };
    if (cov.status === 'ok' && (health.status === 'healthy' || health.status === 'empty' || health.status === 'not_modified')) sourceLog.info('source finished', fields);
    else sourceLog.warn('source finished', fields);
    coverage.push(cov);
  })));

  coverage.sort((a, b) => a.sourceId.localeCompare(b.sourceId));
  const explorationSampled = healthOnly ? 0 : transaction(db, () => {
    const picked = pickExploration(repo.unmatchedVersionsFromRun(runId), config.settings.prefilter.explorationSample, runId);
    repo.markExploration(picked.map((p) => p.versionId));
    return picked.length;
  });

  const attempted = coverage.filter((c) => c.status !== 'skipped');
  const status: CollectSummary['status'] =
    attempted.length === 0 ? 'skipped'
    : attempted.every((c) => c.status === 'failed') ? 'failed'
      : attempted.some((c) => c.status !== 'ok' || (c.health !== null && !['healthy', 'empty', 'not_modified'].includes(c.health.status))) ? 'partial'
        : 'success';
  const finishedAt = clock.now().toISOString();
  const summary: CollectSummary = { runId, mode: options.mode, cadence: options.cadence, status, healthOnly, startedAt, finishedAt, coverage, explorationSampled, llmCalls: 0 };
  repo.finishRun(runId, status, finishedAt, summary, status === 'failed' ? 'all attempted sources failed' : status === 'skipped' ? 'no eligible sources' : null);
  log.info('collection finished', { status, sources: coverage.length });
  return summary;
}

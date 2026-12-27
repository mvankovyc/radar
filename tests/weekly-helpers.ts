import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBudget } from '../src/budget/ledger.ts';
import type { AppConfig } from '../src/config/load.ts';
import type { Db } from '../src/database/db.ts';
import { createMockLlmClient, type MockHandler, type MockLlmClient } from '../src/llm/mock.ts';
import { MOCK_ROLE_HANDLERS } from '../src/llm/mock-roles.ts';
import { silentLogger } from '../src/observability/logger.ts';
import { weeklySlot } from '../src/scheduling/slots.ts';
import { sha256Hex, sequentialIds } from '../src/util/hash.ts';
import { fixedClock } from '../src/util/time.ts';
import { runWeeklyIntelligence, WEEKLY_ROLES, type WeeklyResult } from '../src/workflows/weekly-intelligence.ts';
import { memoryDb, testConfig } from './helpers.ts';
import { MOCK_CHOICE } from './pulse-helpers.ts';

/**
 * Synthetic weekly corpora written straight into the database (sources, collection runs with
 * health outcomes, items, sightings, topics, scores, duplicate flags), so each Saturday scenario
 * controls history, coverage and duplicates exactly. Every record is invented test data.
 */

/** Saturday slot 2026-12-26 08:00 Europe/Prague: window (2026-12-19T07:00Z, 2026-12-26T07:00Z]. */
export const SATURDAY = '2026-12-26';
export const WINDOW_START = '2026-12-19T07:00:00.000Z';
export const WINDOW_END = '2026-12-26T07:00:00.000Z';

export interface SeedItem {
  key: string;
  title: string;
  abstract: string;
  discoveredAt: string;
  sources: string[];
  topics: string[];
  type?: 'paper' | 'engineering_post';
  /** Latest Scout total; null = not scored by any run. */
  score?: number | null;
  prefilter?: 'candidate' | 'filtered_out';
  publishedAt?: string;
}

export class Corpus {
  readonly db: Db;
  readonly config: AppConfig;
  private readonly seedRun = 'run_seed';
  private runCount = 0;
  readonly items = new Map<string, { itemId: string; versionId: string }>();

  constructor(db: Db, config: AppConfig) {
    this.db = db;
    this.config = config;
    const at = '2026-01-01T00:00:00.000Z';
    for (const s of config.sources) {
      db.prepare(`INSERT OR IGNORE INTO sources (id, name, adapter, enabled, integration_status, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(s.id, s.name, s.adapter, s.enabled ? 1 : 0, s.integrationStatus, at);
    }
    for (const t of config.topics.topics) db.prepare('INSERT OR IGNORE INTO topics (id, label, priority, weight) VALUES (?, ?, ?, ?)').run(t.id, t.label, t.priority, t.weight);
    db.prepare(`INSERT INTO workflow_runs (id, workflow_id, mode, config_version, started_at, status) VALUES (?, 'seed', 'fixture', 'test', ?, 'success')`).run(this.seedRun, at);
  }

  /** One collection run at `at` with a health outcome per source (default: every enabled source healthy). */
  collection(at: string, outcomes: Record<string, string> = {}, only?: string[]): void {
    const runId = `run_collect_${String(++this.runCount)}`;
    this.db.prepare(`INSERT INTO workflow_runs (id, workflow_id, mode, config_version, started_at, finished_at, status) VALUES (?, 'collect-daily', 'fixture', 'test', ?, ?, 'success')`).run(runId, at, at);
    for (const s of this.config.sources) {
      if (!s.enabled || (only !== undefined && !only.includes(s.id))) continue;
      this.db.prepare(`INSERT INTO source_health (run_id, source_id, checked_at, status, message, metrics_json, checks_json) VALUES (?, ?, ?, ?, NULL, '{}', '[]')`)
        .run(runId, s.id, at, outcomes[s.id] ?? 'healthy');
    }
  }

  /** Daily collections at 06:00Z on each day in [from, to]. */
  dailyCollections(from: string, to: string, outcomes: Record<string, string> = {}, only?: string[]): void {
    for (let d = Date.parse(`${from}T06:00:00.000Z`); d <= Date.parse(`${to}T06:00:00.000Z`); d += 86_400_000) this.collection(new Date(d).toISOString(), outcomes, only);
  }

  item(i: SeedItem): { itemId: string; versionId: string } {
    const itemId = `item_${i.key}`;
    const versionId = `ver_${i.key}`;
    const type = i.type ?? 'paper';
    const url = type === 'paper' ? `https://arxiv.org/abs/2612.${String(80000 + this.items.size)}v1` : `https://example-blog.test/${i.key}`;
    this.db.prepare(`INSERT INTO research_items (id, canonical_key, type, canonical_url, title, published_at, discovered_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(itemId, `seed:${i.key}`, type, url, i.title, i.publishedAt ?? null, i.discoveredAt, i.discoveredAt);
    this.db.prepare(`INSERT INTO item_versions (id, item_id, version_key, version_number, title, abstract, content_hash, prefilter_status, prefilter_score, prefilter_version, first_seen_at)
      VALUES (?, ?, 'v1', 1, ?, ?, ?, ?, 0.75, 'prefilter-v3', ?)`)
      .run(versionId, itemId, i.title, i.abstract, sha256Hex(i.abstract), i.prefilter ?? 'candidate', i.discoveredAt);
    for (const s of i.sources) {
      this.db.prepare(`INSERT INTO source_sightings (source_id, item_id, version_id, source_item_key, original_url, first_observed_at, last_observed_at, first_run_id, last_run_id, categories_json, popularity_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '{}')`).run(s, itemId, versionId, `${s}:${i.key}`, url, i.discoveredAt, i.discoveredAt, this.seedRun, this.seedRun);
    }
    for (const t of i.topics) this.db.prepare(`INSERT INTO item_topics (version_id, topic_id, matched_terms_json, method) VALUES (?, ?, '[]', 'keyword')`).run(versionId, t);
    if (i.score !== null) {
      this.db.prepare(`INSERT INTO scores (version_id, cache_key, scoring_version, relevance, novelty, applicability, evidence, reproducibility, total, rankable, confidence, disposition, topics_json, rationale, brief_json, missing_evidence_json, created_at)
        VALUES (?, 'seed', 'seed', 4, 3, 4, 3, 3, ?, 1, 'medium', 'daily', ?, '', 'null', '[]', ?)`).run(versionId, i.score ?? 70, JSON.stringify(i.topics), i.discoveredAt);
    }
    const ids = { itemId, versionId };
    this.items.set(i.key, ids);
    return ids;
  }

  /** Flag two records as possible duplicates (as ingestion does for near-identical titles). */
  duplicate(aKey: string, bKey: string): void {
    const a = this.items.get(aKey)?.itemId ?? '';
    const b = this.items.get(bKey)?.itemId ?? '';
    const [x, y] = a < b ? [a, b] : [b, a];
    this.db.prepare(`INSERT INTO possible_duplicates (item_id, other_item_id, similarity, method, flagged_at) VALUES (?, ?, 0.9, 'title-jaccard', ?)`).run(x, y, WINDOW_END);
  }
}

export interface WeeklyHarness {
  db: Db;
  config: AppConfig;
  corpus: Corpus;
  llm: MockLlmClient;
  reportsDir: string;
  run(opts?: { slotDate?: string; force?: boolean; maxCostMicros?: number; now?: string; dryRun?: boolean }): Promise<WeeklyResult>;
}

let count = 0;

export function weeklyHarness(opts: { config?: AppConfig; db?: Db; handlers?: Partial<Record<string, MockHandler>> } = {}): WeeklyHarness {
  const config = opts.config ?? testConfig();
  const db = opts.db ?? memoryDb();
  const corpus = new Corpus(db, config);
  const llm = createMockLlmClient({ ...MOCK_ROLE_HANDLERS, ...opts.handlers });
  const reportsDir = mkdtempSync(join(tmpdir(), 'radar-weekly-'));
  const tag = String(++count);
  const seq = sequentialIds();
  const ids = (prefix: string): string => seq(`${prefix}_w${tag}`);
  const models = Object.fromEntries(WEEKLY_ROLES.map((r) => [r, MOCK_CHOICE]));
  return {
    db, config, corpus, llm, reportsDir,
    run(o = {}) {
      const clock = fixedClock(o.now ?? '2026-12-26T07:30:00.000Z');
      const schedule = config.schedules.workflows['weekly-intelligence'];
      const slot = weeklySlot(schedule.time, schedule.days, config.settings.timezone, { date: o.slotDate ?? SATURDAY }, config.settings.weeklyIntelligence.windowDays);
      return runWeeklyIntelligence(
        { db, config, llm, models, ids, now: () => clock.now(), logger: silentLogger, reportsDir, collect: () => Promise.resolve(null) },
        { mode: 'fixture', slot, budget: runBudget(config.settings.budget, 'weekly-intelligence', o.maxCostMicros), force: o.force === true, dryRun: o.dryRun === true },
      );
    },
  };
}

/** A typical week: two distinct evaluation papers plus a reposted one, a first-party post, history from 2026-12-01. */
export function seedTypicalWeek(c: Corpus): void {
  c.dailyCollections('2026-12-01', '2026-12-25');
  c.item({ key: 'prior-eval', title: '[Synthetic] Prior-week benchmark for agent evaluation', abstract: 'We introduce a prior-week benchmark for agent evaluation.', discoveredAt: '2026-12-15T06:00:00.000Z', sources: ['arxiv-cs-ai'], topics: ['llm-evaluation'], score: 70 });
  c.item({ key: 'eval-a', title: '[Synthetic] Replay harness for agent evaluation', abstract: 'We propose a replay harness that records tool calls for agent evaluation. The authors report 31% fewer flaky failures on 3 suites.', discoveredAt: '2026-12-20T06:00:00.000Z', sources: ['arxiv-cs-ai', 'arxiv-cs-lg', 'hf-daily-papers'], topics: ['llm-evaluation'], score: 82 });
  c.item({ key: 'eval-b', title: '[Synthetic] Judge calibration for LLM evaluation', abstract: 'We study calibration of LLM judges used in evaluation pipelines.', discoveredAt: '2026-12-21T06:00:00.000Z', sources: ['arxiv-cs-cl'], topics: ['llm-evaluation'], score: 77 });
  c.item({ key: 'eval-c', title: '[Synthetic] Property-based tests for agent tools', abstract: 'We apply property-based testing to agent tool interfaces.', discoveredAt: '2026-12-22T06:00:00.000Z', sources: ['arxiv-cs-lg'], topics: ['llm-evaluation'], score: 74 });
  c.item({ key: 'ctx-a', title: '[Synthetic] Context budgets for coding agents', abstract: 'We measure context budgets for long-running coding agents.', discoveredAt: '2026-12-23T06:00:00.000Z', sources: ['arxiv-cs-ai'], topics: ['context-engineering'], score: 69 });
  c.item({ key: 'post-eval', type: 'engineering_post', title: '[Synthetic] How we evaluate agents', abstract: 'Our team runs nightly agent evaluations with replayed traces.', discoveredAt: '2026-12-24T06:00:00.000Z', sources: ['openai-research'], topics: ['llm-evaluation'], score: null, publishedAt: '2026-12-23T10:00:00.000Z' });
}

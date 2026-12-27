import { createHttpClient } from '../src/app.ts';
import { loadConfig, type AppConfig } from '../src/config/load.ts';
import { migrate, openDatabase, type Db } from '../src/database/db.ts';
import { createFixtureTransport, loadFixtureManifest, type FixtureManifest } from '../src/http/fixture-transport.ts';
import type { Transport } from '../src/http/client.ts';
import { createDenyingLlmClient, type RecordingLlmClient } from '../src/llm/types.ts';
import { silentLogger } from '../src/observability/logger.ts';
import { runCollection, type CollectOptions, type CollectSummary } from '../src/services/collect.ts';
import { sequentialIds } from '../src/util/hash.ts';
import { fixedClock, type Clock } from '../src/util/time.ts';

export const FIXTURE_DIR = 'tests/fixtures';
export const FIXTURE_NOW = '2026-12-20T06:00:00.000Z';

export function testConfig(): AppConfig {
  return loadConfig('config');
}

export function memoryDb(): Db {
  const db = openDatabase(':memory:');
  migrate(db, () => new Date(FIXTURE_NOW));
  return db;
}

export function defaultManifest(): FixtureManifest {
  return loadFixtureManifest(`${FIXTURE_DIR}/manifest.json`).manifest;
}

export interface Harness {
  db: Db;
  config: AppConfig;
  llm: RecordingLlmClient;
  requests: string[];
  collect(options?: Partial<CollectOptions>, clock?: Clock): Promise<CollectSummary>;
}

let harnessCount = 0;

/** Collection wired to an in-memory DB, a fixture (or custom) transport and a denying LLM client. */
export function harness(opts: { manifest?: FixtureManifest; transport?: Transport; config?: AppConfig; db?: Db } = {}): Harness {
  const config = opts.config ?? testConfig();
  const db = opts.db ?? memoryDb();
  const llm = createDenyingLlmClient();
  // Distinct prefix per harness so several harnesses can share one database.
  const tag = String(++harnessCount);
  const seq = sequentialIds();
  const ids = (prefix: string): string => seq(`${prefix}_h${tag}`);
  const requests: string[] = [];
  let transport: Transport;
  if (opts.transport !== undefined) {
    const inner = opts.transport;
    transport = (url, init) => { requests.push(url); return inner(url, init); };
  } else {
    const fx = createFixtureTransport(opts.manifest ?? defaultManifest(), FIXTURE_DIR);
    transport = (url, init) => { requests.push(url); return fx.transport(url, init); };
  }
  return {
    db, config, llm, requests,
    collect: (options = {}, clock = fixedClock(FIXTURE_NOW)) => {
      const http = createHttpClient({ config, logger: silentLogger, clock, transport, resolver: null, sleep: () => Promise.resolve(), random: () => 0 });
      return runCollection(
        { db, config, http, clock, ids, logger: silentLogger, llm },
        { mode: 'fixture', cadence: 'daily', ...options },
      );
    },
  };
}

export function count(db: Db, sql: string, ...params: (string | number)[]): number {
  const row = db.prepare(sql).get(...params) as { n: number } | undefined;
  return row?.n ?? 0;
}

export function withRoutes(manifest: FixtureManifest, routes: FixtureManifest['routes']): FixtureManifest {
  return { ...manifest, routes: [...routes, ...manifest.routes] };
}

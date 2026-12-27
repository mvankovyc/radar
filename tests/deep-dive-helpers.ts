import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHttpClient } from '../src/app.ts';
import { runBudget } from '../src/budget/ledger.ts';
import type { AppConfig } from '../src/config/load.ts';
import type { Db } from '../src/database/db.ts';
import { createFixtureTransport, type FixtureManifest } from '../src/http/fixture-transport.ts';
import { createMockLlmClient, type MockHandler, type MockLlmClient } from '../src/llm/mock.ts';
import { MOCK_ROLE_HANDLERS } from '../src/llm/mock-roles.ts';
import { silentLogger } from '../src/observability/logger.ts';
import { weeklySlot } from '../src/scheduling/slots.ts';
import { sequentialIds } from '../src/util/hash.ts';
import { fixedClock } from '../src/util/time.ts';
import { DEEP_DIVE_ROLES, runDeepDive, type DeepDiveResult } from '../src/workflows/deep-dive.ts';
import { defaultManifest, FIXTURE_DIR, memoryDb, testConfig } from './helpers.ts';
import { MOCK_CHOICE, pulseHarness } from './pulse-helpers.ts';

/** Wednesday of the fixture week (FIXTURE_NOW is Sunday 2026-12-20). */
export const FIXTURE_WEDNESDAY = '2026-12-23';

export interface DeepDiveHarness {
  db: Db;
  config: AppConfig;
  /** Model calls made by deep-dive runs only (the seeding daily pulse uses its own client). */
  llm: MockLlmClient;
  /** URLs requested by deep-dive runs only. */
  requests: string[];
  reportsDir: string;
  run(opts?: { slotDate?: string; force?: boolean; maxCostMicros?: number; arxivId?: string; now?: string }): Promise<DeepDiveResult>;
}

let count = 0;

/**
 * Seeds scores with a mock Daily Pulse on the fixture sources (unless `seed` is false), then runs
 * the deep dive against the same database with a recording mock client and fixture transport.
 */
export async function deepDiveHarness(opts: { manifest?: FixtureManifest; handlers?: Partial<Record<string, MockHandler>>; config?: AppConfig; seed?: boolean } = {}): Promise<DeepDiveHarness> {
  const config = opts.config ?? testConfig();
  const db = memoryDb();
  if (opts.seed !== false) {
    const pulse = await pulseHarness({ config, db }).run();
    if (pulse.status === 'failed') throw new Error(`seeding daily pulse failed: ${pulse.reason ?? ''}`);
  }
  const llm = createMockLlmClient({ ...MOCK_ROLE_HANDLERS, ...opts.handlers });
  const fx = createFixtureTransport(opts.manifest ?? defaultManifest(), FIXTURE_DIR);
  const requests: string[] = [];
  const transport: typeof fx.transport = (url, init) => {
    requests.push(url);
    return fx.transport(url, init);
  };
  const reportsDir = mkdtempSync(join(tmpdir(), 'radar-deep-dive-'));
  const tag = String(++count);
  const seq = sequentialIds();
  const ids = (prefix: string): string => seq(`${prefix}_d${tag}`);
  const models = Object.fromEntries(DEEP_DIVE_ROLES.map((r) => [r, MOCK_CHOICE]));
  return {
    db, config, llm, requests, reportsDir,
    run(o = {}) {
      const clock = fixedClock(o.now ?? '2026-12-23T07:00:00.000Z');
      const http = createHttpClient({ config, logger: silentLogger, clock, transport, resolver: null, sleep: () => Promise.resolve(), random: () => 0 });
      const schedule = config.schedules.workflows['wednesday-deep-dive'];
      const slot = weeklySlot(schedule.time, schedule.days, config.settings.timezone, { date: o.slotDate ?? FIXTURE_WEDNESDAY }, config.settings.deepDive.windowDays);
      return runDeepDive(
        { db, config, llm, models, http, ids, now: () => clock.now(), logger: silentLogger, reportsDir },
        { mode: 'fixture', slot, budget: runBudget(config.settings.budget, 'wednesday-deep-dive', o.maxCostMicros), force: o.force === true, dryRun: false, ...(o.arxivId === undefined ? {} : { arxivId: o.arxivId }) },
      );
    },
  };
}

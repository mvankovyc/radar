import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelChoice } from '../src/agents/runner.ts';
import { runBudget } from '../src/budget/ledger.ts';
import type { AppConfig } from '../src/config/load.ts';
import type { Db } from '../src/database/db.ts';
import type { FixtureManifest } from '../src/http/fixture-transport.ts';
import { createMockLlmClient, MOCK_MODEL, MOCK_PRICING, MOCK_PRICING_VERSION, type MockHandler, type MockLlmClient } from '../src/llm/mock.ts';
import { MOCK_ROLE_HANDLERS } from '../src/llm/mock-roles.ts';
import { silentLogger } from '../src/observability/logger.ts';
import type { RoleId } from '../src/schemas/config.ts';
import { dailySlot } from '../src/scheduling/slots.ts';
import { sequentialIds } from '../src/util/hash.ts';
import { fixedClock } from '../src/util/time.ts';
import { runDailyPulse, type DailyPulseResult } from '../src/workflows/daily-pulse.ts';
import { FIXTURE_NOW, harness, memoryDb, testConfig } from './helpers.ts';

export const MOCK_CHOICE: ModelChoice = { provider: 'mock', model: MOCK_MODEL, reasoningEffort: null, pricing: MOCK_PRICING, pricingVersion: MOCK_PRICING_VERSION };

let pulseCount = 0;

export interface PulseHarness {
  db: Db;
  config: AppConfig;
  llm: MockLlmClient;
  reportsDir: string;
  run(opts?: { now?: string; slotDate?: string; force?: boolean; maxCostMicros?: number; noCollect?: boolean; dryRun?: boolean; sourceIds?: string[] }): Promise<DailyPulseResult>;
}

export function pulseHarness(opts: { config?: AppConfig; db?: Db; manifest?: FixtureManifest; handlers?: Partial<Record<string, MockHandler>>; models?: Partial<Record<RoleId, ModelChoice>> } = {}): PulseHarness {
  const config = opts.config ?? testConfig();
  const db = opts.db ?? memoryDb();
  const llm = createMockLlmClient({ ...MOCK_ROLE_HANDLERS, ...opts.handlers });
  const reportsDir = mkdtempSync(join(tmpdir(), 'radar-reports-'));
  const tag = String(++pulseCount);
  const seq = sequentialIds();
  const ids = (prefix: string): string => seq(`${prefix}_p${tag}`);
  const models = { 'research-scout': MOCK_CHOICE, 'fact-checker': MOCK_CHOICE, ...opts.models };
  return {
    db, config, llm, reportsDir,
    async run(o = {}) {
      const now = o.now ?? FIXTURE_NOW;
      const clock = fixedClock(now);
      const collector = harness({ db, config, ...(opts.manifest === undefined ? {} : { manifest: opts.manifest }) });
      const slot = dailySlot(config.schedules.workflows['daily-pulse'].time, config.settings.timezone, o.slotDate === undefined ? { now: clock.now() } : { date: o.slotDate });
      return runDailyPulse(
        {
          db, config, llm, models, ids, now: () => clock.now(), logger: silentLogger, reportsDir,
          collect: async () => (o.noCollect === true ? null : collector.collect({ ...(o.sourceIds === undefined ? {} : { sourceIds: o.sourceIds }) }, clock)),
        },
        { mode: 'fixture', slot, budget: runBudget(config.settings.budget, 'daily-pulse', o.maxCostMicros), force: o.force === true, dryRun: o.dryRun === true },
      );
    },
  };
}

export function callsByRole(llm: MockLlmClient): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of llm.calls) out[c.roleId] = (out[c.roleId] ?? 0) + 1;
  return out;
}

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LabDesignerInput, LabDesignOutput } from '../src/agents/lab-designer.ts';
import type { LessonEducatorInput, LessonTheoryOutput } from '../src/agents/lesson-educator.ts';
import { createHttpClient } from '../src/app.ts';
import { runBudget } from '../src/budget/ledger.ts';
import type { AppConfig } from '../src/config/load.ts';
import type { Db } from '../src/database/db.ts';
import { createFixtureTransport, type FixtureManifest } from '../src/http/fixture-transport.ts';
import { createMockLlmClient, type MockHandler, type MockLlmClient } from '../src/llm/mock.ts';
import { extractData, MOCK_ROLE_HANDLERS, mockLabDesigner, mockLessonEducator } from '../src/llm/mock-roles.ts';
import { silentLogger } from '../src/observability/logger.ts';
import { weeklySlot } from '../src/scheduling/slots.ts';
import { sequentialIds } from '../src/util/hash.ts';
import { fixedClock } from '../src/util/time.ts';
import { LAB_ROLES, runSundayLab, type LabResult } from '../src/workflows/sunday-lab.ts';
import { defaultManifest, FIXTURE_DIR } from './helpers.ts';
import { MOCK_CHOICE } from './pulse-helpers.ts';

/** Sunday 2026-12-27 08:00 Europe/Prague. */
export const SUNDAY = '2026-12-27';

export interface LabHarness {
  llm: MockLlmClient;
  reportsDir: string;
  /** Every URL the fixture transport was asked for, in order. */
  requests: string[];
  run(opts?: { slotDate?: string; force?: boolean; maxCostMicros?: number; dryRun?: boolean; lessonId?: string }): Promise<LabResult>;
}

let count = 0;

/** Routes of the default manifest for code.claude.com, edited per test. */
export function docsManifest(edit: (routes: FixtureManifest['routes']) => FixtureManifest['routes'] = (r) => r): FixtureManifest {
  const base = defaultManifest();
  return { ...base, routes: edit(base.routes.filter((r) => r.host === 'code.claude.com')) };
}

export function labHarness(db: Db, config: AppConfig, handlers: Partial<Record<string, MockHandler>> = {}, manifest: FixtureManifest = docsManifest()): LabHarness {
  const llm = createMockLlmClient({ ...MOCK_ROLE_HANDLERS, ...handlers });
  const reportsDir = mkdtempSync(join(tmpdir(), 'radar-lab-'));
  const tag = String(++count);
  const seq = sequentialIds();
  const ids = (prefix: string): string => seq(`${prefix}_l${tag}`);
  const models = Object.fromEntries(LAB_ROLES.map((r) => [r, MOCK_CHOICE]));
  const fx = createFixtureTransport(manifest, FIXTURE_DIR);
  return {
    llm, reportsDir, requests: fx.requests,
    run(o = {}) {
      const schedule = config.schedules.workflows['sunday-lab'];
      const slot = weeklySlot(schedule.time, schedule.days, config.settings.timezone, { date: o.slotDate ?? SUNDAY });
      const clock = fixedClock(new Date(Date.parse(slot.at) + 30 * 60_000).toISOString());
      const http = createHttpClient({ config, logger: silentLogger, clock, transport: fx.transport, resolver: null, sleep: () => Promise.resolve(), random: () => 0 });
      return runSundayLab(
        { db, config, llm, models, ids, now: () => clock.now(), logger: silentLogger, reportsDir, http },
        { mode: 'fixture', slot, budget: runBudget(config.settings.budget, 'sunday-lab', o.maxCostMicros), force: o.force === true, dryRun: o.dryRun === true, ...(o.lessonId === undefined ? {} : { lessonId: o.lessonId }) },
      );
    },
  };
}

/** A Lab Designer handler that edits the mock design (to simulate model misbehaviour); `call` counts from 1. */
export function editedDesigner(edit: (out: LabDesignOutput, input: LabDesignerInput, call: number) => LabDesignOutput): MockHandler {
  let call = 0;
  return (request, attempt) => {
    const base = JSON.parse(mockLabDesigner(request, attempt) as string) as LabDesignOutput;
    return JSON.stringify(edit(base, extractData(request) as LabDesignerInput, ++call));
  };
}

/** A Technical Educator handler that edits the mock theory. */
export function editedTheory(edit: (out: LessonTheoryOutput, input: LessonEducatorInput) => LessonTheoryOutput): MockHandler {
  return (request, attempt) => {
    const base = JSON.parse(mockLessonEducator(request, attempt) as string) as LessonTheoryOutput;
    return JSON.stringify(edit(base, extractData(request) as LessonEducatorInput));
  };
}

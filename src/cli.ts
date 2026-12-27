import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createHttpClient } from './app.ts';
import { budgetMonth } from './budget/ledger.ts';
import { CliUsageError, commandCosts, commandDailyPulse } from './commands/daily-pulse.ts';
import { commandDeepDive } from './commands/deep-dive.ts';
import { commandBudget } from './commands/budget.ts';
import { commandOps, commandRetention, commandSchedule } from './commands/schedule.ts';
import { startUi } from './ui/server.ts';
import { ExportError, exportSiteData } from './hosting/export.ts';
import { prepareHosting } from './hosting/prepare.ts';
import { pullState, pushState, readSidecar, StateError } from './hosting/state.ts';
import { commandLab, commandSundayLab } from './commands/sunday-lab.ts';
import { commandWeeklyIntelligence } from './commands/weekly-intelligence.ts';
import { ConfigError, loadConfig, type AppConfig } from './config/load.ts';
import { currentSchemaVersion, migrate, openDatabase, type Db } from './database/db.ts';
import { createFixtureTransport, loadFixtureManifest } from './http/fixture-transport.ts';
import { createDenyingLlmClient } from './llm/types.ts';
import { createLogger, parseLogLevel, type Logger } from './observability/logger.ts';
import { cadenceSchema } from './schemas/config.ts';
import { runCollection, sourceEligibility, type CollectSummary } from './services/collect.ts';
import { shortlist, type ShortlistInput } from './services/prefilter.ts';
import { randomIds } from './util/hash.ts';
import { fixedClock, systemClock, type Clock } from './util/time.ts';

const USAGE = `Usage: npm run radar -- <command> [options]

Commands:
  db:migrate                 Apply pending database migrations
  config:check               Validate config files and print source integration status
  collect                    Collect, normalize, deduplicate, prefilter and persist records
      --fixture              Offline: serve sources from tests/fixtures (separate fixture DB)
      --fixture-manifest P   Fixture manifest (default tests/fixtures/manifest.json)
      --cadence daily|weekly Which sources to collect (default daily)
      --source ID            Only this source (repeatable)
      --now ISO              Pin the clock (reproducible windows); fixture default from manifest
      --dry-run              Run everything, then roll back all database changes
  health                     Fetch and parse each source WITHOUT storing records; classify it as
                             healthy / empty / not_modified / degraded / structure_changed /
                             fetch_failed / blocked. Exit code 3 if any source needs attention.
      --fixture, --source, --cadence, --now as for collect
  daily-pulse                Collect, rank (Scout), verify (Fact Checker) and publish the Daily Pulse
      --fixture              Offline sources from fixtures (fixture DB, reports/fixture/)
      --llm mock|openai      Model client (default mock; openai needs liveEnabled, config/models.json
                             and the API key env var)
      --slot YYYY-MM-DD      Report for that day's scheduled slot (default: latest slot <= now)
      --force                New revision even if a report exists for the slot
      --max-cost USD         Lower the per-run cost cap (never raises it), e.g. 0.05
      --no-collect           Rank what earlier collections stored; skip collection
      --dry-run              Mock model, nothing saved, report printed instead of written
      --now ISO              Pin the clock
  wednesday-deep-dive        Study the best unanalysed paper of the last 7 days: full text (arXiv HTML)
                             or a labelled abstract-only note; Analyst, Critical Reviewer, Fact
                             Checker, Technical Educator; uses stored daily scores (run daily-pulse first)
      --fixture, --llm, --force, --max-cost, --dry-run, --now as for daily-pulse
      --slot YYYY-MM-DD      A Wednesday (default: latest Wednesday slot <= now)
      --paper ARXIV_ID       Study this stored paper instead (manual priority override)
  weekly-intelligence        Saturday trends: code counts and coverage for the week, Scout for unscored
                             items only, Trend Analyst, Fact Checker; reuses daily scores and findings
      --fixture, --llm, --force, --max-cost, --no-collect, --dry-run, --now as for daily-pulse
      --slot YYYY-MM-DD      A Saturday (default: latest Saturday slot <= now)
  sunday-lab                 The next Claude Code lesson of config/curriculum.json, built only from
                             the official documentation (fetched as Markdown): theory about 30 min
                             (Educator), then a 30-min lab (Lab Designer, code checks, one wording
                             correction), Fact Checker; the lab is saved as not_started. Nothing
                             in the lab is executed
      --fixture, --llm, --force, --max-cost, --dry-run, --now as for daily-pulse
      --slot YYYY-MM-DD      A Sunday (default: latest Sunday slot <= now)
      --lesson ID            This curriculum lesson instead of the next one (repeat or catch up)
  lab [--id ID]              List labs, or show one; with --status not_started|in_progress|completed|
                             abandoned and/or --metric NAME --value V [--note TEXT] record your progress
  schedule [--once]          The single scheduler: runs each enabled workflow of config/schedules.json
                             at its slot; after a restart only the latest missed slot (catchUp);
                             bounded retries; one scheduler per database (lock with heartbeat).
                             Live needs --llm openai and budget.liveEnabled; --once = one tick
      --fixture [--workflow ID ...] [--now ISO]   Offline with the mock model (any workflows)
  ops [--days N]             Operations summary: scheduler, slots, runs and failures, source
                             problems, budget, retention (default 14 days)
  retention [--apply]        Prune old operational records (fetch log, feed decisions, role cache,
                             skipped runs, uncited evidence); dry run unless --apply
  budget                     Budget records that need you: overages (they halt paid calls) and
                             uncertain reservations; your earlier actions
      --review ID --note TEXT                Mark an overage reviewed (lifts the halt; cost still counts)
      --settle ID --cost USD --note TEXT     Settle an uncertain reservation with the provider's figure
      --settle ID --not-billed --note TEXT   ... or as not billed
  ui [--port 4173]           Local web page (127.0.0.1 only): overview, budget records and the same
                             review / settle actions as buttons. Ctrl+C stops it
  state:pull --from DIR      Restore the hosted database from a state folder (a checkout of the
                             content repository's state branch): SHA-256, integrity and foreign-key
                             checks, migrations, backup of the local file first. --replace-local is
                             needed once when the local database did not come from the hosted state
  state:push --to DIR        Save the database into a state folder as the next sequence; refused
                             unless it came from that folder's current sequence. --init: the
                             one-time seed of an empty folder
  export --out DIR           Write site-data/ (the phone app's data) from the database and reports
  hosting:prepare --out DIR  Build, locally, the content repository tree and the seeded state
                             folder for the one-time push (docs/GITHUB_HOSTING.md). Pushes nothing
  costs [--month YYYY-MM]    Budget ledger summary for a month (default current)
  status                     Sources, cursors, latest health, last run and record counts
  candidates [--limit N]     Current prefilter shortlist (deterministic, no LLM)

Global options:
  --db PATH                  Database path (default RADAR_DB_PATH or data/radar.db;
                             fixture runs default to data/radar-fixture.db)
  --config DIR               Config directory (default RADAR_CONFIG_DIR or config)
`;

function loadEnvFile(): void {
  if (existsSync('.env')) process.loadEnvFile('.env');
}

function resolveDbPath(explicit: string | undefined, fixture: boolean): string {
  if (explicit !== undefined) return explicit;
  if (fixture) return process.env.RADAR_FIXTURE_DB_PATH ?? 'data/radar-fixture.db';
  return process.env.RADAR_DB_PATH ?? 'data/radar.db';
}

const MIRROR_WRITERS = new Set(['collect', 'daily-pulse', 'wednesday-deep-dive', 'weekly-intelligence', 'sunday-lab', 'schedule', 'state:push']);

/**
 * On a mirror PC (hosting.mode mirror) data/radar.db is a copy of the hosted database: the next
 * state:pull replaces it, and only the hosted one may change. Commands that would write to it are
 * refused; on a scratch database (--db, RADAR_DB_PATH or --fixture) they still run, with the mock model.
 */
export function mirrorRefusal(command: string, values: Record<string, string | boolean | string[] | undefined>, config: AppConfig): string | null {
  if (config.settings.hosting.mode !== 'mirror') return null;
  const writes = MIRROR_WRITERS.has(command)
    || (command === 'lab' && (values.status !== undefined || values.metric !== undefined))
    || (command === 'retention' && values.apply === true)
    || (command === 'budget' && (values.review !== undefined || values.settle !== undefined));
  if (!writes || (command === 'collect' && values['dry-run'] === true)) return null;
  const target = resolve(resolveDbPath(typeof values.db === 'string' ? values.db : undefined, values.fixture === true));
  if (target !== resolve('data/radar.db')) return null;
  return `refused: this PC is a mirror (hosting.mode is mirror), so data/radar.db is a copy of the hosted database and is replaced by the next radar state:pull. ${command} runs in GitHub Actions; budget actions and lab progress go through the hosted runs (docs/GITHUB_HOSTING.md). To try it here, use a scratch database: --db PATH or --fixture.`;
}

function openMigrated(path: string, clock: Clock): Db {
  const db = openDatabase(path);
  migrate(db, () => clock.now());
  return db;
}

function printSummary(summary: CollectSummary, dryRun: boolean): void {
  const lines = [
    `Run ${summary.runId} (${summary.mode}, ${summary.cadence})${dryRun ? ' [DRY RUN, rolled back]' : ''}: ${summary.status}`,
    `LLM calls: ${summary.llmCalls}; exploration sampled: ${summary.explorationSampled}`,
    '',
    'source                status   health            fetched new  ver  same rej  cand trunc cursor  reason',
  ];
  for (const c of summary.coverage) {
    lines.push([
      c.sourceId.padEnd(21), c.status.padEnd(8), (c.health?.status ?? '-').padEnd(17), String(c.fetched).padStart(7), String(c.newItems).padStart(4),
      String(c.newVersions).padStart(4), String(c.unchanged).padStart(5), String(c.rejected).padStart(4),
      String(c.candidates).padStart(5), (c.truncated ? 'yes' : 'no').padStart(5), (c.cursorAdvanced ? 'moved' : 'kept').padStart(7),
      ` ${c.reason ?? (c.health !== null && c.health.status !== 'healthy' ? c.health.message : '')}`,
    ].join(' '));
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

const NEEDS_ATTENTION = new Set(['degraded', 'structure_changed', 'fetch_failed', 'blocked']);

function printHealth(summary: CollectSummary, args: Record<string, string | boolean | string[] | undefined> = {}): number {
  const lines = [`Health check ${summary.runId} (${summary.mode}, ${summary.cadence}); records were not stored`, ''];
  let attention = 0;
  for (const c of summary.coverage) {
    if (c.health === null) {
      lines.push(`${c.sourceId.padEnd(21)} skipped            ${c.reason ?? ''}`);
      continue;
    }
    const m = c.health.metrics;
    if (NEEDS_ATTENTION.has(c.health.status)) attention++;
    lines.push(`${c.sourceId.padEnd(21)} ${c.health.status.padEnd(18)} ${c.health.message}`);
    lines.push(`${''.padEnd(22)}units ${m.unitsParsed}/${m.unitsFound} (min ${m.expectedMinUnits}), in window ${m.inWindow}, titles ${m.titleCoverage ?? '-'}, dates ${m.dateCoverage ?? '-'}${m.detailAttempted > 0 ? `, article pages ${m.detailParsed}/${m.detailAttempted}` : ''}`);
    for (const check of c.health.checks.filter((k) => !k.ok)) lines.push(`${''.padEnd(22)}x ${check.name}: ${check.detail}`);
    const f = m.feed;
    if (f !== null && (args.categories === true || f.categories.length > 0)) {
      lines.push(`${''.padEnd(22)}relevance: ${f.accepted} accepted (${f.acceptedByCategory} category, ${f.acceptedByKeyword} keyword), ${f.rejected} rejected; ${f.uncategorized} uncategorized (${f.uncategorizedAccepted} accepted) of ${f.items}`);
      const shown = args.categories === true ? f.categories : f.categories.slice(0, 8);
      const fresh = new Set((m.newCategories ?? []).map((n) => n.name));
      for (const cat of shown) {
        const variants = cat.variants.length > 1 ? `  [${cat.variants.join(' | ')}]` : '';
        lines.push(`${''.padEnd(24)}${cat.accepted ? '+' : '-'} ${String(cat.count).padStart(5)}  ${cat.display}${fresh.has(cat.name) ? '  (NEW)' : ''}${variants}`);
      }
      if (shown.length < f.categories.length) lines.push(`${''.padEnd(24)}… ${f.categories.length - shown.length} more (use --categories)`);
    }
  }
  lines.push('', attention === 0 ? 'All checked sources OK.' : `${attention} source(s) need attention.`);
  process.stdout.write(`${lines.join('\n')}\n`);
  return attention === 0 ? 0 : 3;
}

function setupSources(args: Record<string, string | boolean | string[] | undefined>, config: AppConfig, logger: Logger): { fixture: boolean; clock: Clock; db: Db; http: ReturnType<typeof createHttpClient> } {
  const fixture = args.fixture === true;
  let clock: Clock = typeof args.now === 'string' ? fixedClock(args.now) : systemClock;
  let transportOverride: ReturnType<typeof createFixtureTransport> | null = null;
  if (fixture) {
    const manifestPath = typeof args['fixture-manifest'] === 'string' ? args['fixture-manifest'] : 'tests/fixtures/manifest.json';
    const { manifest, baseDir } = loadFixtureManifest(manifestPath);
    if (typeof args.now !== 'string') clock = fixedClock(manifest.defaultNow);
    transportOverride = createFixtureTransport(manifest, baseDir);
  }
  const db = openMigrated(resolveDbPath(typeof args.db === 'string' ? args.db : undefined, fixture), clock);
  const http = createHttpClient({
    config, logger, clock,
    ...(transportOverride === null ? {} : { transport: transportOverride.transport, resolver: null, sleep: () => Promise.resolve() }),
  });
  return { fixture, clock, db, http };
}

async function commandCollect(args: Record<string, string | boolean | string[] | undefined>, config: AppConfig, logger: Logger, healthOnly = false): Promise<number> {
  const dryRun = args['dry-run'] === true;
  const cadence = cadenceSchema.parse(args.cadence ?? 'daily');
  const sourceIds = Array.isArray(args.source) ? args.source : undefined;
  const { fixture, clock, db, http } = setupSources(args, config, logger);
  const llm = createDenyingLlmClient();
  const controller = new AbortController();
  process.once('SIGINT', () => { controller.abort(new Error('cancelled by SIGINT')); });

  if (dryRun) db.exec('SAVEPOINT dry_run');
  try {
    const summary = await runCollection(
      { db, config, http, clock, ids: randomIds, logger, llm },
      { mode: fixture ? 'fixture' : 'live', cadence, signal: controller.signal, healthOnly, ...(sourceIds === undefined ? {} : { sourceIds }) },
    );
    if (llm.calls.length > 0) throw new Error(`LLM was called ${llm.calls.length} times during collection`);
    if (healthOnly) return printHealth(summary, args);
    printSummary(summary, dryRun);
    return summary.status === 'failed' ? 2 : 0;
  } finally {
    if (dryRun) {
      db.exec('ROLLBACK TO dry_run');
      db.exec('RELEASE dry_run');
    }
    db.close();
  }
}

function commandStatus(db: Db): number {
  const sources = db.prepare(`SELECT id, integration_status, enabled, status, cursor, last_success_at, last_error FROM sources ORDER BY id`).all() as unknown as {
    id: string; integration_status: string; enabled: number; status: string; cursor: string | null; last_success_at: string | null; last_error: string | null;
  }[];
  const counts = db.prepare(`SELECT
      (SELECT COUNT(*) FROM research_items) AS items,
      (SELECT COUNT(*) FROM item_versions) AS versions,
      (SELECT COUNT(*) FROM source_sightings) AS sightings,
      (SELECT COUNT(*) FROM item_versions WHERE prefilter_status = 'candidate') AS candidates,
      (SELECT COUNT(*) FROM item_versions WHERE prefilter_status = 'exploration') AS exploration,
      (SELECT COUNT(*) FROM possible_duplicates) AS possible_duplicates`).get() as Record<string, number>;
  const lastRun = db.prepare('SELECT id, workflow_id, mode, status, started_at, finished_at FROM workflow_runs ORDER BY started_at DESC LIMIT 1').get() as Record<string, string> | undefined;

  const lines = [`Schema version: ${currentSchemaVersion(db)}`, `Records: ${JSON.stringify(counts)}`];
  lines.push(lastRun === undefined ? 'Last run: none' : `Last run: ${lastRun.workflow_id} ${lastRun.mode} ${lastRun.status} (${lastRun.started_at} -> ${lastRun.finished_at})`);
  const health = new Map(db.prepare(`SELECT h.source_id, h.status, h.message, h.checked_at FROM source_health h
    WHERE h.id = (SELECT id FROM source_health h2 WHERE h2.source_id = h.source_id ORDER BY checked_at DESC, id DESC LIMIT 1)`).all()
    .map((r) => [(r as { source_id: string }).source_id, r as { status: string; message: string | null; checked_at: string }]));
  lines.push('', 'source                integration enabled status    health            cursor                    last error / health note');
  for (const s of sources) {
    const h = health.get(s.id);
    const note = s.last_error ?? (h !== undefined && h.status !== 'healthy' ? (h.message ?? '') : '');
    lines.push(`${s.id.padEnd(21)} ${s.integration_status.padEnd(11)} ${(s.enabled ? 'yes' : 'no').padEnd(7)} ${s.status.padEnd(9)} ${(h?.status ?? '-').padEnd(17)} ${(s.cursor ?? '-').padEnd(25)} ${note}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

function commandCandidates(db: Db, config: AppConfig, limit: number): number {
  const rows = db.prepare(`
    SELECT v.id AS versionId, v.prefilter_status AS status, COALESCE(v.prefilter_score, 0) AS score,
      v.prefilter_reason AS reason, i.published_at AS publishedAt, i.canonical_key AS canonicalKey, i.title AS title,
      i.canonical_url AS url, GROUP_CONCAT(DISTINCT s.source_id) AS sources
    FROM item_versions v JOIN research_items i ON i.id = v.item_id JOIN source_sightings s ON s.version_id = v.id
    WHERE v.prefilter_status IN ('candidate', 'exploration')
    GROUP BY v.id`).all() as unknown as (Omit<ShortlistInput, 'sourcePriority'> & { title: string; url: string; sources: string; reason: string })[];
  const priority = new Map(config.sources.map((s) => [s.id, s.priority]));
  const inputs = rows.map((r) => ({ ...r, sourcePriority: Math.min(...r.sources.split(',').map((id) => priority.get(id) ?? 9)) }));
  const { selected, omitted } = shortlist(inputs, limit, config.settings.prefilter.explorationSample);
  const lines = [`Shortlist: ${selected.length} selected, ${omitted} omitted by cap (heuristic keyword score, not a quality rating)`];
  for (const s of selected) {
    const row = inputs.find((r) => r.versionId === s.versionId);
    lines.push(`${s.score.toFixed(2)} ${s.status.padEnd(11)} ${row?.title ?? ''}\n      ${row?.url ?? ''}  [${row?.reason ?? ''}]`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

function commandConfigCheck(config: AppConfig): number {
  const lines = [`Config OK (version ${config.configVersion}); timezone ${config.settings.timezone}; liveEnabled=${String(config.settings.budget.liveEnabled)}`, '', 'source                adapter            integration live-daily   fixture-daily'];
  for (const s of config.sources) {
    const live = sourceEligibility(s, 'live', 'daily') ?? 'runs';
    const fx = sourceEligibility(s, 'fixture', 'daily') ?? 'runs';
    lines.push(`${s.id.padEnd(21)} ${s.adapter.padEnd(18)} ${s.integrationStatus.padEnd(11)} ${live.padEnd(12).slice(0, 40)} ${fx}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  loadEnvFile();
  const [command, ...rest] = argv;
  if (command === undefined || command === 'help' || command === '--help') {
    process.stdout.write(USAGE);
    return command === undefined ? 1 : 0;
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      fixture: { type: 'boolean' },
      'fixture-manifest': { type: 'string' },
      cadence: { type: 'string' },
      source: { type: 'string', multiple: true },
      now: { type: 'string' },
      'dry-run': { type: 'boolean' },
      categories: { type: 'boolean' },
      db: { type: 'string' },
      config: { type: 'string' },
      limit: { type: 'string' },
      llm: { type: 'string' },
      slot: { type: 'string' },
      force: { type: 'boolean' },
      'max-cost': { type: 'string' },
      'no-collect': { type: 'boolean' },
      paper: { type: 'string' },
      lesson: { type: 'string' },
      month: { type: 'string' },
      id: { type: 'string' },
      status: { type: 'string' },
      metric: { type: 'string' },
      value: { type: 'string' },
      note: { type: 'string' },
      once: { type: 'boolean' },
      workflow: { type: 'string', multiple: true },
      days: { type: 'string' },
      apply: { type: 'boolean' },
      review: { type: 'string' },
      settle: { type: 'string' },
      cost: { type: 'string' },
      'not-billed': { type: 'boolean' },
      port: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      out: { type: 'string' },
      init: { type: 'boolean' },
      'replace-local': { type: 'boolean' },
    },
    strict: true,
  });
  const logger = createLogger({ level: parseLogLevel(process.env.LOG_LEVEL) });
  const config = loadConfig(values.config ?? process.env.RADAR_CONFIG_DIR ?? 'config');
  const refusal = mirrorRefusal(command, values, config);
  if (refusal !== null) {
    process.stderr.write(`${refusal}\n`);
    return 1;
  }

  switch (command) {
    case 'config:check':
      return commandConfigCheck(config);
    case 'db:migrate': {
      const db = openDatabase(resolveDbPath(values.db, values.fixture === true));
      const applied = migrate(db);
      process.stdout.write(applied.length === 0 ? `Schema up to date (version ${currentSchemaVersion(db)})\n` : `Applied migrations: ${applied.join(', ')}\n`);
      db.close();
      return 0;
    }
    case 'collect':
      return commandCollect(values, config, logger);
    case 'health':
      return commandCollect(values, config, logger, true);
    case 'daily-pulse': {
      const { fixture, clock, db, http } = setupSources(values, config, logger);
      const controller = new AbortController();
      process.once('SIGINT', () => { controller.abort(new Error('cancelled by SIGINT')); });
      try {
        return await commandDailyPulse(
          { fixture, dryRun: values['dry-run'] === true, force: values.force === true, noCollect: values['no-collect'] === true, slotDate: values.slot, maxCost: values['max-cost'], llm: values.llm ?? 'mock' },
          { db, config, clock, http, logger, signal: controller.signal, reportsDir: process.env.RADAR_REPORTS_DIR ?? (fixture ? 'reports/fixture' : 'reports') },
        );
      } catch (error) {
        if (error instanceof CliUsageError) {
          process.stderr.write(`${error.message}\n`);
          return 1;
        }
        throw error;
      } finally {
        db.close();
      }
    }
    case 'wednesday-deep-dive': {
      const { fixture, clock, db, http } = setupSources(values, config, logger);
      const controller = new AbortController();
      process.once('SIGINT', () => { controller.abort(new Error('cancelled by SIGINT')); });
      try {
        return await commandDeepDive(
          { fixture, dryRun: values['dry-run'] === true, force: values.force === true, slotDate: values.slot, maxCost: values['max-cost'], llm: values.llm ?? 'mock', paper: values.paper },
          { db, config, clock, http, logger, signal: controller.signal, reportsDir: process.env.RADAR_REPORTS_DIR ?? (fixture ? 'reports/fixture' : 'reports') },
        );
      } catch (error) {
        if (error instanceof CliUsageError) {
          process.stderr.write(`${error.message}\n`);
          return 1;
        }
        throw error;
      } finally {
        db.close();
      }
    }
    case 'weekly-intelligence': {
      const { fixture, clock, db, http } = setupSources(values, config, logger);
      const controller = new AbortController();
      process.once('SIGINT', () => { controller.abort(new Error('cancelled by SIGINT')); });
      try {
        return await commandWeeklyIntelligence(
          { fixture, dryRun: values['dry-run'] === true, force: values.force === true, noCollect: values['no-collect'] === true, slotDate: values.slot, maxCost: values['max-cost'], llm: values.llm ?? 'mock' },
          { db, config, clock, http, logger, signal: controller.signal, reportsDir: process.env.RADAR_REPORTS_DIR ?? (fixture ? 'reports/fixture' : 'reports') },
        );
      } catch (error) {
        if (error instanceof CliUsageError) {
          process.stderr.write(`${error.message}\n`);
          return 1;
        }
        throw error;
      } finally {
        db.close();
      }
    }
    case 'sunday-lab': {
      const { fixture, clock, db, http } = setupSources(values, config, logger);
      const controller = new AbortController();
      process.once('SIGINT', () => { controller.abort(new Error('cancelled by SIGINT')); });
      try {
        return await commandSundayLab(
          { fixture, dryRun: values['dry-run'] === true, force: values.force === true, slotDate: values.slot, maxCost: values['max-cost'], llm: values.llm ?? 'mock', lesson: values.lesson },
          { db, config, clock, http, logger, signal: controller.signal, reportsDir: process.env.RADAR_REPORTS_DIR ?? (fixture ? 'reports/fixture' : 'reports') },
        );
      } catch (error) {
        if (error instanceof CliUsageError) {
          process.stderr.write(`${error.message}\n`);
          return 1;
        }
        throw error;
      } finally {
        db.close();
      }
    }
    case 'lab': {
      const clock: Clock = typeof values.now === 'string' ? fixedClock(values.now) : systemClock;
      const db = openMigrated(resolveDbPath(values.db, values.fixture === true), clock);
      try {
        return commandLab(db, config, clock, { id: values.id, status: values.status, metric: values.metric, value: values.value, note: values.note });
      } catch (error) {
        if (error instanceof CliUsageError) {
          process.stderr.write(`${error.message}\n`);
          return 1;
        }
        throw error;
      } finally {
        db.close();
      }
    }
    case 'schedule': {
      const { fixture, clock, db, http } = setupSources(values, config, logger);
      const controller = new AbortController();
      const stop = (): void => { controller.abort(new Error('scheduler stopped by signal')); };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        return await commandSchedule(
          { once: values.once === true, fixture, llm: values.llm ?? 'mock', workflows: values.workflow },
          { db, config, clock, http, logger, signal: controller.signal, reportsDir: process.env.RADAR_REPORTS_DIR ?? (fixture ? 'reports/fixture' : 'reports') },
        );
      } catch (error) {
        if (error instanceof CliUsageError) {
          process.stderr.write(`${error.message}\n`);
          return 1;
        }
        throw error;
      } finally {
        db.close();
      }
    }
    case 'ops':
    case 'retention': {
      const clock: Clock = typeof values.now === 'string' ? fixedClock(values.now) : systemClock;
      const db = openMigrated(resolveDbPath(values.db, values.fixture === true), clock);
      try {
        if (command === 'retention') return commandRetention(db, config, clock.now(), values.apply === true);
        const days = Number(values.days ?? 14);
        if (!Number.isInteger(days) || days < 1 || days > 90) {
          process.stderr.write('--days must be an integer from 1 to 90\n');
          return 1;
        }
        return commandOps(db, config, clock.now(), days);
      } finally {
        db.close();
      }
    }
    case 'budget': {
      const clock: Clock = typeof values.now === 'string' ? fixedClock(values.now) : systemClock;
      const db = openMigrated(resolveDbPath(values.db, values.fixture === true), clock);
      try {
        return commandBudget(db, config, clock.now(), { review: values.review, settle: values.settle, cost: values.cost, notBilled: values['not-billed'] === true, note: values.note });
      } catch (error) {
        if (error instanceof CliUsageError) {
          process.stderr.write(`${error.message}\n`);
          return 1;
        }
        throw error;
      } finally {
        db.close();
      }
    }
    case 'ui': {
      const port = Number(values.port ?? 4173);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        process.stderr.write('--port must be an integer from 0 to 65535\n');
        return 1;
      }
      const db = openMigrated(resolveDbPath(values.db, values.fixture === true), systemClock);
      const uiDbPath = resolveDbPath(values.db, values.fixture === true);
      const side = config.settings.hosting.mode === 'mirror' ? readSidecar(uiDbPath) : null;
      const mirrorNote = config.settings.hosting.mode !== 'mirror' ? null
        : `This PC is a mirror of the hosted database (${side === null ? 'not pulled yet' : `copy ${String(side.sequence)}, saved ${side.savedAt.slice(0, 16).replace('T', ' ')} UTC`}). Paid calls and budget actions happen only in GitHub Actions; refresh this copy with radar state:pull.`;
      const { server, url } = await startUi({ db, config, now: () => systemClock.now(), ids: randomIds, port, mirrorNote, reportsDir: process.env.RADAR_REPORTS_DIR ?? (values.fixture === true ? 'reports/fixture' : 'reports'), onError: (e) => { logger.error('ui request failed', { error: e instanceof Error ? e.message : String(e) }); } });
      process.stdout.write(`Research Radar UI: ${url}  (local only; Ctrl+C to stop)\n`);
      await new Promise<void>((resolve) => {
        const stop = (): void => { server.close(() => { resolve(); }); server.closeAllConnections(); };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      db.close();
      return 0;
    }
    case 'state:pull':
    case 'state:push': {
      const dbPath = resolveDbPath(values.db, values.fixture === true);
      const dir = command === 'state:pull' ? values.from : values.to;
      if (dir === undefined) {
        process.stderr.write(`${command} needs ${command === 'state:pull' ? '--from' : '--to'} DIR (a checkout of the state branch)\n`);
        return 1;
      }
      try {
        if (command === 'state:pull') {
          const r = pullState({ stateDir: dir, dbPath, backupDir: 'data/backups', now: new Date(), replaceLocal: values['replace-local'] === true });
          process.stdout.write(`Restored state sequence ${String(r.meta.sequence)} (saved ${r.meta.savedAt}, schema ${String(r.meta.schemaVersion)}) into ${dbPath}${r.migrated.length > 0 ? `; applied migrations ${r.migrated.join(', ')}` : ''}${r.backup === null ? '' : `; previous file backed up to ${r.backup}`}\n`);
        } else {
          const r = pushState({ dbPath, stateDir: dir, now: new Date(), init: values.init === true });
          process.stdout.write(`Saved ${dbPath} as state sequence ${String(r.meta.sequence)} (${String(r.meta.bytes)} bytes, sha256 ${r.meta.sha256.slice(0, 12)}...) into ${dir}\n`);
        }
        return 0;
      } catch (error) {
        if (error instanceof StateError) {
          process.stderr.write(`${command} refused: ${error.message}\n`);
          return 2;
        }
        throw error;
      }
    }
    case 'export': {
      if (values.out === undefined) {
        process.stderr.write('export needs --out DIR (a folder named site-data)\n');
        return 1;
      }
      const dbPath = resolveDbPath(values.db, values.fixture === true);
      const db = openMigrated(dbPath, systemClock);
      try {
        const side = readSidecar(dbPath);
        const manifest = exportSiteData({
          db, config, reportsDir: process.env.RADAR_REPORTS_DIR ?? (values.fixture === true ? 'reports/fixture' : 'reports'), outDir: values.out, now: systemClock.now(), ids: randomIds,
          source: values.fixture === true ? 'fixture' : config.settings.hosting.mode, stateSequence: side?.sequence ?? null,
        });
        process.stdout.write(`Exported ${String(manifest.files.length + 1)} files to ${values.out} (schema ${String(manifest.schemaVersion)}, source ${manifest.source})\n`);
        return 0;
      } catch (error) {
        if (error instanceof ExportError) {
          process.stderr.write(`export refused: ${error.message}\n`);
          return 2;
        }
        throw error;
      } finally {
        db.close();
      }
    }
    case 'hosting:prepare': {
      if (values.out === undefined) {
        process.stderr.write('hosting:prepare needs --out DIR (a new, empty folder)\n');
        return 1;
      }
      try {
        const r = prepareHosting({
          config, configDir: values.config ?? process.env.RADAR_CONFIG_DIR ?? 'config', dbPath: resolveDbPath(values.db, values.fixture === true),
          reportsDir: process.env.RADAR_REPORTS_DIR ?? 'reports', templateDir: 'hosting/content-template', outDir: values.out, now: new Date(), ids: randomIds,
        });
        process.stdout.write(`Prepared (nothing pushed):\n  ${r.contentDir}  main branch: config (hosting.mode hosted), ${String(r.reportFiles)} report files, workflows, ${String(r.siteFiles)} site-data files\n  ${r.stateDir}  state branch: database as sequence ${String(r.sequence)}\nNext steps: docs/GITHUB_HOSTING.md, "First push".\n`);
        return 0;
      } catch (error) {
        if (error instanceof StateError || error instanceof ExportError) {
          process.stderr.write(`hosting:prepare refused: ${error.message}\n`);
          return 2;
        }
        throw error;
      }
    }
    case 'costs': {
      const db = openMigrated(resolveDbPath(values.db, values.fixture === true), systemClock);
      try {
        return commandCosts(db, values.month ?? budgetMonth(new Date(), config.settings.timezone));
      } finally {
        db.close();
      }
    }
    case 'status':
    case 'candidates': {
      const db = openMigrated(resolveDbPath(values.db, values.fixture === true), systemClock);
      try {
        return command === 'status' ? commandStatus(db) : commandCandidates(db, config, Number(values.limit ?? config.settings.prefilter.dailyCandidateCap));
      } finally {
        db.close();
      }
    }
    default:
      process.stderr.write(`Unknown command: ${command}\n\n${USAGE}`);
      return 1;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      process.stderr.write(`${error instanceof ConfigError ? error.message : error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}

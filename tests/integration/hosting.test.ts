import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { BudgetLedger, runBudget } from '../../src/budget/ledger.ts';
import { mirrorRefusal } from '../../src/cli.ts';
import { CliUsageError, selectLlm } from '../../src/commands/daily-pulse.ts';
import { loadConfig, type AppConfig } from '../../src/config/load.ts';
import { migrate, openDatabase, type Db } from '../../src/database/db.ts';
import { ExportError, exportSiteData } from '../../src/hosting/export.ts';
import { prepareHosting } from '../../src/hosting/prepare.ts';
import {
  expensesSchema, haltSchema, indexSchema, labsSchema, manifestSchema, reportFileSchema, SITE_PATH,
} from '../../src/hosting/site-schema.ts';
import { pullState, pushState, readSidecar, readStateMeta, STATE_FILES, StateError } from '../../src/hosting/state.ts';
import { relocateReportFile } from '../../src/reporting/write.ts';
import type { ModelPricing } from '../../src/schemas/config.ts';
import { createUiHandler } from '../../src/ui/server.ts';
import { sequentialIds } from '../../src/util/hash.ts';
import { count, testConfig } from '../helpers.ts';
import { pulseHarness } from '../pulse-helpers.ts';

const NOW = new Date('2026-12-20T07:00:00Z');

function tmp(name: string): string {
  return mkdtempSync(join(tmpdir(), `radar-${name}-`));
}

function fileDb(path: string, runs = 1): Db {
  const db = openDatabase(path);
  migrate(db, () => NOW);
  for (let i = 0; i < runs; i++) {
    db.prepare(`INSERT INTO workflow_runs (id, workflow_id, mode, config_version, started_at, status) VALUES (?, 'daily-pulse', 'fixture', 'v', ?, 'success')`).run(`run${String(i)}`, `2026-12-20T06:0${String(i)}:00.000Z`);
  }
  return db;
}

function withMode(config: AppConfig, mode: 'local' | 'mirror' | 'hosted'): AppConfig {
  return { ...config, settings: { ...config.settings, hosting: { mode } } };
}

function runCount(path: string): number {
  const db = openDatabase(path);
  try {
    return count(db, 'SELECT COUNT(*) AS n FROM workflow_runs');
  } finally {
    db.close();
  }
}

describe('hosted state: save and restore the database between runs', () => {
  it('seed, pull on a runner, push the next sequence, pull again on a mirror', () => {
    const dir = tmp('state');
    const stateDir = join(dir, 'state');
    const seedDb = join(dir, 'seed.db');
    fileDb(seedDb, 2).close();

    expect(() => pushState({ dbPath: seedDb, stateDir, now: NOW })).toThrow(/seed it once with --init/);
    const seeded = pushState({ dbPath: seedDb, stateDir, now: NOW, init: true });
    expect(seeded.meta.sequence).toBe(1);
    expect(seeded.meta.lastRun?.runId).toBe('run1');
    expect(readdirSync(stateDir).sort()).toEqual([STATE_FILES.db, STATE_FILES.meta]);
    expect(() => pushState({ dbPath: seedDb, stateDir, now: NOW, init: true })).toThrow(/already holds state sequence 1/);

    // A runner: empty machine, restore, add a run, save as sequence 2 (the previous copy is kept).
    const runnerDb = join(dir, 'runner', 'radar.db');
    const pulled = pullState({ stateDir, dbPath: runnerDb, backupDir: join(dir, 'backups'), now: NOW });
    expect(pulled.meta.sequence).toBe(1);
    expect(pulled.backup).toBeNull();
    expect(readSidecar(runnerDb)).toMatchObject({ sequence: 1, origin: 'pulled' });
    const db = openDatabase(runnerDb);
    db.prepare(`INSERT INTO workflow_runs (id, workflow_id, mode, config_version, started_at, status) VALUES ('run9', 'daily-pulse', 'live', 'v', '2026-12-21T06:00:00.000Z', 'success')`).run();
    db.close();
    const saved = pushState({ dbPath: runnerDb, stateDir, now: new Date('2026-12-21T07:00:00Z') });
    expect(saved).toMatchObject({ previousSequence: 1, meta: { sequence: 2, lastRun: { runId: 'run9' } } });
    expect(readdirSync(stateDir).sort()).toEqual([STATE_FILES.db, STATE_FILES.prev, STATE_FILES.meta]);

    // A mirror PC whose own database never came from the hosted state: refused, then replaced with a backup.
    const pcDb = join(dir, 'pc', 'radar.db');
    fileDb(pcDb, 1).close();
    expect(() => pullState({ stateDir, dbPath: pcDb, backupDir: join(dir, 'backups'), now: NOW })).toThrow(/did not come from the hosted state/);
    expect(runCount(pcDb)).toBe(1);
    const replaced = pullState({ stateDir, dbPath: pcDb, backupDir: join(dir, 'backups'), now: NOW, replaceLocal: true });
    expect(replaced.backup).not.toBeNull();
    expect(existsSync(replaced.backup ?? '')).toBe(true);
    expect(runCount(pcDb)).toBe(3);
    expect(readSidecar(pcDb)?.sequence).toBe(2);
  });

  it('refuses an older copy over a newer one, and a stale database over the saved state', () => {
    const dir = tmp('state-order');
    const stateDir = join(dir, 'state');
    const a = join(dir, 'a.db');
    fileDb(a).close();
    pushState({ dbPath: a, stateDir, now: NOW, init: true });
    // Two runners pull sequence 1; the first saves sequence 2; the second is refused.
    const r1 = join(dir, 'r1.db');
    const r2 = join(dir, 'r2.db');
    pullState({ stateDir, dbPath: r1, backupDir: join(dir, 'b'), now: NOW });
    pullState({ stateDir, dbPath: r2, backupDir: join(dir, 'b'), now: NOW });
    pushState({ dbPath: r1, stateDir, now: NOW });
    expect(() => pushState({ dbPath: r2, stateDir, now: NOW })).toThrow(/came from sequence 1 but the state folder holds 2/);
    expect(readStateMeta(stateDir)?.sequence).toBe(2);
    // r1 now records sequence 2; a state folder still at sequence 1 (an old checkout) is not pulled over it.
    const oldState = join(dir, 'old-state');
    mkdirSync(oldState);
    const b = join(dir, 'b.db');
    fileDb(b).close();
    pushState({ dbPath: b, stateDir: oldState, now: NOW, init: true });
    expect(() => pullState({ stateDir: oldState, dbPath: r1, backupDir: join(dir, 'b'), now: NOW })).toThrow(/newer than the state folder's 1/);
  });

  it('a damaged or mismatched state is refused and the local database is left untouched', () => {
    const dir = tmp('state-bad');
    const stateDir = join(dir, 'state');
    const src = join(dir, 'src.db');
    fileDb(src, 3).close();
    pushState({ dbPath: src, stateDir, now: NOW, init: true });
    const local = join(dir, 'local.db');
    pullState({ stateDir, dbPath: local, backupDir: join(dir, 'b'), now: NOW });

    const gz = join(stateDir, STATE_FILES.db);
    const good = readFileSync(gz);
    writeFileSync(gz, gzipSync(Buffer.from('not a database')));
    expect(() => pullState({ stateDir, dbPath: local, backupDir: join(dir, 'b'), now: NOW })).toThrow(/does not match state.json/);
    writeFileSync(gz, Buffer.from('garbage'));
    expect(() => pullState({ stateDir, dbPath: local, backupDir: join(dir, 'b'), now: NOW })).toThrow(/not a valid gzip file/);
    writeFileSync(gz, good);
    const metaPath = join(stateDir, STATE_FILES.meta);
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(metaPath, JSON.stringify({ ...meta, sequence: 0 }));
    expect(() => pullState({ stateDir, dbPath: local, backupDir: join(dir, 'b'), now: NOW })).toThrow(StateError);
    expect(runCount(local)).toBe(3);
    expect(readdirSync(dir).filter((f) => f.includes('incoming'))).toEqual([]);
  });
});

describe('site-data export for the phone', () => {
  it('writes every file with its schema, hashes and code-made names; finds reports moved to another folder', async () => {
    const p = pulseHarness();
    await p.run();
    await p.run({ force: true }); // revision 2 of the same date
    // The report files move to another machine's folder: stored absolute paths no longer point there.
    const moved = join(tmp('moved'), 'reports');
    cpSync(p.reportsDir, moved, { recursive: true });
    rmSync(p.reportsDir, { recursive: true, force: true });
    const out = join(tmp('export'), 'site-data');
    const manifest = exportSiteData({ db: p.db, config: p.config, reportsDir: moved, outDir: out, now: NOW, ids: sequentialIds(), source: 'fixture', stateSequence: null });

    expect(manifestSchema.parse(JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')))).toEqual(manifest);
    for (const f of manifest.files) {
      expect(f.path).toMatch(SITE_PATH);
      const body = readFileSync(join(out, ...f.path.split('/')));
      expect(body.length).toBe(f.bytes);
    }
    const index = indexSchema.parse(JSON.parse(readFileSync(join(out, 'index.json'), 'utf8')));
    const daily = index.sections.find((s) => s.section === 'daily');
    expect(daily?.reports.map((r) => [r.date, r.revision, r.latest])).toEqual([['2026-12-20', 2, true], ['2026-12-20', 1, false]]);
    const latest = reportFileSchema.parse(JSON.parse(readFileSync(join(out, 'reports', 'daily', '2026-12-20-r2.json'), 'utf8')));
    expect(latest.markdown).toContain('# Daily Pulse: 2026-12-20');
    expect(latest.unavailable).toBeNull();
    expect(daily?.reports[0]?.headline).not.toBeNull();
    expensesSchema.parse(JSON.parse(readFileSync(join(out, 'expenses.json'), 'utf8')));
    labsSchema.parse(JSON.parse(readFileSync(join(out, 'labs.json'), 'utf8')));
    expect(haltSchema.parse(JSON.parse(readFileSync(join(out, 'halt.json'), 'utf8'))).halted).toBeNull();

    // A second export replaces the folder; a folder that is not an earlier export is never replaced.
    exportSiteData({ db: p.db, config: p.config, reportsDir: moved, outDir: out, now: NOW, ids: sequentialIds(), source: 'fixture', stateSequence: null });
    const foreign = join(tmp('foreign'), 'site-data');
    mkdirSync(foreign);
    writeFileSync(join(foreign, 'keep.txt'), 'mine');
    expect(() => exportSiteData({ db: p.db, config: p.config, reportsDir: moved, outDir: foreign, now: NOW, ids: sequentialIds(), source: 'fixture', stateSequence: null })).toThrow(ExportError);
    expect(() => exportSiteData({ db: p.db, config: p.config, reportsDir: moved, outDir: join(tmp('x'), 'reports'), now: NOW, ids: sequentialIds(), source: 'fixture', stateSequence: null })).toThrow(/must be named site-data/);
    expect(readFileSync(join(foreign, 'keep.txt'), 'utf8')).toBe('mine');
  });

  it('halt.json lists an unreviewed overage; a missing report file is exported as unavailable', async () => {
    const p = pulseHarness();
    await p.run();
    const pricing: ModelPricing = { inputMicrosPerMillionTokens: 2_000_000, cachedInputMicrosPerMillionTokens: null, outputMicrosPerMillionTokens: 8_000_000, sourceUrl: 'https://example.invalid/test', verifiedAt: '2026-01-01' };
    const ledger = new BudgetLedger({ db: p.db, config: p.config.settings.budget, timeZone: 'Europe/Prague', now: () => NOW, ids: sequentialIds() });
    const runId = (p.db.prepare(`SELECT id FROM workflow_runs WHERE workflow_id = 'daily-pulse' LIMIT 1`).get() as { id: string }).id;
    const r = ledger.reserve({ runId, run: runBudget(p.config.settings.budget, 'daily-pulse'), roleId: 'research-scout', provider: 'openai', model: 'm', pricingVersion: 'p', pricing, inputTokens: 1000, maxOutputTokens: 500 });
    ledger.reconcile(r.id, { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 900 }, pricing, 'req');
    const out = join(tmp('export-halt'), 'site-data');
    exportSiteData({ db: p.db, config: p.config, reportsDir: tmp('empty-reports'), outDir: out, now: NOW, ids: sequentialIds(), source: 'hosted', stateSequence: 4 });
    const halt = haltSchema.parse(JSON.parse(readFileSync(join(out, 'halt.json'), 'utf8')));
    expect(halt.halted).toMatch(/overage on/);
    expect(halt.open.map((i) => i.kind)).toEqual(['overage']);
    const expenses = expensesSchema.parse(JSON.parse(readFileSync(join(out, 'expenses.json'), 'utf8')));
    expect(expenses.months[0]?.usage.overages).toBe(1);
    const report = reportFileSchema.parse(JSON.parse(readFileSync(join(out, 'reports', 'daily', '2026-12-20-r1.json'), 'utf8')));
    expect(report.markdown).toBeNull();
    expect(report.unavailable).toMatch(/missing/);
    expect(manifestSchema.parse(JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))).stateSequence).toBe(4);
  });

  it('relocates only names the radar writes, always inside the reports folder', () => {
    const root = join(tmpdir(), 'r');
    expect(relocateReportFile('D:\\x\\reports\\daily\\2026-12-23.md', root)).toBe(join(root, 'daily', '2026-12-23.md'));
    expect(relocateReportFile('/home/a/reports/deep-dives/2026-12-23.r2.md', root)).toBe(join(root, 'deep-dives', '2026-12-23.r2.md'));
    expect(relocateReportFile('/etc/passwd', root)).toBeNull();
    expect(relocateReportFile('/x/daily/../../etc/2026-12-23.md', root)).toBeNull();
    expect(relocateReportFile('/x/daily/notes.md', root)).toBeNull();
    expect(relocateReportFile('/x/daily/2026-12-23.r0.md', root)).toBeNull();
  });
});

describe('hosting preparation and the mirror PC', () => {
  it('hosting:prepare builds the content tree and a seed the runner can restore; the PC database is unchanged', async () => {
    const dir = tmp('prepare');
    const dbPath = join(dir, 'pc.db');
    const p = pulseHarness({ db: fileDb(dbPath, 0) });
    await p.run();
    const before = count(p.db, 'SELECT COUNT(*) AS n FROM reports');
    const out = join(dir, 'out');
    const r = prepareHosting({ config: p.config, configDir: 'config', dbPath, reportsDir: p.reportsDir, templateDir: 'hosting/content-template', outDir: out, now: NOW, ids: sequentialIds() });
    p.db.close();

    expect(r.sequence).toBe(1);
    expect(r.reportFiles).toBe(2);
    const settings = JSON.parse(readFileSync(join(r.contentDir, 'config', 'settings.json'), 'utf8')) as { hosting: { mode: string }; budget: { liveEnabled: boolean } };
    expect(settings.hosting.mode).toBe('hosted');
    expect(existsSync(join(r.contentDir, '.env'))).toBe(false);
    // The hosted runs load the whole configuration, the Sunday curriculum included.
    expect(loadConfig(join(r.contentDir, 'config')).curriculum.lessons.length).toBe(30);
    for (const wf of ['run.yml', 'budget.yml', 'daily.yml', 'wednesday.yml', 'saturday.yml', 'sunday.yml', 'health.yml']) expect(existsSync(join(r.contentDir, '.github', 'workflows', wf))).toBe(true);
    expect(readdirSync(r.stateDir).sort()).toEqual([STATE_FILES.db, STATE_FILES.meta]);
    const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(r.contentDir, 'site-data', 'manifest.json'), 'utf8')));
    expect(manifest).toMatchObject({ source: 'hosted', stateSequence: 1 });
    const daily = reportFileSchema.parse(JSON.parse(readFileSync(join(r.contentDir, 'site-data', 'reports', 'daily', '2026-12-20-r1.json'), 'utf8')));
    expect(daily.markdown).toContain('Daily Pulse');
    // The PC file has no sidecar (a later pull on the PC needs --replace-local) and is unchanged.
    expect(readSidecar(dbPath)).toBeNull();
    const restored = join(dir, 'runner.db');
    pullState({ stateDir: r.stateDir, dbPath: restored, backupDir: join(dir, 'b'), now: NOW });
    const db = openDatabase(restored);
    expect(count(db, 'SELECT COUNT(*) AS n FROM reports')).toBe(before);
    db.close();
    expect(() => prepareHosting({ config: p.config, configDir: 'config', dbPath, reportsDir: p.reportsDir, templateDir: 'hosting/content-template', outDir: out, now: NOW, ids: sequentialIds() })).toThrow(/not empty/);
  });

  it('a mirror refuses paid calls and changes to its database, but not scratch databases or reading', () => {
    const mirror = withMode(testConfig(), 'mirror');
    expect(() => selectLlm('openai', mirror, false, { OPENAI_API_KEY: 'x' })).toThrow(CliUsageError);
    expect(() => selectLlm('openai', mirror, false, { OPENAI_API_KEY: 'x' })).toThrow(/paid calls run only in GitHub Actions/);
    expect(selectLlm('mock', mirror, false, {}).models['research-scout']?.provider).toBe('mock');

    for (const [command, values] of [
      ['daily-pulse', {}], ['collect', {}], ['schedule', { once: true }], ['state:push', { to: 'x' }], ['budget', { review: 'b1', note: 'n' }],
      ['lab', { id: 'l', status: 'completed' }], ['retention', { apply: true }],
    ] as const) {
      expect(mirrorRefusal(command, values, mirror), command).toMatch(/this PC is a mirror/);
    }
    for (const [command, values] of [
      ['ui', {}], ['budget', {}], ['ops', {}], ['status', {}], ['lab', {}], ['retention', {}], ['collect', { 'dry-run': true }], ['state:pull', { from: 'x' }], ['export', { out: 'site-data' }],
      ['daily-pulse', { fixture: true }], ['daily-pulse', { db: join(tmpdir(), 'scratch.db') }],
    ] as const) {
      expect(mirrorRefusal(command, values, mirror), command).toBeNull();
    }
    expect(mirrorRefusal('daily-pulse', {}, withMode(testConfig(), 'local'))).toBeNull();
    expect(mirrorRefusal('daily-pulse', {}, withMode(testConfig(), 'hosted'))).toBeNull();
  });

  it('the local UI on a mirror shows the note and refuses budget actions', () => {
    const config = withMode(testConfig(), 'mirror');
    const db = openDatabase(':memory:');
    migrate(db, () => NOW);
    const note = 'This PC is a mirror of the hosted database (copy 7).';
    const handle = createUiHandler({ db, config, now: () => NOW, ids: sequentialIds(), port: 4173, csrfToken: 't', reportsDir: 'reports', mirrorNote: note });
    const host = { host: '127.0.0.1:4173' };
    expect(handle({ method: 'GET', url: '/', headers: host, body: '' }).body).toContain('copy 7');
    expect(handle({ method: 'GET', url: '/config', headers: host, body: '' }).body).toContain('copy 7');
    const res = handle({ method: 'POST', url: '/budget/review', headers: { ...host, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf: 't', confirm: 'yes', id: 'b1', note: 'checked' }).toString() });
    expect(res.status).toBe(409);
    expect(res.body).toContain('Not changed');
    expect(count(db, 'SELECT COUNT(*) AS n FROM budget_reviews')).toBe(0);
  });
});

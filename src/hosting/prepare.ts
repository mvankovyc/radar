import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AppConfig } from '../config/load.ts';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../database/db.ts';
import type { IdGenerator } from '../util/hash.ts';
import { exportSiteData } from './export.ts';
import { pushState, STATE_FILES, StateError } from './state.ts';

/**
 * `radar hosting:prepare --out DIR`: builds, locally, the two trees the user pushes once
 * (docs/GITHUB_HOSTING.md, "Seeding"):
 *   DIR/content  main branch of the private content repository: config (hosting.mode hosted),
 *                report files, workflows, README, site-data for the phone
 *   DIR/state    the `state` branch: the seeded database (sequence 1) and state.json
 * Nothing is pushed and the PC database is not changed (the snapshot is taken from a copy).
 */

const CONFIG_FILES = ['sources.json', 'topics.json', 'settings.json', 'schedules.json', 'models.json', 'models.example.json', 'curriculum.json'] as const;
const REPORT_FOLDERS = ['daily', 'deep-dives', 'weekly', 'labs'] as const;
const REPORT_NAME = /^\d{4}-\d{2}-\d{2}(?:\.r[1-9]\d{0,3})?\.(?:md|json)$/;

export interface PrepareResult { contentDir: string; stateDir: string; reportFiles: number; sequence: number; siteFiles: number }

function copyTree(from: string, to: string): number {
  let n = 0;
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = join(from, entry.name);
    const dst = join(to, entry.name);
    if (entry.isDirectory()) {
      mkdirSync(dst, { recursive: true });
      n += copyTree(src, dst);
    } else if (entry.isFile()) {
      copyFileSync(src, dst);
      n += 1;
    }
  }
  return n;
}

export function prepareHosting(opts: { config: AppConfig; configDir: string; dbPath: string; reportsDir: string; templateDir: string; outDir: string; now: Date; ids: IdGenerator }): PrepareResult {
  const out = resolve(opts.outDir);
  if (existsSync(out) && readdirSync(out).length > 0) throw new StateError(`${out} is not empty: choose a new folder`);
  if (!existsSync(opts.dbPath)) throw new StateError(`database ${opts.dbPath} does not exist`);
  const contentDir = join(out, 'content');
  const stateDir = join(out, 'state');

  // Configuration: the same files, with hosting.mode set to hosted. Secrets (.env) are never copied.
  mkdirSync(join(contentDir, 'config'), { recursive: true });
  for (const name of CONFIG_FILES) {
    const src = join(opts.configDir, name);
    if (!existsSync(src)) continue;
    if (name === 'settings.json') {
      const settings = JSON.parse(readFileSync(src, 'utf8')) as Record<string, unknown>;
      settings.hosting = { mode: 'hosted' };
      writeFileSync(join(contentDir, 'config', name), `${JSON.stringify(settings, null, 2)}\n`);
    } else {
      copyFileSync(src, join(contentDir, 'config', name));
    }
  }

  // Report files under their folders; only names the radar itself writes.
  let reportFiles = 0;
  for (const folder of REPORT_FOLDERS) {
    const src = join(opts.reportsDir, folder);
    if (!existsSync(src)) continue;
    mkdirSync(join(contentDir, 'reports', folder), { recursive: true });
    for (const name of readdirSync(src)) {
      if (!REPORT_NAME.test(name)) continue;
      copyFileSync(join(src, name), join(contentDir, 'reports', folder, name));
      reportFiles += 1;
    }
  }

  // Workflows, README and .gitignore of the content repository.
  copyTree(opts.templateDir, contentDir);

  // The seed: a copy of the PC database is saved as sequence 1, so the PC file and its folder stay untouched.
  const work = join(out, `.seed-${randomBytes(4).toString('hex')}`);
  mkdirSync(work, { recursive: true });
  const copy = join(work, 'radar.db');
  try {
    const src = new DatabaseSync(opts.dbPath, { readOnly: true });
    try {
      src.prepare('VACUUM INTO ?').run(copy);
    } finally {
      src.close();
    }
    const { meta } = pushState({ dbPath: copy, stateDir, now: opts.now, init: true });
    const db = openDatabase(copy);
    let siteFiles: number;
    try {
      const manifest = exportSiteData({
        db, config: { ...opts.config, settings: { ...opts.config.settings, hosting: { mode: 'hosted' } } }, reportsDir: join(contentDir, 'reports'),
        outDir: join(contentDir, 'site-data'), now: opts.now, ids: opts.ids, source: 'hosted', stateSequence: meta.sequence,
      });
      siteFiles = manifest.files.length + 1;
    } finally {
      db.close();
    }
    for (const f of readdirSync(stateDir)) {
      if (!(Object.values(STATE_FILES) as string[]).includes(f)) rmSync(join(stateDir, f), { recursive: true, force: true });
    }
    return { contentDir, stateDir, reportFiles, sequence: meta.sequence, siteFiles };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

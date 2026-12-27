import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { currentSchemaVersion, migrate, openDatabase } from '../database/db.ts';

/**
 * The hosted database between GitHub Actions runs (docs/GITHUB_HOSTING.md, "State between runs").
 * A state folder (a checkout of the content repository's `state` branch) holds exactly three files
 * with code-chosen names. `pushState` writes a checked snapshot into it with the next sequence
 * number; `pullState` restores a checked copy from it. A sidecar file next to the local database
 * records which sequence that database came from, so an older copy never replaces a newer one and
 * a database that did not come from the current state is never saved over it.
 */

export const STATE_FILES = { db: 'radar.db.gz', prev: 'radar.prev.db.gz', meta: 'state.json' } as const;
export const STATE_FORMAT = 1;
/** Far above today's ~13.5 MB; a larger file is refused rather than read into memory. */
const MAX_DB_BYTES = 512 * 1024 * 1024;

const lastRunSchema = z.strictObject({ workflowId: z.string().min(1).max(64), runId: z.string().min(1).max(128), status: z.string().min(1).max(64), startedAt: z.string().min(1).max(40) });

export const stateMetaSchema = z.strictObject({
  format: z.literal(STATE_FORMAT),
  sequence: z.int().min(1),
  schemaVersion: z.int().min(0),
  /** SHA-256 of the uncompressed database file. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.int().min(1).max(MAX_DB_BYTES),
  savedAt: z.iso.datetime(),
  lastRun: lastRunSchema.nullable(),
});
export type StateMeta = z.infer<typeof stateMetaSchema>;

export const sidecarSchema = z.strictObject({
  format: z.literal(STATE_FORMAT),
  sequence: z.int().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** pulled: restored from a state folder; pushed: this database was saved as that sequence. */
  origin: z.enum(['pulled', 'pushed']),
  at: z.iso.datetime(),
  savedAt: z.iso.datetime(),
});
export type Sidecar = z.infer<typeof sidecarSchema>;

export class StateError extends Error {
  override name = 'StateError';
}

export function sidecarPath(dbPath: string): string {
  return `${dbPath}.state.json`;
}

export function readSidecar(dbPath: string): Sidecar | null {
  const p = sidecarPath(dbPath);
  if (!existsSync(p)) return null;
  const parsed = sidecarSchema.safeParse(JSON.parse(readFileSync(p, 'utf8')));
  if (!parsed.success) throw new StateError(`${p} is not a valid state record: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
  return parsed.data;
}

export function readStateMeta(stateDir: string): StateMeta | null {
  const p = join(stateDir, STATE_FILES.meta);
  if (!existsSync(p)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    throw new StateError(`${p} is not valid JSON`);
  }
  const parsed = stateMetaSchema.safeParse(raw);
  if (!parsed.success) throw new StateError(`${p} is not a valid state file: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
  return parsed.data;
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function writeJson(path: string, value: unknown): void {
  const tmp = `${path}.tmp-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
  renameSync(tmp, path);
}

/** Integrity and foreign-key check of a database file, opened read-only. Returns its schema version. */
export function checkDatabaseFile(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') throw new StateError(`integrity check failed: ${JSON.stringify(integrity.slice(0, 3))}`);
    const fk = db.prepare('PRAGMA foreign_key_check').all();
    if (fk.length > 0) throw new StateError(`foreign key check failed: ${String(fk.length)} violation(s)`);
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
    if (row === undefined) throw new StateError('not a radar database (no schema_migrations table)');
    const v = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null };
    return v.v ?? 0;
  } finally {
    db.close();
  }
}

function removeDbFiles(path: string): void {
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${path}${suffix}`, { force: true });
}

/** A consistent single-file copy (WAL content included) taken with VACUUM INTO. */
function snapshot(dbPath: string, target: string): void {
  if (!existsSync(dbPath)) throw new StateError(`database ${dbPath} does not exist`);
  rmSync(target, { force: true });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.prepare('VACUUM INTO ?').run(target);
  } finally {
    db.close();
  }
}

/** The newest workflow run in a database file, for state.json (shown as "data as of" on a mirror). */
function latestRun(path: string): StateMeta['lastRun'] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare('SELECT workflow_id AS workflowId, id AS runId, status, started_at AS startedAt FROM workflow_runs ORDER BY started_at DESC, id DESC LIMIT 1').get();
    if (row === undefined) return null;
    const parsed = lastRunSchema.safeParse({ ...row });
    return parsed.success ? parsed.data : null;
  } finally {
    db.close();
  }
}

export interface PushResult { meta: StateMeta; previousSequence: number | null }

/**
 * Save `dbPath` into `stateDir` as the next sequence. With `init`, the folder must not hold a state
 * yet (the one-time seed). Otherwise the database must come from exactly the sequence the folder
 * holds (its sidecar says so); anything else is refused, so a stale or foreign copy never replaces
 * the saved one.
 */
export function pushState(opts: { dbPath: string; stateDir: string; now: Date; init?: boolean }): PushResult {
  const current = readStateMeta(opts.stateDir);
  const side = readSidecar(opts.dbPath);
  if (opts.init === true) {
    if (current !== null) throw new StateError(`${opts.stateDir} already holds state sequence ${String(current.sequence)}; a seed is only for an empty state folder`);
  } else {
    if (current === null) throw new StateError(`${opts.stateDir} holds no ${STATE_FILES.meta}; seed it once with --init`);
    if (side === null) throw new StateError(`${opts.dbPath} did not come from a state pull, so it is not saved over sequence ${String(current.sequence)}`);
    if (side.sequence !== current.sequence) throw new StateError(`${opts.dbPath} came from sequence ${String(side.sequence)} but the state folder holds ${String(current.sequence)}: refused (pull the newer copy first)`);
  }
  mkdirSync(opts.stateDir, { recursive: true });
  const tmp = join(opts.stateDir, `.snapshot-${randomBytes(4).toString('hex')}.db`);
  try {
    snapshot(opts.dbPath, tmp);
    const schemaVersion = checkDatabaseFile(tmp);
    const lastRun = latestRun(tmp);
    const raw = readFileSync(tmp);
    if (raw.length > MAX_DB_BYTES) throw new StateError(`database is ${String(raw.length)} bytes, above the ${String(MAX_DB_BYTES)} limit`);
    const meta: StateMeta = {
      format: STATE_FORMAT, sequence: (current?.sequence ?? 0) + 1, schemaVersion, sha256: sha256(raw), bytes: raw.length,
      savedAt: opts.now.toISOString(), lastRun,
    };
    stateMetaSchema.parse(meta);
    const gz = gzipSync(raw, { level: 9 });
    const dbFile = join(opts.stateDir, STATE_FILES.db);
    const gzTmp = `${dbFile}.tmp-${randomBytes(4).toString('hex')}`;
    writeFileSync(gzTmp, gz, { flag: 'wx' });
    if (existsSync(dbFile)) renameSync(dbFile, join(opts.stateDir, STATE_FILES.prev));
    renameSync(gzTmp, dbFile);
    writeJson(join(opts.stateDir, STATE_FILES.meta), meta);
    writeJson(sidecarPath(opts.dbPath), { format: STATE_FORMAT, sequence: meta.sequence, sha256: meta.sha256, origin: 'pushed', at: opts.now.toISOString(), savedAt: meta.savedAt } satisfies Sidecar);
    return { meta, previousSequence: current?.sequence ?? null };
  } finally {
    rmSync(tmp, { force: true });
  }
}

export interface PullResult { meta: StateMeta; backup: string | null; migrated: number[] }

/**
 * Restore the state folder's database into `dbPath`. Checks the SHA-256, integrity and foreign keys
 * before anything is replaced, then applies newer migrations to the restored copy. Refused when the
 * local database came from a newer sequence, or when it exists without a sidecar (a database that
 * never came from the hosted state, such as the PC's original one) unless `replaceLocal` is given.
 * An existing local database is first copied to `backupDir`.
 */
export function pullState(opts: { stateDir: string; dbPath: string; backupDir: string; now: Date; replaceLocal?: boolean }): PullResult {
  const meta = readStateMeta(opts.stateDir);
  if (meta === null) throw new StateError(`${opts.stateDir} holds no ${STATE_FILES.meta}: not a state folder, or not seeded yet`);
  const side = readSidecar(opts.dbPath);
  const localExists = existsSync(opts.dbPath);
  if (side !== null && side.sequence > meta.sequence) throw new StateError(`the local database came from sequence ${String(side.sequence)}, newer than the state folder's ${String(meta.sequence)}: refused`);
  if (localExists && side === null && opts.replaceLocal !== true) {
    throw new StateError(`${opts.dbPath} exists and did not come from the hosted state; it would be replaced. Re-run with --replace-local (it is backed up first)`);
  }
  const gzPath = join(opts.stateDir, STATE_FILES.db);
  if (!existsSync(gzPath)) throw new StateError(`${gzPath} is missing`);
  if (statSync(gzPath).size > MAX_DB_BYTES) throw new StateError(`${gzPath} is too large`);
  let raw: Buffer;
  try {
    raw = gunzipSync(readFileSync(gzPath), { maxOutputLength: MAX_DB_BYTES });
  } catch {
    throw new StateError(`${gzPath} is not a valid gzip file`);
  }
  if (raw.length !== meta.bytes || sha256(raw) !== meta.sha256) throw new StateError(`${gzPath} does not match ${STATE_FILES.meta} (size or SHA-256 differs)`);

  mkdirSync(dirname(resolve(opts.dbPath)), { recursive: true });
  const incoming = `${opts.dbPath}.incoming-${randomBytes(4).toString('hex')}`;
  let backup: string | null = null;
  try {
    writeFileSync(incoming, raw, { flag: 'wx' });
    const version = checkDatabaseFile(incoming);
    if (version !== meta.schemaVersion) throw new StateError(`state.json says schema ${String(meta.schemaVersion)} but the database has ${String(version)}`);
    const db = openDatabase(incoming);
    let migrated: number[];
    try {
      migrated = migrate(db, () => opts.now);
      if (currentSchemaVersion(db) < version) throw new StateError('migration lowered the schema version');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }
    if (localExists) {
      mkdirSync(opts.backupDir, { recursive: true });
      backup = join(opts.backupDir, `radar-before-pull-${opts.now.toISOString().replace(/[:.]/g, '-')}.db`);
      snapshot(opts.dbPath, backup);
    }
    removeDbFiles(opts.dbPath);
    renameSync(incoming, opts.dbPath);
    for (const suffix of ['-wal', '-shm']) rmSync(`${incoming}${suffix}`, { force: true });
    writeJson(sidecarPath(opts.dbPath), { format: STATE_FORMAT, sequence: meta.sequence, sha256: meta.sha256, origin: 'pulled', at: opts.now.toISOString(), savedAt: meta.savedAt } satisfies Sidecar);
    return { meta, backup, migrated };
  } finally {
    removeDbFiles(incoming);
  }
}

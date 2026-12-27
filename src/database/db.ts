import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { migrations, type Migration } from './migrations.ts';

export type Db = DatabaseSync;
export type SqlParam = SQLInputValue;

export function openDatabase(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON;');
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

let savepointCounter = 0;

/**
 * Run `fn` atomically. Nested calls use savepoints, so an inner failure rolls back only the
 * inner work while the outer transaction (e.g. a dry run) stays in control.
 */
export function transaction<T>(db: Db, fn: () => T): T {
  const name = `sp_${++savepointCounter}`;
  db.exec(`SAVEPOINT ${name}`);
  try {
    const result = fn();
    db.exec(`RELEASE ${name}`);
    return result;
  } catch (error) {
    db.exec(`ROLLBACK TO ${name}`);
    db.exec(`RELEASE ${name}`);
    throw error;
  }
}

export function currentSchemaVersion(db: Db): number {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
  const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null } | undefined;
  return row?.v ?? 0;
}

export function migrate(db: Db, now: () => Date = () => new Date(), list: readonly Migration[] = migrations): number[] {
  const applied: number[] = [];
  const current = currentSchemaVersion(db);
  for (const migration of [...list].sort((a, b) => a.version - b.version)) {
    if (migration.version <= current) continue;
    // PRAGMA foreign_keys is a no-op inside a transaction, so toggle it around the savepoint.
    if (migration.rebuildsTables === true) db.exec('PRAGMA foreign_keys = OFF');
    try {
      transaction(db, () => {
        db.exec(migration.sql);
        if (migration.rebuildsTables === true) {
          const violations = db.prepare('PRAGMA foreign_key_check').all();
          if (violations.length > 0) throw new Error(`migration ${migration.version} broke foreign keys: ${JSON.stringify(violations.slice(0, 5))}`);
        }
        db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, now().toISOString());
      });
    } finally {
      if (migration.rebuildsTables === true) db.exec('PRAGMA foreign_keys = ON');
    }
    applied.push(migration.version);
  }
  return applied;
}

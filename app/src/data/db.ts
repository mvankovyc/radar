import Dexie, { type EntityTable } from 'dexie';

/**
 * Local storage on the phone (IndexedDB). `files` holds the downloaded site-data files, already
 * validated, keyed by their site-data path; `settings` holds the connection (repository and token).
 */

export interface StoredFile {
  path: string;
  sha256: string;
  data: unknown;
}

export interface Setting {
  key: string;
  value: string;
}

export type RadarDb = Dexie & {
  files: EntityTable<StoredFile, 'path'>;
  settings: EntityTable<Setting, 'key'>;
};

export function openRadarDb(name = 'research-radar'): RadarDb {
  const db = new Dexie(name) as RadarDb;
  db.version(1).stores({ files: 'path', settings: 'key' });
  return db;
}

import type { z } from 'zod';
import {
  expensesSchema, haltSchema, indexSchema, labsSchema, manifestSchema, reportFileSchema, SITE_PATH, type SiteManifest,
} from '../../../src/hosting/site-schema.ts';
import type { RadarDb } from './db.ts';

/**
 * Download of site-data/ from the private content repository through the GitHub contents API, with
 * the user's fine-grained token (read-only, that one repository). The manifest lists every file
 * with its SHA-256: only changed files are fetched, each is checked against its hash and its schema,
 * and the new set replaces the old one in one transaction, so the phone never shows a mix.
 * The token goes only into the Authorization header, never into a URL.
 */

export interface Connection {
  /** owner/name of the private content repository. */
  repo: string;
  token: string;
}

export const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const BRANCH = 'main';
const ROOT = 'site-data';

export class SyncError extends Error {
  override name = 'SyncError';
}

export async function readConnection(db: RadarDb): Promise<Connection | null> {
  const [repo, token] = await db.settings.bulkGet(['repo', 'token']);
  if (repo === undefined || token === undefined) return null;
  return { repo: repo.value, token: token.value };
}

export async function saveConnection(db: RadarDb, c: Connection): Promise<void> {
  const repo = c.repo.trim();
  const token = c.token.trim();
  if (!REPO_RE.test(repo)) throw new SyncError('Repository must look like owner/name');
  if (!/^[A-Za-z0-9_]{20,255}$/.test(token)) throw new SyncError('Paste the GitHub token (letters, digits and underscores)');
  await db.settings.bulkPut([{ key: 'repo', value: repo }, { key: 'token', value: token }]);
}

export async function forget(db: RadarDb): Promise<void> {
  await db.transaction('rw', db.settings, db.files, async () => {
    await db.settings.clear();
    await db.files.clear();
  });
}

function schemaFor(path: string): z.ZodType {
  if (path === 'index.json') return indexSchema;
  if (path === 'expenses.json') return expensesSchema;
  if (path === 'halt.json') return haltSchema;
  if (path === 'labs.json') return labsSchema;
  if (path.startsWith('reports/')) return reportFileSchema;
  throw new SyncError(`unexpected file ${path}`);
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

async function getRaw(c: Connection, path: string, fetcher: Fetcher): Promise<string> {
  let res: Response;
  try {
    res = await fetcher(`https://api.github.com/repos/${c.repo}/contents/${ROOT}/${path}?ref=${BRANCH}`, {
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      headers: { Accept: 'application/vnd.github.raw+json', 'X-GitHub-Api-Version': '2022-11-28', Authorization: `Bearer ${c.token}` },
    });
  } catch {
    throw new SyncError('No connection to GitHub (offline?). The reports already on this phone stay readable.');
  }
  if (res.status === 401) throw new SyncError('GitHub did not accept the token (expired or revoked?). Create a new one and connect again.');
  if (res.status === 403 || res.status === 429) throw new SyncError('GitHub refused the request: check the token can read this repository (Contents: read), or try again later.');
  if (res.status === 404) throw new SyncError(path === 'manifest.json' ? 'Not found: check the repository name and that the token has access to it. site-data/ appears after the first run.' : `Not found on GitHub: ${path}`);
  if (!res.ok) throw new SyncError(`GitHub answered ${String(res.status)}`);
  return res.text();
}

export interface SyncResult { fetched: number; unchanged: number; removed: number; manifest: SiteManifest }

/** Downloads what changed. Throws SyncError with a message for the user; local data stays as it was. */
export async function sync(db: RadarDb, c: Connection, fetcher: Fetcher = (u, i) => fetch(u, i)): Promise<SyncResult> {
  const rawManifest = await getRaw(c, 'manifest.json', fetcher);
  let manifest: SiteManifest;
  try {
    manifest = manifestSchema.parse(JSON.parse(rawManifest));
  } catch {
    throw new SyncError('manifest.json is not in the expected format (is the app older than the data? reload the app)');
  }
  const have = new Map((await db.files.toArray()).map((f) => [f.path, f.sha256]));
  const fresh: { path: string; sha256: string; data: unknown }[] = [];
  let unchanged = 0;
  const todo = manifest.files.filter((f) => {
    if (have.get(f.path) === f.sha256) {
      unchanged += 1;
      return false;
    }
    return true;
  });
  // A few downloads at a time.
  for (let i = 0; i < todo.length; i += 4) {
    const batch = todo.slice(i, i + 4);
    const got = await Promise.all(batch.map(async (f) => {
      if (!SITE_PATH.test(f.path)) throw new SyncError(`unexpected file ${f.path}`);
      const text = await getRaw(c, f.path, fetcher);
      if ((await sha256Hex(text)) !== f.sha256) throw new SyncError(`${f.path} changed during the download; try again`);
      let data: unknown;
      try {
        data = schemaFor(f.path).parse(JSON.parse(text));
      } catch {
        throw new SyncError(`${f.path} is not in the expected format`);
      }
      return { path: f.path, sha256: f.sha256, data };
    }));
    fresh.push(...got);
  }
  const keep = new Set(manifest.files.map((f) => f.path));
  const stale = [...have.keys()].filter((p) => p !== 'manifest.json' && !keep.has(p));
  // Hash first: awaiting anything but the store inside an IndexedDB transaction commits it early.
  const manifestSha = await sha256Hex(rawManifest);
  await db.transaction('rw', db.files, async () => {
    await db.files.bulkPut(fresh);
    await db.files.bulkDelete(stale);
    await db.files.put({ path: 'manifest.json', sha256: manifestSha, data: manifest });
  });
  return { fetched: fresh.length, unchanged, removed: stale.length, manifest };
}

/** A stored file, validated again on read (the store may hold data from an older app version). */
export async function readFile<S extends z.ZodType>(db: RadarDb, path: string, schema: S): Promise<z.output<S> | null> {
  const f = await db.files.get(path);
  if (f === undefined) return null;
  const parsed = schema.safeParse(f.data);
  return parsed.success ? parsed.data : null;
}

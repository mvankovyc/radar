import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { indexSchema } from '../../../src/hosting/site-schema.ts';
import { openRadarDb } from './db.ts';
import { readFile, saveConnection, sync, SyncError, type Fetcher } from './sync.ts';

/** Synthetic site-data written by `radar export --fixture` (app/e2e/site-data). */
const DIR = join(import.meta.dirname, '..', '..', 'e2e', 'site-data');
const PREFIX = 'https://api.github.com/repos/owner/content/contents/site-data/';
const CONN = { repo: 'owner/content', token: 'github_pat_TESTTOKEN0000000000' };

function fakeGitHub(override: (path: string) => Response | undefined = () => undefined): { fetcher: Fetcher; calls: { url: string; auth: string | null }[] } {
  const calls: { url: string; auth: string | null }[] = [];
  const fetcher: Fetcher = (url, init) => {
    const auth = new Headers(init.headers).get('authorization');
    calls.push({ url, auth });
    if (!url.startsWith(PREFIX) || !url.endsWith('?ref=main')) return Promise.resolve(new Response('', { status: 404 }));
    const path = url.slice(PREFIX.length, -'?ref=main'.length);
    const o = override(path);
    if (o !== undefined) return Promise.resolve(o);
    try {
      return Promise.resolve(new Response(readFileSync(join(DIR, ...path.split('/')), 'utf8')));
    } catch {
      return Promise.resolve(new Response('', { status: 404 }));
    }
  };
  return { fetcher, calls };
}

let n = 0;
const freshDb = () => openRadarDb(`test-${String(++n)}`);

describe('phone sync', () => {
  it('downloads every file, checks it, and later fetches only what changed; the token is never in a URL', async () => {
    const db = freshDb();
    const gh = fakeGitHub();
    const first = await sync(db, CONN, gh.fetcher);
    expect(first.fetched).toBe(first.manifest.files.length);
    expect(gh.calls.every((c) => c.auth === `Bearer ${CONN.token}` && !c.url.includes(CONN.token))).toBe(true);
    const index = await readFile(db, 'index.json', indexSchema);
    expect(index?.sections.map((s) => s.section)).toEqual(['daily', 'deep-dive', 'saturday', 'sunday']);

    const again = fakeGitHub();
    const second = await sync(db, CONN, again.fetcher);
    expect(second).toMatchObject({ fetched: 0, removed: 0 });
    expect(again.calls).toHaveLength(1); // the manifest only
  });

  it('a file that does not match its hash or schema is refused, and the phone keeps what it had', async () => {
    const db = freshDb();
    await sync(db, CONN, fakeGitHub().fetcher);
    const before = await db.files.count();
    const manifest = JSON.parse(readFileSync(join(DIR, 'manifest.json'), 'utf8')) as { files: { path: string; sha256: string }[] };
    const bumped = { ...manifest, files: manifest.files.map((f) => (f.path === 'halt.json' ? { ...f, sha256: 'f'.repeat(64) } : f)) };
    const tampered = fakeGitHub((p) => (p === 'manifest.json' ? new Response(JSON.stringify(bumped)) : undefined));
    await expect(sync(db, CONN, tampered.fetcher)).rejects.toThrow(/changed during the download/);
    expect(await db.files.count()).toBe(before);
    const broken = fakeGitHub((p) => (p === 'manifest.json' ? new Response('{"format":2}') : undefined));
    await expect(sync(db, CONN, broken.fetcher)).rejects.toThrow(/not in the expected format/);
  });

  it('explains GitHub refusals and offline; rejects bad connection details', async () => {
    const db = freshDb();
    await expect(sync(db, CONN, fakeGitHub(() => new Response('', { status: 401 })).fetcher)).rejects.toThrow(/did not accept the token/);
    await expect(sync(db, CONN, fakeGitHub(() => new Response('', { status: 404 })).fetcher)).rejects.toThrow(/check the repository name/);
    await expect(sync(db, CONN, () => Promise.reject(new TypeError('offline')))).rejects.toThrow(SyncError);
    await expect(saveConnection(db, { repo: 'not a repo', token: CONN.token })).rejects.toThrow(/owner\/name/);
    await expect(saveConnection(db, { repo: 'a/b', token: 'x y' })).rejects.toThrow(/token/);
  });
});

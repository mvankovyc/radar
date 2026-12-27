import { readFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { Transport } from './client.ts';

/**
 * Offline transport that serves files from a fixture manifest. Routes match on host, path and a
 * subset of query parameters; first match wins. Unmatched URLs fail like a network error, so a
 * fixture run can never fall through to the real network.
 */
const routeSchema = z.strictObject({
  host: z.string(),
  path: z.string(),
  query: z.record(z.string(), z.string()).default({}),
  status: z.int().default(200),
  headers: z.record(z.string(), z.string()).default({}),
  file: z.string().nullable().default(null),
  /** Serve this route only when the request carries a matching If-None-Match header. */
  whenIfNoneMatch: z.string().optional(),
});

export const fixtureManifestSchema = z.strictObject({
  description: z.string(),
  /** Clock used by `collect --fixture` so fixture dates fall inside the collection window. */
  defaultNow: z.iso.datetime(),
  routes: z.array(routeSchema),
});
export type FixtureManifest = z.infer<typeof fixtureManifestSchema>;

export function loadFixtureManifest(path: string): { manifest: FixtureManifest; baseDir: string } {
  const manifest = fixtureManifestSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  return { manifest, baseDir: dirname(resolve(path)) };
}

export interface FixtureTransport {
  transport: Transport;
  readonly requests: string[];
}

export function createFixtureTransport(manifest: FixtureManifest, baseDir: string): FixtureTransport {
  const requests: string[] = [];
  const root = resolve(baseDir);
  const transport: Transport = (rawUrl, init) => {
    requests.push(rawUrl);
    const url = new URL(rawUrl);
    const route = manifest.routes.find((r) =>
      r.host === url.hostname &&
      r.path === url.pathname &&
      Object.entries(r.query).every(([k, v]) => url.searchParams.get(k) === v) &&
      (r.whenIfNoneMatch === undefined || init.headers['if-none-match'] === r.whenIfNoneMatch));
    if (route === undefined) return Promise.reject(new TypeError(`fixture transport: no route for ${rawUrl}`));
    let body: string | null = null;
    if (route.file !== null) {
      const filePath = resolve(join(root, route.file));
      if (!filePath.startsWith(root + sep)) return Promise.reject(new Error(`fixture path escapes fixture dir: ${route.file}`));
      body = readFileSync(filePath, 'utf8');
    }
    return Promise.resolve(new Response(body, { status: route.status, headers: route.headers }));
  };
  return { transport, requests };
}

import { describe, expect, it } from 'vitest';
import { HttpClient, HttpError, parseRetryAfter, type Transport } from '../../src/http/client.ts';
import { RateLimiter } from '../../src/http/rate-limit.ts';
import { silentLogger } from '../../src/observability/logger.ts';

const approved = ['api.example.org'];
const rateLimit = { group: 'g', minIntervalMs: 0, maxConcurrent: 1 };

function client(transport: Transport, overrides: { maxResponseBytes?: number; resolver?: (h: string) => Promise<string[]>; sleeps?: number[] } = {}): HttpClient {
  let now = 0;
  const sleeps = overrides.sleeps ?? [];
  const sleep = (ms: number): Promise<void> => { sleeps.push(ms); now += ms; return Promise.resolve(); };
  return new HttpClient({
    transport,
    resolver: overrides.resolver ?? null,
    rateLimiter: new RateLimiter(() => now, sleep),
    sleep,
    now: () => now,
    random: () => 0.5,
    logger: silentLogger,
    maxRedirects: 2,
    maxResponseBytes: overrides.maxResponseBytes ?? 1024,
    retry: { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1000 },
    userAgent: 'test',
  });
}

const signal = new AbortController().signal;
const req = (url = 'https://api.example.org/x') => ({ url, approvedHosts: approved, rateLimit, timeoutMs: 1000 });

function sequence(responses: (() => Response | Promise<Response>)[]): { transport: Transport; calls: { url: string; headers: Record<string, string> }[] } {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  let i = 0;
  return {
    calls,
    transport: (url, init) => {
      calls.push({ url, headers: init.headers });
      const next = responses[Math.min(i++, responses.length - 1)];
      if (next === undefined) throw new Error('no response');
      return Promise.resolve(next());
    },
  };
}

describe('HttpClient', () => {
  it('returns body, hash and validators on success', async () => {
    const { transport } = sequence([() => new Response('hello', { status: 200, headers: { etag: '"e1"' } })]);
    const result = await client(transport).get(req(), signal);
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.body).toBe('hello');
      expect(result.etag).toBe('"e1"');
      expect(result.contentHash).toHaveLength(64);
      expect(result.attempts).toBe(1);
    }
  });

  it('retries transient 503 with bounded jittered backoff', async () => {
    const sleeps: number[] = [];
    const { transport, calls } = sequence([() => new Response('', { status: 503 }), () => new Response('', { status: 503 }), () => new Response('ok')]);
    const result = await client(transport, { sleeps }).get(req(), signal);
    expect(calls).toHaveLength(3);
    expect(result.attempts).toBe(3);
    expect(sleeps).toEqual([50, 100]); // random 0.5 * min(max, base * 2^(n-1))
  });

  it('honors Retry-After on 429', async () => {
    const sleeps: number[] = [];
    const { transport } = sequence([() => new Response('', { status: 429, headers: { 'retry-after': '1' } }), () => new Response('ok')]);
    await client(transport, { sleeps }).get(req(), signal);
    expect(sleeps).toContain(1000);
  });

  it('gives up when Retry-After exceeds the max delay', async () => {
    const { transport, calls } = sequence([() => new Response('', { status: 429, headers: { 'retry-after': '3600' } })]);
    await expect(client(transport).get(req(), signal)).rejects.toThrow('exceeds max delay');
    expect(calls).toHaveLength(1);
  });

  it('does not retry permanent errors', async () => {
    const { transport, calls } = sequence([() => new Response('', { status: 404 })]);
    const error = await client(transport).get(req(), signal).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).statusCode).toBe(404);
    expect(calls).toHaveLength(1);
  });

  it('retries network errors and reports attempts', async () => {
    const { transport, calls } = sequence([() => { throw new TypeError('socket hang up'); }]);
    const error = await client(transport).get(req(), signal).catch((e: unknown) => e);
    expect((error as HttpError).attempts).toBe(3);
    expect(calls).toHaveLength(3);
  });

  it('sends conditional headers and reports 304', async () => {
    const { transport, calls } = sequence([() => new Response(null, { status: 304, headers: { etag: '"e1"' } })]);
    const result = await client(transport).get({ ...req(), conditional: { etag: '"e1"', lastModified: 'Mon, 01 Jan 2026 00:00:00 GMT' } }, signal);
    expect(result.kind).toBe('not_modified');
    expect(calls[0]?.headers['if-none-match']).toBe('"e1"');
    expect(calls[0]?.headers['if-modified-since']).toBe('Mon, 01 Jan 2026 00:00:00 GMT');
  });

  it('follows redirects only to approved hosts', async () => {
    const ok = sequence([() => new Response('', { status: 302, headers: { location: '/y' } }), () => new Response('done')]);
    const result = await client(ok.transport).get(req(), signal);
    expect(result.kind === 'ok' && result.finalUrl).toBe('https://api.example.org/y');

    const evil = sequence([() => new Response('', { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } })]);
    await expect(client(evil.transport).get(req(), signal)).rejects.toThrow(/IP-literal|https -> http/);
    expect(evil.calls).toHaveLength(1);

    const offsite = sequence([() => new Response('', { status: 301, headers: { location: 'https://other.example/' } })]);
    await expect(client(offsite.transport).get(req(), signal)).rejects.toThrow('not approved');
  });

  it('limits redirect count', async () => {
    const { transport } = sequence([() => new Response('', { status: 302, headers: { location: '/again' } })]);
    await expect(client(transport).get(req(), signal)).rejects.toThrow('too many redirects');
  });

  it('enforces the response size limit while streaming', async () => {
    const { transport } = sequence([() => new Response('x'.repeat(2048))]);
    await expect(client(transport).get(req(), signal)).rejects.toThrow('exceeded 1024 bytes');
    const declared = sequence([() => new Response('x', { headers: { 'content-length': '999999' } })]);
    await expect(client(declared.transport).get(req(), signal)).rejects.toThrow('too large');
  });

  it('blocks hosts that resolve to private addresses before sending', async () => {
    const { transport, calls } = sequence([() => new Response('ok')]);
    await expect(client(transport, { resolver: () => Promise.resolve(['127.0.0.1']) }).get(req(), signal)).rejects.toThrow('blocked address');
    expect(calls).toHaveLength(0);
  });

  it('rejects unapproved hosts without any request', async () => {
    const { transport, calls } = sequence([() => new Response('ok')]);
    await expect(client(transport).get(req('https://evil.example/'), signal)).rejects.toThrow('not approved');
    expect(calls).toHaveLength(0);
  });
});

describe('parseRetryAfter', () => {
  it('parses seconds and HTTP dates', () => {
    expect(parseRetryAfter('5', 0)).toBe(5000);
    expect(parseRetryAfter('Thu, 01 Jan 1970 00:00:10 GMT', 0)).toBe(10_000);
    expect(parseRetryAfter('soon', 0)).toBeNull();
    expect(parseRetryAfter(null, 0)).toBeNull();
  });
});

describe('RateLimiter', () => {
  it('spaces request starts within a group', async () => {
    let now = 0;
    const starts: number[] = [];
    const limiter = new RateLimiter(() => now, (ms) => { now += ms; return Promise.resolve(); });
    const limit = { group: 'arxiv', minIntervalMs: 3000, maxConcurrent: 1 };
    await Promise.all([1, 2, 3].map(() => limiter.schedule(limit, () => { starts.push(now); return Promise.resolve(); })));
    expect(starts).toEqual([0, 3000, 6000]);
  });
});

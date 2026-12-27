import { lookup } from 'node:dns/promises';
import type { Logger } from '../observability/logger.ts';
import { sha256Hex } from '../util/hash.ts';
import type { Sleep } from '../util/time.ts';
import type { RateLimiter } from './rate-limit.ts';
import { assertAllowedUrl, assertPublicResolution, UrlPolicyError, type HostResolver } from './url-policy.ts';

/** The only way bytes leave the process. Tests and fixture mode inject their own. */
export type Transport = (url: string, init: { method: 'GET'; headers: Record<string, string>; signal: AbortSignal; redirect: 'manual' }) => Promise<Response>;

export const nodeTransport: Transport = (url, init) => fetch(url, init);

export const systemResolver: HostResolver = async (hostname) =>
  (await lookup(hostname, { all: true, order: 'verbatim' })).map((a) => a.address);

export interface HttpRequest {
  url: string;
  approvedHosts: readonly string[];
  rateLimit: { group: string; minIntervalMs: number; maxConcurrent: number };
  timeoutMs: number;
  accept?: string;
  conditional?: { etag: string | null; lastModified: string | null };
}

export interface HttpOk {
  kind: 'ok';
  url: string;
  finalUrl: string;
  statusCode: number;
  body: string;
  bytes: number;
  contentHash: string;
  etag: string | null;
  lastModified: string | null;
  attempts: number;
  durationMs: number;
}

export interface HttpNotModified {
  kind: 'not_modified';
  url: string;
  finalUrl: string;
  statusCode: 304;
  etag: string | null;
  lastModified: string | null;
  attempts: number;
  durationMs: number;
}

export type HttpResult = HttpOk | HttpNotModified;

export class HttpError extends Error {
  override name = 'HttpError';
  readonly statusCode: number | null;
  readonly retriable: boolean;
  readonly attempts: number;
  readonly url: string;
  readonly retryAfterMs: number | null;
  /** policy: refused by URL/host/robots rules before or during redirects (never a site fault). */
  readonly policy: boolean;

  constructor(message: string, opts: { url: string; statusCode: number | null; retriable: boolean; attempts: number; retryAfterMs?: number | null; policy?: boolean }) {
    super(message);
    this.url = opts.url;
    this.policy = opts.policy ?? false;
    this.retryAfterMs = opts.retryAfterMs ?? null;
    this.statusCode = opts.statusCode;
    this.retriable = opts.retriable;
    this.attempts = opts.attempts;
  }
}

export interface HttpClientOptions {
  transport: Transport;
  /** null disables DNS re-resolution; only for in-process fixture transports. */
  resolver: HostResolver | null;
  rateLimiter: RateLimiter;
  sleep: Sleep;
  now: () => number;
  random: () => number;
  logger: Logger;
  maxRedirects: number;
  maxResponseBytes: number;
  retry: { maxAttempts: number; baseDelayMs: number; maxDelayMs: number };
  userAgent: string;
}

const RETRIABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

/** Parse Retry-After (delta-seconds or HTTP-date) into milliseconds from now. */
export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - nowMs);
}

async function readBounded(response: Response, maxBytes: number, url: string): Promise<{ text: string; bytes: number }> {
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBytes) {
    await response.body?.cancel();
    throw new HttpError(`response too large (${declared} bytes declared)`, { url, statusCode: response.status, retriable: false, attempts: 0 });
  }
  if (response.body === null) return { text: '', bytes: 0 };
  // fetch decompresses transparently, so this counts decompressed bytes (bounds decompression bombs too).
  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    const value = chunk.value;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new HttpError(`response exceeded ${maxBytes} bytes`, { url, statusCode: response.status, retriable: false, attempts: 0 });
    }
    chunks.push(value);
  }
  return { text: new TextDecoder('utf-8').decode(Buffer.concat(chunks)), bytes };
}

export class HttpClient {
  private readonly opts: HttpClientOptions;

  constructor(opts: HttpClientOptions) {
    this.opts = opts;
  }

  async get(request: HttpRequest, signal: AbortSignal): Promise<HttpResult> {
    const { retry } = this.opts;
    const started = this.opts.now();
    let lastError: HttpError | null = null;

    for (let attempt = 1; attempt <= retry.maxAttempts; attempt++) {
      try {
        const result = await this.opts.rateLimiter.schedule(request.rateLimit, () => this.once(request, signal), signal);
        return { ...result, attempts: attempt, durationMs: this.opts.now() - started };
      } catch (error) {
        if (signal.aborted) throw error;
        const httpError = error instanceof HttpError
          ? new HttpError(error.message, { url: error.url, statusCode: error.statusCode, retriable: error.retriable, attempts: attempt, policy: error.policy })
          : error instanceof UrlPolicyError
            ? new HttpError(error.message, { url: request.url, statusCode: null, retriable: false, attempts: attempt, policy: true })
            : new HttpError(`network error: ${error instanceof Error ? error.message : String(error)}`, { url: request.url, statusCode: null, retriable: true, attempts: attempt });
        lastError = httpError;
        if (!httpError.retriable || attempt === retry.maxAttempts) break;

        const retryAfter = error instanceof HttpError ? error.retryAfterMs : null;
        let delay: number;
        if (retryAfter !== null) {
          if (retryAfter > retry.maxDelayMs) {
            lastError = new HttpError(`Retry-After ${retryAfter}ms exceeds max delay; giving up`, { url: request.url, statusCode: httpError.statusCode, retriable: false, attempts: attempt });
            break;
          }
          delay = retryAfter;
          this.opts.rateLimiter.deferGroup(request.rateLimit.group, retryAfter);
        } else {
          const ceiling = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** (attempt - 1));
          delay = Math.floor(this.opts.random() * ceiling); // full jitter
        }
        this.opts.logger.warn('http retry', { url: request.url, attempt, statusCode: httpError.statusCode, delayMs: delay, error: httpError.message });
        await this.opts.sleep(delay, signal);
      }
    }
    throw lastError ?? new HttpError('request failed', { url: request.url, statusCode: null, retriable: false, attempts: retry.maxAttempts });
  }

  private async once(request: HttpRequest, signal: AbortSignal): Promise<Omit<HttpOk, 'attempts' | 'durationMs'> | Omit<HttpNotModified, 'attempts' | 'durationMs'>> {
    const timeout = AbortSignal.timeout(request.timeoutMs);
    const combined = AbortSignal.any([signal, timeout]);
    let current = assertAllowedUrl(request.url, request.approvedHosts);

    for (let hop = 0; ; hop++) {
      if (this.opts.resolver !== null) await assertPublicResolution(current.hostname, this.opts.resolver);
      const headers: Record<string, string> = {
        'user-agent': this.opts.userAgent,
        accept: request.accept ?? '*/*',
        'accept-encoding': 'gzip, deflate, br',
      };
      if (hop === 0 && request.conditional?.etag) headers['if-none-match'] = request.conditional.etag;
      if (hop === 0 && request.conditional?.lastModified) headers['if-modified-since'] = request.conditional.lastModified;

      let response: Response;
      try {
        response = await this.opts.transport(current.toString(), { method: 'GET', headers, signal: combined, redirect: 'manual' });
      } catch (error) {
        if (timeout.aborted && !signal.aborted) {
          throw new HttpError(`timeout after ${request.timeoutMs}ms`, { url: request.url, statusCode: null, retriable: true, attempts: 0 });
        }
        throw error;
      }

      if (REDIRECT_STATUS.has(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (location === null) throw new HttpError('redirect without Location', { url: request.url, statusCode: response.status, retriable: false, attempts: 0 });
        if (hop >= this.opts.maxRedirects) throw new HttpError('too many redirects', { url: request.url, statusCode: response.status, retriable: false, attempts: 0 });
        const next = new URL(location, current);
        if (current.protocol === 'https:' && next.protocol === 'http:') {
          throw new HttpError('refusing https -> http redirect', { url: request.url, statusCode: response.status, retriable: false, attempts: 0 });
        }
        current = assertAllowedUrl(next.toString(), request.approvedHosts);
        continue;
      }

      const etag = response.headers.get('etag');
      const lastModified = response.headers.get('last-modified');
      if (response.status === 304) {
        await response.body?.cancel();
        return { kind: 'not_modified', url: request.url, finalUrl: current.toString(), statusCode: 304, etag, lastModified };
      }
      if (response.status < 200 || response.status >= 300) {
        await response.body?.cancel();
        throw new HttpError(`HTTP ${response.status}`, {
          url: request.url,
          statusCode: response.status,
          retriable: RETRIABLE_STATUS.has(response.status),
          attempts: 0,
          retryAfterMs: parseRetryAfter(response.headers.get('retry-after'), this.opts.now()),
        });
      }
      const { text, bytes } = await readBounded(response, this.opts.maxResponseBytes, request.url);
      return { kind: 'ok', url: request.url, finalUrl: current.toString(), statusCode: response.status, body: text, bytes, contentHash: sha256Hex(text), etag, lastModified };
    }
  }
}

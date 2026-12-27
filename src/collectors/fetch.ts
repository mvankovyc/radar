import { HttpError, type HttpResult } from '../http/client.ts';
import type { CollectionRequest, CollectionResult, FetchLog } from './types.ts';

/** Fetch through the policy-enforcing client and always produce a FetchLog entry. */
export async function fetchLogged(
  request: CollectionRequest,
  url: string,
  options: { accept: string; conditional: boolean },
  fetches: FetchLog[],
  signal: AbortSignal,
): Promise<HttpResult> {
  const startedAt = request.now().toISOString();
  const validators = options.conditional ? request.lastValidators(url) : null;
  try {
    const result = await request.http.get(
      {
        url,
        approvedHosts: request.source.approvedHosts,
        rateLimit: request.source.rateLimit,
        timeoutMs: request.source.timeoutMs,
        accept: options.accept,
        ...(validators === null ? {} : { conditional: validators }),
      },
      signal,
    );
    fetches.push({
      url,
      statusCode: result.statusCode,
      startedAt,
      durationMs: result.durationMs,
      attempts: result.attempts,
      etag: result.etag,
      lastModified: result.lastModified,
      contentHash: result.kind === 'ok' ? result.contentHash : null,
      bytes: result.kind === 'ok' ? result.bytes : null,
      notModified: result.kind === 'not_modified',
      error: null,
    });
    return result;
  } catch (error) {
    fetches.push({
      url,
      statusCode: error instanceof HttpError ? error.statusCode : null,
      startedAt,
      durationMs: Date.parse(request.now().toISOString()) - Date.parse(startedAt),
      attempts: error instanceof HttpError ? error.attempts : 1,
      etag: null,
      lastModified: null,
      contentHash: null,
      bytes: null,
      notModified: false,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/**
 * Record a collector failure in the right health bucket: refused by policy, failed to fetch,
 * or fetched but not parseable (the document structure is not what the adapter expects).
 */
export function recordFailure(result: CollectionResult, error: unknown): void {
  const message = errorMessage(error);
  result.status = 'failed';
  result.error = message;
  if (error instanceof HttpError) {
    if (error.policy) result.signals.blocked.push(message);
    else result.signals.fetchErrors.push(message);
  } else {
    result.signals.parseErrors.push(message);
  }
}

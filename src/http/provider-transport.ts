import type { FetchLike } from '../llm/openai.ts';
import { RequestNotSentError } from '../llm/types.ts';
import { assertAllowedUrl, assertPublicResolution, type HostResolver } from './url-policy.ts';

/**
 * The only outbound path for model-provider requests: exactly one configured HTTPS endpoint,
 * public-address check, no redirects, no retries. A policy refusal throws before anything is sent.
 */
export function createProviderFetch(endpoint: string, resolver: HostResolver | null): FetchLike {
  const allowed = new URL(endpoint);
  if (allowed.protocol !== 'https:') throw new Error('provider endpoint must use https');
  return async (url, init) => {
    try {
      const target = assertAllowedUrl(url, [allowed.hostname]);
      if (target.href !== allowed.href) throw new Error(`provider request to unexpected URL ${target.origin}${target.pathname}`);
      if (resolver !== null) await assertPublicResolution(target.hostname, resolver);
    } catch (error) {
      throw new RequestNotSentError(error instanceof Error ? error.message : 'refused');
    }
    return fetch(allowed.href, init);
  };
}

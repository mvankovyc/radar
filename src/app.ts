import type { AppConfig } from './config/load.ts';
import { HttpClient, nodeTransport, systemResolver, type Transport } from './http/client.ts';
import { RateLimiter } from './http/rate-limit.ts';
import type { HostResolver } from './http/url-policy.ts';
import type { Logger } from './observability/logger.ts';
import { realSleep, type Clock, type Sleep } from './util/time.ts';

export const USER_AGENT = 'ai-engineering-radar/0.1 (personal research tool; low-volume)';

export function createHttpClient(opts: {
  config: AppConfig;
  logger: Logger;
  clock: Clock;
  transport?: Transport;
  resolver?: HostResolver | null;
  sleep?: Sleep;
  random?: () => number;
}): HttpClient {
  const now = (): number => opts.clock.now().getTime();
  const sleep = opts.sleep ?? realSleep;
  const { collection } = opts.config.settings;
  return new HttpClient({
    transport: opts.transport ?? nodeTransport,
    resolver: opts.resolver === undefined ? systemResolver : opts.resolver,
    rateLimiter: new RateLimiter(now, sleep),
    sleep,
    now,
    random: opts.random ?? Math.random,
    logger: opts.logger,
    maxRedirects: collection.maxRedirects,
    maxResponseBytes: collection.maxResponseBytes,
    retry: collection.retry,
    userAgent: USER_AGENT,
  });
}

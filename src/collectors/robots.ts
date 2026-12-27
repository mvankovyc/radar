import { HttpError } from '../http/client.ts';
import type { SourceConfig } from '../schemas/config.ts';
import { fetchLogged } from './fetch.ts';
import type { CollectionRequest, FetchLog } from './types.ts';

/** Product token matched against robots.txt User-agent lines (RFC 9309). */
export const ROBOTS_PRODUCT_TOKEN = 'ai-engineering-radar';

interface Rule {
  allow: boolean;
  pattern: string;
}

export interface RobotsRules {
  /** 'full' = no robots.txt (4xx): everything allowed. 'none' = unreachable (5xx/network): nothing allowed. */
  mode: 'rules' | 'full' | 'none';
  rules: Rule[];
}

export class RobotsBlockedError extends Error {
  override name = 'RobotsBlockedError';
}

/** Parse robots.txt and keep the group for our token, else the `*` group. */
export function parseRobots(text: string, token = ROBOTS_PRODUCT_TOKEN): RobotsRules {
  const groups: { agents: string[]; rules: Rule[] }[] = [];
  let current: { agents: string[]; rules: Rule[] } | null = null;
  let lastWasAgent = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    const match = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (match === null) continue;
    const key = (match[1] ?? '').toLowerCase();
    const value = (match[2] ?? '').trim();
    if (key === 'user-agent') {
      if (current === null || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (current === null) continue;
    if (key === 'allow' || key === 'disallow') {
      // An empty Disallow allows everything; it contributes no rule.
      if (value !== '') current.rules.push({ allow: key === 'allow', pattern: value });
    }
  }
  const mine = groups.filter((g) => g.agents.some((a) => a !== '*' && token.toLowerCase().includes(a)));
  const chosen = mine.length > 0 ? mine : groups.filter((g) => g.agents.includes('*'));
  return { mode: 'rules', rules: chosen.flatMap((g) => g.rules) };
}

function ruleMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const regex = new RegExp(`^${body.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}${anchored ? '$' : ''}`);
  return regex.test(path);
}

/** Longest matching rule wins; on a tie Allow wins (RFC 9309 §2.2.2). */
export function isAllowed(rules: RobotsRules, pathAndQuery: string): boolean {
  if (rules.mode === 'full') return true;
  if (rules.mode === 'none') return false;
  let best: Rule | null = null;
  for (const rule of rules.rules) {
    if (!ruleMatches(rule.pattern, pathAndQuery)) continue;
    if (best === null || rule.pattern.length > best.pattern.length || (rule.pattern.length === best.pattern.length && rule.allow)) best = rule;
  }
  return best === null || best.allow;
}

/** Per-collection-run cache of robots.txt rules by origin. */
export class RobotsCache {
  private readonly byOrigin = new Map<string, Promise<RobotsRules>>();
  private readonly request: CollectionRequest;
  private readonly fetches: FetchLog[];
  private readonly signal: AbortSignal;

  constructor(request: CollectionRequest, fetches: FetchLog[], signal: AbortSignal) {
    this.request = request;
    this.fetches = fetches;
    this.signal = signal;
  }

  private load(origin: string): Promise<RobotsRules> {
    let pending = this.byOrigin.get(origin);
    if (pending === undefined) {
      pending = (async (): Promise<RobotsRules> => {
        try {
          const response = await fetchLogged(this.request, `${origin}/robots.txt`, { accept: 'text/plain', conditional: false }, this.fetches, this.signal);
          return response.kind === 'ok' ? parseRobots(response.body) : { mode: 'full', rules: [] };
        } catch (error) {
          // RFC 9309: 4xx = no restrictions; unreachable (5xx/network) = assume complete disallow.
          if (error instanceof HttpError && error.statusCode !== null && error.statusCode >= 400 && error.statusCode < 500) return { mode: 'full', rules: [] };
          return { mode: 'none', rules: [] };
        }
      })();
      this.byOrigin.set(origin, pending);
    }
    return pending;
  }

  /** Throws RobotsBlockedError when robots.txt does not allow the URL. */
  async assertAllowed(url: string, source: SourceConfig): Promise<void> {
    const parsed = new URL(url);
    if (!source.approvedHosts.includes(parsed.hostname)) return; // the HTTP layer refuses it anyway
    const rules = await this.load(parsed.origin);
    if (!isAllowed(rules, parsed.pathname + parsed.search)) {
      throw new RobotsBlockedError(rules.mode === 'none' ? `robots.txt unreachable for ${parsed.origin}; treating as disallowed` : `robots.txt disallows ${parsed.pathname}`);
    }
  }
}

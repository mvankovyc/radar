import type { Sleep } from '../util/time.ts';

/** Counting semaphore for bounded concurrency. */
export class Semaphore {
  private active = 0;
  private readonly waiters: (() => void)[] = [];
  private readonly limit: number;

  constructor(limit: number) {
    if (limit < 1) throw new Error('semaphore limit must be >= 1');
    this.limit = limit;
  }

  async use<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active++;
    try {
      return await task();
    } finally {
      this.active--;
      this.waiters.shift()?.();
    }
  }
}

interface GroupState {
  semaphore: Semaphore;
  nextAllowedAt: number;
  minIntervalMs: number;
}

/**
 * Per-provider request pacing: a group (e.g. "arxiv") allows at most `maxConcurrent`
 * in-flight requests and spaces request starts by `minIntervalMs`. Retry-After pushes the
 * group's next slot forward for every source in the group.
 */
export class RateLimiter {
  private readonly groups = new Map<string, GroupState>();
  private readonly now: () => number;
  private readonly sleep: Sleep;

  constructor(now: () => number, sleep: Sleep) {
    this.now = now;
    this.sleep = sleep;
  }

  private group(id: string, minIntervalMs: number, maxConcurrent: number): GroupState {
    let state = this.groups.get(id);
    if (state === undefined) {
      state = { semaphore: new Semaphore(maxConcurrent), nextAllowedAt: 0, minIntervalMs };
      this.groups.set(id, state);
    }
    // Sources in one group may declare different intervals; the strictest wins.
    state.minIntervalMs = Math.max(state.minIntervalMs, minIntervalMs);
    return state;
  }

  async schedule<T>(
    limit: { group: string; minIntervalMs: number; maxConcurrent: number },
    task: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const state = this.group(limit.group, limit.minIntervalMs, limit.maxConcurrent);
    return state.semaphore.use(async () => {
      const wait = state.nextAllowedAt - this.now();
      // Reserve the slot before sleeping so concurrent callers queue behind it.
      state.nextAllowedAt = Math.max(state.nextAllowedAt, this.now()) + state.minIntervalMs;
      if (wait > 0) await this.sleep(wait, signal);
      return task();
    });
  }

  deferGroup(group: string, delayMs: number): void {
    const state = this.groups.get(group);
    if (state !== undefined) state.nextAllowedAt = Math.max(state.nextAllowedAt, this.now() + delayMs);
  }
}

const MAX_RATE_BUCKETS = 4096;
const WINDOW_MS = 60_000;

/** Whether one more request for `key` fits its limit. A refused request is not counted. */
export type RateLimiter = (key: string) => boolean | Promise<boolean>;

/**
 * Decides across every process that shares it, for a named scope. `HTTP_WORKERS` above 1 supplies
 * one, so the limit holds for the whole cluster and not once per worker.
 */
export type SharedRateLimit = (
  scope: string,
  key: string,
  limitPerMinute: number,
) => Promise<boolean>;

/** A sliding 60 second window per key, held in this process. */
export function createRateLimiter(
  limitPerMinute: number,
  now: () => number = Date.now,
): (key: string) => boolean {
  const buckets = new Map<string, number[]>();
  return (key) => {
    const time = now();
    const cutoff = time - WINDOW_MS;
    const recent = (buckets.get(key) ?? []).filter((ts) => ts > cutoff);
    if (!buckets.has(key) && buckets.size >= MAX_RATE_BUCKETS) {
      for (const [k, timestamps] of buckets) {
        if (timestamps.every((ts) => ts <= cutoff)) buckets.delete(k);
      }
      if (buckets.size >= MAX_RATE_BUCKETS) {
        const oldest = buckets.keys().next().value;
        if (oldest !== undefined) buckets.delete(oldest);
      }
    }
    const allowed = recent.length < limitPerMinute;
    if (allowed) recent.push(time);
    buckets.delete(key);
    buckets.set(key, recent);
    return allowed;
  };
}

/** The limiter a public write handler uses: the shared one when given, else one in this process. */
export function rateLimiterFor(
  scope: string,
  limitPerMinute: number,
  shared: SharedRateLimit | undefined,
  now?: () => number,
): RateLimiter {
  return shared
    ? (key) => shared(scope, key, limitPerMinute)
    : createRateLimiter(limitPerMinute, now);
}

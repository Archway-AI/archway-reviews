const MAX_RATE_BUCKETS = 4096;
const MAX_COUNTER_BUCKETS = 16_384;
const WINDOW_MS = 60_000;
const WINDOW_SEC = 60;

/** Whether one more request for `key` fits its limit. A refused request is not counted. */
export type RateLimiter = (key: string) => boolean | Promise<boolean>;

export interface RateLimitResult {
  readonly allowed: boolean;
  /** Whole seconds after which a retry fits, from 1 to 61. 0 when `allowed`. */
  readonly retryAfterSec: number;
}

export type DetailedRateLimiter = (key: string) => RateLimitResult | Promise<RateLimitResult>;

/**
 * How a limit counts. `exact` keeps every timestamp of the last 60 seconds, which suits a small
 * write limit. `counter` keeps three numbers per key, which suits a read limit in the hundreds.
 */
export type RateWindow = "exact" | "counter";

/**
 * Decides across every process that shares it, for a named scope. `HTTP_WORKERS` above 1 supplies
 * one, so the limit holds for the whole cluster and not once per worker.
 */
export interface SharedRateLimit {
  (
    scope: string,
    key: string,
    limitPerMinute: number,
    window?: RateWindow,
  ): Promise<RateLimitResult>;
  /** Counts one request against every check, or against none when any check refuses it. */
  checkAll(checks: readonly RateCheck[]): Promise<RateLimitResult>;
}

/** One key's budget in a named scope. */
export interface RateCheck {
  readonly scope: string;
  readonly key: string;
  readonly limitPerMinute: number;
  readonly window: RateWindow;
}

const ALLOWED: RateLimitResult = { allowed: true, retryAfterSec: 0 };

/** A window's answer for one key. `admit` counts the request; nothing is counted until it runs. */
interface RateAdmission {
  readonly result: RateLimitResult;
  readonly admit: () => void;
}

type RateWindowCounter = (key: string) => RateAdmission;

function noop(): void {}

const UNLIMITED: RateAdmission = { result: ALLOWED, admit: noop };

/**
 * Counts the request in every window only when every window allows it. A refusal names the
 * longest wait among the windows that refused.
 */
function admitAll(admissions: readonly RateAdmission[]): RateLimitResult {
  const refusals = admissions.filter(({ result }) => !result.allowed);
  if (refusals.length > 0) {
    return {
      allowed: false,
      retryAfterSec: Math.max(...refusals.map(({ result }) => result.retryAfterSec)),
    };
  }
  for (const { admit } of admissions) admit();
  return ALLOWED;
}

function admitOne(counter: RateWindowCounter): (key: string) => RateLimitResult {
  return (key) => admitAll([counter(key)]);
}

/** Head entries one admission inspects. Bounds eviction work however full the map is. */
const EVICTION_PROBES = 4;

function exactWindowCounter(limitPerMinute: number, now: () => number): RateWindowCounter {
  // Insertion order is oldest last admission first: only `admit` writes, and it re-inserts its key.
  const buckets = new Map<string, number[]>();

  function makeRoom(cutoff: number): void {
    const heads = buckets.entries();
    for (let probe = 0; probe < EVICTION_PROBES; probe++) {
      const head = heads.next();
      if (head.done) return;
      const [key, timestamps] = head.value;
      if ((timestamps[timestamps.length - 1] ?? -Infinity) > cutoff) break;
      buckets.delete(key);
    }
    if (buckets.size >= MAX_RATE_BUCKETS) {
      const oldest = buckets.keys().next().value;
      if (oldest !== undefined) buckets.delete(oldest);
    }
  }

  return (key) => {
    const time = now();
    const cutoff = time - WINDOW_MS;
    const recent = (buckets.get(key) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= limitPerMinute) {
      return { result: { allowed: false, retryAfterSec: WINDOW_SEC }, admit: noop };
    }
    return {
      result: ALLOWED,
      admit: () => {
        if (buckets.has(key)) buckets.delete(key);
        else if (buckets.size >= MAX_RATE_BUCKETS) makeRoom(cutoff);
        recent.push(time);
        buckets.set(key, recent);
      },
    };
  };
}

/** A sliding 60 second window per key, held in this process. */
export function createRateLimiter(
  limitPerMinute: number,
  now: () => number = Date.now,
): (key: string) => boolean {
  const decide = admitOne(exactWindowCounter(limitPerMinute, now));
  return (key) => decide(key).allowed;
}

interface CounterBucket {
  windowIdx: number;
  prevCount: number;
  currCount: number;
}

/**
 * An approximate sliding 60 second window per key in constant time and memory. It counts the
 * current clock minute and weighs the minute before by the share of it that still lies inside the
 * window, so a burst at the end of one minute cannot be repeated at the start of the next. It
 * looks at two clock minutes and assumes the earlier one was spread evenly.
 *
 * All arithmetic is in whole milliseconds. A caller that is refused and then waits
 * `retryAfterSec` seconds is let in, at every offset in the minute. The clock never runs
 * backwards here: a reading earlier than the last one counts as the last one, so a clock step
 * cannot wipe a refusal. A limit of 0 or less allows everything. `maxBuckets` bounds the keys
 * held: the least recently counted go first.
 */
export function createSlidingWindowCounterLimiter(
  limitPerMinute: number,
  now: () => number = Date.now,
  maxBuckets = MAX_COUNTER_BUCKETS,
): (key: string) => RateLimitResult {
  return admitOne(slidingWindowCounter(limitPerMinute, now, maxBuckets));
}

function slidingWindowCounter(
  limitPerMinute: number,
  now: () => number,
  maxBuckets = MAX_COUNTER_BUCKETS,
): RateWindowCounter {
  if (limitPerMinute <= 0) return () => UNLIMITED;
  // Insertion order is oldest counted window first: `admit` re-inserts its key, and a check
  // re-inserts only a key already counted in the current window.
  const buckets = new Map<string, CounterBucket>();
  let lastTime = 0;

  function makeRoom(windowIdx: number): void {
    const heads = buckets.entries();
    for (let probe = 0; probe < EVICTION_PROBES; probe++) {
      const head = heads.next();
      if (head.done) return;
      const [key, bucket] = head.value;
      if (bucket.windowIdx >= windowIdx - 1) break;
      buckets.delete(key);
    }
    if (buckets.size < maxBuckets) return;
    const oldest = buckets.keys().next().value;
    if (oldest !== undefined) buckets.delete(oldest);
  }

  return (key) => {
    const time = Math.max(now(), lastTime);
    lastTime = time;
    const windowIdx = Math.floor(time / WINDOW_MS);
    const remainingMs = WINDOW_MS - (time - windowIdx * WINDOW_MS);
    const bucket = buckets.get(key);
    let prevCount = 0;
    let currCount = 0;
    if (bucket?.windowIdx === windowIdx) {
      ({ prevCount, currCount } = bucket);
      buckets.delete(key);
      buckets.set(key, bucket);
    } else if (bucket?.windowIdx === windowIdx - 1) {
      prevCount = bucket.currCount;
    }
    const room = (limitPerMinute - currCount) * WINDOW_MS;
    const weighed = prevCount * remainingMs;
    if (weighed < room) {
      return {
        result: ALLOWED,
        admit: () => {
          const live = buckets.get(key);
          if (live) buckets.delete(key);
          else if (buckets.size >= maxBuckets) makeRoom(windowIdx);
          buckets.set(
            key,
            live?.windowIdx === windowIdx
              ? { ...live, currCount: live.currCount + 1 }
              : { windowIdx, prevCount, currCount: 1 },
          );
        },
      };
    }
    // A full minute opens one millisecond into the next: at its first millisecond this minute
    // still weighs in full. Otherwise the minute before must lose `weighed - room` of weight,
    // at `prevCount` per millisecond. prevCount is above 0 here, or there would be room.
    const waitMs = room <= 0 ? remainingMs + 1 : Math.floor((weighed - room) / prevCount) + 1;
    return {
      result: { allowed: false, retryAfterSec: Math.ceil(waitMs / 1000) },
      admit: noop,
    };
  };
}

function windowCounter(
  window: RateWindow,
  limitPerMinute: number,
  now: () => number = Date.now,
): RateWindowCounter {
  return window === "counter"
    ? slidingWindowCounter(limitPerMinute, now)
    : exactWindowCounter(limitPerMinute, now);
}

/** The limiter for one scope. An `exact` refusal names the whole window. */
export function createWindowLimiter(
  window: RateWindow,
  limitPerMinute: number,
  now?: () => number,
): (key: string) => RateLimitResult {
  return admitOne(windowCounter(window, limitPerMinute, now));
}

/**
 * Every scope's windows in one place, as a cluster primary holds them. A list of checks is
 * decided together: all are counted or none are.
 */
export function createRateWindows(
  now?: () => number,
): (checks: readonly RateCheck[]) => RateLimitResult {
  const counters = new Map<string, RateWindowCounter>();
  return (checks) =>
    admitAll(
      checks.map(({ scope, key, limitPerMinute, window }) => {
        const name = `${scope}\n${limitPerMinute}\n${window}`;
        let counter = counters.get(name);
        if (!counter) {
          counter = windowCounter(window, limitPerMinute, now);
          counters.set(name, counter);
        }
        return counter(key);
      }),
    );
}

/** The limiter a public write handler uses: the shared one when given, else one in this process. */
export function rateLimiterFor(
  scope: string,
  limitPerMinute: number,
  shared: SharedRateLimit | undefined,
  now?: () => number,
): RateLimiter {
  return shared
    ? async (key) => (await shared(scope, key, limitPerMinute, "exact")).allowed
    : createRateLimiter(limitPerMinute, now);
}

/**
 * The client address `server.ts` resolved from the socket and `TRUST_PROXY_HOPS`. It overwrites
 * `x-forwarded-for` and drops `cf-connecting-ip`, so a caller cannot choose this value.
 */
export function clientIpFromRequest(request: Request): string {
  return (
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("cf-connecting-ip")?.trim() ||
    "unknown"
  );
}

const RATE_LIMITED = JSON.stringify({ error: "rate_limited" });

export function rateLimitedResponse(retryAfterSec: number): Response {
  return new Response(RATE_LIMITED, {
    status: 429,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": String(retryAfterSec),
      "x-content-type-options": "nosniff",
    },
  });
}

/** The 429 for a request whose client address is over its limit, else null. */
export type RequestRateGate = (request: Request) => Promise<Response | null>;

/**
 * A per-key budget for one scope: the shared one when given, else one in this process. A limit of
 * 0 or less gives no limiter, so a disabled limit costs a request nothing.
 */
export function keyedRateLimiter(
  scope: string,
  limitPerMinute: number,
  shared: SharedRateLimit | undefined,
  now?: () => number,
): DetailedRateLimiter | undefined {
  if (limitPerMinute <= 0) return undefined;
  return shared
    ? (key) => shared(scope, key, limitPerMinute, "counter")
    : createSlidingWindowCounterLimiter(limitPerMinute, now);
}

export interface RateBudget {
  readonly scope: string;
  readonly limitPerMinute: number;
}

/**
 * One request counted against several budgets at once: key `i` goes to budget `i`, and every
 * budget is charged or none is. A budget with a limit of 0 or less is left out. With none left
 * there is no limiter.
 */
export function keyedRateLimiterAll(
  budgets: readonly RateBudget[],
  shared: SharedRateLimit | undefined,
  now?: () => number,
): ((keys: readonly string[]) => RateLimitResult | Promise<RateLimitResult>) | undefined {
  if (!budgets.some((budget) => budget.limitPerMinute > 0)) return undefined;
  const checksFor = (keys: readonly string[]): RateCheck[] => {
    if (keys.length !== budgets.length) throw new Error("Each rate budget needs one key");
    return budgets.flatMap(({ scope, limitPerMinute }, index) =>
      limitPerMinute > 0
        ? [{ scope, key: keys[index] as string, limitPerMinute, window: "counter" as const }]
        : [],
    );
  };
  if (shared) return (keys) => shared.checkAll(checksFor(keys));
  const decide = createRateWindows(now);
  return (keys) => decide(checksFor(keys));
}

const RATE_LIMITER_UNAVAILABLE = JSON.stringify({ error: "service_unavailable" });

function rateLimiterUnavailableResponse(): Response {
  return new Response(RATE_LIMITER_UNAVAILABLE, {
    status: 503,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": "1",
      "x-content-type-options": "nosniff",
    },
  });
}

function clientIpRateGate(
  scope: string,
  limitPerMinute: number,
  shared: SharedRateLimit | undefined,
  now?: () => number,
): RequestRateGate | undefined {
  const limit = keyedRateLimiter(scope, limitPerMinute, shared, now);
  if (!limit) return undefined;
  return async (request) => {
    try {
      const result = await limit(clientIpFromRequest(request));
      return result.allowed ? null : rateLimitedResponse(result.retryAfterSec);
    } catch {
      return rateLimiterUnavailableResponse();
    }
  };
}

/**
 * One per-IP budget for every public storefront read route. The key is the address alone, so a
 * caller cannot widen its budget by spraying public keys.
 */
export function publicReadRateGate(
  limitPerMinute: number,
  shared: SharedRateLimit | undefined,
  now?: () => number,
): RequestRateGate | undefined {
  return clientIpRateGate("public-reads", limitPerMinute, shared, now);
}

/**
 * One per-IP budget for the unauthenticated token, feed, unsubscribe, checkout and host sign-in
 * routes. The key is the address alone.
 */
export function publicEndpointRateGate(
  family: string,
  limitPerMinute: number,
  shared: SharedRateLimit | undefined,
  now?: () => number,
): RequestRateGate | undefined {
  return clientIpRateGate(`public-endpoints:${family}`, limitPerMinute, shared, now);
}

/**
 * A strict per-IP budget for one public write route, counted before the request is read. A limit
 * of 0 or less gives no limiter.
 */
export function publicWriteIpLimiter(
  scope: string,
  limitPerMinute: number,
  shared: SharedRateLimit | undefined,
  now?: () => number,
): RateLimiter | undefined {
  return limitPerMinute > 0 ? rateLimiterFor(scope, limitPerMinute, shared, now) : undefined;
}

/** One per-IP budget for every admin and MCP request, checked before authentication. */
export function adminRequestRateGate(
  limitPerMinute: number,
  shared: SharedRateLimit | undefined,
  now?: () => number,
): RequestRateGate | undefined {
  return clientIpRateGate("admin-requests", limitPerMinute, shared, now);
}

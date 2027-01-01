// Collection-page rating hydration. Every star badge that needs a rating asks this batcher; the
// requests made in one task are merged into one `ratings-batch` call per shop, so a 48-product
// grid makes one HTTP request instead of 48.

import type { StorefrontApi } from "./api.ts";
import type { RatingBadge } from "./types.ts";

/** Largest id list sent in one call. Bigger grids split into ceil(n / MAX) calls. */
export const MAX_BATCH = 100;

interface Pending {
  readonly api: StorefrontApi;
  readonly waiters: Map<string, ((badge: RatingBadge | null) => void)[]>;
}

const queues = new Map<string, Pending>();

async function flush(key: string): Promise<void> {
  const pending = queues.get(key);
  queues.delete(key);
  if (!pending) return;
  const ids = [...pending.waiters.keys()];
  for (let start = 0; start < ids.length; start += MAX_BATCH) {
    const chunk = ids.slice(start, start + MAX_BATCH);
    let ratings = new Map<string, RatingBadge>();
    try {
      ratings = await pending.api.ratingsBatch(chunk);
    } catch {
      // A failed batch leaves the SSR fallback in place; it never throws into the page.
    }
    for (const id of chunk) {
      for (const resolve of pending.waiters.get(id) ?? []) resolve(ratings.get(id) ?? null);
    }
  }
}

/** Resolves to the product's rating, or null when the API has none or the call failed. */
export function requestRating(api: StorefrontApi, productId: string): Promise<RatingBadge | null> {
  const key = `${api.config.apiOrigin}\n${api.config.publicKey}`;
  let pending = queues.get(key);
  if (!pending) {
    pending = { api, waiters: new Map() };
    queues.set(key, pending);
    // A macrotask, not a microtask: the parser may still be creating badges further down the grid.
    setTimeout(() => void flush(key), 0);
  }
  const waiters = pending.waiters.get(productId) ?? [];
  pending.waiters.set(productId, waiters);
  return new Promise((resolve) => waiters.push(resolve));
}

/**
 * Best-effort forwarding of canonical `archway.event.v1` events to `ARCHWAY_PIXEL_INGEST_URL`.
 * `forward` only queues: the network runs later, a bounded number of requests at a time, so a
 * slow or failing ingest can delay no caller. A full queue drops the event.
 */
import type { ArchwayCanonicalEvent } from "../domain/attribution.ts";
import {
  createPinnedHttpsTransport,
  defaultResolveHostIps,
  selectPinnedIps,
  type PinnedHttpsTransport,
} from "./pinned-https.ts";

/** Shadow mode logs the first drop, then once per this many drops. */
const SHADOW_LOG_EVERY = 1000;

/** Events sent in one request at most. The body is `{ "events": [...] }`. */
const MAX_EVENTS_PER_REQUEST = 50;

export interface PixelForwarderDeps {
  readonly url: string;
  /** `REVIEWS_SHADOW_MODE`: nothing is sent, every event counts as dropped. */
  readonly shadowMode: boolean;
  readonly transport?: PinnedHttpsTransport;
  readonly resolveHostIps?: (hostname: string) => Promise<readonly string[]>;
  readonly timeoutMs?: number;
  readonly maxQueue?: number;
  readonly concurrency?: number;
  /** One line per problem. It names the event and the outcome, never ids or payloads. */
  readonly log?: (line: string) => void;
}

export interface PixelForwarderStats {
  /** Events the ingest accepted with a 2xx answer. */
  readonly sent: number;
  /** Events never sent: shadow mode or a full queue. */
  readonly dropped: number;
  /** Events sent or tried that failed: refused address, DNS error, timeout or non-2xx. */
  readonly failed: number;
}

export interface PixelForwarder {
  /** Queues `event`. Never throws and never waits on the network. */
  forward(event: ArchwayCanonicalEvent): void;
  /** Resolves when the queue is empty and no request is in flight. */
  drain(): Promise<void>;
  stats(): PixelForwarderStats;
}

export function createPixelForwarder(deps: PixelForwarderDeps): PixelForwarder {
  const url = new URL(deps.url);
  if (url.protocol !== "https:") throw new Error("pixel_ingest_url_must_be_https");
  const transport = deps.transport ?? createPinnedHttpsTransport();
  const resolveHostIps = deps.resolveHostIps ?? defaultResolveHostIps;
  const timeoutMs = deps.timeoutMs ?? 2000;
  const maxQueue = deps.maxQueue ?? 500;
  const concurrency = deps.concurrency ?? 2;
  const log = deps.log ?? (() => {});
  const hostname = url.hostname.replace(/^\[|\]$/g, "");

  const queue: ArchwayCanonicalEvent[] = [];
  let inFlight = 0;
  let sent = 0;
  let dropped = 0;
  let shadowDropped = 0;
  let failed = 0;
  let idleWaiters: (() => void)[] = [];

  function settleIfIdle(): void {
    if (queue.length > 0 || inFlight > 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  async function send(batch: readonly ArchwayCanonicalEvent[]): Promise<void> {
    const pinnedIps = selectPinnedIps(await resolveHostIps(hostname));
    const pinnedIp = pinnedIps?.[0];
    if (!pinnedIps || pinnedIp === undefined) {
      failed += batch.length;
      log(`pixel forwarder refused a private or unresolved ingest address (${batch.length})`);
      return;
    }
    const { status } = await transport({
      url,
      pinnedIp,
      pinnedIps,
      headers: {
        "content-type": "application/json",
        "user-agent": "archway-reviews-pixel-forwarder",
      },
      body: JSON.stringify({ events: batch }),
      timeoutMs,
    });
    if (status >= 200 && status < 300) {
      sent += batch.length;
    } else {
      failed += batch.length;
      log(`pixel forwarder got HTTP ${status} (${batch.length})`);
    }
  }

  function pump(): void {
    while (inFlight < concurrency && queue.length > 0) {
      const batch = queue.splice(0, MAX_EVENTS_PER_REQUEST);
      inFlight++;
      send(batch)
        .catch(() => {
          failed += batch.length;
          log(`pixel forwarder request failed (${batch.length})`);
        })
        .finally(() => {
          inFlight--;
          pump();
          settleIfIdle();
        });
    }
  }

  return {
    forward(event) {
      try {
        if (deps.shadowMode) {
          dropped++;
          shadowDropped++;
          // The first drop, then one line per SHADOW_LOG_EVERY drops: a busy shop must not flood.
          if (shadowDropped % SHADOW_LOG_EVERY === 1) {
            log(`pixel forwarder shadow mode has dropped ${shadowDropped} events`);
          }
          return;
        }
        if (queue.length >= maxQueue) {
          dropped++;
          return;
        }
        queue.push(event);
        if (queue.length === 1) queueMicrotask(pump);
      } catch {
        dropped++;
      }
    },
    drain() {
      return new Promise((resolve) => {
        idleWaiters.push(resolve);
        settleIfIdle();
      });
    },
    stats: () => ({ sent, dropped, failed }),
  };
}

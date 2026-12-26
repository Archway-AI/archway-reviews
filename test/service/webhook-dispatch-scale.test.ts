import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  createBillingService,
  createMemoryBillingProvider,
  createOutboundWebhookService,
} from "../../src/service/webhooks-and-billing.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead } from "../support/world.ts";

const measure = process.env.REVIEWS_DISPATCH_BENCH === "1";

it("shares only concurrent lookups in a tenant batch and sends every event once", async () => {
  const w = await createWorld();
  const pool = await reviewsAppPool(w.pool, 4);
  try {
    const { id } = await w.tenant();
    const billing = createBillingService({
      pool: w.pool,
      clock: w.clock,
      provider: createMemoryBillingProvider(),
    });
    await billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "ACTIVE" });
    let resolutions = 0;
    const sent: string[] = [];
    const hooks = createOutboundWebhookService({
      pool,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(3) }, "k1"),
      clock: w.clock,
      resolveHostIps: async () => {
        resolutions++;
        return delay(5, ["93.184.216.34"]);
      },
      transportImpl: async ({ headers }) => {
        sent.push(headers["x-archway-event-id"]!);
        return { status: 202 };
      },
    });
    await hooks.createEndpoint(
      id,
      { url: "https://capture.example.com/events", topics: ["question.published"] },
      lead,
    );
    const elapsedMs: number[] = [];
    const lookups: number[] = [];
    let cpuMs = 0;
    let pgCalls = 0;
    for (let batch = 0; batch <= (measure ? 100 : 1); batch++) {
      const events = Array.from({ length: 8 }, (_, i) => ({
        eventId: "sample-" + batch + "-" + i,
        topic: "question.published",
        payload: {},
      }));
      const inserted = await withTenantTransaction(pool, id, (db) =>
        hooks.enqueueEventsInTx(db, id, events),
      );
      expect(inserted).toBe(events.length);
      const counter = batch === 0 ? vi.spyOn(pg.Client.prototype, "query") : undefined;
      sent.length = 0;
      resolutions = 0;
      const cpu = process.cpuUsage();
      const start = performance.now();
      try {
        const result = await hooks.dispatchDueDeliveries(id, { limit: 8 });
        const duration = performance.now() - start;
        const { user, system } = process.cpuUsage(cpu);
        if (counter) pgCalls = counter.mock.calls.length;
        else {
          elapsedMs.push(duration);
          cpuMs += (user + system) / 1000;
        }
        lookups.push(resolutions);
        expect(result).toEqual({ claimed: 8, delivered: 8, retried: 0, deadLettered: 0 });
      } finally {
        counter?.mockRestore();
      }
      expect(sent.toSorted()).toEqual(events.map((e) => e.eventId).toSorted());
    }
    if (measure) {
      const sorted = elapsedMs.toSorted((a, b) => a - b);
      console.info(
        JSON.stringify({
          batches: sorted.length,
          eventsPerBatch: 8,
          lookupsPerBatch: lookups.at(-1),
          pgCalls,
          p50Ms: sorted[49],
          p95Ms: sorted[94],
          p99Ms: sorted[98],
          eventsPerSecond: (sorted.length * 8 * 1000) / sorted.reduce((sum, n) => sum + n, 0),
          nodeCpuMs: cpuMs,
          nodePeakRssKiB: process.resourceUsage().maxRSS,
          elapsedMs,
        }),
      );
    }
    expect(new Set(lookups)).toEqual(new Set([1]));
  } finally {
    await pool.end();
    await w.close();
  }
}, 120000);

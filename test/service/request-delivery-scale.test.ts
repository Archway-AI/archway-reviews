import { CaptureMailProvider } from "@archwayai/sender-port";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead } from "../support/world.ts";

const measure = process.env.REVIEWS_REQUEST_BENCH === "1";

it.each(["shopify", "commerce"] as const)(
  "keeps one invitation and a fixed database call count as %s orders grow",
  async (host) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool, 1);
    try {
      const { id } = await w.core.createTenant({ host, shopKey: "requests.example.com" });
      const proposal = {
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        requestPolicy: {
          enabled: true,
          delayDays: 0,
          reminders: 0,
          senderName: "Example Shop",
          postalAddress: "1 Sample Road",
          senderAdapter: "capture",
        },
      };
      await w.core.applyProfile(id, proposal, await w.core.planProfile(id, proposal), lead);
      const capture = new CaptureMailProvider();
      const requests = createRequestService({
        pool,
        core: w.core,
        clock: w.clock,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
        mailProvider: capture,
        appBaseUrl: "https://localhost",
        senderHmacSecret: "S".repeat(32),
      });
      let sequence = 0;
      let baseline: number | undefined;
      for (const lines of [1, 7, 500]) {
        const items = Array.from({ length: lines }, (_, i) => ({
          lineItemId: "line-" + i,
          productId: "product-" + i,
          title: "Product " + i,
          imageUrl: null,
        }));
        const elapsedMs: number[] = [];
        let calls = 0;
        let nodeCpuMs = 0;
        for (let sample = 0; sample <= (measure ? 100 : 0); sample++) {
          const orderId = "order-" + ++sequence;
          const order = {
            orderId,
            customerId: "buyer-" + sequence,
            email: "buyer-" + sequence + "@example.com",
            hasMarketingConsent: true,
            isTestOrder: false,
            items,
          };
          // Count the untimed warm-up only. No query arguments are stored in the report.
          const counter = sample === 0 ? vi.spyOn(pg.Client.prototype, "query") : undefined;
          const cpu = process.cpuUsage();
          const start = performance.now();
          try {
            await requests.recordOrderCreated(id, order);
            await requests.handleFulfillmentDelivered(id, orderId);
            await requests.processDueJobs("request-bench", 1);
            if (counter) {
              calls = counter.mock.calls.length;
              baseline ??= calls;
              expect(calls).toBeGreaterThan(0);
              expect(calls).toEqual(baseline);
            } else {
              elapsedMs.push(performance.now() - start);
              const { user, system } = process.cpuUsage(cpu);
              nodeCpuMs += (user + system) / 1000;
            }
          } finally {
            counter?.mockRestore();
          }
          expect(capture.sent).toHaveLength(sequence);
          expect(capture.sent.at(-1)?.toEmail).toBe(order.email);
          const result = await w.pool.query(
            "select state, line_item_ids from request where tenant_id=$1 and order_id=$2",
            [id, orderId],
          );
          expect(result.rows).toEqual([
            {
              state: "sent",
              line_item_ids: items.slice(0, 7).map((i) => i.lineItemId),
            },
          ]);
        }
        if (process.env.REVIEWS_REQUEST_BENCH === "counts") {
          console.info(JSON.stringify({ host, lines, calls }));
        } else if (measure) {
          const sorted = elapsedMs.toSorted((a, b) => a - b);
          const totalMs = sorted.reduce((sum, ms) => sum + ms, 0);
          console.info(
            JSON.stringify({
              host,
              lines,
              calls,
              samples: sorted.length,
              p50Ms: sorted[49],
              p95Ms: sorted[94],
              p99Ms: sorted[98],
              sendsPerSecond: (sorted.length * 1000) / totalMs,
              nodeCpuMs,
              nodePeakRssKiB: process.resourceUsage().maxRSS,
              elapsedMs,
            }),
          );
        }
      }
    } finally {
      await pool.end();
      await w.close();
    }
  },
  120_000,
);

import { expect, it, vi } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  createRetailSyndicationDeliveryService,
  SYNDICATION_DISPATCH_LEASE_MS,
} from "../../src/service/retail-syndication-delivery.ts";
import { createSyndicationFeedService } from "../../src/service/syndication-feed.ts";
import { createBillingService } from "../../src/service/webhooks-and-billing.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, reviewInput } from "../support/world.ts";

it.each(["renewal", "success", "failure"] as const)(
  "discards a dispatch %s that waited on the delivery row past lease expiry",
  async (stage) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool, 2);
    try {
      const { id } = await w.tenant();
      const { reviewId } = await w.core.submitReview(id, reviewInput());
      await w.decide(id, reviewId, { action: "publish" }, lead, "publish");
      const billing = createBillingService({ pool, clock: w.clock });
      await billing.recordSubscriptionUpdate(id, { planTier: "scale", status: "active" });
      const common = { pool, clock: w.clock, getEntitlementsInTx: billing.entitlementsInTx };
      const sent: string[] = [];
      function worker(lockRow?: () => Promise<void>) {
        return createRetailSyndicationDeliveryService({
          ...common,
          keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
          getEntitlements: async (tenant) => (await billing.getSubscription(tenant)).entitlements,
          syndicationFeed: createSyndicationFeedService(common),
          async resolveHostIps() {
            if (stage === "renewal") await lockRow?.();
            return ["93.184.216.34"];
          },
          async transportImpl(request) {
            sent.push(request.body);
            if (stage !== "renewal") await lockRow?.();
            return { status: lockRow && stage === "failure" ? 503 : 200 };
          },
        });
      }

      const fresh = worker();
      const target = await fresh.upsertTarget(id, {
        partner: "powerreviews",
        channel: "retail_syndication",
        transport: "https_push",
        endpointUrl: "https://partner.example.org/reviews",
      });
      const { deliveryId } = await fresh.enqueueDelivery(id, target.id, { batchKey: "lock" });
      const expires = new Date(w.clock.now().getTime() + SYNDICATION_DISPATCH_LEASE_MS);
      const { pending } = await withTenantTransaction(pool, id, async (holder) => {
        let locked = false;
        const stale = worker(async () => {
          const { rowCount } = await holder.query(
            `select 1 from retail_syndication_delivery
             where tenant_id = $1 and id = $2 and next_attempt_at = $3 for update`,
            [id, deliveryId, expires],
          );
          if (rowCount !== 1) throw new Error("Missing claimed delivery");
          // An unchecked renewal would extend the lease beyond its original expiry.
          w.clock.advance(SYNDICATION_DISPATCH_LEASE_MS / 2);
          locked = true;
        });
        const receipt = stale.dispatchDueDeliveries(id).catch((error: unknown) => ({ error }));
        await vi.waitUntil(
          async () => {
            if (!locked) return false;
            const { rowCount } = await holder.query(
              `select 1 from pg_locks
               where not granted and pg_backend_pid() = any(pg_blocking_pids(pid)) limit 1`,
            );
            return rowCount === 1;
          },
          { timeout: 3000, interval: 10 },
        );
        w.clock.set(new Date(expires.getTime() + 1).toISOString());
        return { pending: receipt };
      });

      expect(await pending).toEqual({ claimed: 1, delivered: 0, retried: 0, deadLettered: 0 });
      expect(sent).toHaveLength(stage === "renewal" ? 0 : 1);
      expect(await fresh.listDeliveries(id)).toMatchObject([
        {
          id: deliveryId,
          status: "pending",
          attempts: 0,
          nextAttemptAt: expires,
          lastHttpStatus: null,
          lastError: null,
          deliveredAt: null,
        },
      ]);
      expect(await fresh.dispatchDueDeliveries(id)).toMatchObject({ claimed: 1, delivered: 1 });
      expect(sent).toHaveLength(stage === "renewal" ? 1 : 2);
      expect(sent.at(-1)).toContain(reviewId);
      expect(await fresh.listDeliveries(id)).toMatchObject([
        { id: deliveryId, status: "delivered", attempts: 1, lastHttpStatus: 200 },
      ]);
    } finally {
      await pool.end();
      await w.close();
    }
  },
);

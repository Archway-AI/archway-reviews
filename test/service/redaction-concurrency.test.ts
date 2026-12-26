import { randomUUID } from "node:crypto";
import { Secret, createFetchRouter, shopifyHost } from "@archwayai/host-kit";
import { signedWebhook } from "@archwayai/host-kit/testing";
import { CaptureMailProvider } from "@archwayai/sender-port";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mintCollectionLinkToken } from "../../src/domain/collection-link.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import {
  createHostWebhookBridge,
  type HostWebhookBridgeDeps,
} from "../../src/service/host-bridge.ts";
import { createRequestService, type OrderCreatedInput } from "../../src/service/requests.ts";
import type { ReviewCore } from "../../src/service/review-core.ts";
import {
  createBillingService,
  createMemoryBillingProvider,
  createOutboundWebhookService,
} from "../../src/service/webhooks-and-billing.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createWorld, lead, MINUTE, reviewInput, type World } from "../support/world.ts";
import { webhookLedgers } from "../support/webhook-ledgers.ts";

const SHOPIFY_SECRET = "shpss_test_webhook_secret_32bytes";
const SUBMIT_INPUT = { productId: "prod-1", rating: 5, body: "Exactly as pictured." };

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

async function count(pool: pg.Pool, sql: string, params: readonly unknown[]): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(sql, [...params]);
  return rows[0]?.n ?? 0;
}

async function waitForLockWaiter(pool: pg.Pool): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt++) {
    const waiting = await count(
      pool,
      `select count(*)::int as n from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`,
      [],
    );
    if (waiting > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("no backend ever waited on a lock");
}

function orderInput(
  orderId: string,
  overrides: Partial<OrderCreatedInput> = {},
): OrderCreatedInput {
  return {
    orderId,
    customerId: `cust-${orderId}`,
    email: `${orderId}@example.com`,
    displayName: "Pat",
    hasMarketingConsent: true,
    isTestOrder: false,
    items: [{ lineItemId: `li-${orderId}`, productId: "prod-1", title: "Mug", imageUrl: null }],
    ...overrides,
  };
}

function customerRedact(shop: string, customerId: number, email: string, webhookId: string) {
  return signedWebhook({
    secret: SHOPIFY_SECRET,
    topic: "customers/redact",
    shopDomain: shop,
    webhookId,
    body: {
      shop_id: 1,
      shop_domain: shop,
      customer: { id: customerId, email },
      orders_to_redact: [],
    },
  });
}

describe("redaction and signed-link submits under concurrency", () => {
  let w: World;
  let requests: ReturnType<typeof createRequestService>;
  let collection: ReturnType<typeof createCollectionService>;
  let hooks: ReturnType<typeof createOutboundWebhookService>;
  let billing: ReturnType<typeof createBillingService>;

  beforeAll(async () => {
    w = await createWorld();
    requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: new CaptureMailProvider(),
      senderHmacSecret: "concurrency-sender-secret-32byte",
      appBaseUrl: "https://reviews.example.com",
    });
    collection = createCollectionService({ pool: w.pool, clock: w.clock, keyring, core: w.core });
    hooks = createOutboundWebhookService({
      pool: w.pool,
      keyring,
      clock: w.clock,
      resolveHostIps: async () => ["93.184.216.34"],
      transportImpl: async () => ({ status: 200 }),
    });
    billing = createBillingService({
      pool: w.pool,
      clock: w.clock,
      provider: createMemoryBillingProvider(),
    });
  });
  afterAll(() => w.close());

  function linkFor(tenantId: string, orderId: string, customerId = `cust-${orderId}`): string {
    return mintCollectionLinkToken(
      keyring,
      {
        tenantId,
        requestId: randomUUID(),
        orderId,
        boundIdentity: { customerId, emailHmac: null },
      },
      Math.floor(w.clock.now().getTime() / 1000),
    );
  }

  async function liveOrderLink(
    tenantId: string,
    orderId: string,
    overrides: Partial<OrderCreatedInput> = {},
  ): Promise<string> {
    const input = orderInput(orderId, overrides);
    await requests.recordOrderCreated(tenantId, input);
    return linkFor(tenantId, orderId, input.customerId ?? `cust-${orderId}`);
  }

  const liveOrderReviews = (tenantId: string, orderId: string) =>
    count(
      w.pool,
      `select count(*)::int as n from review
       where tenant_id = $1 and order_id = $2 and state <> 'erased'`,
      [tenantId, orderId],
    );

  const revisions = (reviewId: string) =>
    count(w.pool, "select count(*)::int as n from review_revision where review_id = $1", [
      reviewId,
    ]);

  const attributedOrders = async (tenantId: string) => {
    const { rows } = await w.pool.query<{ orderId: string }>(
      `select order_id as "orderId" from checkout_cro_order_attribution
       where tenant_id = $1 order by order_id`,
      [tenantId],
    );
    return rows.map((row) => row.orderId);
  };

  const deliveryPayloads = async (tenantId: string) => {
    const { rows } = await w.pool.query<{ payload: Record<string, unknown> }>(
      `select payload_json as payload from outbound_webhook_delivery
       where tenant_id = $1 order by event_id`,
      [tenantId],
    );
    return rows.map((row) => row.payload);
  };

  async function attribute(tenantId: string, orderId: string): Promise<void> {
    await withTenantTransaction(w.pool, tenantId, (db) =>
      db.query(
        `insert into checkout_cro_order_attribution
           (tenant_id, order_id, cart_token, experiment_id, variant_key, order_total_cents,
            currency_code, attributed_at)
         values ($1, $2, $3, 'exp_checkout_reviews_banner_v1', 'rating_plus_trust_grid', 2500,
                 'USD', $4)`,
        [tenantId, orderId, `cart-${orderId}`, w.clock.now()],
      ),
    );
  }

  async function webhookEndpoint(tenantId: string): Promise<void> {
    await billing.recordSubscriptionUpdate(tenantId, { planTier: "growth", status: "ACTIVE" });
    await hooks.createEndpoint(
      tenantId,
      { url: "https://hooks.example.com/archway", topics: ["review.submitted"] },
      lead,
    );
  }

  async function orderEvent(tenantId: string, orderId: string): Promise<void> {
    await hooks.enqueueEvent(tenantId, {
      eventId: `ev-${orderId}`,
      topic: "review.submitted",
      payload: { orderId },
    });
  }

  function bridgeFor(overrides: Partial<HostWebhookBridgeDeps> = {}) {
    return createHostWebhookBridge({
      host: shopifyHost({
        clientId: "client-id-concurrency",
        clientSecret: new Secret(SHOPIFY_SECRET),
        scopes: ["read_orders", "read_customers"],
        appOrigin: "https://reviews.example.com",
        router: createFetchRouter(),
      }),
      pool: w.pool,
      core: w.core,
      requests,
      cro: createCheckoutCroService({
        pool: w.pool,
        clock: w.clock,
        core: w.core,
        tenantSecret: () => "cro-secret-concurrency",
      }),
      custody: { get: async () => undefined },
      clock: w.clock,
      ...webhookLedgers(w),
      ...overrides,
    });
  }

  async function holdOrderUpdate<T>(
    sql: string,
    params: readonly unknown[],
    run: () => Promise<T>,
  ): Promise<PromiseSettledResult<T>> {
    const holder = await w.pool.connect();
    try {
      await holder.query("begin");
      await holder.query(sql, [...params]);
      const pending = run().then(
        (value): PromiseSettledResult<T> => ({ status: "fulfilled", value }),
        (reason: unknown): PromiseSettledResult<T> => ({ status: "rejected", reason }),
      );
      await waitForLockWaiter(w.pool);
      await holder.query("commit");
      return await pending;
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
  }

  describe("customers/redact", () => {
    it("handleCustomerRedact locks the tenant row before any request or order row", async () => {
      const { id } = await w.tenant("redact-lock-order.myshopify.com");
      const email = "lock-order@example.com";
      await requests.recordOrderCreated(id, orderInput("ord-lock", { customerId: "901", email }));
      expect(
        await count(
          w.pool,
          "select count(*)::int as n from review_request_order where tenant_id = $1",
          [id],
        ),
      ).toBe(1);

      // An uninstall or shop/redact holds the tenant row, then takes the request and order rows.
      const holder = await w.pool.connect();
      let redacting: Promise<unknown> | undefined;
      try {
        await holder.query("begin");
        await holder.query("select 1 from tenant where id = $1 for update", [id]);
        redacting = requests.handleCustomerRedact(id, "901", email, ["ord-lock"]);
        await waitForLockWaiter(w.pool);
        // The waiting redaction holds none of them yet, so the holder takes them all: no deadlock.
        for (const table of ["request", "review_request_order", "mail_send_idempotency"]) {
          await holder.query(`select 1 from ${table} where tenant_id = $1 for update nowait`, [id]);
        }
        await holder.query("rollback");
      } finally {
        await holder.query("rollback").catch(() => {});
        holder.release();
      }
      await redacting;
      expect(
        await count(
          w.pool,
          `select count(*)::int as n from review_request_order
           where tenant_id = $1 and order_id = 'ord-lock' and recipient_email_enc is not null`,
          [id],
        ),
      ).toBe(0);
    });

    it("revokes a guest order matched by email before it erases, so a late signed-link submit is refused", async () => {
      const shop = "redact-order-first.myshopify.com";
      const { id } = await w.tenant(shop);
      const email = "guest-race@example.com";
      await requests.recordOrderCreated(id, orderInput("ord-known", { customerId: "801", email }));
      const guestToken = await liveOrderLink(id, "ord-guest", { customerId: null, email });

      const lateSubmits: Promise<unknown>[] = [];
      const core: ReviewCore = {
        ...w.core,
        eraseReviewsForEmail: async (tenantId, address) => {
          const erased = await w.core.eraseReviewsForEmail(tenantId, address);
          lateSubmits.push(
            collection.submitByToken(guestToken, SUBMIT_INPUT).then(
              () => "committed",
              (error: unknown) => error,
            ),
          );
          await Promise.all(lateSubmits);
          return erased;
        },
      };
      const redact = customerRedact(shop, 801, email, "wh-order-first");
      const res = await bridgeFor({ core }).receive({
        rawBody: redact.body,
        headers: redact.headers,
      });

      expect(res.status).toBe(200);
      expect(lateSubmits).toHaveLength(1);
      await expect(lateSubmits[0]).resolves.toMatchObject({ code: "not_found" });
      expect(await liveOrderReviews(id, "ord-guest")).toBe(0);
    });

    it("cleans every order on a retry after the order cleanup failed once", async () => {
      const shop = "redact-retry-cleanup.myshopify.com";
      const { id } = await w.tenant(shop);
      const email = "retry-cleanup@example.com";
      const token = await liveOrderLink(id, "ord-reviewed", { customerId: "802", email });
      await collection.submitByToken(token, SUBMIT_INPUT);
      await requests.recordOrderCreated(id, orderInput("ord-quiet", { customerId: "802", email }));
      await webhookEndpoint(id);
      for (const orderId of ["ord-reviewed", "ord-quiet"]) {
        await attribute(id, orderId);
        await orderEvent(id, orderId);
      }
      await w.pool.query(
        `create function fail_attribution_delete() returns trigger language plpgsql as $$
         begin raise exception 'attribution delete refused'; end $$`,
      );
      await w.pool.query(
        `create trigger fail_attribution_delete before delete on checkout_cro_order_attribution
         for each row execute function fail_attribution_delete()`,
      );

      const bridge = bridgeFor();
      const redact = customerRedact(shop, 802, email, "wh-retry-cleanup");
      const deliver = () => bridge.receive({ rawBody: redact.body, headers: redact.headers });
      try {
        expect((await deliver()).status).toBeGreaterThanOrEqual(500);
        expect(await attributedOrders(id)).toEqual(["ord-quiet", "ord-reviewed"]);
      } finally {
        await w.pool.query(
          "drop trigger fail_attribution_delete on checkout_cro_order_attribution",
        );
        await w.pool.query("drop function fail_attribution_delete()");
      }

      expect((await deliver()).status).toBe(200);
      expect(await attributedOrders(id)).toEqual([]);
      expect(await deliveryPayloads(id)).toEqual([{}, {}]);
      expect(await liveOrderReviews(id, "ord-reviewed")).toBe(0);
    });

    it("cleans the order of a review with no stored order row, also on a retry after erasure failed", async () => {
      const shop = "redact-retry-review-order.myshopify.com";
      const { id } = await w.tenant(shop);
      await w.core.submitReview(
        id,
        reviewInput({
          author: { customerId: "803", displayName: "Pat" },
          order: { orderId: "ord-unstored", lineItemId: "li-1" },
        }),
      );
      await attribute(id, "ord-unstored");
      await webhookEndpoint(id);
      await orderEvent(id, "ord-unstored");

      let failures = 1;
      const bridge = bridgeFor({
        incentives: {
          eraseForReview: async () => {
            if (failures > 0) {
              failures -= 1;
              throw new Error("incentive erasure refused");
            }
          },
        },
      });
      const redact = customerRedact(shop, 803, "unstored@example.com", "wh-retry-review-order");
      const deliver = () => bridge.receive({ rawBody: redact.body, headers: redact.headers });

      expect((await deliver()).status).toBeGreaterThanOrEqual(500);
      expect(await liveOrderReviews(id, "ord-unstored")).toBe(0);
      expect((await deliver()).status).toBe(200);
      expect(await attributedOrders(id)).toEqual([]);
      expect(await deliveryPayloads(id)).toEqual([{}]);
    });
  });

  describe("processTenantRedaction against a reinstall", () => {
    it("stops without erasing another review once a reinstall clears the redaction request", async () => {
      const { id } = await w.tenant();
      for (const orderId of ["o-1", "o-2", "o-3"]) {
        w.clock.advance(MINUTE);
        const { reviewId } = await w.core.submitReview(
          id,
          reviewInput({ order: { orderId, lineItemId: "li-1" } }),
        );
        await w.decide(id, reviewId, { action: "publish" }, lead, `pub-${reviewId}`);
      }
      await w.pool.query(
        "update tenant set uninstalled_at = $2, redact_requested_at = $2 where id = $1",
        [id, w.clock.now()],
      );

      const erasedBeforeReinstall: string[] = [];
      const result = await w.core.processTenantRedaction(id, {
        onReviewErased: async (reviewId) => {
          erasedBeforeReinstall.push(reviewId);
          await w.pool.query(
            `update tenant
             set uninstalled_at = null, redact_requested_at = null, redacted_at = null
             where id = $1`,
            [id],
          );
        },
      });

      expect(result.completed).toBe(false);
      expect(erasedBeforeReinstall).toHaveLength(1);
      const { rows } = await w.pool.query<{ id: string; state: string }>(
        "select id, state from review where tenant_id = $1 and state = 'erased'",
        [id],
      );
      expect(rows.map((row) => row.id)).toEqual(erasedBeforeReinstall);
      expect(
        await count(
          w.pool,
          `select count(*)::int as n from tenant
           where id = $1 and uninstalled_at is null and redacted_at is null`,
          [id],
        ),
      ).toBe(1);
    });

    it("makes a reinstall wait for an erase in flight, and refuses the next erase after it", async () => {
      const { id } = await w.tenant();
      const reviewIds: string[] = [];
      for (const orderId of ["o-1", "o-2"]) {
        const { reviewId } = await w.core.submitReview(
          id,
          reviewInput({ order: { orderId, lineItemId: "li-1" } }),
        );
        reviewIds.push(reviewId);
      }
      await w.pool.query(
        "update tenant set uninstalled_at = $2, redact_requested_at = $2 where id = $1",
        [id, w.clock.now()],
      );

      const holder = await w.pool.connect();
      let redaction: Promise<{ completed: boolean }> | undefined;
      try {
        await holder.query("begin");
        await holder.query(
          `update tenant
           set uninstalled_at = null, redact_requested_at = null, redacted_at = null
           where id = $1`,
          [id],
        );
        redaction = w.core.processTenantRedaction(id);
        await waitForLockWaiter(w.pool);
        await holder.query("commit");
      } finally {
        await holder.query("rollback").catch(() => {});
        holder.release();
      }

      await expect(redaction).resolves.toMatchObject({ completed: false });
      expect(
        await count(
          w.pool,
          "select count(*)::int as n from review where id = any($1::uuid[]) and state = 'erased'",
          [reviewIds],
        ),
      ).toBe(0);
    });
  });

  describe("submitByToken re-checks the order inside the write transaction", () => {
    const REVOKE = `update review_request_order set revoked_at = $3, updated_at = $3
                    where tenant_id = $1 and order_id = $2`;
    const RELINE = `update review_request_order
                    set items = jsonb_set(items, '{0,lineItemId}', '"li-swapped"'), updated_at = $3
                    where tenant_id = $1 and order_id = $2`;

    it("refuses a new review when the order is revoked after the first read", async () => {
      const { id } = await w.tenant();
      const token = await liveOrderLink(id, "ord-new-revoked");
      const outcome = await holdOrderUpdate(REVOKE, [id, "ord-new-revoked", w.clock.now()], () =>
        collection.submitByToken(token, SUBMIT_INPUT),
      );
      expect(outcome).toMatchObject({ status: "rejected", reason: { code: "not_found" } });
      expect(await liveOrderReviews(id, "ord-new-revoked")).toBe(0);
    });

    it("refuses a revision when the order is revoked after the first read", async () => {
      const { id } = await w.tenant();
      const token = await liveOrderLink(id, "ord-rev-revoked");
      const { reviewId } = await collection.submitByToken(token, SUBMIT_INPUT);
      const outcome = await holdOrderUpdate(REVOKE, [id, "ord-rev-revoked", w.clock.now()], () =>
        collection.submitByToken(token, { ...SUBMIT_INPUT, body: "A second thought." }),
      );
      expect(outcome).toMatchObject({ status: "rejected", reason: { code: "not_found" } });
      expect(await revisions(reviewId)).toBe(1);
    });

    it("refuses a new review when the line item changes after the first read", async () => {
      const { id } = await w.tenant();
      const token = await liveOrderLink(id, "ord-new-relined");
      const outcome = await holdOrderUpdate(RELINE, [id, "ord-new-relined", w.clock.now()], () =>
        collection.submitByToken(token, SUBMIT_INPUT),
      );
      expect(outcome).toMatchObject({ status: "rejected", reason: { code: "invalid_subject" } });
      expect(await liveOrderReviews(id, "ord-new-relined")).toBe(0);
    });

    it("refuses a revision when the line item changes after the first read", async () => {
      const { id } = await w.tenant();
      const token = await liveOrderLink(id, "ord-rev-relined");
      const { reviewId } = await collection.submitByToken(token, SUBMIT_INPUT);
      const outcome = await holdOrderUpdate(RELINE, [id, "ord-rev-relined", w.clock.now()], () =>
        collection.submitByToken(token, { ...SUBMIT_INPUT, body: "A second thought." }),
      );
      expect(outcome).toMatchObject({ status: "rejected", reason: { code: "invalid_subject" } });
      expect(await revisions(reviewId)).toBe(1);
    });
  });
});

import { randomSecret } from "@archwayai/host-kit/testing";
import { CaptureMailProvider } from "@archwayai/sender-port";
import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { ensureManagedShopifyTenant } from "../../src/api/host-oauth.ts";
import {
  REVIEWS_SHOPIFY_SHELL_PREFIX,
  signReviewsShopifyShellRequest,
} from "../../src/api/shopify-shell-bridge.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { CaptureSmsProvider } from "../../src/service/sms-providers.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { checkFulfillmentConsent } from "../support/fulfillment-consent.ts";
import { createWorld, reviewInput } from "../support/world.ts";

const shellSecret = randomSecret();
const shopifyClientSecret = randomSecret();

const baseEnv = {
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
  SHOPIFY_CLIENT_ID: "shopify-app-id",
  SHOPIFY_CLIENT_SECRET: shopifyClientSecret,
  REVIEWS_SHOPIFY_SHELL_SECRET: shellSecret,
};

function signedBridgeRequest(
  action: string,
  payload: unknown,
  opts: {
    readonly secret?: string;
    readonly nowMs: number;
    readonly timestampOffsetSec?: number;
    readonly nonce?: string;
    readonly contentType?: string;
    readonly signPathname?: string;
  },
): Request {
  const pathname = `${REVIEWS_SHOPIFY_SHELL_PREFIX}/${action}`;
  const rawBody = JSON.stringify(payload);
  const timestamp = String(Math.floor(opts.nowMs / 1000) + (opts.timestampOffsetSec ?? 0));
  const nonce = opts.nonce ?? randomBytes(16).toString("hex");
  const signature = signReviewsShopifyShellRequest(opts.secret ?? shellSecret, {
    pathname: opts.signPathname ?? pathname,
    timestamp,
    nonce,
    rawBody,
  });
  return new Request(`https://reviews.example.org${pathname}`, {
    method: "POST",
    headers: {
      "content-type": opts.contentType ?? "application/json",
      "x-archway-timestamp": timestamp,
      "x-archway-nonce": nonce,
      "x-archway-signature": signature,
    },
    body: rawBody,
  });
}

/** A shop that Reviews knows by its shop ID, and that then opened Reviews at a new address. */
async function shopWithTwoRecords() {
  const w = await createWorld();
  const appPool = await reviewsAppPool(w.pool);
  const deps = composeReviewsApp(appPool, parseRuntimeConfig(baseEnv), w.clock);
  const app = createReviewsAppHandler(deps);
  const send = async (
    action: string,
    shopDomain: string,
    shopId: string,
    more: Record<string, unknown> = {},
  ) => {
    const response = await app(
      signedBridgeRequest(
        action,
        {
          shopDomain,
          shopId,
          customerId: "gid://shopify/Customer/7001",
          email: "buyer7001@example.com",
          ordersToRedact: ["ord-1"],
          ...more,
        },
        { nowMs: w.clock.now().getTime() },
      ),
    );
    expect(response.status).toBe(200);
    return (await response.json()) as Record<string, unknown>;
  };
  const open = async (shopDomain: string) =>
    (await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now()))!;
  const before = await open("old-name.myshopify.com");
  await send("data-request", "old-name.myshopify.com", "1001");
  const after = await open("new-name.myshopify.com");
  expect(after).not.toBe(before);
  return {
    before,
    after,
    open,
    send,
    review: async (tenantId: string, customerId: string, orderId = "ord-1") =>
      (
        await deps.core.submitReview(
          tenantId,
          reviewInput({
            author: { customerId, displayName: "Buyer", email: `buyer${customerId}@example.com` },
            order: { orderId, lineItemId: "li-1" },
          }),
        )
      ).reviewId,
    stateOf: (tenantId: string, reviewId: string) =>
      withTenantTransaction(appPool, tenantId, async (db) => {
        const { rows } = await db.query<{ state: string }>(
          "select state from review where tenant_id = $1 and id = $2",
          [tenantId, reviewId],
        );
        return rows[0]?.state;
      }),
    close: async () => {
      await appPool.end();
      await w.close();
    },
  };
}

describe("Reviews dedicated Shopify shell S2S bridge", () => {
  it("stays unmounted when REVIEWS_SHOPIFY_SHELL_SECRET is unset and rejects weak/multi-worker production config", () => {
    const withoutSecret = { ...baseEnv, REVIEWS_SHOPIFY_SHELL_SECRET: undefined };
    expect(parseRuntimeConfig(withoutSecret).shopifyShellSecret).toBeUndefined();
    expect(() =>
      parseRuntimeConfig({ ...baseEnv, REVIEWS_SHOPIFY_SHELL_SECRET: "too-short" }),
    ).toThrow(/REVIEWS_SHOPIFY_SHELL_SECRET/);
    expect(() =>
      parseRuntimeConfig({
        ...baseEnv,
        NODE_ENV: "production",
        ALLOW_IN_MEMORY_MEDIA: "true",
        HTTP_WORKERS: "2",
      }),
    ).toThrow(/REVIEWS_SHOPIFY_SHELL_SECRET/);
  });

  it("enforces dedicated secret, freshness, replay protection, domain-reuse safety, and strict RLS lifecycle + GDPR operations", async () => {
    const w = await createWorld();
    const appPool = await reviewsAppPool(w.pool);
    try {
      const config = parseRuntimeConfig(baseEnv);
      const deps = composeReviewsApp(appPool, config, w.clock);
      const app = createReviewsAppHandler(deps);
      const nowMs = w.clock.now().getTime();

      // Rejects signatures made with SHOPIFY_CLIENT_SECRET (secret isolation).
      const wrongSecretRes = await app(
        signedBridgeRequest(
          "uninstall",
          { shopDomain: "alpha.myshopify.com", shopId: "1001" },
          { nowMs, secret: shopifyClientSecret },
        ),
      );
      expect(wrongSecretRes.status).toBe(401);
      expect(wrongSecretRes.headers.get("cache-control")).toBe("private, no-store");

      // Rejects stale timestamps, wrong path signatures, and replays.
      expect(
        (
          await app(
            signedBridgeRequest(
              "uninstall",
              { shopDomain: "alpha.myshopify.com", shopId: "1001" },
              { nowMs, timestampOffsetSec: -600 },
            ),
          )
        ).status,
      ).toBe(401);
      expect(
        (
          await app(
            signedBridgeRequest(
              "uninstall",
              { shopDomain: "alpha.myshopify.com", shopId: "1001" },
              { nowMs, signPathname: `${REVIEWS_SHOPIFY_SHELL_PREFIX}/redact-shop` },
            ),
          )
        ).status,
      ).toBe(401);

      const nonce = randomBytes(16).toString("hex");
      const firstUnknown = await app(
        signedBridgeRequest(
          "uninstall",
          { shopDomain: "never-installed.myshopify.com", shopId: "9999" },
          { nowMs, nonce },
        ),
      );
      expect(firstUnknown.status).toBe(200);
      expect(await firstUnknown.json()).toEqual({ status: "skipped_unknown_shop" });

      const replay = await app(
        signedBridgeRequest(
          "uninstall",
          { shopDomain: "never-installed.myshopify.com", shopId: "9999" },
          { nowMs, nonce },
        ),
      );
      expect(replay.status).toBe(401);

      // Provision two Managed-Install Shopify tenants (`deployment = 'default'`).
      const tenantA = await ensureManagedShopifyTenant(
        appPool,
        "alpha.myshopify.com",
        w.clock.now(),
      );
      const tenantB = await ensureManagedShopifyTenant(
        appPool,
        "beta.myshopify.com",
        w.clock.now(),
      );
      expect(tenantA).toBeTruthy();
      expect(tenantB).toBeTruthy();

      // Seed orders + reviews across both stores and two customers in tenantA.
      await deps.requests.recordOrderCreated(tenantA!, {
        orderId: "ord-1",
        customerId: "7001",
        email: "buyer1@example.com",
        displayName: "Buyer One",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-1", productId: "prod-1", title: "Mug", imageUrl: null }],
      });
      const r1 = await deps.core.submitReview(
        tenantA!,
        reviewInput({
          subject: { kind: "product", productId: "prod-1" },
          order: { orderId: "ord-1", lineItemId: "li-1" },
          author: { customerId: "7001", displayName: "Buyer One", email: "buyer1@example.com" },
          content: { title: "Great mug", body: "Holds heat well.", rating: 5 },
        }),
      );
      const r2 = await deps.core.submitReview(
        tenantA!,
        reviewInput({
          subject: { kind: "product", productId: "prod-1" },
          order: { orderId: "ord-2", lineItemId: "li-2" },
          author: { customerId: "7002", displayName: "Buyer Two", email: "buyer2@example.com" },
          content: { title: "Also great", body: "Different buyer.", rating: 5 },
        }),
      );
      const rB = await deps.core.submitReview(
        tenantB!,
        reviewInput({
          subject: { kind: "product", productId: "prod-1" },
          order: { orderId: "ord-b", lineItemId: "li-b" },
          author: {
            customerId: "7001",
            displayName: "Other Store Buyer",
            email: "buyer1@example.com",
          },
          content: { title: "Beta review", body: "Must stay intact.", rating: 5 },
        }),
      );

      // data-request returns only customer 7001's reviews from tenantA.
      const dataReqRes = await app(
        signedBridgeRequest(
          "data-request",
          {
            shopDomain: "alpha.myshopify.com",
            shopId: "1001",
            customerId: "gid://shopify/Customer/7001",
          },
          { nowMs },
        ),
      );
      expect(dataReqRes.status).toBe(200);
      const dataReqJson = (await dataReqRes.json()) as {
        status: string;
        tenantId: string;
        reviews: Array<{ id: string; title: string }>;
      };
      expect(dataReqJson.status).toBe("ok");
      expect(dataReqJson.tenantId).toBe(tenantA);
      expect(dataReqJson.reviews.map((r) => r.id)).toEqual([r1.reviewId]);

      // Verify deployment was bound from 'default' -> '1001'.
      const boundDeployment = await withTenantTransaction(appPool, tenantA!, async (db) => {
        const { rows } = await db.query<{ deployment: string }>(
          "select deployment from host_install where tenant_id = $1 and host = 'shopify'",
          [tenantA!],
        );
        return rows[0]?.deployment;
      });
      expect(boundDeployment).toBe("1001");

      // Domain reuse guard: a DIFFERENT shopId claiming alpha.myshopify.com must NEVER resolve tenantA!
      const domainReuseRedact = await app(
        signedBridgeRequest(
          "redact-shop",
          { shopDomain: "alpha.myshopify.com", shopId: "2002", confirmedNotLive: true },
          { nowMs },
        ),
      );
      expect(domainReuseRedact.status).toBe(200);
      expect(await domainReuseRedact.json()).toEqual({ status: "skipped_unknown_shop" });

      // redact-customer erases customer 7001 in tenantA, leaving customer 7002 and tenantB intact.
      const redactCustRes = await app(
        signedBridgeRequest(
          "redact-customer",
          {
            shopDomain: "alpha.myshopify.com",
            shopId: "1001",
            customerId: "7001",
            email: "buyer1@example.com",
            ordersToRedact: ["ord-1"],
          },
          { nowMs },
        ),
      );
      expect(redactCustRes.status).toBe(200);
      expect(await redactCustRes.json()).toEqual({
        status: "redacted",
        tenantId: tenantA,
        erasedReviews: 1,
      });

      const remainingA = await withTenantTransaction(appPool, tenantA!, async (db) => {
        const { rows } = await db.query<{ id: string; state: string }>(
          "select id, state::text as state from review where tenant_id = $1 order by id",
          [tenantA!],
        );
        return Object.fromEntries(rows.map((r) => [r.id, r.state]));
      });
      expect(remainingA[r1.reviewId]).toBe("erased");
      expect(remainingA[r2.reviewId]).not.toBe("erased");

      const remainingB = await withTenantTransaction(appPool, tenantB!, async (db) => {
        const { rows } = await db.query<{ state: string }>(
          "select state::text as state from review where id = $1",
          [rB.reviewId],
        );
        return rows[0]?.state;
      });
      expect(remainingB).not.toBe("erased");

      // redact-shop rejects missing/non-boolean confirmedNotLive (400) and refuses active shops when confirmedNotLive=false (409).
      expect(
        (
          await app(
            signedBridgeRequest(
              "redact-shop",
              { shopDomain: "alpha.myshopify.com", shopId: "1001" },
              { nowMs },
            ),
          )
        ).status,
      ).toBe(400);
      const activeRefusal = await app(
        signedBridgeRequest(
          "redact-shop",
          { shopDomain: "alpha.myshopify.com", shopId: "1001", confirmedNotLive: false },
          { nowMs },
        ),
      );
      expect(activeRefusal.status).toBe(409);
      expect(await activeRefusal.json()).toEqual({ error: "shop_is_active" });

      // uninstall + normal post-uninstall redact-shop (confirmedNotLive=false) resolve by shopId even if the store's domain changed!
      const uninstallRes = await app(
        signedBridgeRequest(
          "uninstall",
          { shopDomain: "alpha-renamed.myshopify.com", shopId: "1001" },
          { nowMs },
        ),
      );
      expect(uninstallRes.status).toBe(200);
      expect(await uninstallRes.json()).toEqual({ status: "uninstalled", tenantId: tenantA });

      const redactShopRes = await app(
        signedBridgeRequest(
          "redact-shop",
          { shopDomain: "alpha-renamed.myshopify.com", shopId: "1001", confirmedNotLive: false },
          { nowMs },
        ),
      );
      expect(redactShopRes.status).toBe(200);
      expect(await redactShopRes.json()).toEqual({ status: "redacted", tenantId: tenantA });

      // Direct redact-shop without prior uninstall succeeds ONLY when confirmedNotLive=true (shell proved grant revoked).
      const tenantC = await ensureManagedShopifyTenant(
        appPool,
        "gamma.myshopify.com",
        w.clock.now(),
      );
      expect(tenantC).toBeTruthy();
      const directConfirmedRedact = await app(
        signedBridgeRequest(
          "redact-shop",
          { shopDomain: "gamma.myshopify.com", shopId: "3003", confirmedNotLive: true },
          { nowMs },
        ),
      );
      expect(directConfirmedRedact.status).toBe(200);
      expect(await directConfirmedRedact.json()).toEqual({
        status: "redacted",
        tenantId: tenantC,
      });

      // TenantA is redacting/redacted; tenantB stays active and untouched.
      const states = await appPool.query<{ id: string; redacted: boolean; uninstalled: boolean }>(
        `select id,
                (redact_requested_at is not null or redacted_at is not null) as redacted,
                (uninstalled_at is not null) as uninstalled
         from tenant where id = any($1::uuid[])`,
        [[tenantA!, tenantB!]],
      );
      const byId = Object.fromEntries(states.rows.map((row) => [row.id, row]));
      expect(byId[tenantA!]?.uninstalled).toBe(true);
      expect(byId[tenantA!]?.redacted).toBe(true);
      expect(byId[tenantB!]?.uninstalled).toBe(false);
      expect(byId[tenantB!]?.redacted).toBe(false);
    } finally {
      await appPool.end();
      await w.close();
    }
  });

  it("redacts a customer in every record of the shop, and in no other shop", async () => {
    const shop = await shopWithTwoRecords();
    const { before, after, review, stateOf } = shop;
    try {
      // Another shop with the same buyer, whose address the first shop's request names below.
      const other = await shop.open("other-shop.myshopify.com");
      await shop.send("data-request", "other-shop.myshopify.com", "2002");
      const mine = [await review(before, "7001"), await review(after, "7001")] as const;
      const someoneElse = await review(after, "7002", "ord-2");
      const elsewhere = await review(other, "7001");

      expect(await shop.send("redact-customer", "new-name.myshopify.com", "1001")).toEqual({
        status: "redacted",
        tenantId: before,
        erasedReviews: 2,
      });
      expect(await stateOf(before, mine[0])).toBe("erased");
      expect(await stateOf(after, mine[1])).toBe("erased");
      expect(await stateOf(after, someoneElse)).not.toBe("erased");

      await shop.send("redact-customer", "other-shop.myshopify.com", "1001");
      expect(await stateOf(other, elsewhere)).not.toBe("erased");
    } finally {
      await shop.close();
    }
  });

  it("redacts a customer in the second record when the first is already erased", async () => {
    const shop = await shopWithTwoRecords();
    try {
      await shop.send("redact-shop", "old-name.myshopify.com", "1001", { confirmedNotLive: true });
      const late = await shop.review(shop.after, "7001");
      await shop.send("redact-customer", "new-name.myshopify.com", "1001");
      expect(await shop.stateOf(shop.after, late)).toBe("erased");
    } finally {
      await shop.close();
    }
  });

  it("requires the same order revision at the signed shell fulfillment trigger", async () => {
    const w = await createWorld();
    const appPool = await reviewsAppPool(w.pool);
    try {
      const deps = composeReviewsApp(appPool, parseRuntimeConfig(baseEnv), w.clock);
      const app = createReviewsAppHandler(deps);
      const shopDomain = "orders-interleaved.myshopify.com";
      const tenantId = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      const mug = { id: 11, product_id: 100 };
      const revised = [mug, { id: 12, product_id: 200 }];
      async function submit(fulfillment_status: string, line_items: typeof revised) {
        const response = await app(
          signedBridgeRequest(
            "order-event",
            {
              shopDomain,
              shopId: "5005",
              topic: "orders/fulfilled",
              body: JSON.stringify({
                id: 701,
                order_number: 701,
                email: "buyer-701@example.com",
                buyer_accepts_marketing: true,
                line_items,
                fulfillment_status,
              }),
            },
            { nowMs: w.clock.now().getTime() },
          ),
        );
        expect(response.status).toBe(200);
      }
      const original = deps.requests.handleOrderFulfilled;
      vi.spyOn(deps.requests, "handleOrderFulfilled").mockImplementationOnce(async (...args) => {
        await submit("partial", revised);
        await original(...args);
      });
      const state = async () =>
        (
          await w.pool.query(
            `select o.fulfilled_at is not null as fulfilled, jsonb_array_length(o.items) as lines, r.state
         from review_request_order o left join request r using (tenant_id, order_id)
         where o.tenant_id=$1 and o.order_id='701'`,
            [tenantId],
          )
        ).rows;
      await submit("fulfilled", [mug]);
      expect(await state()).toEqual([{ fulfilled: false, lines: 2, state: null }]);
      await submit("fulfilled", revised);
      expect(await state()).toEqual([{ fulfilled: true, lines: 2, state: "scheduled" }]);
    } finally {
      await appPool.end();
      await w.close();
    }
  });

  it("applies fulfillment consent independently for email and SMS on the signed shell", async () => {
    const w = await createWorld();
    const appPool = await reviewsAppPool(w.pool);
    try {
      const mail = new CaptureMailProvider();
      const sms = new CaptureSmsProvider();
      const deps = composeReviewsApp(appPool, parseRuntimeConfig(baseEnv), w.clock, {
        mailProvider: mail,
        smsProvider: sms,
      });
      const app = createReviewsAppHandler(deps);
      const shopDomain = "orders-consent.myshopify.com";
      const id = await ensureManagedShopifyTenant(appPool, shopDomain, w.clock.now());
      if (!id) throw new Error("Missing shell tenant");
      await deps.billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "ACTIVE" });
      await checkFulfillmentConsent(w, id, deps.requests, mail, sms, async (topic, body) => {
        const response = await app(
          signedBridgeRequest(
            "order-event",
            {
              shopDomain,
              shopId: "5002",
              topic,
              body: JSON.stringify(body),
            },
            { nowMs: w.clock.now().getTime() },
          ),
        );
        expect(response.status).toBe(200);
      });
    } finally {
      await appPool.end();
      await w.close();
    }
  });

  it("handles order-event webhooks (paid, fulfilled, delivered, cancelled), enforces domain-reuse + inactive-shop guards, and rejects malformed payloads", async () => {
    const w = await createWorld();
    const appPool = await reviewsAppPool(w.pool);
    try {
      const config = parseRuntimeConfig(baseEnv);
      const deps = composeReviewsApp(appPool, config, w.clock);
      const app = createReviewsAppHandler(deps);
      const nowMs = w.clock.now().getTime();

      const tenantA = await ensureManagedShopifyTenant(
        appPool,
        "orders-alpha.myshopify.com",
        w.clock.now(),
      );
      expect(tenantA).toBeTruthy();

      // Rejects invalid topic and invalid JSON body.
      expect(
        (
          await app(
            signedBridgeRequest(
              "order-event",
              {
                shopDomain: "orders-alpha.myshopify.com",
                shopId: "5001",
                topic: "orders/delete",
                body: "{}",
              },
              { nowMs },
            ),
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await app(
            signedBridgeRequest(
              "order-event",
              {
                shopDomain: "orders-alpha.myshopify.com",
                shopId: "5001",
                topic: "orders/paid",
                body: "not-json",
              },
              { nowMs },
            ),
          )
        ).status,
      ).toBe(400);

      // Unknown shop skips cleanly.
      const unknownRes = await app(
        signedBridgeRequest(
          "order-event",
          {
            shopDomain: "unknown-orders.myshopify.com",
            shopId: "9090",
            topic: "orders/paid",
            body: JSON.stringify({ id: 1, order_number: 1001, line_items: [] }),
          },
          { nowMs },
        ),
      );
      expect(unknownRes.status).toBe(200);
      expect(await unknownRes.json()).toEqual({ status: "skipped_unknown_shop" });

      // 1. orders/paid records order context + binds shopId -> '5001'.
      const paidRes = await app(
        signedBridgeRequest(
          "order-event",
          {
            shopDomain: "orders-alpha.myshopify.com",
            shopId: "5001",
            topic: "orders/paid",
            body: JSON.stringify({
              id: 88001,
              order_number: 1001,
              email: "alice@example.com",
              buyer_accepts_marketing: true,
              customer: { id: 301, first_name: "Alice", email: "alice@example.com" },
              line_items: [{ id: 11, product_id: 551, title: "Camp Mug" }],
            }),
          },
          { nowMs },
        ),
      );
      expect(paidRes.status).toBe(200);
      expect(await paidRes.json()).toEqual({
        status: "accepted",
        tenantId: tenantA,
        orderId: "88001",
      });

      // Domain-reuse guard: different shopId claiming orders-alpha.myshopify.com must not reach tenantA.
      const domainReuseRes = await app(
        signedBridgeRequest(
          "order-event",
          {
            shopDomain: "orders-alpha.myshopify.com",
            shopId: "9999",
            topic: "orders/cancelled",
            body: JSON.stringify({ id: 88001, cancelled_at: "2026-12-23T19:00:00Z" }),
          },
          { nowMs },
        ),
      );
      expect(domainReuseRes.status).toBe(200);
      expect(await domainReuseRes.json()).toEqual({ status: "skipped_unknown_shop" });

      // Non-delivered fulfillments/update is ignored without scheduling.
      const transitRes = await app(
        signedBridgeRequest(
          "order-event",
          {
            shopDomain: "orders-alpha.myshopify.com",
            shopId: "5001",
            topic: "fulfillments/update",
            body: JSON.stringify({ order_id: 88001, shipment_status: "in_transit" }),
          },
          { nowMs },
        ),
      );
      expect(transitRes.status).toBe(200);
      expect(await transitRes.json()).toEqual({ status: "ignored", tenantId: tenantA });

      // A delivered shipment for a different line cannot start this order's request.
      const otherLine = await app(
        signedBridgeRequest(
          "order-event",
          {
            shopDomain: "orders-alpha.myshopify.com",
            shopId: "5001",
            topic: "fulfillments/update",
            body: JSON.stringify({
              order_id: 88001,
              shipment_status: "delivered",
              line_items: [{ id: 12, quantity: 1 }],
            }),
          },
          { nowMs },
        ),
      );
      expect(otherLine.status).toBe(200);
      const premature = await withTenantTransaction(appPool, tenantA!, (db) =>
        db.query("select 1 from request where tenant_id = $1 and order_id = '88001'", [tenantA!]),
      );
      expect(premature.rows).toEqual([]);

      // Delivered fulfillments/update schedules a review request for order 88001.
      const deliveredRes = await app(
        signedBridgeRequest(
          "order-event",
          {
            shopDomain: "orders-alpha.myshopify.com",
            shopId: "5001",
            topic: "fulfillments/update",
            body: JSON.stringify({ order_id: 88001, shipment_status: "delivered" }),
          },
          { nowMs },
        ),
      );
      expect(deliveredRes.status).toBe(200);
      expect(await deliveredRes.json()).toEqual({
        status: "accepted",
        tenantId: tenantA,
        orderId: "88001",
      });

      const reqAfterDelivered = await withTenantTransaction(appPool, tenantA!, async (db) => {
        const { rows } = await db.query<{ state: string }>(
          "select state::text as state from request where tenant_id = $1 and order_id = '88001'",
          [tenantA!],
        );
        return rows;
      });
      expect(reqAfterDelivered).toHaveLength(1);
      expect(reqAfterDelivered[0]?.state).toBe("scheduled");

      // 2. Standalone orders/fulfilled seeds the order context and schedules a fallback request,
      //    then orders/cancelled exits it cleanly with order_cancelled.
      const fulfilledRes = await app(
        signedBridgeRequest(
          "order-event",
          {
            shopDomain: "orders-alpha.myshopify.com",
            shopId: "5001",
            topic: "orders/fulfilled",
            body: JSON.stringify({
              id: 88002,
              order_number: 1002,
              fulfillment_status: "fulfilled",
              email: "bob@example.com",
              buyer_accepts_marketing: true,
              customer: { id: 302, first_name: "Bob", email: "bob@example.com" },
              line_items: [{ id: 12, product_id: 552, title: "Thermos" }],
            }),
          },
          { nowMs },
        ),
      );
      expect(fulfilledRes.status).toBe(200);
      expect(await fulfilledRes.json()).toEqual({
        status: "accepted",
        tenantId: tenantA,
        orderId: "88002",
      });

      const cancelRes = await app(
        signedBridgeRequest(
          "order-event",
          {
            shopDomain: "orders-alpha.myshopify.com",
            shopId: "5001",
            topic: "orders/cancelled",
            body: JSON.stringify({
              id: 88002,
              cancelled_at: "2026-12-23T20:00:00Z",
              cancel_reason: "customer",
            }),
          },
          { nowMs },
        ),
      );
      expect(cancelRes.status).toBe(200);
      expect(await cancelRes.json()).toEqual({
        status: "accepted",
        tenantId: tenantA,
        orderId: "88002",
      });

      const reqAfterCancel = await withTenantTransaction(appPool, tenantA!, async (db) => {
        const { rows } = await db.query<{ state: string; exit_reason: string | null }>(
          "select state::text as state, exit_reason from request where tenant_id = $1 and order_id = '88002'",
          [tenantA!],
        );
        return rows;
      });
      expect(reqAfterCancel[0]?.state).toBe("not_requested");
      expect(reqAfterCancel[0]?.exit_reason).toBe("order_cancelled");

      // Each order has attributed revenue. The cancellation must leave an unrelated order intact.
      await w.pool.query(
        `insert into review_attributed_order
           (tenant_id,order_id,ordered_at,matched_by,influenced,influenced_revenue_cents,currency_code,product_ids,attributed_at)
         select $1,id,$2,'cart_token',true,2500,'USD',array['551'],$2
         from unnest(array['88001','88003','88004']) as o(id)`,
        [tenantA, w.clock.now()],
      );
      const cancelledSnapshot = await app(
        signedBridgeRequest(
          "order-event",
          {
            shopDomain: "orders-alpha.myshopify.com",
            shopId: "5001",
            topic: "orders/paid",
            body: JSON.stringify({ id: 88003, order_number: 1003, cancel_reason: "customer" }),
          },
          { nowMs },
        ),
      );
      expect(cancelledSnapshot.status).toBe(200);
      // The shell can also receive a sparse fulfillment for a previously paid order.
      const voided = await app(
        signedBridgeRequest(
          "order-event",
          {
            shopDomain: "orders-alpha.myshopify.com",
            shopId: "5001",
            topic: "orders/fulfilled",
            body: JSON.stringify({
              id: 88001,
              fulfillment_status: "fulfilled",
              financial_status: "voided",
            }),
          },
          { nowMs },
        ),
      );
      expect(voided.status).toBe(200);
      const stopped = await withTenantTransaction(appPool, tenantA!, async (db) =>
        db.query(
          "select state::text,exit_reason from request where tenant_id=$1 and order_id='88001'",
          [tenantA!],
        ),
      );
      expect(stopped.rows).toEqual([{ state: "not_requested", exit_reason: "order_cancelled" }]);

      const credited = await w.pool.query(
        "select order_id from review_attributed_order where tenant_id=$1",
        [tenantA],
      );
      expect(credited.rows).toEqual([{ order_id: "88004" }]);

      for (const id of [88005, 88006]) {
        const firstOrder = {
          id,
          order_number: 1005,
          email: "late@example.com",
          line_items: [{ id: 33, product_id: 551 }],
        };
        for (const [topic, body] of [
          [
            "orders/cancelled",
            { ...(id === 88005 ? firstOrder : { id }), cancelled_at: "2026-12-23T18:00:00Z" },
          ],
          ["orders/paid", firstOrder],
          ["fulfillments/update", { order_id: id, shipment_status: "delivered" }],
        ] as const) {
          const response = await app(
            signedBridgeRequest(
              "order-event",
              {
                shopDomain: "orders-alpha.myshopify.com",
                shopId: "5001",
                topic,
                body: JSON.stringify(body),
              },
              { nowMs },
            ),
          );
          expect(await response.json()).toEqual({
            status: "accepted",
            tenantId: tenantA,
            orderId: String(id),
          });
        }
        const firstCancellation = await w.pool.query(
          `
        select o.cancelled_at is not null as cancelled,r.state from review_request_order o
        left join request r using (tenant_id,order_id)
        where o.tenant_id=$1 and o.order_id=$2`,
          [tenantA, String(id)],
        );
        expect(firstCancellation.rows).toEqual([{ cancelled: true, state: null }]);
      }
      const line = { id: 31, product_id: 551 };
      const original = {
        id: 88007,
        email: "split@example.com",
        buyer_accepts_marketing: true,
        line_items: [line],
      };
      for (const [topic, body] of [
        ["orders/paid", original],
        [
          "orders/fulfilled",
          {
            ...original,
            fulfillment_status: "partial",
            buyer_accepts_marketing: false,
            line_items: [line, { id: 32, product_id: 552 }],
            fulfillments: [{ line_items: [line] }],
          },
        ],
        [
          "fulfillments/update",
          { order_id: original.id, shipment_status: "delivered", line_items: [line] },
        ],
      ] as const) {
        const response = await app(
          signedBridgeRequest(
            "order-event",
            {
              shopDomain: "orders-alpha.myshopify.com",
              shopId: "5001",
              topic,
              body: JSON.stringify(body),
            },
            { nowMs },
          ),
        );
        expect(response.status).toBe(200);
      }
      const partial = await w.pool.query(
        `select o.has_marketing_consent, jsonb_array_length(o.items) as lines, r.state
         from review_request_order o left join request r using (tenant_id, order_id)
         where o.tenant_id=$1 and o.order_id='88007'`,
        [tenantA],
      );
      expect(partial.rows).toEqual([{ has_marketing_consent: false, lines: 2, state: null }]);

      // 3. Uninstalled tenant skips order events cleanly instead of throwing.
      await app(
        signedBridgeRequest(
          "uninstall",
          { shopDomain: "orders-alpha.myshopify.com", shopId: "5001" },
          { nowMs },
        ),
      );
      const afterUninstall = await app(
        signedBridgeRequest(
          "order-event",
          {
            shopDomain: "orders-alpha.myshopify.com",
            shopId: "5001",
            topic: "orders/paid",
            body: JSON.stringify({
              id: 88003,
              order_number: 1003,
              line_items: [{ id: 13, product_id: 553, title: "Kettle" }],
            }),
          },
          { nowMs },
        ),
      );
      expect(afterUninstall.status).toBe(200);
      expect(await afterUninstall.json()).toEqual({
        status: "skipped_inactive_shop",
        tenantId: tenantA,
      });
    } finally {
      await appPool.end();
      await w.close();
    }
  });
});

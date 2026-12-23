import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { ensureManagedShopifyTenant } from "../../src/api/host-oauth.ts";
import {
  REVIEWS_SHOPIFY_SHELL_PREFIX,
  signReviewsShopifyShellRequest,
} from "../../src/api/shopify-shell-bridge.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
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
});

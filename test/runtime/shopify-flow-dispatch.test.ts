import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createWorld } from "../support/world.ts";

const secret = () => randomBytes(32).toString("base64");
const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: secret() }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: secret(),
  SENDER_HMAC_SECRET: secret(),
});

function within<T>(promise: Promise<T>, ms = 5000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`still pending after ${ms}ms`)), ms),
    ),
  ]);
}

// An anonymous review has no customer for the trigger's required customer_reference, so Flow
// would refuse it and it is never sent.
it.each([
  [
    "review",
    (key: string) => `/v1/${key}/reviews`,
    { productId: "101", rating: 5, body: "Great" },
    false,
  ],
  [
    "question",
    (key: string) => `/v1/public/${key}/products/101/questions`,
    { body: "Does it fit?", authorDisplayName: "Sam" },
    true,
  ],
] as const)(
  "answers a public %s POST without waiting for the Shopify Flow trigger",
  async (_kind, path, body, triggered) => {
    const w = await createWorld();
    try {
      const sessionLookups: string[] = [];
      const deps = composeReviewsApp(w.pool, config, w.clock, {
        resolveShopSession: (tenantId) => {
          sessionLookups.push(tenantId);
          return new Promise(() => {});
        },
      });
      const app = createReviewsAppHandler(deps);
      const { id, publicKey } = await w.tenant();
      await deps.billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "active" });
      const response = await within(
        app(
          new Request(`https://reviews.example.org${path(publicKey)}`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.7" },
            body: JSON.stringify(body),
          }),
        ),
      );
      expect(response.status).toBe(201);
      // The trigger is recorded in the delivery outbox first, then sent without holding the answer.
      await vi.waitFor(() => expect(sessionLookups).toEqual(triggered ? [id] : []));
    } finally {
      await w.close();
    }
  },
);

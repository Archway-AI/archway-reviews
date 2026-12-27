import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { INSIGHT_REFRESH } from "../../src/domain/ai-topics.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import type { SummarizeProvider } from "../../src/service/qa-and-ai.ts";
import { createTestDb, reviewsAppPool } from "../support/db.ts";
import { lead, reviewInput, TestClock } from "../support/world.ts";

const origin = "https://reviews.example.org";
const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: origin,
  KEYRING_JSON: JSON.stringify({ k1: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "k1",
  CHECKOUT_SIGNING_SECRET: randomBytes(32).toString("base64"),
  SENDER_HMAC_SECRET: randomBytes(32).toString("base64"),
});

async function read(pending: Promise<Response>) {
  const response = await pending;
  expect(response.status).toBe(200);
  return response.json();
}

it.each(["shopify", "commerce"] as const)(
  "keeps width citations current and drops unsupported topics during a model outage on %s",
  async (host) => {
    const db = await createTestDb();
    const pool = await reviewsAppPool(db.pool);
    try {
      const clock = new TestClock();
      const provider = vi
        .fn<SummarizeProvider>()
        .mockResolvedValueOnce({
          modelId: "synthetic",
          summaryText: "Some buyers mention narrow boots, others say the width is right.",
          positiveThemes: ["Standard width"],
          criticalThemes: ["Narrow fit"],
          topics: [{ label: "Cobalt fabric", keywords: ["fabric"] }],
        })
        .mockRejectedValueOnce(new Error("model offline"))
        .mockResolvedValueOnce({
          modelId: "synthetic",
          summaryText: "Buyers describe standard width and plenty of toe room.",
          positiveThemes: ["Toe room"],
          criticalThemes: [],
        });
      const deps = composeReviewsApp(pool, config, clock, { aiSummarizeProvider: provider });
      const { core } = deps;
      const app = createReviewsAppHandler(deps);
      const shop = await core.createTenant({ host, shopKey: "boots.example.org" });
      const other = await core.createTenant({
        host: host === "shopify" ? "commerce" : "shopify",
        shopKey: "other.example.org",
      });
      for (const tenant of [shop, other]) {
        await deps.billing.recordSubscriptionUpdate(tenant.id, {
          planTier: "enterprise",
          status: "active",
        });
      }
      const get = (path: string) => app(new Request(origin + path));
      const product = (view: string, tenant = shop) =>
        get(`/v1/public/${tenant.publicKey}/products/boots/${view}`);
      const refresh = () => deps.aiInsights.refreshDue(shop.id, { maxModelCalls: 1 });
      const publish = async (body: string, rating: number, tenant = shop) => {
        clock.advance(1);
        const { reviewId } = await core.submitReview(
          tenant.id,
          reviewInput({
            subject: { kind: "product", productId: "boots" },
            content: { rating, body },
            language: "en",
          }),
        );
        await core.decide(
          tenant.id,
          reviewId,
          { action: "publish", revision: 1 },
          lead,
          "publish-" + reviewId,
        );
        return reviewId;
      };
      const foreign = await publish("Runs narrow in the front.", 1, other);
      const narrow = await publish("Runs narrow. Cobalt fabric.", 2);
      const standard = await publish("The width is just right.", 5);
      const wide = await publish("My toes have plenty of room.", 4);
      const original = [narrow, standard, wide];
      expect(await refresh()).toEqual({ refreshed: 1, modelCalls: 1 });
      expect(provider.mock.calls[0]?.[0].map((r) => r.id).toSorted()).toEqual(original.toSorted());
      expect(await read(product("summary-ai"))).toMatchObject({ sourceReviewCount: 3 });
      expect(await read(product("topics"))).toMatchObject({
        topics: expect.arrayContaining([
          expect.objectContaining({ label: "Cobalt fabric", sampleReviewIds: [narrow] }),
        ]),
      });

      const evidence = await product("fit-evidence");
      expect(evidence.headers.get("cache-control")).toBe("no-store");
      expect(evidence.status).toBe(200);
      const citations = [
        { reviewId: wide, signal: "wide", quote: "My toes have plenty of room." },
        { reviewId: standard, signal: "standard", quote: "The width is just right." },
        { reviewId: narrow, signal: "narrow", quote: "Runs narrow." },
      ].map((entry) => ({
        ...entry,
        revision: 1,
        href: `/v1/${shop.publicKey}/reviews/${entry.reviewId}`,
      }));
      expect(await evidence.json()).toMatchObject({
        status: "mixed",
        current: {
          sampled: 3,
          matched: 3,
          mentions: { narrow: 1, wide: 1, standard: 1 },
          citations,
        },
      });
      for (const { href, reviewId, quote } of citations) {
        expect(await read(get(href))).toMatchObject({
          review: { id: reviewId, body: expect.stringContaining(quote) },
        });
        expect((await get(`/v1/${other.publicKey}/reviews/${reviewId}`)).status).toBe(404);
      }
      expect(await read(product("fit-evidence", other))).toMatchObject({
        status: "insufficient",
        fallback: "read_reviews",
        current: { sampled: 1, citations: [{ reviewId: foreign }] },
      });
      expect((await product("summary-ai", other)).status).toBe(404);
      expect(await read(product("topics", other))).toEqual({ topics: [] });

      clock.advance(1000);
      await core.eraseReview(shop.id, narrow);
      expect((await get(`/v1/${shop.publicKey}/reviews/${narrow}`)).status).toBe(404);
      expect((await product("summary-ai")).status).toBe(404);
      expect(await read(product("topics"))).toEqual({ topics: [] });
      const linen = await publish("Linen fabric.", 5);
      clock.advance(INSIGHT_REFRESH.cooldownMs);
      expect(await refresh()).toEqual({ refreshed: 1, modelCalls: 1 });
      expect(provider.mock.calls[1]?.[0].map((r) => r.id).toSorted()).toEqual(
        [standard, wide, linen].toSorted(),
      );
      expect((await product("summary-ai")).status).toBe(404);
      expect(await read(product("fit-evidence"))).toMatchObject({
        status: "insufficient",
        fallback: "read_reviews",
        current: {
          sampled: 3,
          matched: 2,
          mentions: { narrow: 0, wide: 1, standard: 1 },
          citations: citations.slice(0, 2),
        },
      });
      expect(await read(product("topics"))).toMatchObject({
        topics: [{ label: "Material", sampleReviewIds: [linen], mentionCount: 1 }],
      });
      expect(
        await read(get(`/v1/${shop.publicKey}/products/boots/reviews?topic=material`)),
      ).toMatchObject({
        reviews: [{ id: linen, body: "Linen fabric." }],
      });
      expect(
        await read(get(`/v1/${shop.publicKey}/products/boots/reviews?topic=cobalt-fabric`)),
      ).toMatchObject({ reviews: [] });
      expect(await refresh()).toEqual({ refreshed: 0, modelCalls: 0 });
      clock.advance(INSIGHT_REFRESH.cooldownMs);
      expect(await refresh()).toEqual({ refreshed: 1, modelCalls: 1 });
      expect(await read(product("summary-ai"))).toMatchObject({
        summaryText: "Buyers describe standard width and plenty of toe room.",
        criticalThemes: [],
      });
      expect(provider).toHaveBeenCalledTimes(3);
    } finally {
      await pool.end();
      await db.drop();
    }
  },
);

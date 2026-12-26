// W1-B over the real server: storefront CORS for the new routes, the app router reaching them, and
// one `moderation.abuse_reported` webhook queued when shopper reports reach the threshold.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp, createNodeReviewsServer } from "../../src/runtime/server.ts";
import { agent, createWorld, lead, reviewInput, type World } from "../support/world.ts";

const secret = () => randomBytes(32).toString("base64");
const env = {
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: secret() }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: secret(),
  SENDER_HMAC_SECRET: secret(),
};

describe("W1-B storefront routes over HTTP", () => {
  let w: World;
  let deps: ReturnType<typeof composeReviewsApp>;
  let http: ReturnType<typeof createNodeReviewsServer>;
  let base: string;
  let tenant: { id: string; publicKey: string };
  let reviewId: string;

  beforeAll(async () => {
    w = await createWorld();
    deps = composeReviewsApp(w.pool, parseRuntimeConfig(env), w.clock, {
      outboundWebhookResolveHostIps: async () => ["93.184.216.34"],
      outboundWebhookTransport: async () => ({ status: 200 }),
    });
    http = createNodeReviewsServer({ ...deps, port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${(await http.start()).port}`;
    const row = await deps.core.createTenant({
      host: "shopify",
      shopKey: "w1b-http.myshopify.com",
    });
    tenant = { id: row.id, publicKey: row.publicKey };
    await deps.billing.recordSubscriptionUpdate(row.id, { planTier: "growth", status: "ACTIVE" });
    await deps.outboundWebhooks.createEndpoint(
      row.id,
      { url: "https://hooks.example.com/abuse", topics: ["moderation.abuse_reported"] },
      lead,
    );
    ({ reviewId } = await deps.core.submitReview(
      row.id,
      reviewInput({ subject: { kind: "product", productId: "mug" } }),
    ));
    await w.decide(row.id, reviewId, { action: "publish" }, lead, "w1b-http-pub");
  });
  afterAll(async () => {
    await http?.close();
    await w?.close();
  });

  const preflight = async (path: string) => {
    const res = await fetch(base + path, { method: "OPTIONS" });
    return [
      res.status,
      res.headers.get("access-control-allow-methods"),
      res.headers.get("access-control-allow-origin"),
    ];
  };

  it("answers the storefront preflight with POST for votes, reports and batch ratings", async () => {
    const key = tenant.publicKey;
    expect(await preflight(`/v1/${key}/reviews/${reviewId}/vote`)).toEqual([
      204,
      "POST, OPTIONS",
      "*",
    ]);
    expect(await preflight(`/v1/${key}/reviews/${reviewId}/report`)).toEqual([
      204,
      "POST, OPTIONS",
      "*",
    ]);
    expect(await preflight(`/v1/${key}/products/ratings-batch`)).toEqual([
      204,
      "POST, OPTIONS",
      "*",
    ]);
    // The feed path also takes the M10 review POST, so its preflight allows both.
    expect(await preflight(`/v1/${key}/reviews`)).toEqual([204, "GET, POST, OPTIONS", "*"]);
  });

  it("serves votes, batch ratings and the feed to any origin", async () => {
    const vote = await fetch(`${base}/v1/${tenant.publicKey}/reviews/${reviewId}/vote`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://shop.example" },
      body: JSON.stringify({ vote: "yes" }),
    });
    expect(vote.status).toBe(200);
    expect(vote.headers.get("access-control-allow-origin")).toBe("*");
    expect(await vote.json()).toMatchObject({ helpfulYesCount: 1, yourVote: "yes" });

    const batch = await fetch(`${base}/v1/${tenant.publicKey}/products/ratings-batch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ productIds: ["mug"] }),
    });
    expect(batch.status).toBe(200);
    expect(batch.headers.get("access-control-allow-origin")).toBe("*");
    expect(await batch.json()).toEqual({
      ratings: { mug: { average: 4, count: 1, verifiedCount: 0 } },
    });

    const feed = await fetch(`${base}/v1/${tenant.publicKey}/reviews?sort=most_helpful`);
    expect(feed.status).toBe(200);
    expect(((await feed.json()) as { reviews: { id: string }[] }).reviews.map((r) => r.id)).toEqual(
      [reviewId],
    );
  });

  it("queues one rating-blind moderation.abuse_reported webhook at 3 reporters and keeps the review published", async () => {
    for (const ua of ["UA-1", "UA-2", "UA-3", "UA-4"]) {
      const res = await fetch(`${base}/v1/${tenant.publicKey}/reviews/${reviewId}/report`, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": ua },
        body: JSON.stringify({ reason: "spam", note: "Looks like an ad" }),
      });
      expect(res.status, ua).toBe(202);
    }
    const { rows } = await w.pool.query<{
      topic: string;
      eventId: string;
      payload: Record<string, unknown>;
    }>(
      `select topic, event_id as "eventId", payload_json as payload
       from outbound_webhook_delivery where tenant_id = $1`,
      [tenant.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.topic).toBe("moderation.abuse_reported");
    expect(rows[0]?.eventId).toMatch(/^abuse_alert:[0-9a-f-]{36}$/);
    expect(rows[0]?.payload).toMatchObject({
      reviewId,
      subjectKind: "product",
      productId: "mug",
      reportCount: 3,
      threshold: 3,
      reasons: { spam: 3 },
    });
    expect(JSON.stringify(rows[0]?.payload)).not.toMatch(/rating|Looks like an ad/i);
    const { rows: state } = await w.pool.query<{ state: string }>(
      "select state from review where id = $1",
      [reviewId],
    );
    expect(state[0]?.state).toBe("published");
  });

  it("routes the admin reports read to a person only", async () => {
    const as = (actor: typeof lead | typeof agent) =>
      createReviewsAppHandler({
        ...deps,
        authenticateAdmin: async () => ({ tenantId: tenant.id, actor }),
      })(new Request(`https://reviews.example.org/v1/admin/reviews/${reviewId}/reports`));
    const res = await as(lead);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ reviewId, reportCount: 4, threshold: 3 });
    expect((await as(agent)).status).toBe(403);
  });
});

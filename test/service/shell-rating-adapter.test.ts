import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import {
  createShellRatingAdapter,
  SHELL_RATINGS_PATH,
  signShellRatingsRequest,
} from "../../src/service/shell-rating-adapter.ts";
import { createWorld, reviewInput, type World } from "../support/world.ts";

const secret = "reviews-ratings-test-secret-32-bytes!";
const now = new Date("2026-12-24T12:00:00.000Z");
const shop = { shopDomain: "alpha.myshopify.com", shopId: "1001" };
const rating = { tenantId: "t1", productId: "42", ratingJson: "{}", ratingCount: 3 };

function adapterWith(answer: () => Response | Promise<Response>, linked = true) {
  let nowMs = now.getTime();
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  const adapter = createShellRatingAdapter({
    appOrigin: "https://app.example.org",
    secret,
    now: () => new Date(nowMs),
    resolveShop: async () => (linked ? shop : null),
    loadWidgetPayload: async () => ({ reviews: [] }),
    fetchImpl: async (url, init) => {
      const rawBody = String(init?.body);
      const headers = new Headers(init?.headers);
      expect(headers.get("x-archway-signature")).toBe(
        signShellRatingsRequest(secret, {
          timestamp: headers.get("x-archway-timestamp")!,
          nonce: headers.get("x-archway-nonce")!,
          rawBody,
        }),
      );
      sent.push({ url: String(url), body: JSON.parse(rawBody) });
      return answer();
    },
  });
  return { adapter, sent, ...adapter.toRatingSyncDeps(), advance: (ms: number) => (nowMs += ms) };
}

describe("shell rating adapter", () => {
  it("signs the shared contract vector", () => {
    // The same vector is in archway-shopify-app test/reviews-ratings-writer.test.ts.
    expect(
      signShellRatingsRequest(secret, {
        timestamp: "1798113600",
        nonce: "0".repeat(32),
        rawBody: "{}",
      }),
    ).toBe("v2=3f6f9b14952bd3691e3eb35a0b540e61a0badcb3e57dd60852f69e8418ba0cb5");
  });

  it("sends ratings and widget data, and nothing when the write is no longer wanted", async () => {
    const t = adapterWith(() => Response.json({ status: "written" }));
    expect(await t.writeHostMetafields(rating)).toBe(true);
    expect(await t.writeWidgetMetafield({ tenantId: "t1", productId: "42" })).toBe(true);
    const confirmSend = async () => false;
    expect(await t.writeHostMetafields(rating, { confirmSend })).toBe(false);
    expect(t.sent).toEqual([
      {
        url: `https://app.example.org${SHELL_RATINGS_PATH}`,
        body: {
          ...shop,
          productId: "42",
          write: { kind: "rating", ratingJson: "{}", ratingCount: 3 },
        },
      },
      {
        url: `https://app.example.org${SHELL_RATINGS_PATH}`,
        body: { ...shop, productId: "42", write: { kind: "widget", value: { reviews: [] } } },
      },
    ]);
  });

  it("keeps the job open and stops asking for a while when the store refuses", async () => {
    let status = "refused";
    const t = adapterWith(() => Response.json({ status, reason: "missing_scope" }));
    expect(await t.writeHostMetafields(rating)).toBe(false);
    expect(await t.writeHostMetafields({ ...rating, productId: "43" })).toBe(false);
    expect(t.sent).toHaveLength(1);
    status = "written";
    t.advance(15 * 60_000);
    expect(t.adapter.isRefused("t1")).toBe(true);
    expect(await t.writeHostMetafields(rating)).toBe(true);
    expect(t.adapter.isRefused("t1")).toBe(false);

    const unlinked = adapterWith(() => Response.json({ status: "written" }), false);
    expect(await unlinked.writeHostMetafields(rating)).toBe(false);
    expect(unlinked.sent).toEqual([]);
  });

  it("finishes the job of a product the store no longer has", async () => {
    const t = adapterWith(() => Response.json({ status: "product_missing" }));
    expect(await t.writeHostMetafields(rating)).toBe(true);
  });

  it("pauses the store on an outage, and fails only the product on a rejected value", async () => {
    const limited = adapterWith(
      () => new Response("{}", { status: 429, headers: { "retry-after": "7" } }),
    );
    await expect(limited.writeHostMetafields(rating)).rejects.toMatchObject({
      throttled: true,
      retryAfterMs: 7_000,
    });
    for (const answer of [
      () => new Response("{}", { status: 502 }),
      () => new Response("{}", { status: 401 }),
      () => Promise.reject(new TypeError("fetch failed")),
    ]) {
      await expect(adapterWith(answer).writeHostMetafields(rating)).rejects.toMatchObject({
        throttled: true,
        retryAfterMs: 60_000,
      });
    }
    await expect(
      adapterWith(() => new Response("{}", { status: 422 })).writeHostMetafields(rating),
    ).rejects.toMatchObject({ code: "shell_rejected", throttled: false });
  });
});

describe("ratings through the Shopify app", () => {
  const env = {
    DATABASE_URL: "postgresql://localhost/reviews",
    APP_BASE_URL: "https://reviews.example.org",
    KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
    KEYRING_PRIMARY_KEY_ID: "primary",
    CHECKOUT_SIGNING_SECRET: randomBytes(32).toString("base64"),
    SENDER_HMAC_SECRET: randomBytes(32).toString("base64"),
    ADMIN_HMAC_SECRET: randomBytes(32).toString("base64"),
    REVIEWS_SHOPIFY_SHELL_SECRET: secret,
  };
  let w: World;
  let shell: Server;
  let origin: string;
  let answer: Record<string, unknown> = {};
  const writes: Record<string, unknown>[] = [];

  beforeAll(async () => {
    w = await createWorld();
    shell = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
      req.on("end", () => {
        writes.push((JSON.parse(raw) as { write: Record<string, unknown> }).write);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(answer));
      });
    });
    shell.listen(0, "127.0.0.1");
    await once(shell, "listening");
    origin = `http://127.0.0.1:${(shell.address() as AddressInfo).port}`;
  });
  afterEach(() => {
    writes.length = 0;
  });
  afterAll(async () => {
    shell?.close();
    await w?.close();
  });

  async function publishedReview(shopId: string) {
    const deps = composeReviewsApp(
      w.pool,
      parseRuntimeConfig({ ...env, REVIEWS_SHOPIFY_SHELL_URL: origin }),
      w.clock,
    );
    const tenant = await w.liveTenant();
    await w.pool.query(
      `insert into host_install
         (tenant_id, host, deployment, shop_domain, install_state, scopes, installed_at, updated_at)
       values ($1, 'shopify', $2, $3, 'installed', '{}', $4, $4)`,
      [tenant.id, shopId, `shop-${shopId}.myshopify.com`, w.clock.now()],
    );
    const review = await deps.core.submitReview(
      tenant.id,
      reviewInput({ subject: { kind: "product", productId: "42" } }),
    );
    await w.decide(
      tenant.id,
      review.reviewId,
      { action: "publish" },
      { kind: "person", id: "m1", role: "lead" },
      `publish-${shopId}`,
    );
    const openHostJobs = async () => {
      const { rows } = await w.pool.query<{ n: number }>(
        `select count(*)::int as n from outbox where tenant_id = $1 and done_at is null
           and kind in ('sync_rating', 'rewrite_widget_metafield')`,
        [tenant.id],
      );
      return rows[0]!.n;
    };
    return { deps, tenantId: tenant.id, reviewId: review.reviewId, openHostJobs };
  }

  it("requires the shared secret with the app's address", () => {
    expect(() =>
      parseRuntimeConfig({
        ...env,
        REVIEWS_SHOPIFY_SHELL_SECRET: undefined,
        REVIEWS_SHOPIFY_SHELL_URL: "https://app.example.org",
      }),
    ).toThrow(/REVIEWS_SHOPIFY_SHELL_URL/);
  });

  it("closes the rating and widget jobs once the app has written them", async () => {
    answer = { status: "written" };
    const t = await publishedReview("5001");
    expect(await t.openHostJobs()).toBeGreaterThan(0);
    await t.deps.ratingSync!.drainOutbox(t.tenantId);
    expect(await t.openHostJobs()).toBe(0);
    expect(writes).toMatchObject([{ kind: "rating", ratingCount: 1 }, { kind: "widget" }]);
  });

  it("still finishes a shopper's deletion when the store refuses the write", async () => {
    answer = { status: "refused", reason: "missing_scope" };
    const t = await publishedReview("5002");
    await t.deps.core.eraseReview(t.tenantId, t.reviewId);
    await expect(t.deps.core.finalizeErasure(t.tenantId, t.reviewId)).rejects.toThrow();
    await t.deps.ratingSync!.drainOutbox(t.tenantId);
    await t.deps.core.finalizeErasure(t.tenantId, t.reviewId);
    const { rows } = await w.pool.query("select scrubbed_at from review where id = $1", [
      t.reviewId,
    ]);
    expect(rows[0].scrubbed_at).not.toBeNull();
    // The jobs stay open, so the rating is corrected if permission comes later.
    expect(await t.openHostJobs()).toBeGreaterThan(0);
  });
});

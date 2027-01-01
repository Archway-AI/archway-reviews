// Storefront CORS over the real server: review submission and its media upload are open to any
// origin (M11), with the upload token header allowed, while no admin route ever is.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp, createNodeReviewsServer } from "../../src/runtime/server.ts";
import { createWorld, type World } from "../support/world.ts";

const secret = () => randomBytes(32).toString("base64");
const env = {
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: secret() }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: secret(),
  SENDER_HMAC_SECRET: secret(),
};

describe("storefront CORS for review submission and uploads", () => {
  let w: World;
  let http: ReturnType<typeof createNodeReviewsServer>;
  let base: string;
  let key: string;
  const reviewId = "00000000-0000-4000-8000-000000000001";

  beforeAll(async () => {
    w = await createWorld();
    const deps = composeReviewsApp(w.pool, parseRuntimeConfig(env), w.clock);
    http = createNodeReviewsServer({ ...deps, port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${(await http.start()).port}`;
    key = (await deps.core.createTenant({ host: "shopify", shopKey: "cors.myshopify.com" }))
      .publicKey;
  });

  afterAll(async () => {
    await http?.close();
    await w?.close();
  });

  const preflight = async (path: string) => {
    const res = await fetch(base + path, {
      method: "OPTIONS",
      headers: {
        origin: "https://shop.example",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type, x-upload-token",
      },
    });
    return {
      status: res.status,
      origin: res.headers.get("access-control-allow-origin"),
      methods: res.headers.get("access-control-allow-methods"),
      headers: res.headers.get("access-control-allow-headers"),
    };
  };

  it("lets a storefront preflight a review submission and a media upload with the upload token", async () => {
    expect(await preflight(`/v1/${key}/reviews`)).toEqual({
      status: 204,
      origin: "*",
      methods: "GET, POST, OPTIONS",
      headers: "content-type, x-upload-token",
    });
    expect(await preflight(`/v1/${key}/reviews/${reviewId}/media`)).toMatchObject({
      status: 204,
      origin: "*",
      methods: "POST, OPTIONS",
      headers: "content-type, x-upload-token",
    });
    expect(await preflight(`/v1/${key}/reviews/${reviewId}/vote`)).toMatchObject({
      status: 204,
      methods: "POST, OPTIONS",
    });
    expect(await preflight(`/v1/${key}/store-reviews`)).toMatchObject({
      status: 204,
      origin: "*",
      methods: "GET, POST, OPTIONS",
    });
    expect(await preflight(`/v1/${key}/products/p1/reviews`)).toMatchObject({
      status: 204,
      methods: "GET, OPTIONS",
    });
  });

  it("answers a cross-origin review POST with Access-Control-Allow-Origin: *", async () => {
    const res = await fetch(`${base}/v1/${key}/reviews`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://shop.example" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("answers a cross-origin store review POST with Access-Control-Allow-Origin: *", async () => {
    const res = await fetch(`${base}/v1/${key}/store-reviews`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://shop.example" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("never opens an admin or other non-storefront route to any origin", async () => {
    for (const path of [
      "/v1/admin/reviews",
      `/v1/admin/reviews/${reviewId}/vote`,
      `/v1/admin/reviews/${reviewId}/report`,
      `/v1/admin/reviews/${reviewId}/media`,
      "/v1/admin/products/ratings-batch",
      "/v1/config/reviews",
      `/v1/collect/token/reviews/${reviewId}/media`,
      "/v1/webhooks/reviews",
    ]) {
      const pre = await preflight(path);
      expect(pre.origin, `OPTIONS ${path}`).not.toBe("*");
      const post = await fetch(base + path, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: "{}",
      });
      expect(post.headers.get("access-control-allow-origin"), `POST ${path}`).not.toBe("*");
    }
  });
});

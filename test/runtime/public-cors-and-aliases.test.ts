// Every storefront route over the real Node server, in both spellings: `/v1/:publicKey/...` and its
// `/v1/public/:publicKey/...` alias answer the same preflight, the same methods, the same status,
// body, CORS and cache headers, and draw on the same rate limit (R37-08, R37-15).
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp, createNodeReviewsServer } from "../../src/runtime/server.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const secret = () => randomBytes(32).toString("base64");
const env = {
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: secret() }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: secret(),
  SENDER_HMAC_SECRET: secret(),
};

const PRODUCT = "mug";
const MISSING = "00000000-0000-4000-8000-00000000abcd";

type Call = { readonly method: "GET" | "POST"; readonly body?: unknown };

/**
 * The storefront contract: each path after the key, with the methods a browser may use on it.
 * `{review}` is a published review. A POST body is one the handler refuses or answers without
 * writing, so calling both spellings leaves the same state behind.
 */
const ROUTES: readonly { readonly path: string; readonly calls: readonly Call[] }[] = [
  { path: "reviews", calls: [{ method: "GET" }, { method: "POST", body: {} }] },
  { path: "reviews/{review}", calls: [{ method: "GET" }] },
  { path: "reviews/{review}/media", calls: [{ method: "POST", body: "not an image" }] },
  { path: "reviews/{review}/vote", calls: [{ method: "POST", body: { value: "sideways" } }] },
  { path: "reviews/{review}/report", calls: [{ method: "POST", body: { reason: 7 } }] },
  { path: `media/${MISSING}`, calls: [{ method: "GET" }] },
  { path: "products/ratings-batch", calls: [{ method: "POST", body: { productIds: [PRODUCT] } }] },
  { path: `products/${PRODUCT}/reviews`, calls: [{ method: "GET" }] },
  { path: `products/${PRODUCT}/qa`, calls: [{ method: "GET" }] },
  { path: `products/${PRODUCT}/questions`, calls: [{ method: "POST", body: {} }] },
  { path: `products/${PRODUCT}/attributes`, calls: [{ method: "GET" }] },
  { path: `products/${PRODUCT}/summary-ai`, calls: [{ method: "GET" }] },
  { path: `products/${PRODUCT}/topics`, calls: [{ method: "GET" }] },
  { path: `products/${PRODUCT}/fit-evidence`, calls: [{ method: "GET" }] },
  { path: `products/${PRODUCT}/custom-questions`, calls: [{ method: "GET" }] },
  { path: `products/${PRODUCT}/attribute-summary`, calls: [{ method: "GET" }] },
  { path: `products/${PRODUCT}/group-rollup`, calls: [{ method: "GET" }] },
  { path: `products/${PRODUCT}/group-reviews`, calls: [{ method: "GET" }] },
  { path: "store-reviews", calls: [{ method: "GET" }, { method: "POST", body: {} }] },
  { path: "telemetry", calls: [{ method: "POST", body: {} }] },
];

/** Routes that were a 404 in one spelling before R37-15; here each answers in both. */
const ONCE_DIVERGENT = new Set([
  "POST reviews",
  "GET store-reviews",
  "POST store-reviews",
  `GET products/${PRODUCT}/qa`,
  `GET products/${PRODUCT}/custom-questions`,
  `GET products/${PRODUCT}/attribute-summary`,
  `GET products/${PRODUCT}/group-rollup`,
  `GET products/${PRODUCT}/group-reviews`,
]);

const allowMethods = (calls: readonly Call[]) =>
  [...new Set(calls.map((call) => call.method)), "OPTIONS"].join(", ");

/** What a browser sees: status, body and every header that is not per request. */
async function observe(res: Response) {
  return {
    status: res.status,
    body: await res.text(),
    allowOrigin: res.headers.get("access-control-allow-origin"),
    allowMethods: res.headers.get("access-control-allow-methods"),
    allowHeaders: res.headers.get("access-control-allow-headers"),
    exposeHeaders: res.headers.get("access-control-expose-headers"),
    cacheControl: res.headers.get("cache-control"),
    surrogateKey: res.headers.get("surrogate-key"),
    contentType: res.headers.get("content-type"),
  };
}

async function startServer(w: World, overrides: Record<string, string> = {}) {
  const deps = composeReviewsApp(w.pool, parseRuntimeConfig({ ...env, ...overrides }), w.clock);
  const http = createNodeReviewsServer({ ...deps, port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${(await http.start()).port}`;
  return { deps, http, base };
}

describe("storefront routes answer identically at /v1/:publicKey and /v1/public/:publicKey", () => {
  let w: World;
  let server: Awaited<ReturnType<typeof startServer>>;
  let key: string;
  let reviewId: string;

  beforeAll(async () => {
    w = await createWorld();
    server = await startServer(w);
    const { deps } = server;
    const row = await deps.core.createTenant({ host: "shopify", shopKey: "alias.myshopify.com" });
    key = row.publicKey;
    await deps.billing.recordSubscriptionUpdate(row.id, { planTier: "growth", status: "ACTIVE" });
    ({ reviewId } = await deps.core.submitReview(
      row.id,
      reviewInput({ subject: { kind: "product", productId: PRODUCT } }),
    ));
    await w.decide(row.id, reviewId, { action: "publish" }, lead, "alias-publish");
  });

  afterAll(async () => {
    await server?.http.close();
    await w?.close();
  });

  const spellings = (path: string) => {
    const rest = path.replace("{review}", reviewId);
    return { canonical: `/v1/${key}/${rest}`, alias: `/v1/public/${key}/${rest}` };
  };

  const preflight = async (path: string, method: string) =>
    observe(
      await fetch(server.base + path, {
        method: "OPTIONS",
        headers: {
          origin: "https://shop.example",
          "access-control-request-method": method,
          "access-control-request-headers": "content-type, x-upload-token",
        },
      }),
    );

  const call = async (path: string, { method, body }: Call) =>
    observe(
      await fetch(server.base + path, {
        method,
        headers: {
          origin: "https://shop.example",
          ...(body === undefined
            ? {}
            : typeof body === "string"
              ? { "content-type": "image/jpeg" }
              : { "content-type": "application/json" }),
        },
        ...(body === undefined
          ? {}
          : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      }),
    );

  it.each(ROUTES)("preflights $path the same in both spellings", async ({ path, calls }) => {
    const { canonical, alias } = spellings(path);
    const expected = allowMethods(calls);
    for (const method of new Set(calls.map((c) => c.method))) {
      const [a, b] = [await preflight(canonical, method), await preflight(alias, method)];
      expect(a, `OPTIONS ${canonical}`).toMatchObject({
        status: 204,
        allowOrigin: "*",
        allowMethods: expected,
      });
      expect(b, `OPTIONS ${alias}`).toEqual(a);
    }
  });

  it.each(ROUTES)("serves $path the same in both spellings", async ({ path, calls }) => {
    const { canonical, alias } = spellings(path);
    for (const request of calls) {
      const a = await call(canonical, request);
      const b = await call(alias, request);
      const label = `${request.method} ${path}`;
      expect(a.allowOrigin, label).toBe("*");
      expect(b, `${label} alias`).toEqual(a);
      if (ONCE_DIVERGENT.has(label)) expect(a.status, label).not.toBe(404);
    }
  });

  it("serves the reads with data and their cache headers in both spellings", async () => {
    for (const path of ["reviews", "reviews/{review}", `products/${PRODUCT}/reviews`]) {
      const { canonical, alias } = spellings(path);
      const a = await call(canonical, { method: "GET" });
      expect(a.status, path).toBe(200);
      expect(a.body, path).toContain(reviewId);
      expect(a.cacheControl, path).toMatch(/^public, /);
      expect(await call(alias, { method: "GET" }), path).toEqual(a);
    }
  });

  it("accepts a trailing slash on either spelling", async () => {
    const { canonical, alias } = spellings("store-reviews");
    const a = await preflight(`${canonical}/`, "POST");
    expect(a).toMatchObject({ status: 204, allowMethods: "GET, POST, OPTIONS" });
    expect(await preflight(`${alias}/`, "POST")).toEqual(a);
  });

  it("opens no other route to any origin, and no alias reaches a reserved route", async () => {
    for (const path of [
      "/v1/admin/reviews",
      "/v1/public/admin/reviews",
      "/v1/public/config/export",
      "/v1/public/collect/token/submit",
      "/v1/collect/token/reviews/x/media",
      "/v1/sample/reviews",
      "/v1/verify-review/reviews",
      "/v1/webhooks/reviews",
      "/v1/config/reviews",
      `/v1/${key}/qr/abc`,
      `/v1/public/${key}/unknown`,
      `/v1/${key}/products/${PRODUCT}/unknown`,
      "/v1/mcp",
    ]) {
      const pre = await fetch(server.base + path, {
        method: "OPTIONS",
        headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
      });
      expect(pre.headers.get("access-control-allow-origin"), `OPTIONS ${path}`).not.toBe("*");
      for (const method of ["GET", "POST"]) {
        const res = await fetch(server.base + path, {
          method,
          headers: { origin: "https://evil.example", "content-type": "application/json" },
          ...(method === "POST" ? { body: "{}" } : {}),
        });
        expect(res.headers.get("access-control-allow-origin"), `${method} ${path}`).not.toBe("*");
      }
    }
    const admin = await fetch(`${server.base}/v1/public/admin/reviews`);
    expect(admin.status).toBe(404);
  });

  it("gives a method the route does not take no CORS grant in either spelling", async () => {
    const { canonical, alias } = spellings("reviews/{review}");
    const a = await call(canonical, { method: "POST", body: {} });
    expect(a.status).toBe(404);
    expect(a.allowOrigin).toBeNull();
    expect(await call(alias, { method: "POST", body: {} })).toEqual(a);
  });
});

describe("both spellings draw on one rate limit", () => {
  let w: World;
  let server: Awaited<ReturnType<typeof startServer>>;
  let key: string;

  beforeAll(async () => {
    w = await createWorld();
    server = await startServer(w, {
      PUBLIC_READ_RATE_LIMIT_PER_MINUTE: "2",
      PUBLIC_WRITE_IP_RATE_LIMIT_PER_MINUTE: "2",
    });
    key = (await server.deps.core.createTenant({ host: "shopify", shopKey: "limit.myshopify.com" }))
      .publicKey;
  });

  afterAll(async () => {
    await server?.http.close();
    await w?.close();
  });

  const statuses = async (paths: readonly string[], init: RequestInit = {}) => {
    const out: { status: number; allowOrigin: string | null; expose: string | null }[] = [];
    for (const path of paths) {
      const res = await fetch(server.base + path, {
        ...init,
        headers: { origin: "https://shop.example", ...init.headers },
      });
      await res.body?.cancel();
      out.push({
        status: res.status,
        allowOrigin: res.headers.get("access-control-allow-origin"),
        expose: res.headers.get("access-control-expose-headers"),
      });
    }
    return out;
  };

  it("refuses the third read whichever spelling the first two used", async () => {
    const [first, second, third] = await statuses([
      `/v1/${key}/products/${PRODUCT}/custom-questions`,
      `/v1/public/${key}/products/${PRODUCT}/custom-questions`,
      `/v1/${key}/products/${PRODUCT}/group-rollup`,
    ]);
    expect(first?.status).not.toBe(429);
    expect(second?.status).not.toBe(429);
    expect(third).toEqual({ status: 429, allowOrigin: "*", expose: "Retry-After" });
  });

  it("refuses the third question whichever spelling the first two used", async () => {
    const init: RequestInit = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    };
    const [first, second, third] = await statuses(
      [
        `/v1/public/${key}/products/${PRODUCT}/questions`,
        `/v1/${key}/products/${PRODUCT}/questions`,
        `/v1/public/${key}/products/${PRODUCT}/questions`,
      ],
      init,
    );
    expect(first?.status).not.toBe(429);
    expect(second?.status).not.toBe(429);
    expect(third?.status).toBe(429);
    expect(third?.allowOrigin).toBe("*");
  });
});

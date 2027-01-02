import { randomBytes, randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { createAdminAuthenticator } from "../../src/api/auth.ts";
import { createCommerceCheckoutBlocksHandler } from "../../src/api/checkout-blocks.ts";
import { createMemoryNonceStore } from "../../src/api/console-auth.ts";
import { createMcpHttpHandler, createReviewsMcpServer } from "../../src/api/mcp.ts";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import {
  adminRequestRateGate,
  publicEndpointRateGate,
  type SharedRateLimit,
} from "../../src/api/rate-limit.ts";
import { resolveEntitlements } from "../../src/domain/billing.ts";
import { DEFAULT_WIDGET_THEME, publicWidgetTheme } from "../../src/domain/widget-theme.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp, createNodeReviewsServer } from "../../src/runtime/server.ts";
import { HostAdapterError, postAdminGraphql } from "../../src/service/host-rating-adapters.ts";
import { createS3MediaStorage } from "../../src/service/media-storage.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createRatingSyncService } from "../../src/service/rating-sync.ts";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import { withRepeatableReadTenantTransaction, withTransaction } from "../../src/store/db.ts";
import { findReviewsByOrderAndProducts } from "../../src/store/requests.ts";
import { createWorld, lead, reviewInput, TestClock } from "../support/world.ts";

const secret = () => randomBytes(32).toString("base64");

const fetch429Mock: typeof fetch = async () =>
  new Response("rate limited", { status: 429, headers: { "retry-after": "12" } });

const fetchThrottledMock: typeof fetch = async () =>
  Response.json({
    errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
    extensions: {
      cost: {
        requestedQueryCost: 500,
        throttleStatus: { currentlyAvailable: 100, restoreRate: 50 },
      },
    },
  });

function baseEnv() {
  return {
    DATABASE_URL: "postgresql://localhost/reviews",
    APP_BASE_URL: "https://reviews.example.org",
    KEYRING_JSON: JSON.stringify({ primary: secret() }),
    KEYRING_PRIMARY_KEY_ID: "primary",
    CHECKOUT_SIGNING_SECRET: secret(),
    SENDER_HMAC_SECRET: secret(),
  };
}

describe("Wave 3 security, DDoS and runtime performance hardening", () => {
  it("scales memory nonce store past 10k nonces in O(1) while rejecting active replays", () => {
    let now = 1_000_000;
    const store = createMemoryNonceStore({ nowMs: () => now });
    for (let i = 0; i < 15_000; i += 1) {
      expect(store.consume(`nonce-${i}`, 60_000)).toBe(true);
    }
    expect(store.consume("nonce-0", 60_000)).toBe(false);
    expect(store.consume("nonce-14999", 60_000)).toBe(false);
    now += 61_000;
    expect(store.consume("nonce-0", 60_000)).toBe(true);
  });

  it("accepts ADMIN_HMAC_SECRET with HTTP_WORKERS > 1 in production", () => {
    // Admin HMAC nonces live in Postgres, so every worker shares one replay guard.
    const env = { ...baseEnv(), NODE_ENV: "production", ADMIN_HMAC_SECRET: secret() };
    const config = parseRuntimeConfig({
      ...env,
      HTTP_WORKERS: "2",
      MEDIA_STORAGE_DIR: "/srv/reviews-media",
    });
    expect(config.httpWorkers).toBe(2);
    expect(config.adminHmacSecret).toBe(env.ADMIN_HMAC_SECRET);
  });

  it("degrades shared rate limiter IPC failures to HTTP 503 with Retry-After", async () => {
    const brokenShared: SharedRateLimit = Object.assign(
      async () => {
        throw new Error("The cluster primary did not answer in time");
      },
      {
        checkAll: async () => {
          throw new Error("The cluster primary did not answer in time");
        },
      },
    );
    const req = new Request("https://reviews.example.org/v1/admin/setup", {
      headers: { "x-forwarded-for": "203.0.113.10" },
    });
    const adminGate = adminRequestRateGate(600, brokenShared)!;
    const adminRes = await adminGate(req);
    expect(adminRes?.status).toBe(503);
    expect(adminRes?.headers.get("retry-after")).toBe("1");

    const pubGate = publicEndpointRateGate("webhooks", 1200, brokenShared)!;
    const pubRes = await pubGate(req);
    expect(pubRes?.status).toBe(503);
    expect(pubRes?.headers.get("retry-after")).toBe("1");
  });

  it("verifies commerce-render HMAC before hitting Postgres tenant lookup", async () => {
    const resolveTenant = vi.fn(async () => ({
      tenantId: randomUUID(),
      signingSecret: "static-commerce-secret",
    }));
    const clock = new TestClock();
    const handler = createCommerceCheckoutBlocksHandler({
      cro: { renderBlocks: vi.fn() } as never,
      resolveTenant,
      signingSecret: "static-commerce-secret",
      clock,
    });
    const nowSec = Math.floor(clock.now().getTime() / 1000);
    const res = await handler(
      new Request("https://reviews.example.org/v1/checkout-blocks/commerce-render", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-archway-client-id": "client-1",
          "x-archway-org-id": randomUUID(),
          "x-archway-timestamp": String(nowSec),
          "x-archway-signature": `v1=${"0".repeat(64)}`,
        },
        body: JSON.stringify({ orgId: "x", clientId: "client-1" }),
      }),
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid_signature" });
    expect(resolveTenant).not.toHaveBeenCalled();
  });

  it("destroys poisoned PG connections when rollback fails", async () => {
    const rollbackErr = new Error("connection lost during rollback");
    for (const run of [
      (pool: pg.Pool) =>
        withTransaction(pool, async () => {
          throw new Error("boom");
        }),
      (pool: pg.Pool) =>
        withRepeatableReadTenantTransaction(pool, randomUUID(), async () => {
          throw new Error("boom");
        }),
    ]) {
      const release = vi.fn();
      const client = {
        query: vi.fn(async (sql: string) => {
          if (sql === "rollback") throw rollbackErr;
          return { rows: [], rowCount: 0 };
        }),
        release,
      };
      const pool = { connect: vi.fn(async () => client) } as unknown as pg.Pool;
      await expect(run(pool)).rejects.toThrow("boom");
      expect(release).toHaveBeenCalledExactlyOnceWith(rollbackErr);
    }
  });

  it("pre-checks public key syntax, coalesces concurrent lookups and caches misses for 5s", async () => {
    let now = 1_000_000;
    const queries: string[] = [];
    const pool = {
      query: vi.fn(async (_sql: string, params: unknown[]) => {
        queries.push(String(params[0]));
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { rows: [] };
      }),
    } as unknown as pg.Pool;

    const reads = createPublicReads(pool, { now: () => now, negativeCacheTtlMs: 5_000 });
    // Invalid syntax hits zero DB queries.
    expect(await reads.tenantForKey("not-a-valid-key")).toBeNull();
    expect(queries).toHaveLength(0);

    // 10 concurrent lookups for the same valid-syntax unknown key issue 1 query total.
    const unknownKey = "pk_unknown_singleflight_01";
    const results = await Promise.all(
      Array.from({ length: 10 }, () => reads.tenantForKey(unknownKey)),
    );
    expect(results.every((r) => r === null)).toBe(true);
    expect(queries).toEqual([unknownKey]);

    // Subsequent lookup within 5s hits negative cache (0 DB queries).
    now += 4_500;
    expect(await reads.tenantForKey(unknownKey)).toBeNull();
    expect(queries).toHaveLength(1);

    // After 5s expiry, re-queries DB.
    now += 600;
    expect(await reads.tenantForKey(unknownKey)).toBeNull();
    expect(queries).toHaveLength(2);
  });

  it("streams S3 media blobs without buffering into memory", async () => {
    const payload = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    const storage = createS3MediaStorage({
      endpoint: "https://s3.example.test",
      bucket: "reviews-media",
      region: "auto",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      clock: new TestClock(),
      fetchImpl: async () =>
        new Response(payload, {
          status: 200,
          headers: { "content-type": "image/jpeg", "content-length": String(payload.byteLength) },
        }),
    });
    const streamed = await storage.getMediaBlobStream("t/img.jpg");
    expect(streamed?.mimeType).toBe("image/jpeg");
    expect(streamed?.contentLength).toBe(payload.byteLength);
    expect(streamed?.stream).toBeInstanceOf(ReadableStream);
    const bytes = new Uint8Array(await new Response(streamed!.stream).arrayBuffer());
    expect(bytes).toEqual(payload);

    const handler = createPublicReadHandler({
      pool: {} as pg.Pool,
      reads: {
        tenantForKey: async () => randomUUID(),
        review: async () => null,
        productPage: async () => ({
          reviews: [],
          summary: {
            count: 0,
            average: null,
            histogram: { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 },
          },
          filteredCount: 0,
          nextCursor: null,
          config: {
            pageSize: 10,
            showVerifiedBadge: true,
            showPhotos: true,
            richSnippetsProductJsonLd: true,
            theme: publicWidgetTheme(DEFAULT_WIDGET_THEME),
          },
        }),
        productWidgetBundle: async () => {
          throw new Error("not used by the media route");
        },
        feed: async () => {
          throw new Error("not used by the media route");
        },
        productRatings: async () => ({}),
        widgets: async () => {
          throw new Error("not used by the media route");
        },
        publishedMediaBlobRef: async () => ({
          id: randomUUID(),
          reviewId: randomUUID(),
          kind: "image",
          storageKey: "t/img.jpg",
          mimeType: "image/jpeg",
        }),
      },
      getMediaBlobStream: storage.getMediaBlobStream,
    });
    const res = await handler(
      new Request(`https://reviews.example.org/v1/pk_stream_test_1234/media/${randomUUID()}`),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(payload.byteLength));
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(payload);
  });

  it("parses Shopify 429 Retry-After and GraphQL THROTTLED errors into backoff metadata", async () => {
    const session = {
      graphqlEndpoint: "https://shop.myshopify.com/admin/api/{version}/graphql.json",
      accessToken: "shpat_secret_never_echoed",
    };
    await expect(
      postAdminGraphql(fetch429Mock, session, "2026-10", "query { shop { id } }", {}),
    ).rejects.toMatchObject({
      name: "HostAdapterError",
      code: "throttled",
      throttled: true,
      retryAfterMs: 12_000,
    });

    await expect(
      postAdminGraphql(fetchThrottledMock, session, "2026-10", "query { shop { id } }", {}),
    ).rejects.toMatchObject({
      name: "HostAdapterError",
      code: "graphql_errors",
      throttled: true,
      retryAfterMs: 8_000,
    });
  });

  it("deduplicates MCP entitlements per JSON-RPC call, wraps AI summary as untrusted and bounds import concurrency", async () => {
    const fullEntitlements = resolveEntitlements({ planTier: "scale", status: "active" });
    const getEntitlements = vi.fn(async () => fullEntitlements);
    let releaseImport!: () => void;
    const importStarted = new Promise<void>((resolve) => {
      releaseImport = resolve;
    });
    let finishImport!: () => void;
    const importGate = new Promise<void>((resolve) => {
      finishImport = resolve;
    });

    const mcp = createReviewsMcpServer({
      core: {} as never,
      cro: {} as never,
      requests: { healthCard: vi.fn() },
      replies: {} as never,
      importer: {
        importPowerReviewsXml: vi.fn(async () => {
          releaseImport();
          await importGate;
          return {
            batchId: randomUUID(),
            source: "powerreviews_xml",
            totalRows: 0,
            created: 0,
            publishedOnImport: 0,
            queuedForModeration: 0,
            merged: 0,
            remoderationOpened: 0,
            tombstoneSkipped: 0,
            unmappedCount: 0,
          };
        }),
      } as never,
      qaAndAi: {
        getProductAiSummary: vi.fn(async () => ({
          productId: "prod-1",
          summaryText: "Customers mention warmth.",
          pros: ["Warm"],
          cons: [],
          reviewCount: 4,
          generatedAt: "2026-12-01T00:00:00.000Z",
        })),
      } as never,
      getEntitlements,
    });

    const tenantId = randomUUID();
    const http = createMcpHttpHandler({
      mcp,
      authenticate: async () => ({ tenantId, actor: lead }),
    });

    const rpcRes = await http(
      new Request("https://reviews.example.org/v1/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "reviews_ai_summary_get", arguments: { productId: "prod-1" } },
        }),
      }),
    );
    expect(rpcRes.status).toBe(200);
    const rpcBody = await rpcRes.json();
    expect(rpcBody).toMatchObject({
      result: {
        structuredContent: {
          untrustedUserContent: true,
          data: { productId: "prod-1" },
        },
      },
    });
    expect(getEntitlements).toHaveBeenCalledTimes(1);

    // Concurrent import on same tenant is rejected with rate_limited (concurrency_limit).
    const first = mcp.callTool({ tenantId, actor: lead }, "reviews_import_batch", {
      format: "powerreviews_xml",
      payload: "<reviews/>",
    });
    await importStarted;
    await expect(
      mcp.callTool({ tenantId, actor: lead }, "reviews_import_batch", {
        format: "powerreviews_xml",
        payload: "<reviews/>",
      }),
    ).rejects.toMatchObject({ code: "rate_limited" });
    finishImport();
    await first;
  });

  it("rate-limits checkout-render variants, customer-account, webhooks and coalesces /readyz", async () => {
    const w = await createWorld();
    try {
      const checkReady = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return true;
      });
      const app = createReviewsAppHandler({
        ...composeReviewsApp(w.pool, parseRuntimeConfig(baseEnv()), w.clock),
        authenticateAdmin: async () => null,
        publicEndpointRateLimitPerMinute: 1,
        checkoutRenderRateLimitPerMinute: 1,
        checkReady,
        readyCacheTtlMs: 2_000,
      });

      // Single-flight + TTL cache on /readyz.
      const readyResponses = await Promise.all([
        app(new Request("https://reviews.example.org/readyz")),
        app(new Request("https://reviews.example.org/readyz")),
        app(new Request("https://reviews.example.org/api/ready")),
      ]);
      expect(readyResponses.every((r) => r.status === 200)).toBe(true);
      expect(checkReady).toHaveBeenCalledTimes(1);
      expect((await app(new Request("https://reviews.example.org/readyz"))).status).toBe(200);
      expect(checkReady).toHaveBeenCalledTimes(1);

      const post = (path: string, method = "POST") =>
        app(
          new Request(`https://reviews.example.org${path}`, {
            method,
            headers: { "x-forwarded-for": "203.0.113.55" },
          }),
        );

      // All three checkout-render variants share the checkout-render family budget.
      expect((await post("/v1/checkout-blocks/shopify-render")).status).not.toBe(429);
      expect((await post("/v1/checkout-blocks/commerce-render")).status).toBe(429);

      // Customer account and webhooks each have dedicated per-IP budgets.
      expect((await post("/v1/customer-account/orders/ord-1/reviews", "GET")).status).not.toBe(429);
      expect((await post("/v1/customer-account/orders/ord-2/reviews", "GET")).status).toBe(429);

      expect((await post("/v1/webhooks/shopify")).status).not.toBe(429);
      expect((await post("/v1/webhooks/shopify")).status).toBe(429);
    } finally {
      await w.close();
    }
  });

  it("batches customer-account order reviews, short-circuits throttled rating sync, and enforces worker tick budgets", async () => {
    const w = await createWorld();
    try {
      const t1 = await w.tenant("batch-shop-1.myshopify.com");
      const t2 = await w.liveTenant("batch-shop-2.myshopify.com");

      // Submit reviews across 3 products on one order; erase one to confirm exclusion.
      const r1 = await w.core.submitReview(
        t1.id,
        reviewInput({
          subject: { kind: "product", productId: "p-1" },
          order: { orderId: "ord-batch", lineItemId: "li-1" },
        }),
      );
      await w.decide(t1.id, r1.reviewId, { action: "publish" }, lead, "pub-p1");
      const r2 = await w.core.submitReview(
        t1.id,
        reviewInput({
          subject: { kind: "product", productId: "p-2" },
          order: { orderId: "ord-batch", lineItemId: "li-2" },
        }),
      );
      const r3 = await w.core.submitReview(
        t1.id,
        reviewInput({
          subject: { kind: "product", productId: "p-3" },
          order: { orderId: "ord-batch", lineItemId: "li-3" },
        }),
      );
      await w.core.eraseReview(t1.id, r3.reviewId);

      const batch = await withTransaction(w.pool, async (db) => {
        await db.query("select set_config('app.workspace_id', $1, true)", [t1.id]);
        return findReviewsByOrderAndProducts(db, t1.id, "ord-batch", ["p-1", "p-2", "p-3", "p-4"]);
      });
      expect(batch.get("p-1")?.state).toBe("published");
      expect(batch.get("p-2")?.id).toBe(r2.reviewId);
      expect(batch.get("p-3")).toBeUndefined();
      expect(batch.get("p-4")).toBeUndefined();

      // Throttle short-circuit in rating-sync: 3 products pending, product #1 returns 429 -> stops after 1 call.
      for (const pid of ["sync-p1", "sync-p2", "sync-p3"]) {
        const sub = await w.core.submitReview(
          t2.id,
          reviewInput({
            subject: { kind: "product", productId: pid },
            order: { orderId: `ord-${pid}`, lineItemId: `li-${pid}` },
          }),
        );
        await w.decide(t2.id, sub.reviewId, { action: "publish" }, lead, `pub-${pid}`);
      }
      let throttleMode = true;
      const hostCalls: string[] = [];
      const sync = createRatingSyncService({
        pool: w.pool,
        clock: w.clock,
        core: w.core,
        writeHostMetafields: async (payload) => {
          hostCalls.push(payload.productId);
          if (throttleMode) {
            throw new HostAdapterError("throttled", "429", undefined, {
              throttled: true,
              retryAfterMs: 10_000,
            });
          }
        },
      });
      await expect(sync.drainOutbox(t2.id)).rejects.toThrow("429");
      expect(hostCalls).toHaveLength(1);

      // Within the 10s backoff window, another drain does NOT hammer Shopify.
      throttleMode = false;
      w.clock.advance(5_000);
      await sync.drainOutbox(t2.id);
      expect(hostCalls).toHaveLength(1);

      // Once backoff expires, all 3 products sync cleanly.
      w.clock.advance(6_000);
      await sync.drainOutbox(t2.id);
      expect(hostCalls).toHaveLength(4);

      // Worker tick budget stops after 1st tenant and resumes on the next tick.
      let wall = 0;
      const syncedTenants: string[] = [];
      const runner = createReviewsWorkerRunner({
        pool: w.pool,
        clock: w.clock,
        core: {
          sweepDeadlines: async (tid) => {
            syncedTenants.push(tid);
            wall += 150;
            return [];
          },
        },
        cro: { refreshDailyRollups: async () => ({ upsertedRows: 0 }) },
        requests: null,
        tickBudgetMs: 100,
        wallNowMs: () => wall,
      });
      const firstTick = await runner.runTick();
      expect(firstTick.tenantsProcessed).toBe(1);
      const secondTick = await runner.runTick();
      expect(secondTick.tenantsProcessed).toBe(1);
      expect(new Set(syncedTenants)).toEqual(new Set([t1.id, t2.id]));
    } finally {
      await w.close();
    }
  });

  it("rejects GET with body at the Node edge and avoids buffering unauthenticated 12 MiB MCP posts", async () => {
    const w = await createWorld();
    const deps = composeReviewsApp(w.pool, parseRuntimeConfig(baseEnv()), w.clock);
    const http = createNodeReviewsServer({
      ...deps,
      port: 0,
      host: "127.0.0.1",
      authenticateAdmin: createAdminAuthenticator({
        adminHmacSecret: secret(),
        clock: w.clock,
      }),
    });
    try {
      const { port } = await http.start();
      const getWithBody = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            path: "/healthz",
            method: "GET",
            headers: { "content-length": "5" },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end("hello");
      });
      expect(getWithBody).toBe(400);

      // Fake Bearer on large-body route streams lazily and returns 401 before buffering body.
      const unauthLarge = await fetch(`http://127.0.0.1:${port}/v1/mcp`, {
        method: "POST",
        headers: {
          authorization: "Bearer header.payload.sig",
          "content-type": "application/json",
        },
        body: JSON.stringify({ payload: "x".repeat(2 * 1024 * 1024) }),
      });
      expect(unauthLarge.status).toBe(401);
    } finally {
      await http.close();
      await w.close();
    }
  });
});

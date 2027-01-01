import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp, createNodeReviewsServer } from "../../src/runtime/server.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const secret = () => randomBytes(32).toString("base64");
const env = {
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: APP,
  KEYRING_JSON: JSON.stringify({ primary: secret() }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: secret(),
  SENDER_HMAC_SECRET: secret(),
};

interface Tenant {
  readonly id: string;
  readonly publicKey: string;
}

interface Page {
  reviews: {
    id: string;
    subjectKind: string;
    productId: string | null;
    rating: number;
    body: string;
    verifiedBuyer: boolean;
    replies: { body: string }[];
  }[];
  summary: {
    average: number | null;
    count: number;
    verifiedCount: number;
    histogram: Record<string, number>;
  };
  nextCursor: string | null;
}

describe("store reviews public API", () => {
  let w: World;
  let appPool: pg.Pool;
  let deps: ReturnType<typeof composeReviewsApp>;
  let handle: (request: Request) => Promise<Response>;
  let a: Tenant;
  let b: Tenant;
  let empty: Tenant;
  const ids: Record<string, string> = {};
  let ipCounter = 0;

  const freshIp = () => `198.51.100.${(ipCounter += 1)}`;
  const get = (publicKey: string, query = "", ip = freshIp()) =>
    handle(
      new Request(`${APP}/v1/${publicKey}/store-reviews${query}`, {
        headers: { "x-forwarded-for": ip },
      }),
    );
  const post = (publicKey: string, body: unknown, ip = freshIp()) =>
    handle(
      new Request(`${APP}/v1/${publicKey}/store-reviews`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": ip },
        body: JSON.stringify(body),
      }),
    );
  const getPage = async (publicKey: string, query = ""): Promise<Page> => {
    const res = await get(publicKey, query);
    expect(res.status).toBe(200);
    return (await res.json()) as Page;
  };

  async function make(
    tenant: Tenant,
    name: string,
    options: {
      kind?: "store" | "product";
      rating: number;
      verified?: boolean;
      state?: "published" | "pending" | "rejected" | "unpublished";
      advanceMs?: number;
    },
  ): Promise<string> {
    w.clock.advance(options.advanceMs ?? 1000);
    const verified = options.verified === true;
    const { reviewId } = await w.core.submitReview(
      tenant.id,
      reviewInput({
        subject:
          options.kind === "product" ? { kind: "product", productId: "prod-1" } : { kind: "store" },
        content: { title: name, body: `Tea ${name} arrived on time.`, rating: options.rating },
        author: { displayName: name },
        order: { orderId: `order-${name}`, lineItemId: `li-${name}` },
        ...(verified
          ? { verification: { status: "verified_buyer", method: "order_match" } as const }
          : {}),
      }),
    );
    ids[name] = reviewId;
    const state = options.state ?? "published";
    const quote = { kind: "span" as const, quote: "Tea" };
    if (state === "pending") return reviewId;
    if (state === "rejected") {
      await w.decide(
        tenant.id,
        reviewId,
        { action: "reject", reason: "unrelated", evidence: quote },
        lead,
        `${name}-r`,
      );
      return reviewId;
    }
    await w.decide(tenant.id, reviewId, { action: "publish" }, lead, `${name}-p`);
    if (state === "unpublished") {
      await w.decide(
        tenant.id,
        reviewId,
        { action: "unpublish", reason: "unrelated", evidence: quote },
        lead,
        `${name}-u`,
      );
    }
    return reviewId;
  }

  async function rowsFor(tenantId: string, where: string): Promise<{ id: string }[]> {
    const { rows } = await w.pool.query<{ id: string }>(
      `select id from review where tenant_id = $1 and ${where} order by submitted_at desc, id desc`,
      [tenantId],
    );
    return rows;
  }

  beforeAll(async () => {
    w = await createWorld();
    appPool = await reviewsAppPool(w.pool, 4);
    deps = composeReviewsApp(appPool, parseRuntimeConfig(env), w.clock);
    handle = createReviewsAppHandler(deps);
    a = await w.tenant();
    b = await w.tenant();
    empty = await w.tenant();

    await make(a, "s5v", { rating: 5, verified: true });
    await make(a, "s5", { rating: 5 });
    await make(a, "s4v", { rating: 4, verified: true });
    await make(a, "s3", { rating: 3 });
    await make(a, "s1", { rating: 1 });
    await make(a, "pending", { rating: 2, state: "pending" });
    await make(a, "rejected", { rating: 2, state: "rejected" });
    await make(a, "unpublished", { rating: 2, state: "unpublished" });
    await make(a, "p1", { kind: "product", rating: 1, verified: true });
    await make(a, "p2", { kind: "product", rating: 1 });
    await w.pool.query(
      `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at)
       values ($1, $2, true, false, 'Thanks for the kind words', 'person-lead', now()),
              ($1, $2, false, false, 'internal only', 'person-lead', now())`,
      [a.id, ids["s5v"]],
    );

    await make(b, "b-store", { rating: 2 });
    await make(b, "b-product", { kind: "product", rating: 5 });
  });

  afterAll(async () => {
    await appPool.end();
    await w.close();
  });

  describe("GET /v1/:publicKey/store-reviews", () => {
    it("returns only published store reviews, newest first, with an exact summary", async () => {
      const page = await getPage(a.publicKey, "?limit=50");
      expect(page.reviews.map((r) => r.id)).toEqual(
        [ids["s1"], ids["s3"], ids["s4v"], ids["s5"], ids["s5v"]].map((id) => id as string),
      );
      expect(page.reviews.every((r) => r.subjectKind === "store" && r.productId === null)).toBe(
        true,
      );
      expect(page.summary).toEqual({
        average: 3.6,
        count: 5,
        verifiedCount: 2,
        histogram: { "1": 1, "2": 0, "3": 1, "4": 1, "5": 2 },
      });
      expect(page.nextCursor).toBeNull();
      expect(page.reviews.map((r) => r.verifiedBuyer)).toEqual([false, false, true, false, true]);
    });

    it("shows replies marked for the site and no others, in the same shape as product reviews", async () => {
      const page = await getPage(a.publicKey, "?limit=50");
      const withReply = page.reviews.find((r) => r.id === ids["s5v"]);
      expect(withReply?.replies.map((r) => r.body)).toEqual(["Thanks for the kind words"]);
      expect(Object.keys(page.reviews[0] ?? {}).toSorted()).toEqual([
        "attributes",
        "authorName",
        "body",
        "helpfulNoCount",
        "helpfulYesCount",
        "id",
        "incentiveDisclosed",
        "insiderLabel",
        "language",
        "media",
        "productId",
        "productTitle",
        "productUrl",
        "rating",
        "replies",
        "subjectKind",
        "submittedAt",
        "title",
        "verifiedBuyer",
      ]);
      // A store review names no product.
      expect(page.reviews[0]).toMatchObject({ productTitle: null, productUrl: null });
    });

    it("returns an empty page and a null average for a shop with no store reviews", async () => {
      const page = await getPage(empty.publicKey);
      expect(page).toEqual({
        reviews: [],
        summary: {
          average: null,
          count: 0,
          verifiedCount: 0,
          histogram: { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 },
        },
        nextCursor: null,
      });
    });

    it("never returns another shop's store reviews, and counts only its own", async () => {
      const pageB = await getPage(b.publicKey);
      expect(pageB.reviews.map((r) => r.id)).toEqual([ids["b-store"]]);
      expect(pageB.summary).toMatchObject({ count: 1, average: 2, verifiedCount: 0 });
      const pageA = await getPage(a.publicKey, "?limit=50");
      expect(pageA.reviews.map((r) => r.id)).not.toContain(ids["b-store"]);
      const cursorOfA = (await getPage(a.publicKey, "?limit=1")).nextCursor;
      expect(cursorOfA).not.toBeNull();
      const crossed = await getPage(b.publicKey, `?cursor=${cursorOfA}`);
      expect(crossed.reviews.map((r) => r.id)).not.toContain(ids["s1"]);
      expect(crossed.reviews.every((r) => r.id === ids["b-store"])).toBe(true);
    });

    it("keeps store reviews out of product reviews and product reviews out of store reviews", async () => {
      const productPage = (await (
        await handle(
          new Request(`${APP}/v1/${a.publicKey}/products/prod-1/reviews?limit=50`, {
            headers: { "x-forwarded-for": freshIp() },
          }),
        )
      ).json()) as Page;
      expect(productPage.reviews.map((r) => r.id).toSorted()).toEqual(
        [ids["p1"], ids["p2"]].map((id) => id as string).toSorted(),
      );
      expect(productPage.summary).toMatchObject({ count: 2, average: 1 });
      const storeIds = (await getPage(a.publicKey, "?limit=50")).reviews.map((r) => r.id);
      expect(storeIds).not.toContain(ids["p1"]);
      expect(storeIds).not.toContain(ids["p2"]);
    });

    it("pages by cursor with no duplicates and no gaps, including reviews that share a timestamp", async () => {
      const shop = await w.tenant();
      await make(shop, "c1", { rating: 5 });
      await make(shop, "c2", { rating: 4, advanceMs: 0 });
      await make(shop, "c3", { rating: 3, advanceMs: 0 });
      await make(shop, "c4", { rating: 2 });
      await make(shop, "c5", { rating: 1, advanceMs: 0 });
      await make(shop, "c6", { rating: 5 });
      await make(shop, "c7", { rating: 4 });
      const expected = (
        await rowsFor(shop.id, "subject_kind = 'store' and state = 'published'")
      ).map((r) => r.id);
      expect(expected).toHaveLength(7);

      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page: Page = await getPage(
          shop.publicKey,
          `?limit=3${cursor ? `&cursor=${cursor}` : ""}`,
        );
        expect(page.summary.count).toBe(7);
        seen.push(...page.reviews.map((r) => r.id));
        cursor = page.nextCursor;
        pages += 1;
        expect(page.reviews.length).toBeLessThanOrEqual(3);
      } while (cursor && pages < 10);
      expect(pages).toBe(3);
      expect(seen).toEqual(expected);
      expect(new Set(seen).size).toBe(7);
    });

    it("clamps the limit and answers 400 for a bad cursor", async () => {
      expect((await getPage(a.publicKey, "?limit=-3")).reviews).toHaveLength(1);
      expect((await getPage(a.publicKey, "?limit=0")).reviews).toHaveLength(5);
      expect((await getPage(a.publicKey, "?limit=9999")).reviews).toHaveLength(5);
      for (const cursor of [
        "nope",
        "e30",
        Buffer.from('{"t":"x","id":"y"}').toString("base64url"),
      ]) {
        const res = await get(a.publicKey, `?cursor=${cursor}`);
        expect(res.status).toBe(400);
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(await res.json()).toEqual({ error: "bad_request" });
      }
    });

    it("answers 404 for an unknown key, a malformed key and another tenant's id used as a key", async () => {
      for (const key of ["pk_unknownunknown", "nope", "%zz", a.id]) {
        const res = await get(key);
        expect([key, res.status]).toEqual([key, 404]);
        expect(res.headers.get("cache-control")).toBe("no-store");
      }
    });

    it("answers 404 when the shop is uninstalled", async () => {
      const gone = await w.tenant();
      await make(gone, "gone1", { rating: 5 });
      expect((await get(gone.publicKey)).status).toBe(200);
      await w.pool.query("update tenant set uninstalled_at = now() where id = $1", [gone.id]);
      const fresh = createReviewsAppHandler(
        composeReviewsApp(appPool, parseRuntimeConfig(env), w.clock),
      );
      const res = await fresh(
        new Request(`${APP}/v1/${gone.publicKey}/store-reviews`, {
          headers: { "x-forwarded-for": freshIp() },
        }),
      );
      expect(res.status).toBe(404);
    });

    it("sends the product-read cache headers with the keys the CDN purge emits for a store review", async () => {
      const res = await get(a.publicKey, "?limit=2");
      const page = (await res.json()) as Page;
      expect(res.headers.get("cache-control")).toBe("public, max-age=60, s-maxage=300");
      expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      const keys = [`store:${a.id}`, ...page.reviews.map((r) => `review:${r.id}`)];
      expect(res.headers.get("surrogate-key")).toBe(keys.join(" "));
      expect(res.headers.get("cache-tag")).toBe(keys.join(","));
      const empty404 = await get(empty.publicKey);
      expect(empty404.headers.get("surrogate-key")).toBe(`store:${empty.id}`);
    });

    it("only answers GET and POST on the exact path", async () => {
      for (const [method, path] of [
        ["DELETE", `/v1/${a.publicKey}/store-reviews`],
        ["PUT", `/v1/${a.publicKey}/store-reviews`],
        ["GET", `/v1/${a.publicKey}/store-reviews/${ids["s1"]}`],
      ] as const) {
        const res = await handle(new Request(APP + path, { method }));
        expect([method, path, res.status]).toEqual([method, path, 404]);
      }
    });

    it("is refused over the shared public read budget before any database read", async () => {
      const limited = createReviewsAppHandler(
        composeReviewsApp(
          appPool,
          parseRuntimeConfig({ ...env, PUBLIC_READ_RATE_LIMIT_PER_MINUTE: "2" }),
          w.clock,
        ),
      );
      const ip = "203.0.113.90";
      const read = (path: string) =>
        limited(new Request(APP + path, { headers: { "x-forwarded-for": ip } }));
      expect((await read(`/v1/${a.publicKey}/store-reviews`)).status).toBe(200);
      expect((await read(`/v1/${a.publicKey}/products/prod-1/reviews`)).status).toBe(200);
      const refused = await read(`/v1/${a.publicKey}/store-reviews`);
      expect(refused.status).toBe(429);
      expect(refused.headers.get("cache-control")).toBe("no-store");
      expect(refused.headers.get("retry-after")).toMatch(/^\d+$/);
      expect(await refused.json()).toEqual({ error: "rate_limited" });
    });
  });

  describe("POST /v1/:publicKey/store-reviews", () => {
    const valid = { rating: 4, body: "Fast shipping and kind support." };

    it("creates an unverified, unsolicited, on-site store review in the shop's own tenant", async () => {
      const shop = await w.tenant();
      const res = await post(shop.publicKey, {
        ...valid,
        title: "Great shop",
        authorDisplayName: "Robin",
        email: "robin@example.com",
      });
      expect(res.status).toBe(201);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const { reviewId } = (await res.json()) as { reviewId: string };
      const { rows } = await w.pool.query(
        `select tenant_id, subject_kind, product_id, variant_id, state, source, collection_method,
                app_verification_status, author_display_name,
                (author_email_hmac is not null) as has_email_hash
         from review where id = $1`,
        [reviewId],
      );
      expect(rows).toEqual([
        {
          tenant_id: shop.id,
          subject_kind: "store",
          product_id: null,
          variant_id: null,
          state: "pending",
          source: "onsite",
          collection_method: "unsolicited",
          app_verification_status: "unverified",
          author_display_name: "Robin",
          has_email_hash: true,
        },
      ]);
      expect((await getPage(shop.publicKey)).reviews).toEqual([]);
    });

    it("answers 404 for an unknown key and never writes", async () => {
      const res = await post("pk_unknownunknown", valid);
      expect(res.status).toBe(404);
    });

    it("answers 404, not 400, when the shop is uninstalled while its public key is still cached", async () => {
      const gone = await w.tenant();
      const cached = createReviewsAppHandler(
        composeReviewsApp(appPool, parseRuntimeConfig(env), w.clock),
      );
      const send = () =>
        cached(
          new Request(`${APP}/v1/${gone.publicKey}/store-reviews`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-forwarded-for": freshIp() },
            body: JSON.stringify(valid),
          }),
        );
      expect((await send()).status).toBe(201);
      await w.pool.query("update tenant set uninstalled_at = now() where id = $1", [gone.id]);
      const res = await send();
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
      expect(await rowsFor(gone.id, "true")).toHaveLength(1);
    });

    it("silently drops a honeypot hit with 202 and writes nothing", async () => {
      const shop = await w.tenant();
      const res = await post(shop.publicKey, { ...valid, website: "https://spam.example" });
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ accepted: true });
      expect(await rowsFor(shop.id, "true")).toEqual([]);
    });

    it("rejects invalid bodies with 400 and writes nothing", async () => {
      const shop = await w.tenant();
      const invalid: unknown[] = [
        {},
        { body: "no rating" },
        { rating: "5", body: "string rating" },
        { rating: 5 },
        { rating: 0, body: "too low" },
        { rating: 6, body: "too high" },
        { rating: 4.5, body: "fractional" },
        { rating: 4, body: "" },
        { rating: 4, body: "x".repeat(20_000) },
        [1, 2, 3],
      ];
      for (const body of invalid) {
        const res = await post(shop.publicKey, body);
        expect([JSON.stringify(body).slice(0, 40), res.status]).toEqual([
          JSON.stringify(body).slice(0, 40),
          400,
        ]);
      }
      const notJson = await handle(
        new Request(`${APP}/v1/${shop.publicKey}/store-reviews`, {
          method: "POST",
          headers: { "x-forwarded-for": freshIp() },
          body: "not json",
        }),
      );
      expect(notJson.status).toBe(400);
      expect(await rowsFor(shop.id, "true")).toEqual([]);
    });

    it("answers 429 over the shop-and-IP limit, and counts another IP separately", async () => {
      const shop = await w.tenant();
      const ip = "192.0.2.77";
      const statuses: number[] = [];
      for (let n = 0; n < 11; n++) {
        statuses.push(
          (await post(shop.publicKey, { ...valid, body: `Review number ${n}` }, ip)).status,
        );
      }
      expect(statuses).toEqual([...Array.from({ length: 10 }, () => 201), 429]);
      const refused = await post(shop.publicKey, valid, ip);
      expect(refused.status).toBe(429);
      expect(refused.headers.get("cache-control")).toBe("no-store");
      expect(await refused.json()).toEqual({ error: "rate_limited" });
      expect((await post(shop.publicKey, valid, "192.0.2.78")).status).toBe(201);
      expect(await rowsFor(shop.id, "true")).toHaveLength(11);
    });

    it("answers 429 over the per-IP limit across shops, before any lookup", async () => {
      const tight = createReviewsAppHandler(
        composeReviewsApp(
          appPool,
          parseRuntimeConfig({ ...env, PUBLIC_WRITE_IP_RATE_LIMIT_PER_MINUTE: "2" }),
          w.clock,
        ),
      );
      const ip = "192.0.2.99";
      const send = (key: string) =>
        tight(
          new Request(`${APP}/v1/${key}/store-reviews`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-forwarded-for": ip },
            body: JSON.stringify(valid),
          }),
        );
      expect([(await send(a.publicKey)).status, (await send(b.publicKey)).status]).toEqual([
        201, 201,
      ]);
      expect((await send("pk_unknownunknown")).status).toBe(429);
    });
  });

  describe("through the Node server", () => {
    it("allows any origin on GET and the preflight, like product reads", async () => {
      const http = createNodeReviewsServer({ ...deps, host: "127.0.0.1", port: 0 });
      const { port } = await http.start();
      try {
        const base = `http://127.0.0.1:${port}/v1/${a.publicKey}/store-reviews`;
        const read = await fetch(`${base}?limit=1`, {
          headers: { origin: "https://shop.example" },
        });
        expect(read.status).toBe(200);
        expect(read.headers.get("access-control-allow-origin")).toBe("*");
        expect(read.headers.get("cache-control")).toBe("public, max-age=60, s-maxage=300");
        expect(read.headers.get("surrogate-key")).toMatch(new RegExp(`^store:${a.id} review:`));
        const notFound = await fetch(`http://127.0.0.1:${port}/v1/pk_unknownunknown/store-reviews`);
        expect(notFound.status).toBe(404);
        expect(notFound.headers.get("access-control-allow-origin")).toBe("*");
        const preflight = await fetch(base, {
          method: "OPTIONS",
          headers: {
            origin: "https://shop.example",
            "access-control-request-method": "GET",
          },
        });
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
        expect(preflight.headers.get("access-control-allow-methods")).toBe("GET, POST, OPTIONS");
        const posted = await fetch(base, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ rating: 5, body: "Posted through the server." }),
        });
        expect(posted.status).toBe(201);
        expect(posted.headers.get("access-control-allow-origin")).toBe("*");
      } finally {
        await http.close();
      }
    });
  });

  describe("query plan", () => {
    it("can serve the page and the summary from review_checkout_quote_lookup, with no new index", async () => {
      const client = await w.pool.connect();
      try {
        await client.query("begin");
        const others = await client.query<{ indexname: string }>(
          `select indexname from pg_indexes
           where tablename = 'review' and schemaname = 'public'
             and indexdef not ilike '%unique%' and indexname <> 'review_checkout_quote_lookup'`,
        );
        for (const { indexname } of others.rows) {
          await client.query(`drop index public."${indexname}"`);
        }
        await client.query("set local enable_seqscan = off");
        await client.query("set local enable_bitmapscan = off");
        const plan = async (sql: string) =>
          (await client.query<{ "QUERY PLAN": string }>(`explain ${sql}`, [a.id])).rows
            .map((r) => r["QUERY PLAN"])
            .join("\n");
        const summary = await plan(
          `select count(*) filter (where published_rating = 5) from review
           where tenant_id = $1 and state = 'published' and subject_kind = 'store'`,
        );
        expect(summary).toContain("review_checkout_quote_lookup");
        const pageQuery = await plan(
          `select id from review where tenant_id = $1 and state = 'published'
           and subject_kind = 'store' order by submitted_at desc, id desc limit 11`,
        );
        expect(pageQuery).toContain("review_checkout_quote_lookup");
        expect(summary).toMatch(/Index Cond:[^\n]*subject_kind/);
        expect(pageQuery).toMatch(/Index Cond:[^\n]*subject_kind/);
        await client.query("rollback");
      } finally {
        client.release();
      }
    });
  });
});

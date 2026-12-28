import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import { publicReadRateGate } from "../../src/api/rate-limit.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import {
  createPublicReads,
  type PublicFeed,
  type PublicSelection,
} from "../../src/service/public-reads.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, installTestShop, lead, reviewInput, type World } from "../support/world.ts";

const origin = "https://reviews.example.org";
const url = (key: string) => `https://proxy.example.org/v1/${key}/featured-reviews`;

describe("GET /v1/:publicKey/featured-reviews", () => {
  let w: World;
  let pool: pg.Pool;
  let handle: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    w = await createWorld();
    pool = await reviewsAppPool(w.pool);
    const secret = () => randomBytes(32).toString("base64");
    const config = parseRuntimeConfig({
      DATABASE_URL: "postgresql://localhost/reviews",
      APP_BASE_URL: origin,
      KEYRING_JSON: JSON.stringify({ primary: secret() }),
      KEYRING_PRIMARY_KEY_ID: "primary",
      CHECKOUT_SIGNING_SECRET: secret(),
      SENDER_HMAC_SECRET: secret(),
    });
    handle = createReviewsAppHandler(composeReviewsApp(pool, config, w.clock));
  });

  afterAll(async () => {
    await pool.end();
    await w.close();
  });

  async function read(key: string, status = 200, suffix = "", method = "GET") {
    const res = await handle(new Request(url(key) + suffix, { method }));
    expect(res.status).toBe(status);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.has("cache-tag")).toBe(false);
    expect(res.headers.has("surrogate-key")).toBe(false);
    return res;
  }

  async function selection(key: string) {
    const result = (await (await read(key)).json()) as PublicSelection;
    expect(Object.keys(result).toSorted()).toEqual(["config", "reviews", "selection"]);
    expect(result.selection).toBe("merchant");
    return result;
  }

  async function feed(key: string) {
    const res = await handle(new Request(`${origin}/v1/${key}/reviews`));
    expect(res.status).toBe(200);
    return (await res.json()) as PublicFeed;
  }

  async function publish(tenantId: string, input = reviewInput()) {
    const { reviewId } = await w.core.submitReview(tenantId, input);
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "publish-" + reviewId);
    return reviewId;
  }

  async function select(tenantId: string, ...ids: string[]) {
    const result = await w.pool.query(
      `update review set featured_revision = published_revision,
         featured_generation = (select lifecycle_generation from tenant where id = review.tenant_id),
         featured_by = 'test-lead', featured_at = now()
       where tenant_id = $1 and id = any($2::uuid[])`,
      [tenantId, ids],
    );
    expect(result.rowCount).toBe(ids.length);
  }

  it.each(["shopify", "commerce"] as const)(
    "returns only the %s tenant's picks with the public feed disclosure, media and reply rules",
    async (host) => {
      const shop = await w.core.createTenant({ host, shopKey: `picks-${host}.example.com` });
      const other = await w.tenant();
      await select(other.id, await publish(other.id));
      const product = await publish(
        shop.id,
        reviewInput({
          affiliation: "employee",
          incentive: { kind: "coupon", disclosed: true },
          content: { rating: 1, body: "This cup leaks." },
        }),
      );
      w.clock.advance(1000);
      const store = await publish(
        shop.id,
        reviewInput({
          subject: { kind: "store" },
          content: { rating: 2, body: "Delivery took too long." },
        }),
      );
      w.clock.advance(1000);
      await publish(shop.id, reviewInput({ content: { rating: 5, body: "Not selected." } }));
      await w.pool.query(
        `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at)
         values ($1, $2, true, false, 'On site', 'staff', now()),
                ($1, $2, false, true, 'Private reply', 'staff', now())`,
        [shop.id, product],
      );
      await w.pool.query(
        `insert into review_media (tenant_id, review_id, kind, storage_key, status)
         values ($1, $2, 'image', 'image-public', 'published'),
                ($1, $2, 'image', 'image-private', 'pending')`,
        [shop.id, product],
      );
      const full = await feed(shop.publicKey);
      expect(full.summary.count).toBe(3);
      expect((await selection(shop.publicKey)).reviews).toEqual([]);
      await select(shop.id, product, store);
      const result = await selection(shop.publicKey);
      expect(result.config).toEqual(full.config);
      expect(result.reviews).toEqual(
        full.reviews.filter((r) => r.id === store || r.id === product),
      );
      expect(result.reviews).toMatchObject([
        { id: store, subjectKind: "store", rating: 2 },
        {
          id: product,
          rating: 1,
          insiderLabel: "Employee of this brand",
          incentiveDisclosed: true,
          incentiveDisclosure: expect.any(String),
          replies: [{ body: "On site" }],
          media: [{ kind: "image" }],
        },
      ]);
      const media = result.reviews[1]!.media[0]!;
      expect(media.url).toBe(`${origin}/v1/${shop.publicKey}/media/${media.id}`);
      expect(JSON.stringify(result)).not.toMatch(
        /Private reply|image-private|image-public|test-lead|Not selected|order-1|sam@example|cust-1|hmac"/i,
      );
      expect(await feed(shop.publicKey)).toEqual(full);

      const { profile } = await w.core.exportProfile(shop.id);
      const proposal = {
        schemaVersion: profile.schemaVersion,
        widgets: { ...profile.widgets, showPhotos: false },
      };
      await w.core.applyProfile(
        shop.id,
        proposal,
        await w.core.planProfile(shop.id, proposal),
        lead,
      );
      const hidden = await selection(shop.publicKey);
      expect(hidden.config.showPhotos).toBe(false);
      expect(hidden.reviews[1]!.media).toEqual([]);
    },
  );

  it("caps picks by submission time and descending id, independent of rating and pick order", async () => {
    const shop = await w.tenant();
    const tied: string[] = [];
    for (let i = 0; i < 12; i++) {
      tied.push(
        await publish(
          shop.id,
          reviewInput({
            content: { rating: 5, body: `Same time ${i}` },
          }),
        ),
      );
    }
    w.clock.advance(1000);
    const latest = await publish(shop.id, reviewInput({ content: { rating: 1, body: "Newest" } }));
    await select(shop.id, latest);
    await select(shop.id, ...tied);
    const picks = await selection(shop.publicKey);
    expect(picks.reviews.map((r) => r.id)).toEqual([
      latest,
      ...tied.toSorted().reverse().slice(0, 11),
    ]);
  });

  it("keeps the public revision during a pending edit and never substitutes its replacement", async () => {
    const shop = await w.tenant();
    const picked = await publish(shop.id);
    await publish(shop.id, reviewInput({ content: { rating: 5, body: "Another review" } }));
    await select(shop.id, picked);
    const original = await selection(shop.publicKey);
    expect(original.reviews.map((r) => r.id)).toEqual([picked]);
    await w.core.submitRevision(shop.id, picked, { body: "New draft", rating: 3 });
    expect(await selection(shop.publicKey)).toEqual(original);
    await w.decide(shop.id, picked, { action: "publish" }, lead, "publish-edit");
    expect((await selection(shop.publicKey)).reviews).toEqual([]);
    expect((await feed(shop.publicKey)).summary.count).toBe(2);
  });

  it("checks the live key even when the tenant lookup is warm", async () => {
    const shop = await w.tenant();
    await select(shop.id, await publish(shop.id));
    const original = await selection(shop.publicKey);
    const rotated = "pk_rotated_store";
    await w.pool.query("update tenant set public_key = $2 where id = $1", [shop.id, rotated]);
    await read(shop.publicKey, 404);
    expect(await selection(rotated)).toEqual(original);
  });

  it.each(["uninstalled_at", "redact_requested_at", "redacted_at"])(
    "hides the entire response after %s even with a cached key",
    async (column) => {
      const shop = await w.tenant();
      await select(shop.id, await publish(shop.id));
      expect((await selection(shop.publicKey)).reviews).toHaveLength(1);
      await w.pool.query(`update tenant set ${column} = now() where id = $1`, [shop.id]);
      await read(shop.publicKey, 404);
    },
  );

  it("refuses a disabled install and never revives the previous generation on reinstall", async () => {
    const shop = await w.tenant();
    await installTestShop(w, shop.id);
    await select(shop.id, await publish(shop.id));
    expect((await selection(shop.publicKey)).reviews).toHaveLength(1);
    await w.pool.query("update host_install set install_state = 'disabled' where tenant_id = $1", [
      shop.id,
    ]);
    await read(shop.publicKey, 404);
    await w.pool.query("update host_install set install_state = 'installed' where tenant_id = $1", [
      shop.id,
    ]);
    expect((await selection(shop.publicKey)).reviews).toEqual([]);
    expect((await feed(shop.publicKey)).summary.count).toBe(1);
  });

  it("refuses unknown keys, writes and all query parameters, including translation requests", async () => {
    const shop = await w.tenant();
    await read("pk_unknown", 404);
    await read("%zz", 404);
    for (const method of ["POST", "PUT", "DELETE"]) await read(shop.publicKey, 404, "", method);
    for (const query of ["limit=13", "scope=store", "rating=5", "translateTo=fr", "other="]) {
      await read(shop.publicKey, 400, "?" + query);
    }
  });

  it("shares the public read budget and returns uncached errors without database details", async () => {
    const key = (await w.tenant()).publicKey;
    const limited = createPublicReadHandler({
      pool,
      limitPublicRead: publicReadRateGate(1, undefined, () => 0)!,
    });
    await limited(new Request(`${origin}/v1/${key}/reviews`));
    const blocked = await limited(new Request(url(key)));
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("cache-control")).toBe("no-store");

    const unavailable = createPublicReadHandler({
      pool,
      reads: {
        ...createPublicReads(pool),
        async featuredReviews() {
          throw new Error("Internal database failure");
        },
      },
    });
    const res = await unavailable(new Request(url(key)));
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "service_unavailable" });
  });
});

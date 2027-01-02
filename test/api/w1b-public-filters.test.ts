// W1-B: shopper filters, sorts and search on the public product page, the all-reviews feed, and
// batch ratings. FTC 16 CFR 465: the default order stays newest first, and the summary always
// counts every published review of the product, whatever the shopper filters.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import type { SubmitReviewInput } from "../../src/service/review-core.ts";
import { createHelpfulnessHandler } from "../../src/api/helpfulness.ts";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import { createHelpfulness } from "../../src/service/helpfulness.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createWorld, lead, MINUTE, reviewInput, type World } from "../support/world.ts";

const APP = "https://reviews.example";

const mug = (title: string, body: string, rating: number): Partial<SubmitReviewInput> => ({
  subject: { kind: "product", productId: "mug" },
  content: { title, body, rating },
});
const verified = { verification: { status: "verified_buyer", method: "signed_link" } } as const;
const rawCursor = (body: object) =>
  encodeURIComponent(Buffer.from(JSON.stringify(body)).toString("base64url"));

interface Item {
  id: string;
  rating: number;
  helpfulYesCount: number;
  helpfulNoCount: number;
  attributes: { key: string; label: string; valueText: string; numericScale: number | null }[];
  subjectKind: string;
  productId: string | null;
}
interface ProductBody {
  reviews: Item[];
  summary: { count: number; average: number | null; histogram: Record<string, number> };
  filteredCount: number;
  nextCursor: string | null;
}

describe("W1-B public filters, sorts, search, feed and batch ratings", () => {
  let w: World;
  let a: { id: string; publicKey: string };
  let b: { id: string; publicKey: string };
  let handle: (request: Request) => Promise<Response>;
  const ids: Record<string, string> = {};
  let n = 0;

  const get = (path: string) => handle(new Request(APP + path));
  async function page(query = ""): Promise<ProductBody> {
    const res = await get(`/v1/${a.publicKey}/products/mug/reviews${query}`);
    expect(res.status, query).toBe(200);
    return (await res.json()) as ProductBody;
  }
  const names = (items: readonly { id: string }[]) =>
    items.map((item) => Object.keys(ids).find((name) => ids[name] === item.id) ?? item.id);

  async function make(
    tenantId: string,
    name: string,
    overrides: Partial<SubmitReviewInput>,
    publish = true,
  ): Promise<string> {
    n += 1;
    w.clock.advance(MINUTE);
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        order: { orderId: `order-${n}`, lineItemId: `li-${n}` },
        author: {
          customerId: `cust-${n}`,
          displayName: `Shopper ${n}`,
          email: `s${n}@example.com`,
        },
        ...overrides,
      }),
    );
    if (publish) await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${name}`);
    ids[name] = reviewId;
    return reviewId;
  }

  async function addMedia(reviewId: string, tenantId: string) {
    await w.pool.query(
      `insert into review_media (id, tenant_id, review_id, kind, status, storage_key, width, height)
       values ($1, $2, $3, 'image', 'published', $4, 640, 480)`,
      [randomUUID(), tenantId, reviewId, `k/${reviewId}`],
    );
  }
  async function addAttribute(reviewId: string, valueText: string, numericScale: number) {
    await w.pool.query(
      `insert into review_attribute (tenant_id, review_id, attribute_key, attribute_label, value_text, numeric_scale, created_at)
       values ($1, $2, 'fit', 'Fit', $3, $4, $5)`,
      [a.id, reviewId, valueText, numericScale, w.clock.now()],
    );
  }

  beforeAll(async () => {
    w = await createWorld();
    a = await w.tenant();
    b = await w.tenant();
    handle = createPublicReadHandler({ pool: w.pool, ratingsBatchRateLimitPerMinute: 0 });
    await make(a.id, "r1", { ...mug("Great mug", "Keeps tea warm for hours", 5), ...verified });
    await addMedia(await make(a.id, "r2", mug("Broken", "Handle broke after a week", 1)), a.id);
    await addAttribute(
      await make(a.id, "r3", {
        ...mug("Decent", "Decent mug, a bit heavy", 3),
        subject: { kind: "product", productId: "mug", variantId: "blue" },
        ...verified,
      }),
      "Large",
      5,
    );
    await w.pool.query(
      "insert into review_attribute(tenant_id,review_id,attribute_key,attribute_label,value_text,created_at) values($1,$2,'style','Style','Classic',$3)",
      [a.id, ids.r3, w.clock.now()],
    );
    const r4 = await make(a.id, "r4", mug("Cozy", "Warm and cozy every morning", 4));
    await addMedia(r4, a.id);
    await addAttribute(r4, "Small", 1);
    await make(a.id, "pending", mug("Hidden", "Warm pending text", 2), false);
    await make(a.id, "s1", {
      subject: { kind: "store" },
      content: { title: "Fast shipping", body: "The store shipped fast", rating: 5 },
    });
    await make(a.id, "b1", {
      subject: { kind: "product", productId: "bowl" },
      content: { title: "Bowl", body: "A solid bowl", rating: 4 },
    });
    await make(b.id, "other", mug("Other shop", "Warm in another shop", 5));

    const helpfulness = createHelpfulness({
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(9) }, "k1"),
    });
    const votes = createHelpfulnessHandler({
      reads: createPublicReads(w.pool),
      helpfulness,
      voteRateLimitPerMinute: 0,
    });
    const vote = (reviewId: string, ip: string) =>
      votes(
        new Request(`${APP}/v1/${a.publicKey}/reviews/${reviewId}/vote`, {
          method: "POST",
          headers: { "x-forwarded-for": ip, "content-type": "application/json" },
          body: JSON.stringify({ vote: "yes" }),
        }),
      );
    for (const ip of ["10.0.0.1", "10.0.0.2"]) expect((await vote(ids.r2!, ip)).status).toBe(200);
    expect((await vote(ids.r3!, "10.0.0.1")).status).toBe(200);
  });
  afterAll(() => w.close());

  it("keeps newest first with no sort, and returns vote counts and attributes on each review", async () => {
    const body = await page();
    expect(names(body.reviews)).toEqual(["r4", "r3", "r2", "r1"]);
    expect(body.filteredCount).toBe(4);
    expect(body.summary).toEqual({
      count: 4,
      average: 3.25,
      histogram: { "1": 1, "2": 0, "3": 1, "4": 1, "5": 1 },
    });
    const byName = Object.fromEntries(body.reviews.map((r, i) => [names(body.reviews)[i], r]));
    expect(byName.r2).toMatchObject({ helpfulYesCount: 2, helpfulNoCount: 0, attributes: [] });
    expect(byName.r4?.attributes).toEqual([
      { key: "fit", label: "Fit", valueText: "Small", numericScale: 1 },
    ]);
  });

  it("filters only the list: the summary always counts every published review of the product", async () => {
    const cases: [string, string[]][] = [
      ["?rating=5", ["r1"]],
      ["?rating=2", []],
      ["?verifiedOnly=true", ["r3", "r1"]],
      ["?verifiedOnly=false", ["r4", "r3", "r2", "r1"]],
      ["?withMedia=true", ["r4", "r2"]],
      ["?attributeKey=fit&attributeValue=Large", ["r3"]],
      [
        "?variantId=blue&attribute.fit=Large&attribute.style=Classic&verifiedOnly=true&rating=3&q=heavy",
        ["r3"],
      ],
      ["?variantId=blue&attribute.fit=Large&attribute.style=Classic&withMedia=true", []],
      ["?variantId=red", []],
      ["?attributeKey=fit&attributeValue=Small&attribute.style=Classic", []],
      ["?attribute.fit=Large&attribute.style=Sport", []],
      ["?q=warm", ["r4", "r1"]],
      ["?q=HAND", ["r2"]],
      ["?q=warm%20cozy", ["r4"]],
      ["?q=%27%3B%20drop%20table%20review%3B--", []],
      ["?q=warm&withMedia=true&rating=4", ["r4"]],
      ["?rating=", ["r4", "r3", "r2", "r1"]],
    ];
    for (const [query, expected] of cases) {
      const body = await page(query);
      expect(names(body.reviews), query).toEqual(expected);
      expect(body.filteredCount, query).toBe(expected.length);
      expect(body.summary.count, query).toBe(4);
      expect(body.summary.average, query).toBe(3.25);
    }
  });

  it("sorts on request only, newest first within a tie", async () => {
    const cases: [string, string[]][] = [
      ["most_recent", ["r4", "r3", "r2", "r1"]],
      ["highest_rating", ["r1", "r4", "r3", "r2"]],
      ["lowest_rating", ["r2", "r3", "r4", "r1"]],
      ["with_media", ["r4", "r2", "r3", "r1"]],
      ["most_helpful", ["r2", "r3", "r4", "r1"]],
    ];
    for (const [sort, expected] of cases) {
      expect(names((await page(`?sort=${sort}`)).reviews), sort).toEqual(expected);
    }
  });

  it("pages every sort and filter by its cursor with no row missed or repeated", async () => {
    const queries = [
      "",
      "sort=highest_rating",
      "sort=lowest_rating",
      "sort=with_media",
      "sort=most_helpful",
      "sort=lowest_rating&verifiedOnly=true",
      "q=mug&sort=highest_rating",
    ];
    for (const query of queries) {
      const all = names((await page(`?${query}`)).reviews);
      const walked: string[] = [];
      let cursor: string | null = null;
      do {
        const body: ProductBody = await page(
          `?${query}&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
        );
        walked.push(...names(body.reviews));
        cursor = body.nextCursor;
      } while (cursor !== null && walked.length <= all.length);
      expect(walked, query).toEqual(all);
    }
  });

  it("reads a default-page cursor on a filtered newest-first page", async () => {
    const first = await page("?limit=2");
    expect(names(first.reviews)).toEqual(["r4", "r3"]);
    const next = await page(
      `?verifiedOnly=true&cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
    );
    expect(names(next.reviews)).toEqual(["r1"]);
  });

  it("answers 400 for a bad sort, rating, flag, search, attribute pair or another sort's cursor", async () => {
    const highest = await page("?sort=highest_rating&limit=1");
    const id = ids.r1;
    const queries = [
      `?sort=highest_rating&cursor=${rawCursor({ s: "highest_rating", k: 1e12, t: "2026-12-01T09:00:00.000Z", id })}`,
      `?sort=highest_rating&cursor=${rawCursor({ s: "highest_rating", k: -1, t: "2026-12-01T09:00:00.000Z", id })}`,
      `?cursor=${rawCursor({ t: "-010000-01-01T00:00:00.000Z", id })}`,
      `?cursor=${rawCursor({ t: "+100000-01-01T00:00:00.000Z", id })}`,
      "?sort=best",
      "?rating=6",
      "?rating=4.5",
      "?verifiedOnly=yes",
      "?withMedia=1",
      "?q=a",
      `?q=${"x".repeat(101)}`,
      "?q=%21%21%21",
      "?attributeKey=fit",
      "?variantId=red&variantId=blue",
      "?attribute.fit=Small&attribute.fit=Large",
      "?attributeKey=fit&attributeValue=Small&attribute.fit=Large",
      "?attribute.=Large",
      "?attribute.fit=",
      "?attribute.a=1&attribute.b=2&attribute.c=3&attribute.d=4&attribute.e=5&attribute.f=6&attribute.g=7",
      "?attributeValue=Large",
      "?cursor=not-a-cursor",
      `?cursor=${encodeURIComponent(highest.nextCursor ?? "")}`,
    ];
    for (const query of queries) {
      const res = await get(`/v1/${a.publicKey}/products/mug/reviews${query}`);
      expect(res.status, query).toBe(400);
      expect(res.headers.get("cache-control"), query).toBe("no-store");
    }
  });

  it("serves the all-reviews feed of this shop only, by scope, with filters and a short CDN life", async () => {
    const feed = async (query: string) => {
      const res = await get(`/v1/${a.publicKey}/reviews${query}`);
      expect(res.status, query).toBe(200);
      return res;
    };
    const res = await feed("");
    expect(res.headers.get("cache-control")).toBe("public, max-age=60, s-maxage=60");
    const all = (await res.json()) as { reviews: Item[]; nextCursor: string | null };
    expect(names(all.reviews)).toEqual(["b1", "s1", "r4", "r3", "r2", "r1"]);
    const surrogateKeys = res.headers.get("surrogate-key")?.split(" ");
    expect(surrogateKeys).toEqual(
      expect.arrayContaining([`store:${a.id}`, "product:mug", "product:bowl", `review:${ids.r1}`]),
    );
    expect(surrogateKeys).not.toContain("store");
    expect(res.headers.get("cache-tag")?.split(",")).toContain(`store:${a.id}`);
    const cases: [string, string[]][] = [
      ["?scope=store", ["s1"]],
      ["?scope=product", ["b1", "r4", "r3", "r2", "r1"]],
      ["?rating=5", ["s1", "r1"]],
      ["?withMedia=true", ["r4", "r2"]],
      ["?sort=lowest_rating&limit=2", ["r2", "r3"]],
    ];
    for (const [query, expected] of cases) {
      const body = (await (await feed(query)).json()) as { reviews: Item[] };
      expect(names(body.reviews), query).toEqual(expected);
    }
    expect((await get(`/v1/${a.publicKey}/reviews?scope=everything`)).status).toBe(400);
    // A feed search is bounded by a statement timeout; a malformed one is still a 400.
    expect(names(((await (await feed("?q=warm")).json()) as { reviews: Item[] }).reviews)).toEqual([
      "r4",
      "r1",
    ]);
    expect(
      names(((await (await feed("?q=warm&scope=store")).json()) as { reviews: Item[] }).reviews),
    ).toEqual([]);
    expect((await get(`/v1/${a.publicKey}/reviews?q=a`)).status).toBe(400);
  });

  it("gives every feed page the summary of its whole scope and the product page's config", async () => {
    const feed = async (query: string) => {
      const res = await get(`/v1/${a.publicKey}/reviews${query}`);
      expect(res.status, query).toBe(200);
      return (await res.json()) as {
        reviews: Item[];
        nextCursor: string | null;
        summary: ProductBody["summary"];
        config: Record<string, unknown>;
      };
    };
    const expected: Record<string, ProductBody["summary"]> = {
      all: { count: 6, average: 3.67, histogram: { "1": 1, "2": 0, "3": 1, "4": 2, "5": 2 } },
      store: { count: 1, average: 5, histogram: { "1": 0, "2": 0, "3": 0, "4": 0, "5": 1 } },
      product: { count: 5, average: 3.4, histogram: { "1": 1, "2": 0, "3": 1, "4": 2, "5": 1 } },
    };
    const { config: productConfig } = (await page()) as ProductBody & {
      config: Record<string, unknown>;
    };
    expect(Object.keys(productConfig).toSorted()).toEqual([
      "pageSize",
      "richSnippetsProductJsonLd",
      "showPhotos",
      "showVerifiedBadge",
      "theme",
    ]);
    for (const [scope, summary] of Object.entries(expected)) {
      const scoped = scope === "all" ? "" : `scope=${scope}&`;
      for (const query of [`?${scoped}`, `?${scoped}rating=5&sort=lowest_rating&limit=1`]) {
        const body = await feed(query);
        expect(body.summary, query).toEqual(summary);
        expect(body.config, query).toEqual(productConfig);
      }
    }
    // A later page keeps the same summary.
    const first = await feed("?limit=2");
    expect(first.nextCursor).not.toBeNull();
    const next = await feed(`?limit=2&cursor=${encodeURIComponent(first.nextCursor ?? "")}`);
    expect(next.summary).toEqual(expected.all);
    // Another shop's feed counts only its own reviews.
    const other = (await (await get(`/v1/${b.publicKey}/reviews`)).json()) as {
      summary: ProductBody["summary"];
    };
    expect(other.summary.count).toBe(1);
  });

  it("hides feed media and says so in the config when the merchant turned photos off", async () => {
    const shop = await w.tenant();
    const withPhoto = await make(shop.id, "photo", mug("Pretty", "A pretty mug", 5));
    await addMedia(withPhoto, shop.id);
    const current = await w.core.exportProfile(shop.id);
    const proposal = {
      schemaVersion: current.profile.schemaVersion,
      widgets: { ...current.profile.widgets, showPhotos: false },
    };
    const plan = await w.core.planProfile(shop.id, proposal);
    await w.core.applyProfile(
      shop.id,
      proposal,
      { tenantId: shop.id, baseVersion: current.version, planHash: plan.planHash },
      lead,
    );
    const body = (await (await get(`/v1/${shop.publicKey}/reviews`)).json()) as {
      reviews: { id: string; media: unknown[] }[];
      config: { showPhotos: boolean; theme: unknown };
    };
    expect(body.reviews.map((r) => [r.id, r.media])).toEqual([[withPhoto, []]]);
    expect(body.config.showPhotos).toBe(false);
    expect(body.config.theme).toBeDefined();
  });

  it("always returns config and filteredCount on a product page, default or filtered", async () => {
    for (const [query, filteredCount] of [
      ["", 4],
      ["?rating=5", 1],
      ["?sort=highest_rating&withMedia=true", 2],
    ] as const) {
      const body = (await page(query)) as ProductBody & { config: Record<string, unknown> };
      expect(body.filteredCount, query).toBe(filteredCount);
      expect(body.config, query).toEqual({
        pageSize: expect.any(Number),
        showVerifiedBadge: expect.any(Boolean),
        showPhotos: expect.any(Boolean),
        richSnippetsProductJsonLd: expect.any(Boolean),
        theme: expect.objectContaining({ accentColor: expect.any(String) }),
      });
    }
  });

  const post = (body: unknown, publicKey = a.publicKey) =>
    handle(
      new Request(`${APP}/v1/${publicKey}/products/ratings-batch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

  it("returns batch ratings for up to 100 distinct products in one call", async () => {
    const res = await post({ productIds: ["mug", "bowl", "nope", "mug"] });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      ratings: {
        mug: { average: 3.25, count: 4, verifiedCount: 2 },
        bowl: { average: 4, count: 1, verifiedCount: 0 },
        nope: { average: 0, count: 0, verifiedCount: 0 },
      },
    });
    const other = (await (await post({ productIds: ["mug"] }, b.publicKey)).json()) as {
      ratings: Record<string, { count: number }>;
    };
    expect(other.ratings.mug?.count).toBe(1);
    const hundred = Array.from({ length: 100 }, (_, i) => `p-${i}`);
    expect((await post({ productIds: hundred })).status).toBe(200);
    for (const bad of [
      { productIds: [...hundred, "p-100"] },
      // The cap counts the raw list: 101 repeats of one id are refused before any dedupe.
      { productIds: Array.from({ length: 101 }, () => "mug") },
      { productIds: [] },
      { productIds: "mug" },
      { productIds: ["bad id"] },
      { productIds: [7] },
      {},
    ]) {
      expect((await post(bad)).status, JSON.stringify(bad).slice(0, 40)).toBe(400);
    }
    expect((await post({ productIds: ["mug"] }, "pk_unknown_key")).status).toBe(404);
  });

  it("limits batch ratings per client address", async () => {
    const limited = createPublicReadHandler({ pool: w.pool, ratingsBatchRateLimitPerMinute: 2 });
    const postFrom = (ip: string) =>
      limited(
        new Request(`${APP}/v1/${a.publicKey}/products/ratings-batch`, {
          method: "POST",
          headers: { "x-forwarded-for": ip },
          body: JSON.stringify({ productIds: ["mug"] }),
        }),
      );
    expect((await postFrom("10.1.0.1")).status).toBe(200);
    expect((await postFrom("10.1.0.1")).status).toBe(200);
    const refused = await postFrom("10.1.0.1");
    expect(refused.status).toBe(429);
    expect(refused.headers.get("cache-control")).toBe("no-store");
    // The exact window names how long until the oldest counted call leaves it.
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThanOrEqual(59);
    expect(Number(refused.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    expect(await refused.json()).toEqual({ error: "rate_limited" });
    expect((await postFrom("10.1.0.2")).status).toBe(200);
  });
});

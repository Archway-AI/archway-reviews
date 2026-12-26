// Done-when: "a draft id returns 404 publicly" (§3.3: "A draft, pending or rejected review returns
// 404 by id, to every caller and every token"). This is the Sylius bug that became a CVE, so the
// test is about what an attacker can tell apart: every case below must answer with the same
// status, headers and body.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import {
  DEFAULT_WIDGET_THEME,
  publicWidgetTheme,
  type PublicWidgetTheme,
} from "../../src/domain/widget-theme.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const review = (key: string, id: string): string => `/v1/${key}/reviews/${id}`;

const getMediaBlob = async (storageKey: string) => ({
  mimeType: storageKey.startsWith("k-video") ? "video/mp4" : "image/jpeg",
  bytes: new Uint8Array([1, 2, 3]),
});

describe("public read API", () => {
  let w: World;
  let handle: (request: Request) => Promise<Response>;
  let a: { id: string; publicKey: string };
  let b: { id: string; publicKey: string };
  const ids: Record<string, string> = {};

  const get = (path: string, headers: Record<string, string> = {}): Promise<Response> =>
    handle(new Request(`https://reviews.example${path}`, { headers }));

  async function make(
    tenantId: string,
    name: string,
    steps: ("publish" | "reject" | "unpublish" | "erase")[],
    input = reviewInput(),
  ): Promise<string> {
    const { reviewId } = await w.core.submitReview(tenantId, input);
    ids[name] = reviewId;
    let n = 0;
    const quote = { kind: "span" as const, quote: "tea" };
    for (const step of steps) {
      n += 1;
      const cid = `${name}-${n}`;
      if (step === "publish") await w.decide(tenantId, reviewId, { action: "publish" }, lead, cid);
      if (step === "reject")
        await w.decide(
          tenantId,
          reviewId,
          { action: "reject", reason: "unrelated", evidence: quote },
          lead,
          cid,
        );
      if (step === "unpublish")
        await w.decide(
          tenantId,
          reviewId,
          { action: "unpublish", reason: "unrelated", evidence: quote },
          lead,
          cid,
        );
      if (step === "erase") await w.core.eraseReview(tenantId, reviewId);
    }
    return reviewId;
  }

  beforeAll(async () => {
    w = await createWorld();
    handle = createPublicReadHandler({ pool: w.pool });
    a = await w.tenant();
    b = await w.tenant();
    await make(a.id, "pending", []);
    await make(a.id, "rejected", ["reject"]);
    await make(a.id, "unpublished", ["publish", "unpublish"]);
    await make(a.id, "erased", ["publish", "erase"]);
    await make(
      a.id,
      "published",
      ["publish"],
      reviewInput({
        author: { customerId: "cust-9", displayName: "Pat", email: "pat@example.com" },
        order: { orderId: "order-9", lineItemId: "li-9" },
      }),
    );
    await make(b.id, "other-tenant", ["publish"]);
  });
  afterAll(() => w.close());

  it("answers 404 for a pending, rejected, unpublished or erased review, the same as for no review at all", async () => {
    const missing = await get(review(a.publicKey, "5b0f6a2e-0d7e-4f0e-9a43-3a1d6b1f5c11"));
    expect(missing.status).toBe(404);
    const expected = { status: 404, headers: [...missing.headers], body: await missing.text() };

    const hidden = ["pending", "rejected", "unpublished", "erased"];
    for (const name of hidden) {
      for (const headers of [
        {},
        { authorization: "Bearer anything-at-all" },
        { "x-api-key": "k" },
      ]) {
        const res = await get(review(a.publicKey, ids[name] as string), headers);
        expect(
          { status: res.status, headers: [...res.headers], body: await res.text() },
          name,
        ).toEqual(expected);
      }
    }
  });

  it("answers 404 for a published review asked for with another tenant's key, an unknown key and a bad id", async () => {
    const missing = await get(review(a.publicKey, "5b0f6a2e-0d7e-4f0e-9a43-3a1d6b1f5c11"));
    const expected = { status: 404, headers: [...missing.headers], body: await missing.text() };
    const paths = [
      review(a.publicKey, ids["other-tenant"] as string),
      review(b.publicKey, ids["published"] as string),
      review("pk_unknown", ids["published"] as string),
      review(a.publicKey, "not-a-uuid"),
      review(a.publicKey, "1"),
      review(a.publicKey, "%27%3B%20drop%20table%20review%3B--"),
      review(a.publicKey, "5b0f6a2e-0d7e-4f0e-9a43-3a1d6b1f5c1"),
      review(a.publicKey, "x".repeat(5000)),
      review(a.publicKey, "%E0%A4%A"),
      review(a.publicKey, "%zz"),
      `/v1/%/reviews/${ids["published"]}`,
      "/",
      "/v1",
    ];
    for (const path of paths) {
      const res = await get(path);
      expect(
        { status: res.status, headers: [...res.headers], body: await res.text() },
        path,
      ).toEqual(expected);
    }
  });

  it("does not cache a 404, so a review published later is not hidden by a stale answer", async () => {
    const res = await get(review(a.publicKey, ids["pending"] as string));
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("answers 404 to every method but GET", async () => {
    const res = await handle(
      new Request(`https://reviews.example${review(a.publicKey, ids["published"] as string)}`, {
        method: "DELETE",
      }),
    );
    expect(res.status).toBe(404);
  });

  it("returns a published review as an allowlist of fields, never the buyer's identity", async () => {
    const res = await get(review(a.publicKey, ids["published"] as string));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { review: Record<string, unknown> };
    expect(Object.keys(body.review).toSorted()).toEqual([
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
      "rating",
      "replies",
      "subjectKind",
      "submittedAt",
      "title",
      "verifiedBuyer",
    ]);
    expect(body.review).toMatchObject({ authorName: "Pat", rating: 4, verifiedBuyer: false });
    const text = JSON.stringify(body);
    for (const secret of ["cust-9", "order-9", "li-9", "pat@example.com", "hmac"]) {
      expect(text).not.toContain(secret);
    }
    expect(res.headers.get("surrogate-key")).toContain(`review:${ids["published"]}`);
    expect(res.headers.get("surrogate-key")).toContain("product:prod-1");
  });

  it("lists only published product reviews, newest first, with a summary of the same set", async () => {
    const t = await w.tenant();
    const quote = { kind: "span" as const, quote: "tea" };
    const published: string[] = [];
    for (const rating of [5, 4, 2]) {
      w.clock.advance(60_000);
      const { reviewId } = await w.core.submitReview(
        t.id,
        reviewInput({
          subject: { kind: "product", productId: "p-list" },
          content: { body: `Tea review ${rating}`, rating },
        }),
      );
      await w.decide(t.id, reviewId, { action: "publish" }, lead, `l-${rating}`);
      published.push(reviewId);
    }
    w.clock.advance(60_000);
    // A pending one, a rejected one, and a store review that must not count.
    await w.core.submitReview(
      t.id,
      reviewInput({
        subject: { kind: "product", productId: "p-list" },
        content: { body: "Pending tea", rating: 1 },
      }),
    );
    const rejected = await w.core.submitReview(
      t.id,
      reviewInput({
        subject: { kind: "product", productId: "p-list" },
        content: { body: "Rejected tea", rating: 1 },
      }),
    );
    await w.decide(
      t.id,
      rejected.reviewId,
      { action: "reject", reason: "unrelated", evidence: quote },
      lead,
      "l-rej",
    );
    const store = await w.core.submitReview(
      t.id,
      reviewInput({ subject: { kind: "store" }, content: { body: "Great shop tea", rating: 5 } }),
    );
    await w.decide(t.id, store.reviewId, { action: "publish" }, lead, "l-store");

    const res = await get(`/v1/${t.publicKey}/products/p-list/reviews?limit=2`);
    const page = (await res.json()) as {
      reviews: { id: string; rating: number }[];
      summary: { count: number; average: number; histogram: Record<string, number> };
      nextCursor: string | null;
    };
    expect(page.reviews.map((r) => r.id)).toEqual([published[2], published[1]]);
    expect(page.summary).toEqual({
      count: 3,
      average: 3.67,
      histogram: { "1": 0, "2": 1, "3": 0, "4": 1, "5": 1 },
    });
    expect(page.nextCursor).not.toBeNull();

    const next = await get(
      `/v1/${t.publicKey}/products/p-list/reviews?limit=2&cursor=${page.nextCursor}`,
    );
    const rest = (await next.json()) as { reviews: { id: string }[]; nextCursor: string | null };
    expect(rest.reviews.map((r) => r.id)).toEqual([published[0]]);
    expect(rest.nextCursor).toBeNull();

    // A product id that could not be a surrogate key (a newline, a space) is a 404, never a 500.
    for (const bad of ["%0Ax", "a%20b", "%00", "x".repeat(300)]) {
      const res404 = await get(`/v1/${t.publicKey}/products/${bad}/reviews`);
      expect(res404.status, bad).toBe(404);
    }
    const bad = await get(`/v1/${t.publicKey}/products/p-list/reviews?cursor=garbage`);
    expect(bad.status).toBe(400);
  });

  it("adds the active profile's widget theme to a product page, cached per tenant", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(t.id, reviewInput());
    await w.decide(t.id, reviewId, { action: "publish" }, lead, "theme-1");
    const page = async (handler = handle) =>
      (
        (await (
          await handler(
            new Request(`https://reviews.example/v1/${t.publicKey}/products/prod-1/reviews`),
          )
        ).json()) as { config: { theme: PublicWidgetTheme }; reviews: unknown[] }
      ).config.theme;

    expect(await page()).toEqual(publicWidgetTheme(DEFAULT_WIDGET_THEME));

    const current = await w.core.exportProfile(t.id);
    const proposal = {
      schemaVersion: current.profile.schemaVersion,
      widgets: {
        ...current.profile.widgets,
        theme: { accentColor: "#0f766e", starStyle: "trustpilot", colorScheme: "auto" },
      },
    };
    const plan = await w.core.planProfile(t.id, proposal);
    await w.core.applyProfile(
      t.id,
      proposal,
      { tenantId: t.id, baseVersion: current.version, planHash: plan.planHash },
      lead,
    );

    const fresh = await page(createPublicReadHandler({ pool: w.pool }));
    expect(fresh).toMatchObject({
      accentColor: "#0F766E",
      starStyle: "trustpilot",
      colorScheme: "auto",
      cssVars: { "--ar-accent": "#0F766E" },
      autoDarkCssVars: { "--ar-bg": "#0F172A" },
    });
    // The long-lived handler keeps its cached theme until the TTL runs out.
    expect((await page()).accentColor).toBe(DEFAULT_WIDGET_THEME.accentColor);
  });

  it("shows replies marked shown_on_site and published media only, and labels an insider", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(
      t.id,
      reviewInput({ affiliation: "employee", incentive: { kind: "coupon", disclosed: true } }),
    );
    await w.decide(t.id, reviewId, { action: "publish" }, lead, "x-1");
    await w.pool.query(
      `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at) values
         ($1, $2, true, false, 'Public thanks', 'p', now()), ($1, $2, false, true, 'Private note', 'p', now()),
         ($1, $2, false, false, 'Internal note', 'p', now())`,
      [t.id, reviewId],
    );
    await w.pool.query(
      `insert into review_media (tenant_id, review_id, kind, storage_key, status, width, height) values
         ($1, $2, 'image', 'k-pub', 'published', 10, 20), ($1, $2, 'image', 'k-pending', 'pending', 10, 20),
         ($1, $2, 'image', 'k-rej', 'rejected', 10, 20)`,
      [t.id, reviewId],
    );
    const res = await get(review(t.publicKey, reviewId));
    const { review: r } = (await res.json()) as {
      review: {
        replies: { body: string }[];
        media: unknown[];
        insiderLabel: string;
        incentiveDisclosed: boolean;
      };
    };
    expect(r.replies.map((x) => x.body)).toEqual(["Public thanks"]);
    expect(r.media).toHaveLength(1);
    expect(r.insiderLabel).toBe("Employee of this brand");
    expect(r.incentiveDisclosed).toBe(true);
    expect(JSON.stringify(r)).not.toContain("k-pub");
  });

  it("serves video only through the provider playback URL when a video processor is configured", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(t.id, reviewInput());
    await w.decide(t.id, reviewId, { action: "publish" }, lead, "v-1");
    const { rows } = await w.pool.query<{ id: string; storage_key: string }>(
      `insert into review_media (tenant_id, review_id, kind, storage_key, status, width, height) values
         ($1, $2, 'image', 'k-image', 'published', 10, 20),
         ($1, $2, 'video', 'k-video-ready', 'published', null, null),
         ($1, $2, 'video', 'k-video-raw', 'published', null, null)
       returning id, storage_key`,
      [t.id, reviewId],
    );
    const mediaId = (key: string) => rows.find((row) => row.storage_key === key)?.id ?? "";
    const playbackUrl = "https://stream.example.com/ready/manifest.m3u8";
    await w.pool.query(
      `insert into review_media_video_asset
         (tenant_id, review_id, media_id, provider, external_asset_id, status, playback_url, poster_url, created_at, updated_at)
       values ($1, $2, $3, 'mux', 'asset-ready', 'ready', $4, 'https://stream.example.com/ready/poster.jpg', now(), now()),
              ($1, $2, $5, 'mux', 'asset-raw', 'processing', null, null, now(), now())`,
      [t.id, reviewId, mediaId("k-video-ready"), playbackUrl, mediaId("k-video-raw")],
    );
    const handlerFor = (videoProcessorConfigured: boolean) =>
      createPublicReadHandler({ pool: w.pool, getMediaBlob, videoProcessorConfigured });
    const blobUrl = (id: string) => `https://reviews.example/v1/${t.publicKey}/media/${id}`;
    type Media = { id: string; kind: string; url?: string; playbackUrl?: string };
    const read = async (handler: (request: Request) => Promise<Response>) => {
      const one = await handler(
        new Request(`https://reviews.example${review(t.publicKey, reviewId)}`),
      );
      const page = await handler(
        new Request(`https://reviews.example/v1/${t.publicKey}/products/prod-1/reviews`),
      );
      const single = ((await one.json()) as { review: { media: Media[] } }).review.media;
      const listed = ((await page.json()) as { reviews: { media: Media[] }[] }).reviews[0]?.media;
      expect(listed).toEqual(single);
      return single;
    };
    const fetchBlob = async (handler: (request: Request) => Promise<Response>, key: string) =>
      (await handler(new Request(blobUrl(mediaId(key))))).status;

    const open = handlerFor(false);
    const openMedia = await read(open);
    expect(Object.fromEntries(openMedia.map((m) => [m.id, m.url]))).toEqual(
      Object.fromEntries(rows.map((row) => [row.id, blobUrl(row.id)])),
    );
    expect(await fetchBlob(open, "k-video-raw")).toBe(200);
    expect(await fetchBlob(open, "k-image")).toBe(200);

    const privateMode = handlerFor(true);
    const shown = await read(privateMode);
    expect(shown.map((m) => m.id).toSorted()).toEqual(
      [mediaId("k-image"), mediaId("k-video-ready")].toSorted(),
    );
    expect(shown.find((m) => m.id === mediaId("k-image"))?.url).toBe(blobUrl(mediaId("k-image")));
    expect(shown.find((m) => m.id === mediaId("k-video-ready"))).toMatchObject({
      url: playbackUrl,
      playbackUrl,
    });
    for (const key of ["k-video-ready", "k-video-raw"]) {
      expect(JSON.stringify(shown)).not.toContain(`/media/${mediaId(key)}`);
      expect(await fetchBlob(privateMode, key)).toBe(404);
    }
    expect(await fetchBlob(privateMode, "k-image")).toBe(200);
  });
});

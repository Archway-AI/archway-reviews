// Done-when: "a draft id returns 404 publicly" (§3.3: "A draft, pending or rejected review returns
// 404 by id, to every caller and every token"). This is the Sylius bug that became a CVE, so the
// test is about what an attacker can tell apart: every case below must answer with the same
// status, headers and body.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { createAdminQaAndAiHandler } from "../../src/api/qa-and-ai.ts";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import { validateReviewsConfigV1 } from "../../src/domain/config-v1.ts";
import {
  DEFAULT_EMAIL_TEMPLATE,
  renderReviewRequestEmail,
} from "../../src/domain/email-template.ts";
import {
  DEFAULT_SAFE_INCENTIVE_DISCLOSURE,
  renderStructuredIncentiveDisclosure,
} from "../../src/domain/incentive-disclosure.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  DEFAULT_REVIEWS_PROFILE,
  normalizeStoredProfile,
  parseProfile,
  profileSha256,
} from "../../src/domain/reviews-profile.ts";
import { DEFAULT_SMS_SETTINGS, renderSmsRequestText } from "../../src/domain/sms-settings.ts";
import { createReviewsConfigService } from "../../src/service/config-v1.ts";
import { createIncentiveService } from "../../src/service/incentives.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import {
  DEFAULT_WIDGET_THEME,
  publicWidgetTheme,
  type PublicWidgetTheme,
} from "../../src/domain/widget-theme.ts";
import { createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

const review = (key: string, id: string): string => `/v1/${key}/reviews/${id}`;

const getMediaBlob = async (storageKey: string) => ({
  mimeType: storageKey.startsWith("k-video") ? "video/mp4" : "image/jpeg",
  bytes: new Uint8Array([1, 2, 3]),
});

const ratingsBatchInit = (): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ productIds: ["prod-1"] }),
});
const exampleUrl = (path: string) => `https://reviews.example${path}`;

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

  it("keeps storefront reads and profile remediation working after copy-guard upgrades sanitize legacy stored email and SMS templates", async () => {
    const t = await w.tenant();
    await make(t.id, "upgrade-pub", ["publish"]);

    // Simulate a pre-upgrade tenant_profile_revision holding email, SMS and senderName values
    // that are now rejected by stricter copy-guard rules, plus neutral historical quantity phrases.
    const legacyProhibitedProfile = {
      ...DEFAULT_REVIEWS_PROFILE,
      requestPolicy: {
        ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
        senderName: "Rate us 5—get a coupon.",
        emailTemplate: {
          ...DEFAULT_EMAIL_TEMPLATE,
          introBody: "Give us a 5 in exchange for a coupon.",
        },
        sms: {
          ...DEFAULT_SMS_SETTINGS,
          messageTemplate: "Give us a 5 in exchange for a coupon: {{link}}",
        },
      },
    };
    expect(() => parseProfile(legacyProhibitedProfile)).toThrow();
    expect(() =>
      parseProfile({
        ...DEFAULT_REVIEWS_PROFILE,
        requestPolicy: {
          ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
          senderName: "Rate us",
          emailTemplate: {
            ...DEFAULT_EMAIL_TEMPLATE,
            introBody: "{{storeName}} 5 for a coupon.",
          },
        },
      }),
    ).toThrow();
    expect(() =>
      parseProfile({
        ...DEFAULT_REVIEWS_PROFILE,
        requestPolicy: {
          ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
          senderName: "Rate us",
          sms: {
            ...DEFAULT_SMS_SETTINGS,
            messageTemplate: "{{storeName}} 5 for a coupon. {{link}}",
          },
        },
      }),
    ).toThrow();
    expect(() =>
      parseProfile({
        ...DEFAULT_REVIEWS_PROFILE,
        requestPolicy: {
          ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
          emailTemplate: {
            ...DEFAULT_EMAIL_TEMPLATE,
            heading: "Your rating must be",
            introBody: "5 to get the coupon.",
          },
        },
      }),
    ).toThrow();
    expect(() =>
      parseProfile({
        ...DEFAULT_REVIEWS_PROFILE,
        requestPolicy: {
          ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
          emailTemplate: {
            ...DEFAULT_EMAIL_TEMPLATE,
            subjectTemplate: "Your rating must be",
            introBody: "5 to get the coupon.",
          },
        },
      }),
    ).toThrow();
    expect(() =>
      parseProfile({
        ...DEFAULT_REVIEWS_PROFILE,
        requestPolicy: {
          ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
          senderName: "Rate us",
          emailTemplate: {
            ...DEFAULT_EMAIL_TEMPLATE,
            subjectTemplate: "Tell us about your order",
            reminderSubjectTemplate: "Tell us about your order",
            heading: "5 for a coupon.",
          },
        },
      }),
    ).toThrow();
    expect(() =>
      parseProfile({
        ...DEFAULT_REVIEWS_PROFILE,
        requestPolicy: {
          ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
          postalAddress: "1 Main St. Rate us 5 for a coupon.",
        },
      }),
    ).toThrow();
    expect(() =>
      parseProfile({
        ...DEFAULT_REVIEWS_PROFILE,
        requestPolicy: {
          ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
          senderName: "Rate us 5—get a coupon.",
        },
      }),
    ).toThrow();

    await w.pool.query(
      `insert into tenant_profile_revision
         (tenant_id, version, profile, profile_sha256, approved_by_id, approved_by_role, created_at)
       values ($1, 2, $2::jsonb, $3, 'legacy-admin', 'lead', now())`,
      [t.id, JSON.stringify(legacyProhibitedProfile), profileSha256(DEFAULT_REVIEWS_PROFILE)],
    );
    await w.pool.query(
      `insert into incentive_program
         (tenant_id, enabled, reward_type, reward_value, currency_code, min_order_cents,
          code_prefix, expires_in_days, require_media, disclosure_text, updated_at)
       values ($1, true, 'percentage_off', 10, null, null, 'REV10', 30, false, $2, now())
       on conflict (tenant_id) do update set enabled = true, disclosure_text = excluded.disclosure_text`,
      [t.id, "Rate us 5—get a coupon."],
    );

    // 1. Storefront product reviews endpoint stays HTTP 200 (never throws profile_invalid).
    const res = await get(`/v1/${t.publicKey}/products/prod-1/reviews`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { reviews: readonly unknown[] };
    expect(body.reviews).toHaveLength(1);

    // 1b. Config v1 export returns a self-validating sanitized document whose unchanged diff succeeds.
    const cfgService = createReviewsConfigService({
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    });
    const exportedV1 = await cfgService.exportConfigV1(t.id);
    expect(validateReviewsConfigV1(exportedV1.config).valid).toBe(true);
    expect(exportedV1.config.resources.request_policy.sender_name).toBeNull();
    expect(exportedV1.config.resources.incentive_program.disclosure_text).toBe(
      DEFAULT_SAFE_INCENTIVE_DISCLOSURE,
    );
    const unchangedDiff = await cfgService.diffConfigV1(t.id, exportedV1.config);
    expect(unchangedDiff.has_changes).toBe(false);

    // 1c. Email and SMS renderers sanitize rating-gated storeName and composed runtime values.
    const renderedEmail = renderReviewRequestEmail({
      storeName: "Rate us 5—get a coupon.",
      step: "first",
      items: [{ productId: "p1", title: "Kettle", imageUrl: null }],
      collectUrl: "https://reviews.example/v1/collect/t",
      unsubscribeUrl: "https://reviews.example/v1/unsubscribe/t",
      postalAddress: "1 Main St",
      template: DEFAULT_EMAIL_TEMPLATE,
      incentiveDisclosure: null,
    });
    expect(renderedEmail.html).not.toContain("Rate us 5—get a coupon.");
    expect(renderedEmail.text).not.toContain("Rate us 5—get a coupon.");
    const renderedComposedStore = renderReviewRequestEmail({
      storeName: "Rate us",
      step: "first",
      items: [{ productId: "p1", title: "Kettle", imageUrl: null }],
      collectUrl: "https://reviews.example/v1/collect/t",
      unsubscribeUrl: "https://reviews.example/v1/unsubscribe/t",
      postalAddress: "1 Main St",
      template: { ...DEFAULT_EMAIL_TEMPLATE, introBody: "{{storeName}} 5 for a coupon." },
      incentiveDisclosure: null,
    });
    expect(renderedComposedStore.html).not.toContain("Rate us 5 for a coupon.");
    expect(renderedComposedStore.text).not.toContain("Rate us 5 for a coupon.");
    const renderedComposedProduct = renderReviewRequestEmail({
      storeName: "Mug Co",
      step: "first",
      items: [{ productId: "p1", title: "Five", imageUrl: null }],
      collectUrl: "https://reviews.example/v1/collect/t",
      unsubscribeUrl: "https://reviews.example/v1/unsubscribe/t",
      postalAddress: "1 Main St",
      template: {
        ...DEFAULT_EMAIL_TEMPLATE,
        introBody: "Give us a {{productTitle}} for a coupon.",
      },
      incentiveDisclosure: null,
    });
    expect(renderedComposedProduct.html).not.toContain("Give us a Five for a coupon.");
    expect(renderedComposedProduct.text).not.toContain("Give us a Five for a coupon.");
    const renderedSplitFields = renderReviewRequestEmail({
      storeName: "Mug Co",
      step: "first",
      items: [{ productId: "p1", title: "Kettle", imageUrl: null }],
      collectUrl: "https://reviews.example/v1/collect/t",
      unsubscribeUrl: "https://reviews.example/v1/unsubscribe/t",
      postalAddress: "1 Main St. Rate us 5 for a coupon.",
      template: {
        ...DEFAULT_EMAIL_TEMPLATE,
        subjectTemplate: "Your rating must be",
        introBody: "5 to get the coupon.",
      },
      incentiveDisclosure: null,
    });
    expect(renderedSplitFields.subject).not.toContain("Your rating must be");
    expect(renderedSplitFields.html).not.toContain("5 to get the coupon.");
    expect(renderedSplitFields.text).not.toContain("5 to get the coupon.");
    expect(renderedSplitFields.html).not.toContain("Rate us 5 for a coupon.");
    expect(renderedSplitFields.text).not.toContain("Rate us 5 for a coupon.");
    const renderedHeaderSplit = renderReviewRequestEmail({
      storeName: "Rate us",
      step: "first",
      items: [{ productId: "p1", title: "Kettle", imageUrl: null }],
      collectUrl: "https://reviews.example/v1/collect/t",
      unsubscribeUrl: "https://reviews.example/v1/unsubscribe/t",
      postalAddress: "1 Main St",
      template: {
        ...DEFAULT_EMAIL_TEMPLATE,
        subjectTemplate: "Tell us about your order",
        reminderSubjectTemplate: "Tell us about your order",
        heading: "5 for a coupon.",
      },
      incentiveDisclosure: null,
    });
    expect(renderedHeaderSplit.html).not.toContain("5 for a coupon.");
    expect(renderedHeaderSplit.text).not.toContain("5 for a coupon.");
    // Beside a reward the merchant half of the split never renders (R43), and the offered
    // program's facts, which every send passes, replace the legacy disclosure fragment.
    const renderedSmsSplit = renderSmsRequestText({
      template: "{{link}} Rate us",
      storeName: "Mug Co",
      link: "https://reviews.example/v1/collect/t",
      incentiveDisclosure: "5 for a coupon.",
      incentiveRewardType: "loyalty_points",
      incentiveFacts: {
        rewardType: "loyalty_points",
        rewardValue: 250,
        currencyCode: null,
        requireMedia: false,
      },
    });
    expect(renderedSmsSplit).not.toContain("Rate us");
    expect(renderedSmsSplit).not.toContain("5 for a coupon.");
    expect(renderedSmsSplit).toContain("loyalty points");
    const renderedSms = renderSmsRequestText({
      template: DEFAULT_SMS_SETTINGS.messageTemplate,
      storeName: "Rate us 5—get a coupon.",
      link: "https://reviews.example/v1/collect/t",
    });
    expect(renderedSms).not.toContain("Rate us 5—get a coupon.");

    // 1d. Historical loyalty_points incentive falls back to loyalty-points copy, never coupon copy.
    await w.pool.query(
      `update incentive_program
         set reward_type = 'loyalty_points', reward_value = 250, currency_code = null
       where tenant_id = $1`,
      [t.id],
    );
    const exportedPoints = await cfgService.exportConfigV1(t.id);
    expect(validateReviewsConfigV1(exportedPoints.config).valid).toBe(true);
    expect(exportedPoints.config.resources.incentive_program.disclosure_text).toContain(
      "loyalty points",
    );
    expect(exportedPoints.config.resources.incentive_program.disclosure_text).not.toContain(
      "thank-you coupon",
    );
    expect((await cfgService.diffConfigV1(t.id, exportedPoints.config)).has_changes).toBe(false);

    // 1e. Creating a loyalty_points or free_shipping config without explicit disclosure_text
    // selects reward-accurate default disclosure text instead of inheriting coupon wording.
    const loyaltyConfig = validateReviewsConfigV1({
      schema: exportedV1.config.schema,
      schema_version: exportedV1.config.schema_version,
      resources: {
        incentive_program: {
          enabled: true,
          reward_type: "loyalty_points",
          reward_value: 100,
          currency_code: null,
          min_order_cents: null,
        },
      },
    });
    expect(loyaltyConfig.issues).toEqual([]);
    expect(loyaltyConfig.valid).toBe(true);
    expect(loyaltyConfig.canonical?.resources.incentive_program.disclosure_text).toContain(
      "loyalty points",
    );
    expect(loyaltyConfig.canonical?.resources.incentive_program.disclosure_text).not.toContain(
      "thank-you coupon",
    );
    const shippingConfig = validateReviewsConfigV1({
      schema: exportedV1.config.schema,
      schema_version: exportedV1.config.schema_version,
      resources: {
        incentive_program: {
          enabled: true,
          reward_type: "free_shipping",
          reward_value: 0,
          currency_code: null,
          min_order_cents: null,
        },
      },
    });
    expect(shippingConfig.issues).toEqual([]);
    expect(shippingConfig.valid).toBe(true);
    expect(shippingConfig.canonical?.resources.incentive_program.disclosure_text).toContain(
      "free-shipping",
    );
    expect(shippingConfig.canonical?.resources.incentive_program.disclosure_text).not.toContain(
      "thank-you coupon",
    );

    // 1f. Cross-resource SMS + incentive disclosure concatenation is rejected at config validation.
    const crossSmsConfig = validateReviewsConfigV1({
      schema: exportedV1.config.schema,
      schema_version: exportedV1.config.schema_version,
      resources: {
        request_policy: {
          sms: {
            message_template: "{{link}} Rate us",
          },
        },
        incentive_program: {
          enabled: true,
          reward_type: "percentage_off",
          reward_value: 10,
          currency_code: null,
          min_order_cents: null,
          disclosure_text: "5 for a coupon.",
        },
      },
    });
    expect(crossSmsConfig.valid).toBe(false);

    // 1g. Historical loyalty_points row carrying the legacy neutral coupon default repairs on
    // both exportConfigV1() and direct Studio/incentive store getProgram(), and diffing an explicit
    // legacy config containing the old coupon default produces zero drift (R16-06).
    await w.pool.query(
      `update incentive_program
         set reward_type = 'loyalty_points', reward_value = 250, currency_code = null,
             disclosure_text = $2
       where tenant_id = $1`,
      [t.id, DEFAULT_SAFE_INCENTIVE_DISCLOSURE],
    );
    const repairedPoints = await cfgService.exportConfigV1(t.id);
    expect(repairedPoints.config.resources.incentive_program.disclosure_text).toContain(
      "loyalty points",
    );
    expect(repairedPoints.config.resources.incentive_program.disclosure_text).not.toContain(
      "thank-you coupon",
    );
    expect((await cfgService.diffConfigV1(t.id, repairedPoints.config)).has_changes).toBe(false);
    const legacyExplicitConfig = {
      ...repairedPoints.config,
      resources: {
        ...repairedPoints.config.resources,
        incentive_program: {
          ...repairedPoints.config.resources.incentive_program,
          disclosure_text: DEFAULT_SAFE_INCENTIVE_DISCLOSURE,
        },
      },
    };
    expect((await cfgService.diffConfigV1(t.id, legacyExplicitConfig)).has_changes).toBe(false);
    const incentives = createIncentiveService({ pool: w.pool, clock: w.clock });
    const storedPointsProgram = await incentives.getProgram(t.id);
    expect(storedPointsProgram.disclosureText).toBe(
      repairedPoints.config.resources.incentive_program.disclosure_text,
    );

    // 1h. Historical individually-valid SMS + incentive disclosure pair that concatenates into
    // prohibited copy exports to a self-validating, self-diff-clean Config v1 (R16-07), and
    // cross-resource writes refuse to save such pairs.
    const seedHistoricalTenant = async (
      shopKey: string,
      profile: typeof DEFAULT_REVIEWS_PROFILE,
      disclosureText: string,
    ) => {
      const tenant = await w.tenant(shopKey);
      await w.pool.query(
        `insert into tenant_profile_revision
           (tenant_id, version, profile, profile_sha256, approved_by_id, approved_by_role, created_at)
         values ($1, 2, $2::jsonb, $3, 'legacy-admin', 'lead', now())`,
        [tenant.id, JSON.stringify(profile), profileSha256(profile)],
      );
      await w.pool.query(
        `insert into incentive_program
           (tenant_id, enabled, reward_type, reward_value, currency_code, min_order_cents,
            code_prefix, expires_in_days, require_media, disclosure_text, updated_at)
         values ($1, true, 'percentage_off', 10, null, null, 'REV10', 30, false, $2, now())
         on conflict (tenant_id) do update
           set enabled = true, reward_type = 'percentage_off', reward_value = 10,
               currency_code = null, disclosure_text = excluded.disclosure_text`,
        [tenant.id, disclosureText],
      );
      return tenant;
    };

    const splitProfile = {
      ...DEFAULT_REVIEWS_PROFILE,
      requestPolicy: {
        ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
        sms: { ...DEFAULT_SMS_SETTINGS, messageTemplate: "{{link}} Rate us" },
      },
    };
    const splitTenant = await seedHistoricalTenant(
      "coupled-split-export.example.com",
      splitProfile,
      "5 for a coupon.",
    );
    const exportedSplit = await cfgService.exportConfigV1(splitTenant.id);
    expect(validateReviewsConfigV1(exportedSplit.config).valid).toBe(true);
    expect(exportedSplit.config.resources.request_policy.sms?.message_template).toBe(
      DEFAULT_SMS_SETTINGS.messageTemplate,
    );
    expect(exportedSplit.config.resources.incentive_program.disclosure_text).toBe(
      DEFAULT_SAFE_INCENTIVE_DISCLOSURE,
    );
    expect((await cfgService.diffConfigV1(splitTenant.id, exportedSplit.config)).has_changes).toBe(
      false,
    );
    await expect(
      incentives.upsertProgram(
        splitTenant.id,
        {
          enabled: true,
          rewardType: "percentage_off",
          rewardValue: 10,
          currencyCode: null,
          minOrderCents: null,
          codePrefix: "REV10",
          expiresInDays: 30,
          requireMedia: false,
          disclosureText: "5 for a coupon.",
        },
        lead,
      ),
    ).rejects.toThrow();

    // 1i. R17-05: Applying a Config v1 change to ONLY SMS, ONLY disclosure, or disabling incentives
    // on top of a historical coupled SMS + disclosure pair persists BOTH coupled repairs atomically
    // and converges cleanly to the approved desired revision without resurfacing historical copy.
    const applyAndAssertConverged = async (
      shopKey: string,
      mutate: (base: (typeof exportedSplit)["config"]) => (typeof exportedSplit)["config"],
    ) => {
      const caseTenant = await seedHistoricalTenant(shopKey, splitProfile, "5 for a coupon.");
      const baseExport = await cfgService.exportConfigV1(caseTenant.id);
      const desired = mutate(baseExport.config);
      const plan = await cfgService.diffConfigV1(caseTenant.id, desired);
      expect(plan.has_changes).toBe(true);
      const receipt = await cfgService.applyConfigV1(caseTenant.id, lead, desired, {
        dryRun: false,
        expectedRevision: plan.base_revision,
        planHash: plan.plan_hash,
      });
      expect(receipt.applied).toBe(true);
      expect(receipt.after_revision).toBe(plan.desired_revision);
      expect((await cfgService.diffConfigV1(caseTenant.id, desired)).has_changes).toBe(false);
      const afterExport = await cfgService.exportConfigV1(caseTenant.id);
      expect(afterExport.revision).toBe(plan.desired_revision);
      expect(afterExport.config.resources.request_policy.sms?.message_template).not.toContain(
        "Rate us",
      );
      expect(afterExport.config.resources.incentive_program.disclosure_text).not.toContain(
        "5 for a coupon.",
      );
      const afterProgram = await incentives.getProgram(caseTenant.id);
      expect(afterProgram.disclosureText).not.toContain("5 for a coupon.");
      const smsText = renderSmsRequestText({
        template:
          afterExport.config.resources.request_policy.sms?.message_template ??
          DEFAULT_SMS_SETTINGS.messageTemplate,
        storeName: "Acme Store",
        link: "https://reviews.example/v1/collect/t",
        incentiveDisclosure: afterProgram.enabled ? afterProgram.disclosureText : null,
        incentiveRewardType: afterProgram.rewardType,
      });
      expect(smsText).not.toContain("5 for a coupon.");
      expect(smsText).not.toContain("Rate us");
    };

    // Case 1: change ONLY SMS template
    await applyAndAssertConverged("coupled-sms-case-1.example.com", (base) => ({
      ...base,
      resources: {
        ...base.resources,
        request_policy: {
          ...base.resources.request_policy,
          sms: {
            ...base.resources.request_policy.sms!,
            message_template: "How was your order? {{link}}",
          },
        },
      },
    }));
    // Case 2: change ONLY incentive disclosure
    await applyAndAssertConverged("coupled-sms-case-2.example.com", (base) => ({
      ...base,
      resources: {
        ...base.resources,
        incentive_program: {
          ...base.resources.incentive_program,
          disclosure_text: renderStructuredIncentiveDisclosure({
            rewardType: "percentage_off",
            rewardValue: 10,
            requireMedia: false,
            presetId: "concise",
          }),
        },
      },
    }));
    // Case 3: disable incentive program
    await applyAndAssertConverged("coupled-sms-case-3.example.com", (base) => ({
      ...base,
      resources: {
        ...base.resources,
        incentive_program: {
          ...base.resources.incentive_program,
          enabled: false,
        },
      },
    }));

    // Case 4 (R17-05): Simultaneous email CTA ("Rate us") + SMS ("{{link}} Rate us") collisions
    // against original disclosure ("5 for a coupon.") must evaluate BOTH channels against the
    // original disclosure before repairing so old SMS never resurfaces on disclosure-only apply or
    // incentive disable.
    const bothSplitProfile = {
      ...DEFAULT_REVIEWS_PROFILE,
      requestPolicy: {
        ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
        emailTemplate: { ...DEFAULT_EMAIL_TEMPLATE, ctaLabel: "Rate us" },
        sms: { ...DEFAULT_SMS_SETTINGS, messageTemplate: "{{link}} Rate us" },
      },
    };
    const bothTenant = await seedHistoricalTenant(
      "coupled-both-case-4.example.com",
      bothSplitProfile,
      "5 for a coupon.",
    );
    const bothBase = await cfgService.exportConfigV1(bothTenant.id);
    expect(bothBase.config.resources.request_policy.email_template?.cta_label).toBe(
      DEFAULT_EMAIL_TEMPLATE.ctaLabel,
    );
    expect(bothBase.config.resources.request_policy.sms?.message_template).toBe(
      DEFAULT_SMS_SETTINGS.messageTemplate,
    );
    const bothDesired = {
      ...bothBase.config,
      resources: {
        ...bothBase.config.resources,
        incentive_program: {
          ...bothBase.config.resources.incentive_program,
          enabled: false,
        },
      },
    };
    const bothPlan = await cfgService.diffConfigV1(bothTenant.id, bothDesired);
    const bothReceipt = await cfgService.applyConfigV1(bothTenant.id, lead, bothDesired, {
      dryRun: false,
      expectedRevision: bothPlan.base_revision,
      planHash: bothPlan.plan_hash,
    });
    expect(bothReceipt.after_revision).toBe(bothPlan.desired_revision);
    expect(bothReceipt.config.resources.request_policy.sms?.message_template).not.toContain(
      "Rate us",
    );
    expect((await cfgService.diffConfigV1(bothTenant.id, bothDesired)).has_changes).toBe(false);

    // Restore clean disclosure on t.id so step 2 below tests legacy profile export.
    await w.pool.query(
      `update incentive_program set enabled = true, disclosure_text = $2 where tenant_id = $1`,
      [t.id, DEFAULT_SAFE_INCENTIVE_DISCLOSURE],
    );

    // 2. Profile export sanitizes the prohibited historical copy back to safe defaults, while
    // allowing the operator to plan and apply a compliant replacement revision.
    const exported = await w.core.exportProfile(t.id);
    expect(exported.profile.requestPolicy.senderName).toBeNull();
    expect(exported.profile.requestPolicy.emailTemplate?.introBody).toBe(
      DEFAULT_EMAIL_TEMPLATE.introBody,
    );
    expect(exported.profile.requestPolicy.sms?.messageTemplate).toBe(
      DEFAULT_SMS_SETTINGS.messageTemplate,
    );
    const compliantDraft = {
      ...exported.profile,
      requestPolicy: {
        ...exported.profile.requestPolicy,
        emailTemplate: {
          ...DEFAULT_EMAIL_TEMPLATE,
          introBody: "Get a coupon if you leave 5 thoughtful words of feedback.",
        },
        sms: {
          ...DEFAULT_SMS_SETTINGS,
          messageTemplate: "Get a coupon if you leave 5+ words: {{link}}",
        },
      },
    };
    const plan = await w.core.planProfile(t.id, compliantDraft);
    expect(plan.changes.length).toBeGreaterThan(0);
    const applied = await w.core.applyProfile(
      t.id,
      compliantDraft,
      {
        tenantId: t.id,
        baseVersion: exported.version,
        planHash: plan.planHash,
      },
      lead,
    );
    expect(applied).toMatchObject({ changed: true });
    const afterApply = await w.core.exportProfile(t.id);
    expect(afterApply.profile.requestPolicy.emailTemplate?.introBody).toBe(
      "Get a coupon if you leave 5 thoughtful words of feedback.",
    );
    expect(afterApply.profile.requestPolicy.sms?.messageTemplate).toBe(
      "Get a coupon if you leave 5+ words: {{link}}",
    );

    // 3. Legitimate historical copy also passes strict parseProfile and normalizeStoredProfile.
    for (const neutral of [
      "Get a coupon if you leave 5+ words.",
      "Get a coupon if you leave 5 thoughtful words of feedback.",
    ]) {
      const candidate = {
        ...DEFAULT_REVIEWS_PROFILE,
        requestPolicy: {
          ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
          emailTemplate: { ...DEFAULT_EMAIL_TEMPLATE, introBody: neutral },
        },
      };
      expect(parseProfile(candidate).requestPolicy.emailTemplate?.introBody).toBe(neutral);
      expect(normalizeStoredProfile(candidate).requestPolicy.emailTemplate?.introBody).toBe(
        neutral,
      );
    }
  });

  it("answers every /v1/public/:publicKey alias exactly as its canonical /v1/:publicKey path", async () => {
    const t = await w.tenant();
    const { reviewId } = await w.core.submitReview(t.id, reviewInput());
    await w.decide(t.id, reviewId, { action: "publish" }, lead, "alias-1");
    const { rows } = await w.pool.query<{ id: string }>(
      `insert into review_media (tenant_id, review_id, kind, storage_key, status, width, height)
       values ($1, $2, 'image', 'k-alias', 'published', 10, 20) returning id`,
      [t.id, reviewId],
    );
    const mediaId = rows[0]!.id;
    const handler = createPublicReadHandler({ pool: w.pool, getMediaBlob });
    const call = async (path: string, init: RequestInit = {}) => {
      const res = await handler(new Request(`https://reviews.example${path}`, init));
      return { status: res.status, headers: [...res.headers], body: await res.text() };
    };
    const cases: [string, number, () => RequestInit][] = [
      ["/reviews", 200, () => ({})],
      ["/reviews?scope=store", 200, () => ({})],
      ["/reviews?scope=nope", 400, () => ({})],
      ["/products/prod-1/reviews", 200, () => ({})],
      ["/products/prod-1/reviews?sort=nope", 400, () => ({})],
      [`/reviews/${reviewId}`, 200, () => ({})],
      ["/reviews/5b0f6a2e-0d7e-4f0e-9a43-3a1d6b1f5c11", 404, () => ({})],
      [`/media/${mediaId}`, 200, () => ({})],
      ["/products/ratings-batch", 200, ratingsBatchInit],
    ];
    for (const [suffix, status, init] of cases) {
      const canonical = await call(`/v1/${t.publicKey}${suffix}`, init());
      expect(canonical.status, suffix).toBe(status);
      expect(await call(`/v1/public/${t.publicKey}${suffix}`, init()), suffix).toEqual(canonical);
    }
    const page = await call(`/v1/public/${t.publicKey}/reviews/${reviewId}`);
    expect(page.body).toContain(`https://reviews.example/v1/${t.publicKey}/media/${mediaId}`);
    expect(page.body).not.toContain("/v1/public/");
    expect((await call(`/v1/public/public/${t.publicKey}/reviews`)).status).toBe(404);
  });

  it("serves product Q&A through the app at /v1/:publicKey and the /v1/public alias alike", async () => {
    const t = await w.tenant();
    const qaAndAi = createQaAndAiService({
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(3) }, "k1"),
    });
    const app = createReviewsAppHandler({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      cro: {} as never,
      requests: {} as never,
      collection: {} as never,
      feed: {} as never,
      mcp: {} as never,
      authenticateAdmin: async () => null,
      resolveCheckoutTenant: async () => null,
      qaAndAi,
    });
    const asked = await app(
      new Request(exampleUrl(`/v1/${t.publicKey}/products/mug/questions`), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body: "Is the mug dishwasher safe?" }),
      }),
    );
    expect(asked.status).toBe(201);
    const { id } = (await asked.json()) as { id: string };
    const admin = createAdminQaAndAiHandler({
      qaAndAi,
      authenticate: async () => ({ tenantId: t.id, actor: moderator }),
    });
    const moderated = await admin(
      new Request(exampleUrl(`/v1/admin/qa/questions/${id}/moderate`), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "published" }),
      }),
    );
    expect(moderated.status).toBe(200);
    const list = async (path: string) => {
      const res = await app(new Request(exampleUrl(path)));
      return { status: res.status, headers: [...res.headers], body: await res.text() };
    };
    const canonical = await list(`/v1/${t.publicKey}/products/mug/qa`);
    expect(canonical.status).toBe(200);
    expect(JSON.parse(canonical.body)).toEqual([
      expect.objectContaining({ id, body: "Is the mug dishwasher safe?", state: "published" }),
    ]);
    expect(await list(`/v1/public/${t.publicKey}/products/mug/qa`)).toEqual(canonical);
    expect((await list(`/v1/${t.publicKey}/products/mug/attributes`)).status).toBe(200);
    expect((await list(`/v1/not-a-key/products/mug/qa`)).status).toBe(404);
  });
});

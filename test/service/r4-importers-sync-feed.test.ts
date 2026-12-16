import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGoogleFeedHandler } from "../../src/api/google-feed.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createGoogleFeedService } from "../../src/service/google-feed.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createRatingSyncService } from "../../src/service/rating-sync.ts";
import { createWorld, DAY, lead, reviewInput, type World } from "../support/world.ts";

describe("Unit R4 service: idempotent importers, erasure tombstones, rating sync outbox & rotating Google feed", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("imports Judge.me & Okendo CSV+API idempotently across +/-1 UTC day, re-moderates hidden rows, honors erasure tombstones, and rejects SSRF media", async () => {
    const { id: tenantId } = await w.tenant("importer.example.com");
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: ({ productId, handle }) => {
        if (productId === "101" || handle === "hero-book") return "prod-hero";
        return null;
      },
      verifyOrderMatch: async ({ email, productId }) =>
        email === "alice@example.com" && productId === "prod-hero",
    });

    const csv = [
      "title,body,rating,review_date,reviewer_name,reviewer_email,product_id,product_handle,reply,reply_date,picture_urls,curated",
      '"Amazing","Best storybook ever!",5,2026-12-01 23:55:00 UTC,Alice,alice@example.com,101,hero-book,"Thank you Alice!",2026-12-02,http://169.254.169.254/latest/meta-data/,ok',
      '"Rough","Corner bent in transit",2,2026-12-01 10:00:00 UTC,Bob,bob@example.com,101,hero-book,,, ,spam',
      '"Orphan","Unknown product row",4,2026-12-01 10:00:00 UTC,Eve,eve@example.com,999,missing-handle,,, ,ok',
    ].join("\n");

    const firstRun = await importer.importJudgemeCsv(tenantId, csv);
    expect(firstRun.counts.created).toBe(2);
    expect(firstRun.counts.publishedOnImport).toBe(1);
    expect(firstRun.counts.queuedForModeration).toBe(1);
    expect(firstRun.unmapped).toHaveLength(1);
    expect(firstRun.rejectedMediaUrls).toEqual(["http://169.254.169.254/latest/meta-data/"]);

    // Exact same CSV file uploaded again -> refused whole because earlier batch is completed (§7.2)!
    await expect(importer.importJudgemeCsv(tenantId, csv)).rejects.toMatchObject({
      code: "command_conflict",
    });

    // API import on neighbouring UTC day (2026-12-02T00:05Z) merges with Alice's row without creating duplicates or blanking reply!
    const apiRun = await importer.importNormalizedRows(tenantId, {
      source: "import_judgeme",
      fileHash: "api-run-hash-1",
      rows: [
        {
          source: "import_judgeme",
          sourceId: "jm-api-555",
          subjectKind: "product",
          productId: "101",
          productHandle: "hero-book",
          sku: null,
          title: "Amazing",
          body: "Best storybook ever!",
          rating: 5,
          submittedAt: new Date("2026-12-02T00:05:00.000Z"),
          authorName: "Alice",
          authorEmail: "alice@example.com",
          sourceStatus: "hidden", // Source moved published -> hidden: opens remoderation_item, keeps in-app decision!
          replyBody: null,
          replyDate: null,
          replyIsPublic: true,
          imageUrls: [],
          vendorVerifiedClaim: true,
        },
      ],
    });
    expect(apiRun.counts.created).toBe(0);
    expect(apiRun.counts.merged).toBe(1);
    expect(apiRun.counts.remoderationOpened).toBe(1);

    // Reply from CSV was preserved (not blanked by API import)!
    const replies = await w.pool.query<{ body: string }>(
      "select body from reply where tenant_id = $1",
      [tenantId],
    );
    expect(replies.rows).toEqual([{ body: "Thank you Alice!" }]);

    // Alice's row is verified_buyer via host order match; Bob's hidden row is pending blind!
    const queue = await w.core.moderationQueue(tenantId);
    expect(queue).toHaveLength(1);
    expect(queue[0]?.review.authorDisplayName).toBe("Bob");

    // Erase Alice's review, finalize erasure (writes erasure_tombstone), then re-import -> skipped as tombstone hit!
    const aliceRow = await w.pool.query<{ id: string }>(
      "select id from review where tenant_id = $1 and state = 'published' limit 1",
      [tenantId],
    );
    const aliceReviewId = aliceRow.rows[0]!.id;
    await w.core.eraseReview(tenantId, aliceReviewId);
    const openJobs = await w.core.outbox(tenantId, { open: true });
    await w.core.markOutboxDone(
      tenantId,
      openJobs.map((j) => j.id),
    );
    await w.core.finalizeErasure(tenantId, aliceReviewId);

    const reimportAfterErase = await importer.importNormalizedRows(tenantId, {
      source: "import_okendo",
      fileHash: "okendo-after-erase",
      rows: [
        {
          source: "import_okendo",
          sourceId: "ok-999",
          subjectKind: "product",
          productId: null,
          productHandle: "hero-book",
          sku: null,
          title: "Amazing",
          body: "Best storybook ever!",
          rating: 5,
          submittedAt: new Date("2026-12-01T23:55:00.000Z"),
          authorName: "Alice",
          authorEmail: "alice@example.com",
          sourceStatus: "published",
          replyBody: null,
          replyDate: null,
          replyIsPublic: true,
          imageUrls: [],
          vendorVerifiedClaim: true,
        },
      ],
    });
    expect(reimportAfterErase.counts.created).toBe(0);
    expect(reimportAfterErase.counts.tombstoneSkipped).toBe(1);
  });

  it("drains outbox to sync Shopify-format reviews.rating metafields and chunks storefront revalidation in batches of 20", async () => {
    const { id: tenantId } = await w.tenant("sync-shop.myshopify.com");
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: "prod-sync-1" },
        content: { body: "Solid build.", rating: 5 },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "pub-sync-1");

    const writtenMetafields: unknown[] = [];
    const purgedKeys: string[][] = [];
    const revalidatedChunks: string[][] = [];

    const sync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      writeHostMetafields: async (payload) => {
        writtenMetafields.push(payload);
      },
      purgeCdn: async (keys) => {
        purgedKeys.push([...keys]);
      },
      revalidateStorefront: async (tags) => {
        revalidatedChunks.push([...tags]);
      },
    });

    const processed = await sync.drainOutbox(tenantId);
    expect(processed).toBeGreaterThanOrEqual(4);
    expect(writtenMetafields[0]).toMatchObject({
      productId: "prod-sync-1",
      ratingJson: JSON.stringify({ value: "5.0", scale_min: "1.0", scale_max: "5.0" }),
      ratingCount: 1,
    });
    expect(purgedKeys.length).toBeGreaterThan(0);
    expect(await w.core.outbox(tenantId, { open: true })).toEqual([]);

    // Verify 25 tags revalidate in chunks of 20 + 5 (§2.5)
    revalidatedChunks.length = 0;
    await sync.revalidateTagsInChunks(Array.from({ length: 25 }, (_, i) => `product:p-${i}`));
    expect(revalidatedChunks.map((c) => c.length)).toEqual([20, 5]);
  });

  it("serves rotating path-token Google v2.4 XML feed with 7-day grace period and Machine 3 feed state transitions", async () => {
    const { id: tenantId } = await w.tenant("feed-shop.example.com");
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: "prod-feed-1" },
        content: { title: "Nice", body: "Works great!", rating: 1 },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "pub-feed-1");

    const feedService = createGoogleFeedService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
    });
    const handler = createGoogleFeedHandler({ feed: feedService });

    const { token: token1 } = await feedService.rotateToken(tenantId);
    const res1 = await handler(
      new Request(`https://reviews.example.com/v1/feeds/google/${token1}`),
    );
    expect(res1.status).toBe(200);
    expect(res1.headers.get("content-type")).toContain("application/xml");
    const xml1 = await res1.text();
    expect(xml1).toContain("<version>2.4</version>");
    expect(xml1).toContain('<overall min="1" max="5">1</overall>');
    expect(xml1).toContain(`#review-${reviewId}`);

    // Unpublish as spam -> feed now includes it with <is_spam>true</is_spam> (Machine 3!)
    await w.decide(
      tenantId,
      reviewId,
      {
        action: "unpublish",
        reason: "fake",
        evidence: { kind: "note", text: "Confirmed duplicate test account submission." },
      },
      lead,
      "unpub-feed-spam",
    );
    const resSpam = await handler(
      new Request(`https://reviews.example.com/v1/feeds/google/${token1}`),
    );
    expect(await resSpam.text()).toContain("<is_spam>true</is_spam>");

    // Rotate token: old token works for 7 days, refused after day 7 (§5.6)!
    const { token: token2 } = await feedService.rotateToken(tenantId);
    w.clock.advance(6 * DAY);
    expect(
      (await handler(new Request(`https://reviews.example.com/v1/feeds/google/${token1}`))).status,
    ).toBe(200);
    w.clock.advance(2 * DAY);
    expect(
      (await handler(new Request(`https://reviews.example.com/v1/feeds/google/${token1}`))).status,
    ).toBe(404);
    expect(
      (await handler(new Request(`https://reviews.example.com/v1/feeds/google/${token2}`))).status,
    ).toBe(200);
  });
});

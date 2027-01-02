import { createHash } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGoogleFeedHandler } from "../../src/api/google-feed.ts";
import type { NormalizedImportRow } from "../../src/domain/import-key.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCdnPurgeAdapter } from "../../src/service/cdn-purge.ts";
import { createGoogleFeedService } from "../../src/service/google-feed.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createRatingSyncService } from "../../src/service/rating-sync.ts";
import { createSyndicationFeedService } from "../../src/service/syndication-feed.ts";
import { createWorld, DAY, lead, reviewInput, type World } from "../support/world.ts";

const raceRow = (
  submittedAt: string,
  extra: Partial<NormalizedImportRow> = {},
): NormalizedImportRow => ({
  source: "import_okendo" as const,
  sourceId: null,
  subjectKind: "product" as const,
  productId: "p",
  productHandle: null,
  sku: null,
  title: "Race",
  body: "Same review exported twice",
  rating: 4,
  submittedAt: new Date(submittedAt),
  authorName: "Rae",
  authorEmail: "rae@example.com",
  sourceStatus: "published" as const,
  replyBody: null,
  replyDate: null,
  replyIsPublic: true,
  imageUrls: [],
  vendorVerifiedClaim: false,
  ...extra,
});

const settled = (work: Promise<unknown>) =>
  Promise.race([
    work.then(() => "done"),
    new Promise((resolve) => setTimeout(() => resolve("blocked"), 300)),
  ]);

describe("Unit R4 service: idempotent importers, erasure tombstones, rating sync outbox & rotating Google feed", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("imports Judge.me & Okendo CSV+API idempotently across +/-1 UTC day, re-moderates hidden rows, honors erasure tombstones, and rejects SSRF media", async () => {
    const { id: tenantId } = await w.liveTenant("importer.example.com");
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
      verifyOrderMatch: async ({ email, claims }) =>
        claims.map(({ productId }) => email === "alice@example.com" && productId === "prod-hero"),
    });

    const csv = [
      "title,body,rating,review_date,reviewer_name,reviewer_email,product_id,product_handle,reply,reply_date,picture_urls,curated",
      '"Amazing","Best ceramic mug ever!",5,2026-12-01 23:55:00 UTC,Alice,alice@example.com,101,hero-book,"Thank you Alice!",2026-12-02,http://169.254.169.254/latest/meta-data/,ok',
      '"Rough","Corner bent in transit",2,2026-12-01 10:00:00 UTC,Bob,bob@example.com,101,hero-book,,, ,spam',
      '"Orphan","Unknown product row",4,2026-12-01 10:00:00 UTC,Eve,eve@example.com,999,missing-handle,,, ,ok',
    ].join("\n");

    const firstRun = await importer.importJudgemeCsv(tenantId, csv);
    expect(firstRun.counts.created).toBe(2);
    expect(firstRun.counts.publishedOnImport).toBe(1);
    expect(firstRun.counts.queuedForModeration).toBe(1);
    expect(firstRun.unmapped).toHaveLength(1);
    expect(firstRun.rejectedMediaUrls).toEqual(["http://169.254.169.254/latest/meta-data/"]);

    await expect(importer.importJudgemeCsv(tenantId, csv)).rejects.toMatchObject({
      code: "command_conflict",
    });

    const uninstall = (id: string) =>
      w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [id, w.clock.now()]);
    const imported = async (id: string) => {
      const { rows } = await w.pool.query<{ reviews: number; batches: string[] }>(
        `select (select count(*)::int from review where tenant_id = $1) as reviews,
           array(select status::text from import_batch where tenant_id = $1) as batches`,
        [id],
      );
      return rows[0];
    };
    const { id: uninstalledId } = await w.liveTenant("importer-uninstalled.example.com");
    await uninstall(uninstalledId);
    await expect(importer.importJudgemeCsv(uninstalledId, csv)).rejects.toMatchObject({
      code: "illegal_transition",
    });
    expect(await imported(uninstalledId)).toEqual({ reviews: 0, batches: [] });

    const { id: leavingId } = await w.liveTenant("importer-leaving.example.com");
    const midImport = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: () => "prod-hero",
      verifyOrderMatch: async () => {
        await uninstall(leavingId);
        return true;
      },
    });
    // Dated before now, so the host is asked about them.
    const pastCsv = csv.replaceAll("2026-12-01 ", "2026-11-30 ");
    await expect(midImport.importJudgemeCsv(leavingId, pastCsv)).rejects.toMatchObject({
      code: "illegal_transition",
    });
    expect(await imported(leavingId)).toEqual({ reviews: 0, batches: ["failed"] });
    expect(await importer.listImports(leavingId)).toMatchObject([
      { source: "import_judgeme", status: "failed", counts: null },
    ]);
    expect(await importer.listImports(tenantId)).toMatchObject([
      { source: "import_judgeme", status: "completed", counts: { created: 2 } },
    ]);

    const { id: partsId } = await w.liveTenant("importer-parts.example.com");
    const sendPart = (offset: number, text: string) =>
      importer.importCsvStream(partsId, {
        source: "junip_csv",
        chunks: [text],
        fileHash: createHash("sha256").update(text).digest("hex"),
        part: { offset, rows: 2, of: 4 },
      });
    const anonymous = "body,rating,created_at\nGreat,5,2026-11-01\n";
    await sendPart(0, `${anonymous}Fine,4,2026-11-01\n`);
    const second = await sendPart(2, `${anonymous}${"x".repeat(100_000)},4,2026-11-01\n`);
    expect(second.counts).toMatchObject({ created: 1, merged: 0 });
    expect(second.counts).not.toHaveProperty("part");
    expect(second.unmapped).toEqual([{ rowIndex: 3, reason: "invalid_content" }]);
    const history = await importer.listImports(partsId);
    expect(history.map((entry) => entry.part?.offset).toSorted()).toEqual([0, 2]);
    expect(history[0]?.counts).not.toHaveProperty("part");

    await w.pool.query(
      "update import_batch set status = 'running', finished_at = null where tenant_id = $1",
      [partsId],
    );
    await expect(sendPart(0, `${anonymous}Fine,4,2026-11-01\n`)).rejects.toMatchObject({
      code: "command_conflict",
    });
    await w.pool.query(
      "update import_batch set created_at = created_at - interval '16 minutes' where tenant_id = $1",
      [partsId],
    );
    expect((await sendPart(0, `${anonymous}Fine,4,2026-11-01\n`)).counts).toMatchObject({
      created: 0,
      merged: 2,
    });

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
          body: "Best ceramic mug ever!",
          rating: 5,
          submittedAt: new Date("2026-12-02T00:05:00.000Z"),
          authorName: "Alice",
          authorEmail: "alice@example.com",
          sourceStatus: "hidden",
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

    const replies = await w.pool.query<{ body: string }>(
      "select body from reply where tenant_id = $1",
      [tenantId],
    );
    expect(replies.rows).toEqual([{ body: "Thank you Alice!" }]);

    const queue = await w.core.moderationQueue(tenantId);
    expect(queue).toHaveLength(1);
    expect(queue[0]?.review.authorDisplayName).toBe("Bob");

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
          body: "Best ceramic mug ever!",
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

  it("serializes concurrent neighbouring-day imports and enqueues public-change outbox jobs for published imports and replies", async () => {
    const { id: tenantId } = await w.liveTenant("importer-race.example.com");
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: () => "prod-race",
    });
    const runs = await Promise.all([
      importer.importNormalizedRows(tenantId, {
        source: "import_okendo",
        fileHash: "race-a",
        rows: [raceRow("2026-12-01T23:55:00.000Z")],
      }),
      importer.importNormalizedRows(tenantId, {
        source: "import_okendo",
        fileHash: "race-b",
        rows: [raceRow("2026-12-02T00:05:00.000Z")],
      }),
    ]);
    expect(runs.map((r) => r.counts.created).toSorted()).toEqual([0, 1]);
    expect(runs.map((r) => r.counts.merged).toSorted()).toEqual([0, 1]);
    const reviews = await w.pool.query<{ id: string }>(
      "select id from review where tenant_id = $1",
      [tenantId],
    );
    expect(reviews.rows).toHaveLength(1);
    const reviewId = reviews.rows[0]!.id;

    const jobs = await w.core.outbox(tenantId, { open: true });
    expect(
      jobs
        .filter((j) => j.cause === "publish")
        .map((j) => j.kind)
        .toSorted(),
    ).toEqual(["purge_cdn", "revalidate_storefront", "rewrite_widget_metafield", "sync_rating"]);
    expect(jobs.every((j) => j.reviewId === reviewId && j.productId === "prod-race")).toBe(true);
    await w.core.markOutboxDone(
      tenantId,
      jobs.map((j) => j.id),
    );

    await importer.importNormalizedRows(tenantId, {
      source: "import_okendo",
      fileHash: "race-reply",
      rows: [raceRow("2026-12-01T23:55:00.000Z", { replyBody: "Thanks Rae!" })],
    });
    const replyJobs = await w.core.outbox(tenantId, { open: true });
    expect(replyJobs.length).toBeGreaterThan(0);
    expect(replyJobs.every((j) => j.cause === "publish_revision" && j.reviewId === reviewId)).toBe(
      true,
    );
  });

  it("never re-creates a review whose erasure is finalized while an import runs, across a key rotation", async () => {
    const { id: tenantId } = await w.liveTenant("importer-erase-race.example.com");
    const k1 = new Uint8Array(32).fill(7);
    const k2 = new Uint8Array(32).fill(8);
    const base = {
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      resolveProductId: () => "prod-erase-race",
    };
    const importer = createImportService({ ...base, keyring: derivedKeyring({ k1 }, "k1") });
    // Dated before now, so the host is asked about them.
    const rows = [
      raceRow("2026-11-01T12:00:00.000Z"),
      raceRow("2026-11-10T12:00:00.000Z", { body: "A second review to erase" }),
    ];
    await importer.importNormalizedRows(tenantId, {
      source: "import_okendo",
      fileHash: "erase-race-a",
      rows,
    });
    const imported = await w.pool.query<{ id: string }>(
      "select id from review where tenant_id = $1 order by submitted_at",
      [tenantId],
    );
    const [firstId, secondId] = imported.rows.map((row) => row.id) as [string, string];
    // Leave the first review live through the preflight. The second is already
    // awaiting finalization and must not reach the external verifier.
    await w.core.eraseReview(tenantId, secondId);
    const jobs = await w.core.outbox(tenantId, { open: true });
    await w.core.markOutboxDone(
      tenantId,
      jobs.map((job) => job.id),
    );

    let finalized = false;
    const rotated = createImportService({
      ...base,
      keyring: derivedKeyring({ k1, k2 }, "k2"),
      retainedKeyIds: () => ["k2", "k1"],
      verifyOrderMatch: async () => {
        if (!finalized) {
          finalized = true;
          await w.core.eraseReview(tenantId, firstId);
          const purges = await w.core.outbox(tenantId, { open: true });
          await w.core.markOutboxDone(
            tenantId,
            purges.map((job) => job.id),
          );
          await w.core.finalizeErasure(tenantId, firstId);
        }
        return false;
      },
    });
    const pending = await rotated.importNormalizedRows(tenantId, {
      source: "import_okendo",
      fileHash: "pending-scrub",
      rows: [rows[1]!],
    });
    expect(pending.counts).toMatchObject({ created: 0, merged: 0, tombstoneSkipped: 1 });
    expect(finalized).toBe(false);
    const rerun = await rotated.importNormalizedRows(tenantId, {
      source: "import_okendo",
      fileHash: "erase-race-b",
      rows: [rows[0]!],
    });
    expect(finalized).toBe(true);
    expect(rerun.counts).toMatchObject({ created: 0, merged: 0, tombstoneSkipped: 1 });

    const holder = await w.pool.connect();
    let finalizing: Promise<unknown>;
    let importing: Promise<unknown>;
    try {
      await holder.query("begin");
      await holder.query(
        "select pg_advisory_xact_lock(hashtextextended($1::text || ':import_tombstone', 0))",
        [tenantId],
      );
      finalizing = w.core.finalizeErasure(tenantId, secondId);
      importing = importer.importNormalizedRows(tenantId, {
        source: "import_okendo",
        fileHash: "erase-race-c",
        rows: [raceRow("2026-12-20T12:00:00.000Z", { body: "A third, unrelated review" })],
      });
      expect(await settled(finalizing)).toBe("blocked");
      expect(await settled(importing)).toBe("blocked");
      await holder.query("commit");
    } finally {
      holder.release();
    }
    await finalizing;
    await importing;

    const live = await w.pool.query<{ body: string }>(
      `select rr.body from review r
       join review_revision rr on rr.review_id = r.id
       where r.tenant_id = $1 and r.state <> 'erased'`,
      [tenantId],
    );
    expect(live.rows).toEqual([{ body: "A third, unrelated review" }]);
  });

  it("drains outbox to sync Shopify-format reviews.rating metafields and chunks storefront revalidation in batches of 20", async () => {
    const { id: tenantId } = await w.liveTenant("sync-shop.myshopify.com");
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
      writeWidgetMetafield: async () => {},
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

    revalidatedChunks.length = 0;
    await sync.revalidateTagsInChunks(Array.from({ length: 25 }, (_, i) => `product:p-${i}`));
    expect(revalidatedChunks.map((c) => c.length)).toEqual([20, 5]);
  });

  it("resumes only unconfirmed CDN and storefront batches after a 429", async () => {
    const { id: tenantId } = await w.liveTenant();
    const expected = new Set<string>();
    const reviewIds: string[] = [];
    for (let i = 0; i < 40; i++) {
      const productId = i < 4 ? `pair-${i % 2}` : `product-${i}`;
      const { reviewId } = await w.core.submitReview(
        tenantId,
        reviewInput({
          subject: { kind: "product", productId },
          order: { orderId: `order-${i}`, lineItemId: `line-${i}` },
        }),
      );
      await w.decide(tenantId, reviewId, { action: "publish" }, lead, `publish-${i}`);
      expected.add(`review:${reviewId}`);
      expected.add(`product:${productId}`);
      reviewIds.push(reviewId);
    }

    const cdn: string[][] = [];
    const storefront: string[][] = [];
    const sync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      purgeCdn: createCdnPurgeAdapter({
        provider: "cloudflare",
        zoneId: "test-zone",
        apiToken: "local-test",
        fetchImpl: async (_url, init) => {
          cdn.push(JSON.parse(String(init?.body)).tags);
          return cdn.length === 2
            ? new Response(null, { status: 429 })
            : Response.json({ success: true });
        },
      }).toPurgeCdnCallback(),
      revalidateStorefront: async (tags) => {
        storefront.push([...tags]);
        if (storefront.length === 2) throw new Error("Storefront 429");
      },
    });

    await expect(sync.drainOutbox(tenantId)).rejects.toThrow("cloudflare purge returned HTTP 429");
    const open = await w.core.outbox(tenantId, { open: true });
    expect(open.filter((j) => j.kind === "purge_cdn")).toHaveLength(24);
    expect(open.filter((j) => j.kind === "purge_cdn").map((j) => j.reviewId)).toEqual(
      reviewIds.slice(16),
    );
    expect(open.filter((j) => j.kind === "revalidate_storefront").map((j) => j.reviewId)).toEqual(
      reviewIds.slice(11),
    );

    expect(cdn).toEqual([[...expected].slice(0, 30), [...expected].slice(30, 60)]);
    expect(storefront).toEqual([[...expected].slice(0, 20), [...expected].slice(20, 40)]);
    expect(await sync.drainOutbox(tenantId)).toBe(24 + 29);
    expect(cdn.slice(2).flat()).toEqual([...expected].slice(30));
    expect(storefront.slice(2).flat()).toEqual([...expected].slice(20));
    expect(await sync.drainOutbox(tenantId)).toBe(0);
  });

  it("keeps a single purge job pending until all of its keys have succeeded", async () => {
    const { id: tenantId } = await w.liveTenant();
    const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "publish-many-groups");
    const keys = Array.from({ length: 257 }, (_, i) => `group:${i}`);
    await w.pool.query(
      "update outbox set payload = jsonb_set(payload, '{surrogateKeys}', $2::jsonb) where tenant_id = $1 and kind = 'purge_cdn'",
      [tenantId, JSON.stringify(keys)],
    );
    const batches: string[][] = [];
    const sync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      purgeCdn: createCdnPurgeAdapter({
        provider: "fastly",
        serviceId: "test-service",
        apiKey: "local-test",
        fetchImpl: async (_url, init) => {
          const header = new Headers(init?.headers).get("Surrogate-Key");
          batches.push(header!.split(" "));
          return new Response(null, { status: batches.length === 2 ? 429 : 204 });
        },
      }).toPurgeCdnCallback(),
    });
    await expect(sync.drainOutbox(tenantId)).rejects.toThrow("fastly purge returned HTTP 429");
    const pending = await w.core.outbox(tenantId, { open: true });
    expect(pending.filter((j) => j.kind === "purge_cdn")).toHaveLength(1);
    expect(batches).toEqual([keys.slice(0, 256), keys.slice(256)]);
    expect(await sync.drainOutbox(tenantId)).toBe(1);
    expect(batches.slice(2).flat()).toEqual(keys);
    expect(await sync.drainOutbox(tenantId)).toBe(0);
  });

  it("records no sync receipt and leaves the job pending when the host metafield write rejects", async () => {
    const { id: tenantId } = await w.liveTenant("sync-fail.myshopify.com");
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ subject: { kind: "product", productId: "prod-fail" } }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "pub-sync-fail");

    const sync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      writeHostMetafields: () => Promise.reject(new Error("shopify 502")),
      writeWidgetMetafield: async () => {},
      purgeCdn: async () => {},
      revalidateStorefront: async () => {},
    });
    await expect(sync.drainOutbox(tenantId)).rejects.toThrow("shopify 502");

    const open = await w.core.outbox(tenantId, { open: true });
    expect(open.map((j) => j.kind)).toEqual(["sync_rating"]);
    const receipts = await w.pool.query("select 1 from rating_sync_log where tenant_id = $1", [
      tenantId,
    ]);
    expect(receipts.rowCount).toBe(0);
    const syncState = await w.pool.query(
      "select 1 from product_rating_sync_state where tenant_id = $1",
      [tenantId],
    );
    expect(syncState.rows).toEqual([]);
  });

  it("leaves jobs pending when their required external callback is not configured", async () => {
    const { id: tenantId } = await w.liveTenant("sync-partial.myshopify.com");
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ subject: { kind: "product", productId: "prod-partial" } }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "pub-sync-partial");

    const purged: string[][] = [];
    const partial = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      purgeCdn: async (keys) => {
        purged.push([...keys]);
      },
    });
    expect(await partial.drainOutbox(tenantId)).toBe(1);
    expect(purged).toEqual([[`review:${reviewId}`, "product:prod-partial"]]);
    const open = await w.core.outbox(tenantId, { open: true });
    expect(open.map((j) => j.kind).toSorted()).toEqual([
      "revalidate_storefront",
      "rewrite_widget_metafield",
      "sync_rating",
    ]);
    const receipts = await w.pool.query("select 1 from rating_sync_log where tenant_id = $1", [
      tenantId,
    ]);
    expect(receipts.rowCount).toBe(0);
  });

  it("clears the rating metafield (null, count 0) when a product has no published reviews", async () => {
    const { id: tenantId } = await w.liveTenant("sync-empty.myshopify.com");
    const written: unknown[] = [];
    const sync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      writeHostMetafields: async (payload) => {
        written.push(payload);
      },
    });
    const payload = await sync.syncProductRating(tenantId, "prod-never-reviewed");
    expect(payload).toEqual({
      tenantId,
      productId: "prod-never-reviewed",
      ratingJson: null,
      ratingCount: 0,
    });
    expect(written).toEqual([payload]);
    expect(JSON.stringify(written)).not.toContain("0.0");
  });

  it("purges store-review jobs under the tenant's own store surrogate key", async () => {
    const { id: tenantId } = await w.liveTenant("sync-store.myshopify.com");
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ subject: { kind: "store" } }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "pub-sync-store");
    const purged: string[][] = [];
    const sync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      purgeCdn: async (keys) => {
        purged.push([...keys]);
      },
    });
    await sync.drainOutbox(tenantId);
    expect(purged).toEqual([[`review:${reviewId}`, `store:${tenantId}`]]);
    expect(await w.core.outbox(tenantId, { open: true })).toEqual([]);
  });

  it("serializes concurrent syncs of one product so a stale summary never lands last", async () => {
    const { id: tenantId } = await w.liveTenant("sync-order.myshopify.com");
    const productId = "prod-order";
    const first = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId },
        content: { body: "First review body.", rating: 5 },
      }),
    );
    await w.decide(tenantId, first.reviewId, { action: "publish" }, lead, "pub-order-1");

    const written: number[] = [];
    let releaseFirst!: () => void;
    const firstWriteGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstWriteStarted!: () => void;
    const firstWriteSeen = new Promise<void>((resolve) => {
      firstWriteStarted = resolve;
    });
    const sync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      writeHostMetafields: async (payload) => {
        if (written.length === 0 && payload.ratingCount === 1) {
          firstWriteStarted();
          await firstWriteGate;
        }
        written.push(payload.ratingCount);
      },
    });

    const syncA = sync.syncProductRating(tenantId, productId);
    await firstWriteSeen;
    const second = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId },
        content: { body: "Second review body.", rating: 3 },
        author: { customerId: "cust-2", displayName: "Lee", email: "lee@example.com" },
        order: { orderId: "order-2", lineItemId: "li-2" },
      }),
    );
    await w.decide(tenantId, second.reviewId, { action: "publish" }, lead, "pub-order-2");
    const syncB = sync.syncProductRating(tenantId, productId);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(written).toEqual([]);
    releaseFirst();
    await Promise.all([syncA, syncB]);
    expect(written).toEqual([1, 2]);

    const log = await w.pool.query<{ rating_count: number }>(
      "select rating_count from rating_sync_log where tenant_id = $1 order by synced_at, id",
      [tenantId],
    );
    expect(log.rows.map((r) => r.rating_count).toSorted()).toEqual([1, 2]);
    const summary = await w.pool.query<{ count: number }>(
      "select published_count as count from product_rating_summary where tenant_id = $1 and product_id = $2",
      [tenantId, productId],
    );
    expect(summary.rows[0]!.count).toBe(2);
    const syncState = await w.pool.query<{ syncedValue: string | null; syncedAt: Date | null }>(
      `select synced_value as "syncedValue", synced_at as "syncedAt"
       from product_rating_sync_state where tenant_id = $1 and product_id = $2`,
      [tenantId, productId],
    );
    expect(syncState.rows).toEqual([
      { syncedValue: expect.stringContaining('"scale_max":"5.0"'), syncedAt: expect.any(Date) },
    ]);
  });

  it("serves rotating path-token Google v2.4 XML feed with 7-day grace period and Machine 3 feed state transitions", async () => {
    const { id: tenantId } = await w.liveTenant("feed-shop.example.com");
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
  it("returns 404 (not a thrown URIError) for malformed percent-encoded feed paths", async () => {
    const handler = createGoogleFeedHandler({
      feed: {
        rotateToken: () => Promise.reject(new Error("unused")),
        generateFeedForToken: () => Promise.reject(new Error("must not be reached")),
      },
    });
    for (const path of [
      "/v1/feeds/google/%",
      "/v1/feeds/google/%E0%A4%A",
      "/v1/feeds/google/%zz",
    ]) {
      const res = await handler(new Request(`https://reviews.example.com${path}`));
      expect(res.status, path).toBe(404);
    }
  });

  it("serializes concurrent Google token rotations so exactly one token stays active", async () => {
    const { id: tenantId } = await w.liveTenant("feed-rotate-race.example.com");
    const feedService = createGoogleFeedService({ pool: w.pool, clock: w.clock, core: w.core });
    const rotated = await Promise.all(
      Array.from({ length: 6 }, () => feedService.rotateToken(tenantId)),
    );
    expect(new Set(rotated.map((r) => r.token)).size).toBe(6);
    const active = await w.pool.query<{ n: number }>(
      `select count(*)::int as n from feed_token
       where tenant_id = $1 and channel = 'google_v2_4' and expires_at is null`,
      [tenantId],
    );
    expect(active.rows[0]!.n).toBe(1);
  });

  it("resolves rotating feed tokens for a NOBYPASSRLS role via resolve_feed_token while feed_token stays hidden", async () => {
    const { id: tenantId } = await w.liveTenant("feed-nobypassrls.example.com");
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: "prod-rls-feed" },
        content: { title: "Ok", body: "Restricted role feed", rating: 2 },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "pub-rls-feed");
    const { token } = await createGoogleFeedService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
    }).rotateToken(tenantId);
    const { token: metaToken } = await createSyndicationFeedService({
      pool: w.pool,
      clock: w.clock,
    }).rotateChannelToken(tenantId, "meta_commerce");

    const role = "reviews_feed_token_rls_tester";
    const admin = await w.pool.connect();
    try {
      await admin.query(`
        do $$
        begin
          if not exists (select 1 from pg_roles where rolname = '${role}') then
            create role ${role} nosuperuser nocreatedb nocreaterole nobypassrls;
          end if;
        exception when duplicate_object then null;
        end $$;
      `);
      await admin.query(`grant usage on schema public to ${role}`);
      await admin.query(
        `grant select, insert, update, delete on all tables in schema public to ${role}`,
      );
      await admin.query(`grant usage, select on all sequences in schema public to ${role}`);
      await admin.query(
        `grant execute on function
           public.resolve_feed_token(text, text, timestamptz), public.shared_readable_products()
         to ${role}`,
      );
    } finally {
      admin.release();
    }

    const restricted = new pg.Pool({
      connectionString: w.pool.options.connectionString,
      options: `-c role=${role}`,
      max: 2,
    });
    try {
      const who = await restricted.query<{ rolbypassrls: boolean; current_user: string }>(
        "select current_user, rolbypassrls from pg_roles where rolname = current_user",
      );
      expect(who.rows[0]).toEqual({ current_user: role, rolbypassrls: false });
      expect((await restricted.query("select * from feed_token")).rows).toEqual([]);

      const feed = createGoogleFeedService({ pool: restricted, clock: w.clock, core: w.core });
      const xml = await feed.generateFeedForToken(token);
      expect(xml).toContain(`#review-${reviewId}`);
      expect(await feed.generateFeedForToken("gfeed_not_a_real_token")).toBeNull();
      expect(await feed.generateFeedForToken(metaToken)).toBeNull();

      const syndication = createSyndicationFeedService({ pool: restricted, clock: w.clock });
      const meta = await syndication.generateFeedForToken(metaToken, "meta_commerce");
      expect(meta?.channel).toBe("meta_commerce");
      expect(meta?.body).toContain(reviewId);
      expect(await syndication.generateFeedForToken(metaToken, "tiktok_shop")).toBeNull();
    } finally {
      await restricted.end();
    }
  });
});

import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NormalizedImportRow } from "../../src/domain/import-key.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import {
  findTopPublishedQuote,
  readStoreRatingSummary,
  refreshStoreRatingSummary,
  upsertCheckoutAssignment,
} from "../../src/store/checkout-cro.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

describe("10x runtime hot-path optimizations", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("caches derived tenant keys safely with defensive copies and LRU eviction", () => {
    const master = new Uint8Array(32).fill(9);
    const kr = derivedKeyring({ k1: master }, "k1");
    // Mutating caller's master buffer after construction must not alter derived keys.
    master.fill(0);

    const kA1 = kr.tenantKey("tenant-a", "k1", "import_key");
    const snapshot = Buffer.from(kA1).toString("hex");
    // Mutating returned key must not corrupt cache.
    kA1.fill(0xff);
    const kA2 = kr.tenantKey("tenant-a", "k1", "import_key");
    expect(Buffer.from(kA2).toString("hex")).toBe(snapshot);

    // Overflow the 2048-entry cache and confirm re-derivation produces byte-identical output.
    for (let i = 0; i < 2100; i++) {
      kr.tenantKey(`tenant-evict-${i}`, "k1", "email");
    }
    const kA3 = kr.tenantKey("tenant-a", "k1", "import_key");
    expect(Buffer.from(kA3).toString("hex")).toBe(snapshot);
  });

  it("chunks >500-row imports with exact +/-1 UTC day dedupe, tombstones, and pending duplicate screening", async () => {
    const tenant = await w.tenant("chunked-import.myshopify.com");
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: ({ productId }) => productId,
    });

    // Seed one erased review with vendor ref so tombstone check must skip it inside the batch.
    const { reviewId: erasedId } = await w.core.submitReview(
      tenant.id,
      reviewInput({
        subject: { kind: "product", productId: "prod-tomb" },
        content: { title: "Gone", body: "Please erase my review from all exports.", rating: 5 },
      }),
    );
    await w.pool.query(
      "insert into review_external_ref (tenant_id, review_id, source, source_id) values ($1, $2, 'import_judgeme', 'jm-erased-1')",
      [tenant.id, erasedId],
    );
    await w.core.eraseReview(tenant.id, erasedId);
    await w.core.markOutboxDone(
      tenant.id,
      (await w.core.outbox(tenant.id)).map((j) => j.id),
    );
    await w.core.finalizeErasure(tenant.id, erasedId);

    const rows: NormalizedImportRow[] = Array.from({ length: 515 }, (_, idx) => ({
      source: "import_judgeme" as const,
      sourceId: `jm-bulk-${idx}`,
      subjectKind: "product" as const,
      productId: `prod-${idx % 10}`,
      productHandle: null,
      sku: null,
      title: `Bulk ${idx}`,
      body: `Unique bulk review body number ${idx} across chunk boundary.`,
      rating: ((idx % 5) + 1) as 1 | 2 | 3 | 4 | 5,
      submittedAt: new Date(Date.UTC(2026, 10, 10, 12, 0, idx % 60)),
      authorName: `Buyer ${idx}`,
      authorEmail: `buyer${idx}@example.com`,
      sourceStatus: "published" as const,
      replyBody: idx % 50 === 0 ? `Thanks Buyer ${idx}` : null,
      replyDate: idx % 50 === 0 ? new Date(Date.UTC(2026, 10, 11)) : null,
      replyIsPublic: true,
      imageUrls: [],
      vendorVerifiedClaim: false,
    }));

    // Same-chunk exact +/-1 UTC day match (Nov 10 + Nov 11 -> must merge)
    // vs +2 UTC days (Nov 12 -> must NOT merge!).
    rows.push(
      {
        source: "import_judgeme",
        sourceId: null,
        subjectKind: "product",
        productId: "prod-window",
        productHandle: null,
        sku: null,
        title: "Day 0",
        body: "Neighbouring day window check body text.",
        rating: 5,
        submittedAt: new Date(Date.UTC(2026, 10, 10, 12, 0, 0)),
        authorName: "Alice",
        authorEmail: "alice@example.com",
        sourceStatus: "published",
        replyBody: null,
        replyDate: null,
        replyIsPublic: true,
        imageUrls: [],
        vendorVerifiedClaim: false,
      },
      {
        source: "import_judgeme",
        sourceId: "jm-day1-merge",
        subjectKind: "product",
        productId: "prod-window",
        productHandle: null,
        sku: null,
        title: "Day +1",
        body: "Neighbouring day window check body text.",
        rating: 5,
        submittedAt: new Date(Date.UTC(2026, 10, 11, 12, 0, 0)),
        authorName: "Alice",
        authorEmail: "alice@example.com",
        sourceStatus: "published",
        replyBody: "Merged reply attached on day+1",
        replyDate: new Date(Date.UTC(2026, 10, 12)),
        replyIsPublic: true,
        imageUrls: [],
        vendorVerifiedClaim: false,
      },
      {
        source: "import_judgeme",
        sourceId: "jm-day2-distinct",
        subjectKind: "product",
        productId: "prod-window",
        productHandle: null,
        sku: null,
        title: "Day +2",
        body: "Neighbouring day window check body text.",
        rating: 5,
        submittedAt: new Date(Date.UTC(2026, 10, 12, 12, 0, 0)),
        authorName: "Alice",
        authorEmail: "alice@example.com",
        sourceStatus: "published",
        replyBody: null,
        replyDate: null,
        replyIsPublic: true,
        imageUrls: [],
        vendorVerifiedClaim: false,
      },
      // Tombstoned row must be skipped.
      {
        source: "import_judgeme",
        sourceId: "jm-erased-1",
        subjectKind: "product",
        productId: "prod-tomb",
        productHandle: null,
        sku: null,
        title: "Gone",
        body: "Please erase my review from all exports.",
        rating: 5,
        submittedAt: new Date(Date.UTC(2026, 10, 10)),
        authorName: "Ghost",
        authorEmail: "ghost@example.com",
        sourceStatus: "published",
        replyBody: null,
        replyDate: null,
        replyIsPublic: true,
        imageUrls: [],
        vendorVerifiedClaim: false,
      },
      // Two pending rows in the same chunk with identical body on same product -> 2nd flagged duplicate.
      {
        source: "import_judgeme",
        sourceId: "jm-pend-1",
        subjectKind: "product",
        productId: "prod-dup",
        productHandle: null,
        sku: null,
        title: "First",
        body: "Exact same pending copy for duplicate detection check.",
        rating: 2,
        submittedAt: new Date(Date.UTC(2026, 10, 10, 9, 0, 0)),
        authorName: "Person One",
        authorEmail: "one@example.com",
        sourceStatus: "pending",
        replyBody: null,
        replyDate: null,
        replyIsPublic: true,
        imageUrls: [],
        vendorVerifiedClaim: false,
      },
      {
        source: "import_judgeme",
        sourceId: "jm-pend-2",
        subjectKind: "product",
        productId: "prod-dup",
        productHandle: null,
        sku: null,
        title: "Second",
        body: "Exact same pending copy for duplicate detection check.",
        rating: 2,
        submittedAt: new Date(Date.UTC(2026, 10, 10, 9, 5, 0)),
        authorName: "Person Two",
        authorEmail: "two@example.com",
        sourceStatus: "pending",
        replyBody: null,
        replyDate: null,
        replyIsPublic: true,
        imageUrls: [],
        vendorVerifiedClaim: false,
      },
    );

    const report = await importer.importNormalizedRows(tenant.id, {
      source: "import_judgeme",
      fileHash: `hash-bulk-${randomUUID()}`,
      rows,
    });

    // 515 bulk + 2 window reviews (day0 + day+2) + 2 pending = 519 created; 1 merged; 1 tombstoned.
    expect(report.counts.total).toBe(521);
    expect(report.counts.created).toBe(519);
    expect(report.counts.publishedOnImport).toBe(517);
    expect(report.counts.queuedForModeration).toBe(2);
    expect(report.counts.merged).toBe(1);
    expect(report.counts.tombstoneSkipped).toBe(1);

    const queue = await w.core.moderationQueue(tenant.id);
    expect(queue).toHaveLength(2);
    const flagged = queue.filter((item) =>
      item.review.pending.flags.some((f) => f.check === "duplicate"),
    );
    expect(flagged).toHaveLength(1);
  });

  it("keeps O(1) incremental store_rating_summary in exact sync across publish, edit, unpublish, revert, erase, and missing-row fallback", async () => {
    const tenant = await w.tenant("summary-delta.myshopify.com");

    const readRaw = async () =>
      withTenantTransaction(w.pool, tenant.id, async (db) => {
        const { rows } = await db.query<{
          published_count: number;
          verified_count: number;
          rating_sum: number;
          verified_rating_sum: number;
          histogram: number[];
        }>(
          "select published_count, verified_count, rating_sum, verified_rating_sum, histogram from store_rating_summary where tenant_id = $1",
          [tenant.id],
        );
        return rows[0] ?? null;
      });

    // Start with NO store_rating_summary row -> first publish must fall back cleanly to full refresh.
    const { reviewId: r1 } = await w.core.submitReview(
      tenant.id,
      reviewInput({
        content: { title: "Verified 5", body: "Excellent build quality.", rating: 5 },
        verification: {
          status: "verified_buyer",
          method: "order_match",
          verifiedAt: w.clock.now(),
        },
      }),
    );
    await w.decide(tenant.id, r1, { action: "publish" }, lead, "delta-pub-1");
    expect(await readRaw()).toEqual({
      published_count: 1,
      verified_count: 1,
      rating_sum: 5,
      verified_rating_sum: 5,
      histogram: [0, 0, 0, 0, 1],
    });

    // Publish an unverified 4-star review -> O(1) delta.
    const { reviewId: r2 } = await w.core.submitReview(
      tenant.id,
      reviewInput({
        content: { title: "Unverified 4", body: "Pretty good overall.", rating: 4 },
        verification: { status: "unverified", method: "none" },
      }),
    );
    await w.decide(tenant.id, r2, { action: "publish" }, lead, "delta-pub-2");
    expect(await readRaw()).toEqual({
      published_count: 2,
      verified_count: 1,
      rating_sum: 9,
      verified_rating_sum: 5,
      histogram: [0, 0, 0, 1, 1],
    });

    // Publish a revision changing rating from 4 -> 2 -> count unchanged, histogram & sum shift.
    await w.core.submitRevision(tenant.id, r2, {
      title: "Updated 2",
      body: "Changed my mind after a week.",
      rating: 2,
    });
    await w.decide(tenant.id, r2, { action: "publish" }, lead, "delta-pub-rev-2");
    expect(await readRaw()).toEqual({
      published_count: 2,
      verified_count: 1,
      rating_sum: 7,
      verified_rating_sum: 5,
      histogram: [0, 1, 0, 0, 1],
    });

    // Unpublish r1 (5-star verified) -> decrements both total and verified.
    const unpub = await w.decide(
      tenant.id,
      r1,
      {
        action: "unpublish",
        reason: "unrelated",
        evidence: {
          kind: "span",
          quote: "Excellent build quality.",
        },
      },
      lead,
      "delta-unpub-1",
    );
    expect(await readRaw()).toEqual({
      published_count: 1,
      verified_count: 0,
      rating_sum: 2,
      verified_rating_sum: 0,
      histogram: [0, 1, 0, 0, 0],
    });

    // Revert unpublish -> increments back.
    await w.decide(tenant.id, r1, { action: "revert", decisionId: unpub.id }, lead, "delta-rev-1");
    expect(await readRaw()).toEqual({
      published_count: 2,
      verified_count: 1,
      rating_sum: 7,
      verified_rating_sum: 5,
      histogram: [0, 1, 0, 0, 1],
    });

    // Erase r2 -> decrements total only.
    await w.core.eraseReview(tenant.id, r2);
    const afterDelta = await readRaw();
    expect(afterDelta).toEqual({
      published_count: 1,
      verified_count: 1,
      rating_sum: 5,
      verified_rating_sum: 5,
      histogram: [0, 0, 0, 0, 1],
    });

    // Cross-check against a full recompute.
    const recomputed = await withTenantTransaction(w.pool, tenant.id, (db) =>
      refreshStoreRatingSummary(db, tenant.id, w.clock.now()),
    );
    const live = await withTenantTransaction(w.pool, tenant.id, (db) =>
      readStoreRatingSummary(db, tenant.id, w.clock.now()),
    );
    expect(live).toEqual(recomputed);
  });

  it("preserves exact tie-breaking in short-circuit findTopPublishedQuote", async () => {
    const tenant = await w.tenant("quote-shortcircuit.myshopify.com");

    const seed = async (
      productId: string,
      rating: number,
      verified: boolean,
      body: string,
      cmd: string,
    ) => {
      w.clock.advance(1_000);
      const { reviewId } = await w.core.submitReview(
        tenant.id,
        reviewInput({
          subject: { kind: "product", productId },
          content: { title: null, body, rating },
          verification: verified
            ? { status: "verified_buyer", method: "order_match", verifiedAt: w.clock.now() }
            : { status: "unverified", method: "none" },
        }),
      );
      await w.decide(tenant.id, reviewId, { action: "publish" }, lead, cmd);
      return reviewId;
    };

    const store4 = await seed("prod-other", 4, true, "Store 4 verified", "q-1");
    const store5Unverified = await seed("prod-other", 5, false, "Store 5 unverified", "q-2");
    const cart4Verified = await seed("prod-cart", 4, true, "Cart 4 verified", "q-3");

    await withTenantTransaction(w.pool, tenant.id, async (db) => {
      // cart_product_first prefers cart 4-star over store 5-star!
      const qCartFirst = await findTopPublishedQuote(db, {
        tenantId: tenant.id,
        cartProductIds: ["prod-cart"],
        matchMode: "cart_product_first",
        verifiedOnly: false,
        minRating: 4,
      });
      expect(qCartFirst?.reviewId).toBe(cart4Verified);

      // minRating=5 falls back to store 5-star when cart has only 4-star.
      const qMin5 = await findTopPublishedQuote(db, {
        tenantId: tenant.id,
        cartProductIds: ["prod-cart"],
        matchMode: "cart_product_first",
        verifiedOnly: false,
        minRating: 5,
      });
      expect(qMin5?.reviewId).toBe(store5Unverified);

      // store_top + minRating=5 exercises the single-branch SQL path (no duplicate LIMIT clause).
      const qStore5 = await findTopPublishedQuote(db, {
        tenantId: tenant.id,
        cartProductIds: [],
        matchMode: "store_top",
        verifiedOnly: false,
        minRating: 5,
      });
      expect(qStore5?.reviewId).toBe(store5Unverified);

      // store_top + verifiedOnly=true ignores unverified 5-star and picks newest verified 4-star (cart4Verified > store4).
      const qStoreVerified = await findTopPublishedQuote(db, {
        tenantId: tenant.id,
        cartProductIds: [],
        matchMode: "store_top",
        verifiedOnly: true,
        minRating: 4,
      });
      expect(qStoreVerified?.reviewId).toBe(cart4Verified);
      expect(store4).not.toBe(cart4Verified);
    });
  });

  it("atomically upserts sticky checkout assignments, reassigns stale variants, and handles concurrent first renders", async () => {
    const tenant = await w.tenant("cro-upsert.myshopify.com");

    const first = await withTenantTransaction(w.pool, tenant.id, (db) =>
      upsertCheckoutAssignment(db, {
        tenantId: tenant.id,
        experimentId: "exp-1",
        cartToken: "cart-sticky",
        candidateVariantKey: "treatment",
        validVariantKeys: ["control", "treatment"],
        slot: "summary_below",
        currencyCode: "USD",
        subtotalCents: 4999,
        exposedAt: w.clock.now(),
      }),
    );
    expect(first).toEqual({ variantKey: "treatment", newlyExposed: true });

    // Sticky: even if candidate changes, existing valid variant stays pinned.
    const second = await withTenantTransaction(w.pool, tenant.id, (db) =>
      upsertCheckoutAssignment(db, {
        tenantId: tenant.id,
        experimentId: "exp-1",
        cartToken: "cart-sticky",
        candidateVariantKey: "control",
        validVariantKeys: ["control", "treatment"],
        slot: "summary_below",
        currencyCode: "USD",
        subtotalCents: 4999,
        exposedAt: w.clock.now(),
      }),
    );
    expect(second).toEqual({ variantKey: "treatment", newlyExposed: false });

    // Stale variant removed from validVariantKeys -> atomically reassigned.
    const reassigned = await withTenantTransaction(w.pool, tenant.id, (db) =>
      upsertCheckoutAssignment(db, {
        tenantId: tenant.id,
        experimentId: "exp-1",
        cartToken: "cart-sticky",
        candidateVariantKey: "v2",
        validVariantKeys: ["control", "v2"],
        slot: "summary_below",
        currencyCode: "USD",
        subtotalCents: 4999,
        exposedAt: w.clock.now(),
      }),
    );
    expect(reassigned).toEqual({ variantKey: "v2", newlyExposed: true });

    // 10 concurrent first renders for the same cart converge on one sticky assignment and only 1 newlyExposed.
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        withTenantTransaction(w.pool, tenant.id, (db) =>
          upsertCheckoutAssignment(db, {
            tenantId: tenant.id,
            experimentId: "exp-race",
            cartToken: "cart-race-1",
            candidateVariantKey: "treatment",
            validVariantKeys: ["control", "treatment"],
            slot: "summary_below",
            currencyCode: "USD",
            subtotalCents: 3500,
            exposedAt: w.clock.now(),
          }),
        ),
      ),
    );
    expect(results.every((r) => r.variantKey === "treatment")).toBe(true);
    expect(results.filter((r) => r.newlyExposed)).toHaveLength(1);
  });

  it("resolves installed Commerce tenants via resolve_installed_commerce_tenant for a NOBYPASSRLS role while host_install stays hidden", async () => {
    const commerceTenant = await w.core.createTenant({
      host: "commerce",
      shopKey: "MagicStory-Org",
    });
    const uninstalledTenant = await w.core.createTenant({
      host: "commerce",
      shopKey: "Uninstalled-Org",
    });
    const shopifyTenant = await w.tenant("shopify-only.myshopify.com");

    await withTenantTransaction(w.pool, commerceTenant.id, async (db) => {
      await db.query(
        `insert into host_install (tenant_id, host, shop_domain, install_state, installed_at, updated_at)
         values ($1, 'commerce', 'magicstory.example.com', 'installed', $2, $2)`,
        [commerceTenant.id, w.clock.now()],
      );
    });
    await withTenantTransaction(w.pool, uninstalledTenant.id, async (db) => {
      await db.query(
        `insert into host_install (tenant_id, host, shop_domain, install_state, installed_at, uninstalled_at, updated_at)
         values ($1, 'commerce', 'gone.example.com', 'uninstalled', $2, $2, $2)`,
        [uninstalledTenant.id, w.clock.now()],
      );
    });

    const roleName = `reviews_app_rls_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const client = await w.pool.connect();
    try {
      await client.query(`create role ${roleName} nologin nobypassrls`);
      await client.query(`grant usage on schema public to ${roleName}`);
      await client.query(`grant select on tenant, host_install to ${roleName}`);
      await client.query(
        `grant execute on function resolve_installed_commerce_tenant(text, uuid) to ${roleName}`,
      );
    } finally {
      client.release();
    }

    const rlsClient = await w.pool.connect();
    try {
      await rlsClient.query("begin");
      await rlsClient.query(`set local role ${roleName}`);

      // Direct host_install read without tenant GUC returns 0 rows under FORCE RLS.
      const direct = await rlsClient.query("select tenant_id from host_install");
      expect(direct.rows).toHaveLength(0);

      // Yet SECURITY DEFINER helper resolves the installed commerce tenant by case-insensitive key OR UUID.
      const byKey = await rlsClient.query<{ tenant_id: string }>(
        "select tenant_id from resolve_installed_commerce_tenant($1, $2)",
        ["magicstory-org", null],
      );
      expect(byKey.rows).toEqual([{ tenant_id: commerceTenant.id }]);

      const byUuid = await rlsClient.query<{ tenant_id: string }>(
        "select tenant_id from resolve_installed_commerce_tenant($1, $2)",
        [commerceTenant.id, commerceTenant.id],
      );
      expect(byUuid.rows).toEqual([{ tenant_id: commerceTenant.id }]);

      // Uninstalled commerce tenant and shopify tenant are refused.
      const gone = await rlsClient.query<{ tenant_id: string }>(
        "select tenant_id from resolve_installed_commerce_tenant($1, $2)",
        ["uninstalled-org", uninstalledTenant.id],
      );
      expect(gone.rows).toHaveLength(0);

      const wrongHost = await rlsClient.query<{ tenant_id: string }>(
        "select tenant_id from resolve_installed_commerce_tenant($1, $2)",
        ["shopify-only.myshopify.com", shopifyTenant.id],
      );
      expect(wrongHost.rows).toHaveLength(0);

      // A NOBYPASSRLS caller creating a pg_temp.host_install shadow table cannot bypass installation checks.
      await rlsClient.query(`
        create temp table host_install (
          tenant_id uuid,
          host text,
          install_state text,
          uninstalled_at timestamptz
        ) on commit drop
      `);
      await rlsClient.query(
        `insert into pg_temp.host_install (tenant_id, host, install_state, uninstalled_at)
         values ($1, 'commerce', 'installed', null)`,
        [uninstalledTenant.id],
      );
      const shadowed = await rlsClient.query<{ tenant_id: string }>(
        "select tenant_id from resolve_installed_commerce_tenant($1, $2)",
        ["uninstalled-org", uninstalledTenant.id],
      );
      expect(shadowed.rows).toHaveLength(0);

      await rlsClient.query("rollback");
    } finally {
      rlsClient.release();
      await w.pool.query(`revoke all on all tables in schema public from ${roleName}`);
      await w.pool.query(
        `revoke execute on function resolve_installed_commerce_tenant(text, uuid) from ${roleName}`,
      );
      await w.pool.query(`revoke usage on schema public from ${roleName}`);
      await w.pool.query(`drop role if exists ${roleName}`);
    }
  });

  it("serves moderationQueue with inline flags and zero pg deprecation warnings, and productPageBundle with mediaUrlFor", async () => {
    const tenant = await w.tenant("queue-and-pdp.myshopify.com");

    const warnings: string[] = [];
    const onWarning = (warning: Error) => {
      warnings.push(`${warning.name}: ${warning.message}`);
    };
    process.on("warning", onWarning);
    try {
      for (let i = 0; i < 12; i++) {
        await w.core.submitReview(
          tenant.id,
          reviewInput({
            subject: { kind: "product", productId: "prod-pdp" },
            content: {
              title: `Review ${i}`,
              body:
                i % 3 === 0
                  ? `Check out https://spam-${i}.example.com for cheap deals!`
                  : `Legitimate review body number ${i} for queue check.`,
              rating: (i % 5) + 1,
            },
          }),
        );
      }
      const queue = await w.core.moderationQueue(tenant.id);
      expect(queue).toHaveLength(12);
      const linkFlagged = queue.filter((q) =>
        q.review.pending.flags.some((f) => f.check === "spam_links"),
      );
      expect(linkFlagged).toHaveLength(4);
      expect(warnings.filter((msg) => msg.includes("client.query()"))).toHaveLength(0);

      // Publish 2 reviews and attach a published media row + public reply to verify productPageBundle + mediaUrlFor.
      const firstId = queue[0]!.review.id;
      const secondId = queue[1]!.review.id;
      await w.decide(tenant.id, firstId, { action: "publish" }, lead, "pdp-pub-1");
      await w.decide(tenant.id, secondId, { action: "publish" }, lead, "pdp-pub-2");
      const mediaId = randomUUID();
      await w.pool.query(
        `insert into review_media (id, tenant_id, review_id, kind, status, storage_key, width, height)
         values ($1, $2, $3, 'image', 'published', 'k/1', 640, 480)`,
        [mediaId, tenant.id, firstId],
      );
      await w.pool.query(
        `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at)
         values ($1, $2, true, false, 'Thank you!', 'lead', $3)`,
        [tenant.id, firstId, w.clock.now()],
      );

      const pub = createPublicReads(w.pool as pg.Pool);
      const resolvedTenant = await pub.tenantForKey(tenant.publicKey);
      expect(resolvedTenant).toBe(tenant.id);
      // Second call hits LRU cache.
      expect(await pub.tenantForKey(tenant.publicKey)).toBe(tenant.id);

      const page = await pub.productPage(tenant.id, "prod-pdp", {
        limit: 1,
        mediaUrlFor: (id) => `https://reviews.example.com/v1/${tenant.publicKey}/media/${id}`,
      });
      expect(page.summary.count).toBe(2);
      expect(page.reviews).toHaveLength(1);
      expect(page.nextCursor).not.toBeNull();

      const single = await pub.review(
        tenant.id,
        firstId,
        (id) => `https://reviews.example.com/v1/${tenant.publicKey}/media/${id}`,
      );
      expect(single?.replies).toHaveLength(1);
      expect(single?.replies[0]?.body).toBe("Thank you!");
      expect(single?.media).toEqual([
        {
          id: mediaId,
          kind: "image",
          width: 640,
          height: 480,
          url: `https://reviews.example.com/v1/${tenant.publicKey}/media/${mediaId}`,
        },
      ]);
    } finally {
      process.off("warning", onWarning);
    }
  });

  it("keeps store_rating_summary consistent after a partial multi-chunk import failure, handles >4KiB author names, and serializes concurrent deltas with refreshes", async () => {
    const tenant = await w.tenant("partial-import-and-lock.myshopify.com");
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: ({ productId }) => productId,
    });

    // Seed an existing store_rating_summary with 1 published review first.
    const { reviewId: seedId } = await w.core.submitReview(
      tenant.id,
      reviewInput({
        subject: { kind: "product", productId: "prod-large-name" },
        content: {
          title: "Long name",
          body: "Published with an oversized author display name.",
          rating: 4,
        },
        // >4 KiB random-ish noncompressible string verifies B-tree index excludes unbounded display fields.
        author: {
          customerId: "cust-long",
          displayName: Array.from({ length: 200 }, (_, i) => `${randomUUID()}-${i}`).join(" "),
          email: "long@example.com",
        },
      }),
    );
    await w.decide(tenant.id, seedId, { action: "publish" }, lead, "long-name-pub");

    // Stream chunk 1 (2 published reviews) then throw on chunk 2: summary must reflect all 3 committed reviews.
    async function* failingChunks(): AsyncGenerator<readonly NormalizedImportRow[]> {
      yield [
        {
          source: "import_judgeme",
          sourceId: "chunk1-a",
          subjectKind: "product",
          productId: "prod-partial",
          productHandle: null,
          sku: null,
          title: "Chunk 1 A",
          body: "First committed review before later chunk fails.",
          rating: 5,
          submittedAt: new Date(Date.UTC(2026, 10, 10, 10, 0, 0)),
          authorName: "First",
          authorEmail: "first@example.com",
          sourceStatus: "published",
          replyBody: null,
          replyDate: null,
          replyIsPublic: true,
          imageUrls: [],
          vendorVerifiedClaim: false,
        },
        {
          source: "import_judgeme",
          sourceId: "chunk1-b",
          subjectKind: "product",
          productId: "prod-partial",
          productHandle: null,
          sku: null,
          title: "Chunk 1 B",
          body: "Second committed review before later chunk fails.",
          rating: 3,
          submittedAt: new Date(Date.UTC(2026, 10, 10, 10, 5, 0)),
          authorName: "Second",
          authorEmail: "second@example.com",
          sourceStatus: "published",
          replyBody: null,
          replyDate: null,
          replyIsPublic: true,
          imageUrls: [],
          vendorVerifiedClaim: false,
        },
      ];
      throw new Error("simulated chunk 2 stream failure");
    }

    await expect(
      importer.importNormalizedStream(tenant.id, {
        source: "import_judgeme",
        fileHash: `partial-fail-${randomUUID()}`,
        chunks: failingChunks(),
      }),
    ).rejects.toThrow("simulated chunk 2 stream failure");

    const afterPartial = await withTenantTransaction(w.pool, tenant.id, (db) =>
      readStoreRatingSummary(db, tenant.id, w.clock.now()),
    );
    expect(afterPartial.publishedCount).toBe(3);
    expect(afterPartial.averageRating).toBeCloseTo((4 + 5 + 3) / 3, 10);

    // Interleave concurrent decides (applyStoreRatingSummaryDelta) with full refreshes.
    const pendingIds: string[] = [];
    for (let i = 0; i < 8; i++) {
      const { reviewId } = await w.core.submitReview(
        tenant.id,
        reviewInput({
          subject: { kind: "product", productId: "prod-race" },
          content: {
            title: `Race ${i}`,
            body: `Concurrent delta vs refresh body ${i}.`,
            rating: 5,
          },
        }),
      );
      pendingIds.push(reviewId);
    }
    await Promise.all([
      ...pendingIds.map((id, idx) =>
        w.decide(tenant.id, id, { action: "publish" }, lead, `race-pub-${idx}`),
      ),
      ...Array.from({ length: 4 }, () =>
        withTenantTransaction(w.pool, tenant.id, (db) =>
          refreshStoreRatingSummary(db, tenant.id, w.clock.now()),
        ),
      ),
    ]);

    const live = await withTenantTransaction(w.pool, tenant.id, (db) =>
      readStoreRatingSummary(db, tenant.id, w.clock.now()),
    );
    const recomputed = await withTenantTransaction(w.pool, tenant.id, (db) =>
      refreshStoreRatingSummary(db, tenant.id, w.clock.now()),
    );
    expect(live.publishedCount).toBe(11);
    expect(live).toEqual(recomputed);
  });
});

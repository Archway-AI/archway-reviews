import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CANONICAL_MIGRATION_CONTRACT_VERSION,
  type CanonicalRawInputItem,
  type CanonicalReviewRecord,
} from "../../src/domain/canonical-migration.ts";
import type { CanonicalCroEvent } from "../../src/domain/checkout-cro.ts";
import { emailHmac } from "../../src/domain/email.ts";
import type { NormalizedImportRow } from "../../src/domain/import-key.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  MODERATION_ALERT_TOPIC_BY_KIND,
  type ModerationAlertRecord,
} from "../../src/domain/moderation-alerts.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createCanonicalImportService } from "../../src/service/canonical-import.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import {
  readStoreRatingSummary,
  refreshStoreRatingSummary,
  upsertCheckoutAssignment,
} from "../../src/store/checkout-cro.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, DAY, lead, MINUTE, reviewInput, type World } from "../support/world.ts";

const HOUR = 60 * MINUTE;
const PUBLIC_IP = "93.184.216.34";
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

const secret = () => randomBytes(32).toString("base64");
const runtimeConfig = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: secret() }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: secret(),
  SENDER_HMAC_SECRET: secret(),
  ADMIN_HMAC_SECRET: secret(),
});

function bound<T extends object>(target: T, prop: string | symbol): unknown {
  const value: unknown = Reflect.get(target, prop, target);
  return typeof value === "function" ? value.bind(target) : value;
}

/** Wraps a `pg.Pool` to record every SQL query executed on the pool or checked-out clients. */
function createQueryCounter(pool: pg.Pool): {
  readonly pool: pg.Pool;
  readonly statements: string[];
  reset(): void;
  sqlCount(): number;
} {
  const statements: string[] = [];
  const record = (textOrConfig: unknown): void => {
    const sql =
      typeof textOrConfig === "string"
        ? textOrConfig
        : typeof textOrConfig === "object" &&
            textOrConfig !== null &&
            "text" in textOrConfig &&
            typeof (textOrConfig as { text: unknown }).text === "string"
          ? (textOrConfig as { text: string }).text
          : "";
    statements.push(sql.trim().replace(/\s+/g, " "));
  };

  const wrapClient = (client: pg.PoolClient): pg.PoolClient =>
    new Proxy(client, {
      get(target, prop) {
        if (prop === "query") {
          return (...args: unknown[]) => {
            record(args[0]);
            return (target.query as (...a: unknown[]) => unknown)(...args);
          };
        }
        return bound(target, prop);
      },
    });

  const wrappedPool = new Proxy(pool, {
    get(target, prop) {
      if (prop === "connect") {
        return async (...args: unknown[]) => {
          const client = await (target.connect as (...a: unknown[]) => Promise<pg.PoolClient>)(
            ...args,
          );
          return wrapClient(client);
        };
      }
      if (prop === "query") {
        return (...args: unknown[]) => {
          record(args[0]);
          return (target.query as (...a: unknown[]) => unknown)(...args);
        };
      }
      return bound(target, prop);
    },
  });

  return {
    pool: wrappedPool,
    statements,
    reset() {
      statements.length = 0;
    },
    sqlCount() {
      return statements.filter(
        (sql) =>
          sql !== "begin" &&
          sql !== "begin isolation level repeatable read" &&
          sql !== "commit" &&
          sql !== "rollback" &&
          !sql.startsWith("select set_config('app.tenant_id'"),
      ).length;
    },
  };
}

function canonicalRecord(overrides: Partial<CanonicalReviewRecord> = {}): CanonicalReviewRecord {
  return {
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    entity_type: "review",
    source_system: "okendo",
    external_id: `rev_${randomUUID()}`,
    source_updated_at: "2026-10-01T12:00:00Z",
    source_created_at: "2026-09-01T12:00:00Z",
    is_deleted: false,
    product_external_id: "prod-101",
    product_name: "Northstar Kettle",
    reviewer_display_name: "Samira K.",
    reviewer_email: "samira@example.com",
    rating: 5,
    title: "Solid build",
    body: "Boils fast and pours cleanly.",
    status: "approved",
    sentiment: "positive",
    verified_buyer: true,
    tags_json: null,
    payload_json: null,
    ...overrides,
  };
}

function asRawItems(records: readonly CanonicalReviewRecord[]): CanonicalRawInputItem[] {
  return records.map((value, index) => ({ index, ok: true, value }));
}

function makeCanonicalCreateBatch(
  count: number,
  prefix: string,
  updatedAt: string,
): CanonicalReviewRecord[] {
  return Array.from({ length: count }, (_, i) =>
    canonicalRecord({
      external_id: `${prefix}-${i}`,
      product_external_id: `prod-${i % 4}`,
      product_name: `Kettle ${i % 4}`,
      source_updated_at: updatedAt,
      reviewer_email: `buyer-${i}@example.com`,
      status: i % 2 === 0 ? "approved" : "pending",
      rating: ((i % 5) + 1) as 1 | 2 | 3 | 4 | 5,
      body:
        i % 2 === 0
          ? `Published canonical body ${prefix}-${i}.`
          : `Pending canonical body ${prefix}-${i} see https://spam-${i}.example.com`,
    }),
  );
}

function makeCanonicalUpdateBatch(count: number, prefix: string): CanonicalReviewRecord[] {
  return Array.from({ length: count }, (_, i) =>
    canonicalRecord({
      external_id: `${prefix}-${i}`,
      product_external_id: `prod-${i % 4}`,
      product_name: `Kettle ${i % 4}`,
      source_updated_at: "2026-10-02T12:00:00Z",
      reviewer_email: null,
      status: i % 2 === 0 ? "pending" : "approved",
      rating: (((i + 1) % 5) + 1) as 1 | 2 | 3 | 4 | 5,
      body:
        i % 2 === 0
          ? `Edited to pending ${prefix}-${i} visit https://promo-${i}.example.com`
          : `Edited and approved ${prefix}-${i}.`,
    }),
  );
}

function normalizedImportRow(overrides: Partial<NormalizedImportRow> = {}): NormalizedImportRow {
  return {
    source: "import_judgeme",
    sourceId: `jm-${randomUUID()}`,
    subjectKind: "product",
    productId: "prod-merge",
    productHandle: null,
    sku: null,
    title: "Nice item",
    body: "Sturdy and well made.",
    rating: 5,
    submittedAt: new Date("2026-10-10T10:00:00.000Z"),
    authorName: "Taylor",
    authorEmail: "taylor@example.com",
    sourceStatus: "published",
    replyBody: null,
    replyDate: null,
    replyIsPublic: true,
    imageUrls: [],
    vendorVerifiedClaim: false,
    ...overrides,
  };
}

describe("Wave 4 O(1) SQL batching under live Postgres 18 and FORCE RLS", () => {
  let w: World;
  let rlsPool: pg.Pool;

  beforeAll(async () => {
    w = await createWorld();
    rlsPool = await reviewsAppPool(w.pool, 4);
  });

  afterAll(async () => {
    await rlsPool.end();
    await w.close();
  });

  it("requires fulfilled order evidence and keeps missing visibility off site after deadlines", async () => {
    const { id } = await w.tenant();
    const other = await w.tenant();
    const ring = derivedKeyring(
      { k1: new Uint8Array(32).fill(7), k2: new Uint8Array(32).fill(8) },
      "k2",
    );
    const deps = { pool: rlsPool, clock: w.clock, keyring: ring };
    const csv = createImportService({
      ...deps,
      core: w.core,
      resolveProductId: ({ productId }) => productId,
    });
    const canonical = createCanonicalImportService(deps);
    const email = "customer@shop.example";
    const hash = emailHmac(ring, id, email, "k1").hmac;
    const products = [
      "ok",
      "test",
      "cancelled",
      "unfulfilled",
      "revoked",
      "late",
      "other",
      "retained",
    ];
    for (const product of products) {
      await w.pool.query(
        `insert into review_request_order
          (tenant_id,order_id,email_key_id,email_hmac,items,is_test_order,cancelled_at,fulfilled_at,revoked_at,created_at,updated_at,retained_email_hmacs)
        values ($1,$2,'k1',$3,$4,$5,$6,$7,$8,'2026-01-01','2026-02-01',$9)`,
        [
          product === "other" ? other.id : id,
          product,
          product === "retained" ? emailHmac(ring, id, "new@shop.example", "k1").hmac : hash,
          JSON.stringify([{ productId: product, lineItemId: "li" }]),
          product === "test",
          product === "cancelled" ? "2026-01-05" : null,
          product === "unfulfilled" ? null : product === "late" ? "2026-11-01" : "2026-01-02",
          product === "revoked" ? "2026-01-04" : null,
          [hash],
        ],
      );
    }
    const header =
      "Review ID,Product ID,Review Score,Review Content,Published,Reviewer Email,Review Creation Date,Verified Buyer";
    const file = [
      header,
      ...products.map((p, i) => `r${i},${p},1,Review ${i},true,${email},2026-09-01,true`),
    ].join("\n");
    await csv.importYotpoCsv(id, file);
    const backfill = (product: string, status: string | null) =>
      canonicalRecord({
        external_id: "back-" + product,
        product_external_id: product,
        reviewer_email: email,
        status,
      });
    await canonical.importCanonicalItems(id, {
      items: asRawItems([
        backfill("ok", "approved"),
        backfill("other", "approved"),
        backfill("test", null),
      ]),
    });
    const verified = await w.pool.query(
      "select product_id from review where tenant_id=$1 and app_verification_status='verified_buyer'",
      [id],
    );
    expect(verified.rows).toEqual([{ product_id: "ok" }, { product_id: "ok" }]);
    const summary = await w.pool.query(
      "select verified_count from store_rating_summary where tenant_id=$1",
      [id],
    );
    expect(summary.rows).toEqual([{ verified_count: 2 }]);
    const noVisibility = [
      ["judgeme_csv", "id,product_id,rating,body\nj,91,1,Stars"],
      ["okendo_csv", "ReviewId,ProductId,Rating,Body,Status\no,92,5,Great,"],
      [
        "yotpo_csv",
        "Review ID,Product ID,Review Score,Review Content,Review Status\ny,93,4,Good,Escalated",
      ],
    ] as const;
    for (const [source, payload] of noVisibility) {
      const preview = await csv.previewCsv!(id, source, payload);
      expect(preview.rows[0]).toMatchObject({ action: "hold", reason: "unconfirmed_visibility" });
      const result = await csv.importCsvStream(id, {
        source,
        chunks: [payload],
        fileHash: "b".repeat(64),
      });
      expect(result.counts).toMatchObject({ queuedForModeration: 1, publishedOnImport: 0 });
    }
    w.clock.advance(30 * DAY);
    expect(await w.core.sweepDeadlines(id)).toEqual([]);
    const held = await w.pool.query(
      "select count(*)::int n from review where tenant_id=$1 and state='pending' and held_back_as='hidden'",
      [id],
    );
    expect(held.rows).toEqual([{ n: 4 }]);
    w.clock.advance(-30 * DAY);
  });
  describe("1. canonical-import.ts: importCanonicalItems", () => {
    it("executes O(1) queries across 2 vs 25 creates and 2 vs 25 updates under FORCE RLS", async () => {
      const counter = createQueryCounter(rlsPool);
      const service = createCanonicalImportService({
        pool: counter.pool,
        clock: w.clock,
        keyring,
      });

      const t2 = await w.tenant("canon-q2.myshopify.com");
      const t25 = await w.tenant("canon-q25.myshopify.com");

      counter.reset();
      const create2 = await service.importCanonicalItems(t2.id, {
        items: asRawItems(makeCanonicalCreateBatch(2, "c2", "2026-10-01T12:00:00Z")),
      });
      const createQueries2 = counter.sqlCount();

      counter.reset();
      const create25 = await service.importCanonicalItems(t25.id, {
        items: asRawItems(makeCanonicalCreateBatch(25, "c25", "2026-10-01T12:00:00Z")),
      });
      const createQueries25 = counter.sqlCount();

      expect(create2).toMatchObject({ created: 2, updated: 0, rejected: 0 });
      expect(create25).toMatchObject({ created: 25, updated: 0, rejected: 0 });
      // One order-evidence lookup covers all vendor claims in the batch.
      expect(createQueries2).toBe(20);
      expect(createQueries25).toBe(20);

      // Update all 2 vs all 25 existing reviews (new content + status flip + screening + decisions).
      counter.reset();
      const upd2 = await service.importCanonicalItems(t2.id, {
        items: asRawItems(makeCanonicalUpdateBatch(2, "c2")),
      });
      const updateQueries2 = counter.sqlCount();

      counter.reset();
      const upd25 = await service.importCanonicalItems(t25.id, {
        items: asRawItems(makeCanonicalUpdateBatch(25, "c25")),
      });
      const updateQueries25 = counter.sqlCount();

      expect(upd2).toMatchObject({ created: 0, updated: 2, rejected: 0 });
      expect(upd25).toMatchObject({ created: 0, updated: 25, rejected: 0 });
      expect(updateQueries2).toBe(17);
      expect(updateQueries25).toBe(17);
    });

    it("preserves intra-batch create+update, multi-update coalesce/sticky fields, sparse erased revisions, heldBackOnly, decision seq order, and dryRun parity", async () => {
      const { id: tenantId } = await w.tenant("canon-semantics.myshopify.com");
      const service = createCanonicalImportService({
        pool: rlsPool,
        clock: w.clock,
        keyring,
      });

      // Seed 3 pre-existing reviews:
      // 1) `pre-multi`: updated twice in one batch (first sets email+body, second has null email + same body)
      // 2) `pre-held-only`: locally newer updated_at, hit by two stale-but-isNews held-back records
      // 3) `pre-held-then-upd`: stale-but-isNews held-back followed by newer full publish in the same batch
      await service.importCanonicalItems(tenantId, {
        items: asRawItems([
          canonicalRecord({
            external_id: "pre-multi",
            product_external_id: "prod-1",
            source_created_at: "2026-09-01T10:00:00Z",
            source_updated_at: "2026-09-10T10:00:00Z",
            reviewer_email: "original@example.com",
            status: "approved",
            rating: 4,
            body: "Original body for pre-multi.",
            verified_buyer: false,
          }),
          canonicalRecord({
            external_id: "pre-held-only",
            product_external_id: "prod-1",
            source_created_at: "2026-09-01T10:00:00Z",
            source_updated_at: "2026-09-10T10:00:00Z",
            status: "pending",
            rating: 3,
            body: "Pending body for pre-held-only.",
          }),
          canonicalRecord({
            external_id: "pre-held-then-upd",
            product_external_id: "prod-1",
            source_created_at: "2026-09-01T10:00:00Z",
            source_updated_at: "2026-09-10T10:00:00Z",
            status: "pending",
            rating: 3,
            body: "Pending body for pre-held-then-upd.",
          }),
        ]),
      });

      // Push local updated_at ahead of source_updated_at on the two pending reviews so
      // 2026-09-15 and 2026-09-16 are stale relative to updated_at (2026-09-20) yet newer than source_updated_at (2026-09-10).
      await w.pool.query(
        `update review set updated_at = '2026-09-20T00:00:00Z'::timestamptz
         where tenant_id = $1 and import_key in ('okendo:pre-held-only', 'okendo:pre-held-then-upd')`,
        [tenantId],
      );

      const batch: CanonicalReviewRecord[] = [
        // A. Create + 2 intra-batch updates on the same new review.
        canonicalRecord({
          external_id: "intra-create-upd",
          product_external_id: "prod-2",
          source_created_at: "2026-10-01T08:00:00Z",
          source_updated_at: "2026-10-01T08:00:00Z",
          reviewer_email: "keepme@example.com",
          status: "approved",
          rating: 5,
          title: "First draft",
          body: "Me gusta mucho el sabor de este producto.",
          verified_buyer: false,
        }),
        canonicalRecord({
          external_id: "intra-create-upd",
          product_external_id: "prod-2",
          source_created_at: "2026-10-01T08:00:00Z",
          source_updated_at: "2026-10-02T09:00:00Z",
          reviewer_email: null,
          status: "approved",
          rating: 3,
          title: "Second draft",
          body: "Updated published body.",
          verified_buyer: false,
        }),
        canonicalRecord({
          external_id: "intra-create-upd",
          product_external_id: "prod-2",
          source_created_at: "2026-10-01T08:00:00Z",
          source_updated_at: "2026-10-03T10:00:00Z",
          reviewer_email: null,
          status: "approved",
          rating: 3,
          title: "Second draft",
          body: "Updated published body.",
          verified_buyer: true,
        }),
        // B. Sparse erased tombstone created and restored in the same batch.
        canonicalRecord({
          external_id: "intra-sparse",
          product_external_id: "prod-2",
          source_created_at: "2026-10-01T07:00:00Z",
          source_updated_at: "2026-10-01T07:30:00Z",
          is_deleted: true,
          status: "deleted",
          rating: null,
          title: null,
          body: null,
        }),
        canonicalRecord({
          external_id: "intra-sparse",
          product_external_id: "prod-2",
          source_created_at: "2026-10-01T07:00:00Z",
          source_updated_at: "2026-10-04T07:30:00Z",
          is_deleted: false,
          status: "approved",
          rating: 4,
          title: "Restored",
          body: "I love this tea and the taste is great.",
        }),
        // C. Pre-existing review updated twice: 1st sets new email + edits body, 2nd sends null email + same body.
        canonicalRecord({
          external_id: "pre-multi",
          product_external_id: "prod-1",
          source_created_at: "2026-09-01T10:00:00Z",
          source_updated_at: "2026-10-05T11:00:00Z",
          reviewer_email: "updated@example.com",
          status: "approved",
          rating: 5,
          title: "Edited title",
          body: "Edited body for pre-multi.",
          verified_buyer: false,
        }),
        canonicalRecord({
          external_id: "pre-multi",
          product_external_id: "prod-1",
          source_created_at: "2026-09-01T10:00:00Z",
          source_updated_at: "2026-10-06T12:00:00Z",
          reviewer_email: null,
          status: "approved",
          rating: 5,
          title: "Edited title",
          body: "Edited body for pre-multi.",
          verified_buyer: true,
        }),
        // D. heldBackOnly first-mark-wins across two stale-but-isNews items.
        canonicalRecord({
          external_id: "pre-held-only",
          product_external_id: "prod-1",
          source_created_at: "2026-09-01T10:00:00Z",
          source_updated_at: "2026-09-15T00:00:00Z",
          status: "rejected",
          rating: 3,
          body: "Pending body for pre-held-only.",
        }),
        canonicalRecord({
          external_id: "pre-held-only",
          product_external_id: "prod-1",
          source_created_at: "2026-09-01T10:00:00Z",
          source_updated_at: "2026-09-16T00:00:00Z",
          status: "archived",
          rating: 3,
          body: "Pending body for pre-held-only.",
        }),
        // E. heldBackOnly superseded by a later full update in the same batch.
        canonicalRecord({
          external_id: "pre-held-then-upd",
          product_external_id: "prod-1",
          source_created_at: "2026-09-01T10:00:00Z",
          source_updated_at: "2026-09-15T00:00:00Z",
          status: "rejected",
          rating: 3,
          body: "Pending body for pre-held-then-upd.",
        }),
        canonicalRecord({
          external_id: "pre-held-then-upd",
          product_external_id: "prod-1",
          source_created_at: "2026-09-01T10:00:00Z",
          source_updated_at: "2026-10-07T00:00:00Z",
          status: "approved",
          rating: 5,
          body: "Pending body for pre-held-then-upd.",
        }),
      ];

      // Dry-run must match live counts and write nothing.
      const drySummary = await service.importCanonicalItems(tenantId, {
        items: asRawItems(batch),
        dryRun: true,
      });
      const beforeCount = Number(
        (
          await w.pool.query<{ n: string }>(
            "select count(*) as n from review where tenant_id = $1",
            [tenantId],
          )
        ).rows[0]!.n,
      );
      expect(beforeCount).toBe(3);

      const liveSummary = await service.importCanonicalItems(tenantId, {
        items: asRawItems(batch),
      });
      expect(liveSummary).toEqual(drySummary);
      expect(liveSummary).toEqual({
        accepted: 11,
        created: 2,
        updated: 6,
        skippedStale: 3,
        skippedDecided: 0,
        rejected: 0,
        errors: [],
      });

      const { rows: reviewRows } = await w.pool.query<{
        id: string;
        importKey: string;
        state: string;
        currentRevision: number;
        publishedRevision: number | null;
        publishedRating: number | null;
        verifiedBuyer: boolean;
        authorEmailHmac: string | null;
        authorEmailKeyId: string | null;
        language: string | null;
        editedAt: Date | null;
        heldBackAs: string | null;
      }>(
        `select id, import_key as "importKey", state::text, current_revision as "currentRevision",
           published_revision as "publishedRevision", published_rating as "publishedRating",
           (app_verification_status = 'verified_buyer') as "verifiedBuyer",
           author_email_hmac as "authorEmailHmac", author_email_key_id as "authorEmailKeyId",
           language, edited_at as "editedAt", held_back_as as "heldBackAs"
         from review where tenant_id = $1 order by import_key`,
        [tenantId],
      );
      const byKey = new Map(reviewRows.map((r) => [r.importKey, r]));

      // A. Later updates in this batch preserve the language detected at creation.
      const intra = byKey.get("okendo:intra-create-upd")!;
      expect(intra).toMatchObject({
        state: "published",
        currentRevision: 2,
        publishedRevision: 2,
        publishedRating: 3,
        verifiedBuyer: false,
        language: "es",
        heldBackAs: null,
      });
      expect(intra.authorEmailHmac).toBe(emailHmac(keyring, tenantId, "keepme@example.com").hmac);
      expect(intra.authorEmailKeyId).toBe("k1");
      expect(intra.editedAt?.toISOString()).toBe("2026-10-02T09:00:00.000Z");

      // Decision seq order for intra-create-upd: r1 strictly before r2.
      const intraDecisions = await w.pool.query<{ revisionN: number; seq: string }>(
        `select revision_n as "revisionN", seq::text from decision
         where tenant_id = $1 and review_id = $2 order by seq asc`,
        [tenantId, intra.id],
      );
      expect(intraDecisions.rows.map((d) => d.revisionN)).toEqual([1, 2]);

      // B. intra-sparse: rev 1 erased, rev 2 live and published.
      const sparse = byKey.get("okendo:intra-sparse")!;
      expect(sparse).toMatchObject({
        state: "published",
        currentRevision: 2,
        publishedRevision: 2,
        publishedRating: 4,
        language: null,
      });
      const sparseRevs = await w.pool.query<{
        n: number;
        body: string | null;
        erasedAt: Date | null;
      }>(
        `select n, body, erased_at as "erasedAt" from review_revision
         where tenant_id = $1 and review_id = $2 order by n`,
        [tenantId, sparse.id],
      );
      expect(sparseRevs.rows[0]).toMatchObject({ n: 1, body: null });
      expect(sparseRevs.rows[0]?.erasedAt).toBeInstanceOf(Date);
      expect(sparseRevs.rows[1]).toMatchObject({
        n: 2,
        body: "I love this tea and the taste is great.",
        erasedAt: null,
      });

      // C. pre-multi: email from Update 1 preserved across Update 2's null, edited_at sticky at 2026-10-05T11:00:00Z.
      const preMulti = byKey.get("okendo:pre-multi")!;
      expect(preMulti).toMatchObject({
        state: "published",
        currentRevision: 2,
        publishedRevision: 2,
        publishedRating: 5,
        verifiedBuyer: false,
      });
      expect(preMulti.editedAt?.toISOString()).toBe("2026-10-05T11:00:00.000Z");
      expect(preMulti.authorEmailHmac).toBe(
        emailHmac(keyring, tenantId, "updated@example.com").hmac,
      );
      expect(preMulti.authorEmailHmac).not.toBe(
        emailHmac(keyring, tenantId, "original@example.com").hmac,
      );

      // D. pre-held-only: first stale-news mark ("rejected") wins over second ("archived").
      expect(byKey.get("okendo:pre-held-only")).toMatchObject({
        state: "pending",
        heldBackAs: "rejected",
      });

      // E. pre-held-then-upd: full update supersedes heldBackOnly and publishes cleanly.
      expect(byKey.get("okendo:pre-held-then-upd")).toMatchObject({
        state: "published",
        publishedRating: 5,
        heldBackAs: null,
      });

      // Cross-check both store_rating_summary and product_rating_summary against full recompute.
      const liveSummaryRow = await withTenantTransaction(w.pool, tenantId, (db) =>
        readStoreRatingSummary(db, tenantId, w.clock.now()),
      );
      const recomputedSummary = await withTenantTransaction(w.pool, tenantId, (db) =>
        refreshStoreRatingSummary(db, tenantId, w.clock.now()),
      );
      expect(liveSummaryRow).toEqual(recomputedSummary);
      expect(liveSummaryRow.publishedCount).toBe(4);

      const { rows: prodSummaries } = await w.pool.query<{
        productId: string;
        publishedCount: number;
        ratingSum: number;
      }>(
        `select product_id as "productId", published_count as "publishedCount", rating_sum as "ratingSum"
         from product_rating_summary where tenant_id = $1 order by product_id`,
        [tenantId],
      );
      expect(prodSummaries).toEqual([
        { productId: "prod-1", publishedCount: 2, ratingSum: 10 },
        { productId: "prod-2", publishedCount: 2, ratingSum: 7 },
      ]);
    });
  });

  describe("2. importers.ts: processSlice merges loop", () => {
    it("executes O(1) queries across 2 vs 25 merges in both remoderate and noop modes", async () => {
      const counter = createQueryCounter(rlsPool);
      const importer = createImportService({
        pool: counter.pool,
        clock: w.clock,
        keyring,
        core: w.core,
        resolveProductId: ({ productId }) => productId,
      });

      const runMergeCase = async (count: number, mode: "remoderate" | "noop", tag: string) => {
        const tenant = await w.tenant(`merge-${tag}-${count}.myshopify.com`);
        // Seed `count` reviews via initial import (no replies, no orderIds, half pending, half published).
        const seedRows: NormalizedImportRow[] = Array.from({ length: count }, (_, i) =>
          normalizedImportRow({
            sourceId: `${tag}-src-${i}`,
            productId: `prod-${i % 3}`,
            title: `Seed ${i}`,
            body: `Initial merge review body ${tag}-${i}.`,
            authorName: `Buyer ${i}`,
            authorEmail: `buyer${i}@example.com`,
            sourceStatus: i % 2 === 0 ? "published" : "pending",
            replyBody: null,
            orderId: null,
          }),
        );
        await importer.importNormalizedRows(tenant.id, {
          source: "import_judgeme",
          fileHash: `seed-${tag}-${count}-${randomUUID()}`,
          rows: seedRows,
        });

        // Merge all `count` reviews with new external ref source, replies, flipped status, heldBack status, and orderId.
        const mergeRows: NormalizedImportRow[] = Array.from({ length: count }, (_, i) =>
          normalizedImportRow({
            source: "import_okendo",
            sourceId: `ok-${tag}-${i}`,
            productId: `prod-${i % 3}`,
            title: `Seed ${i}`,
            body: `Initial merge review body ${tag}-${i}.`,
            authorName: `Buyer ${i}`,
            authorEmail: `buyer${i}@example.com`,
            sourceStatus: i % 2 === 0 ? "rejected" : "published",
            replyBody: `Merchant reply for ${tag}-${i}`,
            replyDate: new Date("2026-10-12T10:00:00.000Z"),
            replyIsPublic: true,
            orderId: `ord-${tag}-${i}`,
          }),
        );

        counter.reset();
        const report = await importer.importNormalizedRows(tenant.id, {
          source: "import_okendo",
          fileHash: `merge-${tag}-${count}-${randomUUID()}`,
          rows: mergeRows,
          existingRefMode: mode,
        });
        return { report, queries: counter.sqlCount(), tenantId: tenant.id };
      };

      const rem2 = await runMergeCase(2, "remoderate", "remod");
      const rem25 = await runMergeCase(25, "remoderate", "remod");
      expect(rem2.report.counts).toMatchObject({ merged: 2, remoderationOpened: 2, created: 0 });
      expect(rem25.report.counts).toMatchObject({ merged: 25, remoderationOpened: 25, created: 0 });
      expect(rem2.queries).toBe(19);
      expect(rem25.queries).toBe(19);

      const noop2 = await runMergeCase(2, "noop", "noop");
      const noop25 = await runMergeCase(25, "noop", "noop");
      expect(noop2.report.counts).toMatchObject({ merged: 2, remoderationOpened: 0, created: 0 });
      expect(noop25.report.counts).toMatchObject({
        merged: 25,
        remoderationOpened: 0,
        created: 0,
      });
      expect(noop2.queries).toBe(16);
      expect(noop25.queries).toBe(16);
    });

    it("deduplicates intra-chunk replies, heldBackAs, and noop order_id backfill keeping first-wins semantics", async () => {
      const tenant = await w.tenant("merge-dedupe.myshopify.com");
      const importer = createImportService({
        pool: rlsPool,
        clock: w.clock,
        keyring,
        core: w.core,
        resolveProductId: ({ productId }) => productId,
      });

      // Single chunk:
      // 1) New published review with NO reply, followed by TWO merges for it carrying distinct public replies -> only 1st reply & 1 outbox publish_revision.
      // 2) New published review WITH a reply, followed by a merge with another reply -> 0 extra replies.
      // 3) New pending review with NO held_back_as, followed by TWO merges carrying "rejected" then "archived" -> "rejected" wins.
      const baseNoReply = normalizedImportRow({
        sourceId: "dup-no-reply",
        body: "Published review initially without reply.",
        sourceStatus: "published",
        replyBody: null,
      });
      const baseWithReply = normalizedImportRow({
        sourceId: "dup-with-reply",
        body: "Published review initially with reply.",
        sourceStatus: "published",
        replyBody: "Original reply from create",
      });
      const basePending = normalizedImportRow({
        sourceId: "dup-pending",
        body: "Pending review for held back merge test.",
        sourceStatus: "pending",
        replyBody: null,
      });

      const report = await importer.importNormalizedRows(tenant.id, {
        source: "import_judgeme",
        fileHash: `dedupe-remod-${randomUUID()}`,
        rows: [
          baseNoReply,
          { ...baseNoReply, sourceId: "dup-no-reply-m1", replyBody: "First merged reply" },
          { ...baseNoReply, sourceId: "dup-no-reply-m2", replyBody: "Second merged reply" },
          baseWithReply,
          { ...baseWithReply, sourceId: "dup-with-reply-m1", replyBody: "Should be ignored" },
          basePending,
          { ...basePending, sourceId: "dup-pending-m1", sourceStatus: "rejected" },
          { ...basePending, sourceId: "dup-pending-m2", sourceStatus: "archived" },
        ],
      });
      expect(report.counts).toMatchObject({ created: 3, merged: 5 });

      const { rows: replies } = await w.pool.query<{ body: string }>(
        `select body from reply where tenant_id = $1 order by posted_at, body`,
        [tenant.id],
      );
      expect(replies.map((r) => r.body).toSorted()).toEqual([
        "First merged reply",
        "Original reply from create",
      ]);

      const { rows: publishRevJobs } = await w.pool.query<{ reviewId: string }>(
        `select distinct review_id as "reviewId" from outbox
         where tenant_id = $1 and cause = 'publish_revision'`,
        [tenant.id],
      );
      expect(publishRevJobs).toHaveLength(1);

      const { rows: heldRows } = await w.pool.query<{ heldBackAs: string | null }>(
        `select r.held_back_as as "heldBackAs"
         from review r
         join review_external_ref ref on ref.tenant_id = r.tenant_id and ref.review_id = r.id
         where r.tenant_id = $1 and ref.source_id = 'dup-pending'`,
        [tenant.id],
      );
      expect(heldRows).toEqual([{ heldBackAs: "rejected" }]);

      // In noop mode, first non-null order_id wins across duplicate merges for the same review.
      await importer.importNormalizedRows(tenant.id, {
        source: "import_judgeme",
        fileHash: `dedupe-noop-${randomUUID()}`,
        existingRefMode: "noop",
        rows: [
          { ...baseNoReply, sourceId: "dup-no-reply", orderId: null },
          { ...baseNoReply, sourceId: "dup-no-reply", orderId: "ord-first" },
          { ...baseNoReply, sourceId: "dup-no-reply", orderId: "ord-second" },
        ],
      });
      const { rows: orderRows } = await w.pool.query<{ orderId: string | null }>(
        `select r.order_id as "orderId"
         from review r
         join review_external_ref ref on ref.tenant_id = r.tenant_id and ref.review_id = r.id
         where r.tenant_id = $1 and ref.source_id = 'dup-no-reply'`,
        [tenant.id],
      );
      expect(orderRows).toEqual([{ orderId: "ord-first" }]);
    });
  });

  describe("3. sweepModerationAlerts & outboundWebhooks.enqueueEventsInTx", () => {
    it("executes O(1) queries across 2 vs 25 flagged reviews (4 vs 50 alerts) with fan-out to 2 endpoints", async () => {
      const counter = createQueryCounter(w.pool);
      const app = composeReviewsApp(counter.pool, runtimeConfig, w.clock, {
        outboundWebhookResolveHostIps: async () => [PUBLIC_IP],
        outboundWebhookTransport: async () => ({ status: 200 }),
      });

      const setupTenant = async (shopKey: string, reviewCount: number) => {
        const tenant = await app.core.createTenant({ host: "shopify", shopKey });
        await app.billing.recordSubscriptionUpdate(tenant.id, {
          planTier: "growth",
          status: "ACTIVE",
        });
        const topics = Object.values(MODERATION_ALERT_TOPIC_BY_KIND);
        await app.outboundWebhooks.createEndpoint(
          tenant.id,
          { url: `https://hook-a-${shopKey}/alerts`, topics },
          lead,
        );
        await app.outboundWebhooks.createEndpoint(
          tenant.id,
          { url: `https://hook-b-${shopKey}/alerts`, topics },
          lead,
        );
        for (let i = 0; i < reviewCount; i++) {
          // Seed outside the measured pool. Studio notifications after submission
          // run asynchronously and otherwise leak into the next sweep's counts.
          await w.core.submitReview(
            tenant.id,
            reviewInput({
              subject: { kind: "product", productId: `prod-${i % 3}` },
              content: {
                title: `Flagged ${i}`,
                body: `Alert sweep review ${i} visit https://spam-${shopKey}-${i}.example.com`,
                rating: 2,
              },
              author: {
                customerId: `cust-${shopKey}-${i}`,
                displayName: `Buyer ${i}`,
                email: `buyer-${i}@${shopKey}`,
              },
              order: { orderId: `ord-${shopKey}-${i}`, lineItemId: `li-${i}` },
            }),
          );
        }
        return tenant.id;
      };

      const t2 = await setupTenant("alert-q2.myshopify.com", 2);
      const t25 = await setupTenant("alert-q25.myshopify.com", 25);

      w.clock.advance(3 * DAY);

      counter.reset();
      const alerts2 = await app.core.sweepModerationAlerts(t2);
      const queries2 = counter.sqlCount();

      counter.reset();
      const alerts25 = await app.core.sweepModerationAlerts(t25);
      const queries25 = counter.sqlCount();

      expect(alerts2).toHaveLength(4);
      expect(alerts25).toHaveLength(50);
      expect(queries2).toBe(8);
      expect(queries25).toBe(8);

      const countDeliveries = async (tenantId: string) =>
        Number(
          (
            await w.pool.query<{ n: string }>(
              "select count(*) as n from outbound_webhook_delivery where tenant_id = $1",
              [tenantId],
            )
          ).rows[0]!.n,
        );
      expect(await countDeliveries(t2)).toBe(8);
      expect(await countDeliveries(t25)).toBe(100);
    });

    it("excludes erased, tombstoned, and cross-tenant reviews in enqueueEventsInTx while keeping live and review-less events, and falls back to singular onModerationAlertInTx", async () => {
      const app = composeReviewsApp(w.pool, runtimeConfig, w.clock, {
        outboundWebhookResolveHostIps: async () => [PUBLIC_IP],
        outboundWebhookTransport: async () => ({ status: 200 }),
      });

      const tenant = await app.core.createTenant({
        host: "shopify",
        shopKey: "batch-events-filter.myshopify.com",
      });
      const otherTenant = await app.core.createTenant({
        host: "shopify",
        shopKey: "batch-events-other.myshopify.com",
      });
      await app.billing.recordSubscriptionUpdate(tenant.id, {
        planTier: "growth",
        status: "ACTIVE",
      });
      await app.outboundWebhooks.createEndpoint(
        tenant.id,
        {
          url: "https://hooks.example.com/events",
          topics: [
            MODERATION_ALERT_TOPIC_BY_KIND.decision_sla,
            MODERATION_ALERT_TOPIC_BY_KIND.flagged_day_3,
            "question.submitted",
          ],
        },
        lead,
      );

      const { reviewId: liveId } = await app.core.submitReview(
        tenant.id,
        reviewInput({ order: { orderId: "ord-live", lineItemId: "li-live" } }),
      );
      const { reviewId: erasedId } = await app.core.submitReview(
        tenant.id,
        reviewInput({ order: { orderId: "ord-erased", lineItemId: "li-erased" } }),
      );
      const { reviewId: tombstonedId } = await app.core.submitReview(
        tenant.id,
        reviewInput({ order: { orderId: "ord-tomb", lineItemId: "li-tomb" } }),
      );
      const { reviewId: otherReviewId } = await app.core.submitReview(
        otherTenant.id,
        reviewInput({ order: { orderId: "ord-other", lineItemId: "li-other" } }),
      );

      await app.core.eraseReview(tenant.id, erasedId);
      await app.core.eraseReview(tenant.id, tombstonedId);
      await app.core.markOutboxDone(
        tenant.id,
        (await app.core.outbox(tenant.id)).map((j) => j.id),
      );
      await app.core.finalizeErasure(tenant.id, tombstonedId);

      const batchEvents = [
        {
          eventId: "ev-live-1",
          topic: MODERATION_ALERT_TOPIC_BY_KIND.decision_sla,
          payload: { alertId: randomUUID(), reviewId: liveId },
        },
        {
          eventId: "ev-erased",
          topic: MODERATION_ALERT_TOPIC_BY_KIND.decision_sla,
          payload: { alertId: randomUUID(), reviewId: erasedId },
        },
        {
          eventId: "ev-tombstoned",
          topic: MODERATION_ALERT_TOPIC_BY_KIND.decision_sla,
          payload: { alertId: randomUUID(), reviewId: tombstonedId },
        },
        {
          eventId: "ev-other-tenant",
          topic: MODERATION_ALERT_TOPIC_BY_KIND.decision_sla,
          payload: { alertId: randomUUID(), reviewId: otherReviewId },
        },
        {
          eventId: "ev-live-2",
          topic: MODERATION_ALERT_TOPIC_BY_KIND.flagged_day_3,
          payload: { alertId: randomUUID(), reviewId: liveId },
        },
        {
          eventId: "ev-question",
          topic: "question.submitted",
          payload: { questionId: "q-1", productId: "prod-1" },
        },
      ];

      const enqueuedFirst = await withTenantTransaction(rlsPool, tenant.id, (db) =>
        app.outboundWebhooks.enqueueEventsInTx(db, tenant.id, batchEvents),
      );
      expect(enqueuedFirst).toBe(3);

      // Replaying the same batch is idempotent.
      const enqueuedRepeat = await withTenantTransaction(rlsPool, tenant.id, (db) =>
        app.outboundWebhooks.enqueueEventsInTx(db, tenant.id, batchEvents),
      );
      expect(enqueuedRepeat).toBe(0);

      const { rows: stored } = await w.pool.query<{ eventId: string; reviewId: string | null }>(
        `select event_id as "eventId", review_id as "reviewId"
         from outbound_webhook_delivery where tenant_id = $1 order by event_id`,
        [tenant.id],
      );
      expect(stored).toEqual([
        { eventId: "ev-live-1", reviewId: liveId },
        { eventId: "ev-live-2", reviewId: liveId },
        { eventId: "ev-question", reviewId: null },
      ]);

      // Verify singular `onModerationAlertInTx` fallback when `onModerationAlertsInTx` is omitted.
      const seenSingular: ModerationAlertRecord[] = [];
      const fallbackCore = createReviewCore({
        pool: w.pool,
        clock: w.clock,
        keyring,
        onModerationAlertInTx: async (_db, _tid, alert) => {
          seenSingular.push(alert);
        },
      });
      const fallbackTenant = await fallbackCore.createTenant({
        host: "shopify",
        shopKey: "singular-fallback.myshopify.com",
      });
      await fallbackCore.submitReview(
        fallbackTenant.id,
        reviewInput({ order: { orderId: "ord-fb-1", lineItemId: "li-fb-1" } }),
      );
      await fallbackCore.submitReview(
        fallbackTenant.id,
        reviewInput({ order: { orderId: "ord-fb-2", lineItemId: "li-fb-2" } }),
      );
      w.clock.advance(48 * HOUR);
      const swept = await fallbackCore.sweepModerationAlerts(fallbackTenant.id);
      expect(swept).toHaveLength(2);
      expect(seenSingular.map((a) => a.id)).toEqual(swept.map((a) => a.id));
    });
  });

  describe("4. checkout-cro.ts: recordOrderAttribution", () => {
    it("executes O(1) queries (tenant lock plus 2 SQL statements) across 2 vs 25 experiments × 4 candidate tokens", async () => {
      const counter = createQueryCounter(rlsPool);
      const cro = createCheckoutCroService({
        pool: counter.pool,
        clock: w.clock,
        core: w.core,
        tenantSecret: () => "cro-batch-secret-32b",
      });

      const runAttributionCase = async (expCount: number, tag: string) => {
        const tenant = await w.tenant(`cro-attr-${tag}-${expCount}.myshopify.com`);
        const tokens = ["tok-primary", "tok-alt-1", "tok-alt-2", "tok-alt-3"];
        const checkoutExperiments: Record<string, string> = {};

        await withTenantTransaction(w.pool, tenant.id, async (db) => {
          for (let i = 0; i < expCount; i++) {
            const experimentId = `exp-${tag}-${i}`;
            checkoutExperiments[experimentId] = "client_hint";
            // Place exposure on rotating candidate tokens so every token slot is exercised.
            await upsertCheckoutAssignment(db, {
              tenantId: tenant.id,
              experimentId,
              cartToken: tokens[i % tokens.length]!,
              candidateVariantKey: `variant_${i % 3}`,
              validVariantKeys: ["variant_0", "variant_1", "variant_2"],
              slot: "before_express_checkout",
              currencyCode: "USD",
              subtotalCents: 4900,
              exposedAt: w.clock.now(),
            });
          }
        });

        counter.reset();
        const result = await cro.recordOrderAttribution(tenant.id, {
          orderId: `ord-${tag}-${expCount}`,
          cartToken: tokens[0]!,
          alternateCartTokens: tokens.slice(1),
          totalCents: 4900,
          currencyCode: "USD",
          checkoutExperiments,
        });
        return { result, queries: counter.sqlCount() };
      };

      const res2 = await runAttributionCase(2, "q");
      const res25 = await runAttributionCase(25, "q");

      expect(res2.result).toEqual({ recorded: 2 });
      expect(res25.result).toEqual({ recorded: 25 });
      expect(res2.queries).toBe(3);
      expect(res25.queries).toBe(3);
    });

    it("enforces exact candidateTokens precedence, experiments order for onEvent, and partial-conflict idempotency", async () => {
      const tenant = await w.tenant("cro-priority.myshopify.com");
      const events: CanonicalCroEvent[] = [];
      const cro = createCheckoutCroService({
        pool: rlsPool,
        clock: w.clock,
        core: w.core,
        tenantSecret: () => "cro-priority-secret-32b",
        onEvent: (event) => {
          events.push(event);
        },
      });

      await withTenantTransaction(w.pool, tenant.id, async (db) => {
        const seed = (experimentId: string, cartToken: string, variantKey: string) =>
          upsertCheckoutAssignment(db, {
            tenantId: tenant.id,
            experimentId,
            cartToken,
            candidateVariantKey: variantKey,
            validVariantKeys: [variantKey],
            slot: "before_express_checkout",
            currencyCode: "USD",
            subtotalCents: 6000,
            exposedAt: w.clock.now(),
          });

        // exp-1 has BOTH primary and alt-1 -> primary must win.
        await seed("exp-1", "tok-alt-1", "v_alt1");
        await seed("exp-1", "tok-primary", "v_primary");
        // exp-2 has ONLY alt-2, and will be pre-attributed before the batch call.
        await seed("exp-2", "tok-alt-2", "v_alt2");
        // exp-3 has BOTH alt-1 and alt-2 -> alt-1 must win over alt-2.
        await seed("exp-3", "tok-alt-2", "v_alt2_low");
        await seed("exp-3", "tok-alt-1", "v_alt1_high");
        // exp-4 has NO exposures.
      });

      // Pre-record exp-2 on the same order so only exp-1 and exp-3 are newly inserted below.
      const pre = await cro.recordOrderAttribution(tenant.id, {
        orderId: "ord-prio-1",
        cartToken: "tok-alt-2",
        totalCents: 6000,
        currencyCode: "USD",
        checkoutExperiments: { "exp-2": "hint" },
      });
      expect(pre).toEqual({ recorded: 1 });
      events.length = 0;

      const res = await cro.recordOrderAttribution(tenant.id, {
        orderId: "ord-prio-1",
        cartToken: "tok-primary",
        alternateCartTokens: ["tok-alt-1", "tok-alt-2"],
        totalCents: 6000,
        currencyCode: "USD",
        checkoutExperiments: {
          "exp-3": "hint",
          "exp-2": "hint",
          "exp-4": "hint",
          "exp-1": "hint",
        },
      });
      expect(res).toEqual({ recorded: 2 });

      // onEvent must be invoked in exact `experiments` order: exp-3 before exp-1 (exp-2 conflicted, exp-4 unmatched).
      expect(
        events.map((e) => ({
          experimentId: e.properties.experiment_id,
          variantKey: e.properties.variant_key,
          cartToken: e.identity.session_id,
        })),
      ).toEqual([
        { experimentId: "exp-3", variantKey: "v_alt1_high", cartToken: "tok-alt-1" },
        { experimentId: "exp-1", variantKey: "v_primary", cartToken: "tok-primary" },
      ]);

      const { rows } = await w.pool.query<{
        experimentId: string;
        variantKey: string;
        cartToken: string;
      }>(
        `select experiment_id as "experimentId", variant_key as "variantKey", cart_token as "cartToken"
         from checkout_cro_order_attribution
         where tenant_id = $1 and order_id = 'ord-prio-1'
         order by experiment_id`,
        [tenant.id],
      );
      expect(rows).toEqual([
        { experimentId: "exp-1", variantKey: "v_primary", cartToken: "tok-primary" },
        { experimentId: "exp-2", variantKey: "v_alt2", cartToken: "tok-alt-2" },
        { experimentId: "exp-3", variantKey: "v_alt1_high", cartToken: "tok-alt-1" },
      ]);

      await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
        tenant.id,
        w.clock.now(),
      ]);
      events.length = 0;
      const inactive = await cro.recordOrderAttribution(tenant.id, {
        orderId: "ord-prio-after-uninstall",
        cartToken: "tok-primary",
        alternateCartTokens: ["tok-alt-1", "tok-alt-2"],
        totalCents: 6000,
        currencyCode: "USD",
        checkoutExperiments: { "exp-1": "hint", "exp-3": "hint" },
      });
      expect(inactive).toEqual({ recorded: 0 });
      expect(events).toEqual([]);
      const afterUninstall = await w.pool.query(
        "select 1 from checkout_cro_order_attribution where tenant_id = $1 and order_id = $2",
        [tenant.id, "ord-prio-after-uninstall"],
      );
      expect(afterUninstall.rows).toEqual([]);
    });
  });
});

import { CaptureMailProvider } from "@archwayai/sender-port";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler, isAdminSurface } from "../../src/api/app.ts";
import { signConsoleS2sRequest } from "../../src/api/console-auth.ts";
import {
  CANONICAL_MIGRATION_CONTRACT_VERSION,
  type CanonicalImportSummary,
  type CanonicalOrderRecord,
  type CanonicalReviewRecord,
  type CanonicalTicketRecord,
} from "../../src/domain/canonical-migration.ts";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp, createNodeReviewsServer } from "../../src/runtime/server.ts";
import { createCanonicalImportService } from "../../src/service/canonical-import.ts";
import { createMemoryCouponProvider } from "../../src/service/incentives.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createRatingSyncService } from "../../src/service/rating-sync.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const APP = "https://reviews.northstar-kettle.example";
const PUBLIC_IP = "93.184.216.34";
const adminSecret = randomBytes(32).toString("base64");
const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: APP,
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomBytes(32).toString("base64"),
  SENDER_HMAC_SECRET: randomBytes(32).toString("base64"),
  ADMIN_HMAC_SECRET: adminSecret,
});

function reviewRecord(overrides: Partial<CanonicalReviewRecord> = {}): CanonicalReviewRecord {
  return {
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    entity_type: "review",
    source_system: "okendo",
    external_id: "rev_101",
    source_updated_at: "2026-10-01 12:34:56+00",
    source_created_at: "2025-04-15 08:20:30+00",
    is_deleted: false,
    product_external_id: "prod_kettle_copper",
    product_name: "Northstar Copper Kettle",
    reviewer_display_name: "Samira K.",
    reviewer_email: "samira@northstar-kettle.example",
    rating: 5,
    title: "Built to last",
    body: "Heats evenly and looks sharp on the stove.",
    status: "approved",
    sentiment: "positive",
    verified_buyer: true,
    tags_json: '["verified","kitchen"]',
    payload_json: '{"locale":"en-US"}',
    ...overrides,
  };
}

function orderRecord(externalId = "ord_555"): CanonicalOrderRecord {
  return {
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    entity_type: "order",
    source_system: "shopify",
    external_id: externalId,
    source_updated_at: "2026-10-01T12:00:00Z",
    source_created_at: "2026-10-01T11:00:00Z",
    is_deleted: false,
    order_number: 555,
    order_name: "#555",
    customer_external_id: "cust_555",
    email: "buyer@northstar-kettle.example",
    currency: "USD",
    subtotal_minor: 5000,
    tax_minor: 400,
    shipping_minor: 0,
    discount_minor: 0,
    total_minor: 5400,
    financial_status: "paid",
    fulfillment_status: "fulfilled",
    cancelled_at: null,
    closed_at: "2026-10-02T00:00:00Z",
    tags: null,
    note: null,
    payload_json: null,
  };
}

function ticketRecord(externalId = "tkt_777"): CanonicalTicketRecord {
  return {
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    entity_type: "ticket",
    source_system: "gorgias",
    external_id: externalId,
    source_updated_at: "2026-10-01T12:00:00Z",
    source_created_at: "2026-10-01T10:00:00Z",
    is_deleted: false,
    customer_external_id: "cust_777",
    customer_email: "buyer@northstar-kettle.example",
    subject: "Lid replacement",
    channel: "email",
    status: "closed",
    priority: "low",
    assignee_email: null,
    tags_json: ["warranty"],
    closed_at: "2026-10-01T11:00:00Z",
    last_message_at: "2026-10-01T10:50:00Z",
    payload_json: null,
  };
}

describe("POST /v1/import/canonical-ndjson (archway.migration.v1)", () => {
  let w: World;
  let mailProvider: CaptureMailProvider;
  let couponProvider: ReturnType<typeof createMemoryCouponProvider>;
  let webhookCalls: unknown[];
  let metafieldWrites: unknown[];
  let widgetWrites: unknown[];
  let cdnPurges: unknown[];
  let revalidations: unknown[];
  let deps: ReturnType<typeof composeReviewsApp>;
  let app: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    w = await createWorld();
    mailProvider = new CaptureMailProvider();
    couponProvider = createMemoryCouponProvider();
    webhookCalls = [];
    metafieldWrites = [];
    widgetWrites = [];
    cdnPurges = [];
    revalidations = [];
    deps = composeReviewsApp(w.pool, config, w.clock, {
      mailProvider,
      couponProvider,
      outboundWebhookResolveHostIps: async () => [PUBLIC_IP],
      outboundWebhookTransport: async (input) => {
        webhookCalls.push(input);
        return { status: 200 };
      },
      ratingSync: createRatingSyncService({
        pool: w.pool,
        clock: w.clock,
        core: w.core,
        writeHostMetafields: async (payload) => {
          metafieldWrites.push(payload);
        },
        writeWidgetMetafield: async (input) => {
          widgetWrites.push(input);
        },
        purgeCdn: async (keys) => {
          cdnPurges.push(keys);
        },
        revalidateStorefront: async (tags) => {
          revalidations.push(tags);
        },
      }),
    });
    app = createReviewsAppHandler(deps);
  });

  afterAll(async () => {
    await w.close();
  });

  function signedCall(input: {
    method?: string;
    path?: string;
    tenantId: string;
    actorKind?: "person" | "agent";
    role?: "lead" | "moderator";
    contentType?: string;
    body?: string;
  }): Promise<Response> {
    const method = input.method ?? "POST";
    const path = input.path ?? "/v1/import/canonical-ndjson";
    const actorKind = input.actorKind ?? "person";
    const role = input.role ?? "lead";
    const rawBody = input.body ?? "";
    const timestamp = Math.floor(w.clock.now().getTime() / 1000);
    const actorId = actorKind === "agent" ? "agent-backfill" : `person-${role}`;
    const signature = signAdminS2SRequest(
      actorKind === "agent"
        ? {
            secret: adminSecret,
            timestamp,
            method,
            pathnameAndQuery: path,
            rawBody,
            tenantId: input.tenantId,
            actorId,
            actorKind: "agent",
          }
        : {
            secret: adminSecret,
            timestamp,
            method,
            pathnameAndQuery: path,
            rawBody,
            tenantId: input.tenantId,
            actorId,
            actorKind: "person",
            role,
          },
    );
    const headers: Record<string, string> = {
      "x-archway-timestamp": String(timestamp),
      "x-archway-tenant": input.tenantId,
      "x-archway-actor": actorId,
      "x-archway-actor-kind": actorKind,
      "x-archway-admin-signature": signature,
    };
    if (actorKind === "person") headers["x-archway-role"] = role;
    if (input.contentType) headers["content-type"] = input.contentType;
    return app(
      new Request(APP + path, {
        method,
        headers,
        ...(method !== "GET" && method !== "HEAD" ? { body: rawBody } : {}),
      }),
    );
  }

  it("enforces tenant/admin lead-only auth, admin headers, method checks, and content-type checks", async () => {
    const { id: tenantId } = await w.tenant("northstar-auth.myshopify.com");
    const ndjson = JSON.stringify(reviewRecord()) + "\n";

    // Unauthenticated -> 401 with admin headers
    const unauth = await app(
      new Request(`${APP}/v1/import/canonical-ndjson`, {
        method: "POST",
        headers: { "content-type": "application/x-ndjson" },
        body: ndjson,
      }),
    );
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("cache-control")).toBe("private, no-store");
    expect(unauth.headers.get("vary")).toBe("Authorization");

    // Moderator -> 403 actor_not_allowed
    const modRes = await signedCall({
      tenantId,
      role: "moderator",
      contentType: "application/x-ndjson",
      body: ndjson,
    });
    expect(modRes.status).toBe(403);
    expect(await modRes.json()).toEqual({ error: "actor_not_allowed" });

    // Agent -> 403 actor_not_allowed
    const agentRes = await signedCall({
      tenantId,
      actorKind: "agent",
      contentType: "application/x-ndjson",
      body: ndjson,
    });
    expect(agentRes.status).toBe(403);
    expect(await agentRes.json()).toEqual({ error: "actor_not_allowed" });

    // Non-POST -> 405
    const getRes = await signedCall({ method: "GET", tenantId });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST");

    // Unsupported media type -> 415
    const badMime = await signedCall({
      tenantId,
      contentType: "text/plain",
      body: ndjson,
    });
    expect(badMime.status).toBe(415);

    // Invalid dryRun param -> 400
    const badDryRun = await signedCall({
      tenantId,
      path: "/v1/import/canonical-ndjson?dryRun=maybe",
      contentType: "application/x-ndjson",
      body: ndjson,
    });
    expect(badDryRun.status).toBe(400);

    // Invalid JSON envelope -> 400
    const badEnvelope = await signedCall({
      tenantId,
      contentType: "application/json",
      body: JSON.stringify({ items: [] }),
    });
    expect(badEnvelope.status).toBe(400);

    // Batch limit exceeded -> 413
    const tooMany = await signedCall({
      tenantId,
      contentType: "application/json",
      body: JSON.stringify({ records: Array.from({ length: 5001 }, () => null) }),
    });
    expect(tooMany.status).toBe(413);
  });

  it("supports application/x-ndjson, application/json { records }, and ?dryRun=1 / ?dryRun=true with zero DB mutations", async () => {
    const { id: tenantId } = await w.tenant("northstar-formats.myshopify.com");
    const rec1 = reviewRecord({ external_id: "rev_ndjson_1" });
    const rec2 = reviewRecord({
      external_id: "rev_ndjson_2",
      product_external_id: null,
      product_name: null,
      rating: 1,
      title: "Dented spout",
      body: "Arrived with a small dent on the lip.",
      verified_buyer: false,
      source_created_at: "2025-05-01T14:00:00Z",
      source_updated_at: "2026-10-02T14:00:00Z",
    });

    // dryRun=1 on NDJSON -> predicts exact counts with 0 DB writes
    const dryNdjson = await signedCall({
      tenantId,
      path: "/v1/import/canonical-ndjson?dryRun=1",
      contentType: "application/x-ndjson",
      body: `${JSON.stringify(rec1)}\n${JSON.stringify(rec2)}\n`,
    });
    expect(dryNdjson.status).toBe(200);
    expect(await dryNdjson.json()).toEqual({
      accepted: 2,
      created: 2,
      updated: 0,
      skippedStale: 0,
      skippedDecided: 0,
      rejected: 0,
      errors: [],
    });

    const countReviews = async () =>
      Number(
        (
          await w.pool.query<{ n: string }>(
            "select count(*) as n from review where tenant_id = $1",
            [tenantId],
          )
        ).rows[0]!.n,
      );
    expect(await countReviews()).toBe(0);

    // Live NDJSON ingest
    const liveNdjson = await signedCall({
      tenantId,
      contentType: "application/x-ndjson",
      body: `${JSON.stringify(rec1)}\n${JSON.stringify(rec2)}\n`,
    });
    expect(liveNdjson.status).toBe(200);
    expect(await liveNdjson.json()).toEqual({
      accepted: 2,
      created: 2,
      updated: 0,
      skippedStale: 0,
      skippedDecided: 0,
      rejected: 0,
      errors: [],
    });
    expect(await countReviews()).toBe(2);

    // dryRun=true on JSON { records } with 1 replay (stale), 1 newer update, 1 new record
    const rec1Newer = reviewRecord({
      external_id: "rev_ndjson_1",
      source_updated_at: "2026-10-05 10:00:00+00",
      body: "Updated review body after 6 months of daily use.",
    });
    const rec3 = reviewRecord({ external_id: "rev_json_3" });
    const dryJson = await signedCall({
      tenantId,
      path: "/v1/import/canonical-ndjson?dryRun=true",
      contentType: "application/json",
      body: JSON.stringify({ records: [rec2, rec1Newer, rec3] }),
    });
    expect(dryJson.status).toBe(200);
    expect(await dryJson.json()).toEqual({
      accepted: 3,
      created: 1,
      updated: 1,
      skippedStale: 1,
      skippedDecided: 0,
      rejected: 0,
      errors: [],
    });
    // Still 2 reviews in DB after dryRun=true
    expect(await countReviews()).toBe(2);

    // Live JSON { records } ingest produces identical counts and mutates DB
    const liveJson = await signedCall({
      tenantId,
      contentType: "application/json",
      body: JSON.stringify({ records: [rec2, rec1Newer, rec3] }),
    });
    expect(liveJson.status).toBe(200);
    expect(await liveJson.json()).toEqual({
      accepted: 3,
      created: 1,
      updated: 1,
      skippedStale: 1,
      skippedDecided: 0,
      rejected: 0,
      errors: [],
    });
    expect(await countReviews()).toBe(3);

    // Replay is idempotent across all 3 records
    const replay = await signedCall({
      tenantId,
      contentType: "application/json",
      body: JSON.stringify({ records: [rec1Newer, rec2, rec3] }),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({
      accepted: 3,
      created: 0,
      updated: 0,
      skippedStale: 3,
      skippedDecided: 0,
      rejected: 0,
      errors: [],
    });
  });

  it("enforces monotonic source_updated_at watermark, protects live moderation, and honors GDPR erasure tombstones", async () => {
    const { id: tenantId } = await w.tenant("northstar-watermark.myshopify.com");
    const v1 = reviewRecord({
      external_id: "rev_wm_1",
      source_created_at: "2025-04-15 08:20:30+00",
      source_updated_at: "2026-10-05 12:00:00+00",
      body: "Version 1 text",
      rating: 4,
      verified_buyer: false,
    });

    const first = await signedCall({
      tenantId,
      contentType: "application/x-ndjson",
      body: JSON.stringify(v1) + "\n",
    });
    expect(await first.json()).toEqual({
      accepted: 1,
      created: 1,
      updated: 0,
      skippedStale: 0,
      skippedDecided: 0,
      rejected: 0,
      errors: [],
    });

    // Equal watermark -> skippedStale
    const equal = await signedCall({
      tenantId,
      contentType: "application/x-ndjson",
      body: JSON.stringify({ ...v1, body: "Same timestamp sneaky edit" }) + "\n",
    });
    expect(await equal.json()).toMatchObject({ updated: 0, skippedStale: 1 });

    // Older watermark -> skippedStale
    const older = await signedCall({
      tenantId,
      contentType: "application/x-ndjson",
      body:
        JSON.stringify({
          ...v1,
          source_updated_at: "2026-10-04 23:59:59+00",
          body: "Older historical snapshot",
        }) + "\n",
    });
    expect(await older.json()).toMatchObject({ updated: 0, skippedStale: 1 });

    // Null watermark -> skippedStale
    const nullWm = await signedCall({
      tenantId,
      contentType: "application/x-ndjson",
      body: JSON.stringify({ ...v1, source_updated_at: null, body: "Null watermark edit" }) + "\n",
    });
    expect(await nullWm.json()).toMatchObject({ updated: 0, skippedStale: 1 });

    // Newer watermark -> updates cleanly (appends revision #2, preserves original created_at)
    const v2 = reviewRecord({
      external_id: "rev_wm_1",
      source_created_at: "2025-04-15 08:20:30+00",
      source_updated_at: "2026-10-08T15:30:00Z",
      body: "Version 2 updated text",
      rating: 5,
      verified_buyer: true,
    });
    const newer = await signedCall({
      tenantId,
      contentType: "application/x-ndjson",
      body: JSON.stringify(v2) + "\n",
    });
    expect(await newer.json()).toMatchObject({
      accepted: 1,
      created: 0,
      updated: 1,
      skippedStale: 0,
      skippedDecided: 0,
    });

    const { rows: afterV2 } = await w.pool.query<{
      id: string;
      importKey: string;
      state: string;
      currentRevision: number;
      publishedRevision: number | null;
      publishedRating: number | null;
      verifiedStatus: string;
      createdAt: Date;
      submittedAt: Date;
      sourceUpdatedAt: Date;
      body: string;
    }>(
      `select r.id, r.import_key as "importKey", r.state::text as state,
         r.current_revision as "currentRevision", r.published_revision as "publishedRevision",
         r.published_rating as "publishedRating",
         r.app_verification_status::text as "verifiedStatus",
         r.created_at as "createdAt", r.submitted_at as "submittedAt",
         r.source_updated_at as "sourceUpdatedAt", v.body
       from review r
       join review_revision v on v.review_id = r.id and v.n = r.current_revision
       where r.tenant_id = $1 and r.import_key = 'okendo:rev_wm_1'`,
      [tenantId],
    );
    expect(afterV2).toHaveLength(1);
    const row = afterV2[0]!;
    expect(row.importKey).toBe("okendo:rev_wm_1");
    expect(row.currentRevision).toBe(2);
    expect(row.publishedRevision).toBe(2);
    expect(row.publishedRating).toBe(5);
    // A source badge alone is not evidence of a fulfilled order here.
    expect(row.verifiedStatus).toBe("unverified");
    expect(row.body).toBe("Version 2 updated text");
    // FTC 16 CFR 465: original source_created_at preserved, NEVER overwritten with NOW()
    expect(row.createdAt.toISOString()).toBe("2025-04-15T08:20:30.000Z");
    expect(row.submittedAt.toISOString()).toBe("2025-04-15T08:20:30.000Z");
    expect(row.sourceUpdatedAt.toISOString()).toBe("2026-10-08T15:30:00.000Z");

    // Now a human lead locally moderates (unpublishes) this review at clock = 2026-12-01T09:00:00Z
    await deps.core.decide(
      tenantId,
      row.id,
      {
        action: "unpublish",
        revision: 2,
        reason: "unrelated",
        evidence: { kind: "span", quote: "Version 2" },
      },
      lead,
      "cmd-live-unpublish-wm1",
    );

    // A historical backfill arrives with source_updated_at newer than v2 (2026-10-10)
    // but older than live moderation (2026-12-01) -> MUST be skippedStale, never clobbering live moderation!
    const historicalAfterMod = await signedCall({
      tenantId,
      contentType: "application/x-ndjson",
      body:
        JSON.stringify({
          ...v2,
          source_updated_at: "2026-10-10T12:00:00Z",
          status: "approved",
          body: "Historical backfill trying to republish",
        }) + "\n",
    });
    expect(await historicalAfterMod.json()).toMatchObject({
      accepted: 1,
      created: 0,
      updated: 0,
      skippedStale: 1,
      skippedDecided: 0,
    });
    const { rows: afterModCheck } = await w.pool.query<{
      state: string;
      publishedRating: number | null;
    }>(
      `select state::text as state, published_rating as "publishedRating" from review where id = $1`,
      [row.id],
    );
    expect(afterModCheck[0]).toEqual({ state: "unpublished", publishedRating: null });

    // GDPR erasure tombstone prevents historical backfill resurrection
    const toErase = reviewRecord({
      external_id: "rev_erased_1",
      source_updated_at: "2026-10-01T10:00:00Z",
    });
    await signedCall({
      tenantId,
      contentType: "application/x-ndjson",
      body: JSON.stringify(toErase) + "\n",
    });
    const erasedRowId = (
      await w.pool.query<{ id: string }>(
        `select id from review where tenant_id = $1 and import_key = 'okendo:rev_erased_1'`,
        [tenantId],
      )
    ).rows[0]!.id;
    await deps.core.eraseReview(tenantId, erasedRowId);
    const openEraseJobs = await deps.core.outbox(tenantId, { open: true });
    if (openEraseJobs.length > 0) {
      await deps.core.markOutboxDone(
        tenantId,
        openEraseJobs.map((j) => j.id),
      );
    }
    await deps.core.finalizeErasure(tenantId, erasedRowId);

    const resurrectAttempt = await signedCall({
      tenantId,
      contentType: "application/x-ndjson",
      body:
        JSON.stringify({
          ...toErase,
          source_updated_at: "2027-01-01T00:00:00Z",
        }) + "\n",
    });
    expect(await resurrectAttempt.json()).toEqual({
      accepted: 1,
      created: 0,
      updated: 0,
      skippedStale: 1,
      skippedDecided: 0,
      rejected: 0,
      errors: [],
    });
    const { rows: stillErased } = await w.pool.query<{ state: string }>(
      `select state::text as state from review where tenant_id = $1 and id = $2`,
      [tenantId, erasedRowId],
    );
    expect(stillErased[0]?.state).toBe("erased");
  });

  it("handles is_deleted: true tombstones cleanly without hard-deleting rows and hides them from public surfaces", async () => {
    const { id: tenantId } = await w.tenant("northstar-tombstone.myshopify.com");
    const reads = createPublicReads(w.pool);

    // 1. Create a live published review
    const live = reviewRecord({
      external_id: "rev_soft_1",
      product_external_id: "prod_mug_stone",
      rating: 5,
      source_updated_at: "2026-10-01T10:00:00Z",
    });
    // 2. Create a brand-new sparse tombstone (`is_deleted: true` with nulled body/rating)
    const sparseTombstone = reviewRecord({
      external_id: "rev_soft_sparse",
      product_external_id: "prod_mug_stone",
      is_deleted: true,
      rating: null,
      title: null,
      body: null,
      status: "deleted",
      source_updated_at: "2026-10-01T10:00:00Z",
    });

    const createRes = await signedCall({
      tenantId,
      contentType: "application/x-ndjson",
      body: `${JSON.stringify(live)}\n${JSON.stringify(sparseTombstone)}\n`,
    });
    expect(await createRes.json()).toEqual({
      accepted: 2,
      created: 2,
      updated: 0,
      skippedStale: 0,
      skippedDecided: 0,
      rejected: 0,
      errors: [],
    });

    // Only the live review appears publicly and in product rating summary
    const pageBefore = await reads.productPage(tenantId, "prod_mug_stone", {});
    expect(pageBefore.summary.count).toBe(1);
    expect(pageBefore.reviews).toHaveLength(1);
    expect(pageBefore.reviews[0]?.verifiedBuyer).toBe(false);

    // 3. Soft-delete the previously published review with a newer source_updated_at
    const deleteUpdate = reviewRecord({
      external_id: "rev_soft_1",
      product_external_id: "prod_mug_stone",
      is_deleted: true,
      status: "deleted",
      rating: null,
      title: null,
      body: null,
      source_updated_at: "2026-10-05T10:00:00Z",
    });
    const delRes = await signedCall({
      tenantId,
      contentType: "application/x-ndjson",
      body: JSON.stringify(deleteUpdate) + "\n",
    });
    expect(await delRes.json()).toEqual({
      accepted: 1,
      created: 0,
      updated: 1,
      skippedStale: 0,
      skippedDecided: 0,
      rejected: 0,
      errors: [],
    });

    // Both rows STILL exist in Postgres (NEVER hard-deleted), marked unpublished + source_deleted_at set
    const { rows: dbRows } = await w.pool.query<{
      importKey: string;
      state: string;
      publishedRating: number | null;
      sourceDeletedAt: Date | null;
    }>(
      `select import_key as "importKey", state::text as state,
         published_rating as "publishedRating", source_deleted_at as "sourceDeletedAt"
       from review where tenant_id = $1 order by import_key`,
      [tenantId],
    );
    expect(dbRows).toHaveLength(2);
    expect(dbRows[0]).toMatchObject({
      importKey: "okendo:rev_soft_1",
      state: "unpublished",
      publishedRating: null,
    });
    expect(dbRows[0]?.sourceDeletedAt?.toISOString()).toBe("2026-10-05T10:00:00.000Z");
    expect(dbRows[1]).toMatchObject({
      importKey: "okendo:rev_soft_sparse",
      state: "unpublished",
      publishedRating: null,
    });
    expect(dbRows[1]?.sourceDeletedAt?.toISOString()).toBe("2026-10-01T10:00:00.000Z");

    // Public storefront and rating summary now show 0 published reviews
    const pageAfter = await reads.productPage(tenantId, "prod_mug_stone", {});
    expect(pageAfter.summary.count).toBe(0);
    expect(pageAfter.reviews).toHaveLength(0);
  });

  it("reports malformed lines, schema violations, and unsupported entity types cleanly without failing valid records or leaking PII", async () => {
    const { id: tenantId } = await w.tenant("northstar-mixed.myshopify.com");
    const secretEmail = "private.shopper@pinecone-example.test";
    const secretName = "Private Shopper Name";

    const lines = [
      // 1: valid review
      JSON.stringify(reviewRecord({ external_id: "rev_good_1" })),
      // 2: malformed JSON
      `{"broken": "${secretEmail}`,
      // 3: additionalProperties violation with PII key/value
      JSON.stringify({
        ...reviewRecord({ external_id: "rev_bad_extra", reviewer_email: secretEmail }),
        [secretEmail]: secretName,
      }),
      // 4: invalid source_system for review
      JSON.stringify({
        ...reviewRecord({ external_id: "rev_bad_src", reviewer_email: secretEmail }),
        source_system: "trustpilot",
      }),
      // 5: nullableJsonObject rejecting array
      JSON.stringify({
        ...reviewRecord({ external_id: "rev_bad_payload", reviewer_email: secretEmail }),
        payload_json: ["not", "an", "object"],
      }),
      // 6: invalid timestamp
      JSON.stringify({
        ...reviewRecord({ external_id: "rev_bad_ts", reviewer_email: secretEmail }),
        source_updated_at: "2026-02-30T12:00:00Z",
      }),
      // 7: unsupported entity_type (valid order)
      JSON.stringify(orderRecord("ord_skip_1")),
      // 8: unsupported entity_type (valid ticket)
      JSON.stringify(ticketRecord("tkt_skip_1")),
      // 9: invalid review content (rating > 5)
      JSON.stringify(
        reviewRecord({
          external_id: "rev_bad_rating",
          reviewer_email: secretEmail,
          reviewer_display_name: secretName,
          rating: 7,
        }),
      ),
    ];

    const res = await signedCall({
      tenantId,
      contentType: "application/x-ndjson",
      body: lines.join("\n") + "\n",
    });
    expect(res.status).toBe(200);
    const summary = (await res.json()) as CanonicalImportSummary;
    expect(summary.accepted).toBe(1);
    expect(summary.created).toBe(1);
    expect(summary.updated).toBe(0);
    expect(summary.skippedStale).toBe(0);
    expect(summary.rejected).toBe(8);
    expect(summary.errors).toHaveLength(8);
    expect(summary.errors.map((e) => e.code)).toEqual([
      "malformed_json",
      "schema_validation_failed",
      "schema_validation_failed",
      "schema_validation_failed",
      "schema_validation_failed",
      "unsupported_entity_type",
      "unsupported_entity_type",
      "invalid_review_content",
    ]);
    expect(summary.errors.map((e) => e.line)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);

    // Zero PII leaked into errors
    const serializedErrors = JSON.stringify(summary.errors);
    expect(serializedErrors).not.toContain(secretEmail);
    expect(serializedErrors).not.toContain(secretName);
  });

  it("fires 0 Shopify metafield writes, 0 reward emails/coupons, and 0 external webhooks during backfill, and works under reviews_app RLS role", async () => {
    const { id: tenantId } = await w.tenant("northstar-silent.myshopify.com");
    await deps.billing.recordSubscriptionUpdate(tenantId, {
      planTier: "scale",
      status: "active",
    });
    // Configure an active incentive program and an active outbound webhook endpoint on the tenant
    await deps.incentives.upsertProgram(
      tenantId,
      {
        enabled: true,
        rewardType: "percentage_off",
        rewardValue: 15,
        codePrefix: "BACKFILL",
        expiresInDays: 30,
        requireMedia: false,
        disclosureText: renderStructuredIncentiveDisclosure({
          rewardType: "percentage_off",
          rewardValue: 15,
          requireMedia: false,
          presetId: "standard",
        }),
      },
      lead,
    );
    await deps.outboundWebhooks.createEndpoint(
      tenantId,
      {
        url: "https://hooks.northstar-kettle.example/reviews",
        topics: ["review.submitted", "review.published", "review.rejected", "incentive.issued"],
      },
      lead,
    );

    const beforeEmails = mailProvider.sent.length;
    const beforeCoupons = couponProvider.issued.length;
    const beforeWebhooks = webhookCalls.length;
    const beforeMetafields = metafieldWrites.length;
    const beforeWidgets = widgetWrites.length;
    const beforePurges = cdnPurges.length;
    const beforeRevalidations = revalidations.length;

    const batch = [
      reviewRecord({
        external_id: "rev_silent_1",
        product_external_id: "prod_grinder_1",
        rating: 5,
        verified_buyer: true,
      }),
      reviewRecord({
        external_id: "rev_silent_2",
        product_external_id: "prod_grinder_1",
        rating: 2,
        verified_buyer: false,
        status: "pending",
      }),
      reviewRecord({
        external_id: "rev_silent_3",
        product_external_id: "prod_grinder_1",
        is_deleted: true,
        rating: null,
        body: null,
        title: null,
      }),
    ];

    const res = await signedCall({
      tenantId,
      contentType: "application/x-ndjson",
      body: batch.map((r) => JSON.stringify(r)).join("\n") + "\n",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      accepted: 3,
      created: 3,
      updated: 0,
      skippedStale: 0,
      skippedDecided: 0,
      rejected: 0,
      errors: [],
    });

    // Drain ratingSync outbox & outbound webhooks to prove 0 jobs were even queued!
    await deps.ratingSync?.drainOutbox(tenantId);
    await deps.outboundWebhooks.dispatchDueDeliveries(tenantId);

    const outboxCount = Number(
      (
        await w.pool.query<{ n: string }>("select count(*) as n from outbox where tenant_id = $1", [
          tenantId,
        ])
      ).rows[0]!.n,
    );
    const webhookDeliveryCount = Number(
      (
        await w.pool.query<{ n: string }>(
          "select count(*) as n from outbound_webhook_delivery where tenant_id = $1",
          [tenantId],
        )
      ).rows[0]!.n,
    );
    const incentiveIssuanceCount = Number(
      (
        await w.pool.query<{ n: string }>(
          "select count(*) as n from incentive_issuance where tenant_id = $1",
          [tenantId],
        )
      ).rows[0]!.n,
    );

    expect(outboxCount).toBe(0);
    expect(webhookDeliveryCount).toBe(0);
    expect(incentiveIssuanceCount).toBe(0);
    expect(metafieldWrites.length).toBe(beforeMetafields);
    expect(widgetWrites.length).toBe(beforeWidgets);
    expect(cdnPurges.length).toBe(beforePurges);
    expect(revalidations.length).toBe(beforeRevalidations);
    expect(mailProvider.sent.length).toBe(beforeEmails);
    expect(couponProvider.issued.length).toBe(beforeCoupons);
    expect(webhookCalls.length).toBe(beforeWebhooks);

    // Also verify the service runs cleanly under the RLS-restricted `reviews_app` database role
    const appPool = await reviewsAppPool(w.pool);
    try {
      const restrictedImporter = createCanonicalImportService({
        pool: appPool,
        clock: w.clock,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(9) }, "k1"),
      });
      const rlsSummary = await restrictedImporter.importCanonicalNdjson(tenantId, {
        ndjson: JSON.stringify(reviewRecord({ external_id: "rev_rls_1" })) + "\n",
      });
      expect(rlsSummary).toEqual({
        accepted: 1,
        created: 1,
        updated: 0,
        skippedStale: 0,
        skippedDecided: 0,
        rejected: 0,
        errors: [],
      });
    } finally {
      await appPool.end();
    }
  });

  it("isolates canonical backfills per tenant and supports large authenticated NDJSON payloads over Node HTTP", async () => {
    expect(isAdminSurface("POST", "/v1/import/canonical-ndjson")).toBe(true);
    const tenantA = await w.tenant("northstar-iso-a.myshopify.com");
    const tenantB = await w.tenant("northstar-iso-b.myshopify.com");

    const sharedExternal = reviewRecord({
      external_id: "rev_shared_key",
      body: "Tenant A review",
      source_updated_at: "2026-10-05T10:00:00Z",
    });
    const resA = await signedCall({
      tenantId: tenantA.id,
      contentType: "application/x-ndjson",
      body: JSON.stringify(sharedExternal) + "\n",
    });
    expect(resA.status).toBe(200);
    expect(await resA.json()).toMatchObject({ created: 1, skippedStale: 0 });

    // Tenant B importing the same external_id with an older timestamp creates its own independent review
    const resB = await signedCall({
      tenantId: tenantB.id,
      contentType: "application/x-ndjson",
      body:
        JSON.stringify({
          ...sharedExternal,
          body: "Tenant B independent review",
          source_updated_at: "2026-10-01T10:00:00Z",
        }) + "\n",
    });
    expect(resB.status).toBe(200);
    expect(await resB.json()).toMatchObject({ created: 1, skippedStale: 0 });

    // Real Node HTTP server: large (>1 MiB) NDJSON body allowed for signed lead, rejected (413) unauthenticated
    const http = createNodeReviewsServer({
      ...deps,
      host: "127.0.0.1",
      port: 0,
    });
    try {
      const { port } = await http.start();
      const bigBody =
        Array.from({ length: 200 }, (_, i) =>
          JSON.stringify(
            reviewRecord({
              external_id: `rev_http_${i}`,
              body: `Kettle batch review #${i}: ${"a".repeat(6000)}`,
            }),
          ),
        ).join("\n") + "\n";
      expect(Buffer.byteLength(bigBody, "utf8")).toBeGreaterThan(1024 * 1024);

      const unauthBig = await fetch(`http://127.0.0.1:${port}/v1/import/canonical-ndjson`, {
        method: "POST",
        headers: { "content-type": "application/x-ndjson" },
        body: bigBody,
      });
      expect(unauthBig.status).toBe(413);

      const timestamp = Math.floor(w.clock.now().getTime() / 1000);
      const pathWithQuery = "/v1/import/canonical-ndjson?dryRun=1";
      const sig = signAdminS2SRequest({
        secret: adminSecret,
        timestamp,
        method: "POST",
        pathnameAndQuery: pathWithQuery,
        rawBody: bigBody,
        tenantId: tenantA.id,
        actorId: "person-lead",
        actorKind: "person",
        role: "lead",
      });
      const authBig = await fetch(`http://127.0.0.1:${port}${pathWithQuery}`, {
        method: "POST",
        headers: {
          "content-type": "application/x-ndjson",
          "x-archway-timestamp": String(timestamp),
          "x-archway-tenant": tenantA.id,
          "x-archway-actor": "person-lead",
          "x-archway-actor-kind": "person",
          "x-archway-role": "lead",
          "x-archway-admin-signature": sig,
        },
        body: bigBody,
      });
      expect(authBig.status).toBe(200);
      expect(await authBig.json()).toEqual({
        accepted: 200,
        created: 200,
        updated: 0,
        skippedStale: 0,
        skippedDecided: 0,
        rejected: 0,
        errors: [],
      });
    } finally {
      await http.close();
    }
  });

  it("accepts verified Console S2S signatures when CONSOLE_OIDC_ENABLED=true and still rejects unbound stores", async () => {
    const { id: tenantId } = await w.tenant("northstar-s2s-import.myshopify.com");
    const s2sSecret = randomBytes(32).toString("base64");
    const orgId = "org_s2s_import";
    const storeId = randomUUID();
    const oidcApp = createReviewsAppHandler(
      composeReviewsApp(
        w.pool,
        parseRuntimeConfig({
          DATABASE_URL: "postgresql://localhost/reviews",
          APP_BASE_URL: APP,
          KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
          KEYRING_PRIMARY_KEY_ID: "primary",
          CHECKOUT_SIGNING_SECRET: randomBytes(32).toString("base64"),
          SENDER_HMAC_SECRET: randomBytes(32).toString("base64"),
          CONSOLE_OIDC_ENABLED: "true",
          CONSOLE_OIDC_ISSUER: "https://console.northstar.example",
          CONSOLE_OIDC_AUDIENCE: APP,
          CONSOLE_OIDC_CLIENT_ID: "archway-reviews-client",
          CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([{ orgId, storeId, tenantId }]),
          CONSOLE_S2S_SECRET: s2sSecret,
        }),
        w.clock,
        { fetchConsoleJwks: async () => ({ keys: [] }) },
      ),
    );

    const body =
      JSON.stringify(
        reviewRecord({
          external_id: "rev_console_s2s_1",
          title: "Signed over Console S2S",
        }),
      ) + "\n";
    const nowSec = Math.floor(w.clock.now().getTime() / 1000);
    const validHeaders = signConsoleS2sRequest({
      method: "POST",
      pathname: "/v1/import/canonical-ndjson",
      search: "",
      body,
      secretBase64: s2sSecret,
      orgId,
      storeId,
      timestampSec: nowSec,
      nonce: randomBytes(16).toString("base64url"),
    });
    const okRes = await oidcApp(
      new Request(`${APP}/v1/import/canonical-ndjson`, {
        method: "POST",
        headers: { ...validHeaders, "content-type": "application/x-ndjson" },
        body,
      }),
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      accepted: 1,
      created: 1,
      updated: 0,
      skippedStale: 0,
      skippedDecided: 0,
      rejected: 0,
      errors: [],
    });

    const unboundHeaders = signConsoleS2sRequest({
      method: "POST",
      pathname: "/v1/import/canonical-ndjson",
      search: "",
      body,
      secretBase64: s2sSecret,
      orgId,
      storeId: randomUUID(),
      timestampSec: nowSec,
      nonce: randomBytes(16).toString("base64url"),
    });
    const forbiddenRes = await oidcApp(
      new Request(`${APP}/v1/import/canonical-ndjson`, {
        method: "POST",
        headers: { ...unboundHeaders, "content-type": "application/x-ndjson" },
        body,
      }),
    );
    expect(forbiddenRes.status).toBe(403);
  });
});

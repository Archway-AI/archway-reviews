import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createReviewCore, type ReviewCore } from "../../src/service/review-core.ts";
import { createSetupStatusService } from "../../src/service/setup-status.ts";
import { createSyndicationFeedService } from "../../src/service/syndication-feed.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, MINUTE, reviewInput, type World } from "../support/world.ts";

const span = { kind: "span", quote: "tea" } as const;
const SECRET_KEY = /secret|token|hash|password|ciphertext|credential/i;

function keysDeep(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysDeep);
  if (value && typeof value === "object")
    return Object.entries(value).flatMap(([key, child]) => [key, ...keysDeep(child)]);
  return [];
}

describe("decided reviews, setup status and feed status through the RLS-bound app role", () => {
  let w: World;
  let appPool: pg.Pool;
  let appCore: ReviewCore;
  let a: { id: string; publicKey: string };
  let b: { id: string; publicKey: string };
  const ids = {
    published: "",
    rejected: "",
    unpublished: "",
    pending: "",
    erased: "",
    editPending: "",
    otherTenant: "",
  };
  let n = 0;

  async function submit(
    tenantId: string,
    productId: string,
    content: { title?: string; body: string; rating: number },
    displayName = "Sam",
  ): Promise<string> {
    n += 1;
    w.clock.advance(MINUTE);
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId },
        content: { title: content.title ?? null, body: content.body, rating: content.rating },
        author: { customerId: `cust-${n}`, displayName, email: `buyer${n}@example.com` },
        order: { orderId: `order-${n}`, lineItemId: `li-${n}` },
      }),
    );
    return reviewId;
  }
  const publish = (tenantId: string, id: string) =>
    w.decide(tenantId, id, { action: "publish" }, lead, `pub-${id}`);

  beforeAll(async () => {
    w = await createWorld();
    appPool = await reviewsAppPool(w.pool);
    appCore = createReviewCore({
      pool: appPool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    });
    a = await w.tenant("decided-a.myshopify.com");
    b = await w.tenant("decided-b.myshopify.com");

    ids.published = await submit(
      a.id,
      "p-1",
      { title: "Lovely 100% cotton_mug", body: "Keeps my tea warm for hours.", rating: 5 },
      "Alex",
    );
    await publish(a.id, ids.published);

    ids.rejected = await submit(a.id, "p-1", { body: "The tea went cold at once.", rating: 1 });
    await w.decide(
      a.id,
      ids.rejected,
      { action: "reject", reason: "unrelated", evidence: span },
      lead,
      "rej-1",
    );

    ids.unpublished = await submit(a.id, "p-2", {
      body: "Fine for green tea, I guess.",
      rating: 3,
    });
    await publish(a.id, ids.unpublished);
    await w.decide(
      a.id,
      ids.unpublished,
      { action: "unpublish", reason: "personal_info", evidence: span },
      lead,
      "unpub-1",
    );

    ids.pending = await submit(a.id, "p-1", { body: "Still waiting: tea is lukewarm.", rating: 2 });

    ids.erased = await submit(a.id, "p-1", { body: "Erase me, tea lover here.", rating: 4 });
    await publish(a.id, ids.erased);
    await w.core.eraseReview(a.id, ids.erased);

    ids.editPending = await submit(a.id, "p-3", {
      body: "Great for tea every morning.",
      rating: 4,
    });
    await publish(a.id, ids.editPending);
    await w.core.submitRevision(a.id, ids.editPending, {
      body: "SECRET-EDIT the tea mug cracked.",
      rating: 1,
    });

    ids.otherTenant = await submit(b.id, "p-1", { body: "Other shop, great tea.", rating: 5 });
    await publish(b.id, ids.otherTenant);

    const now = w.clock.now();
    await w.pool.query(
      `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at)
       values ($1, $2, true, false, 'Thanks for the review!', 'lead-1', $3)`,
      [a.id, ids.published, now],
    );
    await w.pool.query(
      `insert into review_attribute (tenant_id, review_id, attribute_key, attribute_label, value_text,
         numeric_scale, created_at)
       values ($1, $2, 'fit', 'Fit', 'True to size', 3, $3)`,
      [a.id, ids.published, now],
    );
    await w.pool.query(
      `insert into review_media (tenant_id, review_id, kind, storage_key)
       values ($1, $2, 'image', 'media/a/1.jpg')`,
      [a.id, ids.published],
    );
  });
  afterAll(async () => {
    await appPool.end();
    await w.close();
  });

  const listIds = async (tenantId: string, options = {}) =>
    (await appCore.listDecidedReviews(tenantId, options)).items.map((item) => item.id);

  it("lists only published, rejected and unpublished reviews, newest first", async () => {
    const page = await appCore.listDecidedReviews(a.id);
    expect(page.total).toBe(4);
    expect(page.limit).toBe(25);
    expect(page.offset).toBe(0);
    expect(page.items.map((item) => item.id)).toEqual([
      ids.editPending,
      ids.unpublished,
      ids.rejected,
      ids.published,
    ]);
    const seen = page.items.map((item) => item.id);
    expect(seen).not.toContain(ids.pending);
    expect(seen).not.toContain(ids.erased);
    expect(seen).not.toContain(ids.otherTenant);
  });

  it("never filters, matches or shows a pending rating or pending text", async () => {
    const item = (await appCore.listDecidedReviews(a.id)).items.find(
      (row) => row.id === ids.editPending,
    );
    expect(item).toMatchObject({
      state: "published",
      revisionN: 1,
      rating: 4,
      body: "Great for tea every morning.",
      decision: { kind: "publish", reason: null },
    });
    expect(await listIds(a.id, { rating: 1 })).toEqual([ids.rejected]);
    expect(await listIds(a.id, { rating: 2 })).toEqual([]);
    expect((await appCore.listDecidedReviews(a.id, { search: "SECRET-EDIT" })).total).toBe(0);
    expect(await listIds(a.id, { search: "lukewarm" })).toEqual([]);
  });

  it("returns the effective decision for each state", async () => {
    const { items } = await appCore.listDecidedReviews(a.id);
    const byId = new Map(items.map((item) => [item.id, item]));
    expect(byId.get(ids.rejected)).toMatchObject({
      state: "rejected",
      rating: 1,
      decision: { kind: "reject", reason: "unrelated", actorRole: "lead" },
    });
    expect(byId.get(ids.unpublished)).toMatchObject({
      state: "unpublished",
      rating: 3,
      decision: { kind: "unpublish", reason: "personal_info" },
    });
    expect(byId.get(ids.published)).toMatchObject({
      subjectKind: "product",
      productId: "p-1",
      authorDisplayName: "Alex",
      verifiedBuyer: expect.any(Boolean),
      affiliation: "none",
      incentiveDisclosed: false,
      title: "Lovely 100% cotton_mug",
      replyCount: 1,
      mediaCount: 1,
      attributes: [
        { attributeKey: "fit", attributeLabel: "Fit", valueText: "True to size", numericScale: 3 },
      ],
    });
  });

  it("returns a reply count and never embeds reply bodies in list items or the single view", async () => {
    const { items } = await appCore.listDecidedReviews(a.id);
    for (const item of items) {
      expect(item).not.toHaveProperty("replies");
      expect(item.replyCount).toBe(item.id === ids.published ? 1 : 0);
    }
    const single = await appCore.decidedReview(a.id, ids.published);
    expect(single.replyCount).toBe(1);
    expect(single).not.toHaveProperty("replies");
    expect((await appCore.decidedReview(a.id, ids.rejected)).replyCount).toBe(0);
  });

  it("pages replies oldest first with a stable total", async () => {
    const c = await w.tenant("decided-replies.myshopify.com");
    const reviewId = await submit(c.id, "p-1", { body: "A mug with many replies.", rating: 5 });
    await publish(c.id, reviewId);
    for (let i = 1; i <= 7; i++) {
      await w.pool.query(
        `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at)
         values ($1, $2, $3, $4, $5, 'lead-1', $6)`,
        [c.id, reviewId, i % 2 === 0, i % 3 === 0, `reply ${i}`, new Date(Date.UTC(2026, 11, i))],
      );
    }
    const first = await appCore.listReviewReplies(c.id, reviewId, { limit: 3 });
    expect(first).toMatchObject({ total: 7, limit: 3, offset: 0 });
    expect(first.items.map((reply) => reply.body)).toEqual(["reply 1", "reply 2", "reply 3"]);
    expect(first.items[2]).toEqual({
      id: expect.any(String),
      body: "reply 3",
      shownOnSite: false,
      emailed: true,
      createdAt: new Date(Date.UTC(2026, 11, 3)),
    });
    const last = await appCore.listReviewReplies(c.id, reviewId, { limit: 3, offset: 6 });
    expect(last.items.map((reply) => reply.body)).toEqual(["reply 7"]);
    expect(last).toMatchObject({ total: 7, limit: 3, offset: 6 });
    const all = await appCore.listReviewReplies(c.id, reviewId);
    expect(all).toMatchObject({ total: 7, limit: 20, offset: 0 });
    expect(all.items).toHaveLength(7);
    expect((await appCore.listReviewReplies(c.id, reviewId, { offset: 50 })).items).toEqual([]);
  });

  it("validates reply page bounds and keeps replies tenant-scoped and decided-only", async () => {
    for (const options of [
      { limit: 0 },
      { limit: 51 },
      { limit: 1.5 },
      { offset: -1 },
      { offset: 10_001 },
    ]) {
      await expect(appCore.listReviewReplies(a.id, ids.published, options)).rejects.toMatchObject({
        code: "invalid_command",
      });
    }
    expect(await appCore.listReviewReplies(a.id, ids.published, { limit: 50 })).toMatchObject({
      total: 1,
      limit: 50,
    });
    await expect(appCore.listReviewReplies(b.id, ids.published)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(appCore.listReviewReplies(a.id, ids.erased)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(appCore.listReviewReplies(a.id, ids.pending)).rejects.toMatchObject({
      code: "review_undecided",
    });
    await expect(appCore.listReviewReplies(a.id, "not-a-uuid")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("filters by state, product, rating, and escaped search", async () => {
    expect(await listIds(a.id, { state: "rejected" })).toEqual([ids.rejected]);
    expect(await listIds(a.id, { state: "unpublished" })).toEqual([ids.unpublished]);
    expect(await listIds(a.id, { productId: "p-2" })).toEqual([ids.unpublished]);
    expect(await listIds(a.id, { rating: 5 })).toEqual([ids.published]);
    expect(await listIds(a.id, { search: "0% COTTON" })).toEqual([ids.published]);
    expect(await listIds(a.id, { search: "%" })).toEqual([ids.published]);
    expect(await listIds(a.id, { search: "_" })).toEqual([ids.published]);
    expect(await listIds(a.id, { search: "\\" })).toEqual([]);
    expect(await listIds(a.id, { search: "alex" })).toEqual([ids.published]);
    expect(await listIds(a.id, { search: "tea", state: "published" })).toEqual([
      ids.editPending,
      ids.published,
    ]);
  });

  it("pages with a stable total", async () => {
    const page = await appCore.listDecidedReviews(a.id, { limit: 2, offset: 1 });
    expect(page.items.map((item) => item.id)).toEqual([ids.unpublished, ids.rejected]);
    expect(page.total).toBe(4);
    const past = await appCore.listDecidedReviews(a.id, { offset: 100 });
    expect(past.items).toEqual([]);
    expect(past.total).toBe(4);
  });

  it("isolates tenants under forced RLS", async () => {
    expect(await listIds(b.id)).toEqual([ids.otherTenant]);
    await expect(appCore.decidedReview(b.id, ids.published)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(appCore.auditTimeline(b.id, ids.published)).rejects.toMatchObject({
      code: "not_found",
    });
    const db = await appPool.connect();
    try {
      await db.query("begin");
      await db.query("select set_config('app.tenant_id', $1, true)", [b.id]);
      for (const table of ["review", "review_revision", "decision", "reply", "review_attribute"]) {
        const seen = await db.query(`select 1 from ${table} where tenant_id = $1`, [a.id]);
        expect(seen.rowCount, table).toBe(0);
      }
    } finally {
      await db.query("rollback");
      db.release();
    }
  });

  it("keeps the single-review reads blind for undecided and erased reviews", async () => {
    await expect(appCore.decidedReview(a.id, ids.pending)).rejects.toMatchObject({
      code: "review_undecided",
    });
    await expect(appCore.decidedReview(a.id, ids.erased)).rejects.toMatchObject({
      code: "not_found",
    });
    expect(await appCore.decidedReview(a.id, ids.editPending)).toMatchObject({
      revision: { n: 1, rating: 4 },
    });
    const timeline = await appCore.auditTimeline(a.id, ids.editPending);
    expect(timeline.filter((entry) => entry.kind === "revision")).toHaveLength(2);
    expect(JSON.stringify(timeline)).not.toMatch(/rating/i);
  });

  it("reports setup readiness for the tenant only, with no secrets", async () => {
    const now = w.clock.now();
    await w.pool.query(
      `insert into host_install (tenant_id, host, deployment, shop_domain, install_state, scopes,
         installed_at, updated_at)
       values ($1, 'shopify', 'shopify', 'decided-a.myshopify.com', 'installed', '{read_orders}', $2, $2)`,
      [a.id, now],
    );
    await w.pool.query(
      `insert into product_rating_sync_state (tenant_id, product_id, synced_value, synced_at)
       values ($1, 'p-1', '{"value":"5.0"}', $2), ($1, 'p-3', null, null), ($3, 'p-1', null, $2)`,
      [a.id, now, b.id],
    );
    const service = createSetupStatusService({ pool: appPool, mailProvider: "resend" });
    const status = await service.setupStatus(a.id);
    const { rows: openSync } = await w.pool.query<{ n: number }>(
      `select count(distinct product_id)::int as n from outbox
       where tenant_id = $1 and done_at is null and product_id is not null
         and kind in ('sync_rating', 'rewrite_widget_metafield')`,
      [a.id],
    );
    expect(status).toMatchObject({
      tenantId: a.id,
      publicKey: a.publicKey,
      host: {
        kind: "shopify",
        shopDomain: "decided-a.myshopify.com",
        deployment: "shopify",
        connected: true,
      },
      metafieldSync: {
        // p-1 has a receipt but also open jobs, so it counts once, as pending.
        syncedProducts: 0,
        pendingProducts: openSync[0]?.n,
        failedProducts: 0,
        lastSyncedAt: now,
      },
      counts: {
        pendingModeration: 2,
        activeAlerts: 0,
        publishedReviews: 2,
        decidedReviews: 4,
        pendingQuestions: 0,
        productGroups: 0,
        runningExperiments: 0,
        outboundWebhooks: 0,
        retailTargets: 0,
      },
    });
    expect(keysDeep(status).filter((key) => SECRET_KEY.test(key))).toEqual([]);

    const other = await service.setupStatus(b.id);
    expect(other).toMatchObject({
      tenantId: b.id,
      publicKey: b.publicKey,
      host: { connected: false },
      metafieldSync: { syncedProducts: 0 },
      counts: { pendingModeration: 0, publishedReviews: 1, decidedReviews: 1 },
    });
  });

  it("names the tenant's own store key, not an address its profile was edited to name", async () => {
    const tenant = await w.tenant("kiln-and-co.myshopify.com");
    const exported = await w.core.exportProfile(tenant.id);
    const host = { ...exported.profile.host, shopDomain: "other-store.myshopify.com" };
    const proposal = { ...exported.profile, host };
    const { planHash } = await w.core.planProfile(tenant.id, proposal);
    const plan = { tenantId: tenant.id, baseVersion: exported.version, planHash };
    await w.core.applyProfile(tenant.id, proposal, plan, lead);
    const status = await createSetupStatusService({ pool: appPool }).setupStatus(tenant.id);
    expect(status.host).toMatchObject({
      shopKey: "kiln-and-co.myshopify.com",
      shopDomain: "other-store.myshopify.com",
      connected: false,
    });
  });

  const secret = randomBytes(24).toString("base64url");
  const shopifyApp = { SHOPIFY_CLIENT_ID: "rig-client-id", SHOPIFY_CLIENT_SECRET: secret };
  const resend = { MAIL_PROVIDER: "resend", RESEND_API_KEY: secret };

  it.each([
    ["with Shopify credentials and Resend", { ...shopifyApp, ...resend }, true, "resend"],
    [
      "with SES, which the sender list calls ses_tenant",
      {
        MAIL_PROVIDER: "ses",
        SES_REGION: "us-east-1",
        SES_ACCESS_KEY_ID: "RIGKEYID",
        SES_SECRET_ACCESS_KEY: secret,
      },
      false,
      "ses_tenant",
    ],
    ["with neither", {}, false, null],
  ])("composes a setup answer %s", async (_case, extra, installConfigured, deploymentSender) => {
    const config = parseRuntimeConfig({
      DATABASE_URL: "postgresql://localhost/reviews",
      APP_BASE_URL: "https://reviews.example.org",
      KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
      KEYRING_PRIMARY_KEY_ID: "primary",
      CHECKOUT_SIGNING_SECRET: secret,
      SENDER_HMAC_SECRET: secret,
      ADMIN_HMAC_SECRET: secret,
      ...extra,
    });
    const tenant = await w.tenant();
    const app = composeReviewsApp(appPool, config, w.clock);
    const status = await app.setupStatus!.setupStatus(tenant.id);
    expect(status.host.installConfigured).toBe(installConfigured);
    expect(status.requests.deploymentSender).toBe(deploymentSender);
  });

  it("reports feed channel status per tenant without token material", async () => {
    const feeds = createSyndicationFeedService({ pool: appPool, clock: w.clock });
    const { token } = await feeds.rotateChannelToken(a.id, "google_v2_4");
    const status = await feeds.listChannelStatus(a.id);
    expect(status).toEqual({
      google_v2_4: { configured: true, lastRotatedAt: w.clock.now(), publishedReviewCount: 2 },
      meta_commerce: { configured: false, lastRotatedAt: null, publishedReviewCount: 2 },
      tiktok_shop: { configured: false, lastRotatedAt: null, publishedReviewCount: 2 },
      retail_syndication: { configured: false, lastRotatedAt: null, publishedReviewCount: 2 },
    });
    expect(JSON.stringify(status)).not.toContain(token);
    expect((await feeds.listChannelStatus(b.id)).google_v2_4).toEqual({
      configured: false,
      lastRotatedAt: null,
      publishedReviewCount: 1,
    });
  });
});

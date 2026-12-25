import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AdminAuthContext } from "../../src/api/admin-profile.ts";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { createReviewsMcpServer, type ReviewsMcpServer } from "../../src/api/mcp.ts";
import { signSesFeedback } from "../../src/api/webhooks.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { createGoogleFeedService } from "../../src/service/google-feed.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import { createRatingSyncService } from "../../src/service/rating-sync.ts";
import { createReplyService } from "../../src/service/replies.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createSyndicationFeedService } from "../../src/service/syndication-feed.ts";
import { agent, createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

function sesHeaders(signature: string, timestamp: string) {
  return { "x-archway-ses-signature": signature, "x-archway-ses-timestamp": timestamp };
}

describe("Unified Reviews App HTTP Router", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("routes healthz, admin profile, MCP tools list, and rotating Google feed from one handler", async () => {
    const { id: tenantId } = await w.tenant("router.example.com");
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "router-cro-secret",
    });
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      senderHmacSecret: "router-sender-secret-32bytes!!!!",
      appBaseUrl: "https://reviews.example.com",
    });
    const collection = createCollectionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
    });
    const feed = createGoogleFeedService({ pool: w.pool, clock: w.clock, core: w.core });
    const replies = createReplyService({ pool: w.pool, clock: w.clock, sender: requests.sender });
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: () => "prod-1",
    });
    const mcp = createReviewsMcpServer({
      core: w.core,
      cro,
      requests,
      replies,
      importer,
    });
    const app = createReviewsAppHandler({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      cro,
      requests,
      collection,
      feed,
      mcp,
      authenticateAdmin: async (req) =>
        req.headers.get("x-test-auth") === "lead" ? { tenantId, actor: lead } : null,
      resolveCheckoutTenant: async () => ({ tenantId, signingSecret: "router-cro-secret" }),
    });

    const health = await app(new Request("https://reviews.example.com/healthz"));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, service: "archway-reviews" });

    const profile = await app(
      new Request("https://reviews.example.com/v1/admin/profile", {
        headers: { "x-test-auth": "lead" },
      }),
    );
    expect(profile.status).toBe(200);

    const mcpTools = await app(
      new Request("https://reviews.example.com/v1/mcp/tools", {
        headers: { "x-test-auth": "lead" },
      }),
    );
    expect(mcpTools.status).toBe(200);
    const { tools } = (await mcpTools.json()) as { tools: unknown[] };
    expect(tools.length).toBeGreaterThanOrEqual(11);

    const { token } = await feed.rotateToken(tenantId);
    const feedRes = await app(new Request(`https://reviews.example.com/v1/feeds/google/${token}`));
    expect(feedRes.status).toBe(200);
    expect(await feedRes.text()).toContain("<version>2.4</version>");
  });
});

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

function buildServices(w: World) {
  const cro = createCheckoutCroService({
    pool: w.pool,
    clock: w.clock,
    core: w.core,
    tenantSecret: () => "r6-router-cro-secret",
  });
  const requests = createRequestService({
    pool: w.pool,
    clock: w.clock,
    keyring,
    core: w.core,
    senderHmacSecret: "r6-router-sender-secret-32bytes!",
    appBaseUrl: "https://reviews.example.com",
  });
  const collection = createCollectionService({
    pool: w.pool,
    clock: w.clock,
    keyring,
    core: w.core,
  });
  const feed = createGoogleFeedService({ pool: w.pool, clock: w.clock, core: w.core });
  const replies = createReplyService({ pool: w.pool, clock: w.clock, sender: requests.sender });
  const importer = createImportService({
    pool: w.pool,
    clock: w.clock,
    keyring,
    core: w.core,
    resolveProductId: ({ productId, handle }) => productId ?? handle,
  });
  const productGroups = createProductGroupService({ pool: w.pool, clock: w.clock });
  const syndicationFeed = createSyndicationFeedService({ pool: w.pool, clock: w.clock });
  return { cro, requests, collection, feed, replies, importer, productGroups, syndicationFeed };
}

const ACTORS = { lead, moderator, agent } as const;

async function testAuth(req: Request): Promise<AdminAuthContext | null> {
  const who = req.headers.get("x-test-auth");
  const tenantId = req.headers.get("x-test-tenant");
  if (!tenantId || (who !== "lead" && who !== "moderator" && who !== "agent")) return null;
  return { tenantId, actor: ACTORS[who] };
}

describe("Unified router: R6 admin moderation, product groups, syndication feeds, readiness & MCP", () => {
  let w: World;
  let services: ReturnType<typeof buildServices>;
  let app: (request: Request) => Promise<Response>;
  let mcp: ReviewsMcpServer;

  beforeAll(async () => {
    w = await createWorld();
    services = buildServices(w);
    mcp = createReviewsMcpServer({
      core: w.core,
      cro: services.cro,
      requests: services.requests,
      replies: services.replies,
      importer: services.importer,
      productGroups: services.productGroups,
      syndicationFeed: services.syndicationFeed,
    });
    app = createReviewsAppHandler({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      cro: services.cro,
      requests: services.requests,
      collection: services.collection,
      feed: services.feed,
      mcp,
      authenticateAdmin: testAuth,
      resolveCheckoutTenant: async () => null,
      replies: services.replies,
      importer: services.importer,
      productGroups: services.productGroups,
      syndicationFeed: services.syndicationFeed,
      protectedResourceMetadata: () => ({
        resource: "https://reviews.example.com/v1/mcp",
        authorization_servers: ["https://auth.example.com"],
      }),
    });
  });
  afterAll(() => w.close());

  function call(
    path: string,
    init: { method?: string; as?: keyof typeof ACTORS; tenant?: string; body?: unknown } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {};
    if (init.as) headers["x-test-auth"] = init.as;
    if (init.tenant) headers["x-test-tenant"] = init.tenant;
    if (init.body !== undefined) headers["content-type"] = "application/json";
    return app(
      new Request(`https://reviews.example.com${path}`, {
        method: init.method ?? (init.body === undefined ? "GET" : "POST"),
        headers,
        ...(init.body === undefined
          ? {}
          : { body: typeof init.body === "string" ? init.body : JSON.stringify(init.body) }),
      }),
    );
  }

  it("serves tenant integrity metrics only to leads, without caching or small buckets", async () => {
    const { id: tenant } = await w.tenant();
    const { reviewId } = await w.core.submitReview(
      tenant,
      reviewInput({ content: { body: "Bad fit", rating: 1 } }),
    );
    await w.decide(tenant, reviewId, { action: "publish" }, lead, "integrity");
    const path = "/v1/admin/integrity";
    expect((await call(path)).status).toBe(401);
    expect((await call(path, { tenant, as: "agent" })).status).toBe(403);
    expect((await call(path, { tenant, as: "moderator" })).status).toBe(403);
    const response = await call(path, { tenant, as: "lead" });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toMatchObject({
      low: { total: 0, publishedShare: null },
      high: { total: 0 },
      countsRedacted: true,
    });
  });

  it("routes the product list, which a missing route would turn into an older API", async () => {
    const { id: tenant } = await w.tenant();
    expect((await call("/v1/admin/products")).status).toBe(401);
    const response = await call("/v1/admin/products?search=mug", { tenant, as: "lead" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ items: [] });
  });

  it("serves /readyz, /api/ready and RFC 9728 protected-resource metadata", async () => {
    for (const path of ["/readyz", "/api/ready"]) {
      const res = await call(path);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, db: "ok" });
    }
    const meta = await call("/.well-known/oauth-protected-resource");
    expect(meta.status).toBe(200);
    expect(await meta.json()).toMatchObject({ resource: "https://reviews.example.com/v1/mcp" });

    const notReady = createReviewsAppHandler({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      cro: services.cro,
      requests: services.requests,
      collection: services.collection,
      feed: services.feed,
      mcp,
      authenticateAdmin: testAuth,
      resolveCheckoutTenant: async () => null,
      checkReady: async () => {
        throw new Error("connection refused");
      },
    });
    const down = await notReady(new Request("https://reviews.example.com/readyz"));
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ ok: false, db: "unavailable" });
    expect(
      (
        await notReady(
          new Request("https://reviews.example.com/.well-known/oauth-protected-resource"),
        )
      ).status,
    ).toBe(404);
    expect(
      (await notReady(new Request("https://reviews.example.com/v1/feeds/retail_syndication/x")))
        .status,
    ).toBe(404);
  });

  it("keeps the moderation queue and item rating-blind and routes person-only decisions through core.decide", async () => {
    const { id: tenant } = await w.tenant();
    const { reviewId } = await w.core.submitReview(
      tenant,
      reviewInput({
        content: { title: "Cracked", body: "Arrived with a hairline crack.", rating: 1 },
      }),
    );

    expect((await call("/v1/admin/moderation/queue")).status).toBe(401);

    const queue = await call("/v1/admin/moderation/queue", { as: "moderator", tenant });
    expect(queue.status).toBe(200);
    const queueText = await queue.text();
    expect(queueText).toContain(reviewId);
    expect(queueText).not.toMatch(/rating|sentiment|stars?"/i);

    const item = await call(`/v1/admin/moderation/items/${reviewId}`, { as: "moderator", tenant });
    expect(item.status).toBe(200);
    const itemBody = (await item.json()) as { review: { pending: { n: number } } };
    expect(JSON.stringify(itemBody)).not.toMatch(/rating/i);
    const revision = itemBody.review.pending.n;

    const missing = await call("/v1/admin/moderation/items/00000000-0000-4000-8000-000000000000", {
      as: "moderator",
      tenant,
    });
    expect(missing.status).toBe(404);

    const decidePath = `/v1/admin/moderation/items/${reviewId}/decide`;
    const byAgent = await call(decidePath, {
      as: "agent",
      tenant,
      body: { decision: { action: "publish", revision }, commandId: "cmd-agent" },
    });
    expect(byAgent.status).toBe(403);

    const withRating = await call(decidePath, {
      as: "moderator",
      tenant,
      body: { decision: { action: "publish", revision, rating: 1 }, commandId: "cmd-rating" },
    });
    expect(withRating.status).toBe(400);
    expect(await withRating.json()).toMatchObject({ error: "unknown_field" });

    const badReason = await call(decidePath, {
      as: "moderator",
      tenant,
      body: { decision: { action: "reject", revision, reason: "low_rating" }, commandId: "cmd-r" },
    });
    expect(badReason.status).toBe(422);
    expect(await badReason.json()).toMatchObject({ error: "reason_unknown" });

    expect(
      (await call(decidePath, { as: "moderator", tenant, body: { decision: {} } })).status,
    ).toBe(400);

    const published = await call(decidePath, {
      as: "moderator",
      tenant,
      body: { decision: { action: "publish", revision }, commandId: "cmd-publish" },
    });
    expect(published.status).toBe(200);
    expect(await published.json()).toMatchObject({ action: "publish" });

    const again = await call(decidePath, {
      as: "moderator",
      tenant,
      body: { decision: { action: "publish", revision }, commandId: "cmd-publish-2" },
    });
    expect(again.status).toBe(409);

    const health = await call("/v1/admin/requests/health", { as: "moderator", tenant });
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ byState: {}, byExitReason: {} });
  });

  it("posts replies through the 465.7(a) lint and dispatches all six import formats", async () => {
    const { id: tenant } = await w.tenant();
    const { reviewId } = await w.core.submitReview(tenant, reviewInput());
    const repliesPath = `/v1/admin/reviews/${reviewId}/replies`;

    const reply = await call(repliesPath, {
      as: "moderator",
      tenant,
      body: { body: "Thank you for the kind words!", shownOnSite: true, emailed: false },
    });
    expect(reply.status).toBe(201);
    expect(await reply.json()).toMatchObject({ reviewId, shownOnSite: true });

    const threat = await call(repliesPath, {
      as: "moderator",
      tenant,
      body: {
        body: "We will pursue legal action unless you delete your review.",
        shownOnSite: true,
        emailed: false,
      },
    });
    expect(threat.status).toBe(422);
    expect(await threat.json()).toMatchObject({ error: "invalid_content" });
    expect(
      (
        await call(repliesPath, {
          as: "agent",
          tenant,
          body: { body: "Thanks!", shownOnSite: true, emailed: false },
        })
      ).status,
    ).toBe(403);
    expect((await call(repliesPath, { as: "moderator", tenant, body: { body: 1 } })).status).toBe(
      400,
    );

    const okendo = [
      "reviewid,productid,title,body,rating,datecreated,name,email,status",
      "okd-1,prod-1,Lovely,Bright colours and sturdy pages,5,2026-11-01T10:00:00Z,Ana,ana@example.com,approved",
      "okd-2,prod-1,Meh,Pages bent in transit,2,2026-11-02T10:00:00Z,Ben,ben@example.com,approved",
    ].join("\n");
    const imported = await call("/v1/admin/imports", {
      as: "lead",
      tenant,
      body: { format: "okendo", payload: okendo },
    });
    expect(imported.status).toBe(200);
    expect(await imported.json()).toMatchObject({
      source: "import_okendo",
      counts: { total: 2, created: 2, publishedOnImport: 2 },
    });
    const rerun = await call("/v1/admin/imports", {
      as: "lead",
      tenant,
      body: { format: "okendo", payload: okendo },
    });
    expect(rerun.status).toBe(409);
    const listed = await call("/v1/admin/imports", { as: "lead", tenant });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({
      imports: [{ source: "import_okendo", status: "completed", counts: { created: 2 } }],
    });

    const xml = `<reviews><review><review_id>prx-1</review_id><page_id>prod-2</page_id><rating>1</rating><comments>Spine split</comments><created_date>2026-11-03T10:00:00Z</created_date><status>approved</status></review></reviews>`;
    const prXml = await call("/v1/admin/imports", {
      as: "lead",
      tenant,
      body: { format: "powerreviews_xml", payload: xml },
    });
    expect(prXml.status).toBe(200);
    expect(await prXml.json()).toMatchObject({
      source: "import_powerreviews",
      counts: { created: 1 },
    });

    const yotpo = [
      "review_id,product_id,review_score,review_title,review_content,display_name,date,published",
      "yot-1,prod-3,4,Good,Solid binding,Cy,2026-11-04T10:00:00Z,true",
    ].join("\n");
    const yotpoRes = await call("/v1/admin/imports", {
      as: "lead",
      tenant,
      body: { format: "yotpo", payload: yotpo },
    });
    expect(yotpoRes.status).toBe(200);
    expect(await yotpoRes.json()).toMatchObject({ source: "import_yotpo" });

    const unknown = await call("/v1/admin/imports", {
      as: "lead",
      tenant,
      body: { format: "bazaarvoice", payload: "x" },
    });
    expect(unknown.status).toBe(400);
    expect(
      (
        await call("/v1/admin/imports", {
          as: "agent",
          tenant,
          body: { format: "okendo", payload: okendo },
        })
      ).status,
    ).toBe(403);
  });

  it("manages product groups and cross-store shares, and serves deduplicated public group reads", async () => {
    const owner = await w.tenant();
    const sister = await w.tenant();
    for (const [productId, rating, cmd] of [
      ["book-hc", 5, "pg-1"],
      ["book-pb", 1, "pg-2"],
    ] as const) {
      const { reviewId } = await w.core.submitReview(
        owner.id,
        reviewInput({
          subject: { kind: "product", productId },
          content: { title: null, body: `Review of ${productId}`, rating },
          author: { customerId: cmd, displayName: cmd, email: `${cmd}@example.com` },
        }),
      );
      await w.decide(owner.id, reviewId, { action: "publish" }, lead, cmd);
    }

    const create = await call("/v1/admin/product-groups", {
      as: "lead",
      tenant: owner.id,
      body: {
        groupKey: "book-family",
        scope: "sku_family",
        title: "Book (all formats)",
        members: [{ productId: "book-hc", role: "primary" }, { productId: "book-pb" }],
      },
    });
    expect(create.status).toBe(200);
    expect(await create.json()).toMatchObject({
      groupKey: "book-family",
      productIds: ["book-hc", "book-pb"],
    });
    expect(
      (
        await call("/v1/admin/product-groups", {
          as: "agent",
          tenant: owner.id,
          body: { groupKey: "x", scope: "bundle", title: "x" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("/v1/admin/product-groups", {
          as: "lead",
          tenant: owner.id,
          body: { groupKey: "x", scope: "galaxy", title: "x" },
        })
      ).status,
    ).toBe(400);

    const added = await call("/v1/admin/product-groups/book-family/members", {
      as: "lead",
      tenant: owner.id,
      body: { members: [{ productId: "book-ebook", role: "variant" }] },
    });
    expect(await added.json()).toMatchObject({ productIds: ["book-ebook", "book-hc", "book-pb"] });
    const removed = await call("/v1/admin/product-groups/book-family/members/book-ebook", {
      method: "DELETE",
      as: "lead",
      tenant: owner.id,
    });
    expect(await removed.json()).toEqual({ removed: true });

    const list = await call("/v1/admin/product-groups", { as: "agent", tenant: owner.id });
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({
      groups: [
        { groupKey: "book-family", scope: "sku_family", productIds: ["book-hc", "book-pb"] },
      ],
    });

    const rollup = await call(`/v1/public/${owner.publicKey}/products/book-pb/group-rollup`);
    expect(rollup.status).toBe(200);
    expect(rollup.headers.get("cache-control")).toContain("public");
    expect(await rollup.json()).toMatchObject({
      productId: "book-pb",
      publishedCount: 2,
      averageRating: 3,
      histogram: { 1: 1, 5: 1 },
      groupKeys: ["book-family"],
    });

    const share = await call("/v1/admin/product-groups/book-family/shares", {
      as: "lead",
      tenant: owner.id,
      body: { targetTenantId: sister.id, targetProductId: "sister-book" },
    });
    expect(share.status).toBe(201);
    const { id: shareId, status: shareStatus } = (await share.json()) as {
      id: string;
      status: string;
    };
    expect(shareStatus).toBe("pending");

    expect(
      await (await call(`/v1/public/${sister.publicKey}/products/sister-book/group-rollup`)).json(),
    ).toMatchObject({ publishedCount: 0, includesCrossStoreShares: false });

    const incoming = await call("/v1/admin/product-groups/incoming-shares", {
      as: "lead",
      tenant: sister.id,
    });
    expect(incoming.status).toBe(200);
    expect(
      ((await incoming.json()) as { shares: { id: string }[] }).shares.map((s) => s.id),
    ).toEqual([shareId]);
    const accepted = await call(`/v1/admin/product-groups/incoming-shares/${shareId}/accept`, {
      method: "POST",
      as: "lead",
      tenant: sister.id,
    });
    expect(accepted.status).toBe(200);

    const sisterRollup = await call(
      `/v1/public/${sister.publicKey}/products/sister-book/group-rollup`,
    );
    expect(await sisterRollup.json()).toMatchObject({
      publishedCount: 2,
      includesCrossStoreShares: true,
    });
    const sisterReviews = await call(
      `/v1/public/${sister.publicKey}/products/sister-book/group-reviews?limit=1&offset=0`,
    );
    expect(sisterReviews.status).toBe(200);
    const page = (await sisterReviews.json()) as { limit: number; reviews: unknown[] };
    expect(page.limit).toBe(1);
    expect(page.reviews).toHaveLength(1);
    expect(page.reviews[0]).toMatchObject({ isCrossStoreShare: true });
    expect(JSON.stringify(page)).not.toContain(owner.id);

    expect(
      (await call(`/v1/public/${sister.publicKey}/products/sister-book/group-reviews?limit=500`))
        .status,
    ).toBe(400);
    expect((await call("/v1/public/pk_missing/products/sister-book/group-rollup")).status).toBe(
      404,
    );

    const sharePath = `/v1/admin/product-groups/book-family/shares/${shareId}`;
    expect(
      (await call(sharePath, { method: "DELETE", as: "lead", tenant: sister.id })).status,
    ).toBe(404);
    const revoked = await call(sharePath, { method: "DELETE", as: "lead", tenant: owner.id });
    expect(await revoked.json()).toEqual({ revoked: true });
    expect((await call(sharePath, { method: "DELETE", as: "lead", tenant: owner.id })).status).toBe(
      404,
    );
    expect(
      await (await call(`/v1/public/${sister.publicKey}/products/sister-book/group-rollup`)).json(),
    ).toMatchObject({ publishedCount: 0, includesCrossStoreShares: false });
  });

  it("purges a sibling's group reviews and rollup when a member review is unpublished", async () => {
    const owner = await w.tenant();
    const sister = await w.tenant();
    const input = { groupKey: "cache-family", scope: "sku_family", title: "Cache family" };
    const groups = services.productGroups;
    const ownerGroup = await groups.upsertGroup(owner.id, input);
    const sisterGroup = await groups.upsertGroup(sister.id, input);
    await groups.addMembers(owner.id, input.groupKey, [
      { productId: "cache-a" },
      { productId: "cache-b" },
    ]);
    await groups.addMembers(sister.id, input.groupKey, [
      { productId: "cache-a" },
      { productId: "cache-target" },
    ]);
    const share = await groups.grantShare(owner.id, {
      groupKey: input.groupKey,
      targetTenantId: sister.id,
      targetProductId: "cache-target",
    });
    await groups.acceptShare(sister.id, share.id);

    const { reviewId } = await w.core.submitReview(
      owner.id,
      reviewInput({
        subject: { kind: "product", productId: "cache-a" },
        content: { body: "Review of cache-a", rating: 4 },
      }),
    );
    await w.decide(owner.id, reviewId, { action: "publish" }, lead, "cache-publish");
    const purgeCalls: (readonly string[])[] = [];
    const sync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      purgeCdn: async (keys) => {
        purgeCalls.push(keys);
      },
    });
    await sync.drainOutbox(owner.id);
    purgeCalls.length = 0;

    const ownerTag = `group:${ownerGroup.id}`;
    const sisterTag = `group:${sisterGroup.id}`;
    const sibling = `/v1/public/${owner.publicKey}/products/cache-b`;
    const target = `/v1/public/${sister.publicKey}/products/cache-target`;
    for (const [path, tags] of [
      [sibling, ["product:cache-b", ownerTag]],
      [target, ["product:cache-target", ownerTag, sisterTag]],
    ] as const) {
      const page = await call(`${path}/group-reviews`);
      expect(page.status).toBe(200);
      expect(await page.json()).toMatchObject({ reviews: [{ id: reviewId }] });
      const rollup = await call(`${path}/group-rollup`);
      expect(rollup.status).toBe(200);
      expect(await rollup.json()).toMatchObject({ groupKeys: [input.groupKey], publishedCount: 1 });
      for (const response of [page, rollup]) {
        expect(response.headers.get("surrogate-key")?.split(" ").toSorted()).toEqual(
          tags.toSorted(),
        );
        expect(response.headers.get("cache-tag")?.split(",").toSorted()).toEqual(tags.toSorted());
      }
    }

    const unpublish = await call(`/v1/admin/moderation/items/${reviewId}/decide`, {
      as: "lead",
      tenant: owner.id,
      body: {
        commandId: "cache-unpublish",
        decision: {
          action: "unpublish",
          revision: 1,
          reason: "unrelated",
          evidence: { kind: "span", quote: "cache-a" },
        },
      },
    });
    expect(unpublish.status).toBe(200);
    expect(await sync.drainOutbox(owner.id)).toBe(1);
    expect(purgeCalls).toEqual([[`review:${reviewId}`, "product:cache-a", ownerTag]]);

    expect(await (await call(`${sibling}/group-reviews`)).json()).toEqual({
      productId: "cache-b",
      limit: 20,
      offset: 0,
      reviews: [],
    });
    expect(await (await call(`${target}/group-rollup`)).json()).toMatchObject({
      publishedCount: 0,
    });
  });

  it("rotates per-channel feed tokens and serves each only on its own channel path", async () => {
    const { id: tenant } = await w.tenant();
    const { reviewId } = await w.core.submitReview(
      tenant,
      reviewInput({ content: { title: "Bad", body: "Fell apart quickly.", rating: 1 } }),
    );
    await w.decide(tenant, reviewId, { action: "publish" }, lead, "feed-pub");

    const rotate = (channel: string, as: keyof typeof ACTORS = "lead") =>
      call(`/v1/admin/feeds/${channel}/rotate`, { method: "POST", as, tenant });
    expect((await rotate("retail_syndication", "agent")).status).toBe(403);
    expect((await rotate("myspace")).status).toBe(400);

    const rotated = await rotate("retail_syndication");
    expect(rotated.status).toBe(200);
    const { token, path } = (await rotated.json()) as { token: string; path: string };
    expect(path).toBe(`/v1/feeds/retail_syndication/${token}`);

    const feedRes = await call(path);
    expect(feedRes.status).toBe(200);
    expect(feedRes.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    expect(feedRes.headers.get("cache-control")).toBe("private, max-age=300");
    const xml = await feedRes.text();
    expect(xml).toContain('<syndication_feed version="1.0">');
    expect(xml).toContain('<rating min="1" max="5">1</rating>');

    const countExportLogs = async () =>
      Number(
        (
          await w.pool.query<{ n: string }>(
            "select count(*) as n from syndication_export_log where tenant_id = $1",
            [tenant],
          )
        ).rows[0]!.n,
      );
    const logsBeforeWrongChannel = await countExportLogs();
    expect((await call(`/v1/feeds/meta_commerce/${token}`)).status).toBe(404);
    expect(await countExportLogs()).toBe(logsBeforeWrongChannel);
    expect((await call(`/v1/feeds/retail_syndication/sfeed_unknown`)).status).toBe(404);
    expect((await call(`/v1/feeds/not_a_channel/${token}`)).status).toBe(404);

    const meta = (await (await rotate("meta_commerce")).json()) as { path: string };
    const metaRes = await call(meta.path);
    expect(metaRes.status).toBe(200);
    expect(metaRes.headers.get("content-type")).toBe("application/json; charset=utf-8");

    const google = (await (await rotate("google_v2_4")).json()) as { token: string; path: string };
    for (const legacyOrNew of [`/v1/feeds/google/${google.token}`, google.path]) {
      const res = await call(legacyOrNew);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("<version>2.4</version>");
    }
  });

  it("exposes governed MCP product-group, syndication and six-format import tools", async () => {
    const { id: tenantId } = await w.tenant();
    const names = mcp.listTools().map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "reviews_import_batch",
        "reviews_product_groups_list",
        "reviews_product_group_upsert",
        "reviews_product_group_rollup",
        "reviews_syndication_token_rotate",
      ]),
    );
    const byName = new Map(mcp.listTools().map((t) => [t.name, t]));
    expect(byName.get("reviews_product_groups_list")).toMatchObject({ readOnly: true });
    expect(byName.get("reviews_product_group_rollup")).toMatchObject({ readOnly: true });
    expect(byName.get("reviews_product_group_upsert")).toMatchObject({ personOnly: true });
    expect(byName.get("reviews_syndication_token_rotate")).toMatchObject({ personOnly: true });

    const bare = createReviewsMcpServer({
      core: w.core,
      cro: services.cro,
      requests: services.requests,
      replies: services.replies,
      importer: services.importer,
    });
    expect(bare.listTools().map((t) => t.name)).not.toContain("reviews_product_group_upsert");
    await expect(
      bare.callTool({ tenantId, actor: lead }, "reviews_product_groups_list", {}),
    ).rejects.toMatchObject({ code: "not_found" });

    const upsertArgs = {
      groupKey: "mcp-family",
      scope: "bundle",
      title: "MCP bundle",
      members: [{ productId: "mcp-a" }, { productId: "mcp-b" }],
    };
    await expect(
      mcp.callTool({ tenantId, actor: agent }, "reviews_product_group_upsert", upsertArgs),
    ).rejects.toMatchObject({ code: "actor_not_allowed" });
    expect(
      await mcp.callTool({ tenantId, actor: lead }, "reviews_product_group_upsert", upsertArgs),
    ).toMatchObject({ groupKey: "mcp-family", productIds: ["mcp-a", "mcp-b"] });
    expect(
      await mcp.callTool({ tenantId, actor: agent }, "reviews_product_groups_list", {}),
    ).toMatchObject([{ groupKey: "mcp-family" }]);
    expect(
      await mcp.callTool({ tenantId, actor: agent }, "reviews_product_group_rollup", {
        productId: "mcp-a",
      }),
    ).toMatchObject({ productId: "mcp-a", publishedCount: 0, groupKeys: ["mcp-family"] });

    await expect(
      mcp.callTool({ tenantId, actor: agent }, "reviews_syndication_token_rotate", {
        channel: "tiktok_shop",
      }),
    ).rejects.toMatchObject({ code: "actor_not_allowed" });
    const rotated = (await mcp.callTool(
      { tenantId, actor: lead },
      "reviews_syndication_token_rotate",
      {
        channel: "tiktok_shop",
      },
    )) as { token: string };
    expect((await call(`/v1/feeds/tiktok_shop/${rotated.token}`)).status).toBe(200);

    const legacy = (await mcp.callTool({ tenantId, actor: lead }, "reviews_import_csv", {
      source: "okendo",
      csv: "reviewid,productid,body,rating,datecreated,status\nmcp-1,mcp-a,Nice,5,2026-11-01T00:00:00Z,approved",
    })) as { source: string };
    expect(legacy.source).toBe("import_okendo");
    const batch = (await mcp.callTool({ tenantId, actor: lead }, "reviews_import_batch", {
      format: "powerreviews_xml",
      payload:
        "<reviews><review><review_id>mcp-x</review_id><page_id>mcp-b</page_id><rating>2</rating><comments>Thin pages</comments><created_date>2026-11-02T00:00:00Z</created_date></review></reviews>",
    })) as { source: string; counts: { created: number } };
    expect(batch).toMatchObject({ source: "import_powerreviews", counts: { created: 1 } });
    await expect(
      mcp.callTool({ tenantId, actor: lead }, "reviews_import_csv", { format: "csv", payload: "" }),
    ).rejects.toMatchObject({ code: "invalid_command" });

    const viaHttp = await call("/v1/mcp", {
      as: "agent",
      tenant: tenantId,
      body: { tool: "reviews_syndication_token_rotate", arguments: { channel: "google_v2_4" } },
    });
    expect(viaHttp.status).toBe(403);
  });

  it("[5.3] authenticates SES feedback by HMAC signature or verifier hook and fails closed otherwise", async () => {
    const { id: tenantId } = await w.tenant("ses-auth.example.com");
    const secret = "ses-relay-secret-32bytes-for-test";
    const payload = JSON.stringify({
      eventType: "Delivery",
      mail: { messageId: "ses-msg-1", destination: ["buyer@example.com"] },
      delivery: { recipients: ["buyer@example.com"], timestamp: "2026-12-01T00:00:00.000Z" },
    });
    const appWith = (
      webhooks: NonNullable<Parameters<typeof createReviewsAppHandler>[0]["webhooks"]>,
    ) =>
      createReviewsAppHandler({
        pool: w.pool,
        clock: w.clock,
        core: w.core,
        cro: services.cro,
        requests: services.requests,
        collection: services.collection,
        feed: services.feed,
        mcp,
        authenticateAdmin: testAuth,
        resolveCheckoutTenant: async () => null,
        webhooks,
      });
    const post = (
      handler: (r: Request) => Promise<Response>,
      headers: Record<string, string> = {},
    ) =>
      handler(
        new Request("https://reviews.example.com/v1/webhooks/mail/ses", {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: payload,
        }),
      );
    const resolveMailWorkspaceId = async () => tenantId;

    const open = await post(appWith({ resolveMailWorkspaceId }));
    expect(open.status).toBe(401);

    const signed = appWith({ resolveMailWorkspaceId, sesWebhookSecret: secret });
    const nowSec = Math.floor(w.clock.now().getTime() / 1000);
    const signedAt = (timestampSec: number) =>
      sesHeaders(signSesFeedback(secret, payload, timestampSec), String(timestampSec));
    const untimestamped = `v1=${createHmac("sha256", secret).update(payload).digest("hex")}`;
    for (const headers of [
      {},
      sesHeaders(signSesFeedback("wrong-secret", payload, nowSec), String(nowSec)),
      { "x-archway-ses-signature": signSesFeedback(secret, payload, nowSec) },
      sesHeaders(signSesFeedback(secret, payload, nowSec), "soon"),
      sesHeaders(signSesFeedback(secret, payload, nowSec), `0${nowSec}`),
      signedAt(nowSec - 301),
      signedAt(nowSec + 301),
      sesHeaders(untimestamped, String(nowSec)),
    ]) {
      expect((await post(signed, headers)).status).toBe(401);
    }
    const good = await post(signed, signedAt(nowSec));
    expect(good.status).toBe(200);
    expect(await good.json()).toEqual({ ok: true, kind: "delivery" });
    expect((await post(signed, signedAt(nowSec - 300))).status).toBe(200);
    expect((await post(signed, signedAt(nowSec + 300))).status).toBe(200);

    const seen: string[] = [];
    const hooked = appWith({
      resolveMailWorkspaceId,
      verifySesFeedback: async (_req, raw) => {
        const text = Buffer.from(raw).toString("utf8");
        seen.push(text);
        return text.includes("ses-msg-1");
      },
    });
    expect((await post(hooked)).status).toBe(200);
    expect(seen).toEqual([payload]);
    const rejecting = appWith({ resolveMailWorkspaceId, verifySesFeedback: async () => false });
    expect((await post(rejecting)).status).toBe(401);
  });
});

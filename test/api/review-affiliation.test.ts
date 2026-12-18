import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import type { AdminAuthContext } from "../../src/api/admin-profile.ts";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createShopAppSyncService } from "../../src/service/shop-app-sync.ts";
import { createSyndicationFeedService } from "../../src/service/syndication-feed.ts";
import { agent, createWorld, lead, reviewInput, type World } from "../support/world.ts";

const PRODUCT_ID = "778899";

describe("POST /v1/admin/reviews/:reviewId/affiliation", () => {
  let w: World;
  let tenant: { id: string; publicKey: string };
  let actor: AdminAuthContext["actor"] = lead;
  let admin: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    w = await createWorld();
    tenant = await w.tenant();
    admin = createAdminModerationHandler({
      core: w.core,
      requests: { healthCard: () => Promise.reject(new Error("not used")) },
      authenticate: async () => ({ tenantId: tenant.id, actor }),
    });
  });
  afterAll(async () => {
    await w.close();
  });

  function setAffiliation(
    reviewId: string,
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
  ) {
    return admin(
      new Request(`https://reviews.example/v1/admin/reviews/${reviewId}/affiliation`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    );
  }

  async function review(tag: string, publish = true) {
    const { reviewId } = await w.core.submitReview(
      tenant.id,
      reviewInput({
        subject: { kind: "product", productId: PRODUCT_ID },
        author: { customerId: `cust-${tag}`, displayName: `Buyer ${tag}` },
        order: { orderId: `order-${tag}`, lineItemId: `li-${tag}` },
      }),
    );
    if (publish) await w.decide(tenant.id, reviewId, { action: "publish" }, lead, `pub-${tag}`);
    return reviewId;
  }

  async function changes(reviewId: string) {
    const { rows } = await w.pool.query(
      `select affiliation_before::text as before, affiliation_after::text as after, reason,
         actor_id as "actorId", actor_role as "actorRole", command_id as "commandId"
       from review_affiliation_change where review_id = $1 order by at, command_id`,
      [reviewId],
    );
    return rows;
  }

  async function settleOutbox() {
    const open = await w.core.outbox(tenant.id, { open: true });
    await w.core.markOutboxDone(
      tenant.id,
      open.map((job) => job.id),
    );
  }

  it("refuses an agent with 403 and changes nothing", async () => {
    const reviewId = await review("agent");
    actor = agent;
    const response = await setAffiliation(reviewId, {
      affiliation: "employee",
      reason: "Works in our warehouse",
      commandId: "aff-agent",
    });
    actor = lead;
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "actor_not_allowed" });
    expect(await changes(reviewId)).toEqual([]);
    await expect(
      w.core.setReviewAffiliation(tenant.id, reviewId, {
        affiliation: "employee",
        reason: "Works in our warehouse",
        actor: agent,
        commandId: "aff-agent-core",
      }),
    ).rejects.toMatchObject({ code: "actor_not_allowed" });
  });

  it("labels a published review on the public read, the syndication feed and the Shop App sync at once", async () => {
    const reviewId = await review("insider");
    await settleOutbox();

    const response = await setAffiliation(
      reviewId,
      { affiliation: "employee", reason: "  Store manager at our flagship shop  " },
      { "idempotency-key": "aff-insider" },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ reviewId, affiliation: "employee" });

    expect(await changes(reviewId)).toEqual([
      {
        before: "none",
        after: "employee",
        reason: "Store manager at our flagship shop",
        actorId: lead.id,
        actorRole: lead.role,
        commandId: "aff-insider",
      },
    ]);
    const jobs = (await w.core.outbox(tenant.id, { open: true })).filter(
      (job) => job.reviewId === reviewId,
    );
    expect(jobs.map((job) => job.kind).toSorted()).toEqual([
      "purge_cdn",
      "revalidate_storefront",
      "rewrite_widget_metafield",
      "sync_rating",
    ]);
    expect(jobs.every((job) => job.cause === "publish_revision")).toBe(true);

    const publicRead = createPublicReadHandler({ pool: w.pool });
    const shown = await publicRead(
      new Request(`https://reviews.example/v1/${tenant.publicKey}/reviews/${reviewId}`),
    );
    expect(await shown.json()).toMatchObject({
      review: { insiderLabel: "Employee of this brand" },
    });

    const feed = createSyndicationFeedService({ pool: w.pool, clock: w.clock });
    const records = [];
    for await (const record of feed.streamPublishedReviews(tenant.id, "retail_syndication")) {
      records.push(record);
    }
    expect(records.find((record) => record.reviewId === reviewId)).toMatchObject({
      insiderLabel: "Reviewer is an employee of the brand",
    });

    const metafields: string[] = [];
    const shopApp = createShopAppSyncService({
      pool: w.pool,
      clock: w.clock,
      importer: createImportService({
        pool: w.pool,
        clock: w.clock,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
        core: w.core,
        resolveProductId: ({ productId }) => productId,
      }),
      resolveShopSession: async () => ({
        graphqlEndpoint: "https://shop.myshopify.com/admin/api/{version}/graphql.json",
        accessToken: "shpat_test_token",
      }),
      fetchImpl: async (_url, init) => {
        metafields.push(String(init?.body));
        return Response.json({ data: { metafieldsSet: { metafields: [], userErrors: [] } } });
      },
    });
    await shopApp.syncProductReviewsToShopApp(tenant.id, PRODUCT_ID);
    expect(metafields.join()).toContain("Reviewer is an employee of the brand");
  });

  it("is idempotent per command and per affiliation, and refuses a reused command id", async () => {
    const reviewId = await review("idem");
    const other = await review("idem-other");
    const body = { affiliation: "affiliated", reason: "Paid brand ambassador", commandId: "aff-1" };
    expect((await setAffiliation(reviewId, body)).status).toBe(200);
    await settleOutbox();

    expect(await (await setAffiliation(reviewId, body)).json()).toEqual({
      reviewId,
      affiliation: "affiliated",
    });
    expect(
      (await setAffiliation(reviewId, { ...body, commandId: "aff-2", reason: "Same again" }))
        .status,
    ).toBe(200);
    expect(await changes(reviewId)).toHaveLength(1);
    expect(await w.core.outbox(tenant.id, { open: true })).toEqual([]);

    for (const conflict of [
      setAffiliation(reviewId, { ...body, affiliation: "none" }),
      setAffiliation(other, body),
    ]) {
      const response = await conflict;
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "command_conflict" });
    }

    expect(
      (await setAffiliation(reviewId, { ...body, affiliation: "none", commandId: "aff-3" })).status,
    ).toBe(200);
    expect((await changes(reviewId)).map((change) => change.after)).toEqual(["affiliated", "none"]);
  });

  it("records a pending review without queueing invalidation, and validates its input", async () => {
    const reviewId = await review("pending", false);
    expect(
      (
        await setAffiliation(reviewId, {
          affiliation: "employee",
          reason: "Founder's sibling",
          commandId: "aff-pending",
        })
      ).status,
    ).toBe(200);
    expect(await changes(reviewId)).toHaveLength(1);
    expect(
      (await w.core.outbox(tenant.id, { open: true })).filter((job) => job.reviewId === reviewId),
    ).toEqual([]);

    for (const invalid of [
      { affiliation: "owner", reason: "x", commandId: "bad-1" },
      { affiliation: "employee", reason: "   ", commandId: "bad-2" },
      { affiliation: "employee", reason: "r".repeat(501), commandId: "bad-3" },
      { affiliation: "employee", reason: "No command id" },
      { affiliation: "employee", reason: "Blank command id", commandId: " " },
    ]) {
      expect((await setAffiliation(reviewId, invalid)).status).toBe(400);
    }
    expect(
      (
        await setAffiliation("00000000-0000-4000-8000-00000000dead", {
          affiliation: "employee",
          reason: "Missing review",
          commandId: "bad-4",
        })
      ).status,
    ).toBe(404);
  });

  it("refuses an erased review and scrubs the recorded reason when the erasure is finalized", async () => {
    const reviewId = await review("erased");
    const body = { affiliation: "employee", reason: "Jo Bloggs is our head of sales" };
    expect((await setAffiliation(reviewId, { ...body, commandId: "aff-erase-1" })).status).toBe(
      200,
    );
    await w.core.eraseReview(tenant.id, reviewId);
    const refused = await setAffiliation(reviewId, {
      ...body,
      affiliation: "none",
      commandId: "aff-erase-2",
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "illegal_transition" });

    await settleOutbox();
    await w.core.finalizeErasure(tenant.id, reviewId);
    expect((await changes(reviewId)).map((change) => change.reason)).toEqual(["[erased]"]);
  });
});

import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import type { AdminAuthContext } from "../../src/api/admin-profile.ts";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { googleV24Exporter } from "../../src/domain/syndication-feed.ts";
import { createGoogleFeedService } from "../../src/service/google-feed.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createRatingSyncService } from "../../src/service/rating-sync.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { createShopAppSyncService } from "../../src/service/shop-app-sync.ts";
import { createSyndicationFeedService } from "../../src/service/syndication-feed.ts";
import { agent, createWorld, lead, reviewInput, type World } from "../support/world.ts";

const PRODUCT_ID = "778899";
const k1 = new Uint8Array(32).fill(7);
const k2 = new Uint8Array(32).fill(9);
const EMPLOYEE_LABEL = "Reviewer is an employee of the brand";

describe("POST /v1/admin/reviews/:reviewId/affiliation", () => {
  let w: World;
  let tenant: { id: string; publicKey: string };
  let actor: AdminAuthContext["actor"] = lead;
  let upperCaseTenant = false;
  let admin: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    w = await createWorld();
    tenant = await w.liveTenant();
    admin = createAdminModerationHandler({
      core: w.core,
      requests: { healthCard: () => Promise.reject(new Error("not used")) },
      authenticate: async () => ({
        tenantId: upperCaseTenant ? tenant.id.toUpperCase() : tenant.id,
        actor,
      }),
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
         actor_id as "actorId", actor_role as "actorRole", command_id_hash as "commandIdHash"
       from review_affiliation_change where review_id = $1
       order by at, affiliation_after::text`,
      [reviewId],
    );
    return rows;
  }

  async function affiliationOf(reviewId: string) {
    const { rows } = await w.pool.query<{ affiliation: string }>(
      "select affiliation::text as affiliation from review where id = $1",
      [reviewId],
    );
    return rows[0]?.affiliation;
  }

  function recordingShopApp() {
    const metafields: string[] = [];
    const shopApp = createShopAppSyncService({
      pool: w.pool,
      clock: w.clock,
      importer: createImportService({
        pool: w.pool,
        clock: w.clock,
        keyring: derivedKeyring({ k1 }, "k1"),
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
    return { shopApp, metafields };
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
        commandIdHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    ]);
    const stored = await w.pool.query<{ row: string }>(
      `select c::text as row from review_affiliation_change c where review_id = $1
       union all
       select c::text from review_affiliation_command c where review_id = $1`,
      [reviewId],
    );
    expect(stored.rows).toHaveLength(2);
    expect(stored.rows.map(({ row }) => row).join()).not.toContain("aff-insider");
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

    const { shopApp, metafields } = recordingShopApp();
    await shopApp.syncProductReviewsToShopApp(tenant.id, PRODUCT_ID);
    expect(metafields.join()).toContain(EMPLOYEE_LABEL);
  });

  it("syncs the disclosure to Shop App when the worker drains the outbox", async () => {
    const reviewId = await review("outbox-sync");
    await settleOutbox();
    const { shopApp, metafields } = recordingShopApp();
    const ratingSync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      onProductSynced: async (tenantId, productId) => {
        await shopApp.syncProductReviewsToShopApp(tenantId, productId);
      },
    });
    await ratingSync.drainOutbox(tenant.id);
    expect(metafields).toEqual([]);

    await w.core.setReviewAffiliation(tenant.id, reviewId, {
      affiliation: "employee",
      reason: "Works the returns desk",
      actor: lead,
      commandId: "aff-outbox-sync",
    });
    await ratingSync.drainOutbox(tenant.id);
    expect(metafields).toHaveLength(1);
    expect(metafields[0]).toContain(EMPLOYEE_LABEL);
    expect(
      (await w.core.outbox(tenant.id, { open: true })).filter(
        (job) => job.kind === "rewrite_widget_metafield",
      ),
    ).toEqual([]);
  });

  it("carries the disclosure in the Google Product Reviews feed and the v2.4 exporter", async () => {
    const reviewId = await review("google");
    const plain = await review("google-plain");
    await w.core.setReviewAffiliation(tenant.id, reviewId, {
      affiliation: "employee",
      reason: "Runs our social accounts",
      actor: lead,
      commandId: "aff-google",
    });
    const disclosed = new RegExp(
      `<review_id>${reviewId}</review_id>[\\s\\S]*?<content>\\[Disclosure: ${EMPLOYEE_LABEL}\\] `,
    );
    const undisclosed = new RegExp(`<review_id>${plain}</review_id>[\\s\\S]*?<content>(?!\\[)`);

    const googleFeed = createGoogleFeedService({ pool: w.pool, clock: w.clock, core: w.core });
    const { token } = await googleFeed.rotateToken(tenant.id);
    const xml = await googleFeed.generateFeedForToken(token);
    expect(xml).toMatch(disclosed);
    expect(xml).toMatch(undisclosed);

    const feed = createSyndicationFeedService({ pool: w.pool, clock: w.clock });
    const records = [];
    for await (const record of feed.streamPublishedReviews(tenant.id, "google_v2_4")) {
      records.push(record);
    }
    const exported = googleV24Exporter.render({ publisherName: "Shop", reviews: records });
    expect(exported).toMatch(disclosed);
    expect(exported).toMatch(undisclosed);
    expect(
      googleV24Exporter.render({
        publisherName: "Shop",
        reviews: records.map((record) => ({ ...record, insiderLabel: "<b>&</b>" })),
      }),
    ).toContain("<content>[Disclosure: &lt;b&gt;&amp;&lt;/b&gt;] ");
  });

  it("replays a no-op command after a later change without re-applying it", async () => {
    const reviewId = await review("noop-replay");
    const first = { affiliation: "none", reason: "Checked, no connection", commandId: "cmd-A" };
    expect((await setAffiliation(reviewId, first)).status).toBe(200);
    expect(await changes(reviewId)).toEqual([]);
    expect(
      (
        await setAffiliation(reviewId, {
          affiliation: "employee",
          reason: "Joined the company",
          commandId: "cmd-B",
        })
      ).status,
    ).toBe(200);

    const retried = await setAffiliation(reviewId, first);
    expect(retried.status).toBe(200);
    expect(await retried.json()).toEqual({ reviewId, affiliation: "none" });
    expect(await affiliationOf(reviewId)).toBe("employee");
    expect((await changes(reviewId)).map((change) => change.after)).toEqual(["employee"]);

    const reused = await setAffiliation(reviewId, { ...first, affiliation: "affiliated" });
    expect(reused.status).toBe(409);
    expect(await reused.json()).toEqual({ error: "command_conflict" });
    expect(await affiliationOf(reviewId)).toBe("employee");
  });

  it("replays a no-op command sent again under an upper-case tenant id", async () => {
    const reviewId = await review("noop-upper");
    const first = { affiliation: "none", reason: "Checked, no connection", commandId: "cmd-up-A" };
    expect((await setAffiliation(reviewId, first)).status).toBe(200);
    expect(
      (
        await setAffiliation(reviewId, {
          affiliation: "employee",
          reason: "Joined the company",
          commandId: "cmd-up-B",
        })
      ).status,
    ).toBe(200);

    upperCaseTenant = true;
    const retried = await setAffiliation(reviewId, first).finally(() => {
      upperCaseTenant = false;
    });
    expect(retried.status).toBe(200);
    expect(await retried.json()).toEqual({ reviewId, affiliation: "none" });
    expect(await affiliationOf(reviewId)).toBe("employee");
    expect((await changes(reviewId)).map((change) => change.after)).toEqual(["employee"]);
    const receipts = await w.pool.query(
      "select 1 from review_affiliation_command where review_id = $1",
      [reviewId],
    );
    expect(receipts.rowCount).toBe(2);
  });

  it("recognizes a recorded command after the tenant key rotates", async () => {
    const reviewId = await review("rotation");
    const input = {
      affiliation: "affiliated",
      reason: "Brand ambassador",
      actor: lead,
      commandId: "cmd-rotate",
    } as const;
    await w.core.setReviewAffiliation(tenant.id, reviewId, input);
    const rotated = createReviewCore({
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1, k2 }, "k2"),
    });
    await rotated.setReviewAffiliation(tenant.id, reviewId, {
      ...input,
      affiliation: "none",
      commandId: "cmd-after-rotation",
    });

    expect(await rotated.setReviewAffiliation(tenant.id, reviewId, input)).toEqual({
      reviewId,
      affiliation: "affiliated",
    });
    expect(await affiliationOf(reviewId)).toBe("none");
    await expect(
      rotated.setReviewAffiliation(tenant.id, reviewId, { ...input, affiliation: "employee" }),
    ).rejects.toMatchObject({ code: "command_conflict" });
    const hashes = (await changes(reviewId)).map((change) => change.commandIdHash);
    expect(new Set(hashes).size).toBe(2);
  });

  it("answers 400, not 500, to a NUL in the reason or the command id", async () => {
    const reviewId = await review("nul");
    for (const invalid of [
      { affiliation: "employee", reason: "Works\0here", commandId: "nul-1" },
      { affiliation: "employee", reason: "Works here", commandId: "nul\0-2" },
    ]) {
      expect((await setAffiliation(reviewId, invalid)).status).toBe(400);
    }
    expect(await changes(reviewId)).toEqual([]);
    expect(await affiliationOf(reviewId)).toBe("none");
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

  it("lets reviews_app append and scrub on erasure, and refuses every other rewrite of the affiliation record", async () => {
    const reviewId = await review("app-role");
    await w.pool.query(`
      do $$
      begin
        if not exists (select 1 from pg_roles where rolname = 'reviews_app') then
          create role reviews_app nologin nosuperuser nocreatedb nocreaterole nobypassrls;
        end if;
      exception when duplicate_object or unique_violation then null;
      end $$;`);
    await w.pool.query(
      readFileSync(new URL("../../scripts/grant-app-role.sql", import.meta.url), "utf8"),
    );
    const restricted = new pg.Pool({
      connectionString: w.pool.options.connectionString,
      options: "-c role=reviews_app",
      max: 2,
    });
    try {
      const core = createReviewCore({
        pool: restricted,
        clock: w.clock,
        keyring: derivedKeyring({ k1 }, "k1"),
      });
      await core.setReviewAffiliation(tenant.id, reviewId, {
        affiliation: "employee",
        reason: "Jo Bloggs is our head of sales",
        actor: lead,
        commandId: "aff-app-role",
      });

      const client = await restricted.connect();
      try {
        const { rows } = await client.query("select current_user::text as role");
        expect(rows).toEqual([{ role: "reviews_app" }]);
        await client.query("begin");
        await client.query("select set_config('app.workspace_id', $1, true)", [tenant.id]);
        for (const [statement, code] of [
          ["update review_affiliation_change set reason = 'rewritten'", "55000"],
          ["update review_affiliation_change set reason = '[erased]'", "55000"],
          ["delete from review_affiliation_change", "42501"],
          ["truncate review_affiliation_change", "42501"],
          ["update review_affiliation_command set affiliation = 'none'", "42501"],
          ["delete from review_affiliation_command", "42501"],
          ["truncate review_affiliation_command", "42501"],
        ] as const) {
          await client.query("savepoint s");
          await expect(client.query(statement), statement).rejects.toMatchObject({ code });
          await client.query("rollback to savepoint s");
        }
        await client.query("rollback");
      } finally {
        client.release();
      }

      await core.eraseReview(tenant.id, reviewId);
      for (const statement of [
        "update review_affiliation_change set actor_id = 'someone-else'",
        "delete from review_affiliation_change",
        "truncate review_affiliation_change",
        "update review_affiliation_command set affiliation = 'none'",
        "delete from review_affiliation_command",
        "truncate review_affiliation_command",
      ]) {
        const owner = await w.pool.connect();
        try {
          await owner.query("begin");
          await owner.query("select set_config('reviews.erasing', 'on', true)");
          await expect(owner.query(statement), statement).rejects.toMatchObject({ code: "55000" });
          await owner.query("rollback");
        } finally {
          owner.release();
        }
      }

      await settleOutbox();
      await core.finalizeErasure(tenant.id, reviewId);
      expect((await changes(reviewId)).map((change) => change.reason)).toEqual(["[erased]"]);
    } finally {
      await restricted.end();
    }
  });
});

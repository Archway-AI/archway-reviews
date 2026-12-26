import { randomUUID } from "node:crypto";
import { CaptureMailProvider } from "@archwayai/sender-port";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCollectionHandler } from "../../src/api/collection.ts";
import { createProductGroupsHandler } from "../../src/api/product-groups.ts";
import { createPublicQaAndAiHandler } from "../../src/api/qa-and-ai.ts";
import { mintCollectionLinkToken } from "../../src/domain/collection-link.ts";
import { DEFAULT_INCENTIVE_DISCLOSURE_TEXT } from "../../src/domain/incentives.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import {
  createIncentiveService,
  createMemoryCouponProvider,
} from "../../src/service/incentives.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import { createPublicReads, PUBLIC_KEY_CACHE_TTL_MS } from "../../src/service/public-reads.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createReplyService } from "../../src/service/replies.ts";
import { createRequestService, type OrderCreatedInput } from "../../src/service/requests.ts";
import {
  createBillingService,
  createMemoryBillingProvider,
  createOutboundWebhookService,
} from "../../src/service/webhooks-and-billing.ts";
import { findActiveTenantByPublicKey } from "../../src/store/tenants.ts";
import { createWorld, lead, MINUTE, moderator, reviewInput, type World } from "../support/world.ts";

const LIFECYCLES = ["uninstalled", "redaction requested"] as const;
type Lifecycle = (typeof LIFECYCLES)[number];

const TENANT_INACTIVE = { code: "illegal_transition", detail: { reason: "tenant_inactive" } };

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

async function count(pool: pg.Pool, sql: string, params: readonly unknown[]): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(sql, [...params]);
  return rows[0]?.n ?? 0;
}

async function waitForLockWaiter(pool: pg.Pool): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt++) {
    const waiting = await count(
      pool,
      `select count(*)::int as n from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`,
      [],
    );
    if (waiting > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("no backend ever waited on a lock");
}

function track(promise: Promise<unknown>): { readonly settled: () => boolean } {
  let settled = false;
  promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  return { settled: () => settled };
}

function orderInput(
  orderId: string,
  overrides: Partial<OrderCreatedInput> = {},
): OrderCreatedInput {
  return {
    orderId,
    customerId: `cust-${orderId}`,
    email: `${orderId}@example.com`,
    displayName: "Pat",
    hasMarketingConsent: true,
    isTestOrder: false,
    items: [{ lineItemId: `li-${orderId}`, productId: "prod-1", title: "Mug", imageUrl: null }],
    ...overrides,
  };
}

function onsiteReview(publicKey: string): Request {
  return new Request(`https://reviews.example.com/v1/${publicKey}/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.7" },
    body: JSON.stringify({ productId: "prod-1", rating: 5, body: "Lovely mug, keeps heat." }),
  });
}

function publicQuestion(publicKey: string): Request {
  return new Request(
    `https://reviews.example.com/v1/public/${publicKey}/products/prod-1/questions`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.7" },
      body: JSON.stringify({ body: "Is it dishwasher safe?", authorDisplayName: "Ana" }),
    },
  );
}

function publicRead(publicKey: string, productId: string, view: string): Request {
  return new Request(
    `https://reviews.example.com/v1/public/${publicKey}/products/${productId}/${view}`,
  );
}

function webhookEvent(eventId: string) {
  return { eventId, topic: "review.published", payload: { reviewId: eventId, rating: 5 } };
}

const SUBMIT_INPUT = { productId: "prod-1", rating: 5, body: "Exactly as pictured." };

const incentiveProgram = {
  enabled: true,
  rewardType: "percentage_off",
  rewardValue: 10,
  currencyCode: null,
  minOrderCents: null,
  codePrefix: "THANKS",
  expiresInDays: 14,
  requireMedia: false,
  disclosureText: DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
} as const;

describe("Tenant lifecycle hardening on public and write paths", () => {
  let w: World;
  let qa: ReturnType<typeof createQaAndAiService>;
  let replies: ReturnType<typeof createReplyService>;
  let requests: ReturnType<typeof createRequestService>;
  let collection: ReturnType<typeof createCollectionService>;
  let groups: ReturnType<typeof createProductGroupService>;
  let hooks: ReturnType<typeof createOutboundWebhookService>;
  let billing: ReturnType<typeof createBillingService>;
  let collectionHandler: (request: Request) => Promise<Response>;
  let qaHandler: (request: Request) => Promise<Response>;
  let groupsHandler: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    w = await createWorld();
    qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock });
    requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: new CaptureMailProvider(),
      senderHmacSecret: "lifecycle-sender-secret-32bytes!",
      appBaseUrl: "https://reviews.example.com",
    });
    replies = createReplyService({ pool: w.pool, clock: w.clock, sender: requests.sender });
    collection = createCollectionService({ pool: w.pool, clock: w.clock, keyring, core: w.core });
    groups = createProductGroupService({ pool: w.pool, clock: w.clock });
    hooks = createOutboundWebhookService({
      pool: w.pool,
      keyring,
      clock: w.clock,
      resolveHostIps: async () => ["93.184.216.34"],
      transportImpl: async () => ({ status: 200 }),
    });
    billing = createBillingService({
      pool: w.pool,
      clock: w.clock,
      provider: createMemoryBillingProvider(),
    });
    collectionHandler = createCollectionHandler({
      collection,
      requests,
      qaAndAi: qa,
      publicRateLimitPerMinute: 1000,
    });
    qaHandler = createPublicQaAndAiHandler({
      pool: w.pool,
      qaAndAi: qa,
      clock: w.clock,
      publicRateLimitPerMinute: 1000,
    });
    groupsHandler = createProductGroupsHandler({
      pool: w.pool,
      productGroups: groups,
      authenticate: async () => null,
    });
  });
  afterAll(() => w.close());

  async function deactivate(tenantId: string, lifecycle: Lifecycle): Promise<void> {
    const column = lifecycle === "uninstalled" ? "uninstalled_at" : "redact_requested_at";
    await w.pool.query(`update tenant set ${column} = $2 where id = $1`, [tenantId, w.clock.now()]);
  }

  const reviewCount = (tenantId: string) =>
    count(w.pool, "select count(*)::int as n from review where tenant_id = $1", [tenantId]);

  async function publishedReview(tenantId: string, productId = "prod-1"): Promise<string> {
    w.clock.advance(MINUTE);
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId },
        order: { orderId: `order-${randomUUID()}`, lineItemId: "li-1" },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${reviewId}`);
    return reviewId;
  }

  async function liveOrderLink(tenantId: string, orderId: string): Promise<string> {
    const input = orderInput(orderId);
    await requests.recordOrderCreated(tenantId, input);
    return mintCollectionLinkToken(
      keyring,
      {
        tenantId,
        requestId: randomUUID(),
        orderId,
        boundIdentity: { customerId: input.customerId ?? null, emailHmac: null },
      },
      Math.floor(w.clock.now().getTime() / 1000),
    );
  }
  const orderReviews = (tenantId: string, orderId: string) =>
    count(w.pool, "select count(*)::int as n from review where tenant_id = $1 and order_id = $2", [
      tenantId,
      orderId,
    ]);

  async function sharedSetup() {
    const owner = await w.tenant();
    const target = await w.tenant();
    await publishedReview(owner.id, "owner-prod");
    await publishedReview(owner.id, "owner-prod-xl");
    await publishedReview(target.id, "target-prod");
    await groups.upsertGroup(owner.id, {
      groupKey: "hero",
      scope: "sister_storefront",
      title: "Hero",
    });
    await groups.addMembers(owner.id, "hero", [
      { productId: "owner-prod" },
      { productId: "owner-prod-xl" },
    ]);
    const share = await groups.grantShare(owner.id, {
      groupKey: "hero",
      targetTenantId: target.id,
      targetProductId: "target-prod",
    });
    await groups.acceptShare(target.id, share.id);
    return { owner, target };
  }

  describe("findActiveTenantByPublicKey", () => {
    it("returns an active tenant and nothing for an uninstalled, redaction-requested or redacted one", async () => {
      const active = await w.tenant();
      expect(await findActiveTenantByPublicKey(w.pool, active.publicKey)).toMatchObject({
        id: active.id,
        publicKey: active.publicKey,
      });
      for (const column of ["uninstalled_at", "redact_requested_at", "redacted_at"]) {
        const tenant = await w.tenant();
        expect(await findActiveTenantByPublicKey(w.pool, tenant.publicKey)).toMatchObject({
          id: tenant.id,
        });
        await w.pool.query(`update tenant set ${column} = $2 where id = $1`, [
          tenant.id,
          w.clock.now(),
        ]);
        expect(await findActiveTenantByPublicKey(w.pool, tenant.publicKey)).toBeUndefined();
      }
    });
  });

  describe("public routes answer not found for an inactive tenant and write nothing", () => {
    it("serves every public route for an active tenant", async () => {
      const { id, publicKey } = await w.tenant();
      expect((await collectionHandler(onsiteReview(publicKey))).status).toBe(201);
      expect(
        await collection.submitOnsite(publicKey, {
          productId: "prod-1",
          rating: 4,
          body: "Second mug review here.",
        }),
      ).toMatchObject({ reviewId: expect.any(String) });
      expect(await reviewCount(id)).toBe(2);
      expect((await qaHandler(publicQuestion(publicKey))).status).toBe(201);
      for (const view of ["qa", "attributes"]) {
        expect((await qaHandler(publicRead(publicKey, "prod-1", view))).status).toBe(200);
      }
      for (const view of ["group-rollup", "group-reviews"]) {
        expect((await groupsHandler(publicRead(publicKey, "prod-1", view))).status).toBe(200);
      }
    });

    it.each(LIFECYCLES)("refuses a tenant that is %s", async (lifecycle) => {
      const { id, publicKey } = await w.tenant();
      await deactivate(id, lifecycle);

      await expect(
        collection.submitOnsite(publicKey, {
          productId: "prod-1",
          rating: 5,
          body: "Lovely mug, keeps heat.",
        }),
      ).rejects.toMatchObject({ code: "not_found" });
      const onsiteRes = await collectionHandler(onsiteReview(publicKey));
      expect(onsiteRes.status).toBe(404);
      expect(await reviewCount(id)).toBe(0);

      expect((await qaHandler(publicQuestion(publicKey))).status).toBe(404);
      for (const view of ["qa", "attributes", "summary-ai"]) {
        expect((await qaHandler(publicRead(publicKey, "prod-1", view))).status).toBe(404);
      }
      expect(
        await count(
          w.pool,
          "select count(*)::int as n from product_question where tenant_id = $1",
          [id],
        ),
      ).toBe(0);

      for (const view of ["group-rollup", "group-reviews"]) {
        expect((await groupsHandler(publicRead(publicKey, "prod-1", view))).status).toBe(404);
      }
    });
  });

  describe("createPublicReads.tenantForKey", () => {
    it("serves a cached tenant inside the default 60 s TTL and stops once it passes", async () => {
      expect(PUBLIC_KEY_CACHE_TTL_MS).toBe(60_000);
      const { id, publicKey } = await w.tenant();
      let now = 1_000_000;
      const reads = createPublicReads(w.pool, { now: () => now });
      expect(await reads.tenantForKey(publicKey)).toBe(id);
      await deactivate(id, "uninstalled");
      now += 59_999;
      expect(await reads.tenantForKey(publicKey)).toBe(id);
      now += 1;
      expect(await reads.tenantForKey(publicKey)).toBeNull();
    });

    it("re-reads the tenant on every call when cacheTtlMs is 0", async () => {
      const { id, publicKey } = await w.tenant();
      const reads = createPublicReads(w.pool, { cacheTtlMs: 0, now: () => 0 });
      expect(await reads.tenantForKey(publicKey)).toBe(id);
      await deactivate(id, "uninstalled");
      expect(await reads.tenantForKey(publicKey)).toBeNull();
    });
  });

  describe("write paths refuse an inactive tenant with tenant_inactive", () => {
    it.each(LIFECYCLES)("core.submitReview, for a tenant that is %s", async (lifecycle) => {
      const { id } = await w.tenant();
      await w.core.submitReview(id, reviewInput());
      await deactivate(id, lifecycle);
      await expect(
        w.core.submitReview(id, reviewInput({ order: { orderId: "o-2", lineItemId: "li-2" } })),
      ).rejects.toMatchObject(TENANT_INACTIVE);
      expect(await reviewCount(id)).toBe(1);
    });

    it.each(LIFECYCLES)("core.submitRevision, for a tenant that is %s", async (lifecycle) => {
      const { id } = await w.tenant();
      const reviewId = await publishedReview(id);
      expect(
        await w.core.submitRevision(id, reviewId, { body: "Edited once already.", rating: 3 }),
      ).toMatchObject({ revision: 2 });
      await deactivate(id, lifecycle);
      await expect(
        w.core.submitRevision(id, reviewId, { body: "Edited after the end.", rating: 1 }),
      ).rejects.toMatchObject(TENANT_INACTIVE);
      expect(
        await count(w.pool, "select count(*)::int as n from review_revision where review_id = $1", [
          reviewId,
        ]),
      ).toBe(2);
    });

    it.each(LIFECYCLES)(
      "qaAndAi.submitQuestion and answerQuestion, for a tenant that is %s",
      async (lifecycle) => {
        const { id } = await w.tenant();
        const asked = await qa.submitQuestion(id, {
          productId: "prod-1",
          body: "Does it fit a cup holder?",
        });
        await qa.moderateQuestion(id, asked.id, "published", lead);
        expect(
          await qa.answerQuestion(
            id,
            asked.id,
            { authorKind: "merchant", body: "Yes." },
            moderator,
          ),
        ).toMatchObject({ body: "Yes." });
        await deactivate(id, lifecycle);

        await expect(
          qa.submitQuestion(id, { productId: "prod-1", body: "Is it dishwasher safe?" }),
        ).rejects.toMatchObject(TENANT_INACTIVE);
        await expect(
          qa.answerQuestion(
            id,
            asked.id,
            { authorKind: "merchant", body: "Still yes." },
            moderator,
          ),
        ).rejects.toMatchObject(TENANT_INACTIVE);
        expect(
          await count(
            w.pool,
            "select count(*)::int as n from product_question where tenant_id = $1",
            [id],
          ),
        ).toBe(1);
        expect(
          await count(
            w.pool,
            "select count(*)::int as n from product_answer where tenant_id = $1",
            [id],
          ),
        ).toBe(1);
      },
    );

    it.each(LIFECYCLES)("replies.postReply, for a tenant that is %s", async (lifecycle) => {
      const { id } = await w.tenant();
      const reviewId = await publishedReview(id);
      const reply = { body: "Thanks for the review!", shownOnSite: true, emailed: false };
      expect(await replies.postReply(id, reviewId, reply, moderator)).toMatchObject({
        reviewId,
        body: reply.body,
      });
      await deactivate(id, lifecycle);
      await expect(replies.postReply(id, reviewId, reply, moderator)).rejects.toMatchObject(
        TENANT_INACTIVE,
      );
      expect(
        await count(w.pool, "select count(*)::int as n from reply where tenant_id = $1", [id]),
      ).toBe(1);
    });

    it.each(LIFECYCLES)(
      "requests.recordOrderCreated, for a tenant that is %s",
      async (lifecycle) => {
        const { id } = await w.tenant();
        await requests.recordOrderCreated(id, orderInput("ord-live"));
        await deactivate(id, lifecycle);
        await expect(requests.recordOrderCreated(id, orderInput("ord-late"))).rejects.toMatchObject(
          TENANT_INACTIVE,
        );
        const { rows } = await w.pool.query<{ orderId: string }>(
          `select order_id as "orderId" from review_request_order where tenant_id = $1`,
          [id],
        );
        expect(rows).toEqual([{ orderId: "ord-live" }]);
      },
    );

    it.each(LIFECYCLES)("incentives.issueForReview, for a tenant that is %s", async (lifecycle) => {
      const { id } = await w.tenant();
      const provider = createMemoryCouponProvider();
      const incentives = createIncentiveService({
        pool: w.pool,
        clock: w.clock,
        couponProvider: provider,
      });
      await incentives.upsertProgram(id, incentiveProgram, lead);
      const first = await w.core.submitReview(id, reviewInput());
      const second = await w.core.submitReview(
        id,
        reviewInput({ order: { orderId: "order-2", lineItemId: "li-2" } }),
      );
      expect(await incentives.issueForReview(id, first.reviewId)).toMatchObject({
        issued: true,
        alreadyIssued: false,
      });
      await deactivate(id, lifecycle);
      await expect(incentives.issueForReview(id, second.reviewId)).rejects.toMatchObject(
        TENANT_INACTIVE,
      );
      expect(provider.issued).toHaveLength(1);
      expect(
        await count(
          w.pool,
          "select count(*)::int as n from incentive_issuance where tenant_id = $1",
          [id],
        ),
      ).toBe(1);
    });

    it.each(LIFECYCLES)(
      "outboundWebhooks.enqueueEvent, for a tenant that is %s",
      async (lifecycle) => {
        const { id } = await w.tenant();
        await billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "ACTIVE" });
        await hooks.createEndpoint(
          id,
          { url: "https://hooks.example.com/archway", topics: ["review.published"] },
          lead,
        );
        expect(await hooks.enqueueEvent(id, webhookEvent("e-live"))).toEqual({ enqueued: 1 });
        await deactivate(id, lifecycle);
        await expect(hooks.enqueueEvent(id, webhookEvent("e-late"))).rejects.toMatchObject(
          TENANT_INACTIVE,
        );
        expect(
          await count(
            w.pool,
            "select count(*)::int as n from outbound_webhook_delivery where tenant_id = $1",
            [id],
          ),
        ).toBe(1);
      },
    );
  });

  describe("the tenant check serializes against redaction", () => {
    it("makes a concurrent submitReview wait for the redaction commit and then refuse it", async () => {
      const { id } = await w.tenant();
      const holder = await w.pool.connect();
      try {
        await holder.query("begin");
        await holder.query("select 1 from tenant where id = $1 for update", [id]);
        await holder.query("update tenant set redact_requested_at = $2 where id = $1", [
          id,
          w.clock.now(),
        ]);
        const submit = w.core.submitReview(id, reviewInput());
        const submitState = track(submit);
        await waitForLockWaiter(w.pool);
        expect(submitState.settled()).toBe(false);
        await holder.query("commit");
        await expect(submit).rejects.toMatchObject(TENANT_INACTIVE);
      } finally {
        await holder.query("rollback").catch(() => {});
        holder.release();
      }
      expect(await reviewCount(id)).toBe(0);
    });
  });

  describe("submitByToken against a customers/redact revoke", () => {
    it("waits on an uncommitted revoke and then refuses with not_found", async () => {
      const { id } = await w.tenant();
      const token = await liveOrderLink(id, "ord-race");
      const holder = await w.pool.connect();
      try {
        await holder.query("begin");
        await holder.query(
          `update review_request_order set revoked_at = $3, updated_at = $3
           where tenant_id = $1 and order_id = $2`,
          [id, "ord-race", w.clock.now()],
        );
        const submit = collection.submitByToken(token, SUBMIT_INPUT);
        const submitState = track(submit);
        await waitForLockWaiter(w.pool);
        expect(submitState.settled()).toBe(false);
        await holder.query("commit");
        await expect(submit).rejects.toMatchObject({ code: "not_found" });
      } finally {
        await holder.query("rollback").catch(() => {});
        holder.release();
      }
      expect(await orderReviews(id, "ord-race")).toBe(0);
    });

    it("lets a following customers/redact find and erase a submit that committed first", async () => {
      const { id } = await w.tenant();
      const token = await liveOrderLink(id, "ord-first");
      const { reviewId, created } = await collection.submitByToken(token, SUBMIT_INPUT);
      expect(created).toBe(true);

      const targets = await requests.recoverRedactionTargets(id, "cust-ord-first");
      expect(targets.orderIds).toEqual(["ord-first"]);
      expect(await w.core.eraseReviewsForOrders(id, targets.orderIds)).toEqual([reviewId]);
      const { rows } = await w.pool.query<{ state: string }>(
        "select state from review where id = $1",
        [reviewId],
      );
      expect(rows).toEqual([{ state: "erased" }]);
      await expect(collection.submitByToken(token, SUBMIT_INPUT)).rejects.toMatchObject({
        code: "not_found",
      });
    });
  });

  describe("shared product groups stop feeding from an inactive owner", () => {
    it("feeds an active owner's shared reviews into the target product", async () => {
      const { owner, target } = await sharedSetup();
      expect(await groups.rollup(target.id, "target-prod")).toMatchObject({
        publishedCount: 3,
        includesCrossStoreShares: true,
      });
      const items = await groups.sharedReviews(target.id, "target-prod");
      expect(items.filter((i) => i.isCrossStoreShare).map((i) => i.sourceTenantId)).toEqual([
        owner.id,
        owner.id,
      ]);
      const res = await groupsHandler(publicRead(target.publicKey, "target-prod", "group-reviews"));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { reviews: unknown[] };
      expect(body.reviews).toHaveLength(3);
    });

    it.each(LIFECYCLES)("drops the shared reviews of an owner that is %s", async (lifecycle) => {
      const { owner, target } = await sharedSetup();
      await deactivate(owner.id, lifecycle);
      expect(await groups.rollup(target.id, "target-prod")).toMatchObject({
        publishedCount: 1,
        includesCrossStoreShares: false,
      });
      const items = await groups.sharedReviews(target.id, "target-prod");
      expect(items).toHaveLength(1);
      expect(items.some((i) => i.isCrossStoreShare)).toBe(false);
      const res = await groupsHandler(publicRead(target.publicKey, "target-prod", "group-reviews"));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { reviews: unknown[] };
      expect(body.reviews).toHaveLength(1);
    });
  });

  describe("collection routes answer 400 for a malformed percent sequence", () => {
    const routes: readonly (readonly [string, string])[] = [
      ["GET", "/v1/collect/%E0%A4%A"],
      ["GET", "/v1/collect/%"],
      ["POST", "/v1/collect/%/submit"],
      ["POST", "/v1/collect/%E0%A4%A/submit"],
      ["POST", "/v1/collect/token/questions/%/answers"],
      ["POST", "/v1/collect/%/questions/q-1/answers"],
      ["POST", "/v1/collect/%/reviews/r-1/media"],
      ["POST", "/v1/collect/token/reviews/%/media"],
      ["POST", "/v1/collect/%/media?reviewId=r-1"],
      ["POST", "/v1/unsubscribe/%"],
      ["POST", "/v1/unsubscribe/%E0%A4%A"],
      ["POST", "/v1/%/reviews"],
      ["POST", "/v1/%E0%A4%A/reviews"],
    ];

    it.each(routes)("%s %s", async (method, path) => {
      const res = await collectionHandler(
        new Request(`https://reviews.example.com${path}`, {
          method,
          ...(method === "POST"
            ? {
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ productId: "prod-1", rating: 5, body: "Fine product." }),
              }
            : {}),
        }),
      );
      expect(res.status).toBe(400);
    });
  });

  describe("signed collection submission rejects a malformed productId", () => {
    it.each([["prod\0-1"], ["prod\n1"], [""], ["p".repeat(129)]])(
      "%j answers 400",
      async (productId) => {
        const { id } = await w.tenant();
        const token = await liveOrderLink(id, "order-bad-product");
        const res = await collectionHandler(
          new Request(`https://reviews.example.com/v1/collect/${token}/submit`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ productId, rating: 5, body: "Fine product." }),
          }),
        );
        expect(res.status).toBe(400);
        expect(await orderReviews(id, "order-bad-product")).toBe(0);
      },
    );
  });
});

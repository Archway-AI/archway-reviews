import { randomBytes, randomUUID } from "node:crypto";
import { CaptureMailProvider, type MailProviderSendPayload } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveEntitlements } from "../../src/domain/billing.ts";
import { invitationOffer } from "../../src/domain/incentives.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { DEFAULT_PUBLISH_POLICY, MAX_DEADLINE_DAYS } from "../../src/domain/policy.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createImportService } from "../../src/service/importers.ts";
import {
  createIncentiveService,
  createMemoryCouponProvider,
} from "../../src/service/incentives.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { createShopifyFlowActionService } from "../../src/service/shopify-flow-actions.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createTestDb, reviewsAppPool, type TestDb } from "../support/db.ts";
import { DAY, lead, reviewInput, TestClock } from "../support/world.ts";

/** Trips the profanity check, so the review waits instead of passing. */
const FLAGGED = "This mug is shit.";
const CLEAN = "This mug holds tea.";
const secret32 = () => randomBytes(32).toString("base64");

const PROGRAM = {
  enabled: true,
  rewardType: "percentage_off",
  rewardValue: 10,
  codePrefix: "THANKS",
  expiresInDays: 30,
  requireMedia: false,
  disclosureText:
    "Reviewer received a thank-you coupon after submitting an honest review (equal reward for all ratings).",
} as const;

class BodyCapture extends CaptureMailProvider {
  readonly payloads: MailProviderSendPayload[] = [];
  override async sendRaw(payload: MailProviderSendPayload) {
    this.payloads.push(payload);
    return super.sendRaw(payload);
  }
}

describe("a thank-you coupon needs a review that passed the checks, once per order", () => {
  let db: TestDb;
  const clock = new TestClock();
  const capture = new BodyCapture();
  const coupons = createMemoryCouponProvider();
  /** `lost`: it makes the code, and its answer never arrives. Like a real one, it makes a code once. */
  const provider = { down: false, lost: false, made: new Set<string>() };
  let app: ReturnType<typeof composeReviewsApp>;

  beforeAll(async () => {
    db = await createTestDb();
    app = composeReviewsApp(
      db.pool,
      parseRuntimeConfig({
        DATABASE_URL: "postgresql://localhost/reviews",
        APP_BASE_URL: "https://reviews.example.org",
        KEYRING_JSON: JSON.stringify({ k1: Buffer.alloc(32, 7).toString("base64") }),
        KEYRING_PRIMARY_KEY_ID: "k1",
        CHECKOUT_SIGNING_SECRET: secret32(),
        SENDER_HMAC_SECRET: secret32(),
      }),
      clock,
      {
        mailProvider: capture,
        couponProvider: {
          name: "memory",
          async createSingleUseCoupon(input) {
            if (provider.down) throw new Error("provider down");
            if (provider.made.has(input.code)) throw new Error("code taken");
            provider.made.add(input.code);
            if (provider.lost) throw new Error("answer lost");
            return coupons.createSingleUseCoupon(input);
          },
        },
      },
    );
  });
  afterAll(() => db.drop());

  /** A shop with one delivered order of two products, and the buyer's emailed review link. */
  async function shop(
    options: { host?: "shopify" | "commerce"; enabled?: boolean; autoPublishClean?: boolean } = {},
  ) {
    const n = randomUUID();
    const email = `buyer-${n}@example.com`;
    const { id: tenantId } = await app.core.createTenant({
      host: options.host ?? "shopify",
      shopKey: options.host === "commerce" ? `${n}.example.org` : `${n}.myshopify.com`,
    });
    await app.billing.recordSubscriptionUpdate(tenantId, { planTier: "growth", status: "active" });
    const proposal = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      requestPolicy: {
        enabled: true,
        delayBasis: "delivered",
        delayDays: 7,
        fallbackDays: 14,
        reminders: 0,
        reminderDelayDays: 7,
        dedupWindowDays: 7,
        consentMode: "subscribed_only",
        excludedProductIds: [],
        senderName: "Mug Store",
        senderDomain: "mail.mug-store.example.com",
        postalAddress: "100 Main St, Austin, TX 78701",
        senderAdapter: "capture",
      },
    };
    await app.core.applyProfile(
      tenantId,
      proposal,
      await app.core.planProfile(tenantId, proposal),
      lead,
    );
    const program = (enabled: boolean) =>
      app.incentives.upsertProgram(tenantId, { ...PROGRAM, enabled }, lead);
    await program(options.enabled ?? true);
    if (options.autoPublishClean) {
      await app.core.publishPolicy(
        tenantId,
        { ...DEFAULT_PUBLISH_POLICY, auto_publish_clean: true },
        lead,
      );
    }
    await app.requests.recordOrderCreated(tenantId, {
      orderId: "1001",
      customerId: `cust-${n}`,
      email,
      displayName: "Buyer",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [
        { lineItemId: "li-1", productId: "prod-1", title: "Mug", imageUrl: null },
        { lineItemId: "li-2", productId: "prod-2", title: "Jug", imageUrl: null },
      ],
    });
    await app.requests.handleFulfillmentDelivered(tenantId, "1001");
    clock.advance(7 * DAY);
    await app.requests.processDueJobs("w");
    const mail = capture.payloads.find((p) => p.toEmail === email)!;
    const token = /\/v1\/collect\/([^"?]+)"/.exec(mail.html)![1]!;

    /** The buyer's form: a second send for the same product edits the review. */
    const send = async (body: string, rating = 4, productId = "prod-1") =>
      (await app.collection.submitByToken(token, { productId, rating, body })).reviewId;
    const work = () => app.incentiveAutomation.processDueJobs("w");
    const issued = () => coupons.issued.filter((c) => c.tenantId === tenantId).length;
    const publish = (reviewId: string, revision = 1) =>
      app.core.decide(tenantId, reviewId, { action: "publish", revision }, lead, randomUUID());
    const refuse = (action: "reject" | "unpublish") => (reviewId: string) =>
      app.core.decide(
        tenantId,
        reviewId,
        { action, revision: 1, reason: "unrelated", evidence: { kind: "span", quote: "mug" } },
        lead,
        randomUUID(),
      );
    const reject = refuse("reject");
    const hide = refuse("unpublish");
    const issue = (reviewId: string) => app.incentives.issueForReview(tenantId, reviewId);
    return {
      tenantId,
      email,
      customerId: `cust-${n}`,
      program,
      send,
      work,
      issued,
      publish,
      reject,
      hide,
      issue,
    };
  }

  it.each([1, 5])(
    "holds a flagged %i-star review's coupon until a person publishes it",
    async (rating) => {
      const s = await shop();
      const reviewId = await s.send(FLAGGED, rating);
      await s.work();
      expect(await s.issue(reviewId)).toEqual({ issued: false, reason: "checks_not_passed" });
      expect(s.issued()).toBe(0);

      await s.publish(reviewId);
      // Hiding it again takes nothing back.
      await s.hide(reviewId);
      await s.work();
      expect(s.issued()).toBe(1);
      expect(capture.payloads.filter((p) => p.toEmail === s.email)).toHaveLength(2);
    },
  );

  it("issues a flagged review's coupon when the deadline publishes it", async () => {
    const s = await shop();
    await s.send(FLAGGED);
    await s.work();
    expect(s.issued()).toBe(0);

    clock.advance((MAX_DEADLINE_DAYS + 1) * DAY);
    expect(await app.core.sweepDeadlines(s.tenantId)).toHaveLength(1);
    await s.work();
    expect(s.issued()).toBe(1);
  });

  it.each([false, true])(
    "issues it once the buyer makes a flagged text clean (auto publish %s)",
    async (autoPublishClean) => {
      const s = await shop({ autoPublishClean });
      await s.send(FLAGGED);
      await s.work();
      await s.send("Still a shit mug.");
      await s.work();
      expect(s.issued()).toBe(0);

      await s.send(CLEAN);
      await s.work();
      expect(s.issued()).toBe(1);
    },
  );

  it.each([1, 5])(
    "keeps the coupon of a clean %i-star review that the shop rejects",
    async (rating) => {
      const s = await shop();
      const reviewId = await s.send(CLEAN, rating);
      await s.reject(reviewId);
      await s.work();
      expect(s.issued()).toBe(1);
    },
  );

  it.each([1, 5])("gives nothing for a flagged %i-star review the shop rejects", async (rating) => {
    const s = await shop();
    const reviewId = await s.send(FLAGGED, rating);
    await s.reject(reviewId);
    await s.work();
    expect(await s.issue(reviewId)).toEqual({ issued: false, reason: "checks_not_passed" });
    expect(s.issued()).toBe(0);
  });

  it("gives one coupon for an order, however it is asked for", async () => {
    const s = await shop();
    const first = await s.send(CLEAN);
    await s.work();
    const second = await s.send("The jug pours well.", 5, "prod-2");
    await s.work();
    expect(s.issued()).toBe(1);

    const refused = { issued: false, reason: "order_already_rewarded" };
    expect(await s.issue(second)).toEqual(refused);
    const flow = createShopifyFlowActionService({
      pool: db.pool,
      clock,
      keyring: app.keyring,
      senderHmacSecret: "flow-action-sender-hmac-secret-32-bytes",
      requests: app.requests,
      incentives: app.incentives,
      qaAndAi: app.qaAndAi,
      log: () => {},
    });
    expect(
      await flow.run(s.tenantId, "issue-review-incentive", { review_id: second }),
    ).toMatchObject({ status: "completed", result: refused });
    expect(await s.issue(first)).toMatchObject({ issued: true, alreadyIssued: true });

    await db.pool.query("update incentive_issuance set state = 'revoked' where review_id = $1", [
      first,
    ]);
    expect(await s.issue(second)).toEqual(refused);
    expect(s.issued()).toBe(1);
  });

  it.each(["shopify", "commerce"] as const)(
    "preserves one reward for an active %s order after individual erasure",
    async (host) => {
      const s = await shop({ host });
      const other = await shop({ host });
      const pool = await reviewsAppPool(db.pool);
      try {
        const core = createReviewCore({ pool, clock, keyring: app.keyring });
        const memory = createMemoryCouponProvider();
        const service = createIncentiveService({ pool, clock, couponProvider: memory });
        const first = await s.send(CLEAN, 1);
        const second = await s.send("The jug pours well.", 5, "prod-2");
        const unawarded = await other.send(FLAGGED, 5);
        const sameNumber = await other.send("The jug pours well.", 1, "prod-2");
        expect(await service.issueForReview(s.tenantId, first)).toMatchObject({ issued: true });
        await core.eraseReview(s.tenantId, first);
        const drain = async (tenantId: string) => {
          const open = await core.outbox(tenantId, { open: true });
          await core.markOutboxDone(
            tenantId,
            open.map((job) => job.id),
          );
        };
        await drain(s.tenantId);
        await core.finalizeErasure(s.tenantId, first);
        const { rows } = await withTenantTransaction(pool, s.tenantId, (tx) =>
          tx.query(
            `select r.order_id,r.author_customer_id,r.author_email_hmac,i.coupon_code,i.revocation_pending,
          o.review_reward_consumed,o.cancelled_at,o.revoked_at
         from review r join incentive_issuance i on i.tenant_id=r.tenant_id and i.review_id=r.id
         join review_request_order o on o.tenant_id=r.tenant_id and o.order_id='1001'
         where r.tenant_id=$1 and r.id=$2`,
            [s.tenantId, first],
          ),
        );
        expect(rows).toEqual([
          {
            order_id: null,
            author_customer_id: null,
            author_email_hmac: null,
            coupon_code: null,
            revocation_pending: true,
            review_reward_consumed: true,
            cancelled_at: null,
            revoked_at: null,
          },
        ]);
        const refused = { issued: false, reason: "order_already_rewarded" };
        expect(await service.issueForReview(s.tenantId, second)).toEqual(refused);
        expect(await service.retryPendingRevocations(s.tenantId)).toBe(1);
        expect(await service.issueForReview(s.tenantId, second)).toEqual(refused);
        // Erasing an unrewarded review leaves the same number in the other store eligible.
        await core.eraseReview(other.tenantId, unawarded);
        await drain(other.tenantId);
        await core.finalizeErasure(other.tenantId, unawarded);
        expect(await service.issueForReview(other.tenantId, sameNumber)).toMatchObject({
          issued: true,
        });
        expect(memory.issued.map((x) => x.tenantId)).toEqual([s.tenantId, other.tenantId]);
        expect(memory.revoked).toEqual([{ tenantId: s.tenantId, externalDiscountId: "memory:1" }]);
        await s.work();
        expect(s.issued()).toBe(0);
        expect(capture.payloads.filter((p) => p.toEmail === s.email)).toHaveLength(1);

        await db.pool.query(
          "update tenant set uninstalled_at=now(),redact_requested_at=now() where id=$1",
          [s.tenantId],
        );
        await core.processTenantRedaction(s.tenantId, {
          deleteHostGrant: async () => true,
          drainCacheInvalidations: () => drain(s.tenantId),
        });
        const remaining = await db.pool.query(
          "select tenant_id from review_request_order where tenant_id in ($1,$2)",
          [s.tenantId, other.tenantId],
        );
        expect(remaining.rows).toEqual([{ tenant_id: other.tenantId }]);
      } finally {
        await pool.end();
      }
    },
  );

  it.each(["shopify", "commerce"] as const)(
    "keeps an erased %s order reward when the host order has not arrived",
    async (host) => {
      const s = await shop({ host });
      const other = await shop({ host });
      const pool = await reviewsAppPool(db.pool);
      try {
        const core = createReviewCore({ pool, clock, keyring: app.keyring });
        const memory = createMemoryCouponProvider();
        const service = createIncentiveService({
          pool,
          clock,
          keyring: app.keyring,
          couponProvider: memory,
        });
        const submit = async (tenantId: string, sku: string, orderId: string | null) =>
          (
            await core.submitReview(
              tenantId,
              reviewInput({
                order: orderId === null ? {} : { orderId, lineItemId: sku },
                subject: { kind: "product", productId: sku },
                content: {
                  rating: sku === "mug" ? 1 : 5,
                  body: "The " + sku + " arrived in good condition.",
                },
              }),
            )
          ).reviewId;
        const first = await submit(s.tenantId, "mug", "historical");
        const second = await submit(s.tenantId, "jug", "historical");
        const issue = (reviewId: string) => service.issueForReview(s.tenantId, reviewId);
        expect(await issue(first)).toMatchObject({ issued: true });
        await core.eraseReview(s.tenantId, first);
        const drain = async () => {
          const open = await core.outbox(s.tenantId, { open: true });
          await core.markOutboxDone(
            s.tenantId,
            open.map((job) => job.id),
          );
        };
        await drain();
        await core.finalizeErasure(s.tenantId, first);
        const refused = { issued: false, reason: "order_already_rewarded" };
        expect(await issue(second)).toEqual(refused);
        expect(await service.retryPendingRevocations(s.tenantId)).toBe(1);
        expect(await issue(second)).toEqual(refused);
        expect(await issue(await submit(s.tenantId, "cup", "historical"))).toEqual(refused);
        expect(memory.issued).toHaveLength(1);

        // A late order import must not replace the earlier, unlinked claim.
        await app.requests.recordOrderCreated(s.tenantId, {
          orderId: "historical",
          customerId: "cust-1",
          email: "sam@example.com",
          displayName: "Sam",
          hasMarketingConsent: false,
          isTestOrder: false,
          items: [{ lineItemId: "jug", productId: "jug", title: "Jug", imageUrl: null }],
        });
        expect(await s.issue(second)).toEqual(refused);
        const markers = (tenantId: string) =>
          withTenantTransaction(
            pool,
            tenantId,
            async (tx) =>
              (
                await tx.query(
                  "select key_id,octet_length(order_hmac) as bytes from review_erased_order_reward",
                )
              ).rows,
          );
        expect(await markers(s.tenantId)).toEqual([{ key_id: "k1", bytes: 32 }]);
        expect(await markers(other.tenantId)).toEqual([]);
        const attempted = await withTenantTransaction(pool, s.tenantId, (tx) =>
          tx.query("delete from review_erased_order_key where tenant_id=$1", [s.tenantId]),
        );
        expect(attempted.rowCount).toBe(0);
        const foreign = await submit(other.tenantId, "cup", "historical");
        expect(await service.issueForReview(other.tenantId, foreign)).toMatchObject({
          issued: true,
        });
        // Retired keys are still needed when a late order or sibling arrives.
        const k2 = new Uint8Array(32).fill(17);
        const rotated = createIncentiveService({
          pool,
          clock,
          couponProvider: memory,
          keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7), k2 }, "k2"),
        });
        const missing = createIncentiveService({
          pool,
          clock,
          couponProvider: memory,
          keyring: derivedKeyring({ k2 }, "k2"),
        });
        expect(await rotated.issueForReview(s.tenantId, second)).toEqual(refused);
        const unrelated = await submit(s.tenantId, "unrelated", "another-order");
        for (const worker of [
          missing,
          createIncentiveService({ pool, clock, couponProvider: memory }),
        ]) {
          expect(await worker.issueForReview(s.tenantId, unrelated)).toEqual({
            issued: false,
            reason: "order_inactive",
          });
        }
        expect(await rotated.issueForReview(s.tenantId, unrelated)).toMatchObject({ issued: true });
        for (const sku of ["plate", "bowl"]) {
          const reviewId = await submit(s.tenantId, sku, null);
          expect(await issue(reviewId)).toMatchObject({ issued: true, alreadyIssued: false });
          expect(await issue(reviewId)).toMatchObject({ issued: true, alreadyIssued: true });
        }
        await db.pool.query(
          "update tenant set uninstalled_at=now(),redact_requested_at=now() where id=$1",
          [s.tenantId],
        );
        await core.processTenantRedaction(s.tenantId, {
          deleteHostGrant: async () => true,
          drainCacheInvalidations: drain,
        });
        expect(await markers(s.tenantId)).toEqual([]);
        const keys = await db.pool.query(
          "select key_id from review_erased_order_key where tenant_id=$1",
          [s.tenantId],
        );
        expect(keys.rows).toEqual([]);
      } finally {
        await pool.end();
      }
    },
  );

  it("counts a coupon that is still being made", async () => {
    const s = await shop();
    const first = await s.send(CLEAN);
    const second = await s.send("The jug pours well.", 5, "prod-2");
    provider.down = true;
    await expect(s.issue(first)).rejects.toThrow("provider down");
    provider.down = false;

    expect(await s.issue(second)).toEqual({ issued: false, reason: "order_already_rewarded" });
    expect(await s.issue(first)).toMatchObject({ issued: true, alreadyIssued: false });
    expect(s.issued()).toBe(1);
  });

  it.each([
    ["was down", "down"],
    ["made the code but its answer was lost", "lost"],
  ] as const)(
    "never renews an expired reservation when the provider %s for the first review",
    async (_, failure) => {
      const s = await shop();
      provider[failure] = true;
      const first = await s.send(CLEAN);
      await s.work();
      provider[failure] = false;
      expect(s.issued()).toBe(0);

      const reservation = async () =>
        (
          await db.pool.query(
            "select coupon_code,issued_at,expires_at,state,emailed_at from incentive_issuance where tenant_id=$1 and review_id=$2",
            [s.tenantId, first],
          )
        ).rows[0];
      const before = await reservation();
      expect(before).toMatchObject({ state: "pending", emailed_at: null });
      clock.advance(31 * DAY);
      const second = await s.send("The jug pours well.", 5, "prod-2");
      await s.work();
      clock.advance(60_000);
      await s.work();

      await expect(s.issue(first)).rejects.toMatchObject({ detail: { reason: "coupon_expired" } });
      expect(await s.issue(second)).toEqual({ issued: false, reason: "order_already_rewarded" });
      expect(await reservation()).toEqual(before);
      expect(s.issued()).toBe(0);
      expect(capture.payloads.filter((p) => p.toEmail === s.email)).toHaveLength(1);
    },
  );

  it("recovers one unfinished order reward within its original lifetime without changing its code", async () => {
    const s = await shop();
    const first = await s.send(CLEAN);
    provider.down = true;
    try {
      await s.work();
    } finally {
      provider.down = false;
    }
    const {
      rows: [reserved],
    } = await db.pool.query(
      "select coupon_code,issued_at,expires_at from incentive_issuance where tenant_id=$1 and review_id=$2",
      [s.tenantId, first],
    );
    const second = await s.send("The jug pours well.", 5, "prod-2");
    await s.work();
    const scheduled = await db.pool.query(
      "select idempotency_key from workflow_runs where workspace_id=$1 and idempotency_key=$2",
      [s.tenantId, `incentive:${first}:order:${second}`],
    );
    expect(scheduled.rowCount).toBe(1);
    clock.advance(60_000);
    await s.work();
    await s.work();
    expect(await s.issue(first)).toMatchObject({
      issued: true,
      alreadyIssued: true,
      issuance: {
        couponCode: reserved.coupon_code,
        issuedAt: reserved.issued_at,
        expiresAt: reserved.expires_at,
      },
    });
    expect(s.issued()).toBe(1);
    const mail = capture.payloads.filter((p) => p.toEmail === s.email);
    expect(mail).toHaveLength(2);
    expect(mail[1]!.text).toContain(reserved.coupon_code);
  });

  it.each([false, true])(
    "rechecks a held reservation on publication without renewing it (expired=%s)",
    async (expired) => {
      const s = await shop();
      const id = await s.send(CLEAN);
      let checks = 0;
      const guard = createIncentiveService({
        pool: db.pool,
        clock,
        couponProvider: coupons,
        getEntitlements: async () =>
          resolveEntitlements({
            planTier: "growth",
            status: ++checks === 1 ? "active" : "cancelled",
          }),
      });
      await expect(guard.issueForReview(s.tenantId, id)).rejects.toMatchObject({
        code: "actor_not_allowed",
      });
      const {
        rows: [reserved],
      } = await db.pool.query(
        "select coupon_code,expires_at,unresolved_creates::int as calls from incentive_issuance where tenant_id=$1 and review_id=$2",
        [s.tenantId, id],
      );
      expect(reserved.calls).toBe(0);
      expect(await s.send(FLAGGED)).toBe(id);
      await s.work();
      expect(s.issued()).toBe(0);
      clock.advance(expired ? 31 * DAY : DAY);
      await s.publish(id, 2);
      await s.work();
      await s.work();
      expect(s.issued()).toBe(expired ? 0 : 1);
      expect(capture.payloads.filter((p) => p.toEmail === s.email)).toHaveLength(expired ? 1 : 2);
      if (!expired)
        expect(await s.issue(id)).toMatchObject({
          issued: true,
          alreadyIssued: true,
          issuance: { couponCode: reserved.coupon_code, expiresAt: reserved.expires_at },
        });
      else
        await expect(s.issue(id)).rejects.toMatchObject({ detail: { reason: "coupon_expired" } });
    },
  );

  it("finishes only the older of two coupons that an order was left with", async () => {
    const s = await shop();
    const first = await s.send(CLEAN);
    // Model two legacy reservations without detaching either signed offer from its order.
    const { reviewId: second } = await app.core.submitReview(
      s.tenantId,
      reviewInput({
        order: { orderId: "historical", lineItemId: "li-2" },
        subject: { kind: "product", productId: "prod-2" },
        content: { rating: 5, body: "The jug pours well." },
      }),
    );
    const ids = [first, second];
    provider.down = true;
    await expect(s.issue(first)).rejects.toThrow("provider down");
    clock.advance(1000);
    await expect(s.issue(second)).rejects.toThrow("provider down");
    await db.pool.query("update review set order_id='1001' where tenant_id=$1 and id=$2", [
      s.tenantId,
      second,
    ]);
    provider.down = false;

    expect(await s.issue(ids[1]!)).toEqual({ issued: false, reason: "order_already_rewarded" });
    expect(await s.issue(ids[0]!)).toMatchObject({ issued: true, alreadyIssued: false });
    expect(await s.issue(ids[1]!)).toEqual({ issued: false, reason: "order_already_rewarded" });
    expect(s.issued()).toBe(1);
  });

  it("keeps one coupon when two servers retry the same old reservation at once", async () => {
    const s = await shop();
    const reviewId = await s.send(CLEAN);
    provider.down = true;
    await expect(s.issue(reviewId)).rejects.toThrow("provider down");
    provider.down = false;
    clock.advance(60_000);

    const revoked: string[] = [];
    let waiting = 0;
    let open!: () => void;
    const both = new Promise<void>((resolve) => (open = resolve));
    const server = () =>
      createIncentiveService({
        pool: db.pool,
        clock,
        couponProvider: {
          name: "memory",
          async createSingleUseCoupon({ code }) {
            if (++waiting === 2) open();
            await both;
            return { externalDiscountId: `discount-${code}` };
          },
          async revokeCoupon({ externalDiscountId }) {
            revoked.push(externalDiscountId);
          },
        },
      });
    const results = await Promise.all(
      [server(), server()].map((one) => one.issueForReview(s.tenantId, reviewId)),
    );
    const kept = results.map((r) => (r.issued ? r.issuance : null));
    expect(kept[0]!.externalDiscountId).toBe(`discount-${kept[0]!.couponCode}`);
    expect(kept[1]!.couponCode).toBe(kept[0]!.couponCode);
    // Both workers used the same reservation. Revoking either receipt would revoke the winner.
    expect(revoked).toEqual([]);
    const { rows } = await db.pool.query(
      "select unresolved_creates::int as calls, coupon_code from incentive_issuance where tenant_id=$1 and review_id=$2",
      [s.tenantId, reviewId],
    );
    expect(rows).toEqual([{ calls: 1, coupon_code: kept[0]!.couponCode }]);
  });

  it("gives one coupon when two reviews of an order ask at the same time", async () => {
    for (let round = 0; round < 2; round++) {
      const s = await shop();
      const ids = [await s.send(CLEAN), await s.send("The jug pours well.", 5, "prod-2")];
      const results = await Promise.all(ids.map((id) => s.issue(id)));
      expect(results.map((r) => r.issued).toSorted()).toEqual([false, true]);
      expect(s.issued()).toBe(1);
    }
  });

  it.each([1, 5])(
    "marks every review of the order as written for a reward, a %i-star one without a coupon too",
    async (rating) => {
      const s = await shop({ autoPublishClean: true });
      const rewarded = await s.send(CLEAN);
      await s.work();
      const other = await s.send("The jug pours well.", rating, "prod-2");
      const refreshes = async () => {
        const { rows } = await db.pool.query(
          "select 1 from outbox where review_id = $1 and cause = 'publish_revision'",
          [other],
        );
        return rows.length;
      };
      const before = await refreshes();
      await s.work();

      const { rows } = await db.pool.query<{ id: string; incentive: unknown }>(
        "select id, incentive from review where tenant_id = $1",
        [s.tenantId],
      );
      const disclosed = {
        kind: "coupon",
        disclosed: true,
        offerRef: invitationOffer(await app.incentives.getProgram(s.tenantId)).ref,
      };
      expect(new Map(rows.map((row) => [row.id, row.incentive]))).toEqual(
        new Map([
          [rewarded, disclosed],
          [other, disclosed],
        ]),
      );
      expect(s.issued()).toBe(1);

      // The site learns it once, however often the reward is asked for.
      const after = await refreshes();
      // A signed invitation disclosed both reviews before either coupon job ran.
      expect(after).toBe(before);
      await s.issue(other);
      expect(await refreshes()).toBe(after);
    },
  );

  it("refreshes a published legacy review only once when its order is already rewarded", async () => {
    const s = await shop();
    const first = await s.send(CLEAN);
    await s.work();
    expect(await s.issue(first)).toMatchObject({ issued: true, alreadyIssued: true });
    const { reviewId: second } = await app.core.submitReview(
      s.tenantId,
      reviewInput({
        order: { orderId: "1001", lineItemId: "li-2" },
        subject: { kind: "product", productId: "prod-2" },
        content: { rating: 1, body: "The jug pours poorly." },
      }),
    );
    await s.publish(second);
    const refreshes = async () =>
      (
        await db.pool.query(
          "select 1 from outbox where tenant_id=$1 and review_id=$2 and cause='publish_revision'",
          [s.tenantId, second],
        )
      ).rows.length;
    const before = await refreshes();
    expect(await s.issue(second)).toEqual({ issued: false, reason: "order_already_rewarded" });
    const after = await refreshes();
    expect(after).toBeGreaterThan(before);
    await s.issue(second);
    expect(await refreshes()).toBe(after);
    expect(s.issued()).toBe(1);
  });

  it("refuses a signed offer detached from its order", async () => {
    const s = await shop();
    const id = await s.send(CLEAN);
    await db.pool.query("update review set order_id=null where tenant_id=$1 and id=$2", [
      s.tenantId,
      id,
    ]);
    expect(await s.issue(id)).toEqual({ issued: false, reason: "order_inactive" });
    await s.work();
    expect(s.issued()).toBe(0);
  });

  it("still rewards each review that has no order", async () => {
    const s = await shop();
    const ids = [];
    for (const productId of ["p1", "p2"]) {
      const { reviewId } = await app.core.submitReview(
        s.tenantId,
        reviewInput({
          subject: { kind: "product", productId },
          order: {},
          content: { rating: 4, body: "Purchased " + productId + " from the store." },
        }),
      );
      ids.push(reviewId);
    }
    for (const id of ids) expect(await s.issue(id)).toMatchObject({ issued: true });
    expect(s.issued()).toBe(2);
  });

  it("sends nothing to past buyers when old reviews are published or published again", async () => {
    // Both came in while the shop offered no reward.
    const s = await shop({ enabled: false });
    const clean = await s.send(CLEAN);
    const flagged = await s.send(FLAGGED, 4, "prod-2");
    // Published before this rule existed: a core with no coupon trigger.
    await createReviewCore({ pool: db.pool, clock, keyring: app.keyring }).decide(
      s.tenantId,
      flagged,
      { action: "publish", revision: 1 },
      lead,
      randomUUID(),
    );
    await s.work();
    await s.program(true);

    await s.publish(clean);
    await s.work();
    expect(s.issued()).toBe(0);
    await s.send("A shit jug after all.", 4, "prod-2");
    await s.publish(flagged, 2);
    await s.work();
    expect(s.issued()).toBe(0);
  });

  it.each([
    ["shopify", true],
    ["shopify", false],
    ["commerce", true],
    ["commerce", false],
  ] as const)(
    "never retroactively rewards a historical %s review without an offer (submission queued=%s)",
    async (host, queued) => {
      const s = await shop({ host, enabled: false });
      const { reviewId } = await app.core.submitReview(
        s.tenantId,
        reviewInput({
          content: { body: FLAGGED, rating: 1 },
          order: { orderId: "1001", lineItemId: "li-1" },
          author: { customerId: s.customerId, email: s.email, displayName: "Buyer" },
          verification: { status: "verified_buyer", method: "signed_link" },
        }),
      );
      if (!queued) await s.work();
      const { rows } = await db.pool.query(
        "select incentive,app_verification_status,import_key from review where tenant_id=$1 and id=$2",
        [s.tenantId, reviewId],
      );
      expect(rows).toEqual([
        {
          incentive: { kind: "none", disclosed: false },
          app_verification_status: "verified_buyer",
          import_key: null,
        },
      ]);
      await s.program(true);
      await s.publish(reviewId);
      await s.work();
      expect({
        issued: s.issued(),
        messages: capture.payloads.filter((m) => m.toEmail === s.email).length,
      }).toEqual({ issued: 0, messages: 1 });
      // Jobs admitted by an earlier worker still need the original offer at execution.
      await app.incentiveAutomation.enqueue(s.tenantId, reviewId, "published");
      await app.incentiveAutomation.enqueue(s.tenantId, reviewId, "revised:2");
      await app.incentiveAutomation.enqueue(s.tenantId, reviewId, `order:${randomUUID()}`);
      await s.work();
      expect(s.issued()).toBe(0);
      expect(capture.payloads.filter((m) => m.toEmail === s.email)).toHaveLength(1);
    },
  );

  it("starts no coupon when an unverified flagged review is published", async () => {
    const s = await shop();
    const { reviewId } = await app.core.submitReview(
      s.tenantId,
      reviewInput({ content: { rating: 4, body: FLAGGED } }),
    );
    await s.publish(reviewId);
    await s.work();
    expect(s.issued()).toBe(0);
  });

  it("starts no coupon when an imported flagged review is published", async () => {
    const s = await shop();
    const importer = createImportService({
      pool: db.pool,
      clock,
      keyring: app.keyring,
      core: app.core,
      resolveProductId: () => "prod-1",
      verifyOrderMatch: async () => true,
    });
    await importer.importJudgemeCsv(
      s.tenantId,
      [
        "title,body,rating,review_date,reviewer_name,reviewer_email,product_id,curated",
        // Dated after the stored order's delivery, so that order verifies the buyer.
        `Old,${FLAGGED},2,${clock.now().toISOString().replace("T", " ").slice(0, 19)} UTC,Maya,${s.email},prod-1,pending`,
      ].join("\n"),
    );
    const { rows } = await db.pool.query<{ id: string; verified: boolean }>(
      `select id, app_verification_status = 'verified_buyer' as verified
       from review where tenant_id = $1`,
      [s.tenantId],
    );
    expect(rows.map((r) => r.verified)).toEqual([true]);

    await s.publish(rows[0]!.id);
    await s.work();
    expect(s.issued()).toBe(0);
  });
});

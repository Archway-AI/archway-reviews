import { randomBytes, randomUUID } from "node:crypto";
import { CaptureMailProvider, type MailProviderSendPayload } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import { createTestDb, type TestDb } from "../support/db.ts";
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
  async function shop(options: { enabled?: boolean; autoPublishClean?: boolean } = {}) {
    const n = randomUUID();
    const email = `buyer-${n}@example.com`;
    const { id: tenantId } = await app.core.createTenant({
      host: "shopify",
      shopKey: `${n}.myshopify.com`,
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
    const token = /\/v1\/collect\/([^"]+)"/.exec(mail.html)![1]!;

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
    return { tenantId, email, program, send, work, issued, publish, reject, hide, issue };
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
    "gives the order one valid coupon after the provider %s for the first review",
    async (_, failure) => {
      const s = await shop();
      provider[failure] = true;
      const first = await s.send(CLEAN);
      await s.work();
      provider[failure] = false;
      expect(s.issued()).toBe(0);

      // Later than the first coupon would have lasted.
      clock.advance(31 * DAY);
      await s.send("The jug pours well.", 5, "prod-2");
      await s.work();
      clock.advance(60_000);
      await s.work();

      const result = await s.issue(first);
      expect(result).toMatchObject({ issued: true, alreadyIssued: true });
      if (!result.issued) throw new Error("not issued");
      expect(result.issuance.issuedAt).toEqual(clock.now());
      expect(result.issuance.expiresAt.getTime() - clock.now().getTime()).toBe(30 * DAY);
      expect(s.issued()).toBe(1);
      const [, coupon, ...more] = capture.payloads.filter((p) => p.toEmail === s.email);
      expect(coupon!.text).toContain(result.issuance.couponCode);
      expect(more).toEqual([]);
    },
  );

  it("finishes only the older of two coupons that an order was left with", async () => {
    const s = await shop();
    const ids = [await s.send(CLEAN), await s.send("The jug pours well.", 5, "prod-2")];
    // An earlier release reserved one for each review.
    const setOrder = (orderId: string | null) =>
      db.pool.query("update review set order_id = $2 where id = $1", [ids[1], orderId]);
    provider.down = true;
    await expect(s.issue(ids[0]!)).rejects.toThrow("provider down");
    clock.advance(1000);
    await setOrder(null);
    await expect(s.issue(ids[1]!)).rejects.toThrow("provider down");
    await setOrder("1001");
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
    let open = () => {};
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
    expect(revoked).toHaveLength(1);
    expect(revoked).not.toContain(kept[0]!.externalDiscountId);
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
      const disclosed = { kind: "coupon", disclosed: true };
      expect(new Map(rows.map((row) => [row.id, row.incentive]))).toEqual(
        new Map([
          [rewarded, disclosed],
          [other, disclosed],
        ]),
      );
      expect(s.issued()).toBe(1);

      // The site learns it once, however often the reward is asked for.
      const after = await refreshes();
      expect(after).toBeGreaterThan(before);
      await s.issue(other);
      expect(await refreshes()).toBe(after);
    },
  );

  it("still rewards each review that has no order", async () => {
    const s = await shop();
    const ids = [await s.send(CLEAN), await s.send("The jug pours well.", 5, "prod-2")];
    await db.pool.query("update review set order_id = null where id = any($1::uuid[])", [ids]);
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
        `Old,${FLAGGED},2,2024-03-05 10:00:00 UTC,Maya,${s.email},prod-1,pending`,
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

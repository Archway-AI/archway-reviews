import { randomBytes, randomUUID } from "node:crypto";
import { CaptureMailProvider, type MailProviderSendPayload } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { DEFAULT_PUBLISH_POLICY } from "../../src/domain/policy.ts";
import { invitationOffer } from "../../src/domain/incentives.ts";
import { couponEmail, rewardSummary } from "../../src/domain/incentive-program.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import {
  createIncentiveAutomation,
  createIncentiveService,
  createMemoryCouponProvider,
  type CouponProvider,
} from "../../src/service/incentives.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import { createReviewCore, type ReviewCore } from "../../src/service/review-core.ts";
import { insertSanitizedMedia } from "../../src/store/requests.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createTestDb, type TestDb } from "../support/db.ts";
import { DAY, lead, reviewInput, TestClock } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const SENDER_SECRET = "sender-hmac-secret-32bytes-test!";
const mediaUrlFor = (id: string) => `https://reviews.example.org/media/${id}`;

class BodyCapture extends CaptureMailProvider {
  readonly payloads: MailProviderSendPayload[] = [];
  override async sendRaw(payload: MailProviderSendPayload) {
    this.payloads.push(payload);
    return super.sendRaw(payload);
  }
}

const PROGRAM = {
  enabled: true,
  rewardType: "percentage_off",
  rewardValue: 10,
  minOrderCents: 5000,
  codePrefix: "THANKS",
  expiresInDays: 30,
  requireMedia: false,
  disclosureText:
    "Reviewer received a thank-you coupon after submitting an honest review (equal reward for all ratings).",
} as const;

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.byteLength, 0);
  return Buffer.concat([len, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
}

function minimalPng(): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(16, 0);
  ihdr.writeUInt32BE(16, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", ihdr),
      pngChunk("IDAT", Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01])),
      pngChunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

describe("couponEmail", () => {
  it("states the code, reward, minimum, expiry and store, and that every rating is rewarded alike", () => {
    const email = couponEmail({
      storeName: "Mug & Co",
      couponCode: "THANKS-AB12",
      rewardType: "fixed_amount_off",
      rewardValue: 1000,
      currencyCode: "USD",
      minOrderCents: 5000,
      expiresAt: new Date("2026-12-31T12:00:00Z"),
    });
    expect(email.subject).toBe("Your thank-you coupon from Mug & Co");
    expect(email.text).toContain("Your coupon code: THANKS-AB12");
    expect(email.text).toContain("Reward: $10.00 off");
    expect(email.text).toContain("Minimum order: $50.00");
    expect(email.text).toContain("Expires: December 31, 2026");
    expect(email.text).toContain("same thank-you, whatever their rating");
    expect(email.html).toContain("Mug &amp; Co");
    expect(email.html).not.toContain("Mug & Co");
    expect(rewardSummary("percentage_off", 15, null)).toBe("15% off");
    expect(rewardSummary("free_shipping", 0, null)).toBe("Free shipping");
  });
});

describe("W0-A automatic incentive coupons (rating-blind, idempotent, fail-open)", () => {
  let db: TestDb;
  const clock = new TestClock();
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(() => db.drop());

  async function setup(
    options: {
      readonly requireMedia?: boolean;
      readonly couponProvider?: CouponProvider;
      readonly shadowLog?: (line: string) => void;
      readonly profile?: boolean;
    } = {},
  ) {
    const automationRef: { current?: ReturnType<typeof createIncentiveAutomation> } = {};
    const core: ReviewCore = createReviewCore({
      pool: db.pool,
      clock,
      keyring,
      onReviewEvent: async (event) => {
        if (event.kind === "review.submitted" && event.verifiedBuyer) {
          await automationRef.current!.enqueue(event.tenantId, event.reviewId, "submitted");
        }
      },
    });
    const tenant = await core.createTenant({
      host: "shopify",
      shopKey: `coupon-${randomUUID()}.myshopify.com`,
    });
    const tenantId = tenant.id;
    if (options.profile !== false) {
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
      await core.applyProfile(tenantId, proposal, await core.planProfile(tenantId, proposal), lead);
    }
    const capture = new BodyCapture();
    const shadow = options.shadowLog ? { shadowMode: true, shadowLog: options.shadowLog } : {};
    const requests = createRequestService({
      pool: db.pool,
      clock,
      keyring,
      core,
      mailProvider: capture,
      senderHmacSecret: SENDER_SECRET,
      appBaseUrl: "https://reviews.example.com",
      ...shadow,
    });
    const coupons = createMemoryCouponProvider();
    const incentives = createIncentiveService({
      pool: db.pool,
      clock,
      couponProvider: options.couponProvider ?? coupons,
      ...shadow,
    });
    const program = await incentives.upsertProgram(
      tenantId,
      { ...PROGRAM, requireMedia: options.requireMedia ?? false },
      lead,
    );
    automationRef.current = createIncentiveAutomation({
      pool: db.pool,
      clock,
      keyring,
      senderHmacSecret: SENDER_SECRET,
      incentives,
      sender: requests.sender,
    });

    const offer = {
      kind: "coupon" as const,
      disclosed: true,
      offerRef: invitationOffer(program).ref,
    };
    async function buyer(rating: number, verified = true, offered = true) {
      const n = randomUUID();
      const email = `buyer-${n}@example.com`;
      await requests.recordOrderCreated(tenantId, {
        orderId: `ord-${n}`,
        customerId: `cust-${n}`,
        email,
        displayName: "Buyer",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: `li-${n}`, productId: `prod-${n}`, title: "Mug", imageUrl: null }],
      });
      const { reviewId } = await core.submitReview(
        tenantId,
        reviewInput({
          subject: { kind: "product", productId: `prod-${n}` },
          content: { body: "It is a mug and it holds tea.", rating },
          author: { customerId: `cust-${n}`, displayName: "Buyer", email },
          order: { orderId: `ord-${n}`, lineItemId: `li-${n}` },
          ...(offered ? { incentive: offer } : {}),
          verification: verified
            ? { status: "verified_buyer", method: "signed_link" }
            : { status: "unverified", method: "none" },
        }),
      );
      return { reviewId, email };
    }

    async function issuance(reviewId: string) {
      const { rows } = await withTenantTransaction(db.pool, tenantId, (tx) =>
        tx.query<{ state: string; coupon_code: string; emailed_at: Date | null }>(
          "select state, coupon_code, emailed_at from incentive_issuance where tenant_id = $1 and review_id = $2",
          [tenantId, reviewId],
        ),
      );
      return rows;
    }

    async function incentiveOf(reviewId: string) {
      const { rows } = await db.pool.query<{ incentive: unknown }>(
        "select incentive from review where id = $1",
        [reviewId],
      );
      return rows[0]!.incentive;
    }

    const couponMails = (email: string) =>
      capture.payloads.filter((p) => p.toEmail === email && p.subject.includes("coupon"));
    const drain = async () => {
      await requests.processDueJobs("w");
      await automationRef.current!.processDueJobs("w");
    };
    return {
      tenantId,
      core,
      requests,
      incentives,
      coupons,
      capture,
      automation: automationRef.current,
      buyer,
      issuance,
      incentiveOf,
      offer,
      couponMails,
      drain,
    };
  }

  it("(a) a 1-star and a 5-star verified review each get one coupon and one delivery email", async () => {
    const t = await setup();
    const low = await t.buyer(1);
    const high = await t.buyer(5);
    await t.drain();

    for (const review of [low, high]) {
      const [row] = await t.issuance(review.reviewId);
      expect(row).toMatchObject({ state: "issued", emailed_at: expect.any(Date) });
      expect(await t.incentiveOf(review.reviewId)).toEqual(t.offer);
      const mails = t.couponMails(review.email);
      expect(mails).toHaveLength(1);
      expect(mails[0]!.text).toContain(`Your coupon code: ${row!.coupon_code}`);
      expect(mails[0]!.text).toContain("Reward: 10% off");
      expect(mails[0]!.text).toContain("Minimum order: 50.00");
      expect(mails[0]!.text).toContain("Expires: December");
      expect(mails[0]!.subject).toBe("Your thank-you coupon from Mug Store");
      expect(mails[0]!.fromEmail).toBe("reviews@mail.mug-store.example.com");
    }
    expect(t.coupons.issued).toHaveLength(2);
    // Same reward whatever the rating.
    expect(new Set(t.coupons.issued.map((c) => `${c.rewardType}:${c.rewardValue}`)).size).toBe(1);
  });

  async function attachPhoto(t: Awaited<ReturnType<typeof setup>>, reviewId: string) {
    await withTenantTransaction(db.pool, t.tenantId, (tx) =>
      insertSanitizedMedia(tx, {
        tenantId: t.tenantId,
        reviewId: reviewId,
        storageKey: `media/${t.tenantId}/${randomUUID()}.png`,
        mimeType: "image/png",
        byteLength: 10,
        sha256: "0".repeat(64),
        width: 16,
        height: 16,
        now: clock.now(),
      }),
    );
    await t.automation.enqueue(t.tenantId, reviewId, "media_attached");
  }

  it.each([true, false])(
    "requires original terms before automated dispatch (photo required=%s)",
    async (requireMedia) => {
      const t = await setup({ requireMedia });
      const review = await t.buyer(3, true, false);
      await t.drain();
      await attachPhoto(t, review.reviewId);
      await t.drain();
      expect(await t.issuance(review.reviewId)).toEqual([]);
      expect(t.coupons.issued).toEqual([]);
      expect(t.couponMails(review.email)).toEqual([]);
      expect(await t.incentiveOf(review.reviewId)).toEqual({ kind: "none", disclosed: false });

      const manual = await t.incentives.issueForReview(t.tenantId, review.reviewId);
      expect(manual).toMatchObject({ issued: true, alreadyIssued: false });
      expect(t.coupons.issued).toHaveLength(1);
      expect(t.couponMails(review.email)).toEqual([]);
      expect(await t.incentiveOf(review.reviewId)).toEqual({ kind: "coupon", disclosed: true });
    },
  );

  it("keeps a manual award made after attachment out of the automatic sender", async () => {
    const t = await setup({ requireMedia: true });
    const review = await t.buyer(1);
    await t.drain();
    await attachPhoto(t, review.reviewId);
    expect(await t.incentives.issueForReview(t.tenantId, review.reviewId)).toMatchObject({
      issued: true,
      alreadyIssued: false,
    });
    expect(await t.automation.processDueJobs("manual")).toBe(1);
    const { rows } = await db.pool.query(
      "select status,output_json as result from workflow_runs where workspace_id=$1 and idempotency_key=$2",
      [t.tenantId, "incentive:" + review.reviewId + ":media_attached"],
    );
    expect(rows).toEqual([
      { status: "completed", result: { issued: false, reason: "media_award_not_needed" } },
    ]);
    expect(t.coupons.issued).toHaveLength(1);
    expect(t.couponMails(review.email)).toHaveLength(0);
  });

  it("resumes the admitted photo workflow with the same code after a provider timeout", async () => {
    const attempted: string[] = [];
    const t = await setup({
      requireMedia: true,
      couponProvider: {
        name: "fixture",
        async createSingleUseCoupon(input) {
          attempted.push(input.code);
          if (attempted.length === 1) throw new Error("timeout");
          return { externalDiscountId: "discount" };
        },
      },
    });
    const review = await t.buyer(5);
    await t.drain();
    await attachPhoto(t, review.reviewId);
    expect(await t.automation.processDueJobs("first", 1)).toBe(1);
    expect((await t.issuance(review.reviewId))[0]).toMatchObject({
      state: "pending",
      emailed_at: null,
    });
    expect(t.couponMails(review.email)).toHaveLength(0);
    expect(await t.automation.processDueJobs("retry")).toBe(1);
    expect(attempted).toEqual([expect.any(String), attempted[0]]);
    expect((await t.issuance(review.reviewId))[0]).toMatchObject({
      state: "issued",
      coupon_code: attempted[0],
      emailed_at: expect.any(Date),
    });
    expect(t.couponMails(review.email)).toHaveLength(1);
  });

  it("(b) require_media waits for the first photo, then issues and emails", async () => {
    const t = await setup({ requireMedia: true });
    const review = await t.buyer(2);
    await t.drain();
    expect(await t.issuance(review.reviewId)).toEqual([]);
    expect(t.couponMails(review.email)).toHaveLength(0);

    await attachPhoto(t, review.reviewId);
    await t.drain();
    expect((await t.issuance(review.reviewId))[0]).toMatchObject({
      state: "issued",
      emailed_at: expect.any(Date),
    });
    expect(t.couponMails(review.email)).toHaveLength(1);
  });

  it("(c) repeated triggers and a manual issue never make a second coupon or email", async () => {
    const t = await setup();
    const review = await t.buyer(4);
    await t.drain();
    await t.automation.enqueue(t.tenantId, review.reviewId, "submitted");
    await t.automation.enqueue(t.tenantId, review.reviewId, "media_attached");
    await t.automation.enqueue(t.tenantId, review.reviewId, "media_attached");
    await t.drain();
    const manual = await t.incentives.issueForReview(t.tenantId, review.reviewId);
    expect(manual).toMatchObject({ issued: true, alreadyIssued: true });
    await t.drain();

    expect(await t.issuance(review.reviewId)).toHaveLength(1);
    expect(t.coupons.issued).toHaveLength(1);
    expect(t.couponMails(review.email)).toHaveLength(1);
  });

  it("(d) REVIEWS_SHADOW_MODE routes coupon creation and the email to the shadow sink", async () => {
    const lines: string[] = [];
    const t = await setup({ shadowLog: (line) => lines.push(line) });
    const review = await t.buyer(3);
    await t.drain();

    expect(t.coupons.issued).toHaveLength(0);
    expect(t.capture.payloads).toHaveLength(0);
    const [row] = await t.issuance(review.reviewId);
    expect(row).toMatchObject({ state: "issued", emailed_at: expect.any(Date) });
    const logged = lines.join("\n");
    expect(logged).toContain("discount_code_create");
    const mails = lines
      .map((line) => JSON.parse(line) as { event?: string; idempotencyKey?: string })
      .filter((line) => line.event === "reviews_shadow_mail_captured");
    expect(mails.some((line) => line.idempotencyKey?.includes(":incentive:"))).toBe(true);
  });

  it("skips unverified reviews and never blocks a submission on a failing coupon provider", async () => {
    const unverified = await setup();
    const anon = await unverified.buyer(5, false);
    await unverified.drain();
    expect(await unverified.issuance(anon.reviewId)).toEqual([]);

    const failing = await setup({
      couponProvider: {
        name: "unavailable",
        async createSingleUseCoupon() {
          throw new Error("Shopify is down");
        },
      },
    });
    const review = await failing.buyer(5);
    expect(
      (await failing.core.moderationItem(failing.tenantId, review.reviewId)).review.state,
    ).toBe("pending");
    await failing.drain();
    expect(failing.couponMails(review.email)).toHaveLength(0);
    expect((await failing.issuance(review.reviewId))[0]).toMatchObject({ state: "pending" });
  });

  it("issues but does not email a buyer who unsubscribed", async () => {
    const t = await setup();
    const review = await t.buyer(5);
    await t.requests.sender.recordSuppression({
      workspaceId: t.tenantId,
      email: review.email,
      reason: "unsubscribe",
      source: "test",
      occurredAt: clock.now().toISOString(),
    });
    await t.drain();
    expect((await t.issuance(review.reviewId))[0]).toMatchObject({
      state: "issued",
      emailed_at: null,
    });
    expect(t.couponMails(review.email)).toHaveLength(0);
  });
});

describe("W0-A automatic coupons through composeReviewsApp", () => {
  let db: TestDb;
  const clock = new TestClock();
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(() => db.drop());

  async function emailedBuyer(shop: string, options: { readonly autoPublishClean?: boolean } = {}) {
    const secret32 = () => randomBytes(32).toString("base64");
    const capture = new BodyCapture();
    const coupons = createMemoryCouponProvider();
    const app = composeReviewsApp(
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
      { mailProvider: capture, couponProvider: coupons },
    );
    const tenant = await app.core.createTenant({
      host: "shopify",
      shopKey: `${shop}.myshopify.com`,
    });
    const tenantId = tenant.id;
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
        senderName: "E2E Store",
        senderDomain: "mail.e2e.example.com",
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
    await app.incentives.upsertProgram(tenantId, { ...PROGRAM, requireMedia: true }, lead);
    if (options.autoPublishClean) {
      await app.core.publishPolicy(
        tenantId,
        { ...DEFAULT_PUBLISH_POLICY, auto_publish_clean: true },
        lead,
      );
    }

    await app.requests.recordOrderCreated(tenantId, {
      orderId: "ord-e2e",
      customerId: "cust-e2e",
      email: "e2e@example.com",
      displayName: "Buyer",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-e2e", productId: "prod-e2e", title: "Mug", imageUrl: null }],
    });
    await app.requests.handleFulfillmentDelivered(tenantId, "ord-e2e");
    clock.advance(7 * DAY);
    await app.requests.processDueJobs("w");
    // The order CTA follows any product-specific links.
    const token = [...capture.payloads[0]!.html.matchAll(/\/v1\/collect\/([^"?]+)[?"]/g)].at(
      -1,
    )?.[1];
    expect(token).toBeTruthy();
    return { app, capture, coupons, tenantId, token: token! };
  }

  it("submits through the emailed link, waits for the photo upload, then issues and emails", async () => {
    const { app, capture, coupons, token } = await emailedBuyer("e2e");
    const { reviewId } = await app.collection.submitByToken(token, {
      productId: "prod-e2e",
      rating: 1,
      body: "Arrived cracked.",
    });
    await app.requests.processDueJobs("w");
    await app.incentiveAutomation.processDueJobs("w");
    expect(coupons.issued).toHaveLength(0);

    await app.collection.uploadMediaByToken(token, reviewId, minimalPng());
    await app.requests.processDueJobs("w");
    await app.incentiveAutomation.processDueJobs("w");
    expect(coupons.issued).toHaveLength(1);
    const coupon = capture.payloads.filter((p) => p.subject.includes("coupon"));
    expect(coupon).toHaveLength(1);
    expect(coupon[0]!.toEmail).toBe("e2e@example.com");
    expect(coupon[0]!.text).toContain(coupons.issued[0]!.code);
  });

  it.each([true, false])(
    "ignores a newly enabled program when a link carried no terms and the submission had no offer (media=%s)",
    async (requireMedia) => {
      const { app, capture, coupons, tenantId } = await emailedBuyer("legacy-none-" + requireMedia);
      const token = app.requests.mintLinkForOrder(tenantId, "ord-e2e")!;
      await app.incentives.upsertProgram(tenantId, { ...PROGRAM, enabled: false }, lead);
      const review = await app.collection.submitByToken(token, {
        productId: "prod-e2e",
        rating: 5,
        body: "A sturdy everyday mug.",
      });
      expect(review).toMatchObject({ created: true, incentiveStatus: "unavailable" });
      await app.incentives.upsertProgram(
        tenantId,
        { ...PROGRAM, enabled: true, requireMedia },
        lead,
      );
      await app.incentiveAutomation.processDueJobs("submit");
      await app.collection.uploadMediaByToken(token, review.reviewId, minimalPng());
      await app.incentiveAutomation.processDueJobs("photo");
      expect(coupons.issued).toHaveLength(0);
      expect(capture.payloads.filter((p) => p.subject.includes("coupon"))).toHaveLength(0);
      expect(await app.incentives.issueForReview(tenantId, review.reviewId)).toEqual({
        issued: false,
        reason: "offer_changed",
      });
    },
  );

  it.each([10, 25])(
    "pins the submission-time offer for a link without terms when the photo worker sees %i percent",
    async (rewardValue) => {
      const { app, capture, coupons, tenantId } = await emailedBuyer("legacy-photo-" + rewardValue);
      const token = app.requests.mintLinkForOrder(tenantId, "ord-e2e")!;
      expect(
        JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString()),
      ).not.toHaveProperty("offer");
      const review = await app.collection.submitByToken(token, {
        productId: "prod-e2e",
        rating: 1,
        body: "Arrived cracked.",
      });
      expect(review).toMatchObject({ created: true, incentiveStatus: "offered" });
      await app.incentiveAutomation.processDueJobs("submit");
      expect(coupons.issued).toHaveLength(0);
      await app.collection.uploadMediaByToken(token, review.reviewId, minimalPng());
      await app.incentives.upsertProgram(
        tenantId,
        { ...PROGRAM, requireMedia: true, rewardValue },
        lead,
      );
      await app.incentiveAutomation.processDueJobs("photo");
      await app.incentiveAutomation.processDueJobs("replay");
      const matches = rewardValue === PROGRAM.rewardValue;
      expect(coupons.issued.map((item) => item.rewardValue)).toEqual(matches ? [10] : []);
      expect(capture.payloads.filter((p) => p.subject.includes("coupon"))).toHaveLength(
        matches ? 1 : 0,
      );
      const manual = await app.incentives.issueForReview(tenantId, review.reviewId);
      expect(manual).toMatchObject(
        matches
          ? { issued: true, alreadyIssued: true }
          : { issued: false, reason: "offer_changed" },
      );
    },
  );

  it.each([true, false])(
    "rechecks the original offer on a later attachment and replay (changed=%s)",
    async (changed) => {
      const { app, tenantId, token, capture, coupons } = await emailedBuyer("e2e-later-" + changed);
      const { reviewId } = await app.collection.submitByToken(
        token,
        {
          productId: "prod-e2e",
          rating: 1,
          body: "The glaze cracked.",
        },
        randomUUID(),
      );
      await app.incentiveAutomation.processDueJobs("submit");
      expect(coupons.issued).toHaveLength(0);
      clock.advance(DAY);
      if (changed)
        await app.incentives.upsertProgram(
          tenantId,
          { ...PROGRAM, requireMedia: true, rewardValue: 25 },
          lead,
        );
      const [item] = (await app.collection.loadFormByToken(token, true)).items;
      if (!item?.mediaBinding) throw new Error("Missing later media option");
      const attach = () =>
        app.collection.uploadMediaByToken(
          token,
          { productId: item.productId, binding: item.mediaBinding! },
          minimalPng(),
        );
      const first = await attach();
      expect(first.reviewId).toBe(reviewId);
      await app.incentiveAutomation.processDueJobs("first");
      expect((await attach()).mediaId).toBe(first.mediaId);
      await app.incentiveAutomation.processDueJobs("replay");
      expect(coupons.issued).toHaveLength(changed ? 0 : 1);
      expect(capture.payloads.filter((p) => p.subject.includes("coupon"))).toHaveLength(
        changed ? 0 : 1,
      );
    },
  );

  it("auto_publish_clean publishes first, then takes the photo, issues and emails", async () => {
    const { app, capture, coupons, tenantId, token } = await emailedBuyer("e2e-auto", {
      autoPublishClean: true,
    });
    const { reviewId } = await app.collection.submitByToken(token, {
      productId: "prod-e2e",
      rating: 2,
      body: "The handle chipped in the dishwasher.",
    });
    const state = async () =>
      (
        await db.pool.query<{ state: string }>("select state::text from review where id = $1", [
          reviewId,
        ])
      ).rows[0]!.state;
    expect(await state()).toBe("published");
    // The offer is already public even though this coupon still requires an attachment.
    const page = await createPublicReads(db.pool).productPage(tenantId, "prod-e2e", {});
    expect(page.reviews[0]).toMatchObject({
      id: reviewId,
      incentiveDisclosed: true,
      incentiveDisclosure: "Incentivized review",
    });
    expect(coupons.issued).toHaveLength(0);
    await app.requests.processDueJobs("w");
    await app.incentiveAutomation.processDueJobs("w");
    expect(coupons.issued).toHaveLength(0);

    await app.collection.uploadMediaByToken(token, reviewId, minimalPng());
    await app.requests.processDueJobs("w");
    await app.incentiveAutomation.processDueJobs("w");
    expect(coupons.issued).toHaveLength(1);
    const coupon = capture.payloads.filter((p) => p.subject.includes("coupon"));
    expect(coupon).toHaveLength(1);
    expect(coupon[0]!.toEmail).toBe("e2e@example.com");
    expect(coupon[0]!.text).toContain(coupons.issued[0]!.code);

    // The photo waits for a moderator and the review stays live meanwhile.
    expect(await state()).toBe("published");
    const media = await db.pool.query<{ status: string }>(
      "select status from review_media where review_id = $1",
      [reviewId],
    );
    expect(media.rows).toEqual([{ status: "pending" }]);
    const queue = await app.core.moderationQueue(tenantId);
    expect(queue.map((item) => item.review.id)).toContain(reviewId);
  });

  it("sweeps deadlines past a published review whose only wait is a pending photo", async () => {
    const { app, tenantId, token } = await emailedBuyer("e2e-sweep", { autoPublishClean: true });
    const { reviewId: photoReview } = await app.collection.submitByToken(token, {
      productId: "prod-e2e",
      rating: 4,
      body: "Holds a lot of tea and keeps it warm.",
    });
    await app.collection.uploadMediaByToken(token, photoReview, minimalPng());
    clock.advance(1000);
    const { reviewId: pendingReview } = await app.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: "prod-e2e" },
        content: { body: "Great mug, more at https://spam.example.com today", rating: 5 },
        author: { customerId: "cust-sweep", displayName: "Other" },
        order: { orderId: "ord-sweep", lineItemId: "li-sweep" },
        verification: { status: "verified_buyer", method: "signed_link" },
      }),
    );
    const state = async (id: string) =>
      (await db.pool.query<{ state: string }>("select state::text from review where id = $1", [id]))
        .rows[0]!.state;
    expect(await state(photoReview)).toBe("published");
    expect(await state(pendingReview)).toBe("pending");

    clock.advance(15 * DAY);
    const decided = await app.core.sweepDeadlines(tenantId);

    expect(decided.map((record) => record.reviewId)).toEqual([pendingReview]);
    expect(await state(pendingReview)).toBe("published");
    const media = await db.pool.query<{ status: string }>(
      "select status from review_media where review_id = $1",
      [photoReview],
    );
    expect(media.rows).toEqual([{ status: "pending" }]);
    const queue = await app.core.moderationQueue(tenantId);
    expect(queue.map((item) => item.review.id)).toEqual([photoReview]);
    await app.incentiveAutomation.processDueJobs("w");
  });

  it("approves a pending photo on a published review and shows it on public reads", async () => {
    const { app, tenantId, token } = await emailedBuyer("e2e-approve", { autoPublishClean: true });
    const { reviewId } = await app.collection.submitByToken(token, {
      productId: "prod-e2e",
      rating: 4,
      body: "Holds a lot of tea and keeps it warm.",
    });
    const { mediaId } = await app.collection.uploadMediaByToken(token, reviewId, minimalPng());
    const page = () =>
      createPublicReads(db.pool).productPage(tenantId, "prod-e2e", { mediaUrlFor });
    expect((await page()).reviews[0]!.media).toEqual([]);
    const publishJobs = async () =>
      (
        await withTenantTransaction(db.pool, tenantId, (tx) =>
          tx.query<{ n: number }>(
            "select count(*)::int as n from outbox where tenant_id = $1 and review_id = $2 and cause = 'publish'",
            [tenantId, reviewId],
          ),
        )
      ).rows[0]!.n;
    const jobsBefore = await publishJobs();

    const approved = await app.core.moderateMedia(
      tenantId,
      reviewId,
      mediaId,
      { action: "restore" },
      lead,
    );

    expect(approved.status).toBe("published");
    expect(await app.core.moderationQueue(tenantId)).toEqual([]);
    expect((await page()).reviews[0]!.media.map((m) => m.id)).toEqual([mediaId]);
    expect(await publishJobs()).toBeGreaterThan(jobsBefore);
    await app.incentiveAutomation.processDueJobs("w");
  });

  it("issues the coupon on a worker tick when no mail provider is configured", async () => {
    const coupons = createMemoryCouponProvider();
    const app = composeReviewsApp(
      db.pool,
      parseRuntimeConfig({
        DATABASE_URL: "postgresql://localhost/reviews",
        APP_BASE_URL: "https://reviews.example.org",
        KEYRING_JSON: JSON.stringify({ k1: Buffer.alloc(32, 7).toString("base64") }),
        KEYRING_PRIMARY_KEY_ID: "k1",
        CHECKOUT_SIGNING_SECRET: randomBytes(32).toString("base64"),
        SENDER_HMAC_SECRET: randomBytes(32).toString("base64"),
      }),
      clock,
      { couponProvider: coupons },
    );
    const { id: tenantId } = await app.core.createTenant({
      host: "shopify",
      shopKey: "no-mail.myshopify.com",
    });
    await app.billing.recordSubscriptionUpdate(tenantId, { planTier: "growth", status: "active" });
    const program = await app.incentives.upsertProgram(tenantId, PROGRAM, lead);
    await app.requests.recordOrderCreated(tenantId, {
      orderId: "ord-no-mail",
      customerId: "cust-no-mail",
      email: null,
      displayName: "Buyer",
      hasMarketingConsent: false,
      isTestOrder: false,
      items: [
        { lineItemId: "li-no-mail", productId: "prod-no-mail", title: "Mug", imageUrl: null },
      ],
    });
    const { reviewId } = await app.core.submitReview(
      tenantId,
      reviewInput({
        incentive: { kind: "coupon", disclosed: true, offerRef: invitationOffer(program).ref },
        subject: { kind: "product", productId: "prod-no-mail" },
        content: { body: "It is a mug and it holds tea.", rating: 3 },
        author: { customerId: "cust-no-mail", displayName: "Buyer" },
        order: { orderId: "ord-no-mail", lineItemId: "li-no-mail" },
        verification: { status: "verified_buyer", method: "signed_link" },
      }),
    );

    // The runtime hands the worker no request service when mail is unconfigured.
    const worker = createReviewsWorkerRunner({
      pool: db.pool,
      clock,
      core: { sweepDeadlines: async () => [] },
      cro: { refreshDailyRollups: async () => ({ upsertedRows: 0 }) },
      requests: null,
      incentiveAutomation: app.incentiveAutomation,
    });
    expect(await worker.runTick()).toMatchObject({ incentivesProcessed: 1, errors: 0 });
    expect(coupons.issued).toHaveLength(1);
    const { rows } = await withTenantTransaction(db.pool, tenantId, (tx) =>
      tx.query<{ state: string; emailed_at: Date | null }>(
        "select state, emailed_at from incentive_issuance where tenant_id = $1 and review_id = $2",
        [tenantId, reviewId],
      ),
    );
    expect(rows).toEqual([{ state: "issued", emailed_at: null }]);
  });
});

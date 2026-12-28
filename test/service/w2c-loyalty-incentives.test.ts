import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LoyaltySettings } from "../../src/domain/ecosystem-integrations.ts";
import type { RewardType } from "../../src/domain/incentives.ts";
import { derivedKeyring, encryptTenantText } from "../../src/domain/keyring.ts";
import { verifyOutboundWebhookSignature } from "../../src/domain/outbound-webhooks.ts";
import {
  createIncentiveAutomation,
  createIncentiveService,
  createMemoryCouponProvider,
} from "../../src/service/incentives.ts";
import type { DeliveryContext, ReviewSubject } from "../../src/service/integration-handlers.ts";
import {
  buildLoyaltyAwardBody,
  prepareLoyaltyAward,
} from "../../src/service/loyalty-incentives.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import {
  upsertConnector,
  type ClaimedIntegrationDelivery,
} from "../../src/store/ecosystem-integrations.ts";
import { finalizeIssuance, reserveIssuance } from "../../src/store/incentives.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

// The same keyring `createWorld` gives its review core.
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const SECRET = "loyalty-signing-secret-for-tests-only";
const SETTINGS: LoyaltySettings = {
  provider: "smile",
  endpointUrl: "https://loyalty.example.com/hooks/archway",
};
const BODY_TEXT = "Distinctive review text that must never leave in an award.";
const TITLE_TEXT = "Distinctive title";

const POINTS_PROGRAM = {
  enabled: true,
  rewardType: "loyalty_points",
  rewardValue: 1500,
  codePrefix: "THANKS",
  expiresInDays: 365,
  requireMedia: false,
  disclosureText:
    "Reviewer received loyalty points after submitting an honest review (equal reward for all ratings).",
} as const;

describe("W2-C loyalty points incentive", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function setup(connector: "enabled" | "disabled" | "no_credential" | "none" = "enabled") {
    const { id: tenantId } = await w.tenant(`loyalty-${randomUUID()}.myshopify.com`);
    const coupons = createMemoryCouponProvider();
    const notified: { issuanceId: string; rewardType: RewardType; rewardValue: number }[] = [];
    const incentives = createIncentiveService({
      pool: w.pool,
      clock: w.clock,
      couponProvider: coupons,
      onCouponIssued: (event) => {
        notified.push(event);
      },
    });
    await incentives.upsertProgram(tenantId, POINTS_PROGRAM, lead);
    if (connector !== "none") {
      await withTenantTransaction(w.pool, tenantId, (db) =>
        upsertConnector(
          db,
          tenantId,
          {
            kind: "loyalty",
            enabled: connector !== "disabled",
            settings: SETTINGS,
            credential:
              connector === "no_credential"
                ? { action: "keep" }
                : {
                    action: "replace",
                    sealed: encryptTenantText(keyring, tenantId, "integration_credential", SECRET),
                    secretRef: null,
                  },
          },
          w.clock.now(),
        ),
      );
    }

    async function review(rating: number, orderId?: string) {
      const n = randomUUID();
      const { reviewId } = await w.core.submitReview(
        tenantId,
        reviewInput({
          subject: { kind: "product", productId: `prod-${n}` },
          content: { title: TITLE_TEXT, body: BODY_TEXT, rating },
          author: { customerId: `cust-${n}`, displayName: "Buyer", email: `b-${n}@example.com` },
          order: { orderId: orderId ?? `ord-${n}`, lineItemId: `li-${n}` },
          verification: { status: "verified_buyer", method: "signed_link" },
        }),
      );
      return reviewId;
    }

    const query = <T extends object>(sql: string, params: unknown[]) =>
      withTenantTransaction(w.pool, tenantId, async (db) => (await db.query<T>(sql, params)).rows);

    const incentiveOf = async (reviewId: string) =>
      (
        await query<{ incentive: unknown }>("select incentive from review where id = $1", [
          reviewId,
        ])
      )[0]!.incentive;

    const issuanceRow = async (reviewId: string) =>
      (
        await query<{
          state: string;
          erased_at: Date | null;
          revocation_pending: boolean;
          coupon_code: string | null;
        }>(
          `select state, erased_at, revocation_pending, coupon_code from incentive_issuance
           where tenant_id = $1 and review_id = $2`,
          [tenantId, reviewId],
        )
      )[0];

    const deliveries = (reviewId: string) =>
      query<{
        action: string;
        event_id: string;
        payload_json: Record<string, unknown>;
        status: string;
        last_error: string | null;
      }>(
        `select action, event_id, payload_json, status, last_error from integration_delivery
         where tenant_id = $1 and review_id = $2`,
        [tenantId, reviewId],
      );

    /** The row as the engine would claim it, with the connector joined in. */
    const claimed = async (reviewId: string): Promise<ClaimedIntegrationDelivery> => {
      const [row] = await query<ClaimedIntegrationDelivery>(
        `select d.id, d.connector_id as "connectorId", d.connector_kind as "connectorKind",
           c.enabled as "connectorEnabled", c.settings_json as settings, null as credential,
           d.action, d.event_id as "eventId", d.payload_json as payload,
           d.review_id as "reviewId", d.question_id as "questionId", null as "subjectEmail",
           d.attempts, d.created_at as "createdAt", d.next_attempt_at as "leaseUntil"
         from integration_delivery d
         join integration_connector c on c.tenant_id = d.tenant_id and c.id = d.connector_id
         where d.tenant_id = $1 and d.review_id = $2`,
        [tenantId, reviewId],
      );
      return row!;
    };

    /** Runs the handler in a tenant transaction with a minimal subject loader. */
    const prepare = (delivery: ClaimedIntegrationDelivery, credential: string | null = SECRET) =>
      withTenantTransaction(w.pool, tenantId, (db) => {
        const ctx: DeliveryContext = {
          db,
          tenantId,
          delivery,
          credential,
          subjectEmail: null,
          now: w.clock.now(),
          studioBaseUrl: null,
          async loadReviewSubject(reviewId): Promise<ReviewSubject | null> {
            const { rows } = await db.query<{
              state: string;
              productId: string | null;
              customerId: string | null;
            }>(
              `select state::text as state, product_id as "productId",
                 author_customer_id as "customerId"
               from review where tenant_id = $1 and id = $2`,
              [tenantId, reviewId],
            );
            const row = rows[0];
            if (!row) return null;
            return {
              reviewId,
              erased: row.state === "erased",
              state: row.state,
              productId: row.productId,
              orderId: null,
              customerId: row.customerId,
              verifiedBuyer: true,
              email: "buyer@example.com",
              suppressed: false,
            };
          },
        };
        return prepareLoyaltyAward(ctx);
      });

    return {
      tenantId,
      incentives,
      coupons,
      notified,
      review,
      incentiveOf,
      issuanceRow,
      deliveries,
      claimed,
      prepare,
      query,
    };
  }

  it("awards the same points to a 1-star and a 5-star review, discloses them and queues one award", async () => {
    const t = await setup();
    const outcomes = [];
    for (const rating of [1, 5]) {
      const reviewId = await t.review(rating);
      const result = await t.incentives.issueForReview(t.tenantId, reviewId);
      expect(result).toMatchObject({
        issued: true,
        alreadyIssued: false,
        issuance: {
          reviewId,
          rewardType: "loyalty_points",
          rewardValue: 1500,
          currencyCode: null,
          couponCode: null,
          externalDiscountId: null,
          provider: "loyalty",
          state: "issued",
        },
      });
      if (!result.issued) throw new Error("not issued");
      const { issuance } = result;
      expect(issuance.expiresAt.getTime() - issuance.issuedAt.getTime()).toBe(365 * 86_400_000);
      expect(await t.incentiveOf(reviewId)).toEqual({ kind: "points", disclosed: true });

      const rows = await t.deliveries(reviewId);
      expect(rows).toHaveLength(1);
      const [row] = rows;
      expect(row).toMatchObject({
        action: "loyalty.award",
        event_id: `loyalty.award:${issuance.id}`,
        status: "pending",
      });
      expect(row!.payload_json).toEqual({
        issuanceId: issuance.id,
        points: 1500,
        productId: expect.stringMatching(/^prod-/),
      });
      const serialized = JSON.stringify(row!.payload_json);
      expect(serialized).not.toMatch(/rating|title|body/i);
      expect(serialized).not.toContain(BODY_TEXT);
      outcomes.push({
        result: { ...issuance, id: null, reviewId: null, issuedAt: null, expiresAt: null },
        incentive: await t.incentiveOf(reviewId),
        deliveries: rows.length,
      });
    }
    expect(outcomes[0]).toEqual(outcomes[1]);
    expect(t.coupons.issued).toHaveLength(0);
    expect(t.notified.map((e) => [e.rewardType, e.rewardValue])).toEqual([
      ["loyalty_points", 1500],
      ["loyalty_points", 1500],
    ]);
  });

  it("is idempotent: a second call returns alreadyIssued and queues nothing new", async () => {
    const t = await setup();
    const reviewId = await t.review(3);
    const first = await t.incentives.issueForReview(t.tenantId, reviewId);
    const second = await t.incentives.issueForReview(t.tenantId, reviewId);
    expect(second).toMatchObject({ issued: true, alreadyIssued: true });
    if (!first.issued || !second.issued) throw new Error("not issued");
    expect(second.issuance.id).toBe(first.issuance.id);
    expect(await t.deliveries(reviewId)).toHaveLength(1);
    expect(t.notified).toHaveLength(1);
  });

  it("awards points once for an order with two reviews", async () => {
    const t = await setup();
    const orderId = `ord-${randomUUID()}`;
    const first = await t.review(1, orderId);
    const second = await t.review(5, orderId);
    expect(await t.incentives.issueForReview(t.tenantId, first)).toMatchObject({ issued: true });
    expect(await t.incentives.issueForReview(t.tenantId, second)).toEqual({
      issued: false,
      reason: "order_already_rewarded",
    });
    expect(await t.deliveries(second)).toEqual([]);
  });

  it.each(["none", "disabled", "no_credential"] as const)(
    "refuses with loyalty_connector_missing when the connector is %s, and changes nothing",
    async (connector) => {
      const t = await setup(connector);
      const reviewId = await t.review(4);
      expect(await t.incentives.issueForReview(t.tenantId, reviewId)).toEqual({
        issued: false,
        reason: "loyalty_connector_missing",
      });
      expect(await t.issuanceRow(reviewId)).toBeUndefined();
      expect(await t.incentiveOf(reviewId)).toEqual({ kind: "none", disclosed: false });
      expect(await t.deliveries(reviewId)).toEqual([]);
      expect(t.notified).toEqual([]);
    },
  );

  it("queues storefront propagation when the review is already published", async () => {
    const t = await setup();
    const reviewId = await t.review(2);
    await w.decide(t.tenantId, reviewId, { action: "publish" }, lead, `pub-${reviewId}`);
    const outbox = async () =>
      (
        await t.query<{ n: number }>(
          "select count(*)::int as n from outbox where tenant_id = $1 and review_id = $2",
          [t.tenantId, reviewId],
        )
      )[0]!.n;
    const before = await outbox();
    await t.incentives.issueForReview(t.tenantId, reviewId);
    expect(await outbox()).toBeGreaterThan(before);
    expect(await t.incentiveOf(reviewId)).toEqual({ kind: "points", disclosed: true });
  });

  it("the automation issues points but mails no coupon", async () => {
    const t = await setup();
    const sent: unknown[] = [];
    const automation = createIncentiveAutomation({
      pool: w.pool,
      clock: w.clock,
      keyring,
      senderHmacSecret: "sender-hmac-secret-32bytes-test!",
      incentives: t.incentives,
      sender: {
        async send(message) {
          sent.push(message);
          return { ok: true, status: "sent" } as never;
        },
      },
    });
    const reviewId = await t.review(1);
    await automation.enqueue(t.tenantId, reviewId, "submitted");
    await automation.processDueJobs("w");
    expect(await t.issuanceRow(reviewId)).toMatchObject({ state: "issued", coupon_code: null });
    expect(sent).toEqual([]);
  });

  it("prepares a signed award POST that a receiver can verify and that carries no review content", async () => {
    const t = await setup();
    const reviewId = await t.review(5);
    const result = await t.incentives.issueForReview(t.tenantId, reviewId);
    if (!result.issued) throw new Error("not issued");
    const delivery = await t.claimed(reviewId);
    const prepared = await t.prepare(delivery);
    if (prepared.kind !== "send") throw new Error(`skipped: ${prepared.reason}`);
    const { call } = prepared;
    const nowSec = Math.floor(w.clock.now().getTime() / 1000);

    expect(call.url).toBe(SETTINGS.endpointUrl);
    expect(call.method).toBe("POST");
    expect(call.headers).toEqual({
      "content-type": "application/json",
      "user-agent": "ArchwayReviews-Loyalty/1",
      "x-archway-event-id": `loyalty.award:${result.issuance.id}`,
      "x-archway-topic": "loyalty.points_awarded",
      "x-archway-timestamp": String(nowSec),
      "x-archway-signature": expect.stringMatching(/^v1=[0-9a-f]{64}$/),
    });
    expect(JSON.parse(call.body)).toEqual({
      type: "loyalty.points_awarded",
      provider: "smile",
      issuanceId: result.issuance.id,
      reviewId,
      productId: delivery.payload.productId,
      points: 1500,
      reason: "product_review",
      customer: { shopifyCustomerId: expect.stringMatching(/^cust-/), email: "buyer@example.com" },
      disclosure: { kind: "points", disclosed: true },
      occurredAt: w.clock.now().toISOString(),
    });
    expect(call.body).not.toMatch(/rating|"title"|"body"/i);
    expect(call.body).not.toContain(BODY_TEXT);
    expect(call.body).not.toContain(TITLE_TEXT);
    expect(JSON.stringify(call)).not.toContain(SECRET);

    const signed = {
      timestampSec: nowSec,
      eventId: call.headers["x-archway-event-id"]!,
      topic: call.headers["x-archway-topic"]!,
      rawBody: call.body,
      signature: call.headers["x-archway-signature"]!,
      nowSec,
    };
    expect(verifyOutboundWebhookSignature({ ...signed, secret: SECRET })).toBe(true);
    expect(verifyOutboundWebhookSignature({ ...signed, secret: "another-secret" })).toBe(false);
    expect(
      verifyOutboundWebhookSignature({ ...signed, secret: SECRET, rawBody: `${call.body} ` }),
    ).toBe(false);

    expect(await t.prepare(delivery, null)).toEqual({
      kind: "skip",
      reason: "credential_missing",
    });
  });

  it.each([
    ["free_product", "points"],
    ["free_product", "coupon"],
    ["product", "points"],
    ["product", "coupon"],
  ] as const)(
    "16 CFR 465: finalizing an issuance keeps a %s review's own kind instead of %s, disclosed",
    async (kind, disclosureKind) => {
      const t = await setup();
      const reviewId = await t.review(5);
      await t.query("update review set incentive = $2::jsonb where tenant_id = $1 and id = $3", [
        t.tenantId,
        JSON.stringify({ kind, disclosed: false }),
        reviewId,
      ]);
      const now = w.clock.now();
      const issuance = await withTenantTransaction(w.pool, t.tenantId, async (db) => {
        await reserveIssuance(db, t.tenantId, {
          reviewId,
          rewardType: "loyalty_points",
          rewardValue: 100,
          currencyCode: null,
          couponCode: null,
          provider: "loyalty",
          issuedAt: now,
          expiresAt: new Date(now.getTime() + 86_400_000),
        });
        return finalizeIssuance(db, t.tenantId, {
          reviewId,
          productId: null,
          reviewState: "pending",
          externalDiscountId: null,
          disclosureKind,
          now,
        });
      });
      expect(issuance.state).toBe("issued");
      expect(await t.incentiveOf(reviewId)).toEqual({ kind, disclosed: true });
    },
  );

  it("skips an award whose issuance was erased while the review stays", async () => {
    const t = await setup();
    const reviewId = await t.review(4);
    await t.incentives.issueForReview(t.tenantId, reviewId);
    const delivery = await t.claimed(reviewId);
    await t.incentives.eraseForReview(t.tenantId, reviewId);
    expect(await t.prepare(delivery)).toEqual({ kind: "skip", reason: "issuance_not_active" });
  });

  it("erasure audit: the points issuance ends erased with erased_at, and its award is skipped", async () => {
    const t = await setup();
    const reviewId = await t.review(1);
    await t.incentives.issueForReview(t.tenantId, reviewId);
    const delivery = await t.claimed(reviewId);

    await w.core.eraseReview(t.tenantId, reviewId);
    await w.core.finalizeErasure(t.tenantId, reviewId);
    // The GDPR paths also call the incentive service; for points it must be a no-op.
    await t.incentives.eraseForReview(t.tenantId, reviewId);
    expect(await t.incentives.retryPendingRevocations(t.tenantId)).toBe(0);

    expect(await t.issuanceRow(reviewId)).toEqual({
      state: "erased",
      erased_at: expect.any(Date),
      revocation_pending: false,
      coupon_code: null,
    });
    expect(t.coupons.revoked).toEqual([]);
    expect(await t.deliveries(reviewId)).toEqual([
      expect.objectContaining({ status: "skipped", last_error: "erased", payload_json: {} }),
    ]);
    expect(await t.prepare(delivery)).toEqual({ kind: "skip", reason: "erased" });
    expect(await t.prepare({ ...delivery, payload: {} })).toEqual({
      kind: "skip",
      reason: "erased",
    });
  });
});

describe("buildLoyaltyAwardBody", () => {
  it("is the documented shape with the disclosure and no review content", () => {
    const body = buildLoyaltyAwardBody({
      provider: "custom",
      issuanceId: "iss-1",
      reviewId: "rev-1",
      productId: null,
      points: 250,
      shopifyCustomerId: null,
      email: "a@example.com",
      occurredAt: new Date("2026-12-24T10:00:00Z"),
    });
    expect(body).toEqual({
      type: "loyalty.points_awarded",
      provider: "custom",
      issuanceId: "iss-1",
      reviewId: "rev-1",
      productId: null,
      points: 250,
      reason: "product_review",
      customer: { shopifyCustomerId: null, email: "a@example.com" },
      disclosure: { kind: "points", disclosed: true },
      occurredAt: "2026-12-24T10:00:00.000Z",
    });
  });
});

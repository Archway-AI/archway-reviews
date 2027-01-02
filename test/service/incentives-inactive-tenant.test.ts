// A coupon issuance spans a remote call, and the automation emails it in a later step. A shop that
// uninstalls or asks for shop/redact in either gap gets no finalized coupon and no email.
import { createHmac, randomUUID } from "node:crypto";
import { CaptureMailProvider, type MailProviderSendPayload } from "@archwayai/sender-port";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createShopifyFlowActionService } from "../../src/service/shopify-flow-actions.ts";
import {
  createShopifyFlowActionsHandler,
  FLOW_HMAC_HEADER,
  signFlowBody,
} from "../../src/api/shopify-flow-actions.ts";
import { createAdminIncentivesHandler } from "../../src/api/incentives.ts";
import { createCustomerAccountReviewsHandler } from "../../src/api/customer-account.ts";
import { createAdminEmailTemplatesHandler } from "../../src/api/email-templates.ts";
import {
  mintCollectionLinkToken,
  verifyCollectionLinkToken,
} from "../../src/domain/collection-link.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { invitationDispatch } from "../../src/service/invitation-dispatch.ts";
import { CaptureSmsProvider } from "../../src/service/sms-providers.ts";
import { readRequestOrder } from "../../src/store/requests.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { resolveEntitlements } from "../../src/domain/billing.ts";
import { invitationOffer } from "../../src/domain/incentives.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  createIncentiveAutomation,
  createIncentiveService,
  createMemoryCouponProvider,
} from "../../src/service/incentives.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createPgSendIdempotencyStore } from "../../src/service/sender-stores.ts";
import { createWorld, DAY, lead, moderator, reviewInput, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const SENDER_SECRET = "inactive-coupon-sender-32bytes!!";

const PROGRAM = {
  enabled: true,
  rewardType: "percentage_off",
  rewardValue: 10,
  minOrderCents: null,
  codePrefix: "THANKS",
  expiresInDays: 30,
  requireMedia: false,
  disclosureText: "Reviewer received a thank-you coupon (same reward for every rating).",
} as const;

class BodyCapture extends CaptureMailProvider {
  readonly payloads: MailProviderSendPayload[] = [];
  override async sendRaw(payload: MailProviderSendPayload) {
    this.payloads.push(payload);
    return super.sendRaw(payload);
  }
}

async function waitForLockWaiter(pool: pg.Pool): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt++) {
    const { rows } = await pool.query<{ n: number }>(
      `select count(*)::int as n from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`,
    );
    if (rows[0]!.n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("no backend ever waited on a lock");
}

const UNINSTALL = "update tenant set uninstalled_at = now() where id = $1";
const SHOP_REDACT =
  "update tenant set uninstalled_at = now(), redact_requested_at = now() where id = $1";

describe("incentive coupons on a shop that ends mid-issuance", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function shop(
    couponProvider = createMemoryCouponProvider(),
    legacy = false,
    deadlineCase?: { host: "shopify" | "commerce"; rating: 1 | 5 },
  ) {
    const { id } = deadlineCase
      ? await w.core.createTenant({
          host: deadlineCase.host,
          shopKey: randomUUID() + ".example.org",
        })
      : await w.tenant();
    const proposal = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      requestPolicy: {
        enabled: true,
        senderName: "Mug Store",
        postalAddress: "100 Main St, Austin, TX 78701",
        senderAdapter: "capture",
      },
    } as const;
    await w.core.applyProfile(id, proposal, await w.core.planProfile(id, proposal), lead);
    const capture = new BodyCapture();
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: capture,
      senderHmacSecret: SENDER_SECRET,
      appBaseUrl: "https://reviews.example.com",
    });
    const incentives = createIncentiveService({ pool: w.pool, clock: w.clock, couponProvider });
    const program = await incentives.upsertProgram(id, PROGRAM, lead);
    const n = randomUUID();
    const email = `buyer-${n}@example.com`;
    await requests.recordOrderCreated(id, {
      orderId: `ord-${n}`,
      customerId: `cust-${n}`,
      email,
      displayName: "Buyer",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: `li-${n}`, productId: `prod-${n}`, title: "Mug", imageUrl: null }],
    });
    const { reviewId } = await w.core.submitReview(
      id,
      reviewInput({
        subject: { kind: "product", productId: `prod-${n}` },
        ...(deadlineCase
          ? { content: { rating: deadlineCase.rating, body: "A simple everyday mug." } }
          : {}),
        author: { customerId: `cust-${n}`, displayName: "Buyer", email },
        order: { orderId: `ord-${n}`, lineItemId: `li-${n}` },
        verification: { status: "verified_buyer", method: "signed_link" },
        incentive: {
          kind: "coupon",
          disclosed: true,
          ...(legacy ? {} : { offerRef: invitationOffer(program).ref }),
        },
      }),
    );
    const issuance = async () => {
      const { rows } = await w.pool.query<{
        state: string;
        couponCode: string | null;
        emailedAt: Date | null;
      }>(
        `select state, coupon_code as "couponCode", emailed_at as "emailedAt"
         from incentive_issuance where tenant_id = $1 and review_id = $2`,
        [id, reviewId],
      );
      return rows[0];
    };
    return { id, reviewId, orderId: `ord-${n}`, email, requests, incentives, capture, issuance };
  }

  it.each(["shopify", "commerce"] as const)(
    "checks the original %s offer again on email after an older issue step",
    async (host) => {
      const provider = createMemoryCouponProvider();
      const t = await shop(provider, true, { host, rating: 5 });
      const issued = await t.incentives.issueForReview(t.id, t.reviewId);
      expect(issued.issued).toBe(true);
      const automation = createIncentiveAutomation({
        pool: w.pool,
        clock: w.clock,
        keyring,
        senderHmacSecret: SENDER_SECRET,
        incentives: { issueForReview: async () => issued },
        sender: t.requests.sender,
      });
      await automation.enqueue(t.id, t.reviewId, "submitted");
      expect(await automation.processDueJobs("resume-email")).toBe(1);
      const job = await w.pool.query(
        "select status,output_json as result from workflow_runs where workspace_id=$1 and idempotency_key=$2",
        [t.id, "incentive:" + t.reviewId + ":submitted"],
      );
      expect(job.rows).toMatchObject([
        { status: "completed", result: { issued: true, emailed: false, reason: "offer_changed" } },
      ]);
      expect(t.capture.payloads).toEqual([]);
      expect(provider.issued).toHaveLength(1);
    },
  );

  it.each([true, false])(
    "Shopify Flow checks the original offer and never sends a coupon email (legacy=%s)",
    async (legacy) => {
      const provider = createMemoryCouponProvider();
      const t = await shop(provider, legacy, { host: "shopify", rating: 1 });
      const flow = createShopifyFlowActionService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        senderHmacSecret: "flow-action-sender-hmac-secret-32-bytes",
        requests: t.requests,
        incentives: t.incentives,
        qaAndAi: {
          async generateProductSummary() {
            throw new Error("Unexpected summary");
          },
        },
      });
      const attempt = () => flow.run(t.id, "issue-review-incentive", { "Review ID": t.reviewId });
      for (const alreadyIssued of [false, true]) {
        const result = legacy
          ? { issued: false, reason: "offer_changed" }
          : { issued: true, alreadyIssued };
        expect(await attempt()).toEqual({ status: "completed", result });
      }
      expect(provider.issued).toHaveLength(legacy ? 0 : 1);
      expect(t.capture.payloads).toEqual([]);
    },
  );

  it("replays a Flow reward only within its store and refuses runs after uninstall", async () => {
    const provider = createMemoryCouponProvider();
    const first = await shop(provider);
    const second = await shop(provider);
    const legacy = await shop(provider, true);
    const pool = await reviewsAppPool(w.pool);
    try {
      const secret = randomUUID();
      const handle = "issue-review-incentive";
      const actionRunId = randomUUID();
      const stores = await w.pool.query<{ id: string; domain: string }>(
        "select id,shop_key as domain from tenant where id = any($1::uuid[])",
        [[first.id, second.id, legacy.id]],
      );
      const actions = createShopifyFlowActionService({
        pool,
        clock: w.clock,
        keyring,
        senderHmacSecret: "flow-action-sender-hmac-secret-32-bytes",
        requests: {
          async handleOrderFulfilled() {
            throw new Error("Unexpected review request");
          },
        },
        incentives: createIncentiveService({
          pool,
          clock: w.clock,
          keyring,
          couponProvider: provider,
        }),
        qaAndAi: {
          async generateProductSummary() {
            throw new Error("Unexpected summary");
          },
        },
      });
      const deliver = createShopifyFlowActionsHandler({
        pool,
        clock: w.clock,
        clientSecret: secret,
        actions,
        // Keep the resolutions cached so the run must check the current installation again.
        resolveTenant: async (domain) => stores.rows.find((s) => s.domain === domain)?.id ?? null,
      });
      const post = async (store: typeof first, action = actionRunId, review = store.reviewId) => {
        const body = JSON.stringify({
          shopify_domain: stores.rows.find((s) => s.id === store.id)!.domain,
          handle,
          action_run_id: action,
          properties: { "Review ID": review },
        });
        const response = await deliver(
          new Request("https://reviews.example.com/v1/shopify/flow/actions/" + handle, {
            method: "POST",
            body,
            headers: { [FLOW_HMAC_HEADER]: signFlowBody(secret, body) },
          }),
        );
        return { status: response.status, body: await response.json() };
      };
      const accepted = {
        status: 200,
        body: { status: "completed", issued: true, alreadyIssued: false },
      };
      expect(await post(first, randomUUID(), second.reviewId)).toMatchObject({
        status: 422,
        body: { reason: "review_not_found" },
      });
      expect(await post(legacy)).toEqual({
        status: 200,
        body: { status: "completed", issued: false, reason: "offer_changed" },
      });
      expect(legacy.capture.payloads).toEqual([]);
      expect(provider.issued).toEqual([]);
      expect(await post(first)).toEqual(accepted);
      expect(await post(first)).toEqual(accepted);
      expect(await post(first, randomUUID())).toMatchObject({
        status: 200,
        body: { alreadyIssued: true },
      });
      expect(provider.issued).toHaveLength(1);
      await w.pool.query("update tenant set uninstalled_at=$2 where id=$1", [
        first.id,
        w.clock.now(),
      ]);
      expect(await post(first)).toEqual({ status: 404, body: { error: "shop_not_installed" } });
      expect(await post(first, randomUUID())).toMatchObject({ status: 404 });
      expect(await post(second)).toEqual(accepted);
      expect(provider.issued).toHaveLength(2);
      expect(first.capture.payloads).toEqual([]);
      expect(second.capture.payloads).toEqual([]);
    } finally {
      await pool.end();
    }
  });

  it("does not treat a saved job missing its trigger as a manual award", async () => {
    const provider = createMemoryCouponProvider();
    const t = await shop(provider, true);
    const automation = createIncentiveAutomation({
      pool: w.pool,
      clock: w.clock,
      keyring,
      senderHmacSecret: SENDER_SECRET,
      incentives: t.incentives,
      sender: t.requests.sender,
    });
    await automation.enqueue(t.id, t.reviewId, "submitted");
    const key = "incentive:" + t.reviewId + ":submitted";
    const changed = await w.pool.query(
      "update workflow_runs set input_json=input_json-'trigger' where workspace_id=$1 and idempotency_key=$2 and input_json ? 'trigger'",
      [t.id, key],
    );
    expect(changed.rowCount).toBe(1);
    expect(await automation.processDueJobs("missing-trigger")).toBe(1);
    const job = await w.pool.query(
      "select status,output_json as result from workflow_runs where workspace_id=$1 and idempotency_key=$2",
      [t.id, key],
    );
    expect(job.rows).toEqual([
      { status: "completed", result: { issued: false, reason: "offer_changed" } },
    ]);
    expect(provider.issued).toEqual([]);
    expect(t.capture.payloads).toEqual([]);
  });

  it("leaves a manual reservation alone when an optional legacy photo precedes a program change", async () => {
    const provider = createMemoryCouponProvider();
    const t = await shop(provider, true);
    const automation = createIncentiveAutomation({
      pool: w.pool,
      clock: w.clock,
      keyring,
      senderHmacSecret: SENDER_SECRET,
      incentives: t.incentives,
      sender: t.requests.sender,
    });
    expect(await t.incentives.issueForReview(t.id, t.reviewId)).toMatchObject({ issued: true });
    await automation.enqueue(t.id, t.reviewId, "media_attached");
    await t.incentives.upsertProgram(
      t.id,
      {
        ...PROGRAM,
        requireMedia: true,
        disclosureText: renderStructuredIncentiveDisclosure({
          rewardType: PROGRAM.rewardType,
          rewardValue: PROGRAM.rewardValue,
          currencyCode: null,
          requireMedia: true,
          presetId: "media_required",
        }),
      },
      lead,
    );
    expect(await automation.processDueJobs("changed")).toBe(0);
    expect(t.capture.payloads).toEqual([]);
    await automation.enqueue(t.id, t.reviewId, "media_attached");
    expect(await automation.processDueJobs("repeated")).toBe(0);
    expect(t.capture.payloads).toEqual([]);
    expect(provider.issued).toHaveLength(1);
  });

  it.each([true, false])(
    "only leads inspect an unresolved reservation without a repeat send after manual recovery=%s",
    async (recover) => {
      const provider = createMemoryCouponProvider();
      const t = await shop(provider);
      const other = await w.tenant();
      const pool = await reviewsAppPool(w.pool);
      try {
        let restored = false;
        const incentives = createIncentiveService({
          pool,
          clock: w.clock,
          couponProvider: provider,
          getEntitlements: async () =>
            resolveEntitlements({
              planTier: "growth",
              status:
                !restored && (await t.issuance())?.state === "pending" ? "cancelled" : "active",
            }),
        });
        const automation = createIncentiveAutomation({
          pool: w.pool,
          clock: w.clock,
          keyring,
          senderHmacSecret: SENDER_SECRET,
          incentives,
          sender: t.requests.sender,
        });
        const run = async () => {
          await automation.enqueue(t.id, t.reviewId, "submitted");
          return automation.processDueJobs("reservations");
        };
        expect(await run()).toBe(1);
        const job = await w.pool.query(
          "select status,output_json as result from workflow_runs where workspace_id=$1 and idempotency_key=$2",
          [t.id, "incentive:" + t.reviewId + ":submitted"],
        );
        expect(job.rows).toEqual([
          { status: "completed", result: { issued: false, reason: "plan_entitlement_required" } },
        ]);
        const reservation = await t.issuance();
        expect(reservation?.state).toBe("pending");
        restored = true;
        expect(await run()).toBe(0);
        const inspect = (tenantId = t.id, actor = lead, search = "") =>
          createAdminIncentivesHandler({
            incentives,
            authenticate: async () => ({ tenantId, actor }),
          })(new Request("https://example.org/v1/admin/incentives/reservations" + search));
        expect((await inspect(t.id, moderator)).status).toBe(403);
        for (const query of [
          "?limit=0",
          "?limit=201",
          "?after=oops",
          "?limit=2&limit=3",
          "?offset=0",
        ]) {
          expect((await inspect(t.id, lead, query)).status).toBe(400);
        }
        const empty = { reservations: [], next: null };
        expect(await (await inspect(other.id)).json()).toEqual(empty);
        const response = await inspect();
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toEqual({
          reservations: [
            {
              reviewId: t.reviewId,
              reservedAt: w.clock.now().toISOString(),
              expiresAt: new Date(
                w.clock.now().getTime() + PROGRAM.expiresInDays * DAY,
              ).toISOString(),
              expired: false,
            },
          ],
          next: null,
        });
        expect(await (await inspect(t.id, lead, "?after=" + t.reviewId)).json()).toEqual(empty);
        expect(await incentives.listIssuances(t.id, {}, lead)).toEqual([]);
        expect(await t.issuance()).toEqual(reservation);
        expect(provider.issued).toEqual([]);
        expect(t.capture.payloads).toEqual([]);
        if (recover) {
          expect(await incentives.issueForReview(t.id, t.reviewId)).toMatchObject({ issued: true });
          expect(await (await inspect()).json()).toEqual(empty);
        }
        await automation.enqueue(t.id, t.reviewId, "media_attached");
        expect(await automation.processDueJobs("after-recovery")).toBe(0);
        expect(provider.issued.map((c) => c.code)).toEqual(
          recover ? [reservation!.couponCode] : [],
        );
        expect(t.capture.payloads).toEqual([]);
      } finally {
        await pool.end();
      }
    },
  );

  it.each(["shopify", "commerce"] as const)(
    "pages expired %s reservations once without disclosing erased reviews",
    async (host) => {
      const { id } = await w.core.createTenant({ host, shopKey: "pending.example.org" });
      const pool = await reviewsAppPool(w.pool);
      try {
        const service = createIncentiveService({
          pool,
          clock: w.clock,
          couponProvider: {
            name: "fixture",
            async createSingleUseCoupon() {
              throw new Error("provider unavailable");
            },
            async revokeCoupon() {},
          },
        });
        await service.upsertProgram(id, PROGRAM, lead);
        const ids: string[] = [];
        for (let i = 0; i < 4; i++) {
          const { reviewId } = await w.core.submitReview(
            id,
            reviewInput({
              subject: { kind: "product", productId: "prod-" + i },
              order: { orderId: "order-" + i, lineItemId: "line-" + i },
              content: { rating: i % 2 ? 5 : 1, body: "A simple everyday mug." },
            }),
          );
          ids.push(reviewId);
          await expect(service.issueForReview(id, reviewId)).rejects.toThrow();
        }
        await w.core.eraseReview(id, ids.pop()!);
        w.clock.advance(PROGRAM.expiresInDays * DAY);
        ids.sort();
        const first = await service.pendingReservations(id, lead, null, 2);
        expect(first.next).toBe(ids[1]);
        const last = await service.pendingReservations(id, lead, first.next, 2);
        expect(last.next).toBeNull();
        const rows = [...first.reservations, ...last.reservations];
        expect(rows.map((r) => r.reviewId)).toEqual(ids);
        expect(rows.every((r) => r.expired)).toBe(true);
        if (process.env.REVIEWS_JOURNEY_BENCH === "1") {
          const times = [];
          for (let i = 0; i < 101; i++) {
            const start = performance.now();
            const page = await service.pendingReservations(id, lead, null, 2);
            times.push(performance.now() - start);
            expect(page).toEqual(first);
          }
          times.sort((x, y) => x - y);
          console.info(
            JSON.stringify({
              phase: "reservation-page",
              host,
              records: 3,
              limit: 2,
              calls: times.length,
              p50Ms: times[50],
              p95Ms: times[95],
              p99Ms: times[99],
              maxMs: times[100],
            }),
          );
        }
      } finally {
        await pool.end();
      }
    },
  );

  it("rechecks entitlement after reservation and reuses the same coupon on recovery", async () => {
    const provider = createMemoryCouponProvider();
    const t = await shop(provider);
    let restored = false;
    const service = createIncentiveService({
      pool: w.pool,
      clock: w.clock,
      couponProvider: provider,
      getEntitlements: async () => {
        const lost = !restored && (await t.issuance())?.state === "pending";
        return resolveEntitlements({ planTier: "growth", status: lost ? "cancelled" : "active" });
      },
    });
    const attempt = () => service.issueForReview(t.id, t.reviewId);
    await expect(attempt()).rejects.toMatchObject({ code: "actor_not_allowed" });
    const reserved = await t.issuance();
    expect(reserved).toMatchObject({ state: "pending", couponCode: expect.any(String) });
    expect(provider.issued).toHaveLength(0);
    restored = true;
    expect(await attempt()).toMatchObject({ issued: true, alreadyIssued: false });
    expect(await attempt()).toMatchObject({ issued: true, alreadyIssued: true });
    expect(provider.issued.map((item) => item.code)).toEqual([reserved!.couponCode]);
  });

  it.each(["cancelled", "changed", "erased", "uninstalled"] as const)(
    "rechecks a pending coupon when the order, offer, review or store is %s during billing",
    async (scenario) => {
      const provider = createMemoryCouponProvider();
      const t = await shop(provider);
      let changed = false;
      const service = createIncentiveService({
        pool: w.pool,
        clock: w.clock,
        couponProvider: provider,
        getEntitlements: async () => {
          if ((await t.issuance())?.state === "pending") {
            if (scenario === "cancelled") await t.requests.handleOrderCancelled(t.id, t.orderId);
            if (scenario === "changed")
              await t.incentives.upsertProgram(t.id, { ...PROGRAM, rewardValue: 15 }, lead);
            if (scenario === "erased") await w.core.eraseReview(t.id, t.reviewId);
            if (scenario === "uninstalled") await w.pool.query(UNINSTALL, [t.id]);
            changed = true;
          }
          return resolveEntitlements({ planTier: "growth", status: "active" });
        },
      });
      const decision = await service.issueForReview(t.id, t.reviewId);
      expect(changed).toBe(true);
      expect(provider.issued).toHaveLength(0);
      expect(decision.issued).toBe(false);
    },
  );

  it("leaves an expired reservation for reconciliation after entitlement is restored", async () => {
    const provider = createMemoryCouponProvider();
    const t = await shop(provider);
    let restored = false;
    const service = createIncentiveService({
      pool: w.pool,
      clock: w.clock,
      couponProvider: provider,
      getEntitlements: async () =>
        resolveEntitlements({
          planTier: "growth",
          status: !restored && (await t.issuance())?.state === "pending" ? "cancelled" : "active",
        }),
    });
    const attempt = () => service.issueForReview(t.id, t.reviewId);
    await expect(attempt()).rejects.toMatchObject({ code: "actor_not_allowed" });
    const reserved = await t.issuance();
    expect(reserved?.state).toBe("pending");
    w.clock.advance(PROGRAM.expiresInDays * DAY);
    restored = true;
    await expect(attempt()).rejects.toMatchObject({ detail: { reason: "coupon_expired" } });
    expect(await t.issuance()).toEqual(reserved);
    expect(provider.issued).toHaveLength(0);
  });

  it.each(["cancelled", "changed", "reassigned", "erased", "expired", "unchanged"] as const)(
    "loads delivery details after billing when the order, offer or review is %s",
    async (scenario) => {
      const t = await shop();
      if (scenario === "expired") {
        await t.incentives.issueForReview(t.id, t.reviewId);
        w.clock.advance(PROGRAM.expiresInDays * DAY - 1);
      }
      let checked = false;
      const automation = createIncentiveAutomation({
        pool: w.pool,
        clock: w.clock,
        // Expired offers must not need the recipient's old decryption key.
        keyring:
          scenario === "expired"
            ? derivedKeyring({ k2: new Uint8Array(32).fill(8) }, "k2")
            : keyring,
        senderHmacSecret: SENDER_SECRET,
        incentives: t.incentives,
        getEntitlements: async () => {
          if (scenario === "cancelled") await t.requests.handleOrderCancelled(t.id, t.orderId);
          if (scenario === "changed")
            await t.incentives.upsertProgram(t.id, { ...PROGRAM, rewardValue: 15 }, lead);
          if (scenario === "erased") await w.core.eraseReview(t.id, t.reviewId);
          if (scenario === "reassigned")
            await w.pool.query(
              "update review_request_order set customer_id = $3 where tenant_id = $1 and order_id = $2",
              [t.id, t.orderId, "new-owner"],
            );
          if (scenario === "expired") w.clock.advance(1);
          checked = true;
          return resolveEntitlements({ planTier: "growth", status: "active" });
        },
        sender: t.requests.sender,
      });
      await automation.enqueue(t.id, t.reviewId, "submitted");
      await automation.processDueJobs("delivery");
      expect(checked).toBe(true);
      if (scenario === "expired") {
        const { rows } = await w.pool.query(
          "select status, output_json as result from workflow_runs where workspace_id=$1 and idempotency_key=$2",
          [t.id, "incentive:" + t.reviewId + ":submitted"],
        );
        expect(rows).toMatchObject([
          {
            status: "completed",
            result: { issued: true, emailed: false, reason: "coupon_expired" },
          },
        ]);
      }
      expect(t.capture.payloads).toHaveLength(scenario === "unchanged" ? 1 : 0);
    },
  );

  describe.each(["shopify", "commerce"] as const)("%s coupon deadline", (host) => {
    it.each([1, 5] as const)(
      "reconciles late receipts without awarding or resending for rating %i",
      async (rating) => {
        const pool = await reviewsAppPool(w.pool);
        try {
          const other = await w.tenant();
          for (const offset of [-1, 0, 1]) {
            const memory = createMemoryCouponProvider();
            const t = await shop(memory, false, { host, rating });
            // The reservation predates the worker lease. A prior provider call failed before creation.
            const previous = createIncentiveService({
              pool,
              clock: w.clock,
              couponProvider: {
                ...memory,
                async createSingleUseCoupon() {
                  throw new Error("provider unavailable");
                },
              },
            });
            await expect(previous.issueForReview(t.id, t.reviewId)).rejects.toThrow(
              "provider unavailable",
            );
            w.clock.advance(PROGRAM.expiresInDays * DAY - 1);
            const notices: string[] = [];
            const service = createIncentiveService({
              pool,
              clock: w.clock,
              couponProvider: {
                ...memory,
                async createSingleUseCoupon(input) {
                  const receipt = await memory.createSingleUseCoupon(input);
                  w.clock.advance(1 + offset);
                  return receipt;
                },
              },
              onCouponIssued: ({ reviewId }) => {
                notices.push(reviewId);
              },
            });
            const automation = createIncentiveAutomation({
              pool: w.pool,
              clock: w.clock,
              keyring,
              senderHmacSecret: SENDER_SECRET,
              incentives: service,
              sender: t.requests.sender,
            });
            const run = async () => {
              await automation.enqueue(t.id, t.reviewId, "submitted");
              return automation.processDueJobs("deadline");
            };
            expect(await run()).toBe(1);
            expect(await run()).toBe(0);
            const job = await w.pool.query(
              "select status, output_json as result from workflow_runs where workspace_id=$1 and idempotency_key=$2",
              [t.id, "incentive:" + t.reviewId + ":submitted"],
            );
            expect(job.rows).toMatchObject([
              {
                status: "completed",
                result:
                  offset < 0
                    ? { issued: true, emailed: true }
                    : { issued: false, reason: "coupon_expired" },
              },
            ]);
            expect(notices).toEqual(offset < 0 ? [t.reviewId] : []);
            expect(t.capture.payloads).toHaveLength(offset < 0 ? 1 : 0);
            const retry = () => service.issueForReview(t.id, t.reviewId);
            if (offset < 0) {
              await expect(retry()).resolves.toMatchObject({ issued: true, alreadyIssued: true });
            } else {
              await expect(retry()).rejects.toMatchObject({ detail: { reason: "coupon_expired" } });
              expect(await service.listIssuances(t.id, {}, lead)).toEqual([]);
              expect(await service.pendingReservations(t.id, lead, null, 1)).toMatchObject({
                reservations: [{ reviewId: t.reviewId, expired: true }],
              });
              expect(await service.pendingReservations(other.id, lead, null, 1)).toEqual({
                reservations: [],
                next: null,
              });
              const saved = await w.pool.query(
                "select state, coupon_code, external_discount_id, emailed_at from incentive_issuance where tenant_id=$1 and review_id=$2",
                [t.id, t.reviewId],
              );
              expect(saved.rows).toEqual([
                {
                  state: "pending",
                  coupon_code: memory.issued[0]!.code,
                  external_discount_id: "memory:1",
                  emailed_at: null,
                },
              ]);
            }
            expect(memory.issued).toHaveLength(1);
            expect(memory.revoked).toEqual([]);
          }
        } finally {
          await pool.end();
        }
      },
    );
  });

  it.each(["shopify", "commerce"] as const)(
    "withholds the %s coupon when it expires during the sender claim",
    async (host) => {
      const memory = createMemoryCouponProvider();
      const t = await shop(memory, false, { host, rating: 1 });
      await t.incentives.issueForReview(t.id, t.reviewId);
      w.clock.advance(PROGRAM.expiresInDays * DAY - 1);
      const store = createPgSendIdempotencyStore(w.pool, w.clock);
      let claims = 0;
      const requests = createRequestService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        core: w.core,
        mailProvider: t.capture,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: "https://reviews.example.com",
        idempotencyStore: {
          runOnce: (key, run) =>
            store.runOnce(key, (ctx) =>
              run({
                ...ctx,
                async markDispatchStarted(params) {
                  await ctx.markDispatchStarted(params);
                  claims++;
                  w.clock.advance(1);
                },
              }),
            ),
        },
      });
      const automation = createIncentiveAutomation({
        pool: w.pool,
        clock: w.clock,
        keyring,
        senderHmacSecret: SENDER_SECRET,
        incentives: t.incentives,
        sender: requests.sender,
      });
      await automation.enqueue(t.id, t.reviewId, "submitted");
      expect(await automation.processDueJobs("deadline")).toBe(1);
      expect(await automation.processDueJobs("replay")).toBe(0);
      expect(claims).toBe(1);
      expect(t.capture.payloads).toHaveLength(0);
      expect(await t.issuance()).toMatchObject({ state: "issued", emailedAt: null });
      const { rows } = await w.pool.query(
        "select record from mail_send_idempotency where tenant_id=$1",
        [t.id],
      );
      expect(rows).toMatchObject([
        {
          record: {
            state: "completed",
            countsForDeliverability: false,
            result: { ok: false, status: "rejected", couponExpired: true },
          },
        },
      ]);
      const job = await w.pool.query(
        "select status, output_json as result from workflow_runs where workspace_id=$1 and idempotency_key=$2",
        [t.id, "incentive:" + t.reviewId + ":submitted"],
      );
      expect(job.rows).toMatchObject([
        { status: "completed", result: { issued: true, emailed: false, reason: "coupon_expired" } },
      ]);
    },
  );

  it("keeps a send unknown if the provider times out after dispatch and expiry", async () => {
    const t = await shop();
    await t.incentives.issueForReview(t.id, t.reviewId);
    w.clock.advance(PROGRAM.expiresInDays * DAY - 1);
    const capture = t.capture.sendRaw.bind(t.capture);
    t.capture.sendRaw = async (payload) => {
      await capture(payload);
      w.clock.advance(1);
      throw new Error("receipt lost");
    };
    const automation = createIncentiveAutomation({
      pool: w.pool,
      clock: w.clock,
      keyring,
      senderHmacSecret: SENDER_SECRET,
      incentives: t.incentives,
      sender: t.requests.sender,
    });
    await automation.enqueue(t.id, t.reviewId, "submitted");
    expect(await automation.processDueJobs("first")).toBe(1);
    await automation.processDueJobs("retry");
    expect(t.capture.payloads).toHaveLength(1);
    const { rows } = await w.pool.query(
      "select record from mail_send_idempotency where tenant_id=$1",
      [t.id],
    );
    expect(rows).toMatchObject([
      { record: { state: "unknown", result: { ok: false, status: "unknown" } } },
    ]);
    expect(await t.issuance()).toMatchObject({ state: "issued", emailedAt: null });
  });

  it.each(["expiry", "uninstall"])(
    "skips remote creation after %s while waiting for dispatch",
    async (reason) => {
      const memory = createMemoryCouponProvider();
      const t = await shop(memory);
      const holder = await w.pool.connect();
      let unlock: Promise<void> | undefined;
      let checks = 0;
      try {
        const service = createIncentiveService({
          pool: w.pool,
          clock: w.clock,
          couponProvider: memory,
          async getEntitlements() {
            if (++checks === 2) {
              await holder.query("begin");
              await holder.query(
                "select 1 from incentive_issuance where tenant_id=$1 and review_id=$2 for update",
                [t.id, t.reviewId],
              );
              unlock = (async () => {
                try {
                  await waitForLockWaiter(w.pool);
                  if (reason === "expiry") w.clock.advance(PROGRAM.expiresInDays * DAY);
                  else await w.pool.query(UNINSTALL, [t.id]);
                } finally {
                  await holder.query("rollback");
                }
              })();
            }
            return resolveEntitlements({ planTier: "growth", status: "active" });
          },
        });
        const result = service.issueForReview(t.id, t.reviewId);
        if (reason === "expiry")
          await expect(result).rejects.toMatchObject({ detail: { reason: "coupon_expired" } });
        else expect(await result).toEqual({ issued: false, reason: "tenant_inactive" });
        expect(memory.issued).toEqual([]);
        expect(await unresolved(t)).toBe(0);
      } finally {
        await unlock;
        holder.release();
      }
    },
  );

  it("checks the deadline after waiting on the reserved issuance row", async () => {
    const memory = createMemoryCouponProvider();
    const holder = await w.pool.connect();
    let unlock: Promise<void> | undefined;
    const t = await shop(memory);
    try {
      const service = createIncentiveService({
        pool: w.pool,
        clock: w.clock,
        couponProvider: {
          ...memory,
          async createSingleUseCoupon(input) {
            const receipt = await memory.createSingleUseCoupon(input);
            await holder.query("begin");
            await holder.query(
              "select 1 from incentive_issuance where tenant_id=$1 and review_id=$2 for update",
              [t.id, t.reviewId],
            );
            unlock = (async () => {
              try {
                await waitForLockWaiter(w.pool);
                w.clock.set(input.expiresAt.toISOString());
              } finally {
                await holder.query("rollback");
              }
            })();
            return receipt;
          },
        },
      });
      await expect(service.issueForReview(t.id, t.reviewId)).rejects.toMatchObject({
        detail: { reason: "coupon_expired" },
      });
      expect(await t.issuance()).toMatchObject({ state: "pending", emailedAt: null });
      await service.eraseForReview(t.id, t.reviewId);
      expect(memory.revoked).toEqual([{ tenantId: t.id, externalDiscountId: "memory:1" }]);
      expect(await t.issuance()).toMatchObject({ state: "erased", couponCode: null });
    } finally {
      await unlock;
      holder.release();
    }
  });

  function startWorker(t: Awaited<ReturnType<typeof shop>>, attempts: string[], pool = w.pool) {
    const memory = createMemoryCouponProvider();
    let arrive!: (input: Parameters<typeof memory.createSingleUseCoupon>[0]) => void;
    let finish!: (id: string | null) => void;
    const started = new Promise<Parameters<typeof memory.createSingleUseCoupon>[0]>((resolve) => {
      arrive = resolve;
    });
    const receipt = new Promise<string | null>((resolve) => {
      finish = resolve;
    });
    const service = createIncentiveService({
      pool,
      clock: w.clock,
      couponProvider: {
        name: memory.name,
        async createSingleUseCoupon(input) {
          arrive(input);
          return { externalDiscountId: await receipt };
        },
        async revokeCoupon({ externalDiscountId }) {
          attempts.push(externalDiscountId);
          throw new Error("provider unavailable");
        },
      },
    });
    return { started, finish, service, result: service.issueForReview(t.id, t.reviewId) };
  }

  it("keeps a pending reservation bound to the provider that owns its receipts", async () => {
    const t = await shop();
    const first = startWorker(t, []);
    await first.started;
    const other = createMemoryCouponProvider();
    const service = createIncentiveService({
      pool: w.pool,
      clock: w.clock,
      couponProvider: { ...other, name: "different" },
    });
    try {
      await expect(service.issueForReview(t.id, t.reviewId)).rejects.toMatchObject({
        detail: { reason: "reservation_changed" },
      });
      expect(other.issued).toEqual([]);
    } finally {
      first.finish("remote-1");
      await first.result;
    }
  });

  it.each(["before erasure", "after erasure", "while issued", "after a null receipt"])(
    "retries each distinct provider ID returned %s",
    async (order) => {
      const memory = createMemoryCouponProvider();
      const t = await shop(memory, false, {
        host:
          order === "before erasure" || order === "after a null receipt" ? "commerce" : "shopify",
        rating: order === "before erasure" ? 1 : 5,
      });
      const attempts: string[] = [];
      const other = await w.tenant();
      const pool = await reviewsAppPool(w.pool);
      try {
        const a = startWorker(t, attempts, pool);
        const input = await a.started;
        const c = startWorker(t, attempts, pool);
        expect((await c.started).code).toBe(input.code);
        const live = order === "while issued" || order === "after a null receipt";
        const nullFirst = order === "after a null receipt";
        const expired = { detail: { reason: "coupon_expired" } };
        if (!live) w.clock.set(input.expiresAt.toISOString());
        a.finish(nullFirst ? null : "remote-1");
        if (live) expect(await a.result).toMatchObject({ issued: true, alreadyIssued: false });
        else await expect(a.result).rejects.toMatchObject(expired);
        if (order === "after erasure") await a.service.eraseForReview(t.id, t.reviewId);
        c.finish(nullFirst ? "remote-1" : "remote-2");
        if (live) expect(await c.result).toMatchObject({ issued: true, alreadyIssued: true });
        else if (order === "after erasure")
          expect(await c.result).toEqual({ issued: false, reason: "erased" });
        else await expect(c.result).rejects.toMatchObject(expired);
        if (order !== "after erasure") {
          expect(await a.service.retryPendingRevocations(t.id)).toBe(0);
          expect(attempts).toEqual([]);
          await a.service.eraseForReview(t.id, t.reviewId);
        }
        const restored = createIncentiveService({ pool, clock: w.clock, couponProvider: memory });
        expect(await restored.retryPendingRevocations(other.id)).toBe(0);
        expect(await restored.retryPendingRevocations(t.id)).toBe(nullFirst ? 1 : 2);
        expect(memory.revoked.map((r) => r.externalDiscountId).toSorted()).toEqual(
          nullFirst ? ["remote-1"] : ["remote-1", "remote-2"],
        );
        expect(await restored.retryPendingRevocations(t.id)).toBe(0);
      } finally {
        await pool.end();
      }
    },
  );

  it.each([false, true])(
    "preserves a late revocation across a null receipt (reverse order=%s)",
    async (reverse) => {
      const memory = createMemoryCouponProvider();
      const t = await shop(memory);
      const other = await w.tenant();
      const attempts: string[] = [];
      const a = startWorker(t, attempts);
      const input = await a.started;
      const b = startWorker(t, attempts);
      expect((await b.started).code).toBe(input.code);
      const c = startWorker(t, attempts);
      expect((await c.started).code).toBe(input.code);
      w.clock.set(input.expiresAt.toISOString());
      const inspect = async () =>
        (
          await w.pool.query(
            "select state, coupon_code, external_discount_id, revocation_pending, revoked_at from incentive_issuance where tenant_id=$1 and review_id=$2",
            [t.id, t.reviewId],
          )
        ).rows[0];
      const pending = {
        state: "erased",
        coupon_code: null,
        external_discount_id: "remote-1",
        revocation_pending: true,
        revoked_at: null,
      };
      if (!reverse) {
        a.finish("remote-1");
        await expect(a.result).rejects.toMatchObject({ detail: { reason: "coupon_expired" } });
        expect(await inspect()).toEqual({
          ...pending,
          state: "pending",
          coupon_code: input.code,
          revocation_pending: false,
        });
      }
      await a.service.eraseForReview(t.id, t.reviewId);
      if (!reverse) expect(await inspect()).toEqual(pending);
      b.finish(null);
      expect(await b.result).toEqual({ issued: false, reason: "erased" });
      if (reverse) {
        expect(await inspect()).toEqual({
          ...pending,
          external_discount_id: null,
          revocation_pending: false,
        });
        a.finish("remote-1");
        expect(await a.result).toEqual({ issued: false, reason: "erased" });
      }
      expect(await inspect()).toEqual(pending);
      expect(attempts).toEqual(reverse ? ["remote-1"] : ["remote-1", "remote-1"]);
      const noRevoke = createIncentiveService({
        pool: w.pool,
        clock: w.clock,
        couponProvider: { name: memory.name, createSingleUseCoupon: memory.createSingleUseCoupon },
      });
      expect(await noRevoke.retryPendingRevocations(t.id)).toBe(0);
      expect(await inspect()).toEqual(pending);
      expect(await t.incentives.retryPendingRevocations(other.id)).toBe(0);
      expect(await t.incentives.retryPendingRevocations(t.id)).toBe(1);
      expect(memory.revoked).toEqual([{ tenantId: t.id, externalDiscountId: "remote-1" }]);
      expect(await t.incentives.retryPendingRevocations(t.id)).toBe(0);

      // A second response for the same ID can reuse the confirmation. A distinct ID cannot.
      c.finish(reverse ? "remote-2" : "remote-1");
      expect(await c.result).toEqual({ issued: false, reason: "erased" });
      if (reverse) {
        expect(await inspect()).toEqual({ ...pending, external_discount_id: "remote-2" });
        expect(await t.incentives.retryPendingRevocations(t.id)).toBe(1);
      }
      expect((await inspect()).revoked_at).toBeInstanceOf(Date);
      expect(memory.revoked.map((item) => item.externalDiscountId)).toEqual(
        reverse ? ["remote-1", "remote-2"] : ["remote-1"],
      );
    },
  );

  const redact = (t: Awaited<ReturnType<typeof shop>>, ended: boolean) =>
    w.core.processTenantRedaction(t.id, {
      deleteHostGrant: async () => ended,
      drainCacheInvalidations: async () => {
        const open = await w.core.outbox(t.id, { open: true });
        await w.core.markOutboxDone(
          t.id,
          open.map((job) => job.id),
        );
      },
    });

  async function unresolved(t: Awaited<ReturnType<typeof shop>>) {
    const { rows } = await w.pool.query(
      "select unresolved_creates::int as n from incentive_issuance where tenant_id=$1 and review_id=$2",
      [t.id, t.reviewId],
    );
    return rows[0]?.n;
  }

  it("retains an unknown create after a timeout and a successful replay until the grant ends", async () => {
    const memory = createMemoryCouponProvider();
    const t = await shop(memory);
    const codes: string[] = [];
    const service = createIncentiveService({
      pool: w.pool,
      clock: w.clock,
      couponProvider: {
        ...memory,
        async createSingleUseCoupon(input) {
          codes.push(input.code);
          if (codes.length === 1) throw new Error("provider timeout");
          return memory.createSingleUseCoupon(input);
        },
      },
    });
    await expect(service.issueForReview(t.id, t.reviewId)).rejects.toThrow("provider timeout");
    expect(await unresolved(t)).toBe(1);
    expect(await service.issueForReview(t.id, t.reviewId)).toMatchObject({ issued: true });
    expect(await service.issueForReview(t.id, t.reviewId)).toMatchObject({ alreadyIssued: true });
    expect(codes).toEqual([codes[0], codes[0]]);
    expect(await unresolved(t)).toBe(1);
    await service.eraseForReview(t.id, t.reviewId);
    expect(memory.revoked).toHaveLength(1);
    await w.pool.query(SHOP_REDACT, [t.id]);
    expect(await redact(t, false)).toMatchObject({ remainingHostGrants: 1 });
    expect(await t.issuance()).toMatchObject({
      state: "erased",
      couponCode: null,
      emailedAt: null,
    });
    expect(await service.retryPendingRevocations(t.id)).toBe(0);
    await redact(t, true);
    expect(await t.issuance()).toBeUndefined();
  });

  it("scrubs the reservation during bounded redaction and cannot recreate it after grant end", async () => {
    const t = await shop();
    const attempts: string[] = [];
    const worker = startWorker(t, attempts);
    await worker.started;
    await w.pool.query(SHOP_REDACT, [t.id]);
    await w.core.processTenantRedaction(t.id, {
      maxBatches: 0,
      deleteHostGrant: async () => false,
    });
    const pending = await t.issuance();
    expect(await redact(t, true)).toMatchObject({ completed: true });
    expect(await t.issuance()).toBeUndefined();
    worker.finish("id-late");
    expect(await worker.result).toEqual({ issued: false, reason: "tenant_inactive" });
    expect(await t.issuance()).toBeUndefined();
    expect(pending).toMatchObject({ state: "erased", couponCode: null, emailedAt: null });
    expect(await t.incentives.retryPendingRevocations(t.id)).toBe(0);
  });

  it.each([false, true])(
    "retains a scrubbed claim during shop redaction until its create settles (prior receipt revoked=%s)",
    async (prior) => {
      const memory = createMemoryCouponProvider();
      const t = await shop(memory, false, {
        host: prior ? "commerce" : "shopify",
        rating: prior ? 1 : 5,
      });
      const attempts: string[] = [];
      const pool = await reviewsAppPool(w.pool);
      try {
        const first = startWorker(t, attempts, pool);
        await first.started;
        const late = prior ? startWorker(t, attempts, pool) : first;
        await late.started;
        expect(await unresolved(t)).toBe(prior ? 2 : 1);
        if (prior) {
          first.finish("id-a");
          await first.result;
          await t.incentives.eraseForReview(t.id, t.reviewId);
          expect(memory.revoked).toEqual([{ tenantId: t.id, externalDiscountId: "id-a" }]);
        }
        await w.pool.query(SHOP_REDACT, [t.id]);
        expect(await redact(t, false)).toMatchObject({ remainingHostGrants: 1 });
        const scrubbed = await t.issuance();
        expect(await unresolved(t)).toBe(1);
        const id = prior ? "id-b" : "id-a";
        late.finish(id);
        expect(await late.result).toEqual({ issued: false, reason: "tenant_inactive" });
        expect(attempts).toEqual([id]);
        expect(await unresolved(t)).toBe(0);
        await expect(
          w.pool.query(
            "update incentive_issuance set unresolved_creates=-1 where tenant_id=$1 and review_id=$2",
            [t.id, t.reviewId],
          ),
        ).rejects.toMatchObject({ code: "23514" });
        const restored = createIncentiveService({ pool, clock: w.clock, couponProvider: memory });
        expect(await restored.retryPendingRevocations(t.id)).toBe(1);
        expect(scrubbed).toMatchObject({ state: "erased", couponCode: null, emailedAt: null });
        expect(memory.revoked.at(-1)).toEqual({ tenantId: t.id, externalDiscountId: id });
        expect(await restored.retryPendingRevocations(t.id)).toBe(0);
        expect(await redact(t, true)).toMatchObject({ completed: true });
        expect(await t.issuance()).toBeUndefined();
      } finally {
        await pool.end();
      }
    },
  );

  it.each([null, "id-a"])(
    "keeps a deferred primary revocation on its retry schedule after receipt %s",
    async (receipt) => {
      const memory = createMemoryCouponProvider();
      const t = await shop(memory);
      const attempts: string[] = [];
      const first = startWorker(t, attempts);
      await first.started;
      const late = startWorker(t, attempts);
      await late.started;
      const fresh = startWorker(t, attempts);
      await fresh.started;
      first.finish("id-a");
      await first.result;
      await first.service.eraseForReview(t.id, t.reviewId);
      expect(await first.service.retryPendingRevocations(t.id)).toBe(0);
      expect(attempts).toEqual(["id-a", "id-a"]);
      late.finish(receipt);
      expect(await late.result).toEqual({ issued: false, reason: "erased" });
      await first.service.eraseForReview(t.id, t.reviewId);
      fresh.finish("id-b");
      expect(await fresh.result).toEqual({ issued: false, reason: "erased" });
      expect(attempts).toEqual(["id-a", "id-a", "id-b"]);
      w.clock.advance(59_999);
      expect(await t.incentives.retryPendingRevocations(t.id)).toBe(1);
      expect(memory.revoked).toEqual([{ tenantId: t.id, externalDiscountId: "id-b" }]);
      w.clock.advance(1);
      expect(await t.incentives.retryPendingRevocations(t.id)).toBe(1);
      expect(memory.revoked.at(-1)).toEqual({ tenantId: t.id, externalDiscountId: "id-a" });
    },
  );

  it("keeps an extra revocation through redaction until the grant ends, scoped to its tenant", async () => {
    const t = await shop();
    const other = await w.tenant();
    const attempts: string[] = [];
    const pool = await reviewsAppPool(w.pool);
    try {
      const a = startWorker(t, attempts, pool);
      await a.started;
      const b = startWorker(t, attempts, pool);
      await b.started;
      a.finish("id-a");
      await a.result;
      b.finish("id-b");
      await b.result;
      const receipts = (tenantId: string) =>
        withTenantTransaction(
          pool,
          tenantId,
          async (db) =>
            (
              await db.query(
                "select external_discount_id, revocation_pending from incentive_additional_receipt where review_id=$1",
                [t.reviewId],
              )
            ).rows,
        );
      expect(await receipts(other.id)).toEqual([]);
      const pending = [{ external_discount_id: "id-b", revocation_pending: true }];
      expect(await receipts(t.id)).toEqual(pending);
      await expect(
        withTenantTransaction(pool, other.id, (db) =>
          db.query(
            "insert into incentive_additional_receipt (tenant_id,review_id,external_discount_id) values ($1,$2,'foreign')",
            [t.id, t.reviewId],
          ),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await t.incentives.eraseForReview(t.id, t.reviewId);
      expect(await t.issuance()).toMatchObject({ state: "erased", couponCode: null });
      await w.pool.query(SHOP_REDACT, [t.id]);
      expect(await redact(t, false)).toMatchObject({ remainingHostGrants: 1 });
      expect(await receipts(t.id)).toEqual(pending);
      expect(await redact(t, true)).toMatchObject({ completed: true });
      expect(await t.issuance()).toBeUndefined();
      expect(await receipts(t.id)).toEqual([]);
    } finally {
      await pool.end();
    }
  });

  it("bounds retry work across distinct receipts, including a replay after exhaustion", async () => {
    const memory = createMemoryCouponProvider();
    const t = await shop(memory);
    const attempts: string[] = [];
    const pool = await reviewsAppPool(w.pool);
    try {
      const a = startWorker(t, attempts, pool);
      await a.started;
      const b = startWorker(t, attempts, pool);
      await b.started;
      const repeat = startWorker(t, attempts, pool);
      await repeat.started;
      a.finish("id-a");
      await a.result;
      b.finish("id-b");
      await b.result;
      await a.service.eraseForReview(t.id, t.reviewId);
      const noRevoke = createIncentiveService({
        pool,
        clock: w.clock,
        couponProvider: { name: memory.name, createSingleUseCoupon: memory.createSingleUseCoupon },
      });
      expect(await noRevoke.retryPendingRevocations(t.id, 1)).toBe(0);
      expect(await a.service.retryPendingRevocations(t.id, 1)).toBe(0);
      expect(attempts).toEqual(["id-a", "id-a"]);
      expect(await a.service.retryPendingRevocations(t.id, 1)).toBe(0);
      expect(attempts).toEqual(["id-a", "id-a", "id-b"]);
      expect(await a.service.retryPendingRevocations(t.id)).toBe(0);
      expect(attempts).toHaveLength(3);
      for (let i = 1; i < 10; i++) {
        w.clock.advance(DAY);
        expect(await a.service.retryPendingRevocations(t.id)).toBe(0);
      }
      w.clock.advance(DAY);
      repeat.finish("id-b");
      expect(await repeat.result).toEqual({ issued: false, reason: "erased" });
      expect(await t.incentives.retryPendingRevocations(t.id)).toBe(0);
      expect(attempts.filter((id) => id === "id-b")).toHaveLength(10);
      expect(attempts.filter((id) => id === "id-a")).toHaveLength(11);
      expect(memory.revoked).toEqual([]);
      const { rows } = await w.pool.query(
        "select revocation_pending, revoked_at, revocation_attempts from incentive_additional_receipt where tenant_id=$1 and review_id=$2",
        [t.id, t.reviewId],
      );
      expect(rows).toEqual([
        { revocation_pending: false, revoked_at: null, revocation_attempts: 10 },
      ]);
    } finally {
      await pool.end();
    }
  });

  async function pendingRevocation() {
    const memory = createMemoryCouponProvider();
    const t = await shop(memory);
    await t.incentives.issueForReview(t.id, t.reviewId);
    const failed = createIncentiveService({
      pool: w.pool,
      clock: w.clock,
      couponProvider: {
        ...memory,
        async revokeCoupon() {
          throw new Error("provider unavailable");
        },
      },
    });
    await failed.eraseForReview(t.id, t.reviewId);
    return { t, memory };
  }

  it.each([true, false])(
    "ignores a stale revocation response (success=%s) after the receipt changes",
    async (success) => {
      const { t, memory } = await pendingRevocation();
      await w.pool.query(
        "update incentive_issuance set revocation_attempts=9 where tenant_id=$1 and review_id=$2",
        [t.id, t.reviewId],
      );
      const service = createIncentiveService({
        pool: w.pool,
        clock: w.clock,
        couponProvider: {
          ...memory,
          async revokeCoupon({ externalDiscountId }) {
            expect(externalDiscountId).toBe("memory:1");
            await w.pool.query(
              "update incentive_issuance set external_discount_id='memory:2' where tenant_id=$1 and review_id=$2",
              [t.id, t.reviewId],
            );
            if (!success) throw new Error("provider unavailable");
          },
        },
      });
      expect(await service.retryPendingRevocations(t.id)).toBe(0);
      expect(await t.incentives.retryPendingRevocations(t.id)).toBe(1);
      expect(memory.revoked).toEqual([{ tenantId: t.id, externalDiscountId: "memory:2" }]);
    },
  );

  it("stops after the retry budget without recording a successful revocation", async () => {
    const { t, memory } = await pendingRevocation();
    let failures = 0;
    const service = createIncentiveService({
      pool: w.pool,
      clock: w.clock,
      couponProvider: {
        ...memory,
        async revokeCoupon() {
          failures++;
          throw new Error("provider unavailable");
        },
      },
    });
    for (let i = 0; i < 11; i++) {
      expect(await service.retryPendingRevocations(t.id)).toBe(0);
      w.clock.advance(DAY);
    }
    expect(failures).toBe(10);
    expect(await service.listIssuances(t.id, {}, lead)).toMatchObject([
      { state: "erased", revocationPending: false, revokedAt: null },
    ]);
  });

  describe("issueForReview step 3", () => {
    it.each([
      ["uninstall", UNINSTALL],
      ["shop/redact", SHOP_REDACT],
    ])(
      "locks the tenant before the review and issuance, and finalizes nothing after %s during the remote call",
      async (_, end) => {
        const memory = createMemoryCouponProvider();
        const holder = await w.pool.connect();
        let tenantId = "";
        let reviewId = "";
        let ended: Promise<void> | undefined;
        const couponProvider = {
          ...memory,
          async createSingleUseCoupon(input: Parameters<typeof memory.createSingleUseCoupon>[0]) {
            const created = await memory.createSingleUseCoupon(input);
            // The shop ends while step 3 is about to start: hold the tenant row, as an uninstall
            // or shop/redact does, and let step 3 queue behind it.
            await holder.query("begin");
            await holder.query("select 1 from tenant where id = $1 for update", [tenantId]);
            ended = (async () => {
              await waitForLockWaiter(w.pool);
              // Step 3 waits on the tenant and holds neither row yet.
              await holder.query(
                "select 1 from review where tenant_id = $1 and id = $2 for update nowait",
                [tenantId, reviewId],
              );
              await holder.query(
                `select 1 from incentive_issuance where tenant_id = $1 and review_id = $2
                 for update nowait`,
                [tenantId, reviewId],
              );
              await holder.query(end, [tenantId]);
              await holder.query("commit");
            })();
            return created;
          },
        };
        try {
          const t = await shop(couponProvider);
          tenantId = t.id;
          reviewId = t.reviewId;

          const result = await t.incentives.issueForReview(t.id, t.reviewId);
          await ended;

          expect(result).toEqual({ issued: false, reason: "tenant_inactive" });
          expect(await t.issuance()).toMatchObject({ state: "erased", couponCode: null });
          expect(memory.revoked).toHaveLength(1);
          const { rows } = await w.pool.query<{ n: number }>(
            "select count(*)::int as n from outbox where tenant_id = $1 and review_id = $2",
            [t.id, t.reviewId],
          );
          expect(rows[0]!.n).toBe(0);
        } finally {
          await holder.query("rollback").catch(() => {});
          holder.release();
        }
      },
    );
  });

  describe("automation email step", () => {
    it.each([
      ["uninstall", UNINSTALL],
      ["shop/redact", SHOP_REDACT],
    ])("sends no email after %s between the issue and email steps", async (_, end) => {
      const t = await shop();
      const automation = createIncentiveAutomation({
        pool: w.pool,
        clock: w.clock,
        keyring,
        senderHmacSecret: SENDER_SECRET,
        incentives: {
          issueForReview: async (tenantId, reviewId) => {
            const issued = await t.incentives.issueForReview(tenantId, reviewId);
            await w.pool.query(end, [tenantId]);
            return issued;
          },
        },
        sender: t.requests.sender,
      });

      await automation.enqueue(t.id, t.reviewId, "submitted");
      expect(await automation.processDueJobs("w")).toBe(1);

      expect(t.capture.payloads.filter((p) => p.toEmail === t.email)).toEqual([]);
      expect(await t.issuance()).toMatchObject({ state: "issued", emailedAt: null });
      const { rows } = await w.pool.query<{ output: unknown }>(
        `select output_json as output from workflow_runs
         where workspace_id = $1 and workflow_name = 'reviews.issue_incentive'`,
        [t.id],
      );
      expect(rows.map((row) => row.output)).toEqual([
        expect.objectContaining({ issued: true, emailed: false, reason: "tenant_inactive" }),
      ]);
    });
  });
});

/** The claims in a collection link's signed body. */
function claimsOf(token: string): { readonly offer?: unknown } {
  return JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString());
}
const jwtPart = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

// R39-P1-02: a program saved in hundredths before 0077 issues no coupon until the merchant confirms
// its amount, so no surface may promise one. Each case runs once with the legacy JPY 10000 row and
// once with the same program confirmed in minor units (¥100), which every surface does offer.
describe("a legacy_hundredths JPY program is never offered (R39-P1-02)", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
    // 15:00 in New York, outside the SMS quiet hours, on every day the cases advance to.
    w.clock.set("2027-01-04T20:00:00.000Z");
  });
  afterAll(() => w.close());

  const JPY_100 = {
    enabled: true,
    rewardType: "fixed_amount_off",
    rewardValue: 100,
    currencyCode: "JPY",
    minOrderCents: null,
    codePrefix: "THANKS",
    expiresInDays: 30,
    requireMedia: false,
    disclosurePresetId: "standard",
  } as const;
  const LEGACY_DISCLOSURE = renderStructuredIncentiveDisclosure({
    rewardType: "fixed_amount_off",
    rewardValue: 10_000,
    currencyCode: "JPY",
    requireMedia: false,
    presetId: "standard",
  });
  const policy = {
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
      senderName: "Mug Store",
      senderDomain: "mail.mug-store.example.com",
      postalAddress: "100 Main St, Austin, TX 78701",
      senderAdapter: "capture",
      sms: {
        enabled: true,
        provider: "capture",
        senderNumber: "+15550001111",
        quietHoursStart: "21:00",
        quietHoursEnd: "09:00",
        timeZone: "America/New_York",
        messageTemplate: "{{storeName}}: how was your order? Share your honest review: {{link}}",
      },
    },
  } as const;

  /** A store whose ¥100 program is confirmed in minor units, or left as pre-0077 JPY 10000. */
  async function store(scale: "legacy_hundredths" | "iso4217_minor") {
    const n = randomUUID();
    const shopDomain = `jpy-${n}.myshopify.com`;
    const { id } = await w.tenant(shopDomain);
    await w.core.applyProfile(id, policy, await w.core.planProfile(id, policy), lead);
    const capture = new BodyCapture();
    const sms = new CaptureSmsProvider();
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: capture,
      smsProvider: sms,
      senderHmacSecret: SENDER_SECRET,
      appBaseUrl: "https://reviews.example.com",
    });
    const couponProvider = createMemoryCouponProvider();
    const incentives = createIncentiveService({ pool: w.pool, clock: w.clock, couponProvider });
    await incentives.upsertProgram(id, JPY_100, lead);
    if (scale === "legacy_hundredths") {
      await w.pool.query(
        `update incentive_program
            set reward_value = 10000, amount_unit_scale = 'legacy_hundredths', disclosure_text = $2
          where tenant_id = $1`,
        [id, LEGACY_DISCLOSURE],
      );
    }
    const program = await incentives.getProgram(id);
    expect(program).toMatchObject({ amountUnitScale: scale, enabled: true });
    const order = async (
      orderId: string,
      contact: { email?: string; phone?: string; customerId?: string },
    ) =>
      requests.recordOrderCreated(id, {
        orderId,
        customerId: contact.customerId ?? null,
        email: contact.email ?? null,
        ...(contact.phone ? { phone: contact.phone, hasSmsConsent: true } : {}),
        displayName: "Buyer",
        hasMarketingConsent: contact.email !== undefined,
        isTestOrder: false,
        items: [
          {
            lineItemId: `li-${orderId}`,
            productId: `prod-${orderId}`,
            title: "Mug",
            imageUrl: null,
          },
        ],
      });
    return {
      id,
      n,
      shopDomain,
      program,
      requests,
      incentives,
      couponProvider,
      capture,
      sms,
      order,
    };
  }

  const cases = [
    ["legacy_hundredths", false],
    ["iso4217_minor", true],
  ] as const;

  it.each(cases)(
    "%s: email and SMS invitations and the hosted form offer a reward only when offered=%s",
    async (scale, offered) => {
      const s = await store(scale);
      await s.order(`email-${s.n}`, { email: `buyer-${s.n}@example.com`, customerId: `c-${s.n}` });
      await s.order(`sms-${s.n}`, { phone: "+1 (555) 010-0001" });
      await s.requests.handleFulfillmentDelivered(s.id, `email-${s.n}`);
      await s.requests.handleFulfillmentDelivered(s.id, `sms-${s.n}`);
      w.clock.advance(7 * DAY);
      await s.requests.processDueJobs("first");

      const emails = s.capture.payloads.filter((p) => p.toEmail === `buyer-${s.n}@example.com`);
      expect(emails).toHaveLength(1);
      const emailToken = [...emails[0]!.html.matchAll(/\/v1\/collect\/([^"?]+)[?"]/g)].at(-1)?.[1];
      const texts = s.sms.sent.filter((m) => m.tenantId === s.id);
      expect(texts).toHaveLength(1);
      const smsToken = /\/v1\/collect\/(\S+)/.exec(texts[0]!.body)?.[1];
      const promise = offered ? invitationOffer(s.program) : null;
      expect(claimsOf(emailToken!).offer).toEqual(promise);
      expect(claimsOf(smsToken!).offer).toEqual(promise);
      if (offered) {
        expect(emails[0]!.html).toContain("¥100 off");
        expect(texts[0]!.body).toContain("¥100 off");
      } else {
        expect(emails[0]!.html).not.toContain("¥");
        expect(emails[0]!.text).not.toContain("coupon");
        expect(texts[0]!.body).not.toContain("¥");
      }

      // A link that carries no terms, as a customer-account link does, shows the current program.
      const verified = verifyCollectionLinkToken(
        keyring,
        emailToken!,
        w.clock.now().getTime() / 1000,
      );
      if (!verified.ok) throw new Error("the emailed link must verify");
      const termless = mintCollectionLinkToken(
        keyring,
        {
          tenantId: s.id,
          requestId: verified.requestId,
          orderId: `email-${s.n}`,
          ...(verified.boundIdentity ? { boundIdentity: verified.boundIdentity } : {}),
        },
        Math.floor(w.clock.now().getTime() / 1000),
      );
      const collection = createCollectionService({
        pool: w.pool,
        keyring,
        clock: w.clock,
        core: w.core,
      });
      const form = await collection.loadFormByToken(termless);
      if (offered) {
        expect(form.incentiveDisclosure).toContain("¥100 off");
        expect(form).toHaveProperty("incentiveVersion", invitationOffer(s.program).ref);
      } else {
        expect(form.incentiveDisclosure).toBeNull();
        expect(form).not.toHaveProperty("incentiveVersion");
      }
    },
  );

  it.each(cases)(
    "%s: the email preview states the reward only when offered=%s",
    async (scale, offered) => {
      const s = await store(scale);
      const handler = createAdminEmailTemplatesHandler({
        pool: w.pool,
        core: w.core,
        sender: s.requests.sender,
        authenticate: async () => ({ tenantId: s.id, actor: lead }),
      });
      const res = await handler(
        new Request("https://reviews.example.com/v1/admin/requests/email-preview", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      );
      expect(res.status).toBe(200);
      const email = (await res.json()) as { html: string; text: string };
      if (offered) expect(email.html).toContain("¥100 off");
      else {
        expect(email.html).not.toContain("¥");
        expect(email.text).not.toContain("coupon");
      }
    },
  );

  it.each(cases)(
    "%s: the customer-account order answers incentiveOffered=%s",
    async (scale, offered) => {
      const s = await store(scale);
      await w.pool.query(
        `insert into host_install (tenant_id, host, shop_domain, install_state, installed_at, updated_at)
         values ($1, 'shopify', $2, 'installed', $3, $3)`,
        [s.id, s.shopDomain, w.clock.now()],
      );
      await s.order(`ca-${s.n}`, { email: `ca-${s.n}@example.com`, customerId: "42" });
      const secret = "customer-account-legacy-secret";
      const nowSec = Math.floor(w.clock.now().getTime() / 1000);
      const head = `${jwtPart({ alg: "HS256", typ: "JWT" })}.${jwtPart({
        dest: `https://${s.shopDomain}`,
        aud: "ca-legacy-client",
        sub: "gid://shopify/Customer/42",
        exp: nowSec + 60,
        nbf: nowSec - 5,
      })}`;
      const jwt = `${head}.${createHmac("sha256", secret).update(head).digest("base64url")}`;
      const handler = createCustomerAccountReviewsHandler({
        pool: w.pool,
        keyring,
        clock: w.clock,
        appBaseUrl: "https://reviews.example.com",
        shopifyClientId: "ca-legacy-client",
        shopifyClientSecret: secret,
        incentives: s.incentives,
      });
      const res = await handler(
        new Request(`https://reviews.example.com/v1/customer-account/orders/ca-${s.n}/reviews`, {
          headers: { authorization: `Bearer ${jwt}` },
        }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ incentiveOffered: offered });
    },
  );

  it.each(cases)(
    "%s: an invitation rendered with the current offer is sent only when offered=%s",
    async (scale, offered) => {
      const s = await store(scale);
      const orderId = `dispatch-${s.n}`;
      await s.order(orderId, { email: `d-${s.n}@example.com`, customerId: `d-${s.n}` });
      const order = await withTenantTransaction(w.pool, s.id, (db) =>
        readRequestOrder(db, s.id, orderId),
      );
      const { rows } = await w.pool.query<{ version: number }>(
        "select version from request_policy where tenant_id = $1 order by version desc limit 1",
        [s.id],
      );
      const requestPolicy = (await w.core.exportProfile(s.id)).profile.requestPolicy;
      const mail = new BodyCapture();
      // The offer is the program's own, so only the legacy amount can withhold the send.
      const dispatch = invitationDispatch(
        w.pool,
        order!,
        {
          requestId: randomUUID(),
          policy: requestPolicy,
          offer: invitationOffer(s.program),
          billing: {},
          senderAdapter: null,
          policyVersion: rows[0]?.version ?? null,
          plannedNextStep: null,
          items: order!.items,
        },
        `sender-${s.n}`,
        mail,
        createPgSendIdempotencyStore(w.pool, w.clock),
      );
      const payload = {
        to: `d-${s.n}@example.com`,
        from: "reviews@mail.mug-store.example.com",
        fromName: "Mug Store",
        subject: "How was your mug?",
        html: "<p>Review</p>",
        text: "Review",
      } as unknown as MailProviderSendPayload;
      const sent = dispatch.marketingProvider.sendRaw(payload);
      if (offered) await sent;
      else await expect(sent).rejects.toThrow("Invitation withheld before provider dispatch");
      expect(mail.payloads).toHaveLength(offered ? 1 : 0);
    },
  );

  it("sends no coupon email once the issued coupon's program reads as legacy hundredths", async () => {
    for (const legacyAfterIssue of [false, true]) {
      const s = await store("iso4217_minor");
      const orderId = `coupon-${s.n}`;
      const email = `coupon-${s.n}@example.com`;
      await s.order(orderId, { email, customerId: `cc-${s.n}` });
      const { reviewId } = await w.core.submitReview(
        s.id,
        reviewInput({
          subject: { kind: "product", productId: `prod-${orderId}` },
          author: { customerId: `cc-${s.n}`, displayName: "Buyer", email },
          order: { orderId, lineItemId: `li-${orderId}` },
          verification: { status: "verified_buyer", method: "signed_link" },
          incentive: { kind: "coupon", disclosed: true, offerRef: invitationOffer(s.program).ref },
        }),
      );
      const automation = createIncentiveAutomation({
        pool: w.pool,
        clock: w.clock,
        keyring,
        senderHmacSecret: SENDER_SECRET,
        incentives: {
          issueForReview: async (tenantId, id) => {
            const issued = await s.incentives.issueForReview(tenantId, id);
            // Same amounts and terms, so the offer reference still matches: only the unit changed.
            if (legacyAfterIssue)
              await w.pool.query(
                "update incentive_program set amount_unit_scale = 'legacy_hundredths' where tenant_id = $1",
                [tenantId],
              );
            return issued;
          },
        },
        sender: s.requests.sender,
      });
      await automation.enqueue(s.id, reviewId, "submitted");
      expect(await automation.processDueJobs(`coupon-${legacyAfterIssue}`)).toBe(1);
      const { rows } = await w.pool.query<{ output: unknown }>(
        `select output_json as output from workflow_runs
         where workspace_id = $1 and workflow_name = 'reviews.issue_incentive'`,
        [s.id],
      );
      expect(s.couponProvider.issued).toHaveLength(1);
      expect(rows.map((row) => row.output)).toEqual([
        legacyAfterIssue
          ? expect.objectContaining({ issued: true, emailed: false, reason: "offer_changed" })
          : expect.objectContaining({ issued: true, emailed: true }),
      ]);
      expect(s.capture.payloads.filter((p) => p.toEmail === email)).toHaveLength(
        legacyAfterIssue ? 0 : 1,
      );
    }
  });
});

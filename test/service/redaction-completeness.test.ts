import { randomUUID } from "node:crypto";
import { CaptureMailProvider, deriveWorkspaceEmailHmac } from "@archwayai/sender-port";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_INCENTIVE_DISCLOSURE_TEXT } from "../../src/domain/incentives.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import {
  createIncentiveService,
  createMemoryCouponProvider,
} from "../../src/service/incentives.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import { createReplyService } from "../../src/service/replies.ts";
import { createRequestService, type OrderCreatedInput } from "../../src/service/requests.ts";
import { createReviewCore, type ReviewCore } from "../../src/service/review-core.ts";
import { createShopAppSyncService } from "../../src/service/shop-app-sync.ts";
import {
  createBillingService,
  createMemoryBillingProvider,
} from "../../src/service/webhooks-and-billing.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, MINUTE, moderator, reviewInput, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const SENDER_SECRET = "redaction-sender-secret-32bytes!";

async function count(pool: pg.Pool, sql: string, params: readonly unknown[]): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(sql, [...params]);
  return rows[0]?.n ?? 0;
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

function createRequests(w: World) {
  return createRequestService({
    pool: w.pool,
    clock: w.clock,
    keyring,
    core: w.core,
    mailProvider: new CaptureMailProvider(),
    senderHmacSecret: SENDER_SECRET,
    appBaseUrl: "https://reviews.example.com",
  });
}

async function settleOutbox(core: ReviewCore, tenantId: string): Promise<void> {
  const open = await core.outbox(tenantId, { open: true });
  await core.markOutboxDone(
    tenantId,
    open.map((job) => job.id),
  );
}

async function markForRedaction(w: World, tenantId: string): Promise<void> {
  await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
    tenantId,
    w.clock.now(),
  ]);
  expect(await w.core.requestTenantRedaction(tenantId)).toBe(true);
}

async function redactedAt(w: World, tenantId: string): Promise<Date | null> {
  const { rows } = await w.pool.query<{ redactedAt: Date | null }>(
    `select redacted_at as "redactedAt" from tenant where id = $1`,
    [tenantId],
  );
  return rows[0]?.redactedAt ?? null;
}

describe("GDPR redaction completeness", () => {
  let w: World;
  let requests: ReturnType<typeof createRequestService>;

  beforeAll(async () => {
    w = await createWorld();
    requests = createRequests(w);
  });
  afterAll(() => w.close());

  async function enableRequests(tenantId: string, sms = false): Promise<void> {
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
        senderName: "Redact Store",
        senderDomain: "mail.redact-store.example.com",
        postalAddress: "100 Main St, Austin, TX 78701",
        senderAdapter: "capture",
        ...(sms ? { sms: { enabled: true } } : {}),
      },
    };
    const plan = await w.core.planProfile(tenantId, proposal);
    await w.core.applyProfile(tenantId, proposal, plan, lead);
  }

  async function publishedReview(tenantId: string, overrides = {}): Promise<string> {
    w.clock.advance(MINUTE);
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        order: { orderId: `order-${randomUUID()}`, lineItemId: "li-1" },
        ...overrides,
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${reviewId}`);
    return reviewId;
  }

  describe("processTenantRedaction", () => {
    it("deletes the redacted tenant's workflow, group, sync, export and billing rows and only those", async () => {
      const groups = createProductGroupService({ pool: w.pool, clock: w.clock });
      const billing = createBillingService({
        pool: w.pool,
        clock: w.clock,
        provider: createMemoryBillingProvider(),
      });
      const gone = await w.tenant();
      const kept = await w.tenant();
      const third = await w.tenant();

      const runs = new Map<string, string>();
      for (const tenant of [gone, kept]) {
        const runId = randomUUID();
        runs.set(tenant.id, runId);
        await w.pool.query(
          `insert into workflow_runs (run_id, workspace_id, workflow_name, idempotency_key, status, input_json)
           values ($1, $2, 'send_review_request', $3, 'sleeping', $4::jsonb)`,
          [runId, tenant.id, `req:${runId}`, JSON.stringify({ orderId: "ord-1" })],
        );
        await w.pool.query(
          "insert into workflow_steps (run_id, step_id, status) values ($1, 'evaluate', 'completed')",
          [runId],
        );
        await w.pool.query(
          "insert into workflow_signals (run_id, signal_name) values ($1, 'engagement')",
          [runId],
        );
        await w.pool.query(
          `insert into rating_sync_log (tenant_id, product_id, host, rating_json, rating_count, synced_at)
           values ($1, 'prod-1', 'shopify', '{"value":4}', 3, $2)`,
          [tenant.id, w.clock.now()],
        );
        await w.pool.query(
          `insert into product_rating_sync_state (tenant_id, product_id, synced_value, synced_at)
           values ($1, 'prod-1', '{"value":"4.0"}', $2)`,
          [tenant.id, w.clock.now()],
        );
        await w.pool.query(
          `insert into product_name (tenant_id, product_id, name, named_at)
           values ($1, 'prod-1', 'Blue mug', $2)`,
          [tenant.id, w.clock.now()],
        );
        await w.pool.query(
          `insert into syndication_export_log (tenant_id, channel, review_count, exported_at)
           values ($1, 'google_v2_4', 3, $2)`,
          [tenant.id, w.clock.now()],
        );
        await w.pool.query(
          `insert into sms_suppression (tenant_id, phone_hmac, reason, source)
           values ($1, $2, 'stop', 'twilio_inbound')`,
          [tenant.id, "c".repeat(64)],
        );
        await w.pool.query(
          `insert into sms_send_idempotency (tenant_id, idempotency_key, phone_hmac, state, provider)
           values ($1, 'sms:ord-1:first', $2, 'sent', 'twilio')`,
          [tenant.id, "c".repeat(64)],
        );
        await billing.recordSubscriptionUpdate(tenant.id, { planTier: "growth", status: "ACTIVE" });
        await groups.upsertGroup(tenant.id, { groupKey: "fam", scope: "sku_family", title: "Fam" });
        await groups.addMembers(tenant.id, "fam", [{ productId: "p-a" }, { productId: "p-b" }]);
        await w.pool.query(
          `insert into shop_app_sync_lease (tenant_id, product_id, lease_token, leased_until)
           values ($1, '101', gen_random_uuid(), now() + interval '1 minute'),
             ($1, '102', null, null)`,
          [tenant.id],
        );
      }
      const share = async (ownerId: string, targetId: string) => {
        const granted = await groups.grantShare(ownerId, {
          groupKey: "fam",
          targetTenantId: targetId,
          targetProductId: "p-target",
        });
        await groups.acceptShare(targetId, granted.id);
        return granted.id;
      };
      const outgoing = await share(gone.id, kept.id);
      const incoming = await share(kept.id, gone.id);
      const unrelated = await share(kept.id, third.id);

      const leases = async (tenantId: string) =>
        (
          await w.pool.query<{ productId: string; live: boolean }>(
            `select product_id as "productId", leased_until > now() as live
             from shop_app_sync_lease where tenant_id = $1 order by product_id`,
            [tenantId],
          )
        ).rows;
      const app = await reviewsAppPool(w.pool);
      try {
        const appCore = createReviewCore({ pool: app, clock: w.clock, keyring });
        const redact = () =>
          appCore.processTenantRedaction(gone.id, {
            drainCacheInvalidations: () => settleOutbox(appCore, gone.id),
          });
        await markForRedaction(w, gone.id);
        expect(await redact()).toMatchObject({ completed: false });
        expect(await redactedAt(w, gone.id)).toBeNull();
        expect(await leases(gone.id)).toEqual([{ productId: "101", live: true }]);

        await w.pool.query(
          "update shop_app_sync_lease set leased_until = now() - interval '1 second' where tenant_id = $1",
          [gone.id],
        );
        expect(await redact()).toMatchObject({ completed: true });
        expect(await redactedAt(w, gone.id)).toBeInstanceOf(Date);
        expect(await leases(gone.id)).toEqual([]);
        expect(await leases(kept.id)).toEqual([
          { productId: "101", live: true },
          { productId: "102", live: null },
        ]);

        const shopApp = createShopAppSyncService({
          pool: app,
          clock: w.clock,
          importer: { importNormalizedRows: () => Promise.reject(new Error("unused")) },
          resolveShopSession: () => Promise.reject(new Error("unused")),
        });
        await expect(shopApp.syncProductReviewsToShopApp(gone.id, "103")).rejects.toMatchObject({
          code: "illegal_transition",
        });
        expect(await leases(gone.id)).toEqual([]);
      } finally {
        await app.end();
      }

      const perTenant = async (tenantId: string) => {
        const runId = runs.get(tenantId) ?? "";
        return {
          workflowRuns: await count(
            w.pool,
            "select count(*)::int as n from workflow_runs where workspace_id = $1::text",
            [tenantId],
          ),
          workflowSteps: await count(
            w.pool,
            "select count(*)::int as n from workflow_steps where run_id = $1",
            [runId],
          ),
          workflowSignals: await count(
            w.pool,
            "select count(*)::int as n from workflow_signals where run_id = $1",
            [runId],
          ),
          ownedShares: await count(
            w.pool,
            "select count(*)::int as n from product_review_group_share where owner_tenant_id = $1",
            [tenantId],
          ),
          groups: await count(
            w.pool,
            "select count(*)::int as n from product_review_group where tenant_id = $1",
            [tenantId],
          ),
          members: await count(
            w.pool,
            "select count(*)::int as n from product_review_group_member where tenant_id = $1",
            [tenantId],
          ),
          ratingSync: await count(
            w.pool,
            "select count(*)::int as n from rating_sync_log where tenant_id = $1",
            [tenantId],
          ),
          ratingSyncState: await count(
            w.pool,
            "select count(*)::int as n from product_rating_sync_state where tenant_id = $1",
            [tenantId],
          ),
          names: await count(
            w.pool,
            "select count(*)::int as n from product_name where tenant_id = $1",
            [tenantId],
          ),
          exports: await count(
            w.pool,
            "select count(*)::int as n from syndication_export_log where tenant_id = $1",
            [tenantId],
          ),
          billing: await count(
            w.pool,
            "select count(*)::int as n from tenant_billing_subscription where tenant_id = $1",
            [tenantId],
          ),
          smsSuppression: await count(
            w.pool,
            "select count(*)::int as n from sms_suppression where tenant_id = $1",
            [tenantId],
          ),
          smsSends: await count(
            w.pool,
            "select count(*)::int as n from sms_send_idempotency where tenant_id = $1",
            [tenantId],
          ),
        };
      };
      expect(await perTenant(gone.id)).toEqual({
        workflowRuns: 0,
        workflowSteps: 0,
        workflowSignals: 0,
        ownedShares: 0,
        groups: 0,
        members: 0,
        ratingSync: 0,
        ratingSyncState: 0,
        names: 0,
        exports: 0,
        billing: 0,
        smsSuppression: 0,
        smsSends: 0,
      });
      expect(await perTenant(kept.id)).toEqual({
        workflowRuns: 1,
        workflowSteps: 1,
        workflowSignals: 1,
        ownedShares: 2,
        groups: 1,
        members: 2,
        ratingSync: 1,
        ratingSyncState: 1,
        names: 1,
        exports: 1,
        billing: 1,
        smsSuppression: 1,
        smsSends: 1,
      });

      const { rows: shares } = await w.pool.query<{
        id: string;
        status: string;
        revokedAt: Date | null;
      }>(
        `select id, status, revoked_at as "revokedAt" from product_review_group_share
         where id = any($1::uuid[]) order by id`,
        [[outgoing, incoming, unrelated]],
      );
      const byId = new Map(shares.map((row) => [row.id, row]));
      expect(byId.has(outgoing)).toBe(false);
      expect(byId.get(incoming)).toMatchObject({ status: "revoked", revokedAt: expect.any(Date) });
      expect(byId.get(unrelated)).toMatchObject({ status: "accepted", revokedAt: null });
    });

    it("defers completion while a lease that expired during the lease delete is still stored", async () => {
      const { id } = await w.tenant();
      await w.pool.query(
        `insert into shop_app_sync_lease (tenant_id, product_id, lease_token, leased_until)
         values ($1, '201', gen_random_uuid(), clock_timestamp() + interval '1.5 seconds'),
           ($1, '202', null, null)`,
        [id],
      );
      const liveLease = async () =>
        (
          await w.pool.query<{ live: boolean }>(
            `select leased_until > clock_timestamp() as live
             from shop_app_sync_lease where tenant_id = $1 and product_id = '201'`,
            [id],
          )
        ).rows[0]?.live;
      await markForRedaction(w, id);
      const holder = await w.pool.connect();
      try {
        await holder.query("begin");
        await holder.query(
          "select 1 from shop_app_sync_lease where tenant_id = $1 and product_id = '202' for update",
          [id],
        );
        const first = w.core.processTenantRedaction(id, {
          drainCacheInvalidations: () => settleOutbox(w.core, id),
        });
        await expect
          .poll(async () => {
            const { rows } = await w.pool.query<{ n: number }>(
              `select count(*)::int as n from pg_stat_activity
               where datname = current_database() and wait_event_type = 'Lock'`,
            );
            return rows[0]!.n;
          })
          .toBe(1);
        expect(await liveLease()).toBe(true);
        await expect.poll(liveLease, { timeout: 3000 }).toBe(false);
        await holder.query("commit");

        expect(await first).toMatchObject({ completed: false });
        expect(await redactedAt(w, id)).toBeNull();
      } finally {
        await holder.query("rollback").catch(() => {});
        holder.release();
      }
      expect(
        await w.core.processTenantRedaction(id, {
          drainCacheInvalidations: () => settleOutbox(w.core, id),
        }),
      ).toMatchObject({ completed: true });
      expect(
        await count(
          w.pool,
          "select count(*)::int as n from shop_app_sync_lease where tenant_id = $1",
          [id],
        ),
      ).toBe(0);
    });

    it("keeps a revocation-pending incentive until the host grant is gone, then deletes every issuance", async () => {
      const { id } = await w.tenant();
      const provider = createMemoryCouponProvider();
      const incentives = createIncentiveService({
        pool: w.pool,
        clock: w.clock,
        couponProvider: provider,
      });
      await incentives.upsertProgram(
        id,
        {
          enabled: true,
          rewardType: "percentage_off",
          rewardValue: 10,
          currencyCode: null,
          minOrderCents: null,
          codePrefix: "THANKS",
          expiresInDays: 14,
          requireMedia: false,
          disclosureText: DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
        },
        lead,
      );
      for (const orderId of ["o-1", "o-2"]) {
        const { reviewId } = await w.core.submitReview(
          id,
          // Repeated text is held by the duplicate check and earns nothing yet.
          reviewInput({
            content: { rating: 5, body: `The mug for ${orderId} holds tea.` },
            order: { orderId, lineItemId: `li-${orderId}` },
          }),
        );
        expect(await incentives.issueForReview(id, reviewId)).toMatchObject({ issued: true });
      }
      await markForRedaction(w, id);
      const issuances = () =>
        w.pool.query<{ state: string; revocationPending: boolean }>(
          `select state, revocation_pending as "revocationPending"
           from incentive_issuance where tenant_id = $1`,
          [id],
        );

      expect(
        await w.core.processTenantRedaction(id, {
          drainCacheInvalidations: () => settleOutbox(w.core, id),
          deleteHostGrant: async () => false,
        }),
      ).toMatchObject({ completed: false, remainingHostGrants: 1 });
      expect(await redactedAt(w, id)).toBeNull();
      const pending = await issuances();
      expect(pending.rows).toHaveLength(2);
      for (const row of pending.rows) {
        expect(row).toEqual({ state: "erased", revocationPending: true });
      }

      expect(
        await w.core.processTenantRedaction(id, {
          drainCacheInvalidations: () => settleOutbox(w.core, id),
          deleteHostGrant: async () => true,
        }),
      ).toMatchObject({ completed: true, remainingHostGrants: 0 });
      expect(await redactedAt(w, id)).toBeInstanceOf(Date);
      expect((await issuances()).rows).toEqual([]);
    });
  });

  describe("handleCustomerRedact", () => {
    it("scrubs a guest order matched by email and deletes its workflow runs and sender records", async () => {
      const { id } = await w.tenant();
      await enableRequests(id);
      const email = "redact.me@example.com";
      const orders: readonly OrderCreatedInput[] = [
        orderInput("ord-cust", { customerId: "cust-r", email }),
        orderInput("ord-guest", { customerId: null, email }),
        orderInput("ord-other", { customerId: "cust-o", email: "other@example.com" }),
      ];
      for (const order of orders) {
        await requests.recordOrderCreated(id, order);
        await requests.handleFulfillmentDelivered(id, order.orderId);
      }
      const runsFor = (orderId: string) =>
        count(
          w.pool,
          `select count(*)::int as n from workflow_runs
           where workspace_id = $1::text and input_json->>'orderId' = $2`,
          [id, orderId],
        );
      for (const order of orders) expect(await runsFor(order.orderId)).toBeGreaterThan(0);

      const feedback = async (to: string, messageId: string, profileId?: string) => {
        await requests.sender.handleFeedback({
          workspaceId: id,
          email: to,
          kind: "delivery",
          provider: "ses",
          providerMessageId: messageId,
          ...(profileId !== undefined ? { profileId } : {}),
        });
      };
      await feedback(email, "msg-by-email");
      await feedback("someone.else@example.com", "msg-by-profile", "cust-r");
      await feedback("other@example.com", "msg-unrelated", "cust-o");
      const otherHmac = deriveWorkspaceEmailHmac(SENDER_SECRET, id, "other@example.com");
      await w.pool.query(
        `insert into mail_feedback_dedupe (tenant_id, dedupe_key, record) values
           ($1, 'legacy-not-json-key', $2::jsonb),
           ($1, '{"not":"an array"}', '{"state":"completed"}'::jsonb),
           ($1, $3, '{"state":"completed"}'::jsonb)`,
        [
          id,
          JSON.stringify({ result: { event: { identity: { user_id: "cust-o" } } } }),
          JSON.stringify([id, "ses_tenant", "marketing", "delivery", "msg-manual", otherHmac]),
        ],
      );
      const dedupeKeys = async () => {
        const { rows } = await w.pool.query<{ key: string }>(
          "select dedupe_key as key from mail_feedback_dedupe where tenant_id = $1 order by dedupe_key",
          [id],
        );
        return rows.map((row) => row.key);
      };
      const before = await dedupeKeys();
      expect(before).toHaveLength(6);
      const emailHmac = deriveWorkspaceEmailHmac(SENDER_SECRET, id, email);
      const byEmailKey = before.find((key) => key.includes("msg-by-email"));
      const byProfileKey = before.find((key) => key.includes("msg-by-profile"));
      expect(byEmailKey && (JSON.parse(byEmailKey) as unknown[])[5]).toBe(emailHmac);
      expect(byProfileKey).toBeDefined();

      await w.pool.query(
        `insert into mail_send_idempotency (tenant_id, scoped_key, record) values
           ($1, $2, $3::jsonb), ($1, $4, $5::jsonb)`,
        [
          id,
          `${id}:pending-redacted`,
          JSON.stringify({ state: "completed", pendingEvent: { identity: { user_id: "cust-r" } } }),
          `${id}:pending-other`,
          JSON.stringify({ state: "completed", pendingEvent: { identity: { user_id: "cust-o" } } }),
        ],
      );

      const { scrubbedOrderIds } = await requests.handleCustomerRedact(id, "cust-r", email);
      expect(scrubbedOrderIds.toSorted()).toEqual(["ord-cust", "ord-guest"]);

      expect(await runsFor("ord-cust")).toBe(0);
      expect(await runsFor("ord-guest")).toBe(0);
      expect(await runsFor("ord-other")).toBeGreaterThan(0);

      const after = await dedupeKeys();
      expect(after).not.toContain(byEmailKey);
      expect(after).not.toContain(byProfileKey);
      expect(after).toEqual(before.filter((key) => key !== byEmailKey && key !== byProfileKey));

      const { rows: sends } = await w.pool.query<{ key: string }>(
        `select scoped_key as key from mail_send_idempotency
         where tenant_id = $1 and scoped_key like $2 order by scoped_key`,
        [id, `${id}:pending-%`],
      );
      expect(sends).toEqual([{ key: `${id}:pending-other` }]);
    });

    it("nulls the phone ciphertext and SMS consent and drops the SMS send records, keeping opt-outs", async () => {
      const { id } = await w.tenant();
      await enableRequests(id, true);
      const withPhone = { phone: "+15550100001", hasSmsConsent: true };
      await requests.recordOrderCreated(
        id,
        orderInput("ord-sms", { customerId: "cust-sms", ...withPhone }),
      );
      await requests.recordOrderCreated(id, orderInput("ord-sms-live", withPhone));
      for (const key of ["sms:ord-sms:first", "sms:ord-sms:reminder", "sms:ord-sms-live:first"]) {
        await w.pool.query(
          `insert into sms_send_idempotency (tenant_id, idempotency_key, phone_hmac, state, provider)
           values ($1, $2, $3, 'sent', 'capture')`,
          [id, key, "d".repeat(64)],
        );
      }
      await w.pool.query(
        `insert into sms_suppression (tenant_id, phone_hmac, reason, source)
         values ($1, $2, 'stop', 'twilio_inbound')`,
        [id, "d".repeat(64)],
      );

      await requests.handleCustomerRedact(id, "cust-sms", "ord-sms@example.com");

      const { rows: orders } = await w.pool.query(
        `select order_id, recipient_phone_enc is not null as phone,
           recipient_phone_enc_key_id is not null as key, has_sms_consent as consent
         from review_request_order where tenant_id = $1 order by order_id`,
        [id],
      );
      expect(orders).toEqual([
        { order_id: "ord-sms", phone: false, key: false, consent: false },
        { order_id: "ord-sms-live", phone: true, key: true, consent: true },
      ]);
      const { rows: sends } = await w.pool.query(
        "select idempotency_key from sms_send_idempotency where tenant_id = $1",
        [id],
      );
      expect(sends).toEqual([{ idempotency_key: "sms:ord-sms-live:first" }]);
      expect(
        await count(w.pool, "select count(*)::int as n from sms_suppression where tenant_id = $1", [
          id,
        ]),
      ).toBe(1);
    });

    it("keeps a scrubbed order scrubbed when orders/create is replayed, and still updates a live order", async () => {
      const { id } = await w.tenant();
      const email = "replayed@example.com";
      const scrubbed = orderInput("ord-replay", { customerId: "cust-replay", email });
      await requests.recordOrderCreated(id, scrubbed);
      await requests.recordOrderCreated(id, orderInput("ord-live"));
      const { scrubbedOrderIds } = await requests.handleCustomerRedact(id, "cust-replay", email);
      expect(scrubbedOrderIds).toEqual(["ord-replay"]);

      await requests.recordOrderCreated(id, scrubbed);
      await requests.recordOrderCreated(
        id,
        orderInput("ord-live", { displayName: "Pat Renamed", customerId: "cust-live-2" }),
      );

      const read = async (orderId: string) => {
        const { rows } = await w.pool.query<{
          customerId: string | null;
          emailHmac: string | null;
          recipientEmailEnc: string | null;
          authorDisplayName: string | null;
          revokedAt: Date | null;
        }>(
          `select customer_id as "customerId", email_hmac as "emailHmac",
             recipient_email_enc as "recipientEmailEnc", author_display_name as "authorDisplayName",
             revoked_at as "revokedAt"
           from review_request_order where tenant_id = $1 and order_id = $2`,
          [id, orderId],
        );
        return rows[0];
      };
      expect(await read("ord-replay")).toEqual({
        customerId: null,
        emailHmac: null,
        recipientEmailEnc: null,
        authorDisplayName: null,
        revokedAt: expect.any(Date),
      });
      expect(await read("ord-live")).toMatchObject({
        customerId: "cust-live-2",
        authorDisplayName: "Pat Renamed",
        emailHmac: expect.any(String),
        recipientEmailEnc: expect.any(String),
        revokedAt: null,
      });
    });
  });

  describe("finalizeErasure", () => {
    it("deletes the reply send-idempotency key of each erased reply and keeps another review's", async () => {
      const { id } = await w.tenant();
      const replies = createReplyService({
        pool: w.pool,
        clock: w.clock,
        sender: requests.sender,
        keyring,
        senderHmacSecret: SENDER_SECRET,
      });
      const erased = await publishedReview(id);
      const kept = await publishedReview(id);
      const replyTo = async (reviewId: string) =>
        replies.postReply(
          id.toUpperCase(),
          reviewId,
          {
            body: "We sent a replacement.",
            shownOnSite: false,
            emailed: true,
            recipientEmail: "sam@example.com",
          },
          moderator,
        );
      const erasedReply = await replyTo(erased);
      const legacyReply = await replyTo(erased);
      const legacyKey = `${id}:reply:${legacyReply.id}`;
      await w.pool.query(
        "update mail_send_idempotency set scoped_key=$3 where tenant_id=$1 and scoped_key=$2",
        [id, `${legacyKey}:${erased}`, legacyKey],
      );
      const keptReply = await replyTo(kept);
      const replyKeys = async () => {
        const { rows } = await w.pool.query<{ key: string }>(
          `select scoped_key as key from mail_send_idempotency
           where tenant_id = $1 and scoped_key like $2 order by scoped_key`,
          [id, `${id}:reply:%`],
        );
        return rows.map((row) => row.key);
      };
      expect(await replyKeys()).toEqual(
        [
          `${id}:reply:${erasedReply.id}:${erased}`,
          legacyKey,
          `${id}:reply:${keptReply.id}:${kept}`,
        ].toSorted(),
      );

      await w.core.eraseReview(id, erased);
      await settleOutbox(w.core, id);
      await w.core.finalizeErasure(id.toUpperCase(), erased.toUpperCase());

      expect(await replyKeys()).toEqual([`${id}:reply:${keptReply.id}:${kept}`]);
    });
  });

  describe("batch erasure under concurrency", () => {
    it("processTenantRedaction finishes when the hook erases the next review first", async () => {
      const { id } = await w.tenant();
      for (const orderId of ["o-1", "o-2", "o-3", "o-4"]) {
        await w.core.submitReview(id, reviewInput({ order: { orderId, lineItemId: "li-1" } }));
      }
      const { rows } = await w.pool.query<{ id: string }>(
        "select id from review where tenant_id = $1 order by id",
        [id],
      );
      const ordered = rows.map((row) => row.id);
      await markForRedaction(w, id);
      const raced: string[] = [];
      const result = await w.core.processTenantRedaction(id, {
        drainCacheInvalidations: () => settleOutbox(w.core, id),
        onReviewErased: async (reviewId) => {
          const next = ordered[ordered.indexOf(reviewId) + 1];
          if (next !== undefined && !raced.includes(next)) {
            raced.push(next);
            await w.core.eraseReview(id, next);
          }
        },
      });
      expect(raced).toEqual(ordered.slice(1));
      expect(result).toMatchObject({ completed: true, remainingReviews: 0 });
      const states = await w.pool.query<{ state: string; scrubbed: boolean }>(
        `select state, scrubbed_at is not null as scrubbed from review where tenant_id = $1`,
        [id],
      );
      expect(states.rows).toEqual(ordered.map(() => ({ state: "erased", scrubbed: true })));
    });

    it("core.eraseReview on an already erased review still throws illegal_transition", async () => {
      const { id } = await w.tenant();
      const { reviewId } = await w.core.submitReview(id, reviewInput());
      await w.core.eraseReview(id, reviewId);
      await expect(w.core.eraseReview(id, reviewId)).rejects.toMatchObject({
        code: "illegal_transition",
      });
    });

    it("parallel eraseReviewsFor* calls over the same reviews all resolve", async () => {
      const { id } = await w.tenant();
      const calls: readonly ((orderIds: readonly string[]) => Promise<string[]>)[] = [
        () => w.core.eraseReviewsForCustomer(id, "cust-par"),
        () => w.core.eraseReviewsForEmail(id, "par@example.com"),
        (orderIds) => w.core.eraseReviewsForOrders(id, orderIds),
      ];
      for (let round = 0; round < 8; round++) {
        for (const [index, call] of calls.entries()) {
          const orderIds: string[] = [];
          for (let n = 0; n < 3; n++) {
            const orderId = `par-${round}-${index}-${n}`;
            orderIds.push(orderId);
            await w.core.submitReview(
              id,
              reviewInput({
                author: { customerId: "cust-par", displayName: "Par", email: "par@example.com" },
                order: { orderId, lineItemId: "li-1" },
              }),
            );
          }
          const results = await Promise.all([call(orderIds), call(orderIds)]);
          expect(new Set(results.flat()).size).toBe(3);
          expect(
            await count(
              w.pool,
              "select count(*)::int as n from review where tenant_id = $1 and state <> 'erased'",
              [id],
            ),
          ).toBe(0);
        }
      }
    });
  });
});

describe("batch erasure when a second connection erases a selected review first", () => {
  let interject: (() => Promise<void>) | null = null;
  let w: World;
  let rival: ReviewCore;

  beforeAll(async () => {
    w = await createWorld({
      beforeCommit: async () => {
        const run = interject;
        interject = null;
        if (run) await run();
      },
    });
    rival = createReviewCore({ pool: w.pool, clock: w.clock, keyring });
  });
  afterAll(() => w.close());

  async function seed(tenantId: string, prefix: string): Promise<string[]> {
    const ids: string[] = [];
    for (let n = 0; n < 3; n++) {
      const { reviewId } = await w.core.submitReview(
        tenantId,
        reviewInput({
          author: { customerId: "cust-race", displayName: "Race", email: "race@example.com" },
          order: { orderId: `${prefix}-${n}`, lineItemId: "li-1" },
        }),
      );
      ids.push(reviewId);
    }
    return ids;
  }

  const cases = [
    [
      "eraseReviewsForCustomer",
      (core: ReviewCore, tenantId: string) => core.eraseReviewsForCustomer(tenantId, "cust-race"),
    ],
    [
      "eraseReviewsForEmail",
      (core: ReviewCore, tenantId: string) =>
        core.eraseReviewsForEmail(tenantId, "race@example.com"),
    ],
    [
      "eraseReviewsForOrders",
      (core: ReviewCore, tenantId: string) =>
        core.eraseReviewsForOrders(tenantId, ["race-0", "race-1", "race-2"]),
    ],
  ] as const;

  it.each(cases)(
    "%s skips the review erased between selection and the loop",
    async (_name, erase) => {
      const { id } = await w.tenant();
      const ids = await seed(id, "race");
      const stolen = ids[1] ?? "";
      let interjected = false;
      interject = async () => {
        interjected = true;
        await rival.eraseReview(id, stolen);
      };
      const erased = await erase(w.core, id);
      expect(interjected).toBe(true);
      expect(erased.toSorted()).toEqual(ids.toSorted());
      const { rows } = await w.pool.query<{ state: string }>(
        "select state from review where tenant_id = $1",
        [id],
      );
      expect(rows).toEqual(ids.map(() => ({ state: "erased" })));
    },
  );
});

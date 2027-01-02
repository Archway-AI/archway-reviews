// R4 group C: an uninstalled, redacting or redacted shop gets no new review request, no live
// invitation email and no reminder, and no suppression comes back once shop/redact begins. Every
// writer here locks the tenant row before a child row, the order an uninstall and shop/redact use.
import { randomUUID } from "node:crypto";
import {
  CaptureMailProvider,
  deriveWorkspaceEmailHmac,
  deriveWorkspaceHmacKey,
  mintUnsubscribeToken,
  type SendIdempotencyStore,
} from "@archwayai/sender-port";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createBillingService } from "../../src/service/webhooks-and-billing.ts";
import { upsertProgram } from "../../src/store/incentives.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createPgSendIdempotencyStore } from "../../src/service/sender-stores.ts";
import { lockInvitationAddress } from "../../src/store/requests.ts";
import { createWorld, DAY, lead, reviewInput, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const SENDER_SECRET = "r4c-request-fencing-sender-32b!!";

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

const ENDINGS = {
  uninstalled: "update tenant set uninstalled_at = now() where id = $1",
  redacting: "update tenant set uninstalled_at = now(), redact_requested_at = now() where id = $1",
  redacted:
    "update tenant set uninstalled_at = now(), redact_requested_at = now(), redacted_at = now() where id = $1",
} as const;
type Ending = keyof typeof ENDINGS;
const endings = Object.keys(ENDINGS) as Ending[];

describe("R4 group C: review requests and invitation dispatch on an ended shop", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function count(sql: string, params: readonly unknown[]): Promise<number> {
    const { rows } = await w.pool.query<{ n: number }>(sql, [...params]);
    return rows[0]!.n;
  }

  const suppressionsOf = async (tenantId: string) => ({
    legacy: await count("select count(*)::int as n from suppression where tenant_id = $1", [
      tenantId,
    ]),
    sender: await count("select count(*)::int as n from mail_suppression_v2 where tenant_id = $1", [
      tenantId,
    ]),
  });

  function unsubscribeToken(tenantId: string, email: string): string {
    return mintUnsubscribeToken(
      {
        workspaceId: tenantId,
        emailHmac: deriveWorkspaceEmailHmac(SENDER_SECRET, tenantId, email),
        nowSec: Math.floor(w.clock.now().getTime() / 1000),
      },
      deriveWorkspaceHmacKey(SENDER_SECRET, tenantId),
    );
  }

  /**
   * An active shop with one recorded order. `onDispatchStarted` runs right before this shop's first
   * invitation reaches the provider; `onSent` runs once the provider accepted it, before the result
   * is recorded. `processDueJobs` also runs other shops' due jobs, so the hooks check the shop.
   */
  async function shop(
    hooks: {
      readonly host?: "shopify" | "commerce";
      readonly onDispatchStarted?: () => Promise<void>;
      readonly onSent?: () => Promise<void>;
      readonly billing?: ReturnType<typeof createBillingService>;
    } = {},
  ) {
    const { id } = hooks.host
      ? await w.core.createTenant({ host: hooks.host, shopKey: randomUUID() + ".example.com" })
      : await w.tenant();
    let dispatched = false;
    let sent = false;
    const proposal = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      requestPolicy: {
        enabled: true,
        delayBasis: "delivered",
        delayDays: 7,
        fallbackDays: 14,
        reminders: 1,
        reminderDelayDays: 3,
        dedupWindowDays: 7,
        consentMode: "subscribed_only",
        excludedProductIds: [],
        senderName: "Test Store",
        senderDomain: "mail.test-store.example.com",
        postalAddress: "100 Main St, Austin, TX 78701",
        senderAdapter: "capture",
      },
    } as const;
    await w.core.applyProfile(id, proposal, await w.core.planProfile(id, proposal), lead);
    const capture = new CaptureMailProvider();
    const store = createPgSendIdempotencyStore(w.pool, w.clock);
    const idempotencyStore: SendIdempotencyStore = {
      runOnce: (key, run) =>
        store.runOnce(key, (ctx) =>
          run({
            ...ctx,
            async markDispatchStarted(params) {
              await ctx.markDispatchStarted(params);
              if (params.workspaceId !== id || dispatched) return;
              dispatched = true;
              await hooks.onDispatchStarted?.();
            },
          }),
        ),
    };
    const { billing } = hooks;
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: capture,
      ...(billing
        ? {
            getEntitlements: async (tenantId: string) =>
              (await billing.getSubscription(tenantId)).entitlements,
            getEntitlementsInTx: billing.entitlementsInTx,
          }
        : {}),
      idempotencyStore,
      onMessagingEvent: async (event) => {
        if (event.event_name !== "message_sent" || event.tenant_id !== id || sent) return;
        sent = true;
        await hooks.onSent?.();
      },
      senderHmacSecret: SENDER_SECRET,
      appBaseUrl: "https://reviews.example.com",
    });
    const n = randomUUID();
    const orderId = `ord-${n}`;
    const customerId = `cust-${n}`;
    const email = `buyer-${n}@example.com`;
    await requests.recordOrderCreated(id, {
      orderId,
      customerId,
      email,
      displayName: "Buyer",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: `li-${n}`, productId: `prod-${n}`, title: "Mug", imageUrl: null }],
    });
    return {
      id,
      orderId,
      customerId,
      email,
      requests,
      proposal,
      end: (ending: Ending) => w.pool.query(ENDINGS[ending], [id]),
      sentTo: () => capture.sent.filter((message) => message.toEmail === email),
      requestRows: async () =>
        (
          await w.pool.query<{ step: string; state: string; exitReason: string | null }>(
            `select step::text, state::text, exit_reason::text as "exitReason"
             from request where tenant_id = $1 order by step`,
            [id],
          )
        ).rows,
      runOutputs: async () =>
        (
          await w.pool.query<{ output: unknown }>(
            `select output_json as output from workflow_runs
             where workspace_id = $1 and workflow_name = 'reviews.send_request'
             order by idempotency_key`,
            [id],
          )
        ).rows.map((row) => row.output),
      runCount: () =>
        count("select count(*)::int as n from workflow_runs where workspace_id = $1", [id]),
      orderMarks: async () =>
        (
          await w.pool.query<{ delivered: Date | null; fulfilled: Date | null }>(
            `select delivered_at as delivered, fulfilled_at as fulfilled
             from review_request_order where tenant_id = $1 and order_id = $2`,
            [id, orderId],
          )
        ).rows[0],
    };
  }

  /**
   * Holds the tenant row as an uninstall or shop/redact does. Once another backend queues behind
   * it, takes the given child rows without waiting, ends the shop and commits. Taking them only
   * succeeds when the waiting writer locked none of them before it reached the tenant row.
   */
  function holdTenantThenEnd(
    tenantId: string,
    ending: Ending,
    takeChildren: (holder: pg.PoolClient) => Promise<unknown>,
  ) {
    let outcome: Promise<unknown> = Promise.resolve("never held");
    return {
      async start() {
        const holder = await w.pool.connect();
        await holder.query("begin");
        await holder.query("select 1 from tenant where id = $1 for update", [tenantId]);
        outcome = (async () => {
          try {
            await waitForLockWaiter(w.pool);
            await takeChildren(holder);
            await holder.query(ENDINGS[ending], [tenantId]);
            await holder.query("commit");
            return "ended";
          } finally {
            await holder.query("rollback").catch(() => {});
            holder.release();
          }
        })().catch((error: unknown) => error);
      },
      outcome: () => outcome,
    };
  }

  describe("scheduling a review request", () => {
    it.each(endings)(
      "a %s shop gets no request row, no workflow run and no email from a fulfillment",
      async (ending) => {
        const t = await shop();
        await t.end(ending);

        await expect(t.requests.handleFulfillmentDelivered(t.id, t.orderId)).resolves.toBe(
          undefined,
        );
        await expect(t.requests.handleOrderFulfilled(t.id, t.orderId)).resolves.toBe(undefined);

        expect(await t.requestRows()).toEqual([]);
        expect(await t.runCount()).toBe(0);
        expect(await t.orderMarks()).toEqual({ delivered: null, fulfilled: null });
        w.clock.advance(30 * DAY);
        await t.requests.processDueJobs("r4c");
        expect(t.sentTo()).toEqual([]);
      },
    );

    it("a fulfillment that races an uninstall waits on the tenant row before the order row", async () => {
      const t = await shop();
      const hold = holdTenantThenEnd(t.id, "uninstalled", (holder) =>
        holder.query(
          `select 1 from review_request_order where tenant_id = $1 and order_id = $2
           for update nowait`,
          [t.id, t.orderId],
        ),
      );
      await hold.start();

      await expect(t.requests.handleFulfillmentDelivered(t.id, t.orderId)).resolves.toBe(undefined);

      expect(await hold.outcome()).toBe("ended");
      expect(await t.requestRows()).toEqual([]);
      expect(await t.runCount()).toBe(0);
      expect(await t.orderMarks()).toEqual({ delivered: null, fulfilled: null });
    });

    it("an active shop still gets its request scheduled", async () => {
      const t = await shop();
      await t.requests.handleFulfillmentDelivered(t.id, t.orderId);
      expect(await t.requestRows()).toEqual([
        { step: "first", state: "scheduled", exitReason: null },
      ]);
      w.clock.advance(7 * DAY);
      await t.requests.processDueJobs("r4c");
      expect(t.sentTo()).toHaveLength(1);
    });
  });

  describe("invitation dispatch", () => {
    it.each(["downgrade", "disable", "edit", "same terms", "disclosure"] as const)(
      "checks the rendered offer after the sender claim (%s)",
      async (change) => {
        const billing = createBillingService({ pool: w.pool, clock: w.clock });
        const updatedAt = w.clock.now();
        const save = (tenantId: string, changed: boolean) =>
          withTenantTransaction(w.pool, tenantId, (db) =>
            upsertProgram(
              db,
              tenantId,
              {
                enabled: !(changed && change === "disable"),
                rewardType: "percentage_off",
                rewardValue: changed && change === "edit" ? 20 : 10,
                currencyCode: null,
                minOrderCents: null,
                codePrefix: "THANKS",
                expiresInDays: 30,
                requireMedia: false,
                disclosureText: renderStructuredIncentiveDisclosure({
                  rewardType: "percentage_off",
                  rewardValue: 10,
                  currencyCode: null,
                  requireMedia: false,
                  presetId: changed && change === "disclosure" ? "concise" : "standard",
                }),
              },
              changed && change === "same terms" ? w.clock.now() : updatedAt,
            ),
          );
        let claimed = false;
        const t = await shop({
          billing,
          onDispatchStarted: async () => {
            if (change === "downgrade") {
              await billing.recordSubscriptionUpdate(t.id, { planTier: "free", status: "active" });
            } else {
              await save(t.id, true);
            }
            claimed = true;
          },
        });
        await billing.recordSubscriptionUpdate(t.id, { planTier: "growth", status: "active" });
        await save(t.id, false);
        await t.requests.handleFulfillmentDelivered(t.id, t.orderId);
        w.clock.advance(7 * DAY);
        await t.requests.processDueJobs("dispatch");
        expect(claimed).toBe(true);
        expect((await billing.getSubscription(t.id)).entitlements).toMatchObject({
          active: true,
          capabilities: { incentiveCoupons: change !== "downgrade" },
        });
        expect(await suppressionsOf(t.id)).toEqual({ legacy: 0, sender: 0 });
        if (change === "same terms") {
          expect(t.sentTo()).toHaveLength(1);
          return;
        }
        expect(t.sentTo()).toHaveLength(0);
        expect(await t.requestRows()).toEqual([
          { step: "first", state: "not_requested", exitReason: "paused" },
        ]);
        expect(
          await count(
            "select count(*)::int as n from request where tenant_id=$1 and sent_at is not null",
            [t.id],
          ),
        ).toBe(0);
        await save(t.id, false);
        w.clock.advance(7 * DAY);
        await t.requests.processDueJobs("restored");
        expect(t.sentTo()).toHaveLength(0);
      },
    );
    it("withholds a claimed email when the same customer reviews the product before transport", async () => {
      let reviewed = false;
      const t = await shop({
        onDispatchStarted: async () => {
          await w.core.submitReview(
            t.id,
            reviewInput({
              subject: { kind: "product", productId: t.orderId.replace("ord-", "prod-") },
              content: { rating: 5, body: "I like the handle." },
              author: { customerId: t.customerId, email: "changed@example.com" },
            }),
          );
          reviewed = true;
        },
      });
      await t.requests.handleFulfillmentDelivered(t.id, t.orderId);
      w.clock.advance(7 * DAY);
      await t.requests.processDueJobs("dispatch");
      expect(reviewed).toBe(true);
      w.clock.advance(10 * DAY);
      await t.requests.processDueJobs("retry");
      expect(t.sentTo()).toHaveLength(0);
      expect(await t.requestRows()).toEqual([
        { step: "first", state: "not_requested", exitReason: "already_reviewed" },
      ]);
      const receipt = await w.pool.query(
        `select r.sent_at, m.record->>'state' as status, m.record->'result'->>'requestExitReason' as reason
         from request r join mail_send_idempotency m using (tenant_id) where r.tenant_id=$1`,
        [t.id],
      );
      expect(receipt.rows).toEqual([
        { sent_at: null, status: "completed", reason: "already_reviewed" },
      ]);
    });
    it.each(["shopify", "commerce"] as const)(
      "rechecks the ordered selection after %s changes a claimed invitation",
      async (host) => {
        const mug = { lineItemId: "m", productId: "mug", title: "Mug", imageUrl: null };
        const cup = { lineItemId: "c", productId: "cup", title: "Cup", imageUrl: null };
        const plate = { lineItemId: "p", productId: "plate", title: "Plate", imageUrl: null };
        for (const [items, allowed] of [
          [[cup, mug, plate], false],
          [[plate, mug, cup], false],
          [[{ ...mug, variantId: "new-size" }, cup, plate], false],
          [[mug, cup, { ...plate, title: "Small plate" }], true],
          [[mug, cup, plate], true],
        ] as const) {
          let replaced = false;
          const t = await shop({
            host,
            onDispatchStarted: async () => {
              await record(items);
              replaced = true;
            },
          });
          const policy = {
            ...t.proposal,
            requestPolicy: { ...t.proposal.requestPolicy, maxProductsPerRequest: 2 },
          };
          await w.core.applyProfile(t.id, policy, await w.core.planProfile(t.id, policy), lead);
          const record = (lines: typeof items) =>
            t.requests.recordOrderCreated(t.id, {
              orderId: t.orderId,
              customerId: t.customerId,
              email: t.email,
              hasMarketingConsent: true,
              isTestOrder: false,
              items: lines,
            });
          await record([mug, cup, plate]);
          await t.requests.handleFulfillmentDelivered(t.id, t.orderId);
          w.clock.advance(7 * DAY);
          await t.requests.processDueJobs("dispatch");
          expect(replaced).toBe(true);
          expect(t.sentTo()).toHaveLength(allowed ? 1 : 0);
          if (allowed) continue;
          expect(await t.requestRows()).toEqual([
            { step: "first", state: "not_requested", exitReason: "paused" },
          ]);
          await record([mug, cup, plate]);
          await t.requests.processDueJobs("retry");
          expect(t.sentTo()).toHaveLength(0);
        }
      },
    );
    it.each(["canceled", "test order", "replaced item", "paused", "excluded"])(
      "withholds the rendered invitation if the order or policy changed at dispatch (%s)",
      async (change) => {
        let changed = false;
        const t = await shop({
          onDispatchStarted: async () => {
            if (change === "canceled") {
              await t.requests.handleOrderCancelled(t.id, t.orderId);
            } else if (change === "test order" || change === "replaced item") {
              await t.requests.recordOrderCreated(t.id, {
                orderId: t.orderId,
                customerId: t.customerId,
                email: t.email,
                hasMarketingConsent: true,
                isTestOrder: change === "test order",
                items:
                  change === "test order"
                    ? []
                    : [{ lineItemId: "li-new", productId: "new", title: "Plate", imageUrl: null }],
              });
            } else {
              const update = {
                ...t.proposal,
                requestPolicy: {
                  ...t.proposal.requestPolicy,
                  enabled: change !== "paused",
                  excludedProductIds:
                    change === "excluded" ? [t.orderId.replace("ord-", "prod-")] : [],
                },
              };
              await w.core.applyProfile(t.id, update, await w.core.planProfile(t.id, update), lead);
            }
            changed = true;
          },
        });
        await t.requests.handleFulfillmentDelivered(t.id, t.orderId);
        w.clock.advance(7 * DAY);
        await t.requests.processDueJobs("dispatch");
        expect(changed).toBe(true);
        w.clock.advance(10 * DAY);
        await t.requests.processDueJobs("retry");
        expect(t.sentTo()).toEqual([]);
        expect(await t.requestRows()).toEqual([
          {
            step: "first",
            state: "not_requested",
            exitReason: change === "canceled" ? "order_cancelled" : "paused",
          },
        ]);
        const receipt = await w.pool.query(
          `select r.sent_at, m.record->>'state' as status, m.record->'result'->>'status' as result
           from request r join mail_send_idempotency m using (tenant_id) where r.tenant_id=$1`,
          [t.id],
        );
        expect(receipt.rows).toEqual([
          { sent_at: null, status: "completed", result: "paused_deliverability" },
        ]);
      },
    );

    it.each(["uninstalled", "redacting"] as const)(
      "a shop %s right before the provider call gets no email, and dispatch waits on the tenant row before the order row",
      async (ending) => {
        let hold: ReturnType<typeof holdTenantThenEnd> | undefined;
        const t = await shop({
          onDispatchStarted: async () => {
            await hold!.start();
          },
        });
        hold = holdTenantThenEnd(t.id, ending, (holder) =>
          holder.query(
            `select 1 from review_request_order where tenant_id = $1 and order_id = $2
             for update nowait`,
            [t.id, t.orderId],
          ),
        );
        await t.requests.handleFulfillmentDelivered(t.id, t.orderId);
        w.clock.advance(7 * DAY);
        await t.requests.processDueJobs("r4c");

        expect(await hold.outcome()).toBe("ended");
        expect(t.sentTo()).toEqual([]);
        expect(await t.runOutputs()).toEqual([{ action: "exit", reason: "paused" }]);
        const rows = await t.requestRows();
        expect(rows.map((row) => row.step)).toEqual(["first"]);
        if (ending === "uninstalled") {
          expect(rows).toEqual([{ step: "first", state: "not_requested", exitReason: "paused" }]);
        }
      },
    );
  });

  describe("recording the send result", () => {
    it.each(["uninstalled", "redacting"] as const)(
      "a shop %s after the provider accepted the email gets no reminder, and the result waits on the tenant row before the request row",
      async (ending) => {
        let hold: ReturnType<typeof holdTenantThenEnd> | undefined;
        const t = await shop({
          onSent: async () => {
            await hold!.start();
          },
        });
        hold = holdTenantThenEnd(t.id, ending, (holder) =>
          holder.query("select 1 from request where tenant_id = $1 for update nowait", [t.id]),
        );
        await t.requests.handleFulfillmentDelivered(t.id, t.orderId);
        w.clock.advance(7 * DAY);
        await t.requests.processDueJobs("r4c");

        expect(await hold.outcome()).toBe("ended");
        expect(t.sentTo()).toHaveLength(1);
        const rows = await t.requestRows();
        expect(rows.map((row) => row.step)).toEqual(["first"]);
        if (ending === "uninstalled") {
          expect(rows).toEqual([{ step: "first", state: "sent", exitReason: null }]);
        }
        expect(await t.runCount()).toBe(1);
        w.clock.advance(30 * DAY);
        await t.requests.processDueJobs("r4c");
        expect(t.sentTo()).toHaveLength(1);
      },
    );
  });

  describe("suppressions", () => {
    it.each(endings)(
      "a one-click unsubscribe on a %s shop is kept only until shop/redact begins",
      async (ending) => {
        const t = await shop();
        await t.end(ending);
        const result = await t.requests.handleOneClickUnsubscribe(unsubscribeToken(t.id, t.email));
        expect(result).toEqual({ ok: true, tenantId: t.id });
        expect((await suppressionsOf(t.id)).sender).toBe(ending === "uninstalled" ? 1 : 0);
      },
    );

    it("a one-click unsubscribe that races shop/redact waits on the tenant row before the address lock", async () => {
      const t = await shop();
      const senderHash = deriveWorkspaceEmailHmac(SENDER_SECRET, t.id, t.email);
      const hold = holdTenantThenEnd(t.id, "redacting", (holder) =>
        lockInvitationAddress(holder, t.id, senderHash),
      );
      await hold.start();

      const result = await t.requests.handleOneClickUnsubscribe(unsubscribeToken(t.id, t.email));

      expect(await hold.outcome()).toBe("ended");
      expect(result).toEqual({ ok: true, tenantId: t.id });
      expect((await suppressionsOf(t.id)).sender).toBe(0);
    });

    it.each(endings)(
      "customers/redact on a %s shop scrubs the order and writes suppressions only until shop/redact begins",
      async (ending) => {
        const t = await shop();
        await t.end(ending);

        await t.requests.handleCustomerRedact(t.id, t.customerId, t.email);
        await t.requests.handleCustomerRedact(t.id, `cust-${randomUUID()}`, null);

        expect(
          await count(
            `select count(*)::int as n from review_request_order
             where tenant_id = $1 and recipient_email_enc is not null`,
            [t.id],
          ),
        ).toBe(0);
        expect(await suppressionsOf(t.id)).toEqual(
          ending === "uninstalled" ? { legacy: 2, sender: 1 } : { legacy: 0, sender: 0 },
        );
      },
    );
  });
});

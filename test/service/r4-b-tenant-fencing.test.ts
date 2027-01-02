// R4 group B: an uninstalled, redacting or redacted shop gets no new billing, widget-refresh,
// incentive or attribution writes, and every writer here locks the tenant row before a child row.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import { createAttributionService } from "../../src/service/attribution.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createIncentiveService } from "../../src/service/incentives.ts";
import { enqueueWidgetRefresh } from "../../src/service/rating-sync.ts";
import {
  createBillingService,
  createMemoryBillingProvider,
  type BillingProvider,
} from "../../src/service/webhooks-and-billing.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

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
const endings = Object.entries(ENDINGS) as [keyof typeof ENDINGS, string][];

const KEY = "r4b-attribution-session-hash-key-0123456789";
const PROGRAM = {
  enabled: true,
  rewardType: "percentage_off",
  rewardValue: 10,
  minOrderCents: null,
  codePrefix: "THANKS",
  expiresInDays: 30,
  requireMedia: false,
  disclosureText: renderStructuredIncentiveDisclosure({
    rewardType: "percentage_off",
    rewardValue: 10,
    requireMedia: false,
    presetId: "standard",
  }),
} as const;

describe("R4 group B tenant lifecycle fencing", () => {
  let w: World;
  let provider: ReturnType<typeof createMemoryBillingProvider>;
  let billing: ReturnType<typeof createBillingService>;
  beforeAll(async () => {
    w = await createWorld();
    provider = createMemoryBillingProvider();
    billing = createBillingService({ pool: w.pool, clock: w.clock, provider });
  });
  afterAll(() => w.close());

  const end = (id: string, sql: string) => w.pool.query(sql, [id]);
  const refreshJobs = async (id: string) =>
    Number(
      (
        await w.pool.query<{ n: string }>(
          "select count(*) n from outbox where tenant_id = $1 and kind = 'rewrite_widget_metafield'",
          [id],
        )
      ).rows[0]!.n,
    );
  /** A shop with one published review and every open job settled, so a refresh has work to do. */
  async function shopWithPublishedReview() {
    const { id } = await w.tenant();
    const { reviewId } = await w.core.submitReview(
      id,
      reviewInput({ subject: { kind: "product", productId: "p-refresh" } }),
    );
    await w.decide(id, reviewId, { action: "publish" }, lead, `p-${reviewId}`);
    await w.core.markOutboxDone(
      id,
      (await w.core.outbox(id)).map((job) => job.id),
    );
    return id;
  }
  const refresh = (id: string) =>
    withTenantTransaction(w.pool, id, (db) =>
      enqueueWidgetRefresh(db, id, ["p-refresh"], w.clock.now(), "qa_erased"),
    );
  const incentives = () => createIncentiveService({ pool: w.pool, clock: w.clock });
  const programRows = async (id: string) =>
    Number(
      (
        await w.pool.query<{ n: string }>(
          "select count(*) n from incentive_program where tenant_id = $1",
          [id],
        )
      ).rows[0]!.n,
    );
  const attribution = () =>
    createAttributionService({ pool: w.pool, clock: w.clock, sessionHashKey: KEY });
  const subscriptionRows = async (id: string) =>
    Number(
      (
        await w.pool.query<{ n: string }>(
          "select count(*) n from tenant_billing_subscription where tenant_id = $1",
          [id],
        )
      ).rows[0]!.n,
    );
  const TENANT_INACTIVE = { code: "illegal_transition", detail: { reason: "tenant_inactive" } };

  /**
   * Holds the tenant row as shop/redact does, starts `call`, and once it waits, takes the child
   * row without waiting. That only succeeds when the call is queued on the tenant row.
   */
  async function holdTenantThenTakeChild(
    tenantId: string,
    childSql: string,
    call: () => Promise<unknown>,
  ): Promise<void> {
    const holder = await w.pool.connect();
    let calling: Promise<unknown> | undefined;
    try {
      await holder.query("begin");
      await holder.query("select 1 from tenant where id = $1 for update", [tenantId]);
      calling = call();
      // Keep an early rejection from becoming unhandled while the holder works.
      calling.catch(() => {});
      await waitForLockWaiter(w.pool);
      await holder.query(childSql, [tenantId]);
      await holder.query("commit");
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
    await calling;
  }

  describe("billing", () => {
    it.each(endings)(
      "refuses a free-tier switch on a %s shop and writes no subscription",
      async (_, sql) => {
        const { id } = await w.tenant();
        await end(id, sql);
        await expect(
          billing.createSubscriptionCheckout(
            id,
            { planTier: "free", returnUrl: "https://admin.example.com/billing" },
            lead,
          ),
        ).rejects.toMatchObject(TENANT_INACTIVE);
        expect(await subscriptionRows(id)).toBe(0);
      },
    );

    it.each(endings)("makes no provider call for a paid checkout on a %s shop", async (_, sql) => {
      const { id } = await w.tenant();
      await end(id, sql);
      const before = provider.requests.length;
      await expect(
        billing.createSubscriptionCheckout(
          id,
          { planTier: "growth", returnUrl: "https://admin.example.com/billing" },
          lead,
        ),
      ).rejects.toMatchObject(TENANT_INACTIVE);
      expect(provider.requests.length).toBe(before);
      expect(await subscriptionRows(id)).toBe(0);
    });

    it("writes no subscription when the shop uninstalls during the provider call", async () => {
      const { id } = await w.tenant();
      const memory = createMemoryBillingProvider();
      const ending: BillingProvider = {
        async createSubscription(request) {
          const created = await memory.createSubscription(request);
          await end(id, ENDINGS.uninstalled);
          return created;
        },
      };
      const racing = createBillingService({ pool: w.pool, clock: w.clock, provider: ending });
      await expect(
        racing.createSubscriptionCheckout(
          id,
          { planTier: "growth", returnUrl: "https://admin.example.com/billing" },
          lead,
        ),
      ).rejects.toMatchObject(TENANT_INACTIVE);
      expect(await subscriptionRows(id)).toBe(0);
    });

    it("still creates a paid checkout on an active shop", async () => {
      const { id } = await w.tenant();
      const result = await billing.createSubscriptionCheckout(
        id,
        { planTier: "growth", returnUrl: "https://admin.example.com/billing" },
        lead,
      );
      expect(result.confirmationUrl).toContain("https://billing.invalid/confirm/");
      expect(await subscriptionRows(id)).toBe(1);
    });

    it("a free-tier switch waits on the tenant row before it locks the subscription", async () => {
      const { id } = await w.tenant();
      await billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "ACTIVE" });
      await holdTenantThenTakeChild(
        id,
        "select 1 from tenant_billing_subscription where tenant_id = $1 for update nowait",
        () =>
          billing.createSubscriptionCheckout(
            id,
            { planTier: "free", returnUrl: "https://admin.example.com/billing" },
            lead,
          ),
      );
      expect((await billing.getSubscription(id)).subscription.planTier).toBe("free");
    });

    it("a subscription update waits on the tenant row before it locks the subscription", async () => {
      const { id } = await w.tenant();
      await billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "ACTIVE" });
      await holdTenantThenTakeChild(
        id,
        "select 1 from tenant_billing_subscription where tenant_id = $1 for update nowait",
        () => billing.recordSubscriptionUpdate(id, { planTier: "scale", status: "ACTIVE" }),
      );
      expect((await billing.getSubscription(id)).subscription.planTier).toBe("scale");
    });

    it("applies a late CANCELLED webhook to an uninstalled shop", async () => {
      const { id } = await w.tenant();
      await billing.recordSubscriptionUpdate(id, {
        planTier: "growth",
        status: "ACTIVE",
        externalSubscriptionId: "gid://shopify/AppSubscription/late-1",
      });
      await end(id, ENDINGS.uninstalled);
      const result = await billing.recordSubscriptionUpdate(id, {
        planTier: "growth",
        status: "CANCELLED",
        externalSubscriptionId: "gid://shopify/AppSubscription/late-1",
      });
      expect(result?.subscription.status).toBe("cancelled");
      expect((await billing.getSubscription(id)).subscription.status).toBe("cancelled");
    });

    it.each([
      ["redacting", ENDINGS.redacting],
      ["redacted", ENDINGS.redacted],
    ] as const)("ignores a subscription update on a %s shop and creates no row", async (_, sql) => {
      const { id } = await w.tenant();
      await end(id, sql);
      expect(
        await billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "ACTIVE" }),
      ).toBeNull();
      expect(await subscriptionRows(id)).toBe(0);
    });

    it("leaves an existing subscription untouched on a redacting shop", async () => {
      const { id } = await w.tenant();
      await billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "ACTIVE" });
      await end(id, ENDINGS.redacting);
      expect(
        await billing.recordSubscriptionUpdate(id, { planTier: "scale", status: "ACTIVE" }),
      ).toBeNull();
      expect((await billing.getSubscription(id)).subscription.planTier).toBe("growth");
    });

    it("returns null for a shop that does not exist", async () => {
      expect(
        await billing.recordSubscriptionUpdate(randomUUID(), {
          planTier: "growth",
          status: "ACTIVE",
        }),
      ).toBeNull();
    });
  });

  describe("widget refresh outbox", () => {
    it("queues a rewrite on an active shop", async () => {
      const id = await shopWithPublishedReview();
      const before = await refreshJobs(id);
      expect(await refresh(id)).toBe(1);
      expect(await refreshJobs(id)).toBe(before + 1);
    });

    it.each(endings)("queues no rewrite on a %s shop", async (_, sql) => {
      const id = await shopWithPublishedReview();
      await end(id, sql);
      const before = await refreshJobs(id);
      expect(await refresh(id)).toBe(0);
      expect(await refreshJobs(id)).toBe(before);
    });
  });

  describe("incentives", () => {
    it("saves the program of an active shop", async () => {
      const { id } = await w.tenant();
      await incentives().upsertProgram(id, PROGRAM, lead);
      expect(await programRows(id)).toBe(1);
    });

    it.each(endings)("refuses to save a program on a %s shop", async (_, sql) => {
      const { id } = await w.tenant();
      await end(id, sql);
      await expect(incentives().upsertProgram(id, PROGRAM, lead)).rejects.toMatchObject(
        TENANT_INACTIVE,
      );
      expect(await programRows(id)).toBe(0);
    });
  });

  describe("attribution summary", () => {
    it("summarizes an active shop", async () => {
      const { id } = await w.tenant();
      expect(await attribution().summary(id, 30)).toMatchObject({ days: 30 });
    });

    it.each(endings)("refuses a summary for a %s shop", async (_, sql) => {
      const { id } = await w.tenant();
      await end(id, sql);
      await expect(attribution().summary(id, 30)).rejects.toMatchObject(TENANT_INACTIVE);
    });

    it("answers not_found for an id that is not a uuid", async () => {
      await expect(attribution().summary("not-a-uuid", 30)).rejects.toMatchObject({
        code: "not_found",
      });
    });

    it("answers not_found for a shop that does not exist", async () => {
      await expect(attribution().summary(randomUUID(), 30)).rejects.toMatchObject({
        code: "not_found",
      });
    });
  });
});

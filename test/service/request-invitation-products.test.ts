import {
  deriveWorkspaceEmailHmac,
  type MailProviderDispatch,
  type SendEmailResult,
} from "@archwayai/sender-port";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  REVIEWS_PROFILE_SCHEMA_VERSION,
  type RequestPolicyConfig,
} from "../../src/domain/reviews-profile.ts";
import { createAnalyticsService } from "../../src/service/analytics.ts";
import { createRequestService } from "../../src/service/requests.ts";
import {
  createPgSendIdempotencyStore,
  InvitationDispatchRemovedError,
} from "../../src/service/sender-stores.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

const email = "buyer@example.org";
const senderHmacSecret = "S".repeat(32);
const selected = ["product-A", "gid://example/42"];
let world: World;
let app: Awaited<ReturnType<typeof reviewsAppPool>>;

beforeEach(async () => {
  world = await createWorld();
  app = await reviewsAppPool(world.pool, 1);
});

afterEach(async () => {
  await app.end();
  await world.close();
});

async function prepare(
  host: "shopify" | "commerce",
  provider: MailProviderDispatch["provider"],
  adapter: RequestPolicyConfig["senderAdapter"],
  options: { bypass?: boolean; unsafe?: boolean } = {},
) {
  const { id } = await world.core.createTenant({ host, shopKey: "invitations.example.org" });
  const store = createPgSendIdempotencyStore(app, world.clock);
  const messages: string[] = [];
  const events: string[] = [];
  const requests = createRequestService({
    pool: app,
    clock: world.clock,
    core: world.core,
    keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    appBaseUrl: "https://reviews.example.org",
    senderHmacSecret,
    idempotencyStore: store,
    expectedSenderAdapter: adapter,
    bypassSenderAdapterCheck: options.bypass ?? false,
    mailProvider: {
      provider,
      async sendRaw(payload) {
        messages.push(payload.text);
        return { providerMessageId: "synthetic-" + messages.length };
      },
    },
    async onMessagingEvent(event) {
      events.push(JSON.stringify(event));
    },
  });
  async function configure(excludedProductIds: string[]) {
    const profile = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      requestPolicy: {
        enabled: true,
        delayDays: 0,
        reminders: 1,
        reminderDelayDays: 3,
        maxProductsPerRequest: 2,
        excludedProductIds,
        senderAdapter: adapter,
        senderName: "Example store",
        postalAddress: "1 Sample Road",
      },
    };
    await world.core.applyProfile(id, profile, await world.core.planProfile(id, profile), lead);
  }
  await configure([]);
  const products = [
    "old",
    "product-A",
    "product-A",
    options.unsafe ? "bad id" : "gid://example/42",
    "extra",
  ];
  await requests.recordOrderCreated(id, {
    orderId: "order",
    customerId: "buyer",
    email,
    hasMarketingConsent: true,
    isTestOrder: false,
    items: products.map((productId, i) => ({
      productId,
      lineItemId: "line-" + i,
      title: "Item " + i,
      imageUrl: null,
    })),
  });
  await requests.handleFulfillmentDelivered(id, "order");
  // A different selection was eligible at schedule time.
  await configure(["old"]);
  const receipts = async () =>
    (
      await world.pool.query(
        `select r.step, r.line_item_ids, m.scoped_key, m.record->'result' as result,
                m.record - 'result' as other, s.output_json as workflow
         from request r
         join mail_send_idempotency m on m.tenant_id=r.tenant_id
           and m.scoped_key=r.tenant_id::text||':reviews:'||r.id::text||':'||r.step
         join workflow_runs w on w.workspace_id=r.tenant_id::text
           and w.idempotency_key='req:'||r.id::text||':'||r.step
         join workflow_steps s on s.run_id=w.run_id and s.step_id='dispatch_mail'
         where r.tenant_id=$1 order by r.step`,
        [id],
      )
    ).rows;
  return { id, requests, store, messages, events, configure, receipts };
}

it.each([
  ["shopify", "resend", "resend"],
  ["commerce", "resend", "campaigns"],
  ["commerce", "ses_tenant", "ses_tenant"],
] as const)(
  "pins the first %s %s/%s selection only in its receipt",
  async (host, provider, adapter) => {
    const { id, requests, messages, events, configure, receipts } = await prepare(
      host,
      provider,
      adapter,
    );
    await requests.processDueJobs("first");
    expect(messages).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(messages[0]).toContain("productId=product-A");
    expect(messages[0]).toContain("productId=gid%3A%2F%2Fexample%2F42");
    expect(messages[0]).not.toContain("productId=old");
    expect(messages[0]).not.toContain("productId=extra");
    const rows = await receipts();
    expect(rows).toHaveLength(1);
    const [first] = rows;
    expect(first.line_item_ids).toEqual(["line-0", "line-1"]);
    expect(first.result).toMatchObject({
      ok: true,
      provider,
      invitationAdapter: adapter,
      invitationProductIds: selected,
    });
    for (const productId of selected)
      expect(JSON.stringify([first.other, first.workflow, events])).not.toContain(productId);

    await configure(["product-A"]);
    const cache = createPgSendIdempotencyStore(app, world.clock);
    const replay = await cache.runOnce(first.scoped_key, async () => {
      throw new Error("The accepted invitation must not run again");
    });
    expect(replay).not.toHaveProperty("invitationProductIds");
    expect(replay).toMatchObject({
      providerMessageId: "synthetic-1",
      invitationNextStep: "reminder",
    });
    world.clock.advance(3 * DAY);
    await requests.processDueJobs("reminder");
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain("productId=old");
    const both = await receipts();
    expect(both).toHaveLength(2);
    expect(both[0].result).toEqual(first.result);
    expect(both[1].result).not.toHaveProperty("invitationProductIds");
    const analytics = createAnalyticsService({ pool: app, clock: world.clock });
    const before = (await analytics.analytics(id, "30d")).requestCohort;
    expect(before?.routes?.email).toEqual({ sent: 1, reviewed: 0, published: 0 });
    expect(before?.invitations).toEqual({
      coveredOrders: 1,
      products: [
        { productId: "gid://example/42", invited: 1, submitted: 0, published: 0 },
        { productId: "product-A", invited: 1, submitted: 0, published: 0 },
      ],
    });
    await requests.handleCustomerRedact(id, "buyer", email);
    expect(
      (await world.pool.query("select 1 from mail_send_idempotency where tenant_id=$1", [id])).rows,
    ).toEqual([]);
    const after = (await analytics.analytics(id, "30d")).requestCohort;
    expect(after?.routes?.unclassified).toEqual({ sent: 1, reviewed: 0, published: 0 });
    expect(after?.invitations).toEqual({ coveredOrders: 0, products: [] });
  },
);

it.each([
  ["event only", "resend", "klaviyo_event", "klaviyoEvent"],
  ["capture", "capture", "capture", "unclassified"],
  ["adapter mismatch", "ses_tenant", "campaigns", "unclassified"],
  ["bypass", "resend", "resend", "unclassified"],
  ["one unsafe key", "resend", "resend", "email"],
] as const)(
  "omits the entire product selection for %s",
  async (reason, provider, adapter, route) => {
    const { id, requests, receipts } = await prepare("shopify", provider, adapter, {
      bypass: reason === "bypass",
      unsafe: reason === "one unsafe key",
    });
    await requests.processDueJobs("first");
    const rows = await receipts();
    expect(rows).toHaveLength(1);
    expect(rows[0].result.ok).toBe(true);
    expect(rows[0].result).not.toHaveProperty("invitationProductIds");
    const analytics = createAnalyticsService({ pool: app, clock: world.clock });
    const { requestCohort } = await analytics.analytics(id, "30d");
    expect(requestCohort?.routes?.[route]).toEqual({ sent: 1, reviewed: 0, published: 0 });
    expect(requestCohort?.invitations).toEqual({ coveredOrders: 0, products: [] });
  },
);

it.each(["shopify", "commerce"] as const)(
  "keeps the accepted SES route without exposing an unsafe %s selection",
  async (host) => {
    const { id, requests, receipts, messages, events } = await prepare(
      host,
      "ses_tenant",
      "ses_tenant",
      { unsafe: true },
    );
    await requests.processDueJobs("first");
    await requests.processDueJobs("first");
    expect(messages).toHaveLength(1);
    const rows = await receipts();
    expect(rows).toHaveLength(1);
    const [first] = rows;
    expect(first.result).not.toHaveProperty("invitationProductIds");
    expect(first.workflow).not.toHaveProperty("invitationAdapter");
    expect(JSON.stringify([rows, events])).not.toContain("bad id");
    const analytics = createAnalyticsService({ pool: app, clock: world.clock });
    const { requestCohort } = await analytics.analytics(id, "30d");
    expect(requestCohort?.routes?.email).toEqual({ sent: 1, reviewed: 0, published: 0 });
    expect(requestCohort?.invitations).toEqual({ coveredOrders: 0, products: [] });
    expect(first.result).toMatchObject({ ok: true, invitationAdapter: "ses_tenant" });
  },
);

it("keeps a post-claim cancellation out of the product evidence", async () => {
  const { id, requests, store, receipts, messages } = await prepare("commerce", "resend", "resend");
  const runOnce = store.runOnce.bind(store);
  vi.spyOn(store, "runOnce").mockImplementationOnce((key, run) =>
    runOnce(key, (ctx) =>
      run({
        ...ctx,
        async markDispatchStarted(params) {
          await ctx.markDispatchStarted(params);
          await requests.handleOrderCancelled(id, "order");
        },
      }),
    ),
  );
  await requests.processDueJobs("cancel");
  expect(messages).toEqual([]);
  const rows = await receipts();
  expect(rows).toHaveLength(1);
  expect(rows[0].result).toMatchObject({ ok: false, status: "paused_deliverability" });
  expect(rows[0].result).not.toHaveProperty("invitationProductIds");
});

async function invitationClaim() {
  const { id, requests, store } = await prepare("shopify", "resend", "resend");
  const { rows } = await world.pool.query(
    "select id from request where tenant_id=$1 and step='first'",
    [id],
  );
  const key = `${id}:reviews:${rows[0].id}:first`;
  const read = async () =>
    (
      await world.pool.query(
        "select record from mail_send_idempotency where tenant_id=$1 and scoped_key=$2",
        [id, key],
      )
    ).rows[0]?.record;
  const claim = {
    workspaceId: id,
    deliveryId: "late",
    provider: "resend" as const,
    occurredAtMs: world.clock.now().getTime(),
  };
  const start = {
    ...claim,
    countsForDeliverability: true,
    eventTemplate: {
      ...claim,
      recipientEmailHmac: deriveWorkspaceEmailHmac(senderHmacSecret, id, email),
    },
  };
  const result = {
    ok: true,
    status: "sent",
    deliveryId: claim.deliveryId,
    provider: claim.provider,
    providerMessageId: "accepted",
    invitationAdapter: "resend",
    invitationProductIds: selected,
  } as const;
  return { id, requests, store, key, read, start, result };
}

it.each(["erased", "wrong step", "other tenant"] as const)(
  "leaves no claim or preflight refusal for an unidentified invitation (%s)",
  async (reason) => {
    const { id, requests, store, key, start, result } = await invitationClaim();
    const workspaceId = reason === "other tenant" ? (await world.tenant()).id : id;
    const target =
      reason === "wrong step" ? key.replace(/:first$/, ":reminder") : key.replace(id, workspaceId);
    await expect(
      store.runOnce(target, async (ctx) => {
        expect(ctx.existing).toBeNull();
        if (reason === "erased") await requests.handleCustomerRedact(id, "buyer", email);
        await ctx.markDispatchStarted({
          ...start,
          workspaceId,
          eventTemplate: { ...start.eventTemplate, workspaceId },
        });
        return result;
      }),
    ).rejects.toBeInstanceOf(InvitationDispatchRemovedError);
    await store.runOnce(target, async (ctx) => {
      const denied = {
        ok: false,
        status: "suppressed",
        deliveryId: "refused",
        provider: start.provider,
      } as const;
      await ctx.recordResult(denied, {
        workspaceId,
        recipientEmailHmac: start.eventTemplate.recipientEmailHmac,
      });
      return denied;
    });
    expect((await world.pool.query("select 1 from mail_send_idempotency")).rows).toEqual([]);
  },
);

it("retains a preflight refusal until the identified request is erased", async () => {
  const { id, requests, store, key, read, start } = await invitationClaim();
  const denied = {
    ok: false,
    status: "suppressed",
    deliveryId: "refused",
    provider: start.provider,
  } as const;
  await store.runOnce(key, async (ctx) => {
    await ctx.recordResult(denied, { recipientEmailHmac: start.eventTemplate.recipientEmailHmac });
    return denied;
  });
  expect(await read()).toMatchObject({ state: "completed", result: denied });
  await requests.handleCustomerRedact(id, "buyer", email);
  expect(await read()).toBeUndefined();
});

it("never recreates a customer's erased invitation on late acceptance", async () => {
  const { id, requests, store, key, read, start, result } = await invitationClaim();
  await store.runOnce(key, async (ctx) => {
    await ctx.markDispatchStarted(start);
    expect(await read()).toMatchObject({ state: "dispatching" });
    await requests.handleCustomerRedact(id, "buyer", email);
    expect(await read()).toBeUndefined();
    await ctx.recordResult(result);
    return result;
  });
  expect(await read()).toBeUndefined();
});

it("lets only the original sender resolve an uncertain invitation once", async () => {
  const { store, key, read, start, result } = await invitationClaim();
  const retry = createPgSendIdempotencyStore(app, world.clock);
  await store.runOnce(key, async (owner) => {
    await owner.markDispatchStarted(start);
    await retry.runOnce(key, async (other) => {
      expect(other.existing?.state).toBe("dispatching");
      await other.markDispatchUnknown();
      await other.recordResult(result);
      return other.existing!.result;
    });
    expect(await read()).toMatchObject({ state: "unknown" });
    await owner.recordResult(result);
    expect(await read()).toMatchObject({ state: "completed", result });
    await owner.recordResult({ ...result, providerMessageId: "different" });
    return result;
  });
  expect(await read()).toMatchObject({ state: "completed", result });
});

it("leaves another delivery intact when a stale reader and sender both finish", async () => {
  const { id, store, key, read, start, result } = await invitationClaim();
  const retry = createPgSendIdempotencyStore(app, world.clock);
  await store.runOnce(key, async (owner) => {
    await owner.markDispatchStarted(start);
    await retry.runOnce(key, async (other) => {
      expect(other.existing?.deliveryId).toBe(start.deliveryId);
      await world.pool.query(
        `update mail_send_idempotency set record=jsonb_set(record,'{deliveryId}','"replacement"')
         where tenant_id=$1 and scoped_key=$2`,
        [id, key],
      );
      await other.markDispatchUnknown();
      return other.existing!.result;
    });
    await owner.recordResult(result);
    return result;
  });
  expect(await read()).toMatchObject({ state: "dispatching", deliveryId: "replacement" });
});

it.each([false, true])(
  "finishes pending work only for the same delivery (replaced: %s)",
  async (replaced) => {
    const { id, store, key, read, start, result } = await invitationClaim();
    const retry = createPgSendIdempotencyStore(app, world.clock);
    await store.runOnce(key, async (owner) => {
      await owner.markDispatchStarted(start);
      await owner.recordResult(result, { sentRecorded: false, eventPublished: false });
      await retry.runOnce(key, async (other) => {
        expect(other.existing?.result).not.toHaveProperty("invitationProductIds");
        if (replaced) {
          await world.pool.query(
            `update mail_send_idempotency set record=jsonb_set(record,'{deliveryId}','"replacement"')
           where tenant_id=$1 and scoped_key=$2`,
            [id, key],
          );
          await owner.markSentRecorded();
          await owner.markEventPublished();
        }
        await other.markSentRecorded();
        await other.markEventPublished();
        return other.existing!.result;
      });
      return result;
    });
    expect(await read()).toMatchObject({
      result,
      sentRecorded: !replaced,
      eventPublished: !replaced,
    });
  },
);

it("does not let a preflight refusal overwrite a concurrent acceptance at insert", async () => {
  const { id, store, key, read, start, result } = await invitationClaim();
  const holder = await world.pool.connect();
  let refusal: Promise<SendEmailResult> | undefined;
  try {
    await holder.query("begin");
    const {
      rows: [holderRow],
    } = await holder.query<{ pid: number }>("select pg_backend_pid() as pid");
    await holder.query(
      "insert into mail_send_idempotency (tenant_id,scoped_key,record) values ($1,$2,$3)",
      [id, key, { ...start, state: "completed", result, sentRecorded: true, eventPublished: true }],
    );
    refusal = store.runOnce(key, async (ctx) => {
      const denied = {
        ok: false,
        status: "paused_deliverability",
        provider: start.provider,
        deliveryId: "other",
      } as const;
      await ctx.recordResult(denied);
      return denied;
    });
    // The uncommitted row is invisible to the read. Release it only when
    // the application role has reached its conflicting insert.
    await vi.waitFor(
      async () => {
        const waiting = await world.pool.query(
          `select 1 from pg_stat_activity where datname=current_database()
           and $1 = any(pg_blocking_pids(pid))`,
          [holderRow!.pid],
        );
        expect(waiting.rowCount).toBe(1);
      },
      { timeout: 5000 },
    );
    await holder.query("commit");
  } finally {
    await holder.query("rollback");
    holder.release();
    await refusal;
  }
  expect(await read()).toMatchObject({ state: "completed", result });
});

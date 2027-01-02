// R6: proofs on the current tree for the load and concurrency caveats R4 and R5 left open.
// 1. Twenty workers write both sender stores for one shop at once. Each write takes the tenant row
//    FOR SHARE, so the writers never queue on each other, while the row lock an uninstall takes
//    would wait for them.
// 2. shop/redact runs against the live mail, SMS, sampling, incentive, collection and billing paths
//    at the same time. No statement deadlocks or times out on a lock, every listed table ends empty
//    for the shop, and no key that opens buyer data is used once the redaction has finished.
// 3. A bounce and a complaint recorded while a shop is uninstalled still suppress both addresses
//    after the shop reinstalls, and a fresh address still sends.
import { createHmac, randomUUID } from "node:crypto";
import {
  CaptureMailProvider,
  type FeedbackResult,
  type SendEmailResult,
} from "@archwayai/sender-port";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureManagedShopifyTenant } from "../../src/api/host-oauth.ts";
import { createWebhooksHandler } from "../../src/api/webhooks.ts";
import { mintCollectionLinkToken } from "../../src/domain/collection-link.ts";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import { derivedKeyring, type KeyPurpose, type Keyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { FREE_PRODUCT_DISCLOSURE_TEXT } from "../../src/domain/sampling.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import {
  createIncentiveAutomation,
  createIncentiveService,
  createMemoryCouponProvider,
  type IncentiveAutomation,
} from "../../src/service/incentives.ts";
import { createRequestService, type OrderCreatedInput } from "../../src/service/requests.ts";
import { createReviewCore, type ReviewCore } from "../../src/service/review-core.ts";
import { createSamplingService } from "../../src/service/sampling.ts";
import {
  createPgFeedbackDedupeStore,
  createPgSendIdempotencyStore,
} from "../../src/service/sender-stores.ts";
import { CaptureSmsProvider } from "../../src/service/sms-providers.ts";
import {
  createBillingService,
  createMemoryBillingProvider,
} from "../../src/service/webhooks-and-billing.ts";
import { createWorld, DAY, lead, MINUTE, type World } from "../support/world.ts";

const SENDER_SECRET = "r6-load-and-concurrency-sender!!";
const BASE_URL = "https://reviews.example.com";
const RESEND_SECRET = `whsec_${Buffer.from("r6-resend-webhook-secret-tests!!").toString("base64")}`;
const TENANT_INACTIVE = { code: "illegal_transition", detail: { reason: "tenant_inactive" } };
/** Deadlock, and a lock wait that ran past `lock_timeout` (or a `nowait` that found the row held). */
const LOCK_FAILURES = new Set(["40P01", "55P03"]);
/** Keys that open or seal a buyer's address, phone or review email. */
const PII_PURPOSES: ReadonlySet<KeyPurpose> = new Set(["order_pii", "sampling_pii", "email"]);
/** Every table the brief names. Each has a `tenant_id` column under this name in `migrations/`. */
const REDACTED_TABLES = [
  "mail_send_idempotency",
  "mail_feedback_dedupe",
  "mail_suppression_v2",
  "request",
  "review_request_order",
  "collection_submit_rate",
  "sampling_recipient",
  "tenant_billing_subscription",
] as const;
const SEND_RESULT: SendEmailResult = {
  ok: true,
  deliveryId: "d-r6",
  provider: "capture",
  providerMessageId: "pm-r6",
  status: "sent",
};
const FEEDBACK_RESULT = {
  event: { event_id: "evt-r6", event_name: "message_bounced" },
  deliverability: { status: "healthy" },
} as unknown as FeedbackResult;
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

interface PoolLog {
  /** The SQLSTATE of every query that failed on the pool, even one its caller caught. */
  readonly errorCodes: string[];
  /** Every workflow step the pool's runners started, by step id. */
  readonly steps: Set<string>;
}

type QueryFn = (...args: unknown[]) => unknown;

function sqlState(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" ? code : "none";
}

/** Wraps `client.query` so `log` sees each failure and each workflow step start. */
function observeClient(client: pg.PoolClient, log: PoolLog): void {
  const query = client.query.bind(client) as QueryFn;
  const record = (error: unknown) => {
    log.errorCodes.push(sqlState(error));
  };
  (client as unknown as { query: QueryFn }).query = (...args) => {
    const [text, params] = args;
    if (
      typeof text === "string" &&
      text.includes("INSERT INTO workflow_steps") &&
      Array.isArray(params) &&
      typeof params[1] === "string"
    ) {
      log.steps.add(params[1]);
    }
    const callback = args.at(-1);
    if (typeof callback === "function") {
      args[args.length - 1] = (error: unknown, result: unknown) => {
        if (error) record(error);
        (callback as (error: unknown, result: unknown) => void)(error, result);
      };
      return query(...args);
    }
    const result = query(...args);
    if (result instanceof Promise) result.catch(record);
    return result;
  };
}

/**
 * A pool on `w`'s database with the `lock_timeout` that `startFromEnv` gives production, so a lock
 * wait over 3 s fails with 55P03 here as it would there. The world's own pool holds only 4.
 */
function observedPool(w: World, max: number) {
  const log: PoolLog = { errorCodes: [], steps: new Set() };
  const pool = new pg.Pool({
    connectionString: w.pool.options.connectionString,
    max,
    lock_timeout: 3_000,
  });
  pool.on("error", (error) => log.errorCodes.push(sqlState(error)));
  pool.on("connect", (client) => observeClient(client, log));
  return { pool, log };
}

async function count(pool: pg.Pool, table: string, tenantId: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    `select count(*)::int as n from ${table} where tenant_id = $1`,
    [tenantId],
  );
  return rows[0]!.n;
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

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function dispatchStart(tenantId: string, occurredAtMs: number) {
  return {
    workspaceId: tenantId,
    deliveryId: "d-r6",
    provider: "capture" as const,
    occurredAtMs,
    countsForDeliverability: true,
    eventTemplate: {
      workspaceId: tenantId,
      deliveryId: "d-r6",
      provider: "capture" as const,
      occurredAtMs,
    },
  };
}

/** One send through the send-idempotency store: the dispatch claim, then its result. */
function sendThroughStore(
  store: ReturnType<typeof createPgSendIdempotencyStore>,
  w: World,
  tenantId: string,
  tag: string,
): Promise<SendEmailResult> {
  return store.runOnce(`${tenantId}:reviews:r6-${tag}`, async (ctx) => {
    await ctx.markDispatchStarted(dispatchStart(tenantId, w.clock.now().getTime()));
    await ctx.recordResult(SEND_RESULT, { workspaceId: tenantId });
    return SEND_RESULT;
  });
}

/** One webhook event through the feedback dedupe store: the claim, then its result. */
function feedbackThroughStore(
  store: ReturnType<typeof createPgFeedbackDedupeStore>,
  tenantId: string,
  tag: string,
): Promise<FeedbackResult> {
  const key = JSON.stringify([
    tenantId,
    "resend",
    "transactional",
    "hard_bounce",
    `r6-${tag}`,
    "h",
  ]);
  return store.runOnce(key, async (ctx) => {
    await ctx.recordResult(FEEDBACK_RESULT);
    return FEEDBACK_RESULT;
  });
}

async function storeStates(pool: pg.Pool, table: string, tenantId: string) {
  const { rows } = await pool.query<{ state: string }>(
    `select record->>'state' as state from ${table} where tenant_id = $1`,
    [tenantId],
  );
  return rows.map((row) => row.state);
}

describe("both sender stores under 20 concurrent workers on one shop", () => {
  const WORKERS = 20;
  let w: World;
  let pool: pg.Pool;
  let log: PoolLog;
  beforeAll(async () => {
    w = await createWorld();
    ({ pool, log } = observedPool(w, WORKERS + 4));
  });
  afterAll(async () => {
    await pool.end();
    await w.close();
  });

  it("all 40 store runs succeed with one row each, no lock error and a bounded wall clock", async ({
    annotate,
  }) => {
    const { id } = await w.tenant();
    log.errorCodes.length = 0;

    const started = performance.now();
    const results = await Promise.allSettled(
      Array.from({ length: WORKERS }, (_, i) =>
        // Each worker builds its own stores, as a separate replica would.
        Promise.all([
          sendThroughStore(createPgSendIdempotencyStore(pool, w.clock), w, id, `load-${i}`),
          feedbackThroughStore(createPgFeedbackDedupeStore(pool, w.clock), id, `load-${i}`),
        ]),
      ),
    );
    const elapsedMs = Math.round(performance.now() - started);
    await annotate(`${WORKERS} workers x 2 stores took ${elapsedMs} ms`);

    expect(results.filter((result) => result.status === "rejected")).toEqual([]);
    expect(log.errorCodes).toEqual([]);
    const sendStates = await storeStates(pool, "mail_send_idempotency", id);
    const feedbackStates = await storeStates(pool, "mail_feedback_dedupe", id);
    expect(sendStates).toEqual(Array<string>(WORKERS).fill("completed"));
    expect(feedbackStates).toEqual(Array<string>(WORKERS).fill("completed"));
    // 100 short transactions. On this machine they finish in well under a second. 10 s still
    // passes on a slow CI host, and fails if the writers queued on one lock with a 3 s timeout or
    // waited on the 1 s deadlock detector.
    expect(elapsedMs).toBeLessThan(10_000);
  });

  it("a store write that holds the tenant row FOR SHARE blocks an uninstall's row lock but not another store write", async () => {
    const { id } = await w.tenant();
    log.errorCodes.length = 0;
    const heldKey = `${id}:reviews:r6-held`;
    const forNoKeyUpdate = async () => {
      const probe = await w.pool.connect();
      try {
        await probe.query("begin");
        // The row lock `update tenant set uninstalled_at = ...` takes.
        await probe.query("select 1 from tenant where id = $1 for no key update nowait", [id]);
      } finally {
        await probe.query("rollback").catch(() => {});
        probe.release();
      }
    };

    const holder = await pool.connect();
    let heldDone = false;
    let held: Promise<SendEmailResult> | undefined;
    try {
      // An uncommitted row under the same key: the store's insert waits on it mid-transaction,
      // after it took the tenant row FOR SHARE. The holder's own foreign key check takes only
      // FOR KEY SHARE on the tenant row, which FOR NO KEY UPDATE does not conflict with.
      await holder.query("begin");
      await holder.query(
        `insert into mail_send_idempotency (tenant_id, scoped_key, record, updated_at)
         values ($1, $2, '{}'::jsonb, now())`,
        [id, heldKey],
      );
      await expect(forNoKeyUpdate()).resolves.toBeUndefined();

      held = createPgSendIdempotencyStore(pool, w.clock)
        .runOnce(heldKey, async (ctx) => {
          await ctx.markDispatchStarted(dispatchStart(id, w.clock.now().getTime()));
          await ctx.recordResult(SEND_RESULT, { workspaceId: id });
          return SEND_RESULT;
        })
        .finally(() => {
          heldDone = true;
        });
      held.catch(() => {});
      await waitForLockWaiter(pool);

      await expect(forNoKeyUpdate()).rejects.toMatchObject({ code: "55P03" });
      await expect(
        sendThroughStore(createPgSendIdempotencyStore(pool, w.clock), w, id, "beside"),
      ).resolves.toEqual(SEND_RESULT);
      await expect(
        feedbackThroughStore(createPgFeedbackDedupeStore(pool, w.clock), id, "beside"),
      ).resolves.toEqual(FEEDBACK_RESULT);
      expect(heldDone).toBe(false);

      await holder.query("rollback");
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }

    await expect(held).resolves.toEqual(SEND_RESULT);
    expect(await storeStates(pool, "mail_send_idempotency", id)).toEqual([
      "completed",
      "completed",
    ]);
    expect(await storeStates(pool, "mail_feedback_dedupe", id)).toEqual(["completed"]);
    expect(log.errorCodes).toEqual([]);
  });
});

/**
 * Counts each use of a key that opens buyer data, per shop. `onNextUse` runs a hook once, on the
 * next such use for that shop.
 */
function countingKeyring() {
  const inner = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
  const uses = new Map<string, number>();
  const hooks = new Map<string, () => void>();
  const keyring: Keyring = {
    ...inner,
    tenantKey(tenantId, keyId, purpose, options) {
      if (PII_PURPOSES.has(purpose)) {
        uses.set(tenantId, (uses.get(tenantId) ?? 0) + 1);
        const hook = hooks.get(tenantId);
        hooks.delete(tenantId);
        hook?.();
      }
      return inner.tenantKey(tenantId, keyId, purpose, options);
    },
  };
  return {
    keyring,
    uses: (tenantId: string) => uses.get(tenantId) ?? 0,
    onNextUse: (tenantId: string, hook: () => void) => {
      hooks.set(tenantId, hook);
    },
  };
}

function liveServices(pool: pg.Pool, w: World) {
  const spy = countingKeyring();
  const { keyring } = spy;
  const clock = w.clock;
  const core = createReviewCore({ pool, clock, keyring });
  const mail = new CaptureMailProvider();
  const requests = createRequestService({
    pool,
    clock,
    keyring,
    core,
    mailProvider: mail,
    smsProvider: new CaptureSmsProvider(),
    senderHmacSecret: SENDER_SECRET,
    appBaseUrl: BASE_URL,
  });
  return {
    pool,
    clock,
    spy,
    core,
    mail,
    requests,
    incentives: createIncentiveService({
      pool,
      clock,
      couponProvider: createMemoryCouponProvider(),
    }),
    sampling: createSamplingService({
      pool,
      clock,
      keyring,
      core,
      sender: requests.sender,
      appBaseUrl: BASE_URL,
      senderHmacSecret: SENDER_SECRET,
    }),
    collection: createCollectionService({ pool, clock, keyring, core }),
    billing: createBillingService({ pool, clock, provider: createMemoryBillingProvider() }),
    sendStore: createPgSendIdempotencyStore(pool, clock),
    feedbackStore: createPgFeedbackDedupeStore(pool, clock),
  };
}
type Live = ReturnType<typeof liveServices>;

/** Email and SMS requests, with SMS quiet hours that 15:00 in New York is outside of. */
function emailAndSmsPolicy() {
  return {
    schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
    requestPolicy: {
      enabled: true,
      delayBasis: "delivered",
      delayDays: 7,
      fallbackDays: 14,
      reminders: 0,
      reminderDelayDays: 3,
      dedupWindowDays: 7,
      consentMode: "subscribed_only",
      senderName: "Race Store",
      senderDomain: "mail.race-store.example.com",
      postalAddress: "100 Main St, Austin, TX 78701",
      senderAdapter: "capture",
      sms: {
        enabled: true,
        provider: "capture",
        senderNumber: "+15550001111",
        quietHoursStart: "21:00",
        quietHoursEnd: "09:00",
        timeZone: "America/New_York",
        messageTemplate: "{{storeName}}: how was your order? Share your review: {{link}}",
      },
    },
  } as const;
}

function orderFor(orderId: string, overrides: Partial<OrderCreatedInput> = {}): OrderCreatedInput {
  return {
    orderId,
    customerId: `cust-${orderId}`,
    email: `${orderId}@example.com`,
    displayName: "Pat",
    hasMarketingConsent: true,
    isTestOrder: false,
    items: [
      { lineItemId: `li-${orderId}`, productId: `prod-${orderId}`, title: "Mug", imageUrl: null },
    ],
    ...overrides,
  };
}

function linkFor(s: Live, tenantId: string, orderId: string): string {
  return mintCollectionLinkToken(
    s.spy.keyring,
    {
      tenantId,
      requestId: randomUUID(),
      orderId,
      boundIdentity: { customerId: `cust-${orderId}`, emailHmac: null },
    },
    Math.floor(s.clock.now().getTime() / 1000),
  );
}

async function settleOutbox(core: ReviewCore, tenantId: string): Promise<void> {
  const open = await core.outbox(tenantId, { open: true });
  await core.markOutboxDone(
    tenantId,
    open.map((job) => job.id),
  );
}

/**
 * An active shop with a row in every listed table: an email request (A) and an SMS request (S)
 * that come due, a collection review (B) with a coupon program, a second link (C) not yet used, a
 * shipped sampling recipient, a send, a feedback event, a suppression and a subscription.
 */
async function seededShop(s: Live, w: World) {
  const { id } = await s.core.createTenant({
    host: "shopify",
    shopKey: `r6-${randomUUID()}.myshopify.com`,
  });
  const proposal = emailAndSmsPolicy();
  await s.core.applyProfile(id, proposal, await s.core.planProfile(id, proposal), lead);
  const n = randomUUID().slice(0, 8);
  const [a, sms, b, c] = ["a", "s", "b", "c"].map((tag) => `${tag}-${n}`) as [
    string,
    string,
    string,
    string,
  ];

  // A's run is created first, so the request worker claims it first.
  await s.requests.recordOrderCreated(id, orderFor(a));
  await s.requests.handleFulfillmentDelivered(id, a);
  w.clock.advance(MINUTE);
  await s.requests.recordOrderCreated(
    id,
    orderFor(sms, { email: null, phone: "+1 (555) 010-0001", hasSmsConsent: true }),
  );
  await s.requests.handleFulfillmentDelivered(id, sms);
  await s.requests.recordOrderCreated(id, orderFor(b));
  await s.requests.recordOrderCreated(id, orderFor(c));

  // The redaction race needs a coupon earned at submission, before the email step.
  await s.incentives.upsertProgram(id, PROGRAM, lead);
  const { reviewId } = await s.collection.submitByToken(linkFor(s, id, b), {
    productId: `prod-${b}`,
    rating: 5,
    body: "Exactly as pictured.",
  });

  const draft = await s.sampling.createCampaign(id, {
    name: "Seeding",
    productIds: ["prod-sample"],
    disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
    inviteDelayDays: 1,
  });
  const campaign = await s.sampling.transition(id, draft.id, "activate");
  await s.sampling.enrollRecipients(id, campaign.id, [
    { email: `taster-${n}@example.com`, productId: "prod-sample" },
  ]);
  const [recipient] = await s.sampling.listRecipients(id, campaign.id);
  await s.sampling.markShipped(id, campaign.id, [recipient!.id]);

  await sendThroughStore(s.sendStore, w, id, `seed-${n}`);
  await feedbackThroughStore(s.feedbackStore, id, `seed-${n}`);
  await s.requests.sender.recordSuppression({
    workspaceId: id,
    email: `bounced-${n}@example.com`,
    reason: "hard_bounce",
    source: "r6-seed",
  });
  await s.billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "ACTIVE" });

  // A, S's SMS and the sampling invite are all due.
  w.clock.advance(7 * DAY);
  return { id, n, reviewId, linkC: linkFor(s, id, c), productC: `prod-${c}` };
}
type Shop = Awaited<ReturnType<typeof seededShop>>;

/** Each live path once, on a shop whose redaction has finished. */
function livePathsAfter(s: Live, w: World, shop: Shop, automation: IncentiveAutomation) {
  return Promise.allSettled([
    s.requests.processDueJobs("r6-after"),
    automation.processDueJobs("r6-after"),
    sendThroughStore(s.sendStore, w, shop.id, `after-${shop.n}`),
    feedbackThroughStore(s.feedbackStore, shop.id, `after-${shop.n}`),
    s.sampling.dispatchDueInvites(shop.id),
    s.collection.submitByToken(shop.linkC, { productId: shop.productC, rating: 4, body: "Late." }),
    s.billing.createSubscriptionCheckout(
      shop.id,
      { planTier: "growth", returnUrl: "https://admin.example.com/billing" },
      lead,
    ),
  ]);
}

describe("shop/redact against every live path at once", () => {
  let w: World;
  let pool: pg.Pool;
  let log: PoolLog;
  let s: Live;
  beforeAll(async () => {
    w = await createWorld();
    // 15:00 in New York, so SMS quiet hours never defer a run.
    w.clock.set("2027-01-04T20:00:00.000Z");
    ({ pool, log } = observedPool(w, 16));
    s = liveServices(pool, w);
  });
  afterAll(async () => {
    await pool.end();
    await w.close();
  });

  it.for([1, 2, 3])(
    "round %i: nothing deadlocks, the redaction finishes, the shop's rows are gone and no buyer key is used after it",
    async (round, { annotate }) => {
      const shop = await seededShop(s, w);
      const { id } = shop;
      for (const table of REDACTED_TABLES) {
        expect({ table, seeded: (await count(pool, table, id)) > 0 }).toEqual({
          table,
          seeded: true,
        });
      }
      log.errorCodes.length = 0;
      log.steps.clear();

      // The coupon run issues for real while the shop is active, then the shop ends before its
      // email step: `deliver` runs once shop/redact has begun.
      let couponIssued = false;
      const issued = deferred();
      const ended = deferred();
      const automation = createIncentiveAutomation({
        pool,
        clock: w.clock,
        keyring: s.spy.keyring,
        senderHmacSecret: SENDER_SECRET,
        sender: s.requests.sender,
        incentives: {
          async issueForReview(tenantId, reviewId) {
            const result = await s.incentives.issueForReview(tenantId, reviewId);
            couponIssued = result.issued;
            issued.resolve();
            await ended.promise;
            return result;
          },
        },
      });
      await automation.enqueue(id, shop.reviewId, "submitted");
      const coupons = automation.processDueJobs("r6");
      await Promise.race([issued.promise, coupons]);
      expect(couponIssued).toBe(true);

      // The host ends the shop the moment A's eligibility step opens the buyer's address:
      // app/uninstalled, then shop/redact's request. Both wait for that step to let go of the
      // tenant row, and A's dispatch_mail step then races them for it.
      let hookFired = false;
      s.spy.onNextUse(id, () => {
        hookFired = true;
        void (async () => {
          await s.requests.handleAppUninstalled(id);
          if (!(await s.core.requestTenantRedaction(id))) throw new Error("redaction refused");
        })().then(ended.resolve, ended.reject);
      });
      const requestRuns = s.requests.processDueJobs("r6");
      await Promise.race([ended.promise, requestRuns]);
      expect(hookFired).toBe(true);
      await ended.promise;

      let usesAtRedaction = -1;
      const redaction = s.core
        .processTenantRedaction(id, {
          // What the host passes, less the host grant and video hooks this harness has no
          // adapters for. The settle stands in for the rating-sync drain.
          onReviewErased: async (reviewId) => {
            await s.incentives.eraseForReview(id, reviewId);
          },
          drainCacheInvalidations: () => settleOutbox(s.core, id),
        })
        .then((result) => {
          usesAtRedaction = s.spy.uses(id);
          return result;
        });
      const [
        redacted,
        requestOutcome,
        couponOutcome,
        sendOutcome,
        feedbackOutcome,
        samplingOutcome,
        collectionOutcome,
        billingOutcome,
      ] = await Promise.allSettled([
        redaction,
        requestRuns,
        coupons,
        sendThroughStore(s.sendStore, w, id, `race-${shop.n}`),
        feedbackThroughStore(s.feedbackStore, id, `race-${shop.n}`),
        s.sampling.dispatchDueInvites(id),
        s.collection.submitByToken(shop.linkC, {
          productId: shop.productC,
          rating: 4,
          body: "Arrived on time.",
        }),
        s.billing.createSubscriptionCheckout(
          id,
          { planTier: "growth", returnUrl: "https://admin.example.com/billing" },
          lead,
        ),
      ]);
      const outcomes = [
        redacted,
        requestOutcome,
        couponOutcome,
        sendOutcome,
        feedbackOutcome,
        samplingOutcome,
        collectionOutcome,
        billingOutcome,
      ];
      const emailsToA = s.mail.sent.filter((sent) => sent.workspaceId === id).length;
      await annotate(
        `round ${round}: steps ${[...log.steps].toSorted().join(", ")}; emails sent before the ` +
          `uninstall ${emailsToA}; failed statements ${log.errorCodes.join(", ") || "none"}`,
      );

      // No lock failure anywhere: not in a rejection, and not in a statement a runner retried.
      const lockFailures = outcomes.flatMap((outcome) =>
        outcome.status === "rejected" && LOCK_FAILURES.has(sqlState(outcome.reason))
          ? [sqlState(outcome.reason)]
          : [],
      );
      expect(lockFailures).toEqual([]);
      expect(log.errorCodes.filter((code) => LOCK_FAILURES.has(code))).toEqual([]);

      // Every path ran: A's eligibility and dispatch steps, S's SMS assessment, both coupon steps.
      for (const step of [
        "evaluate_eligibility",
        "dispatch_mail",
        "evaluate_0",
        "issue",
        "email",
      ]) {
        expect([...log.steps]).toContain(step);
      }
      expect(redacted).toMatchObject({ status: "fulfilled", value: { completed: true } });
      expect(requestOutcome.status).toBe("fulfilled");
      expect(couponOutcome).toEqual({ status: "fulfilled", value: 1 });
      expect(sendOutcome).toMatchObject({ status: "rejected", reason: TENANT_INACTIVE });
      expect(feedbackOutcome).toMatchObject({ status: "rejected", reason: TENANT_INACTIVE });
      expect(samplingOutcome).toEqual({
        status: "fulfilled",
        value: { claimed: 0, invited: 0, failed: 0, suppressed: 0 },
      });
      expect(collectionOutcome).toMatchObject({
        status: "rejected",
        reason: { code: "not_found" },
      });
      expect(billingOutcome).toMatchObject({ status: "rejected", reason: TENANT_INACTIVE });

      const { rows } = await pool.query<{ redactedAt: Date | null }>(
        `select redacted_at as "redactedAt" from tenant where id = $1`,
        [id],
      );
      expect(rows[0]?.redactedAt).toBeInstanceOf(Date);
      // The seeds and A's eligibility step used buyer keys, so the spy is live.
      expect(usesAtRedaction).toBeGreaterThan(0);
      expect(s.spy.uses(id)).toBe(usesAtRedaction);

      // Each live path once more, on the redacted shop.
      const after = await livePathsAfter(s, w, shop, automation);
      expect(
        after.flatMap((outcome) =>
          outcome.status === "rejected" && LOCK_FAILURES.has(sqlState(outcome.reason))
            ? [outcome.reason]
            : [],
        ),
      ).toEqual([]);
      expect(s.spy.uses(id)).toBe(usesAtRedaction);
      for (const table of REDACTED_TABLES) {
        expect({ table, rows: await count(pool, table, id) }).toEqual({ table, rows: 0 });
      }
    },
  );
});

function signResend(body: string, nowSec: number) {
  const id = `msg_${randomUUID()}`;
  const key = Buffer.from(RESEND_SECRET.slice("whsec_".length), "base64");
  const signature = createHmac("sha256", key).update(`${id}.${nowSec}.${body}`).digest("base64");
  return {
    "webhook-id": id,
    "webhook-timestamp": String(nowSec),
    "webhook-signature": `v1,${signature}`,
    "content-type": "application/json",
  };
}

function resendFeedback(w: World, type: "email.bounced" | "email.complained", email: string) {
  const body = JSON.stringify({
    type,
    created_at: w.clock.now().toISOString(),
    data: {
      email_id: `pm-${randomUUID()}`,
      to: [email],
      ...(type === "email.bounced" ? { bounce: { type: "Permanent" } } : {}),
    },
  });
  return new Request(`${BASE_URL}/v1/webhooks/mail/resend`, {
    method: "POST",
    headers: signResend(body, Math.floor(w.clock.now().getTime() / 1000)),
    body,
  });
}

async function firstRequest(w: World, tenantId: string, orderId: string) {
  const { rows } = await w.pool.query<{ state: string; exitReason: string | null }>(
    `select state::text, exit_reason::text as "exitReason" from request
     where tenant_id = $1 and order_id = $2 and step = 'first'`,
    [tenantId, orderId],
  );
  return rows[0];
}

describe("mail suppressions across an uninstall and a reinstall", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("a bounce and a complaint recorded while uninstalled still refuse both addresses after the reinstall", async () => {
    const shop = `r6-reinstall-${randomUUID().slice(0, 8)}.myshopify.com`;
    const installed = await ensureManagedShopifyTenant(w.pool, shop, w.clock.now());
    expect(installed).toEqual(expect.any(String));
    const id = installed!;
    const proposal = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      requestPolicy: {
        enabled: true,
        delayBasis: "delivered",
        delayDays: 7,
        fallbackDays: 14,
        reminders: 0,
        reminderDelayDays: 3,
        dedupWindowDays: 7,
        consentMode: "subscribed_only",
        senderName: "Reinstall Store",
        senderDomain: "mail.reinstall-store.example.com",
        postalAddress: "100 Main St, Austin, TX 78701",
        senderAdapter: "capture",
      },
    } as const;
    await w.core.applyProfile(id, proposal, await w.core.planProfile(id, proposal), lead);
    const mail = new CaptureMailProvider();
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      core: w.core,
      mailProvider: mail,
      senderHmacSecret: SENDER_SECRET,
      appBaseUrl: BASE_URL,
    });
    const webhooks = createWebhooksHandler({
      requests,
      resendSecrets: [RESEND_SECRET],
      resolveMailWorkspaceId: async () => id,
      clock: w.clock,
    });
    const n = randomUUID().slice(0, 8);
    const buyers = {
      bounced: `bounced-${n}`,
      complained: `complained-${n}`,
      fresh: `fresh-${n}`,
    };

    await requests.handleAppUninstalled(id);
    for (const [type, buyer] of [
      ["email.bounced", buyers.bounced],
      ["email.complained", buyers.complained],
    ] as const) {
      const res = await webhooks(resendFeedback(w, type, `${buyer}@example.com`));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true });
    }
    expect(await count(w.pool, "mail_suppression_v2", id)).toBe(2);

    // The Managed Installs reinstall path: it clears uninstalled_at on the same tenant.
    expect(await ensureManagedShopifyTenant(w.pool, shop, w.clock.now())).toBe(id);
    const { rows } = await w.pool.query<{ uninstalledAt: Date | null }>(
      `select uninstalled_at as "uninstalledAt" from tenant where id = $1`,
      [id],
    );
    expect(rows).toEqual([{ uninstalledAt: null }]);

    for (const buyer of Object.values(buyers)) {
      await requests.recordOrderCreated(id, orderFor(buyer));
      await requests.handleFulfillmentDelivered(id, buyer);
    }
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("r6-reinstall");

    expect(await firstRequest(w, id, buyers.bounced)).toEqual({
      state: "not_requested",
      exitReason: "suppressed",
    });
    expect(await firstRequest(w, id, buyers.complained)).toEqual({
      state: "not_requested",
      exitReason: "suppressed",
    });
    expect(await firstRequest(w, id, buyers.fresh)).toMatchObject({ state: "sent" });
    expect(mail.sent.map((sent) => sent.toEmail)).toEqual([`${buyers.fresh}@example.com`]);
    const sends = await w.pool.query<{ state: string; ok: boolean; status: string }>(
      `select record->>'state' as state, (record->'result'->>'ok')::boolean as ok,
         record->'result'->>'status' as status
       from mail_send_idempotency where tenant_id = $1`,
      [id],
    );
    expect(sends.rows).toEqual([{ state: "completed", ok: true, status: "sent" }]);
  });
});

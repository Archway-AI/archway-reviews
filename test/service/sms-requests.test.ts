import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mintCollectionLinkToken,
  verifyCollectionLinkToken,
} from "../../src/domain/collection-link.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { SMS_OPT_OUT_LINE } from "../../src/domain/sms-settings.ts";
import { normalizePhoneE164, phoneHmac } from "../../src/domain/sms.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { extractOrderCreatedInput } from "../../src/service/order-webhook-payload.ts";
import { createBillingService } from "../../src/service/webhooks-and-billing.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { CaptureSmsProvider, createTwilioSmsProvider } from "../../src/service/sms-providers.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import * as profiles from "../../src/store/profiles.ts";
import {
  clearExpiredRecipientEmails,
  withdrawCustomerSmsConsent,
} from "../../src/store/requests.ts";
import { lockSmsPhone, upsertSmsSuppression } from "../../src/store/sms.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const SENDER_SECRET = "sms-sender-hmac-secret-32-bytes!";
const SENDER_NUMBER = "+15550001111";
const PHONE = "+1 (555) 010-0001";
const PHONE_E164 = "+15550100001";
const HOUR = 60 * 60 * 1000;

function smsPolicy(overrides: Record<string, unknown> = {}, sms: Record<string, unknown> = {}) {
  return {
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
      senderName: "Test Store",
      senderDomain: "mail.test-store.example.com",
      postalAddress: "100 Main St, Austin, TX 78701",
      senderAdapter: "capture",
      sms: {
        enabled: true,
        provider: "capture",
        senderNumber: SENDER_NUMBER,
        quietHoursStart: "21:00",
        quietHoursEnd: "09:00",
        timeZone: "America/New_York",
        messageTemplate: "{{storeName}}: how was your order? Share your honest review: {{link}}",
        ...sms,
      },
      ...overrides,
    },
  };
}

describe("Shopify order intake", () => {
  const base = { id: 1001, line_items: [] };
  it.each([
    [
      { customer: { phone: "+15550100001", sms_marketing_consent: { state: "subscribed" } } },
      "+15550100001",
      true,
    ],
    // Shopify's SMS consent belongs to the customer's phone, never to the order's phone.
    [
      { phone: "+15550100002", customer: { sms_marketing_consent: { state: "subscribed" } } },
      null,
      true,
    ],
    [
      { phone: "+15550100002", customer: { sms_marketing_consent: { state: "unsubscribed" } } },
      null,
      false,
    ],
    [{ phone: "+15550100002", customer: { phone: "+15550100003" } }, "+15550100003", false],
    [{ phone: "+15550100002" }, null, false],
  ])("%o gives phone %s and SMS consent %s", (extra, phone, hasSmsConsent) => {
    expect(extractOrderCreatedInput({ ...base, ...extra })).toMatchObject({ phone, hasSmsConsent });
  });
});

describe("SMS review requests", () => {
  let w: World;
  let sms: CaptureSmsProvider;
  let requests: ReturnType<typeof createRequestService>;

  beforeEach(async () => {
    w = await createWorld();
    // 15:00 in New York and 10:00 in Honolulu, so delivered + 7 days is open in every US zone.
    w.clock.set("2027-01-04T20:00:00.000Z");
    sms = new CaptureSmsProvider();
    requests = requestService(w.pool);
  });
  afterEach(() => w.close());

  function requestService(pool: World["pool"], mailProvider = new CaptureMailProvider()) {
    return createRequestService({
      pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider,
      smsProvider: sms,
      senderHmacSecret: SENDER_SECRET,
      appBaseUrl: "https://reviews.example.com",
    });
  }

  async function tenantWith(policy = smsPolicy(), host?: "shopify" | "commerce"): Promise<string> {
    const { id } = host
      ? await w.core.createTenant({ host, shopKey: "sms.example.org" })
      : await w.tenant();
    await w.core.applyProfile(id, policy, await w.core.planProfile(id, policy), lead);
    return id;
  }

  async function order(
    tenantId: string,
    orderId: string,
    extra: Partial<Parameters<typeof requests.recordOrderCreated>[1]> = {},
  ) {
    await requests.recordOrderCreated(tenantId, {
      orderId,
      customerId: null,
      email: null,
      phone: PHONE,
      hasSmsConsent: true,
      hasMarketingConsent: false,
      isTestOrder: false,
      items: [
        { lineItemId: `li-${orderId}`, productId: `prod-${orderId}`, title: "Mug", imageUrl: null },
      ],
      ...extra,
    });
  }

  async function phoneCipher(tenantId: string, orderId: string): Promise<string | null> {
    const { rows } = await w.pool.query<{ enc: string | null }>(
      "select recipient_phone_enc as enc from review_request_order where tenant_id = $1 and order_id = $2",
      [tenantId, orderId],
    );
    return rows[0]?.enc ?? null;
  }

  const sentTo = (tenantId: string) => sms.sent.filter((m) => m.tenantId === tenantId);

  it.each(["shopify", "commerce"] as const)(
    "blocks email and SMS for changed %s shipments without suppressing cosmetic edits",
    async (host) => {
      const mail = new CaptureMailProvider();
      requests = requestService(w.pool, mail);
      const cup = { lineItemId: "a", productId: "cup", title: "Cup", imageUrl: null, quantity: 1 };
      const pen = { ...cup, lineItemId: "b", productId: "pen" };
      const cases = [
        ["added", [cup, pen, { ...cup, lineItemId: "c" }]],
        ["removed", [cup]],
        ["quantity", [cup, { ...pen, quantity: 2 }]],
        ["variant", [cup, { ...pen, variantId: "other" }]],
        ["product", [cup, { ...pen, productId: "bag" }]],
        ["duplicate", [cup, cup]],
        ["incomplete", []],
        ["sparse", []],
        ["unchanged", [{ ...pen, title: "New pen" }, cup]],
        ["reminder", [cup, pen]],
      ] as const;
      async function saveEligibility(id: string) {
        const checkpoint = await w.pool.query(
          `insert into workflow_steps (run_id, step_id, status, output_json, completed_at)
           select run_id, 'evaluate_eligibility', 'completed', '{"action":"send","itemCount":2}', $2
           from workflow_runs where workspace_id=$1 and workflow_name='reviews.send_request'
           and not exists(select 1 from workflow_steps s where s.run_id=workflow_runs.run_id and s.step_id='evaluate_eligibility')`,
          [id, w.clock.now()],
        );
        expect(checkpoint.rowCount).toBe(1);
      }
      let reminderTenant = "";
      for (const [name, items] of cases) {
        const { id } = await w.core.createTenant({ host, shopKey: name + ".example.org" });
        const profile = smsPolicy();
        await w.core.applyProfile(id, profile, await w.core.planProfile(id, profile), lead);
        const buyer = { email: name + "@example.org", hasMarketingConsent: true };
        await order(id, name, { ...buyer, items: [cup, pen] });
        await requests.handleFulfillmentDelivered(id, name);
        if (name === "added") await saveEligibility(id);
        const revision = {
          ...buyer,
          items,
          ...(name === "incomplete" ? { incompleteShipment: true as const } : {}),
        };
        await order(id, name, revision);
        await order(id, name, revision);
        if (name === "reminder") reminderTenant = id;
      }
      w.clock.advance(7 * DAY);
      await requests.processDueJobs("first");
      await saveEligibility(reminderTenant);
      await order(reminderTenant, "reminder", {
        email: "reminder@example.org",
        hasMarketingConsent: true,
        items: [cup],
      });
      expect(mail.sent.map((m) => m.toEmail).toSorted()).toEqual([
        "reminder@example.org",
        "sparse@example.org",
        "unchanged@example.org",
      ]);
      expect(sms.sent).toHaveLength(3);
      w.clock.advance(3 * DAY);
      await requests.processDueJobs("reminder");
      expect(mail.sent.map((m) => m.toEmail).toSorted()).toEqual([
        "reminder@example.org",
        "sparse@example.org",
        "sparse@example.org",
        "unchanged@example.org",
        "unchanged@example.org",
      ]);
      expect(sms.sent).toHaveLength(5);
    },
  );

  it("requires the quota and coupon resolver alongside the dispatch resolver", () => {
    const billing = createBillingService({ pool: w.pool, clock: w.clock });
    expect(() =>
      createRequestService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        core: w.core,
        senderHmacSecret: SENDER_SECRET,
        appBaseUrl: "https://reviews.example.com",
        getEntitlementsInTx: billing.entitlementsInTx,
      }),
    ).toThrow("getEntitlements");
  });

  it.each([
    ["shopify", "locked"],
    ["commerce", "locked"],
    ["shopify", "standalone"],
    ["commerce", "standalone"],
  ] as const)(
    "checks the current plan before sending queued or resumed email and SMS on %s (%s)",
    async (host, mode) => {
      const pool = await reviewsAppPool(w.pool, 1);
      try {
        const mail = new CaptureMailProvider();
        const billing = createBillingService({ pool, clock: w.clock });
        const lockedRead = vi.fn(billing.entitlementsInTx);
        requests = createRequestService({
          pool,
          clock: w.clock,
          core: w.core,
          keyring,
          mailProvider: mail,
          smsProvider: sms,
          senderHmacSecret: SENDER_SECRET,
          appBaseUrl: "https://reviews.example.com",
          getEntitlements: async (id: string) => (await billing.getSubscription(id)).entitlements,
          ...(mode === "locked" ? { getEntitlementsInTx: lockedRead } : {}),
        });
        async function schedule(name: string) {
          const { id } = await w.core.createTenant({ host, shopKey: name + ".example.com" });
          const policy = smsPolicy();
          await w.core.applyProfile(id, policy, await w.core.planProfile(id, policy), lead);
          await billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "ACTIVE" });
          await order(id, "order", { email: name + "@example.com", hasMarketingConsent: true });
          await requests.handleFulfillmentDelivered(id, "order");
          return id;
        }
        const frozen = await schedule("frozen");
        const grace = await schedule("grace");
        w.clock.advance(7 * DAY);
        await requests.processDueJobs("initial");
        expect(mail.sent).toHaveLength(2);
        expect(sms.sent).toHaveLength(2);
        await billing.recordSubscriptionUpdate(frozen, { planTier: "growth", status: "FROZEN" });
        await billing.recordSubscriptionUpdate(grace, { planTier: "growth", status: "past_due" });
        const cancelled = await schedule("cancelled");
        const checkpoint = await w.pool.query(
          `insert into workflow_steps (run_id, step_id, status, output_json, completed_at)
           select run_id, 'evaluate_eligibility', 'completed', '{"action":"send","itemCount":1}', $2
           from workflow_runs where workspace_id=$1 and workflow_name='reviews.send_request'`,
          [cancelled, w.clock.now()],
        );
        expect(checkpoint.rowCount).toBe(1);
        await w.pool.query("update request set sent_at=$2 where tenant_id=$1", [
          cancelled,
          w.clock.now(),
        ]);
        await billing.recordSubscriptionUpdate(cancelled, {
          planTier: "growth",
          status: "CANCELLED",
        });
        w.clock.advance(7 * DAY);
        await requests.processDueJobs("resume");
        await requests.processDueJobs("replay");
        expect(mail.sent.slice(2).map((m) => m.toEmail)).toEqual(["grace@example.com"]);
        expect(sms.sent.slice(2).map((m) => m.tenantId)).toEqual([grace]);
        // Two initial orders and three subsequent steps, one lookup per channel.
        expect(lockedRead).toHaveBeenCalledTimes(mode === "locked" ? 10 : 0);
        for (const id of [frozen, cancelled]) {
          expect(await phoneCipher(id, "order")).toBeNull();
          const receipt = await w.pool.query(
            "select step, state, exit_reason, sent_at from request where tenant_id=$1 and state<>'sent'",
            [id],
          );
          expect(receipt.rows).toEqual([
            {
              step: id === frozen ? "reminder" : "first",
              state: "not_requested",
              exit_reason: "paused",
              sent_at: null,
            },
          ]);
          const jobs = await w.pool.query(
            "select output_json from workflow_runs where workspace_id=$1 and input_json->>'step'=$2",
            [id, id === frozen ? "reminder" : "first"],
          );
          expect(jobs.rows).toHaveLength(2);
          for (const job of jobs.rows)
            expect(job.output_json).toEqual({ action: "exit", reason: "paused" });
        }
      } finally {
        await pool.end();
      }
    },
  );

  it("sends one text with the collect link and the STOP line to a phone-only order, then the reminder, then drops the phone", async () => {
    const tenantId = await tenantWith();
    await order(tenantId, "o-1");
    expect(await phoneCipher(tenantId, "o-1")).toEqual(expect.any(String));
    expect(await phoneCipher(tenantId, "o-1")).not.toContain("5550100001");
    await requests.handleFulfillmentDelivered(tenantId, "o-1");

    w.clock.advance(7 * DAY - HOUR);
    await requests.processDueJobs("w");
    expect(sentTo(tenantId)).toHaveLength(0);

    w.clock.advance(HOUR);
    await requests.processDueJobs("w");
    await requests.processDueJobs("w");
    const [first, ...rest] = sentTo(tenantId);
    expect(rest).toHaveLength(0);
    expect(first).toMatchObject({
      to: PHONE_E164,
      from: SENDER_NUMBER,
      idempotencyKey: "sms:o-1:first",
    });
    expect(first!.body.startsWith("Test Store: how was your order?")).toBe(true);
    expect(first!.body.endsWith(`\n${SMS_OPT_OUT_LINE}`)).toBe(true);
    const token = /\/v1\/collect\/(\S+)/.exec(first!.body)?.[1];
    const claims = verifyCollectionLinkToken(keyring, token ?? "", w.clock.now().getTime() / 1000);
    expect(claims).toMatchObject({ ok: true, tenantId, orderId: "o-1" });

    const { rows: stored } = await w.pool.query(
      `select r.input_json, s.output_json from workflow_runs r
       left join workflow_steps s on s.run_id = r.run_id where r.workspace_id = $1`,
      [tenantId],
    );
    expect(JSON.stringify(stored)).not.toContain("5550100001");
    expect(JSON.stringify(stored)).not.toContain("Test Store:");
    // The reminder still needs the phone.
    expect(await phoneCipher(tenantId, "o-1")).toEqual(expect.any(String));

    w.clock.advance(3 * DAY);
    await requests.processDueJobs("w");
    expect(sentTo(tenantId).map((m) => m.idempotencyKey)).toEqual([
      "sms:o-1:first",
      "sms:o-1:reminder",
    ]);
    expect(await phoneCipher(tenantId, "o-1")).toBeNull();
    const { rows: sends } = await w.pool.query(
      `select idempotency_key, state, phone_hmac from sms_send_idempotency
       where tenant_id = $1 order by idempotency_key`,
      [tenantId],
    );
    const hmac = phoneHmac(SENDER_SECRET, tenantId, normalizePhoneE164(PHONE)!);
    expect(sends).toEqual([
      { idempotency_key: "sms:o-1:first", state: "sent", phone_hmac: hmac },
      { idempotency_key: "sms:o-1:reminder", state: "sent", phone_hmac: hmac },
    ]);
  });

  it("drops the phone without sending a queued text when reminders are turned off", async () => {
    const tenantId = await tenantWith();
    await order(tenantId, "o-disabled");
    await requests.handleFulfillmentDelivered(tenantId, "o-disabled");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("first");
    expect(sentTo(tenantId)).toHaveLength(1);
    expect(await phoneCipher(tenantId, "o-disabled")).toEqual(expect.any(String));

    const update = smsPolicy({ reminders: 0 });
    await w.core.applyProfile(tenantId, update, await w.core.planProfile(tenantId, update), lead);
    w.clock.advance(3 * DAY);
    await requests.processDueJobs("after-change");
    expect(sentTo(tenantId)).toHaveLength(1);
    expect(await phoneCipher(tenantId, "o-disabled")).toBeNull();
  });

  it("skips the reminder once the order has a review, and drops the phone", async () => {
    const tenantId = await tenantWith();
    await order(tenantId, "o-rev");
    await requests.handleFulfillmentDelivered(tenantId, "o-rev");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");
    expect(sentTo(tenantId)).toHaveLength(1);

    await w.core.submitReview(tenantId, {
      subject: { kind: "product", productId: "prod-o-rev" },
      content: { body: "Holds coffee well.", rating: 2 },
      author: { displayName: "Sam" },
      order: { orderId: "o-rev", lineItemId: "li-o-rev" },
    });
    w.clock.advance(3 * DAY);
    await requests.processDueJobs("w");
    expect(sentTo(tenantId)).toHaveLength(1);
    expect(await phoneCipher(tenantId, "o-rev")).toBeNull();
  });

  it("withholds a reminder after a signed review outside the invitation product cap", async () => {
    const tenantId = await tenantWith(smsPolicy({ maxProductsPerRequest: 1 }));
    const orderId = "o-cap";
    await order(tenantId, orderId, {
      items: [
        { lineItemId: "1", productId: "mug", title: "Mug", imageUrl: null },
        { lineItemId: "2", productId: "cup", title: "Cup", imageUrl: null },
      ],
    });
    await requests.handleFulfillmentDelivered(tenantId, orderId);
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("first");
    const messages = sentTo(tenantId);
    expect(messages).toHaveLength(1);
    const token = /\/v1\/collect\/(\S+)/.exec(messages[0]!.body)![1]!;
    const collection = createCollectionService({
      pool: w.pool,
      keyring,
      clock: w.clock,
      core: w.core,
    });
    await collection.submitByToken(token, { productId: "cup", body: "I use it daily.", rating: 5 });
    w.clock.advance(3 * DAY);
    await requests.processDueJobs("reminder");
    expect(sentTo(tenantId)).toHaveLength(1);
    expect(await phoneCipher(tenantId, orderId)).toBeNull();
  });

  it("records a review written through a texted link as an SMS review, and an email link's as email", async () => {
    const tenantId = await tenantWith();
    const orderId = "o-source";
    await order(tenantId, orderId, {
      items: [
        { lineItemId: "1", productId: "mug", title: "Mug", imageUrl: null },
        { lineItemId: "2", productId: "cup", title: "Cup", imageUrl: null },
      ],
    });
    await requests.handleFulfillmentDelivered(tenantId, orderId);
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("first");
    const texted = /\/v1\/collect\/(\S+)/.exec(sentTo(tenantId)[0]!.body)![1]!;
    const claims = verifyCollectionLinkToken(keyring, texted, w.clock.now().getTime() / 1000);
    if (!claims.ok || !claims.boundIdentity) throw new Error("the texted link must verify");
    // A link minted without a channel, as every email link and every link before SMS is.
    const emailed = mintCollectionLinkToken(
      keyring,
      { tenantId, requestId: claims.requestId, orderId, boundIdentity: claims.boundIdentity },
      Math.floor(w.clock.now().getTime() / 1000),
    );
    const collection = createCollectionService({
      pool: w.pool,
      keyring,
      clock: w.clock,
      core: w.core,
    });
    await collection.submitByToken(texted, { productId: "mug", body: "Keeps tea hot.", rating: 5 });
    await collection.submitByToken(emailed, { productId: "cup", body: "Fits my hand.", rating: 4 });

    const { rows } = await w.pool.query(
      `select product_id, source, app_verification_status as status from review
       where tenant_id = $1 order by product_id`,
      [tenantId],
    );
    expect(rows).toEqual([
      { product_id: "cup", source: "request_email", status: "verified_buyer" },
      { product_id: "mug", source: "request_sms", status: "verified_buyer" },
    ]);
  });

  it("never texts without explicit SMS consent, even under existing_customer_optout", async () => {
    const tenantId = await tenantWith(smsPolicy({ consentMode: "existing_customer_optout" }));
    await order(tenantId, "o-no", {
      hasSmsConsent: false,
      hasMarketingConsent: true,
      email: "buyer@example.com",
    });
    expect(await phoneCipher(tenantId, "o-no")).toBeNull();

    // Consent withdrawn between scheduling and sending.
    await order(tenantId, "o-late");
    await requests.handleFulfillmentDelivered(tenantId, "o-no");
    await requests.handleFulfillmentDelivered(tenantId, "o-late");
    await order(tenantId, "o-late", { hasSmsConsent: false });
    // A stored phone without the consent flag is still never texted.
    await order(tenantId, "o-flag");
    await requests.handleFulfillmentDelivered(tenantId, "o-flag");
    await w.pool.query(
      "update review_request_order set has_sms_consent = false where tenant_id = $1 and order_id = 'o-flag'",
      [tenantId],
    );
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");
    expect(sentTo(tenantId)).toHaveLength(0);
    expect(await phoneCipher(tenantId, "o-late")).toBeNull();
    expect(await phoneCipher(tenantId, "o-flag")).toBeNull();
  });

  it("never texts a suppressed phone", async () => {
    const tenantId = await tenantWith();
    await withTenantTransaction(w.pool, tenantId, (db) =>
      upsertSmsSuppression(db, {
        tenantId,
        phoneHmac: phoneHmac(SENDER_SECRET, tenantId, normalizePhoneE164(PHONE)!),
        reason: "stop",
        source: "test",
        at: w.clock.now(),
      }),
    );
    await order(tenantId, "o-sup");
    await requests.handleFulfillmentDelivered(tenantId, "o-sup");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");
    expect(sentTo(tenantId)).toHaveLength(0);
    expect(await phoneCipher(tenantId, "o-sup")).toBeNull();
  });

  it.each(["shopify", "commerce"] as const)(
    "holds %s SMS until 09:00 in Honolulu",
    async (host) => {
      const tenantId = await tenantWith(smsPolicy(), host);
      w.clock.set("2027-01-05T03:00:00.000Z"); // 22:00 in New York
      await order(tenantId, "o-night");
      await requests.handleFulfillmentDelivered(tenantId, "o-night");
      w.clock.advance(7 * DAY);
      await requests.processDueJobs("w");
      expect(sentTo(tenantId)).toHaveLength(0);
      const { rows } = await w.pool.query<{ status: string; wakeAt: Date }>(
        `select status, wake_at as "wakeAt" from workflow_runs
       where workspace_id = $1 and idempotency_key = 'sms:o-night:first'`,
        [tenantId],
      );
      // 09:00 in New York is 04:00 in Honolulu, where a +1 buyer may be.
      expect(rows[0]).toEqual({ status: "sleeping", wakeAt: new Date("2027-01-12T19:00:00.000Z") });

      w.clock.set("2027-01-12T18:59:00.000Z");
      await requests.processDueJobs("w");
      expect(sentTo(tenantId)).toHaveLength(0);
      w.clock.set("2027-01-12T19:00:00.000Z");
      await requests.processDueJobs("w");
      expect(sentTo(tenantId)).toHaveLength(1);
    },
  );

  it.each([
    ["shopify", false],
    ["shopify", true],
    ["commerce", false],
    ["commerce", true],
  ] as const)(
    "crosses into %s quiet hours while claiming, with replacement phone = %s",
    async (host, replacePhone) => {
      const tenantId = await tenantWith(smsPolicy({ reminders: 0 }), host);
      await order(tenantId, "o-defer");
      await requests.handleFulfillmentDelivered(tenantId, "o-defer");
      if (replacePhone) await order(tenantId, "replacement", { phone: "+15550100003" });
      w.clock.set("2027-01-12T01:59:59.990Z");
      const holder = await w.pool.connect();
      await holder.query("select pg_advisory_lock(820019)");
      await w.pool.query(`
      create function hold_claim() returns trigger language plpgsql as $$
      begin
        perform pg_advisory_xact_lock(820019);
        update review_request_order original
           set recipient_phone_enc=replacement.recipient_phone_enc
          from review_request_order replacement
         where original.tenant_id=new.tenant_id and original.order_id='o-defer'
           and replacement.tenant_id=new.tenant_id and replacement.order_id='replacement';
        return new;
      end $$;
      create trigger hold_claim after insert on sms_send_idempotency for each row execute function hold_claim()
    `);
      const run = requests.processDueJobs("sms-defer");
      try {
        await expect
          .poll(
            async () =>
              (
                await w.pool.query(
                  "select 1 from pg_locks where database=(select oid from pg_database where datname=current_database()) and locktype='advisory' and objid=820019 and not granted",
                )
              ).rowCount,
            { timeout: 10000 },
          )
          .toBe(1);
        w.clock.set("2027-01-12T02:00:00.000Z");
      } finally {
        await holder.query("select pg_advisory_unlock(820019)");
        holder.release();
        await run;
      }
      expect(sentTo(tenantId)).toHaveLength(0);
      expect(
        (
          await w.pool.query("select state from sms_send_idempotency where tenant_id=$1", [
            tenantId,
          ])
        ).rows,
      ).toEqual(replacePhone ? [{ state: "failed" }] : []);
      w.clock.set("2027-01-12T19:00:00.000Z");
      await requests.processDueJobs("sms-wake");
      expect(sentTo(tenantId)).toHaveLength(replacePhone ? 0 : 1);
    },
  );

  it.each(["shopify", "commerce"] as const)(
    "honors STOP committed with the %s claim before dispatch",
    async (host) => {
      const tenantId = await tenantWith(smsPolicy(), host);
      await order(tenantId, "o-stop");
      await requests.handleFulfillmentDelivered(tenantId, "o-stop");
      await w.pool.query(`
        create function stop_at_claim() returns trigger language plpgsql as $$
        begin
          insert into sms_suppression (tenant_id, phone_hmac, reason, source, suppressed_at)
            values (new.tenant_id, new.phone_hmac, 'stop', 'twilio_inbound', new.created_at);
          return new;
        end $$;
        create trigger stop_at_claim after insert on sms_send_idempotency
          for each row execute function stop_at_claim()
      `);
      w.clock.advance(7 * DAY);
      await requests.processDueJobs("sms-stop");
      const { rows } = await w.pool.query(
        `select s.state, r.output_json as output from sms_send_idempotency s
         join workflow_runs r on r.workspace_id = s.tenant_id::text and r.idempotency_key = s.idempotency_key
         where s.tenant_id=$1 and s.idempotency_key='sms:o-stop:first'`,
        [tenantId],
      );
      expect(rows).toEqual([{ state: "failed", output: { action: "exit", reason: "suppressed" } }]);
      expect(sentTo(tenantId)).toHaveLength(0);
      expect(await reminderRuns(tenantId, "o-stop")).toBe(0);
      expect(await phoneCipher(tenantId, "o-stop")).toBeNull();
    },
  );

  it("serializes STOP with the final decision for that phone", async () => {
    const tenantId = await tenantWith();
    const hmac = phoneHmac(SENDER_SECRET, tenantId, normalizePhoneE164(PHONE)!);
    const holder = await w.pool.connect();
    try {
      await holder.query("begin");
      await lockSmsPhone(holder, tenantId, hmac);
      await expect(
        withTenantTransaction(w.pool, tenantId, async (db) => {
          await db.query("set local lock_timeout = '100ms'");
          await upsertSmsSuppression(db, {
            tenantId,
            phoneHmac: hmac,
            reason: "stop",
            source: "test",
            at: w.clock.now(),
          });
        }),
      ).rejects.toMatchObject({ code: "55P03" });
    } finally {
      await holder.query("rollback");
      holder.release();
    }
  });

  it("never resends after a crashed attempt left a dispatching row", async () => {
    const tenantId = await tenantWith(smsPolicy({ reminders: 0 }));
    await order(tenantId, "o-crash");
    await requests.handleFulfillmentDelivered(tenantId, "o-crash");
    await w.pool.query(
      `insert into sms_send_idempotency (tenant_id, idempotency_key, phone_hmac, state, provider, created_at)
       values ($1, 'sms:o-crash:first', $2, 'dispatching', 'capture', $3)`,
      [tenantId, "b".repeat(64), new Date(w.clock.now().getTime() - 30 * DAY)],
    );
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");
    expect(sentTo(tenantId)).toHaveLength(0);
    const { rows } = await w.pool.query<{ output: unknown }>(
      `select output_json as output from workflow_runs
       where workspace_id = $1 and idempotency_key = 'sms:o-crash:first'`,
      [tenantId],
    );
    expect(rows[0]?.output).toEqual({ action: "exit", reason: "interrupted" });
  });

  it("texts one phone once per dedup window across orders", async () => {
    const tenantId = await tenantWith(smsPolicy({ reminders: 0 }));
    await order(tenantId, "o-a");
    await order(tenantId, "o-b");
    await requests.handleFulfillmentDelivered(tenantId, "o-a");
    await requests.handleFulfillmentDelivered(tenantId, "o-b");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");
    expect(sentTo(tenantId)).toHaveLength(1);
    expect(await phoneCipher(tenantId, "o-a")).toBeNull();
    expect(await phoneCipher(tenantId, "o-b")).toBeNull();
  });

  it("never brings back a phone the flow cleared when the order webhook is replayed", async () => {
    const tenantId = await tenantWith(smsPolicy({ reminders: 0 }));
    await order(tenantId, "o-replay");
    await requests.handleFulfillmentDelivered(tenantId, "o-replay");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");
    expect(sentTo(tenantId)).toHaveLength(1);
    expect(await phoneCipher(tenantId, "o-replay")).toBeNull();
    await order(tenantId, "o-replay");
    expect(await phoneCipher(tenantId, "o-replay")).toBeNull();
  });

  it("keeps the first stored phone on a replay with consent and drops it without", async () => {
    const tenantId = await tenantWith();
    await order(tenantId, "o-keep");
    const stored = await phoneCipher(tenantId, "o-keep");
    expect(stored).toEqual(expect.any(String));
    await order(tenantId, "o-keep", { phone: "+15550100099" });
    expect(await phoneCipher(tenantId, "o-keep")).toBe(stored);
    await order(tenantId, "o-keep", { hasSmsConsent: false });
    expect(await phoneCipher(tenantId, "o-keep")).toBeNull();
    await order(tenantId, "o-keep");
    expect(await phoneCipher(tenantId, "o-keep")).toBeNull();
  });

  it("drops the phone when the order is cancelled", async () => {
    const tenantId = await tenantWith();
    await order(tenantId, "o-cancel");
    expect(await phoneCipher(tenantId, "o-cancel")).toEqual(expect.any(String));
    await requests.handleOrderCancelled(tenantId, "o-cancel");
    expect(await phoneCipher(tenantId, "o-cancel")).toBeNull();
  });

  it("drops stale phones in the recipient retention sweep, phone-only orders included", async () => {
    const tenantId = await tenantWith();
    await order(tenantId, "o-stale");
    await order(tenantId, "o-stale-email", { email: "buyer@example.com" });
    await order(tenantId, "o-fresh");
    await w.pool.query(
      `update review_request_order set created_at = $2
       where tenant_id = $1 and order_id in ('o-stale', 'o-stale-email')`,
      [tenantId, new Date(w.clock.now().getTime() - 366 * DAY)],
    );
    const cleared = await withTenantTransaction(w.pool, tenantId, (db) =>
      clearExpiredRecipientEmails(db, tenantId, w.clock.now(), 100),
    );
    expect(cleared).toBe(2);
    const { rows } = await w.pool.query(
      `select order_id, recipient_phone_enc is not null as phone,
         recipient_phone_enc_key_id is not null as phone_key, recipient_email_enc is not null as email
       from review_request_order where tenant_id = $1 order by order_id`,
      [tenantId],
    );
    expect(rows).toEqual([
      { order_id: "o-fresh", phone: true, phone_key: true, email: false },
      { order_id: "o-stale", phone: false, phone_key: false, email: false },
      { order_id: "o-stale-email", phone: false, phone_key: false, email: false },
    ]);
  });

  it("keeps no phone for an order whose number does not normalize", async () => {
    const tenantId = await tenantWith();
    await order(tenantId, "o-local", { phone: "555-0100" });
    expect(await phoneCipher(tenantId, "o-local")).toBeNull();
  });

  async function setSms(tenantId: string, enabled: boolean) {
    const policy = smsPolicy({}, { enabled });
    await w.core.applyProfile(tenantId, policy, await w.core.planProfile(tenantId, policy), lead);
  }

  it.runIf(process.env.REVIEWS_JOURNEY_BENCH === "1")(
    "measures order capture with SMS",
    async () => {
      const tenantId = await tenantWith();
      const counter = createQueryCounter(w.pool);
      requests = requestService(counter.pool);
      for (const mode of ["enabled", "replay", "disabled"]) {
        if (mode === "disabled") await setSms(tenantId, false);
        const times = [];
        counter.reset();
        const cpu = process.cpuUsage();
        for (let i = 0; i < 101; i++) {
          const start = performance.now();
          await order(tenantId, mode === "disabled" ? "off-" + i : "on-" + i);
          times.push(performance.now() - start);
        }
        const used = process.cpuUsage(cpu);
        times.sort((a, b) => a - b);
        console.info(
          JSON.stringify({
            phase: "order-capture",
            mode,
            calls: times.length,
            statements: counter.sqlCount(),
            includingTransactions: counter.statements.length,
            cpuUs: used.user + used.system,
            peakRssKb: process.resourceUsage().maxRSS,
            p50Ms: times[50],
            p95Ms: times[95],
            p99Ms: times[99],
          }),
        );
        expect(!!(await phoneCipher(tenantId, mode === "disabled" ? "off-100" : "on-100"))).toBe(
          mode !== "disabled",
        );
      }
      expect(sentTo(tenantId)).toEqual([]);
    },
  );

  it("uses the newly disabled SMS policy when order capture waits for the change", async () => {
    const tenantId = await tenantWith();
    const insert = profiles.insertRequestPolicy;
    let capture: Promise<void> | undefined;
    const change = vi
      .spyOn(profiles, "insertRequestPolicy")
      .mockImplementationOnce(async (db, input) => {
        const version = await insert(db, input);
        // The profile writer still holds the tenant row. Let the real order wait behind it.
        capture = order(tenantId, "o-switch");
        await vi.waitUntil(
          async () => {
            const waiting = await db.query(
              "select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid)) limit 1",
            );
            return waiting.rowCount;
          },
          { timeout: 3000, interval: 10 },
        );
        return version;
      });
    try {
      await setSms(tenantId, false);
    } finally {
      change.mockRestore();
      await capture;
    }
    const { rows } = await w.pool.query(
      "select recipient_phone_enc is null as cleared, recipient_phone_enc_key_id is null as unkeyed from review_request_order where tenant_id=$1 and order_id='o-switch'",
      [tenantId],
    );
    expect(rows).toEqual([{ cleared: true, unkeyed: true }]);
    await setSms(tenantId, true);
    await requests.handleFulfillmentDelivered(tenantId, "o-switch");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");
    expect(sentTo(tenantId)).toEqual([]);
  });

  it("stores no phone for an order that arrives while SMS is off, also after SMS is on", async () => {
    const tenantId = await tenantWith(smsPolicy({}, { enabled: false }));
    await order(tenantId, "o-off");
    expect(await phoneCipher(tenantId, "o-off")).toBeNull();

    await setSms(tenantId, true);
    await order(tenantId, "o-off");
    expect(await phoneCipher(tenantId, "o-off")).toBeNull();
    await requests.handleFulfillmentDelivered(tenantId, "o-off");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");
    expect(sentTo(tenantId)).toHaveLength(0);

    await order(tenantId, "o-on");
    expect(await phoneCipher(tenantId, "o-on")).toEqual(expect.any(String));
  });

  it("drops a stored phone at delivery once SMS has been switched off", async () => {
    const tenantId = await tenantWith();
    await order(tenantId, "o-later");
    await setSms(tenantId, false);
    await requests.handleFulfillmentDelivered(tenantId, "o-later");
    expect(await phoneCipher(tenantId, "o-later")).toBeNull();
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");
    expect(sentTo(tenantId)).toHaveLength(0);
  });

  it("in Shadow Mode records a redacted text and never calls Twilio", async () => {
    const twilioFetch = vi.fn(async () => Response.json({ sid: "SMx" }, { status: 201 }));
    const lines: string[] = [];
    const shadow = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      smsProvider: createTwilioSmsProvider({
        accountSid: `AC${"0".repeat(32)}`,
        authToken: "f".repeat(32),
        fetchImpl: twilioFetch,
      }),
      shadowMode: true,
      shadowLog: (line) => lines.push(line),
      senderHmacSecret: SENDER_SECRET,
      appBaseUrl: "https://reviews.example.com",
    });
    const tenantId = await tenantWith(smsPolicy({ reminders: 0 }, { provider: "twilio" }));
    await shadow.recordOrderCreated(tenantId, {
      orderId: "o-shadow",
      phone: PHONE,
      hasSmsConsent: true,
      hasMarketingConsent: false,
      isTestOrder: false,
      items: [{ lineItemId: "li-s", productId: "prod-s", title: "Mug", imageUrl: null }],
    });
    await shadow.handleFulfillmentDelivered(tenantId, "o-shadow");
    w.clock.advance(7 * DAY);
    await shadow.processDueJobs("w");

    expect(twilioFetch).not.toHaveBeenCalled();
    const records = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const record = records.find((r) => r.action === "sms_send");
    expect(record).toMatchObject({
      event: "reviews_shadow_fenced",
      tenantId,
      idempotencyKey: "sms:o-shadow:first",
      phoneHmacPrefix: expect.stringMatching(/^[0-9a-f]{12}$/),
      bodyLength: expect.any(Number),
    });
    expect(lines.join("\n")).not.toContain("5550100001");
    expect(lines.join("\n")).not.toContain("how was your order");
  });

  const UNINSTALL = "uninstalled_at = $2";
  const REDACT = "redact_requested_at = $2";

  async function setLifecycle(tenantId: string, set: string) {
    await w.pool.query(`update tenant set ${set} where id = $1`, [tenantId, w.clock.now()]);
  }

  async function reminderRuns(tenantId: string, orderId: string): Promise<number> {
    const { rows } = await w.pool.query<{ n: number }>(
      `select count(*)::int as n from workflow_runs where workspace_id = $1 and idempotency_key = $2`,
      [tenantId, `sms:${orderId}:reminder`],
    );
    return rows[0]!.n;
  }

  async function suppressionCount(tenantId: string): Promise<number> {
    const { rows } = await w.pool.query<{ n: number }>(
      "select count(*)::int as n from sms_suppression where tenant_id = $1",
      [tenantId],
    );
    return rows[0]!.n;
  }

  it.each([
    ["uninstalled", UNINSTALL],
    ["asked to redact", REDACT],
  ])("never texts for a tenant %s before the send, and drops the phone", async (_label, set) => {
    const tenantId = await tenantWith();
    await order(tenantId, "o-gone");
    await requests.handleFulfillmentDelivered(tenantId, "o-gone");
    await setLifecycle(tenantId, set);
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");
    expect(sentTo(tenantId)).toHaveLength(0);
    expect(await reminderRuns(tenantId, "o-gone")).toBe(0);
    expect(await phoneCipher(tenantId, "o-gone")).toBeNull();
  });

  /** A capture provider whose send lets the tenant go inactive while the text is in flight. */
  function inFlightService(set: string, result: "sent" | "opted_out") {
    return createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: new CaptureMailProvider(),
      smsProvider: {
        name: "capture",
        async send(input) {
          await setLifecycle(input.tenantId, set);
          return result === "sent"
            ? { ok: true, providerMessageId: "capture_sms_in_flight" }
            : { ok: false, reason: "opted_out", retryable: false };
        },
      },
      senderHmacSecret: SENDER_SECRET,
      appBaseUrl: "https://reviews.example.com",
    });
  }

  it.each(["A".repeat(64), "a".repeat(63), "+15550100001"])(
    "refuses a send record whose phone hash %j is not 64 lowercase hex digits",
    async (bad) => {
      const { id } = await w.tenant();
      await expect(
        w.pool.query(
          `insert into sms_send_idempotency (tenant_id, idempotency_key, phone_hmac, state, provider)
           values ($1, 'sms:o:first', $2, 'sent', 'capture')`,
          [id, bad],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    },
  );

  it.each([
    ["uninstalled", UNINSTALL],
    ["asked to redact", REDACT],
  ])(
    "schedules no reminder, drops the phone and keeps no opt-out when the tenant is %s during the send",
    async (_label, set) => {
      for (const result of ["sent", "opted_out"] as const) {
        const tenantId = await tenantWith();
        const service = inFlightService(set, result);
        await service.recordOrderCreated(tenantId, {
          orderId: "o-flight",
          phone: PHONE,
          hasSmsConsent: true,
          hasMarketingConsent: false,
          isTestOrder: false,
          items: [{ lineItemId: "li-f", productId: "prod-f", title: "Mug", imageUrl: null }],
        });
        await service.handleFulfillmentDelivered(tenantId, "o-flight");
        w.clock.advance(7 * DAY);
        await service.processDueJobs("w");
        expect(await reminderRuns(tenantId, "o-flight")).toBe(0);
        expect(await phoneCipher(tenantId, "o-flight")).toBeNull();
        expect(await suppressionCount(tenantId)).toBe(0);
      }
    },
  );

  it("withholds SMS if consent changes with the durable claim, before the provider call", async () => {
    const tenantId = await tenantWith();
    await order(tenantId, "o-cutover");
    await requests.handleFulfillmentDelivered(tenantId, "o-cutover");
    // Model a withdrawal first visible at the end of the claim transaction.
    await w.pool.query(`
      create function withdraw_at_claim() returns trigger language plpgsql as $$
      begin
        update review_request_order set has_sms_consent=false
        where tenant_id=new.tenant_id and order_id='o-cutover';
        return new;
      end $$;
      create trigger withdraw_at_claim after insert on sms_send_idempotency
        for each row execute function withdraw_at_claim()
    `);
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");
    expect(sentTo(tenantId)).toEqual([]);
    expect(
      (await w.pool.query("select state from sms_send_idempotency where tenant_id=$1", [tenantId]))
        .rows,
    ).toEqual([{ state: "failed" }]);
    expect(await reminderRuns(tenantId, "o-cutover")).toBe(0);
    expect(await phoneCipher(tenantId, "o-cutover")).toBeNull();
  });

  it("waits for an uncommitted SMS consent withdrawal on the order before it texts", async () => {
    const tenantId = await tenantWith(smsPolicy({ reminders: 0 }));
    await order(tenantId, "o-race", { customerId: "cust-race" });
    await requests.handleFulfillmentDelivered(tenantId, "o-race");
    w.clock.advance(7 * DAY);
    const client = await w.pool.connect();
    try {
      await client.query("begin");
      await withdrawCustomerSmsConsent(client, tenantId, "cust-race", w.clock.now());
      const run = requests.processDueJobs("w");
      // Commit once the workflow waits on the order row (or after 2 s, when nothing waits).
      for (let i = 0; i < 100; i++) {
        const { rows } = await w.pool.query<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity
           where datname = current_database() and wait_event_type = 'Lock'`,
        );
        if (rows[0]!.n > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await client.query("commit");
      await run;
    } finally {
      client.release();
    }
    expect(sentTo(tenantId)).toHaveLength(0);
    expect(await phoneCipher(tenantId, "o-race")).toBeNull();
  });

  it("forces row level security on both SMS tables and hides other tenants' rows from reviews_app", async () => {
    const { rows } = await w.pool.query(
      `select relname, relrowsecurity, relforcerowsecurity from pg_class
       where relname in ('sms_suppression', 'sms_send_idempotency') order by relname`,
    );
    expect(rows).toEqual([
      { relname: "sms_send_idempotency", relrowsecurity: true, relforcerowsecurity: true },
      { relname: "sms_suppression", relrowsecurity: true, relforcerowsecurity: true },
    ]);

    const mine = await w.tenant();
    const theirs = await w.tenant();
    const hmac = "a".repeat(64);
    for (const id of [mine.id, theirs.id]) {
      await w.pool.query(
        `insert into sms_suppression (tenant_id, phone_hmac, reason, source) values ($1, $2, 'stop', 't')`,
        [id, hmac],
      );
      await w.pool.query(
        `insert into sms_send_idempotency (tenant_id, idempotency_key, phone_hmac, state, provider)
         values ($1, 'sms:o:first', $2, 'sent', 'capture')`,
        [id, hmac],
      );
    }
    const app = await reviewsAppPool(w.pool);
    try {
      const role = await app.query(
        "select rolbypassrls from pg_roles where rolname = current_user",
      );
      expect(role.rows).toEqual([{ rolbypassrls: false }]);
      const seen = await withTenantTransaction(app, mine.id, async (db) => {
        const sup = await db.query("select tenant_id from sms_suppression");
        const sends = await db.query("select tenant_id from sms_send_idempotency");
        return [...sup.rows, ...sends.rows].map((r: { tenant_id: string }) => r.tenant_id);
      });
      expect(seen).toEqual([mine.id, mine.id]);
      const unscoped = await app.query("select count(*)::int as n from sms_suppression");
      expect(unscoped.rows).toEqual([{ n: 0 }]);
    } finally {
      await app.end();
    }
  });
});

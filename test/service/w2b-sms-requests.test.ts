import {
  CaptureMailProvider,
  type MailProviderDispatch,
  type MailProviderSendPayload,
} from "@archwayai/sender-port";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyCollectionLinkToken } from "../../src/domain/collection-link.ts";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import { DEFAULT_INCENTIVE_DISCLOSURE_TEXT } from "../../src/domain/incentive-program.ts";
import { invitationOffer } from "../../src/domain/incentives.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { VETTED_SOLICITATION_TEMPLATES } from "../../src/domain/email-template.ts";
import {
  DEFAULT_REVIEWS_PROFILE,
  REVIEWS_PROFILE_SCHEMA_VERSION,
} from "../../src/domain/reviews-profile.ts";
import { SMS_OPT_OUT_LINE } from "../../src/domain/sms-settings.ts";
import type { AiFetch } from "../../src/service/ai-providers.ts";
import { createRequestService } from "../../src/service/requests.ts";
import {
  CaptureSmsProvider,
  createTwilioSmsProvider,
  type SmsProvider,
} from "../../src/service/sms-providers.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { upsertProgram } from "../../src/store/incentives.ts";
import { upsertTenantSmsCredential } from "../../src/store/sms.ts";
import { createWorld, DAY, lead, MINUTE, type World } from "../support/world.ts";

// The tenant's own Twilio account gets the DNS-pinned transport; route it to the test's mock.
const pinned = vi.hoisted(() => ({ fetch: undefined as AiFetch | undefined }));
vi.mock("../../src/service/ai-providers.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/service/ai-providers.ts")>();
  return {
    ...actual,
    createPinnedAiFetch: (): AiFetch => (url, init) => pinned.fetch!(url, init),
  };
});

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(9) }, "k1");
const SENDER_SECRET = "sms-sender-hmac-secret-32-bytes!";
const HOUR = 60 * MINUTE;
const SHARED_SID = `AC${"1".repeat(32)}`;
const SHARED_TOKEN = "shared-token-value";
const OWN_SID = `AC${"a".repeat(32)}`;
const OWN_TOKEN = "own-token-value-for-tenant-a";
const OWN_NUMBER = "+15550002222";
const BOUND_NUMBER = "+15550003333";

function smsPolicy(sms: Record<string, unknown> = {}) {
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
      senderName: "Test Store",
      senderDomain: "mail.test-store.example.com",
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
        ...sms,
      },
    },
  };
}

const basic = (sid: string, token: string) =>
  `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`;

interface TwilioCall {
  readonly url: string;
  readonly authorization: string;
  readonly form: URLSearchParams;
}

describe("SMS requests (W2-B)", () => {
  let w: World;
  let twilioCalls: TwilioCall[];
  const twilioFetch: AiFetch = async (url, init) => {
    twilioCalls.push({
      url,
      authorization: (init.headers as Record<string, string>).authorization ?? "",
      form: new URLSearchParams(String(init.body)),
    });
    return Response.json({ sid: `SM${twilioCalls.length}` }, { status: 201 });
  };

  beforeEach(async () => {
    w = await createWorld();
    // 15:00 in New York and 10:00 in Honolulu, so delivered + 7 days is open in every US zone.
    w.clock.set("2027-01-04T20:00:00.000Z");
    twilioCalls = [];
    pinned.fetch = twilioFetch;
  });
  afterEach(() => w.close());

  function requestService(
    smsProvider: SmsProvider,
    bindings?: ReadonlyMap<string, ReadonlySet<string>>,
    mailProvider: MailProviderDispatch = new CaptureMailProvider(),
  ) {
    return createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider,
      smsProvider,
      senderHmacSecret: SENDER_SECRET,
      appBaseUrl: "https://reviews.example.com",
      ...(bindings ? { twilioSenderBindings: bindings } : {}),
    });
  }

  async function tenantWith(policy: ReturnType<typeof smsPolicy>): Promise<string> {
    const { id } = await w.tenant();
    await w.core.applyProfile(id, policy, await w.core.planProfile(id, policy), lead);
    return id;
  }

  async function deliver(
    requests: ReturnType<typeof requestService>,
    tenantId: string,
    orderId: string,
    email: string | null = null,
  ) {
    await requests.recordOrderCreated(tenantId, {
      orderId,
      customerId: null,
      email,
      phone: "+1 (555) 010-0001",
      hasSmsConsent: true,
      hasMarketingConsent: email !== null,
      isTestOrder: false,
      items: [
        { lineItemId: `li-${orderId}`, productId: `prod-${orderId}`, title: "Mug", imageUrl: null },
      ],
    });
    await requests.handleFulfillmentDelivered(tenantId, orderId);
  }

  it("sends from a tenant's own Twilio account as soon as it is saved, and others from the shared one", async () => {
    const own = await tenantWith(smsPolicy({ provider: "twilio", senderNumber: OWN_NUMBER }));
    const shared = await tenantWith(smsPolicy({ provider: "twilio", senderNumber: BOUND_NUMBER }));
    const requests = requestService(
      createTwilioSmsProvider({
        accountSid: SHARED_SID,
        authToken: SHARED_TOKEN,
        fetchImpl: twilioFetch,
      }),
      new Map([[shared, new Set([BOUND_NUMBER])]]),
    );

    // Before the tenant saves its account, its number is bound nowhere and nothing is sent.
    await deliver(requests, own, "o-before");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");
    expect(twilioCalls).toHaveLength(0);

    await withTenantTransaction(w.pool, own, (db) =>
      upsertTenantSmsCredential(db, keyring, {
        tenantId: own,
        provider: "twilio",
        accountSid: OWN_SID,
        authToken: OWN_TOKEN,
        senderNumbers: [OWN_NUMBER],
        at: w.clock.now(),
      }),
    );
    await deliver(requests, own, "o-own");
    await deliver(requests, shared, "o-shared");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");

    expect(twilioCalls).toHaveLength(2);
    const byFrom = new Map(twilioCalls.map((call) => [call.form.get("From"), call]));
    expect(byFrom.get(OWN_NUMBER)).toMatchObject({
      url: `https://api.twilio.com/2010-04-01/Accounts/${OWN_SID}/Messages.json`,
      authorization: basic(OWN_SID, OWN_TOKEN),
    });
    expect(byFrom.get(BOUND_NUMBER)).toMatchObject({
      url: `https://api.twilio.com/2010-04-01/Accounts/${SHARED_SID}/Messages.json`,
      authorization: basic(SHARED_SID, SHARED_TOKEN),
    });

    const { rows } = await w.pool.query<{ sealed: Buffer }>(
      "select auth_token_ciphertext as sealed from tenant_sms_credential",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.sealed.toString("latin1")).not.toContain(OWN_TOKEN);
  });

  it("never sends from a number that is not on the tenant's own account", async () => {
    const own = await tenantWith(smsPolicy({ provider: "twilio", senderNumber: BOUND_NUMBER }));
    const requests = requestService(
      createTwilioSmsProvider({
        accountSid: SHARED_SID,
        authToken: SHARED_TOKEN,
        fetchImpl: twilioFetch,
      }),
      new Map([[own, new Set([BOUND_NUMBER])]]),
    );
    await withTenantTransaction(w.pool, own, (db) =>
      upsertTenantSmsCredential(db, keyring, {
        tenantId: own,
        provider: "twilio",
        accountSid: OWN_SID,
        authToken: OWN_TOKEN,
        senderNumbers: [OWN_NUMBER],
        at: w.clock.now(),
      }),
    );
    await deliver(requests, own, "o-1");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");
    expect(twilioCalls).toHaveLength(0);
  });

  it("waits smsDelayHoursAfterEmail after the first email before texting", async () => {
    const sms = new CaptureSmsProvider();
    const requests = requestService(sms);
    const tenantId = await tenantWith(smsPolicy({ smsDelayHoursAfterEmail: 4 }));
    await deliver(requests, tenantId, "o-1", "buyer@example.org");

    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");
    const { rows } = await w.pool.query<{ state: string; sentAt: Date | null }>(
      `select state, sent_at as "sentAt" from request where tenant_id = $1 and step = 'first'`,
      [tenantId],
    );
    expect(rows[0]).toMatchObject({ state: "sent", sentAt: w.clock.now() });
    expect(sms.sent).toHaveLength(0);

    w.clock.advance(4 * HOUR - MINUTE);
    await requests.processDueJobs("w");
    expect(sms.sent).toHaveLength(0);

    w.clock.advance(MINUTE);
    await requests.processDueJobs("w");
    expect(sms.sent).toHaveLength(1);
  });

  it("does not wait when the order has no email to send", async () => {
    const sms = new CaptureSmsProvider();
    const requests = requestService(sms);
    const tenantId = await tenantWith(smsPolicy({ smsDelayHoursAfterEmail: 4 }));
    await deliver(requests, tenantId, "o-1");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");
    expect(sms.sent).toHaveLength(1);
  });

  it("texts with the email in the same run when the delay is 0", async () => {
    const sms = new CaptureSmsProvider();
    const requests = requestService(sms);
    const tenantId = await tenantWith(smsPolicy());
    await deliver(requests, tenantId, "o-1", "buyer@example.org");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");
    expect(sms.sent).toHaveLength(1);
  });

  it("carries the incentive offer and its FTC disclosure when a reward is offered", async () => {
    const sms = new CaptureSmsProvider();
    const requests = requestService(sms);
    const rewarded = await tenantWith(smsPolicy());
    const plain = await tenantWith(smsPolicy());
    const program = await withTenantTransaction(w.pool, rewarded, (db) =>
      upsertProgram(
        db,
        rewarded,
        {
          enabled: true,
          rewardType: "percentage_off",
          rewardValue: 10,
          currencyCode: null,
          minOrderCents: null,
          codePrefix: "THANKS",
          expiresInDays: 30,
          requireMedia: false,
          disclosureText: DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
        },
        w.clock.now(),
      ),
    );
    await deliver(requests, rewarded, "o-reward");
    await deliver(requests, plain, "o-plain");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");

    const body = (tenantId: string) => sms.sent.find((m) => m.tenantId === tenantId)!.body;
    const claims = (tenantId: string) =>
      verifyCollectionLinkToken(
        keyring,
        /\/v1\/collect\/(\S+)/.exec(body(tenantId))?.[1] ?? "",
        w.clock.now().getTime() / 1000,
      );

    const lines = body(rewarded).split("\n");
    expect(lines.slice(1)).toEqual(["", DEFAULT_INCENTIVE_DISCLOSURE_TEXT, SMS_OPT_OUT_LINE]);
    expect(claims(rewarded)).toMatchObject({ ok: true, offer: invitationOffer(program) });

    expect(body(plain).split("\n").slice(1)).toEqual([SMS_OPT_OUT_LINE]);
    expect(claims(plain)).toMatchObject({ ok: true, offer: null });
  });

  it("texts custom copy without a reward and the vetted body in the store's language with one (R43)", async () => {
    const sms = new CaptureSmsProvider();
    const requests = requestService(sms);
    const custom = "{{storeName}}: our founder reads every note, so tell us anything: {{link}}";
    const german = {
      ...smsPolicy({ messageTemplate: custom }),
      widgets: { ...DEFAULT_REVIEWS_PROFILE.widgets, defaultLocale: "de" as const },
    };
    const rewarded = await tenantWith(german);
    const plain = await tenantWith(german);
    await withTenantTransaction(w.pool, rewarded, (db) =>
      upsertProgram(
        db,
        rewarded,
        {
          enabled: true,
          rewardType: "percentage_off",
          rewardValue: 10,
          currencyCode: null,
          minOrderCents: null,
          codePrefix: "THANKS",
          expiresInDays: 30,
          requireMedia: false,
          disclosureText: DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
        },
        w.clock.now(),
      ),
    );
    await deliver(requests, rewarded, "o-reward");
    await deliver(requests, plain, "o-plain");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");

    const firstLine = (tenantId: string) =>
      sms.sent.find((m) => m.tenantId === tenantId)!.body.split("\n")[0]!;
    expect(firstLine(plain)).toMatch(
      /^Test Store: our founder reads every note, so tell us anything: https:\/\/reviews\.example\.com\/v1\/collect\//,
    );
    const [before] = VETTED_SOLICITATION_TEMPLATES.de.honest_feedback.smsTemplate
      .replace("{{storeName}}", "Test Store")
      .split("{{link}}");
    expect(firstLine(rewarded).startsWith(`${before}https://reviews.example.com/v1/collect/`)).toBe(
      true,
    );
    expect(firstLine(rewarded)).not.toContain("founder");
  });

  it("keeps the reward value and media requirement in the email when the store name collides", async () => {
    const mails: MailProviderSendPayload[] = [];
    const mail: MailProviderDispatch = {
      provider: "capture",
      async sendRaw(payload) {
        mails.push(payload);
        return { providerMessageId: `m-${mails.length}` };
      },
    };
    const requests = requestService(new CaptureSmsProvider(), undefined, mail);
    const policy = smsPolicy();
    const tenantId = await tenantWith({
      ...policy,
      requestPolicy: { ...policy.requestPolicy, senderName: "Fives Club" },
    });
    const facts = { rewardType: "percentage_off", rewardValue: 10, requireMedia: true } as const;
    await withTenantTransaction(w.pool, tenantId, (db) =>
      upsertProgram(
        db,
        tenantId,
        {
          ...facts,
          enabled: true,
          currencyCode: null,
          minOrderCents: null,
          codePrefix: "THANKS",
          expiresInDays: 30,
          disclosureText: renderStructuredIncentiveDisclosure(facts),
        },
        w.clock.now(),
      ),
    );
    await deliver(requests, tenantId, "o-collide", "buyer@example.org");
    w.clock.advance(7 * DAY);
    await requests.processDueJobs("w");

    expect(mails).toHaveLength(1);
    for (const part of [mails[0]!.text, mails[0]!.html]) {
      expect(part).toContain("10% off");
      expect(part).toContain("with a photo or video");
      expect(part).not.toContain("Fives Club");
    }
  });
});

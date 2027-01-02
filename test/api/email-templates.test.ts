import { randomBytes } from "node:crypto";
import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAdminEmailTemplatesHandler } from "../../src/api/email-templates.ts";
import type { AdminAuthContext } from "../../src/api/admin-profile.ts";
import {
  DEFAULT_EMAIL_TEMPLATE,
  VETTED_SOLICITATION_TEMPLATES,
} from "../../src/domain/email-template.ts";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import { DEFAULT_INCENTIVE_DISCLOSURE_TEXT } from "../../src/domain/incentives.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { DEFAULT_REVIEWS_PROFILE } from "../../src/domain/reviews-profile.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import {
  createIncentiveService,
  createMemoryCouponProvider,
} from "../../src/service/incentives.ts";
import {
  CampaignsMailSuppressedError,
  CampaignsWorkspaceNotMappedError,
  createCampaignsMailProvider,
  createKlaviyoEventMailProvider,
} from "../../src/service/mail-providers.ts";
import type { PinnedHttpsRequest } from "../../src/service/pinned-https.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { agent, createWorld, lead, moderator, type World } from "../support/world.ts";

const ACTORS = { lead, moderator, agent } as const;
const PREVIEW = "/v1/admin/requests/email-preview";
const TEST_SEND = "/v1/admin/requests/test-send";
const incentiveProgram = {
  enabled: true,
  rewardType: "percentage_off",
  rewardValue: 15,
  currencyCode: null,
  minOrderCents: null,
  codePrefix: "THANKS",
  expiresInDays: 14,
  requireMedia: false,
  disclosureText: DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
} as const;

describe("admin review request email preview and test send", () => {
  let w: World;
  let mail: CaptureMailProvider;
  let handler: (request: Request) => Promise<Response>;
  let incentives: ReturnType<typeof createIncentiveService>;
  let entitlements: { incentiveCoupons: boolean };

  beforeAll(async () => {
    w = await createWorld();
    mail = new CaptureMailProvider();
    entitlements = { incentiveCoupons: true };
    incentives = createIncentiveService({
      pool: w.pool,
      clock: w.clock,
      couponProvider: createMemoryCouponProvider(),
    });
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      core: w.core,
      senderHmacSecret: "email-template-sender-secret-32b!",
      appBaseUrl: "https://reviews.example.com",
      mailProvider: mail,
    });
    handler = createAdminEmailTemplatesHandler({
      pool: w.pool,
      core: w.core,
      sender: requests.sender,
      authenticate: async (req): Promise<AdminAuthContext | null> => {
        const who = req.headers.get("x-test-auth");
        const tenantId = req.headers.get("x-test-tenant");
        if (!tenantId || (who !== "lead" && who !== "moderator" && who !== "agent")) return null;
        return { tenantId, actor: ACTORS[who] };
      },
      // The entitlement check reads this object, so a test can switch the capability off.
      getEntitlements: async () =>
        ({
          active: true,
          capabilities: { incentiveCoupons: entitlements.incentiveCoupons },
        }) as never,
      publicBaseUrl: "https://reviews.example.com/",
    });
  });
  afterAll(() => w.close());

  async function tenantWithPolicy(
    emailTemplate?: Record<string, unknown>,
    requestPolicyOverrides?: Record<string, unknown>,
  ): Promise<string> {
    const { id } = await w.tenant();
    const profile = {
      ...DEFAULT_REVIEWS_PROFILE,
      requestPolicy: {
        ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
        enabled: true,
        senderName: "Fieldwork Goods",
        senderDomain: "reviews.example.org",
        postalAddress: "100 Plaza, Austin, TX 78701",
        senderAdapter: "capture",
        ...requestPolicyOverrides,
        ...(emailTemplate
          ? { emailTemplate: { ...DEFAULT_EMAIL_TEMPLATE, ...emailTemplate } }
          : {}),
      },
    };
    await w.core.applyProfile(id, profile, await w.core.planProfile(id, profile), lead);
    return id;
  }

  function call(
    path: string,
    init: { as?: keyof typeof ACTORS; tenant?: string; body?: unknown; method?: string } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (init.as) headers["x-test-auth"] = init.as;
    if (init.tenant) headers["x-test-tenant"] = init.tenant;
    return handler(
      new Request(`https://reviews.example.com${path}`, {
        method: init.method ?? "POST",
        headers,
        ...(init.method === "GET" ? {} : { body: JSON.stringify(init.body ?? {}) }),
      }),
    );
  }

  async function rowCounts(tenant: string): Promise<[number, number]> {
    return withTenantTransaction(w.pool, tenant, async (db) => {
      const a = await db.query<{ n: string }>("select count(*) as n from request");
      const b = await db.query<{ n: string }>("select count(*) as n from review_request_order");
      return [Number(a.rows[0]!.n), Number(b.rows[0]!.n)];
    });
  }

  it("renders the saved template with sample items and preview links only", async () => {
    const tenant = await tenantWithPolicy({ heading: "Tell us more" });
    const before = await rowCounts(tenant);
    const res = await call(PREVIEW, { as: "agent", tenant });
    expect(res.status).toBe(200);
    const email = (await res.json()) as { subject: string; html: string; text: string };
    expect(email.subject).toBe("How was your order from Fieldwork Goods?");
    expect(email.html).toContain("Tell us more");
    expect(email.html).toContain("Sample product");
    expect(email.html).toContain("https://reviews.example.com/v1/collect/preview");
    expect(email.html).not.toMatch(/\/v1\/collect\/(?!preview)/);
    expect(email.text).toContain("/v1/collect/preview");
    expect(email.html).toContain("100 Plaza, Austin, TX 78701");
    expect(await rowCounts(tenant)).toEqual(before);
  });

  it("uses the default copy for a tenant with no saved template and applies draft overrides", async () => {
    const { id: tenant } = await w.tenant();
    const base = (await (await call(PREVIEW, { as: "moderator", tenant })).json()) as {
      subject: string;
      html: string;
    };
    expect(base.subject).toBe("How was your order from Your store?");
    expect(base.html).toContain(DEFAULT_EMAIL_TEMPLATE.heading);

    const res = await call(PREVIEW, {
      as: "moderator",
      tenant,
      body: {
        emailTemplate: { heading: "Draft heading", ctaLabel: "Rate it" },
        step: "reminder",
        items: [
          { productId: "p-1", title: "Cedar <Box>", imageUrl: "https://cdn.example.com/a.jpg" },
        ],
      },
    });
    expect(res.status).toBe(200);
    const draft = (await res.json()) as { subject: string; html: string };
    expect(draft.subject).toBe("A quick reminder from Your store");
    expect(draft.html).toContain("Draft heading");
    expect(draft.html).toContain("Rate it");
    expect(draft.html).toContain("Cedar &lt;Box&gt;");
    expect(draft.html).not.toContain("Sample product");
  });

  it("merges a draft onto the saved template", async () => {
    const tenant = await tenantWithPolicy({ heading: "Saved heading", ctaLabel: "Saved CTA" });
    const res = await call(PREVIEW, {
      as: "lead",
      tenant,
      body: { emailTemplate: { ctaLabel: "Draft CTA" } },
    });
    const html = ((await res.json()) as { html: string }).html;
    expect(html).toContain("Saved heading");
    expect(html).toContain("Draft CTA");
    expect(html).not.toContain("Saved CTA");
  });

  it("refuses an invalid draft or item list with 400 and the issues", async () => {
    const { id: tenant } = await w.tenant();
    const res = await call(PREVIEW, {
      as: "lead",
      tenant,
      body: {
        emailTemplate: { heading: "Leave a 5-star review", logoUrl: "javascript:alert(1)" },
      },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; detail: { issues: string[] } };
    expect(body.error).toBe("invalid_content");
    expect(body.detail.issues.length).toBeGreaterThanOrEqual(2);

    const badItems = [
      { items: Array.from({ length: 8 }, (_, i) => ({ productId: `p${i}`, title: "T" })) },
      { items: [{ productId: "", title: "T" }] },
      { items: [{ productId: "p", title: "x".repeat(201) }] },
      { items: [{ productId: "p", title: "T", imageUrl: "http://cdn.example.com/a.jpg" }] },
      { step: "third" },
    ];
    for (const bad of badItems) {
      expect((await call(PREVIEW, { as: "lead", tenant, body: bad })).status).toBe(400);
    }
  });

  it("adds the incentive disclosure only for an enabled program on an entitled plan", async () => {
    const tenant = await tenantWithPolicy();
    const marker = renderStructuredIncentiveDisclosure({
      ...incentiveProgram,
      presetId: "concise",
    });
    const none = ((await (await call(PREVIEW, { as: "lead", tenant })).json()) as { html: string })
      .html;
    expect(none).not.toContain("thank-you reward");

    await incentives.upsertProgram(tenant, { ...incentiveProgram, disclosureText: marker }, lead);
    const withProgram = (await (await call(PREVIEW, { as: "lead", tenant })).json()) as {
      html: string;
      text: string;
    };
    expect(withProgram.html).toContain(marker);
    expect(withProgram.text).toContain(marker);

    entitlements.incentiveCoupons = false;
    try {
      const gated = (await (await call(PREVIEW, { as: "lead", tenant })).json()) as {
        html: string;
      };
      expect(gated.html).not.toContain(marker);
    } finally {
      entitlements.incentiveCoupons = true;
    }
  });

  it("previews custom copy without a reward and only vetted copy beside one (R43)", async () => {
    const tenant = await tenantWithPolicy({
      heading: "Our founder reads every note",
      introBody: "Tell us about your order in your own words.",
      accentColor: "#AA3300",
    });
    type Email = { subject: string; html: string; text: string };
    const preview = async (body: unknown = {}) =>
      (await (await call(PREVIEW, { as: "lead", tenant, body })).json()) as Email;

    const unrewarded = await preview();
    expect(unrewarded.html).toContain("Our founder reads every note");

    await incentives.upsertProgram(tenant, incentiveProgram, lead);
    const rewarded = await preview();
    expect(rewarded.html).not.toContain("Our founder reads every note");
    expect(rewarded.text).not.toContain("Tell us about your order in your own words.");
    expect(rewarded.html).toContain(DEFAULT_EMAIL_TEMPLATE.heading);
    expect(rewarded.html).toContain(DEFAULT_EMAIL_TEMPLATE.introBody);
    expect(rewarded.html).toContain("#AA3300");
    expect(rewarded.html).toContain("thank-you reward");

    const es = VETTED_SOLICITATION_TEMPLATES.es.honest_feedback;
    const spanish = await preview({
      locale: "es",
      emailTemplate: { heading: "Cuéntanos lo que quieras" },
    });
    expect(spanish.html).not.toContain("Cuéntanos lo que quieras");
    expect(spanish.html).toContain(es.heading);
    expect(spanish.subject).toBe(es.subjectTemplate.replace("{{storeName}}", "Fieldwork Goods"));
  });

  it("sends a [Test] email as transactional mail for a lead or moderator", async () => {
    const tenant = await tenantWithPolicy();
    const before = await rowCounts(tenant);
    for (const as of ["lead", "moderator"] as const) {
      const sentBefore = mail.sent.length;
      const res = await call(TEST_SEND, {
        as,
        tenant,
        body: { to: `${as}@example.com`, emailTemplate: { heading: "Draft heading" } },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        sent: true,
        status: "sent",
        provider: "capture",
        subject: "[Test] How was your order from Fieldwork Goods?",
      });
      expect(mail.sent.length).toBe(sentBefore + 1);
      const message = mail.sent.at(-1)!;
      expect(message.subject).toBe("[Test] How was your order from Fieldwork Goods?");
      expect(message.toEmail).toBe(`${as}@example.com`);
      expect(message.tenantKey).toBe(tenant);
      expect(message.idempotencyKey).toContain(`reviews-test:${tenant}:`);
    }
    expect(await rowCounts(tenant)).toEqual(before);
  });

  it("keeps the selected language on every test link without using a real order", async () => {
    const tenant = await tenantWithPolicy();
    const before = await rowCounts(tenant);
    const sent = mail.sent.length;
    const body = {
      to: "operator@example.org",
      locale: "ar",
      step: "reminder_2",
      items: [{ productId: "real-order", title: "Untrusted order" }],
    };
    expect(
      (
        await call(TEST_SEND, {
          as: "moderator",
          tenant,
          body: { ...body, locale: "not-a-locale" },
        })
      ).status,
    ).toBe(400);
    expect(mail.sent).toHaveLength(sent);
    // The capture log intentionally omits message bodies. Inspect only this synthetic call.
    const capture = vi.spyOn(mail, "sendRaw");
    try {
      const response = await call(TEST_SEND, { as: "moderator", tenant, body });
      expect(response.status).toBe(200);
      expect(mail.sent).toHaveLength(sent + 1);
      expect(capture).toHaveBeenCalledTimes(1);
      const message = capture.mock.calls[0]![0];
      expect(message.subject).toBe("[Test] تذكير أخير: كيف كان طلبك من Fieldwork Goods؟");
      expect(message.html).toContain('<html lang="ar" dir="rtl">');
      expect(message.html).not.toMatch(
        /real-order|Untrusted order|\/v1\/collect\/(?!preview)|\/v1\/unsubscribe/,
      );
      for (let rating = 1; rating <= 5; rating++) {
        expect(message.html).toContain(
          `/v1/collect/preview?lang=ar&amp;productId=sample-1&amp;rating=${rating}`,
        );
      }
    } finally {
      capture.mockRestore();
    }
    expect(await rowCounts(tenant)).toEqual(before);
  });

  it("keeps the recipient out of the response and refuses roles that may not send", async () => {
    const tenant = await tenantWithPolicy();
    const sentBefore = mail.sent.length;
    const res = await call(TEST_SEND, { as: "agent", tenant, body: { to: "agent@example.com" } });
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("agent@example.com");
    expect(mail.sent.length).toBe(sentBefore);
  });

  it("refuses an invalid recipient without echoing it", async () => {
    const tenant = await tenantWithPolicy();
    for (const to of ["not-an-address", "a@example.com, b@example.com", "", 5, undefined]) {
      const res = await call(TEST_SEND, { as: "lead", tenant, body: { to } });
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).toContain("invalid_content");
      expect(text).not.toContain("not-an-address");
    }
  });

  it("allows 5 test sends a minute per tenant and then answers 429", async () => {
    const tenant = await tenantWithPolicy();
    for (let i = 0; i < 5; i++) {
      expect(
        (await call(TEST_SEND, { as: "lead", tenant, body: { to: `r${i}@example.com` } })).status,
      ).toBe(200);
    }
    const limited = await call(TEST_SEND, { as: "lead", tenant, body: { to: "r6@example.com" } });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    const other = await tenantWithPolicy();
    expect(
      (await call(TEST_SEND, { as: "lead", tenant: other, body: { to: "x@example.com" } })).status,
    ).toBe(200);
  });

  it.each([
    ["uninstalled", "update tenant set uninstalled_at = now() where id = $1"],
    [
      "asked to redact",
      "update tenant set uninstalled_at = now(), redact_requested_at = now() where id = $1",
    ],
  ])("refuses a test send for a shop that is %s, without mailing", async (_, end) => {
    const tenant = await tenantWithPolicy();
    await w.pool.query(end, [tenant]);
    const sentBefore = mail.sent.length;
    const res = await call(TEST_SEND, { as: "lead", tenant, body: { to: "lead@example.com" } });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: "illegal_transition",
      detail: { reason: "tenant_inactive" },
    });
    expect(mail.sent.length).toBe(sentBefore);
  });

  it("uses reward-accurate fallback disclosures in preview and test send and rejects split-field rating gates", async () => {
    const tenant = await tenantWithPolicy();
    await w.pool.query(
      `insert into incentive_program
         (tenant_id, enabled, reward_type, reward_value, currency_code, min_order_cents,
          code_prefix, expires_in_days, require_media, disclosure_text, updated_at)
       values ($1, true, 'loyalty_points', 200, null, null, 'PTS', 30, false, $2, now())
       on conflict (tenant_id) do update
         set enabled = true, reward_type = 'loyalty_points', reward_value = 200,
             currency_code = null, min_order_cents = null, disclosure_text = excluded.disclosure_text`,
      [tenant, "Rate us 5—get a coupon."],
    );

    const preview = await call(PREVIEW, { as: "lead", tenant, body: {} });
    expect(preview.status).toBe(200);
    const rendered = (await preview.json()) as { html: string; text: string };
    expect(rendered.html).toContain("loyalty points");
    expect(rendered.html).not.toContain("thank-you coupon");
    expect(rendered.text).toContain("loyalty points");
    expect(rendered.text).not.toContain("thank-you coupon");

    const capture = vi.spyOn(mail, "sendRaw");
    try {
      const sent = await call(TEST_SEND, { as: "lead", tenant, body: { to: "owner@example.com" } });
      expect(sent.status).toBe(200);
      expect(capture).toHaveBeenCalledTimes(1);
      const captured = capture.mock.calls[0]![0];
      expect(captured.html).toContain("loyalty points");
      expect(captured.html).not.toContain("thank-you coupon");
      expect(captured.text).toContain("loyalty points");
      expect(captured.text).not.toContain("thank-you coupon");
    } finally {
      capture.mockRestore();
    }

    const split = await call(PREVIEW, {
      as: "lead",
      tenant,
      body: {
        emailTemplate: {
          heading: "Your rating must be",
          introBody: "5 to get the coupon.",
        },
      },
    });
    expect(split.status).toBe(400);

    // R16-03: 3-field split (senderName + heading + introBody) must be rejected on both preview and test-send.
    const splitTenant = await tenantWithPolicy(
      {
        subjectTemplate: "Tell us about your order",
        reminderSubjectTemplate: "Tell us about your order",
      },
      { senderName: "No coupon" },
    );
    const threeFieldBody = {
      emailTemplate: {
        subjectTemplate: "Tell us about your order",
        reminderSubjectTemplate: "Tell us about your order",
        heading: "for a negative",
        introBody: "review.",
      },
    };
    expect(
      (await call(PREVIEW, { as: "lead", tenant: splitTenant, body: threeFieldBody })).status,
    ).toBe(400);
    expect(
      (
        await call(TEST_SEND, {
          as: "lead",
          tenant: splitTenant,
          body: { ...threeFieldBody, to: "owner@example.com" },
        })
      ).status,
    ).toBe(400);

    // R16-03: sender -> subject -> heading split AND prohibited preview item titles return HTTP 400.
    const subjectHeaderTenant = await tenantWithPolicy(
      {
        subjectTemplate: "Tell us about your order",
        reminderSubjectTemplate: "Tell us about your order",
      },
      { senderName: "No loyalty" },
    );
    const subjectHeaderBody = {
      emailTemplate: {
        subjectTemplate: "points for",
        reminderSubjectTemplate: "Tell us about your order",
        heading: "negative reviews.",
        introBody: "Share your thoughts.",
      },
    };
    expect(
      (await call(PREVIEW, { as: "lead", tenant: subjectHeaderTenant, body: subjectHeaderBody }))
        .status,
    ).toBe(400);
    expect(
      (
        await call(TEST_SEND, {
          as: "lead",
          tenant: subjectHeaderTenant,
          body: { ...subjectHeaderBody, to: "owner@example.com" },
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await call(PREVIEW, {
          as: "lead",
          tenant,
          body: {
            items: [
              {
                productId: "p1",
                title: "Kettle. No loyalty points for negative reviews.",
                imageUrl: null,
              },
            ],
          },
        })
      ).status,
    ).toBe(400);
  });

  it("refuses unauthenticated calls and other methods", async () => {
    const { id: tenant } = await w.tenant();
    expect((await call(PREVIEW)).status).toBe(401);
    expect((await call(TEST_SEND, { body: { to: "a@example.com" } })).status).toBe(401);
    expect((await call(PREVIEW, { as: "lead", tenant, method: "GET" })).status).toBe(405);
  });
});

const authenticate = async (req: Request): Promise<AdminAuthContext | null> => {
  const tenantId = req.headers.get("x-test-tenant");
  return tenantId ? { tenantId, actor: lead } : null;
};

function testSend(handler: (request: Request) => Promise<Response>, tenant: string) {
  return handler(
    new Request(`https://reviews.example.com${TEST_SEND}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-tenant": tenant },
      body: JSON.stringify({ to: "owner@example.com" }),
    }),
  );
}

describe("test send held to the tenant senderAdapter and provider errors", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  const failingWith = (error: Error) =>
    createAdminEmailTemplatesHandler({
      pool: w.pool,
      core: w.core,
      sender: {
        send: async () => {
          throw error;
        },
      },
      authenticate,
    });

  async function tenantWithAdapter(
    senderAdapter: "capture" | "resend" | "ses_tenant" | "campaigns",
  ) {
    const { id } = await w.tenant();
    const profile = {
      ...DEFAULT_REVIEWS_PROFILE,
      requestPolicy: {
        ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
        enabled: true,
        senderName: "Fieldwork Goods",
        senderDomain: "reviews.example.org",
        postalAddress: "100 Plaza, Austin, TX 78701",
        senderAdapter,
      },
    };
    await w.core.applyProfile(id, profile, await w.core.planProfile(id, profile), lead);
    return id;
  }

  it("never hands a capture or mismatched tenant's test send to the live provider", async () => {
    const live: string[] = [];
    const app = composeReviewsApp(
      w.pool,
      parseRuntimeConfig({
        DATABASE_URL: "postgresql://localhost/reviews",
        APP_BASE_URL: "https://reviews.example.org",
        KEYRING_JSON: JSON.stringify({ k1: Buffer.alloc(32, 7).toString("base64") }),
        KEYRING_PRIMARY_KEY_ID: "k1",
        CHECKOUT_SIGNING_SECRET: randomBytes(32).toString("base64"),
        SENDER_HMAC_SECRET: randomBytes(32).toString("base64"),
        DEFAULT_SENDER_DOMAIN: "reviews.example.org",
      }),
      w.clock,
      {
        // Stands in for live Resend: every call here would be a real email.
        mailProvider: {
          provider: "resend",
          async sendRaw(payload) {
            live.push(payload.toEmail);
            return { providerMessageId: `re-${live.length}` };
          },
        },
      },
    );
    const handler = createAdminEmailTemplatesHandler({
      pool: w.pool,
      core: app.core,
      sender: app.requests.sender,
      authenticate,
      checkSenderAdapter: app.checkTestSendAdapter,
    });

    const captured = await testSend(handler, await tenantWithAdapter("capture"));
    expect(captured.status).toBe(200);
    expect(await captured.json()).toMatchObject({
      sent: true,
      status: "sent",
      provider: "capture",
    });
    expect(live).toEqual([]);

    const mismatched = await testSend(handler, await tenantWithAdapter("ses_tenant"));
    expect(mismatched.status).toBe(200);
    expect(await mismatched.json()).toMatchObject({
      sent: false,
      status: "rejected",
      provider: "resend",
      suppressReason: "sender_adapter_mismatch",
    });
    expect(live).toEqual([]);

    const matched = await testSend(handler, await tenantWithAdapter("resend"));
    expect(await matched.json()).toMatchObject({ sent: true, provider: "resend" });
    expect(live).toEqual(["owner@example.com"]);
  });

  it("sends a Klaviyo tenant's test send as a review requested event", async () => {
    const calls: PinnedHttpsRequest[] = [];
    const app = composeReviewsApp(
      w.pool,
      parseRuntimeConfig({
        DATABASE_URL: "postgresql://localhost/reviews",
        APP_BASE_URL: "https://reviews.example.org",
        KEYRING_JSON: JSON.stringify({ k1: Buffer.alloc(32, 7).toString("base64") }),
        KEYRING_PRIMARY_KEY_ID: "k1",
        CHECKOUT_SIGNING_SECRET: randomBytes(32).toString("base64"),
        SENDER_HMAC_SECRET: randomBytes(32).toString("base64"),
        DEFAULT_SENDER_DOMAIN: "reviews.example.org",
      }),
      w.clock,
      {
        mailProvider: createKlaviyoEventMailProvider({
          apiKey: "pk_test_klaviyo_key",
          resolveHostIps: async () => ["93.184.216.34"],
          transport: async (request) => {
            calls.push(request);
            return { status: 202 };
          },
        }),
      },
    );
    const handler = createAdminEmailTemplatesHandler({
      pool: w.pool,
      core: app.core,
      sender: app.requests.sender,
      authenticate,
      checkSenderAdapter: app.checkTestSendAdapter,
    });

    // An injected provider is checked against its own name, which Klaviyo gives as "resend".
    const res = await testSend(handler, await tenantWithAdapter("resend"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      sent: true,
      status: "sent",
      provider: "klaviyo_event",
    });
    expect(calls).toHaveLength(1);
    const event = JSON.parse(calls[0]!.body) as {
      data: {
        attributes: {
          metric: { data: { attributes: { name: string } } };
          properties: Record<string, string>;
        };
      };
    };
    expect(event.data.attributes.metric.data.attributes.name).toBe("Archway Review Requested");
    expect(event.data.attributes.properties).toMatchObject({
      collect_url: "https://reviews.example.com/v1/collect/preview?lang=en",
      order_id: "test",
      step: "first",
      test: "true",
      subject: "[Test] How was your order from Fieldwork Goods?",
    });
  });

  it.each(["queued", "sent"])(
    "keeps the Campaigns %s receipt through the shared sender",
    async (status) => {
      const tenant = await tenantWithAdapter("campaigns");
      const workspace = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const config = parseRuntimeConfig({
        DATABASE_URL: "postgresql://localhost/reviews",
        APP_BASE_URL: "https://reviews.example.org",
        KEYRING_JSON: JSON.stringify({ k1: Buffer.alloc(32, 7).toString("base64") }),
        KEYRING_PRIMARY_KEY_ID: "k1",
        CHECKOUT_SIGNING_SECRET: randomBytes(32).toString("base64"),
        SENDER_HMAC_SECRET: randomBytes(32).toString("base64"),
        DEFAULT_SENDER_DOMAIN: "reviews.example.org",
        MAIL_PROVIDER: "campaigns",
        CAMPAIGNS_BASE_URL: "https://campaigns.example.org",
        CAMPAIGNS_ADMIN_KEY: randomBytes(32).toString("base64"),
        EMAIL_OPT_OUT_WORKSPACE_BINDINGS_JSON: JSON.stringify({ [workspace]: tenant }),
      });
      const app = composeReviewsApp(w.pool, config, w.clock);
      // Exercise the runtime tenant check, with transport confined to the synthetic provider.
      const transport = vi.fn(async () => Response.json({ ok: true, status, delivery_id: "test" }));
      const requests = createRequestService({
        pool: w.pool,
        clock: w.clock,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
        core: w.core,
        senderHmacSecret: "email-template-sender-secret-32b!",
        appBaseUrl: "https://reviews.example.com",
        transactionalMailProvider: createCampaignsMailProvider({
          baseUrl: "https://campaigns.example.org",
          adminKey: randomBytes(32).toString("base64"),
          stream: "support",
          workspaceIdsByTenant: new Map([[tenant, workspace]]),
          fetch: transport,
        }),
      });
      const handler = createAdminEmailTemplatesHandler({
        pool: w.pool,
        core: app.core,
        sender: requests.sender,
        authenticate,
        checkSenderAdapter: app.checkTestSendAdapter,
      });
      const response = await testSend(handler, tenant);
      expect(response.status).toBe(200);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(await response.json()).toMatchObject({ sent: true, status, provider: "campaigns" });
    },
  );

  it("answers Campaigns refusals and upstream failures without a 500", async () => {
    const tenant = await tenantWithAdapter("capture");

    const suppressed = await testSend(
      failingWith(new CampaignsMailSuppressedError("unsubscribed")),
      tenant,
    );
    expect(suppressed.status).toBe(200);
    expect(await suppressed.json()).toEqual({
      sent: false,
      status: "suppressed",
      provider: "campaigns",
      subject: "[Test] How was your order from Fieldwork Goods?",
      suppressReason: "unsubscribed",
    });

    const unmapped = await testSend(failingWith(new CampaignsWorkspaceNotMappedError()), tenant);
    expect(unmapped.status).toBe(422);
    expect(await unmapped.json()).toMatchObject({
      sent: false,
      status: "rejected",
      provider: "campaigns",
      suppressReason: "workspace_not_mapped",
    });

    const down = await testSend(failingWith(new Error("upstream secret detail")), tenant);
    expect(down.status).toBe(502);
    const text = await down.text();
    expect(JSON.parse(text)).toEqual({ error: "mail_delivery_failed" });
    expect(text).not.toContain("secret");
  });
});

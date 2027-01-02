// No shopper is promised a coupon the store cannot issue (R41), and a coupon the provider refuses
// before it sends anything never leaves a create unresolved. Every shopper surface runs through
// the composed app: the emailed and texted invitation, the hosted form, the admin email preview and
// Customer Accounts. The stores here cannot issue because the shop's currency is not the
// program's, or because no coupon provider exists at all.
import { randomBytes, randomUUID } from "node:crypto";
import { CaptureMailProvider, type MailProviderSendPayload } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import {
  mintCollectionLinkToken,
  verifyCollectionLinkToken,
} from "../../src/domain/collection-link.ts";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import type { IncentiveProgramInput } from "../../src/domain/incentive-program.ts";
import { invitationOffer, matchesInvitationOffer } from "../../src/domain/incentives.ts";
import { encryptTenantText } from "../../src/domain/keyring.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { signShopifySessionToken } from "../../src/domain/shopify-session-token.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import {
  createMemoryCouponProvider,
  createSessionShopifyCouponProvider,
  createUnavailableCouponProvider,
  type CouponProvider,
} from "../../src/service/incentives.ts";
import { CaptureSmsProvider } from "../../src/service/sms-providers.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { upsertConnector } from "../../src/store/ecosystem-integrations.ts";
import { getProgram } from "../../src/store/incentives.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

const secret = () => randomBytes(32).toString("base64");
const ADMIN_SECRET = secret();
const SHOPIFY_SECRET = secret();
const CLIENT_ID = "r41-client";
const APP_BASE = "https://reviews.example.org";

function env(shopify: boolean) {
  return {
    DATABASE_URL: "postgresql://localhost/reviews",
    APP_BASE_URL: APP_BASE,
    KEYRING_JSON: JSON.stringify({ primary: secret() }),
    KEYRING_PRIMARY_KEY_ID: "primary",
    CHECKOUT_SIGNING_SECRET: secret(),
    SENDER_HMAC_SECRET: secret(),
    ADMIN_HMAC_SECRET: ADMIN_SECRET,
    ...(shopify ? { SHOPIFY_CLIENT_ID: CLIENT_ID, SHOPIFY_CLIENT_SECRET: SHOPIFY_SECRET } : {}),
  };
}

class BodyCapture extends CaptureMailProvider {
  readonly payloads: MailProviderSendPayload[] = [];
  override async sendRaw(payload: MailProviderSendPayload) {
    this.payloads.push(payload);
    return super.sendRaw(payload);
  }
}

const usdFixed = {
  enabled: true,
  rewardType: "fixed_amount_off",
  rewardValue: 500,
  currencyCode: "USD",
  minOrderCents: null,
  codePrefix: "THANKS",
  expiresInDays: 14,
  requireMedia: false,
  disclosureText: renderStructuredIncentiveDisclosure({
    rewardType: "fixed_amount_off",
    rewardValue: 500,
    currencyCode: "USD",
    requireMedia: false,
  }),
} as const;

const percent = {
  enabled: true,
  rewardType: "percentage_off",
  rewardValue: 15,
  currencyCode: null,
  minOrderCents: null,
  codePrefix: "THANKS",
  expiresInDays: 14,
  requireMedia: false,
  disclosureText: renderStructuredIncentiveDisclosure({
    rewardType: "percentage_off",
    rewardValue: 15,
    requireMedia: false,
  }),
} as const;

type Program = IncentiveProgramInput;

/** The incentive_program section for `p`, in Config v1's spelling. */
const section = (p: Program) => ({
  enabled: p.enabled,
  reward_type: p.rewardType,
  reward_value: p.rewardValue,
  currency_code: p.currencyCode,
  min_order_cents: p.minOrderCents,
  code_prefix: p.codePrefix,
  expires_in_days: p.expiresInDays,
  require_media: p.requireMedia,
  disclosure_text: p.disclosureText,
});

interface Rig {
  readonly app: ReturnType<typeof composeReviewsApp>;
  readonly handler: (request: Request) => Promise<Response>;
  readonly mail: BodyCapture;
  readonly sms: CaptureSmsProvider;
}

function rig(w: World, couponProvider: CouponProvider | undefined, shopify = true): Rig {
  const mail = new BodyCapture();
  const sms = new CaptureSmsProvider();
  const app = composeReviewsApp(w.pool, parseRuntimeConfig(env(shopify)), w.clock, {
    mailProvider: mail,
    smsProvider: sms,
    ...(couponProvider ? { couponProvider } : {}),
  });
  return { app, handler: createReviewsAppHandler(app), mail, sms };
}

/** A Shopify provider whose shop answers `currency`. `sent` holds every GraphQL body it received. */
function shopifyProvider(w: World, currency: string, sent: string[]): CouponProvider {
  return createSessionShopifyCouponProvider({
    clock: w.clock,
    resolveShopSession: async () => ({
      graphqlEndpoint: "https://shop.example.org/graphql",
      accessToken: "fixture",
    }),
    fetchImpl: async (_, init) => {
      sent.push(String(init?.body));
      return Response.json({ data: { shop: { currencyCode: currency } } });
    },
  });
}

const smsPolicy = {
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
    },
  },
};

describe("coupon offers follow what the store can issue (R41)", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  /** A Shopify store with one delivered order, an email and SMS policy, and the given plan. */
  async function shop(r: Rig, plan: "free" | "starter" | "growth" = "growth") {
    const n = randomUUID();
    const shopDomain = `${n}.myshopify.com`;
    const { id: tenantId } = await r.app.core.createTenant({
      host: "shopify",
      shopKey: shopDomain,
    });
    w.clock.set("2027-01-04T20:00:00.000Z");
    await w.pool.query(
      `insert into host_install (tenant_id, host, shop_domain, installed_at, updated_at)
       values ($1, 'shopify', $2, now(), now())`,
      [tenantId, shopDomain],
    );
    await r.app.billing.recordSubscriptionUpdate(tenantId, { planTier: plan, status: "active" });
    await r.app.core.applyProfile(
      tenantId,
      smsPolicy,
      await r.app.core.planProfile(tenantId, smsPolicy),
      lead,
    );
    const customerId = "777";
    const orderId = `order-${n}`;
    await r.app.requests.recordOrderCreated(tenantId, {
      orderId,
      customerId,
      email: `buyer-${n}@example.com`,
      displayName: "Buyer",
      phone: "+1 (555) 010-0001",
      hasSmsConsent: true,
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-1", productId: "prod-1", title: "Mug", imageUrl: null }],
    });
    await r.app.requests.handleFulfillmentDelivered(tenantId, orderId);
    return { tenantId, shopDomain, customerId, orderId };
  }

  /** A program row as an earlier save left it, with no provider check. */
  async function insertEnabled(tenantId: string, p: Program) {
    await w.pool.query(
      `insert into incentive_program
         (tenant_id, enabled, reward_type, reward_value, currency_code, min_order_cents,
          code_prefix, expires_in_days, require_media, disclosure_text, updated_at)
       values ($1, true, $2, $3, $4, $5, $6, $7, $8, $9, now())`,
      [
        tenantId,
        p.rewardType,
        p.rewardValue,
        p.currencyCode,
        p.minOrderCents,
        p.codePrefix,
        p.expiresInDays,
        p.requireMedia,
        p.disclosureText,
      ],
    );
  }

  const enabledRows = async (tenantId: string) =>
    (
      await w.pool.query("select 1 from incentive_program where tenant_id = $1 and enabled", [
        tenantId,
      ])
    ).rows.length;

  const awardRows = async (tenantId: string) =>
    (
      await w.pool.query<{ issuances: number; deliveries: number }>(
        `select (select count(*)::int from incentive_issuance where tenant_id = $1) as issuances,
           (select count(*)::int from integration_delivery where tenant_id = $1) as deliveries`,
        [tenantId],
      )
    ).rows[0];

  /** A USD shop whose `failing` request answers 503 while `down.value` holds. */
  function flakyShop(failing: string, sent: string[], down = { value: true }) {
    return createSessionShopifyCouponProvider({
      clock: w.clock,
      resolveShopSession: async () => ({
        graphqlEndpoint: "https://shop.example.org/graphql",
        accessToken: "fixture",
      }),
      fetchImpl: async (_, init) => {
        const body = String(init?.body);
        sent.push(body);
        if (down.value && body.includes(failing)) return new Response("busy", { status: 503 });
        return Response.json({
          data: {
            shop: { currencyCode: "USD" },
            discountCodeBasicCreate: {
              codeDiscountNode: { id: "gid://shopify/DiscountCodeNode/1" },
              userErrors: [],
            },
          },
        });
      },
    });
  }

  /** A POST a signed-in lead makes through the admin proxy. */
  function adminPost(r: Rig, tenantId: string, path: string, body: unknown) {
    const rawBody = JSON.stringify(body);
    const timestamp = Math.floor(w.clock.now().getTime() / 1000);
    return r.handler(
      new Request(`${APP_BASE}${path}`, {
        method: "POST",
        body: rawBody,
        headers: {
          "content-type": "application/json",
          "x-archway-timestamp": String(timestamp),
          "x-archway-tenant": tenantId,
          "x-archway-actor": lead.id,
          "x-archway-actor-kind": "person",
          "x-archway-role": "lead",
          "x-archway-admin-signature": signAdminS2SRequest({
            secret: ADMIN_SECRET,
            timestamp,
            method: "POST",
            pathnameAndQuery: path,
            rawBody,
            tenantId,
            actorId: lead.id,
            actorKind: "person",
            role: "lead",
          }),
        },
      }),
    );
  }

  /** A live apply over HTTP of the store's own export with `p` as its incentive program. */
  async function applyProgram(r: Rig, tenantId: string, p: Program) {
    const exported = await r.app.configV1.exportConfigV1(tenantId, lead);
    const config = {
      ...exported.config,
      resources: { ...exported.config.resources, incentive_program: section(p) },
    };
    const plan = await r.app.configV1.diffConfigV1(tenantId, config);
    expect(plan.has_changes).toBe(true);
    const dry = await r.app.configV1.applyConfigV1(tenantId, lead, config);
    expect(dry).toMatchObject({ dry_run: true, applied: false });
    const response = await adminPost(r, tenantId, "/v1/config/apply", {
      config,
      dry_run: false,
      expected_revision: plan.base_revision,
      plan_hash: plan.plan_hash,
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  /** What each shopper surface promises right now. */
  async function observe(r: Rig, s: Awaited<ReturnType<typeof shop>>, p: Program) {
    const keyring = r.app.keyring;
    const nowSec = () => Math.floor(w.clock.now().getTime() / 1000);
    const offerOf = (url: string) => {
      const claims = verifyCollectionLinkToken(
        keyring,
        /\/v1\/collect\/([^"?\s]+)/.exec(url)![1]!,
        nowSec(),
      );
      if (!claims.ok) throw new Error("collection link did not verify");
      return claims.offer ?? null;
    };

    w.clock.advance(7 * DAY);
    // Every store in this file shares the queue, and one call runs at most 50 jobs.
    while ((await r.app.requests.processDueJobs("w")) > 0);
    const email = r.mail.payloads.find(
      (m) => m.tenantKey === s.tenantId || m.workspaceId === s.tenantId,
    );
    const text = r.sms.sent.find((m) => m.tenantId === s.tenantId);
    if (!email || !text) throw new Error("the invitations were not sent");

    const formToken = mintCollectionLinkToken(
      keyring,
      {
        tenantId: s.tenantId,
        requestId: randomUUID(),
        orderId: s.orderId,
        boundIdentity: { customerId: s.customerId, emailHmac: null },
      },
      nowSec(),
    );
    const form = await r.app.collection.loadFormByToken(formToken);

    const preview = await adminPost(r, s.tenantId, "/v1/admin/requests/email-preview", {});
    expect(preview.status).toBe(200);
    const previewText = ((await preview.json()) as { text: string }).text;

    const jwt = signShopifySessionToken(
      {
        aud: CLIENT_ID,
        dest: `https://${s.shopDomain}`,
        sub: `gid://shopify/Customer/${s.customerId}`,
        exp: nowSec() + 120,
        iat: nowSec(),
      },
      SHOPIFY_SECRET,
    );
    const account = await r.handler(
      new Request(`${APP_BASE}/v1/customer-account/orders/${s.orderId}/reviews`, {
        headers: { authorization: `Bearer ${jwt}` },
      }),
    );
    expect(account.status).toBe(200);
    const { incentiveOffered } = (await account.json()) as { incentiveOffered: boolean };

    return {
      emailOffered: offerOf(email.html) !== null,
      emailDisclosed: email.text.includes(p.disclosureText),
      smsOffered: offerOf(text.body) !== null,
      smsDisclosed: text.body.includes(p.disclosureText),
      formOffered: form.incentiveDisclosure !== null || form.incentiveVersion !== undefined,
      formDisclosed: form.incentiveDisclosure === p.disclosureText,
      previewDisclosed: previewText.includes(p.disclosureText),
      accountOffered: incentiveOffered,
    };
  }

  const nothingOffered = {
    emailOffered: false,
    emailDisclosed: false,
    smsOffered: false,
    smsDisclosed: false,
    formOffered: false,
    formDisclosed: false,
    previewDisclosed: false,
    accountOffered: false,
  };
  const everythingOffered = Object.fromEntries(
    Object.keys(nothingOffered).map((key) => [key, true]),
  ) as typeof nothingOffered;

  async function issueOnPassedReview(r: Rig, tenantId: string) {
    const { reviewId } = await r.app.core.submitReview(tenantId, {
      subject: { kind: "product", productId: "prod-1" },
      content: { rating: 4, body: "Great build quality!" },
    });
    const issued = r.app.incentives.issueForReview(tenantId, reviewId);
    const unresolved = async () =>
      (
        await w.pool.query<{ n: number }>(
          "select unresolved_creates::int as n from incentive_issuance where tenant_id = $1 and review_id = $2",
          [tenantId, reviewId],
        )
      ).rows.map((row) => row.n);
    return { issued, unresolved, reviewId };
  }

  describe("a Shopify store whose currency is not the program's", () => {
    let sent: string[];
    let r: Rig;
    beforeAll(() => {
      sent = [];
      r = rig(w, shopifyProvider(w, "JPY", sent));
    });

    it("refuses to enable a USD amount off in a JPY shop and names the shop currency", async () => {
      const s = await shop(r);
      await expect(
        r.app.incentives.upsertProgram(s.tenantId, usdFixed, lead),
      ).rejects.toMatchObject({
        code: "invalid_command",
        detail: { reason: "discount_currency_mismatch", shopCurrency: "JPY" },
      });
      const { rows } = await w.pool.query(
        "select 1 from incentive_program where tenant_id = $1 and enabled",
        [s.tenantId],
      );
      expect(rows).toHaveLength(0);
    });

    it("offers nothing on any surface when the shop changed currency after the program was saved", async () => {
      const s = await shop(r);
      await insertEnabled(s.tenantId, usdFixed);
      expect(await observe(r, s, usdFixed)).toEqual(nothingOffered);
    });

    it("refuses to issue before any discount is sent and leaves no create unresolved", async () => {
      const s = await shop(r);
      await insertEnabled(s.tenantId, usdFixed);
      sent.length = 0;
      const { issued, unresolved } = await issueOnPassedReview(r, s.tenantId);
      await expect(issued).rejects.toMatchObject({
        code: "invalid_command",
        detail: { reason: "discount_currency_mismatch", shopCurrency: "JPY" },
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("query ShopCurrency");
      expect(sent.join("\n")).not.toContain("mutation");
      expect(await unresolved()).toEqual([0]);
    });
  });

  describe("Config v1 apply enables only coupons the provider can create (R41-P2-01)", () => {
    const points = {
      ...percent,
      rewardType: "loyalty_points",
      rewardValue: 100,
      disclosureText: renderStructuredIncentiveDisclosure({
        rewardType: "loyalty_points",
        rewardValue: 100,
        requireMedia: false,
      }),
    } as const;

    it("refuses a USD amount off on a JPY shop as the program save does, naming the shop currency", async () => {
      const r = rig(w, shopifyProvider(w, "JPY", []));
      const s = await shop(r);
      const applied = await applyProgram(r, s.tenantId, usdFixed);
      expect(applied).toMatchObject({
        status: 400,
        body: {
          error: {
            code: "INCENTIVE_PROGRAM_INCOMPATIBLE",
            details: { reason: "discount_currency_mismatch", shopCurrency: "JPY" },
          },
        },
      });
      expect(await enabledRows(s.tenantId)).toBe(0);
      await expect(
        r.app.incentives.upsertProgram(s.tenantId, usdFixed, lead),
      ).rejects.toMatchObject({
        detail: { reason: "discount_currency_mismatch", shopCurrency: "JPY" },
      });
    });

    it("refuses a coupon program on a store with no coupon provider", async () => {
      const r = rig(w, createUnavailableCouponProvider());
      const s = await shop(r);
      expect(await applyProgram(r, s.tenantId, percent)).toMatchObject({
        status: 400,
        body: { error: { details: { reason: "coupon_provider_unavailable" } } },
      });
      expect(await enabledRows(s.tenantId)).toBe(0);
    });

    it.each([
      ["a disabled USD amount off on a JPY shop", "JPY", { ...usdFixed, enabled: false }],
      ["a loyalty points program on a JPY shop", "JPY", points],
      ["a USD amount off on a USD shop", "USD", usdFixed],
    ] as const)("applies %s", async (_label, currency, p) => {
      const r = rig(w, shopifyProvider(w, currency, []));
      const s = await shop(r);
      const applied = await applyProgram(r, s.tenantId, p);
      expect(applied).toMatchObject({ status: 200, body: { applied: true } });
      expect(await enabledRows(s.tenantId)).toBe(p.enabled ? 1 : 0);
    });

    it("applies a change to another section on a store whose saved coupon program it could not enable now", async () => {
      const r = rig(w, createUnavailableCouponProvider());
      const s = await shop(r);
      await insertEnabled(s.tenantId, percent);
      const exported = await r.app.configV1.exportConfigV1(s.tenantId, lead);
      const { publish_policy } = exported.config.resources;
      const config = {
        schema: exported.config.schema,
        schema_version: exported.config.schema_version,
        resources: { publish_policy: { ...publish_policy, decision_sla_hours: 72 } },
      };
      const plan = await r.app.configV1.diffConfigV1(s.tenantId, config);
      const response = await adminPost(r, s.tenantId, "/v1/config/apply", {
        config,
        dry_run: false,
        expected_revision: plan.base_revision,
        plan_hash: plan.plan_hash,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ applied: true });
      expect(await enabledRows(s.tenantId)).toBe(1);
    });

    it("applies a disabled program on a store with no coupon provider", async () => {
      const r = rig(w, createUnavailableCouponProvider());
      const s = await shop(r);
      const applied = await applyProgram(r, s.tenantId, { ...percent, enabled: false });
      expect(applied).toMatchObject({ status: 200, body: { applied: true } });
    });
  });

  describe("a Shopify request that fails with HTTP 503 (R41-P2-02)", () => {
    it("settles a create whose shop currency read failed, since no discount was sent, and issues on retry", async () => {
      const sent: string[] = [];
      const down = { value: true };
      const r = rig(w, flakyShop("query ShopCurrency", sent, down));
      const s = await shop(r);
      await insertEnabled(s.tenantId, usdFixed);
      const { issued, unresolved, reviewId } = await issueOnPassedReview(r, s.tenantId);
      await expect(issued).rejects.toThrow("Admin GraphQL returned HTTP 503");
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("query ShopCurrency");
      expect(await unresolved()).toEqual([0]);

      down.value = false;
      await expect(r.app.incentives.issueForReview(s.tenantId, reviewId)).resolves.toMatchObject({
        issued: true,
      });
      expect(sent.filter((body) => body.includes("discountCodeBasicCreate"))).toHaveLength(1);
      expect(await unresolved()).toEqual([0]);
    });

    it("leaves a create unresolved when the discount request itself failed", async () => {
      const sent: string[] = [];
      const r = rig(w, flakyShop("discountCodeBasicCreate", sent));
      const s = await shop(r);
      await insertEnabled(s.tenantId, usdFixed);
      const { issued, unresolved } = await issueOnPassedReview(r, s.tenantId);
      await expect(issued).rejects.toThrow("Admin GraphQL returned HTTP 503");
      expect(sent.filter((body) => body.includes("query ShopCurrency"))).toHaveLength(1);
      expect(sent.filter((body) => body.includes("discountCodeBasicCreate"))).toHaveLength(1);
      expect(await unresolved()).toEqual([1]);
    });
  });

  describe("a Shopify store whose currency is the program's", () => {
    it("lets a USD amount off be enabled and offers it on every surface", async () => {
      const r = rig(w, shopifyProvider(w, "USD", []));
      const s = await shop(r);
      await r.app.incentives.upsertProgram(s.tenantId, usdFixed, lead);
      expect(await observe(r, s, usdFixed)).toEqual(everythingOffered);
    });
  });

  describe("a store with no coupon provider", () => {
    let r: Rig;
    beforeAll(() => {
      r = rig(w, createUnavailableCouponProvider());
    });

    it("refuses to enable a coupon program", async () => {
      const s = await shop(r);
      await expect(r.app.incentives.upsertProgram(s.tenantId, percent, lead)).rejects.toMatchObject(
        {
          code: "invalid_command",
          detail: { reason: "coupon_provider_unavailable" },
        },
      );
    });

    it("still saves a loyalty points program, which needs no provider to be enabled", async () => {
      const s = await shop(r);
      const points = {
        ...percent,
        rewardType: "loyalty_points",
        rewardValue: 100,
        disclosureText: renderStructuredIncentiveDisclosure({
          rewardType: "loyalty_points",
          rewardValue: 100,
          requireMedia: false,
        }),
      } as const;
      await expect(r.app.incentives.upsertProgram(s.tenantId, points, lead)).resolves.toBeDefined();
    });

    it("offers nothing on any surface for a program saved before this check", async () => {
      const s = await shop(r);
      await insertEnabled(s.tenantId, percent);
      expect(await observe(r, s, percent)).toEqual(nothingOffered);
    });

    it("refuses to issue and leaves no create unresolved", async () => {
      const s = await shop(r);
      await insertEnabled(s.tenantId, percent);
      const { issued, unresolved } = await issueOnPassedReview(r, s.tenantId);
      await expect(issued).rejects.toMatchObject({
        code: "invalid_command",
        detail: { reason: "coupon_provider_unavailable" },
      });
      expect(await unresolved()).toEqual([0]);
    });
  });

  describe("an app composed with no Shopify settings and no coupon provider", () => {
    it("refuses to enable a coupon program and promises none on the hosted form", async () => {
      const r = rig(w, undefined, false);
      const n = randomUUID();
      const { id: tenantId } = await r.app.core.createTenant({
        host: "commerce",
        shopKey: `${n}.example.org`,
      });
      await expect(r.app.incentives.upsertProgram(tenantId, percent, lead)).rejects.toMatchObject({
        detail: { reason: "coupon_provider_unavailable" },
      });
      await insertEnabled(tenantId, percent);
      await r.app.requests.recordOrderCreated(tenantId, {
        orderId: "o-1",
        customerId: "c-1",
        email: `buyer-${n}@example.com`,
        displayName: "Buyer",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-1", productId: "prod-1", title: "Mug", imageUrl: null }],
      });
      const token = mintCollectionLinkToken(
        r.app.keyring,
        {
          tenantId,
          requestId: randomUUID(),
          orderId: "o-1",
          boundIdentity: { customerId: "c-1", emailHmac: null },
        },
        Math.floor(w.clock.now().getTime() / 1000),
      );
      const form = await r.app.collection.loadFormByToken(token);
      expect(form.incentiveDisclosure).toBeNull();
      expect(form.incentiveVersion).toBeUndefined();
    });
  });

  describe("a store whose provider can create the coupon", () => {
    it("offers the same program on every surface", async () => {
      const r = rig(w, createMemoryCouponProvider());
      const s = await shop(r);
      await r.app.incentives.upsertProgram(s.tenantId, percent, lead);
      expect(await observe(r, s, percent)).toEqual(everythingOffered);
    });
  });

  describe("Customer Accounts and the plan (R40-P1-04)", () => {
    it("offers a coupon only while the plan includes incentive coupons", async () => {
      const r = rig(w, createMemoryCouponProvider());
      const s = await shop(r, "free");
      await insertEnabled(s.tenantId, percent);
      const offered = async () => {
        const nowSec = Math.floor(w.clock.now().getTime() / 1000);
        const jwt = signShopifySessionToken(
          {
            aud: CLIENT_ID,
            dest: `https://${s.shopDomain}`,
            sub: `gid://shopify/Customer/${s.customerId}`,
            exp: nowSec + 120,
            iat: nowSec,
          },
          SHOPIFY_SECRET,
        );
        const response = await r.handler(
          new Request(`${APP_BASE}/v1/customer-account/orders/${s.orderId}/reviews`, {
            headers: { authorization: `Bearer ${jwt}` },
          }),
        );
        expect(response.status).toBe(200);
        return ((await response.json()) as { incentiveOffered: boolean }).incentiveOffered;
      };
      expect(await offered()).toBe(false);
      await r.app.billing.recordSubscriptionUpdate(s.tenantId, {
        planTier: "starter",
        status: "active",
      });
      expect(await offered()).toBe(true);
    });
  });

  describe("minimum-order spend disclosure across invitation surfaces (R40-P2-01)", () => {
    it("discloses both the $100.00 reward and the $200.00 minimum in email, SMS, hosted form, and preview", async () => {
      const r = rig(w, createMemoryCouponProvider());
      const s = await shop(r);
      const withMinimum = {
        ...usdFixed,
        rewardValue: 10_000,
        minOrderCents: 20_000,
        disclosureText: renderStructuredIncentiveDisclosure({
          rewardType: "fixed_amount_off",
          rewardValue: 10_000,
          currencyCode: "USD",
          minOrderCents: 20_000,
          requireMedia: false,
        }),
      };
      expect(withMinimum.disclosureText).toContain("$100.00 off on orders of $200.00 or more");
      await r.app.incentives.upsertProgram(s.tenantId, withMinimum, lead);
      expect(await observe(r, s, withMinimum)).toEqual(everythingOffered);
    });
  });

  describe("a loyalty points program (R41-P1-03)", () => {
    const points = {
      ...percent,
      rewardType: "loyalty_points",
      rewardValue: 100,
      disclosureText: renderStructuredIncentiveDisclosure({
        rewardType: "loyalty_points",
        rewardValue: 100,
        requireMedia: false,
      }),
    } as const;

    /** A loyalty connector row written straight to the database, as an earlier save left it. */
    async function connectLoyalty(
      r: Rig,
      tenantId: string,
      endpointUrl: string | null = "https://loyalty.example.com/hooks",
      credential = "loyalty-signing-secret-for-tests-only",
    ) {
      await withTenantTransaction(w.pool, tenantId, (db) =>
        upsertConnector(
          db,
          tenantId,
          {
            kind: "loyalty",
            enabled: true,
            settings: { provider: "smile", endpointUrl },
            credential: {
              action: "replace",
              sealed: encryptTenantText(
                r.app.keyring,
                tenantId,
                "integration_credential",
                credential,
              ),
              secretRef: null,
            },
          },
          w.clock.now(),
        ),
      );
    }

    // Points need no coupon provider, so a store with none still offers them once it can award them.
    let r: Rig;
    beforeAll(() => {
      r = rig(w, createUnavailableCouponProvider());
    });

    it("promises no points on any surface while no loyalty connector can award them", async () => {
      const s = await shop(r);
      await r.app.incentives.upsertProgram(s.tenantId, points, lead);
      expect(await observe(r, s, points)).toEqual(nothingOffered);
    });

    it("promises and awards no points from a Smile connector whose webhook secret has no endpoint (R42-P1-02)", async () => {
      const s = await shop(r);
      await r.app.incentives.upsertProgram(s.tenantId, points, lead);
      await connectLoyalty(r, s.tenantId, null, "fixture");
      expect(await observe(r, s, points)).toEqual(nothingOffered);
      const { issued } = await issueOnPassedReview(r, s.tenantId);
      await expect(issued).resolves.toEqual({
        issued: false,
        reason: "loyalty_connector_missing",
      });
      expect(await awardRows(s.tenantId)).toEqual({ issuances: 0, deliveries: 0 });
    });

    it.each([
      ["a native Smile credential", null, 'archway-native:v1:{"apiKey":"sk_live"}'],
      ["a webhook secret and endpoint", "https://loyalty.example/points", "whsec_test_secret"],
    ] as const)(
      "promises and awards points once Studio saves %s (R42-P1-02)",
      async (_label, endpointUrl, credential) => {
        const s = await shop(r);
        await r.app.incentives.upsertProgram(s.tenantId, points, lead);
        await r.app.integrations.saveConnector(
          s.tenantId,
          "loyalty",
          { enabled: true, settings: { provider: "smile", endpointUrl }, credential },
          lead,
        );
        expect(await observe(r, s, points)).toEqual(everythingOffered);
        const { issued } = await issueOnPassedReview(r, s.tenantId);
        await expect(issued).resolves.toMatchObject({
          issued: true,
          issuance: { rewardType: "loyalty_points", rewardValue: 100 },
        });
        expect(await awardRows(s.tenantId)).toEqual({ issuances: 1, deliveries: 1 });
      },
    );

    it("promises points on every surface and awards them once a loyalty connector is ready", async () => {
      const s = await shop(r);
      await r.app.incentives.upsertProgram(s.tenantId, points, lead);
      await connectLoyalty(r, s.tenantId);
      expect(await observe(r, s, points)).toEqual(everythingOffered);
      const { issued } = await issueOnPassedReview(r, s.tenantId);
      await expect(issued).resolves.toMatchObject({
        issued: true,
        issuance: { rewardType: "loyalty_points", rewardValue: 100 },
      });
    });
  });

  describe("a link signed before disclosures stated the minimum order (R41-P1-02)", () => {
    const CUSTOM_DISCLOSURE =
      "Every honest review earns a thank-you coupon, regardless of your rating.";
    const withMinimum = {
      ...usdFixed,
      rewardValue: 10_000,
      minOrderCents: 20_000,
      disclosureText: renderStructuredIncentiveDisclosure({
        rewardType: "fixed_amount_off",
        rewardValue: 10_000,
        currencyCode: "USD",
        minOrderCents: 20_000,
        requireMedia: false,
      }),
    } as const;
    // What an older release stored for this program and hashed into the links it signed.
    const earlierDisclosures = {
      "the R40 render with the value": renderStructuredIncentiveDisclosure({
        rewardType: "fixed_amount_off",
        rewardValue: 10_000,
        currencyCode: "USD",
        requireMedia: false,
      }),
      "the earlier built-in default":
        "Reviewer received a thank-you coupon after submitting an honest review.",
      // Custom wording an earlier release accepted, before every disclosure was a catalog render.
      "custom rating-neutral wording (R42-P1-01)": CUSTOM_DISCLOSURE,
    };

    /**
     * A store whose program an earlier release saved with `signedText`, a link that release signed
     * for it, and then the program as `stored` now.
     */
    async function earlierLink(signedText: string, stored: Program) {
      const coupons = createMemoryCouponProvider();
      const r = rig(w, coupons);
      const s = await shop(r);
      const signed = { ...withMinimum, disclosureText: signedText };
      await insertEnabled(s.tenantId, { ...stored, disclosureText: signedText });
      const token = mintCollectionLinkToken(
        r.app.keyring,
        {
          tenantId: s.tenantId,
          requestId: randomUUID(),
          orderId: s.orderId,
          offer: invitationOffer({ ...signed, tenantId: s.tenantId, updatedAt: new Date(0) }),
          boundIdentity: { customerId: s.customerId, emailHmac: null },
        },
        Math.floor(w.clock.now().getTime() / 1000),
      );
      return { r, s, coupons, token };
    }

    async function submitAndAward(link: Awaited<ReturnType<typeof earlierLink>>) {
      const submitted = await link.r.app.collection.submitByToken(link.token, {
        productId: "prod-1",
        rating: 2,
        body: "The handle chipped in the first week.",
      });
      await link.r.app.requests.processDueJobs("w");
      await link.r.app.incentiveAutomation!.processDueJobs("w");
      const couponEmails = link.r.mail.payloads.filter(
        (m) => m.workspaceId === link.s.tenantId && m.subject.includes("coupon"),
      );
      return { submitted, couponEmails };
    }

    it.each(Object.entries(earlierDisclosures))(
      "still offers and awards the unchanged 100 USD off a 200 USD order to a link signed with %s",
      async (_label, signedText) => {
        const link = await earlierLink(signedText, withMinimum);
        const program = await link.r.app.incentives.getProgram(link.s.tenantId);
        expect(program.disclosureText).toContain("on orders of $200.00 or more");
        const form = await link.r.app.collection.loadFormByToken(link.token);
        expect(form.incentiveDisclosure).toBe(program.disclosureText);
        expect(form.items.map((item) => item.incentiveEligible)).toEqual([true]);
        if (signedText === earlierDisclosures["the R40 render with the value"])
          expect(form.incentiveDisclosure).toContain("$100.00 off on orders of $200.00 or more");

        const { submitted, couponEmails } = await submitAndAward(link);
        expect(submitted).toMatchObject({ created: true, incentiveStatus: "offered" });
        expect(link.coupons.issued).toMatchObject([
          { rewardType: "fixed_amount_off", rewardValue: 10_000, minOrderCents: 20_000 },
        ]);
        expect(couponEmails).toHaveLength(1);
        expect(couponEmails[0]!.text).toContain("Minimum order: $200.00");
      },
    );

    it("keeps custom wording off every surface while its link still matches (R42-P1-01)", async () => {
      const link = await earlierLink(CUSTOM_DISCLOSURE, withMinimum);
      const program = await withTenantTransaction(w.pool, link.s.tenantId, (db) =>
        getProgram(db, link.s.tenantId),
      );
      const claims = verifyCollectionLinkToken(
        link.r.app.keyring,
        link.token,
        Math.floor(w.clock.now().getTime() / 1000),
      );
      if (!claims.ok || !claims.offer) throw new Error("the link carries no offer");
      expect(matchesInvitationOffer(claims.offer.ref, program!)).toBe(true);
      const studio = await link.r.app.incentives.getProgram(link.s.tenantId);
      const exported = await link.r.app.configV1.exportConfigV1(link.s.tenantId, lead);
      const form = await link.r.app.collection.loadFormByToken(link.token);
      for (const shown of [studio, exported.config, form]) {
        expect(JSON.stringify(shown)).not.toContain(CUSTOM_DISCLOSURE);
      }
      expect(form.incentiveDisclosure).toBe(
        "Reviewer received a thank-you coupon on orders of $200.00 or more after submitting an honest review (equal reward for all ratings).",
      );
    });

    it("never honors a link signed with rating-gated wording (R42-P1-01)", async () => {
      const link = await earlierLink("Only 5-star reviews get coupons.", withMinimum);
      const form = await link.r.app.collection.loadFormByToken(link.token);
      expect(form.incentiveDisclosure).toBeNull();
      expect(form.items.map((item) => item.incentiveEligible)).toEqual([false]);
      const { submitted, couponEmails } = await submitAndAward(link);
      expect(submitted).toMatchObject({ created: true, incentiveStatus: "unavailable" });
      expect(
        await link.r.app.incentives.issueForReview(link.s.tenantId, submitted.reviewId),
      ).toEqual({ issued: false, reason: "offer_changed" });
      expect(link.coupons.issued).toEqual([]);
      expect(couponEmails).toEqual([]);
    });

    it.each(
      (
        [
          ["the reward", { rewardValue: 5_000 }],
          ["the minimum order", { minOrderCents: 10_000 }],
          ["the minimum order to none", { minOrderCents: null }],
        ] as const
      ).flatMap(([label, change]) =>
        (
          [
            earlierDisclosures["the R40 render with the value"],
            earlierDisclosures["custom rating-neutral wording (R42-P1-01)"],
          ] as const
        ).map((signedText) => [label, signedText, change] as const),
      ),
    )(
      "offers and awards nothing once %s changed after a link signed with %j",
      async (_label, signedText, change) => {
        const link = await earlierLink(signedText, { ...withMinimum, ...change });
        const form = await link.r.app.collection.loadFormByToken(link.token);
        expect(form.incentiveDisclosure).toBeNull();
        expect(form.items.map((item) => item.incentiveEligible)).toEqual([false]);

        const { submitted, couponEmails } = await submitAndAward(link);
        expect(submitted).toMatchObject({ created: true, incentiveStatus: "unavailable" });
        expect(
          await link.r.app.incentives.issueForReview(link.s.tenantId, submitted.reviewId),
        ).toEqual({ issued: false, reason: "offer_changed" });
        expect(link.coupons.issued).toEqual([]);
        expect(couponEmails).toEqual([]);
      },
    );
  });
});

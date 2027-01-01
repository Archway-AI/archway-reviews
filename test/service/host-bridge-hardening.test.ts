import {
  Secret,
  commerceHost,
  createFetchRouter,
  createMemoryTokenCustody,
  parseTenantKey,
  shopifyHost,
  tenantKeyToString,
  type HostAdapter,
  type TenantKey,
  type TokenCustody,
  type WebhookReceiver,
} from "@archwayai/host-kit";
import { signedWebhook, type WebhookFixtureInput } from "@archwayai/host-kit/testing";
import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import {
  createHostWebhookBridge,
  type CustomerDataExport,
  type HostWebhookBridgeDeps,
} from "../../src/service/host-bridge.ts";
import type { ResolveShopSession } from "../../src/service/host-rating-adapters.ts";
import { createRequestService } from "../../src/service/requests.ts";
import {
  createBillingService,
  shopifySubscriptionName,
} from "../../src/service/webhooks-and-billing.ts";
import { createHostAdminStub, custodyHolding, heldToken } from "../support/host-probe.ts";
import { webhookLedgers } from "../support/webhook-ledgers.ts";
import { DAY, createWorld, reviewInput, type World } from "../support/world.ts";

const SHOPIFY_SECRET = "shpss_host_bridge_hardening_secret_32";
const APP_ORIGIN = "https://reviews.example.com";
const COMMERCE_DEPLOYMENT = "api.commerce.example.com";
const EXPERIMENT_ID = "exp_checkout_reviews_banner_v1";
const EXPERIMENT_VARIANT = "rating_plus_trust_grid";

interface ActiveSubscription {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly test?: boolean;
  readonly currentPeriodEnd?: string | null;
}

function deliver(
  bridge: WebhookReceiver,
  input: Omit<WebhookFixtureInput, "secret">,
  secret = SHOPIFY_SECRET,
) {
  const hook = signedWebhook({ ...input, secret });
  return bridge.receive({ rawBody: hook.body, headers: hook.headers });
}

const shopRedact = (shop: string, webhookId: string) => ({
  topic: "shop/redact",
  shopDomain: shop,
  webhookId,
  body: { shop_id: 1, shop_domain: shop },
});

const appUninstalled = (shop: string, webhookId: string) => ({
  topic: "app/uninstalled",
  shopDomain: shop,
  webhookId,
  body: { id: 42, domain: shop, myshopify_domain: shop },
});

const subscriptionUpdate = (shop: string, webhookId: string, sub: Record<string, unknown>) => ({
  topic: "app_subscriptions/update",
  shopDomain: shop,
  webhookId,
  body: { app_subscription: { test: false, ...sub } },
});

const orderCreated = (shop: string, webhookId: string, body: Record<string, unknown>) => ({
  topic: "orders/create",
  shopDomain: shop,
  webhookId,
  body,
});

const orderWithItems = (id: string | number, extra: Record<string, unknown> = {}) => ({
  id,
  email: "buyer@example.com",
  buyer_accepts_marketing: true,
  line_items: [{ id: `li-${id}`, product_id: `prod-${id}`, title: "Book" }],
  ...extra,
});

function shopifyAdminBilling(active: readonly ActiveSubscription[]) {
  let calls = 0;
  const fetchImpl: typeof fetch = () => {
    calls += 1;
    return Promise.resolve(
      Response.json({ data: { currentAppInstallation: { activeSubscriptions: active } } }),
    );
  };
  return { fetchImpl, calls: () => calls };
}

const sessionFor =
  (shop: string, counter: { calls: number }): ResolveShopSession =>
  () => {
    counter.calls += 1;
    return Promise.resolve({
      graphqlEndpoint: `https://${shop}/admin/api/{version}/graphql.json`,
      accessToken: "shpat_hardening_test_token",
    });
  };

function commerceAdapter(secrets: ReadonlyMap<string, string>): HostAdapter {
  return commerceHost({
    deployment: COMMERCE_DEPLOYMENT,
    origin: `https://${COMMERCE_DEPLOYMENT}`,
    appOrigin: APP_ORIGIN,
    scopes: ["read_orders", "read_customers"],
    router: createFetchRouter(),
    credentialsFor: (shop) => {
      const secret = secrets.get(shop);
      return secret
        ? { clientId: `cm-client-${shop}`, clientSecret: new Secret(secret) }
        : undefined;
    },
  });
}

function commerceTenantKey(host: HostAdapter, clientId: string): TenantKey {
  const parsed = parseTenantKey({
    kind: "stopgap",
    host: "commerce",
    deployment: host.deployment,
    clientId,
  });
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

const orderQuery = (owned: ReadonlySet<string>) => {
  const queried: string[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const { variables } = JSON.parse(String(init?.body)) as { variables: { id: string } };
    queried.push(variables.id);
    return Response.json({
      data: { order: owned.has(variables.id) ? { id: variables.id } : null },
    });
  };
  return { fetchImpl, queried };
};

describe("host webhook bridge hardening (live PostgreSQL)", () => {
  let w: World;
  let hostAdmin: ReturnType<typeof createHostAdminStub>;
  beforeAll(async () => {
    w = await createWorld();
    hostAdmin = createHostAdminStub();
  });
  afterAll(() => w.close());

  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

  const requestService = () =>
    createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: new CaptureMailProvider(),
      senderHmacSecret: "sender-hmac-secret-32bytes-test!",
      appBaseUrl: APP_ORIGIN,
    });

  const croService = () =>
    createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "cro-secret-host-bridge-hardening",
    });

  function shopifyBridge(
    options: {
      readonly custody?: TokenCustody;
      readonly billing?: ReturnType<typeof createBillingService>;
      readonly resolveShopSession?: ResolveShopSession;
      readonly fetchImpl?: typeof fetch;
      readonly dataRequests?: Pick<HostWebhookBridgeDeps, "keyring" | "onDataRequest" | "log">;
    } = {},
  ) {
    const host = shopifyHost({
      clientId: "client-id-hardening",
      clientSecret: new Secret(SHOPIFY_SECRET),
      scopes: ["read_orders", "read_customers"],
      appOrigin: APP_ORIGIN,
      router: hostAdmin.router,
    });
    return createHostWebhookBridge({
      host,
      pool: w.pool,
      core: w.core,
      requests: requestService(),
      cro: croService(),
      custody: options.custody ?? createMemoryTokenCustody(),
      clock: w.clock,
      ...(options.billing ? { billing: options.billing, billingTestMode: false } : {}),
      ...(options.resolveShopSession ? { resolveShopSession: options.resolveShopSession } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...options.dataRequests,
      ...webhookLedgers(w),
    });
  }

  function commerceBridge(
    host: HostAdapter,
    options: {
      readonly resolveTenantKey?: (tenantId: string) => Promise<TenantKey | null>;
      readonly billing?: ReturnType<typeof createBillingService>;
    } = {},
  ) {
    return createHostWebhookBridge({
      host,
      pool: w.pool,
      core: w.core,
      requests: requestService(),
      cro: croService(),
      custody: createMemoryTokenCustody(),
      clock: w.clock,
      ...(options.resolveTenantKey ? { resolveTenantKey: options.resolveTenantKey } : {}),
      ...(options.billing ? { billing: options.billing } : {}),
      ...webhookLedgers(w),
    });
  }

  async function billingTenant(
    label: string,
    active: readonly ActiveSubscription[],
    session: "live" | "null" | "absent" = "live",
  ) {
    const shop = `${label}.myshopify.com`;
    const { id: tenantId } = await w.tenant(shop);
    const billing = createBillingService({ pool: w.pool, clock: w.clock, testMode: false });
    const api = shopifyAdminBilling(active);
    const sessions = { calls: 0 };
    const resolveShopSession: ResolveShopSession | undefined =
      session === "live"
        ? sessionFor(shop, sessions)
        : session === "null"
          ? () => {
              sessions.calls += 1;
              return Promise.resolve(null);
            }
          : undefined;
    const bridge = shopifyBridge({
      billing,
      fetchImpl: api.fetchImpl,
      ...(resolveShopSession ? { resolveShopSession } : {}),
    });
    const subscription = async () => (await billing.getSubscription(tenantId)).subscription;
    return { shop, tenantId, billing, api, sessions, bridge, subscription };
  }

  const cancelledAt = async (tenantId: string, orderId: string) =>
    (
      await w.pool.query<{ cancelledAt: Date | null }>(
        `select cancelled_at as "cancelledAt" from review_request_order
         where tenant_id = $1 and order_id = $2`,
        [tenantId, orderId],
      )
    ).rows[0]?.cancelledAt ?? null;

  async function orderIds(tenantId: string) {
    const { rows } = await w.pool.query<{ orderId: string }>(
      `select order_id as "orderId" from review_request_order where tenant_id = $1`,
      [tenantId],
    );
    return rows.map((r) => r.orderId).toSorted();
  }

  async function sharedKeyTenants(label: string) {
    const shopA = `${label}-a.myshopify.com`;
    const shopB = `${label}-b.myshopify.com`;
    const secretA = `${label}-secret-a-32bytes-xxxxxxxxx`;
    const secretB = `${label}-secret-b-32bytes-xxxxxxxxx`;
    const a = await w.core.createTenant({ host: "commerce", shopKey: shopA });
    const b = await w.core.createTenant({ host: "commerce", shopKey: shopB });
    const host = commerceAdapter(
      new Map([
        [shopA, secretA],
        [shopB, secretB],
      ]),
    );
    const shared = commerceTenantKey(host, "stopgap-shared-client");
    const bridge = commerceBridge(host, { resolveTenantKey: () => Promise.resolve(shared) });
    return {
      bridge,
      shared,
      a: { id: a.id, shop: shopA, secret: secretA, key: commerceTenantKey(host, a.id) },
      b: { id: b.id, shop: shopB, secret: secretB, key: commerceTenantKey(host, b.id) },
    };
  }

  async function deliveriesByTenantKey(keys: readonly TenantKey[]) {
    const { rows } = await w.pool.query<{ tenantKey: string; deliveries: number }>(
      `select tenant_key as "tenantKey", count(*)::int as deliveries
       from host_webhook_delivery where tenant_key = any($1::text[])
       group by tenant_key`,
      [keys.map(tenantKeyToString)],
    );
    return Object.fromEntries(rows.map((r) => [r.tenantKey, r.deliveries]));
  }

  async function lifecycleTenant(label: string) {
    const shop = `${label}.myshopify.com`;
    const { id: tenantId } = await w.tenant(shop);
    const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
    const requests = requestService();
    const bridge = shopifyBridge({ custody: custodyHolding(heldToken(shop, w.clock.now())) });
    const snapshot = async () => {
      const tenant = await w.pool.query<{
        uninstalledAt: Date | null;
        redactRequested: boolean;
      }>(
        `select uninstalled_at as "uninstalledAt", redact_requested_at is not null as "redactRequested"
         from tenant where id = $1`,
        [tenantId],
      );
      const review = await w.pool.query<{ state: string }>(
        "select state from review where id = $1",
        [reviewId],
      );
      return {
        uninstalledAt: tenant.rows[0]?.uninstalledAt ?? null,
        redactRequested: tenant.rows[0]?.redactRequested,
        reviewState: review.rows[0]?.state,
      };
    };
    const before = await snapshot();
    return { shop, tenantId, requests, bridge, snapshot, before };
  }

  describe("shop/redact", () => {
    it("answers 200 and redacts nothing when the host says the grant is live, even for a tenant recorded uninstalled", async () => {
      const t = await lifecycleTenant("redact-live");
      await t.requests.handleAppUninstalled(t.tenantId);
      hostAdmin.answer(200);

      const res = await deliver(t.bridge, shopRedact(t.shop, "wh-redact-live"));

      expect(res).toMatchObject({ status: 200, outcome: "processed" });
      const after = await t.snapshot();
      expect(after.redactRequested).toBe(false);
      expect(after.reviewState).toBe(t.before.reviewState);
      expect(after.reviewState).not.toBe("erased");
    });

    it("answers 503 host_status_unknown and redacts nothing for an unknown host answer on an installed tenant, and the same delivery succeeds on a later retry", async () => {
      const t = await lifecycleTenant("redact-unknown-installed");
      const redact = shopRedact(t.shop, "wh-redact-unknown-installed");
      hostAdmin.answer(503);

      expect(await deliver(t.bridge, redact)).toMatchObject({
        status: 503,
        outcome: "handler_failed",
        detail: "host_status_unknown",
      });
      expect(await t.snapshot()).toEqual(t.before);

      await t.requests.handleAppUninstalled(t.tenantId);
      hostAdmin.answer(401);
      expect(await deliver(t.bridge, redact)).toMatchObject({ status: 200, outcome: "processed" });
      const after = await t.snapshot();
      expect(after.redactRequested).toBe(true);
      expect(after.reviewState).toBe("erased");
    });

    it("runs the redaction for an unknown host answer when the tenant is already recorded uninstalled", async () => {
      const t = await lifecycleTenant("redact-unknown-uninstalled");
      await t.requests.handleAppUninstalled(t.tenantId);
      hostAdmin.answer(503);

      const res = await deliver(t.bridge, shopRedact(t.shop, "wh-redact-unknown-uninstalled"));

      expect(res).toMatchObject({ status: 200, outcome: "processed" });
      const after = await t.snapshot();
      expect(after.redactRequested).toBe(true);
      expect(after.reviewState).toBe("erased");
    });

    it("runs the redaction when the host says the grant is not live and the tenant is recorded uninstalled", async () => {
      const t = await lifecycleTenant("redact-notlive-uninstalled");
      await t.requests.handleAppUninstalled(t.tenantId);
      hostAdmin.answer(401);

      const res = await deliver(t.bridge, shopRedact(t.shop, "wh-redact-notlive-uninstalled"));

      expect(res).toMatchObject({ status: 200, outcome: "processed" });
      const after = await t.snapshot();
      expect(after.redactRequested).toBe(true);
      expect(after.reviewState).toBe("erased");
    });

    it("answers 503 tenant_not_uninstalled and redacts nothing when the host says not live but the tenant is not recorded uninstalled", async () => {
      const t = await lifecycleTenant("redact-notlive-installed");
      hostAdmin.answer(401);

      const res = await deliver(t.bridge, shopRedact(t.shop, "wh-redact-notlive-installed"));

      expect(res).toMatchObject({
        status: 503,
        outcome: "handler_failed",
        detail: "tenant_not_uninstalled",
      });
      expect(await t.snapshot()).toEqual(t.before);
    });
  });

  describe("app/uninstalled", () => {
    it("answers 200 and changes nothing for an unknown host answer when the tenant is already uninstalled", async () => {
      const t = await lifecycleTenant("uninstall-unknown-repeat");
      await t.requests.handleAppUninstalled(t.tenantId);
      const uninstalled = await t.snapshot();
      expect(uninstalled.uninstalledAt).not.toBeNull();
      w.clock.advance(DAY);
      hostAdmin.answer(503);

      const res = await deliver(t.bridge, appUninstalled(t.shop, "wh-uninstall-unknown-repeat"));

      expect(res).toMatchObject({ status: 200, outcome: "processed" });
      expect(await t.snapshot()).toEqual(uninstalled);
    });
  });

  describe("app_subscriptions/update on Shopify", () => {
    const defaultTrial = {
      planTier: "starter",
      status: "trial",
      externalSubscriptionId: null,
      updatedAt: null,
    };

    it("answers 503 billing_session_unavailable and records nothing when the shop session resolves to null", async () => {
      const t = await billingTenant("billing-null-session", [], "null");

      const res = await deliver(
        t.bridge,
        subscriptionUpdate(t.shop, "wh-billing-null-session", {
          admin_graphql_api_id: "gid://shopify/AppSubscription/1001",
          name: shopifySubscriptionName("scale", "monthly"),
          status: "ACTIVE",
        }),
      );

      expect(res).toMatchObject({
        status: 503,
        outcome: "handler_failed",
        detail: "billing_session_unavailable",
      });
      expect(t.sessions.calls).toBe(1);
      expect(t.api.calls()).toBe(0);
      expect(await t.subscription()).toMatchObject(defaultTrial);
    });

    it("records nothing when the bridge has no shop session resolver", async () => {
      const currentId = "gid://shopify/AppSubscription/1101";
      const t = await billingTenant(
        "billing-no-resolver",
        [{ id: currentId, name: shopifySubscriptionName("growth", "monthly"), status: "ACTIVE" }],
        "absent",
      );
      await t.billing.recordSubscriptionUpdate(t.tenantId, {
        planTier: "growth",
        status: "ACTIVE",
        externalSubscriptionId: currentId,
      });
      const before = await t.subscription();

      const cancel = await deliver(
        t.bridge,
        subscriptionUpdate(t.shop, "wh-billing-no-resolver-cancel", {
          admin_graphql_api_id: currentId,
          name: shopifySubscriptionName("growth", "monthly"),
          status: "CANCELLED",
        }),
      );
      const upgrade = await deliver(
        t.bridge,
        subscriptionUpdate(t.shop, "wh-billing-no-resolver-upgrade", {
          admin_graphql_api_id: "gid://shopify/AppSubscription/1102",
          name: shopifySubscriptionName("scale", "monthly"),
          status: "ACTIVE",
        }),
      );

      expect(cancel).toMatchObject({ status: 200, outcome: "processed" });
      expect(upgrade).toMatchObject({ status: 200, outcome: "processed" });
      expect(t.api.calls()).toBe(0);
      expect(await t.subscription()).toEqual(before);
    });

    it("never changes a default trial that has no external id for a CANCELLED or FROZEN body naming another subscription", async () => {
      const t = await billingTenant("billing-foreign-trial", []);

      for (const [status, webhookId] of [
        ["CANCELLED", "wh-billing-foreign-trial-cancel"],
        ["FROZEN", "wh-billing-foreign-trial-freeze"],
      ] as const) {
        const res = await deliver(
          t.bridge,
          subscriptionUpdate(t.shop, webhookId, {
            admin_graphql_api_id: "gid://shopify/AppSubscription/1201",
            name: shopifySubscriptionName("growth", "monthly"),
            status,
          }),
        );
        expect(res).toMatchObject({ status: 200, outcome: "processed" });
      }

      expect(t.api.calls()).toBe(2);
      expect(await t.subscription()).toMatchObject(defaultTrial);
    });

    it("never changes an active subscription for a CANCELLED or FROZEN body naming another subscription id", async () => {
      const currentId = "gid://shopify/AppSubscription/1301";
      const t = await billingTenant("billing-foreign-active", [
        {
          id: currentId,
          name: shopifySubscriptionName("growth", "monthly"),
          status: "ACTIVE",
          currentPeriodEnd: "2027-01-01T00:00:00.000Z",
        },
      ]);
      await t.billing.recordSubscriptionUpdate(t.tenantId, {
        planTier: "growth",
        status: "ACTIVE",
        externalSubscriptionId: currentId,
        currentPeriodEnd: "2027-01-01T00:00:00.000Z",
      });
      const before = await t.subscription();

      for (const [status, webhookId] of [
        ["CANCELLED", "wh-billing-foreign-active-cancel"],
        ["FROZEN", "wh-billing-foreign-active-freeze"],
      ] as const) {
        const res = await deliver(
          t.bridge,
          subscriptionUpdate(t.shop, webhookId, {
            admin_graphql_api_id: "gid://shopify/AppSubscription/1302",
            name: shopifySubscriptionName("growth", "monthly"),
            status,
          }),
        );
        expect(res).toMatchObject({ status: 200, outcome: "processed" });
      }

      expect(await t.subscription()).toEqual(before);
      expect(before).toMatchObject({ status: "active", externalSubscriptionId: currentId });
    });

    it("cancels the tenant's current subscription when a CANCELLED body names it and Shopify no longer lists it", async () => {
      const currentId = "gid://shopify/AppSubscription/1401";
      const t = await billingTenant("billing-own-cancel", []);
      await t.billing.recordSubscriptionUpdate(t.tenantId, {
        planTier: "growth",
        status: "ACTIVE",
        externalSubscriptionId: currentId,
      });

      const res = await deliver(
        t.bridge,
        subscriptionUpdate(t.shop, "wh-billing-own-cancel", {
          admin_graphql_api_id: currentId,
          name: shopifySubscriptionName("growth", "monthly"),
          status: "CANCELLED",
        }),
      );

      expect(res).toMatchObject({ status: 200, outcome: "processed" });
      expect(t.api.calls()).toBe(1);
      expect(await t.subscription()).toMatchObject({
        status: "cancelled",
        externalSubscriptionId: currentId,
      });
    });

    it("keeps the tenant active with Shopify's plan and period end when a CANCELLED body names a subscription Shopify still lists as ACTIVE", async () => {
      const currentId = "gid://shopify/AppSubscription/1501";
      const shopifyPeriodEnd = "2027-06-30T00:00:00.000Z";
      const t = await billingTenant("billing-still-active", [
        {
          id: currentId,
          name: shopifySubscriptionName("scale", "annual"),
          status: "ACTIVE",
          test: false,
          currentPeriodEnd: shopifyPeriodEnd,
        },
      ]);
      await t.billing.recordSubscriptionUpdate(t.tenantId, {
        planTier: "growth",
        status: "ACTIVE",
        externalSubscriptionId: currentId,
        currentPeriodEnd: "2027-01-01T00:00:00.000Z",
      });

      const res = await deliver(
        t.bridge,
        subscriptionUpdate(t.shop, "wh-billing-still-active", {
          admin_graphql_api_id: currentId,
          name: shopifySubscriptionName("growth", "monthly"),
          status: "CANCELLED",
          current_period_end: "2026-12-02T00:00:00.000Z",
        }),
      );

      expect(res).toMatchObject({ status: 200, outcome: "processed" });
      expect(await t.subscription()).toMatchObject({
        status: "active",
        planTier: "scale",
        billingInterval: "annual",
        externalSubscriptionId: currentId,
        currentPeriodEnd: new Date(shopifyPeriodEnd),
      });
    });

    it("records nothing for an ACTIVE body whose subscription id Shopify does not list", async () => {
      const t = await billingTenant("billing-unlisted-active", [
        {
          id: "gid://shopify/AppSubscription/1601",
          name: shopifySubscriptionName("growth", "monthly"),
          status: "ACTIVE",
        },
      ]);

      const res = await deliver(
        t.bridge,
        subscriptionUpdate(t.shop, "wh-billing-unlisted-active", {
          admin_graphql_api_id: "gid://shopify/AppSubscription/1602",
          name: shopifySubscriptionName("scale", "monthly"),
          status: "ACTIVE",
        }),
      );

      expect(res).toMatchObject({ status: 200, outcome: "processed" });
      expect(t.api.calls()).toBe(1);
      expect(await t.subscription()).toMatchObject(defaultTrial);
    });

    it("records nothing and makes no host call for a PENDING body", async () => {
      const id = "gid://shopify/AppSubscription/1701";
      const t = await billingTenant("billing-pending", [
        { id, name: shopifySubscriptionName("scale", "monthly"), status: "ACTIVE" },
      ]);

      const res = await deliver(
        t.bridge,
        subscriptionUpdate(t.shop, "wh-billing-pending", {
          admin_graphql_api_id: id,
          name: shopifySubscriptionName("scale", "monthly"),
          status: "PENDING",
        }),
      );

      expect(res).toMatchObject({ status: 200, outcome: "processed" });
      expect(t.sessions.calls).toBe(0);
      expect(t.api.calls()).toBe(0);
      expect(await t.subscription()).toMatchObject(defaultTrial);
    });
  });

  describe("app_subscriptions/update on Commerce", () => {
    it("records nothing when the Commerce adapter's shop proof is header_only, while a signature-proven adapter records the same body", async () => {
      const shop = "cm-billing-proof.myshopify.com";
      const secret = "cm_billing_proof_secret_32bytes!";
      const tenant = await w.core.createTenant({ host: "commerce", shopKey: shop });
      const billing = createBillingService({ pool: w.pool, clock: w.clock, testMode: false });
      const signatureHost = commerceAdapter(new Map([[shop, secret]]));
      const headerOnlyHost: HostAdapter = { ...signatureHost, shopProof: "header_only" };
      const sub = {
        admin_graphql_api_id: "cm-subscription-1",
        name: shopifySubscriptionName("scale", "monthly"),
        status: "ACTIVE",
      };

      const refused = await deliver(
        commerceBridge(headerOnlyHost, { billing }),
        subscriptionUpdate(shop, "wh-cm-billing-header-only", sub),
        secret,
      );
      expect(refused).toMatchObject({ status: 200, outcome: "processed" });
      expect((await billing.getSubscription(tenant.id)).subscription).toMatchObject({
        planTier: "starter",
        status: "trial",
        updatedAt: null,
      });

      const accepted = await deliver(
        commerceBridge(signatureHost, { billing }),
        subscriptionUpdate(shop, "wh-cm-billing-signature", sub),
        secret,
      );
      expect(accepted).toMatchObject({ status: 200, outcome: "processed" });
      expect((await billing.getSubscription(tenant.id)).subscription).toMatchObject({
        planTier: "scale",
        status: "active",
        externalSubscriptionId: "cm-subscription-1",
      });
    });
  });

  describe("order and fulfillment topics bind the order to the resolved tenant", () => {
    it("stores an order on Shopify only when the shop's own Admin API confirms it", async () => {
      const shop = "order-owner-create.myshopify.com";
      const { id: tenantId } = await w.tenant(shop);
      const api = orderQuery(new Set(["gid://shopify/Order/8001"]));
      const bridge = shopifyBridge({
        resolveShopSession: sessionFor(shop, { calls: 0 }),
        fetchImpl: api.fetchImpl,
      });

      await deliver(bridge, orderCreated(shop, "wh-owner-foreign", orderWithItems(8002)));
      expect(await orderIds(tenantId)).toEqual([]);

      await deliver(bridge, orderCreated(shop, "wh-owner-own", orderWithItems(8001)));
      expect(await orderIds(tenantId)).toEqual(["8001"]);
      expect(api.queried).toEqual(["gid://shopify/Order/8002", "gid://shopify/Order/8001"]);
    });

    it("does not cancel or deliver another shop's order replayed under this shop's header", async () => {
      const shop = "order-owner-mutate.myshopify.com";
      const victimShop = "order-owner-victim.myshopify.com";
      const { id: tenantId } = await w.tenant(shop);
      const { id: victimId } = await w.tenant(victimShop);
      const open = shopifyBridge({
        resolveShopSession: sessionFor(shop, { calls: 0 }),
        fetchImpl: orderQuery(new Set(["gid://shopify/Order/8101"])).fetchImpl,
      });
      await deliver(open, orderCreated(shop, "wh-mut-create", orderWithItems(8101)));
      await requestService().recordOrderCreated(victimId, {
        orderId: "8102",
        hasMarketingConsent: false,
        isTestOrder: false,
        items: [],
      });

      for (const [topic, webhookId, body] of [
        [
          "orders/cancelled",
          "wh-mut-cancel-foreign",
          { id: 8102, cancelled_at: "2026-01-01T00:00:00Z" },
        ],
        [
          "fulfillments/update",
          "wh-mut-fulfil-foreign",
          { order_id: 8102, shipment_status: "delivered" },
        ],
        [
          "fulfillment_events/create",
          "wh-mut-event-foreign",
          { order_id: 8102, status: "delivered" },
        ],
        [
          "orders/fulfilled",
          "wh-mut-fulfilled-foreign",
          { id: 8102, fulfillment_status: "fulfilled" },
        ],
      ] as const) {
        await deliver(open, { topic, shopDomain: shop, webhookId, body });
      }
      expect(await orderIds(tenantId)).toEqual(["8101"]);
      const { rows } = await w.pool.query(
        `select cancelled_at, delivered_at, fulfilled_at from review_request_order
         where tenant_id = $1 and order_id = '8102'`,
        [victimId],
      );
      expect(rows[0]).toEqual({ cancelled_at: null, delivered_at: null, fulfilled_at: null });

      await deliver(open, {
        topic: "orders/cancelled",
        shopDomain: shop,
        webhookId: "wh-mut-cancel-own",
        body: { id: 8101, cancelled_at: "2026-01-01T00:00:00Z" },
      });
      expect(await cancelledAt(tenantId, "8101")).not.toBeNull();
    });

    it("applies later events to a recorded order without an Admin API lookup", async () => {
      const shop = "order-owner-recorded.myshopify.com";
      const { id: tenantId } = await w.tenant(shop);
      await requestService().recordOrderCreated(tenantId, {
        orderId: "8301",
        hasMarketingConsent: false,
        isTestOrder: false,
        items: [],
      });
      const lookups = { calls: 0 };
      const bridge = shopifyBridge({
        resolveShopSession: sessionFor(shop, lookups),
        fetchImpl: orderQuery(new Set()).fetchImpl,
      });
      await deliver(bridge, {
        topic: "orders/cancelled",
        shopDomain: shop,
        webhookId: "wh-recorded-cancel",
        body: { id: 8301, cancelled_at: "2026-01-01T00:00:00Z" },
      });
      expect(await cancelledAt(tenantId, "8301")).not.toBeNull();
      expect(lookups.calls).toBe(0);
    });

    it("answers 503 for a Shopify order delivery when no host session can be resolved", async () => {
      const shop = "order-owner-nosession.myshopify.com";
      const { id: tenantId } = await w.tenant(shop);
      const res = await deliver(
        shopifyBridge({ resolveShopSession: () => Promise.resolve(null) }),
        orderCreated(shop, "wh-owner-nosession", orderWithItems(8201)),
      );
      expect(res.status).toBe(503);
      expect(await orderIds(tenantId)).toEqual([]);
    });

    it("records an order on Commerce only when the adapter's shop proof is a signature", async () => {
      const shop = "cm-order-proof.myshopify.com";
      const secret = "cm_order_proof_secret_32bytes!!!";
      const tenant = await w.core.createTenant({ host: "commerce", shopKey: shop });
      const signatureHost = commerceAdapter(new Map([[shop, secret]]));
      const headerOnlyHost: HostAdapter = { ...signatureHost, shopProof: "header_only" };

      await deliver(
        commerceBridge(headerOnlyHost),
        orderCreated(shop, "wh-cm-order-header-only", orderWithItems(8301)),
        secret,
      );
      expect(await orderIds(tenant.id)).toEqual([]);

      await deliver(
        commerceBridge(signatureHost),
        orderCreated(shop, "wh-cm-order-signature", orderWithItems(8301)),
        secret,
      );
      expect(await orderIds(tenant.id)).toEqual(["8301"]);

      await deliver(
        commerceBridge(headerOnlyHost),
        {
          topic: "orders/cancelled",
          shopDomain: shop,
          webhookId: "wh-cm-cancel-header-only",
          body: { id: 8301, cancelled_at: "2026-01-01T00:00:00Z" },
        },
        secret,
      );
      expect(await cancelledAt(tenant.id, "8301")).toBeNull();
    });
  });

  describe("orders/create", () => {
    it("stores no review_request_order row for a shop/update-shaped body sent under orders/create", async () => {
      const shop = "orders-shop-shaped.myshopify.com";
      const { id: tenantId } = await w.tenant(shop);

      const res = await deliver(
        shopifyBridge(),
        orderCreated(shop, "wh-orders-shop-shaped", {
          id: 7001,
          name: "Hardening Shop",
          email: "owner@example.com",
          domain: shop,
          currency: "USD",
          myshopify_domain: shop,
        }),
      );

      expect(res).toMatchObject({ status: 200, outcome: "processed" });
      expect(await orderIds(tenantId)).toEqual([]);
    });

    it("stores a review_request_order row for a body with line_items", async () => {
      const shop = "orders-line-items.myshopify.com";
      const { id: tenantId } = await w.tenant(shop);

      const res = await deliver(
        shopifyBridge(),
        orderCreated(shop, "wh-orders-line-items", orderWithItems(7101)),
      );

      expect(res).toMatchObject({ status: 200, outcome: "processed" });
      expect(await orderIds(tenantId)).toEqual(["7101"]);
    });

    it("stores a review_request_order row for a body with only id and a numeric order_number", async () => {
      const shop = "orders-order-number.myshopify.com";
      const { id: tenantId } = await w.tenant(shop);

      const res = await deliver(
        shopifyBridge(),
        orderCreated(shop, "wh-orders-order-number", { id: 7201, order_number: 1001 }),
      );

      expect(res).toMatchObject({ status: 200, outcome: "processed" });
      expect(await orderIds(tenantId)).toEqual(["7201"]);
    });

    it("answers 200 and stores nothing for an uninstalled tenant", async () => {
      const shop = "orders-uninstalled.myshopify.com";
      const { id: tenantId } = await w.tenant(shop);
      await requestService().handleAppUninstalled(tenantId);

      const res = await deliver(
        shopifyBridge(),
        orderCreated(shop, "wh-orders-uninstalled", orderWithItems(7301)),
      );

      expect(res).toMatchObject({ status: 200, outcome: "processed" });
      expect(await orderIds(tenantId)).toEqual([]);
    });
  });

  describe("two Commerce tenants sharing one OAuth tenant key", () => {
    it("stores each tenant's delivery under its own tenant_key in host_webhook_delivery", async () => {
      const t = await sharedKeyTenants("cm-shared-rows");

      const resA = await deliver(
        t.bridge,
        orderCreated(t.a.shop, "wh-cm-shared-rows-a", orderWithItems("cm-rows-a")),
        t.a.secret,
      );
      const resB = await deliver(
        t.bridge,
        orderCreated(t.b.shop, "wh-cm-shared-rows-b", orderWithItems("cm-rows-b")),
        t.b.secret,
      );

      expect(resA).toMatchObject({ status: 200, outcome: "processed" });
      expect(resB).toMatchObject({ status: 200, outcome: "processed" });
      expect(await deliveriesByTenantKey([t.a.key, t.b.key, t.shared])).toEqual({
        [tenantKeyToString(t.a.key)]: 1,
        [tenantKeyToString(t.b.key)]: 1,
      });
    });

    it("acts on each delivery's own tenant when both tenants are delivered concurrently", async () => {
      const t = await sharedKeyTenants("cm-shared-concurrent");
      const iterations = 25;

      const responses = await Promise.all(
        Array.from({ length: iterations }, (_, i) => [
          deliver(
            t.bridge,
            orderCreated(t.a.shop, `wh-cm-concurrent-same-${i}`, orderWithItems(`same-${i}`)),
            t.a.secret,
          ),
          deliver(
            t.bridge,
            orderCreated(t.b.shop, `wh-cm-concurrent-same-${i}`, orderWithItems(`same-${i}`)),
            t.b.secret,
          ),
          deliver(
            t.bridge,
            orderCreated(t.a.shop, `wh-cm-concurrent-a-${i}`, orderWithItems(`a-${i}`)),
            t.a.secret,
          ),
          deliver(
            t.bridge,
            orderCreated(t.b.shop, `wh-cm-concurrent-b-${i}`, orderWithItems(`b-${i}`)),
            t.b.secret,
          ),
        ]).flat(),
      );

      expect(responses.map((r) => `${r.status}:${r.outcome}`)).toEqual(
        Array.from({ length: iterations * 4 }, () => "200:processed"),
      );
      const expected = (own: string) =>
        Array.from({ length: iterations }, (_, i) => [`same-${i}`, `${own}-${i}`])
          .flat()
          .toSorted();
      expect(await orderIds(t.a.id)).toEqual(expected("a"));
      expect(await orderIds(t.b.id)).toEqual(expected("b"));
    });

    it("does not treat tenant B's delivery as a duplicate of tenant A's with the same webhook id and body", async () => {
      const t = await sharedKeyTenants("cm-shared-dedupe");
      const body = orderWithItems("cm-dedupe-1");

      const first = await deliver(
        t.bridge,
        orderCreated(t.a.shop, "wh-cm-shared-dedupe", body),
        t.a.secret,
      );
      const second = await deliver(
        t.bridge,
        orderCreated(t.b.shop, "wh-cm-shared-dedupe", body),
        t.b.secret,
      );
      const repeat = await deliver(
        t.bridge,
        orderCreated(t.b.shop, "wh-cm-shared-dedupe", body),
        t.b.secret,
      );

      expect(first).toMatchObject({ status: 200, outcome: "processed" });
      expect(second).toMatchObject({ status: 200, outcome: "processed" });
      expect(repeat).toMatchObject({ status: 200, outcome: "duplicate" });
      expect(await orderIds(t.a.id)).toEqual(["cm-dedupe-1"]);
      expect(await orderIds(t.b.id)).toEqual(["cm-dedupe-1"]);
    });
  });

  describe("durability across a restart", () => {
    it("answers duplicate from a freshly created bridge for a delivery a previous bridge processed", async () => {
      const shop = "restart-duplicate.myshopify.com";
      const { id: tenantId } = await w.tenant(shop);
      const order = orderCreated(shop, "wh-restart-duplicate", orderWithItems(7401));

      expect(await deliver(shopifyBridge(), order)).toMatchObject({
        status: 200,
        outcome: "processed",
      });
      expect(await deliver(shopifyBridge(), order)).toMatchObject({
        status: 200,
        outcome: "duplicate",
      });
      expect(await orderIds(tenantId)).toEqual(["7401"]);
    });

    it("answers stale from a freshly created bridge for a customers/redact body sent again with a new webhook id", async () => {
      const shop = "restart-stale.myshopify.com";
      const { id: tenantId } = await w.tenant(shop);
      await w.core.submitReview(tenantId, reviewInput());
      const body = {
        shop_id: 1,
        shop_domain: shop,
        customer: { id: 7501, email: "sam@example.com" },
        orders_to_redact: [],
      };

      const first = await deliver(shopifyBridge(), {
        topic: "customers/redact",
        shopDomain: shop,
        webhookId: "wh-restart-redact-1",
        body,
      });
      const replay = await deliver(shopifyBridge(), {
        topic: "customers/redact",
        shopDomain: shop,
        webhookId: "wh-restart-redact-2",
        body,
      });

      expect(first).toMatchObject({ status: 200, outcome: "processed" });
      expect(replay).toMatchObject({ status: 200, outcome: "stale", detail: "body_seen" });
    });
  });

  describe("customers/data_request export", () => {
    const dataRequest = (shop: string, webhookId: string, requestId: number) => ({
      topic: "customers/data_request",
      shopDomain: shop,
      webhookId,
      body: {
        shop_id: 1,
        shop_domain: shop,
        customer: { id: 8801, email: "Ada@Example.com" },
        orders_requested: [],
        data_request: { id: requestId },
      },
    });

    it("finds the customer's guest reviews by email, leaves other customers out, and logs counts only", async () => {
      const shop = "data-request-export.myshopify.com";
      const { id: tenantId } = await w.tenant(shop);
      const own = await w.core.submitReview(
        tenantId,
        reviewInput({
          author: { customerId: "8801", displayName: "Ada", email: "ada@example.com" },
          order: { orderId: "order-ada-1", lineItemId: "li-1" },
        }),
      );
      w.clock.advance(1000);
      const guest = await w.core.submitReview(
        tenantId,
        reviewInput({
          content: { title: "Guest checkout", body: "Bought without an account.", rating: 3 },
          author: { displayName: "A.", email: "ada@example.com" },
          order: { orderId: "order-ada-guest", lineItemId: "li-2" },
        }),
      );
      await w.core.submitReview(
        tenantId,
        reviewInput({
          author: { customerId: "8802", displayName: "Bo", email: "bo@example.com" },
          order: { orderId: "order-bo", lineItemId: "li-3" },
        }),
      );
      const exports: CustomerDataExport[] = [];
      const lines: string[] = [];
      const bridge = shopifyBridge({
        dataRequests: {
          keyring,
          onDataRequest: async (dataExport) => void exports.push(dataExport),
          log: (line) => lines.push(line),
        },
      });

      const res = await deliver(bridge, dataRequest(shop, "wh-data-request-1", 31));
      expect(res).toMatchObject({ status: 200, outcome: "processed" });
      expect(exports).toHaveLength(1);
      expect(exports[0]).toMatchObject({ tenantId, customerId: "8801", dataRequestId: "31" });
      expect(exports[0]!.reviews.map((review) => [review.id, review.title])).toEqual([
        [own.reviewId, "Nice mug"],
        [guest.reviewId, "Guest checkout"],
      ]);
      expect(lines.map((line) => JSON.parse(line))).toEqual([
        {
          event: "customers_data_request.compiled",
          tenantId,
          dataRequestId: "31",
          delivered: true,
          counts: {
            reviews: 2,
            questions: 0,
            answers: 0,
            sampling: 0,
            reviewRequests: 0,
            optOuts: 0,
          },
        },
      ]);
      expect(lines.join()).not.toMatch(/ada@example\.com/i);
    });

    it("fails the delivery when the export sink fails, so the host sends it again", async () => {
      const shop = "data-request-sink-down.myshopify.com";
      await w.tenant(shop);
      const bridge = shopifyBridge({
        dataRequests: {
          keyring,
          onDataRequest: async () => {
            throw new Error("export store unavailable");
          },
          log: () => {},
        },
      });
      const res = await deliver(bridge, dataRequest(shop, "wh-data-request-2", 32));
      expect(res.status).toBeGreaterThanOrEqual(500);
    });
  });

  describe("customers/redact for a guest order matched only by email", () => {
    it("deletes the order's checkout_cro_order_attribution row and scrubs the outbound_webhook_delivery naming the order", async () => {
      const shop = "redact-guest-email.myshopify.com";
      const { id: tenantId } = await w.tenant(shop);
      const bridge = shopifyBridge();
      const guestOrderId = "7601";
      await w.pool.query(
        `insert into checkout_cro_exposure
           (tenant_id, experiment_id, cart_token, variant_key, slot, currency_code, subtotal_cents, exposed_at)
         values ($1, $2, 'cart_guest_1', $3, 'before_express_checkout', 'USD', 2000, $4)`,
        [tenantId, EXPERIMENT_ID, EXPERIMENT_VARIANT, w.clock.now()],
      );
      const order = await deliver(
        bridge,
        orderCreated(shop, "wh-guest-order", {
          id: Number(guestOrderId),
          email: "Guest@Example.com",
          total_price: "20.00",
          currency: "USD",
          cart_token: "cart_guest_1",
          line_items: [{ id: 1, product_id: 761, title: "Guest Book" }],
          checkout_experiments: { [EXPERIMENT_ID]: EXPERIMENT_VARIANT },
        }),
      );
      expect(order).toMatchObject({ status: 200, outcome: "processed" });

      const attribution = () =>
        w.pool.query<{ orderId: string }>(
          `select order_id as "orderId" from checkout_cro_order_attribution where tenant_id = $1`,
          [tenantId],
        );
      expect((await attribution()).rows).toEqual([{ orderId: guestOrderId }]);

      const endpoint = await w.pool.query<{ id: string }>(
        `insert into outbound_webhook_endpoint
           (tenant_id, url, topics, signing_secret_enc, signing_secret_key_id, created_at, updated_at)
         values ($1, 'https://hooks.example.com/reviews', array['review.published'], 'enc', 'k1', $2, $2)
         returning id`,
        [tenantId, w.clock.now()],
      );
      const endpointId = endpoint.rows[0]?.id;
      expect(endpointId).toBeDefined();
      await w.pool.query(
        `insert into outbound_webhook_delivery
           (tenant_id, endpoint_id, event_id, topic, payload_json, status, next_attempt_at, created_at)
         values
           ($1, $2, 'evt-guest', 'review.published', $3::jsonb, 'pending', $5, $5),
           ($1, $2, 'evt-other', 'review.published', $4::jsonb, 'pending', $5, $5)`,
        [
          tenantId,
          endpointId,
          JSON.stringify({ orderId: guestOrderId, note: "guest order" }),
          JSON.stringify({ orderId: "unrelated-order" }),
          w.clock.now(),
        ],
      );

      const { reviewId } = await w.core.submitReview(
        tenantId,
        reviewInput({
          author: { displayName: "Guest", email: "guest@example.com" },
          order: { orderId: "order-elsewhere", lineItemId: "li-elsewhere" },
        }),
      );
      await w.pool.query(
        `insert into outbound_webhook_delivery
           (tenant_id, endpoint_id, event_id, topic, payload_json, status, next_attempt_at,
            created_at, review_id)
         select $1, $2, 'review.published:' || $3 || ':' || status, 'review.published',
           jsonb_build_object('reviewId', $3::text), status, $4, $4, linked
         from (values ('delivered', $3::uuid), ('pending', $3::uuid), ('dead_letter', null))
           as row(status, linked)`,
        [tenantId, endpointId, reviewId, w.clock.now()],
      );

      const res = await deliver(bridge, {
        topic: "customers/redact",
        shopDomain: shop,
        webhookId: "wh-guest-redact",
        body: {
          shop_id: 1,
          shop_domain: shop,
          customer: { id: 7699, email: "guest@example.com" },
          orders_to_redact: [5555],
        },
      });

      expect(res).toMatchObject({ status: 200, outcome: "processed" });
      expect((await attribution()).rows).toEqual([]);
      const deliveries = await w.pool.query<{
        erasedEventId: boolean;
        eventId: string;
        payload: unknown;
        status: string;
        reviewId: string | null;
      }>(
        `select event_id = 'erased:' || id::text as "erasedEventId", event_id as "eventId",
           payload_json as payload, status, review_id as "reviewId"
         from outbound_webhook_delivery where tenant_id = $1 order by status, event_id`,
        [tenantId],
      );
      const erased = { erasedEventId: true, payload: {}, reviewId: null };
      expect(deliveries.rows).toMatchObject([
        { ...erased, status: "dead_letter" },
        { ...erased, status: "dead_letter" },
        { ...erased, status: "dead_letter" },
        { ...erased, status: "delivered" },
        {
          eventId: "evt-other",
          payload: { orderId: "unrelated-order" },
          status: "pending",
          reviewId: null,
        },
      ]);
      expect(JSON.stringify(deliveries.rows)).not.toContain(reviewId);
      expect(JSON.stringify(deliveries.rows)).not.toContain(guestOrderId);
    });
  });
});

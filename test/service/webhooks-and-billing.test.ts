import type { request as httpsRequest } from "node:https";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminWebhooksAndBillingHandler } from "../../src/api/webhooks-and-billing.ts";
import type { Actor } from "../../src/domain/actor.ts";
import { decryptTenantText, derivedKeyring } from "../../src/domain/keyring.ts";
import { verifyOutboundWebhookSignature } from "../../src/domain/outbound-webhooks.ts";
import {
  APP_SUBSCRIPTION_CREATE_MUTATION,
  OUTBOUND_WEBHOOK_SECRET_PURPOSE,
  createBillingService,
  createMemoryBillingProvider,
  createOutboundWebhookService,
  createPinnedHttpsTransport,
  createShopifyBillingProvider,
  planFromShopifySubscriptionName,
  shopifySubscriptionName,
  type WebhookTransportRequest,
} from "../../src/service/webhooks-and-billing.ts";
import { MINUTE, agent, createWorld, lead, type World } from "../support/world.ts";

const PUBLIC_IP = "93.184.216.34";
const respondOk = async () => ({ status: 200 });
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

describe("outbound webhooks and billing", () => {
  let w: World;
  const sent: WebhookTransportRequest[] = [];
  let respond: (req: WebhookTransportRequest) => Promise<{ status: number }> = respondOk;
  const dns = new Map<string, readonly string[]>();
  let hooks: ReturnType<typeof createOutboundWebhookService>;
  let billing: ReturnType<typeof createBillingService>;
  const provider = createMemoryBillingProvider();

  beforeAll(async () => {
    w = await createWorld();
    hooks = createOutboundWebhookService({
      pool: w.pool,
      keyring,
      clock: w.clock,
      resolveHostIps: async (host) => dns.get(host) ?? [PUBLIC_IP],
      transportImpl: async (req) => {
        sent.push(req);
        return respond(req);
      },
    });
    billing = createBillingService({ pool: w.pool, clock: w.clock, provider });
  });
  afterAll(() => w.close());

  async function growthTenant() {
    const tenant = await w.tenant();
    await billing.recordSubscriptionUpdate(tenant.id, { planTier: "growth", status: "ACTIVE" });
    return tenant;
  }

  it("defaults to a starter trial and refuses webhooks without the entitlement", async () => {
    const { id } = await w.tenant();
    const { subscription, entitlements } = await billing.getSubscription(id);
    expect(subscription).toMatchObject({
      planTier: "starter",
      billingInterval: "monthly",
      status: "trial",
      monthlyOrderLimit: 2500,
      updatedAt: null,
    });
    expect(entitlements.capabilities.outboundWebhooks).toBe(false);
    await expect(
      hooks.createEndpoint(
        id,
        { url: "https://hooks.example.com", topics: ["review.published"] },
        lead,
      ),
    ).rejects.toMatchObject({
      code: "actor_not_allowed",
      detail: { reason: "plan_entitlement_required" },
    });
    expect(
      await hooks.enqueueEvent(id, { eventId: "e1", topic: "review.published", payload: {} }),
    ).toEqual({ enqueued: 0 });
  });

  it("creates an endpoint, returns the secret once and stores only ciphertext", async () => {
    const { id } = await growthTenant();
    const created = await hooks.createEndpoint(
      id,
      {
        url: "https://hooks.example.com/archway",
        topics: ["review.published", "review.published"],
      },
      lead,
    );
    expect(created.signingSecret).toMatch(/^whsec_/);
    expect(created.endpoint).toMatchObject({
      url: "https://hooks.example.com/archway",
      topics: ["review.published"],
      enabled: true,
    });
    expect(Object.keys(created.endpoint).toSorted()).toEqual([
      "createdAt",
      "enabled",
      "id",
      "topics",
      "updatedAt",
      "url",
    ]);

    const listed = await hooks.listEndpoints(id, lead);
    expect(listed).toEqual([created.endpoint]);
    expect(JSON.stringify(listed)).not.toContain(created.signingSecret);

    const { rows } = await w.pool.query<{ enc: string; key: string }>(
      "select signing_secret_enc as enc, signing_secret_key_id as key from outbound_webhook_endpoint where id = $1",
      [created.endpoint.id],
    );
    expect(rows[0]!.enc).not.toContain(created.signingSecret);
    expect(
      decryptTenantText(keyring, id, OUTBOUND_WEBHOOK_SECRET_PURPOSE, rows[0]!.key, rows[0]!.enc),
    ).toBe(created.signingSecret);
    const { id: other } = await w.tenant();
    expect(() =>
      decryptTenantText(
        keyring,
        other,
        OUTBOUND_WEBHOOK_SECRET_PURPOSE,
        rows[0]!.key,
        rows[0]!.enc,
      ),
    ).toThrow();
  });

  it("hides each listed endpoint's query string, which may carry a credential", async () => {
    const { id } = await growthTenant();
    await hooks.createEndpoint(
      id,
      {
        url: "https://hooks.example.com/archway?token=listed-query-value",
        topics: ["review.published"],
      },
      lead,
    );
    await hooks.createEndpoint(
      id,
      { url: "https://plain.example.com/archway", topics: ["review.published"] },
      lead,
    );
    const listed = await hooks.listEndpoints(id, lead);
    expect(listed.map((endpoint) => endpoint.url).toSorted()).toEqual([
      "https://hooks.example.com/archway?[redacted]",
      "https://plain.example.com/archway",
    ]);
    expect(JSON.stringify(listed)).not.toContain("listed-query-value");
  });

  it("is person-only and validates input", async () => {
    const { id } = await growthTenant();
    const input = { url: "https://hooks.example.com", topics: ["review.published"] };
    for (const actor of [agent, { kind: "system" } as Actor]) {
      await expect(hooks.createEndpoint(id, input, actor)).rejects.toMatchObject({
        code: "actor_not_allowed",
      });
      await expect(hooks.listEndpoints(id, actor)).rejects.toMatchObject({
        code: "actor_not_allowed",
      });
      await expect(hooks.listDeliveries(id, {}, actor)).rejects.toMatchObject({
        code: "actor_not_allowed",
      });
      await expect(hooks.deleteEndpoint(id, crypto.randomUUID(), actor)).rejects.toMatchObject({
        code: "actor_not_allowed",
      });
    }
    await expect(
      hooks.createEndpoint(id, { ...input, url: "https://10.0.0.1/" }, lead),
    ).rejects.toMatchObject({
      code: "invalid_content",
      detail: { reason: "private_ip" },
    });
    await expect(hooks.deleteEndpoint(id, "not-a-uuid", lead)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(hooks.deleteEndpoint(id, crypto.randomUUID(), lead)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("enforces ten endpoints per tenant, even under concurrency", async () => {
    const { id } = await growthTenant();
    const input = { url: "https://hooks.example.com", topics: ["incentive.issued"] };
    const results = await Promise.allSettled(
      Array.from({ length: 14 }, () => hooks.createEndpoint(id, input, lead)),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(10);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(rejected).toHaveLength(4);
    for (const r of rejected) {
      expect(r.reason).toMatchObject({
        code: "invalid_content",
        detail: { reason: "endpoint_limit_reached", limit: 10 },
      });
    }
  });

  it("fans out idempotently, signs deliveries and marks them delivered", async () => {
    const { id } = await growthTenant();
    const a = await hooks.createEndpoint(
      id,
      { url: "https://a.example.com/hook", topics: ["review.published"] },
      lead,
    );
    const b = await hooks.createEndpoint(
      id,
      { url: "https://b.example.com/hook", topics: ["review.published", "review.submitted"] },
      lead,
    );
    await hooks.createEndpoint(
      id,
      { url: "https://c.example.com/hook", topics: ["review.submitted"] },
      lead,
    );
    await hooks.createEndpoint(
      id,
      { url: "https://d.example.com/hook", topics: ["review.published"], enabled: false },
      lead,
    );

    const event = {
      eventId: "review.published:r1",
      topic: "review.published",
      payload: { reviewId: "r1", rating: 5 },
    };
    expect(await hooks.enqueueEvent(id, event)).toEqual({ enqueued: 2 });
    expect(await hooks.enqueueEvent(id, event)).toEqual({ enqueued: 0 });

    sent.length = 0;
    respond = async () => ({ status: 204 });
    expect(await hooks.dispatchDueDeliveries(id)).toEqual({
      claimed: 2,
      delivered: 2,
      retried: 0,
      deadLettered: 0,
    });
    expect(await hooks.dispatchDueDeliveries(id)).toEqual({
      claimed: 0,
      delivered: 0,
      retried: 0,
      deadLettered: 0,
    });
    expect(sent.map((r) => r.url.hostname).toSorted()).toEqual(["a.example.com", "b.example.com"]);

    const secrets = new Map([
      ["a.example.com", a.signingSecret],
      ["b.example.com", b.signingSecret],
    ]);
    for (const req of sent) {
      expect(req.pinnedIp).toBe(PUBLIC_IP);
      expect(req.timeoutMs).toBe(10_000);
      expect(req.headers).toMatchObject({
        "content-type": "application/json",
        "x-archway-event-id": "review.published:r1",
        "x-archway-topic": "review.published",
      });
      expect(JSON.parse(req.body)).toMatchObject({
        id: "review.published:r1",
        topic: "review.published",
        data: { reviewId: "r1", rating: 5 },
      });
      const timestampSec = Number(req.headers["x-archway-timestamp"]);
      expect(
        verifyOutboundWebhookSignature({
          secret: secrets.get(req.url.hostname)!,
          timestampSec,
          eventId: "review.published:r1",
          topic: "review.published",
          rawBody: req.body,
          signature: req.headers["x-archway-signature"]!,
          nowSec: timestampSec,
        }),
      ).toBe(true);
    }
    const deliveries = await hooks.listDeliveries(id, { endpointId: a.endpoint.id }, lead);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({
      status: "delivered",
      attempts: 1,
      lastStatusCode: 204,
      lastError: null,
    });
    expect(JSON.stringify(deliveries)).not.toContain("whsec_");
  });

  it("never sends ratings for unpublished reviews (FTC 16 CFR 465)", async () => {
    const { id } = await growthTenant();
    await hooks.createEndpoint(
      id,
      { url: "https://ftc.example.com/hook", topics: ["review.submitted"] },
      lead,
    );
    await hooks.enqueueEvent(id, {
      eventId: "review.submitted:r9",
      topic: "review.submitted",
      payload: { reviewId: "r9", rating: 1, review: { stars: 1, body: "late" } },
    });
    const { rows } = await w.pool.query<{ payload: unknown }>(
      "select payload_json as payload from outbound_webhook_delivery where tenant_id = $1",
      [id],
    );
    expect(rows[0]!.payload).toEqual({ reviewId: "r9", review: { body: "late" } });
    await expect(
      hooks.enqueueEvent(id, { eventId: "x", topic: "review.deleted", payload: {} }),
    ).rejects.toMatchObject({ code: "invalid_command" });
    await expect(
      hooks.enqueueEvent(id, { eventId: "bad id", topic: "review.submitted", payload: {} }),
    ).rejects.toMatchObject({ code: "invalid_command" });
  });

  it("observes Retry-After per webhook without delaying the same event in another shop", async () => {
    const limited = await growthTenant();
    const sibling = await growthTenant();
    const event = { eventId: "same-event", topic: "question.published", payload: {} };
    for (const tenant of [limited, sibling]) {
      await hooks.createEndpoint(
        tenant.id,
        { url: "https://capture.example.com/hook", topics: [event.topic] },
        lead,
      );
      expect(await hooks.enqueueEvent(tenant.id, event)).toEqual({ enqueued: 1 });
    }
    const start = sent.length;
    respond = async () => ({ status: 429, retryAfter: { seconds: 120 } });
    expect(await hooks.dispatchDueDeliveries(limited.id)).toMatchObject({ retried: 1 });
    respond = respondOk;
    w.clock.advance(2 * MINUTE - 1);
    expect(await hooks.dispatchDueDeliveries(limited.id)).toMatchObject({ claimed: 0 });
    expect(await hooks.dispatchDueDeliveries(sibling.id)).toMatchObject({ delivered: 1 });
    w.clock.advance(1);
    expect(await hooks.dispatchDueDeliveries(limited.id)).toMatchObject({ delivered: 1 });
    expect(await hooks.dispatchDueDeliveries(limited.id)).toMatchObject({ claimed: 0 });
    expect(sent.slice(start).map((req) => req.headers["x-archway-event-id"])).toEqual(
      Array(3).fill(event.eventId),
    );
    expect(await hooks.listDeliveries(limited.id, {}, lead)).toMatchObject([
      { attempts: 2, status: "delivered" },
    ]);
  });

  it("retries 1m, 5m, 30m, 2h, 12h and dead-letters after six attempts", async () => {
    const { id } = await growthTenant();
    const { endpoint } = await hooks.createEndpoint(
      id,
      { url: "https://flaky.example.com/hook", topics: ["incentive.issued"] },
      lead,
    );
    await hooks.enqueueEvent(id, {
      eventId: "inc-1",
      topic: "incentive.issued",
      payload: { couponIssued: true },
    });
    respond = async () => ({ status: 503 });

    const waits = [60, 300, 1800, 7200, 43200];
    for (const [i, wait] of waits.entries()) {
      expect(await hooks.dispatchDueDeliveries(id)).toMatchObject({ claimed: 1, retried: 1 });
      const [row] = await hooks.listDeliveries(id, { endpointId: endpoint.id }, lead);
      expect(row).toMatchObject({
        status: "pending",
        attempts: i + 1,
        lastStatusCode: 503,
        lastError: "http_503",
      });
      expect(row!.nextAttemptAt.getTime() - w.clock.now().getTime()).toBe(wait * 1000);
      // Not due one second early.
      w.clock.advance(wait * 1000 - 1000);
      expect(await hooks.dispatchDueDeliveries(id)).toMatchObject({ claimed: 0 });
      w.clock.advance(1000);
    }
    expect(await hooks.dispatchDueDeliveries(id)).toMatchObject({ claimed: 1, deadLettered: 1 });
    const [dead] = await hooks.listDeliveries(id, {}, lead);
    expect(dead).toMatchObject({ status: "dead_letter", attempts: 6 });
    w.clock.advance(7 * 24 * 60 * MINUTE);
    expect(await hooks.dispatchDueDeliveries(id)).toMatchObject({ claimed: 0 });
  });

  it("refuses to send when DNS resolves to a private address, and treats 3xx and network errors as failures", async () => {
    const { id } = await growthTenant();
    await hooks.createEndpoint(
      id,
      { url: "https://rebind.example.com/hook", topics: ["answer.published"] },
      lead,
    );
    await hooks.createEndpoint(
      id,
      { url: "https://redirect.example.com/hook", topics: ["answer.published"] },
      lead,
    );
    await hooks.createEndpoint(
      id,
      { url: "https://down.example.com/hook", topics: ["answer.published"] },
      lead,
    );
    dns.set("rebind.example.com", [PUBLIC_IP, "169.254.169.254"]);
    sent.length = 0;
    respond = async (req) => {
      if (req.url.hostname === "redirect.example.com") return { status: 302 };
      throw new Error("ECONNRESET");
    };
    await hooks.enqueueEvent(id, { eventId: "ans-1", topic: "answer.published", payload: {} });
    expect(await hooks.dispatchDueDeliveries(id)).toMatchObject({ claimed: 3, retried: 3 });
    expect(sent.map((r) => r.url.hostname).toSorted()).toEqual([
      "down.example.com",
      "redirect.example.com",
    ]);
    const errors = (await hooks.listDeliveries(id, {}, lead)).map((d) => d.lastError).toSorted();
    expect(errors).toEqual(["network_error", "redirect_refused", "ssrf_rejected:private_ip"]);
    dns.delete("rebind.example.com");
  });

  it("leases claimed rows so concurrent dispatchers never double-send", async () => {
    const { id } = await growthTenant();
    await hooks.createEndpoint(
      id,
      { url: "https://race.example.com/hook", topics: ["question.published"] },
      lead,
    );
    for (let i = 0; i < 6; i++) {
      await hooks.enqueueEvent(id, {
        eventId: `q-${i}`,
        topic: "question.published",
        payload: { i },
      });
    }
    sent.length = 0;
    respond = async () => {
      await new Promise((r) => setTimeout(r, 20));
      return { status: 200 };
    };
    const reports = await Promise.all(
      [1, 2, 3].map(() => hooks.dispatchDueDeliveries(id, { limit: 6 })),
    );
    expect(reports.reduce((n, r) => n + r.delivered, 0)).toBe(6);
    expect(new Set(sent.map((r) => r.headers["x-archway-event-id"])).size).toBe(6);
    expect(sent).toHaveLength(6);
  });

  it("deletes an endpoint and cascades its deliveries", async () => {
    const { id } = await growthTenant();
    const { endpoint } = await hooks.createEndpoint(
      id,
      { url: "https://gone.example.com", topics: ["review.rejected"] },
      lead,
    );
    await hooks.enqueueEvent(id, { eventId: "rej-1", topic: "review.rejected", payload: {} });
    expect(await hooks.deleteEndpoint(id, endpoint.id, lead)).toEqual({
      deleted: true,
      id: endpoint.id,
    });
    expect(await hooks.listEndpoints(id, lead)).toEqual([]);
    expect(await hooks.listDeliveries(id, {}, lead)).toEqual([]);
  });

  it("pins the real https transport to the validated IP with SNI and no redirects", async () => {
    let captured: Record<string, unknown> | undefined;
    let written = "";
    let statusCode = 301;
    const fakeRequest = ((options: Record<string, unknown>, callback: (res: unknown) => void) => {
      captured = options;
      const listeners: Record<string, (arg?: unknown) => void> = {};
      return {
        on(event: string, fn: (arg?: unknown) => void) {
          listeners[event] = fn;
          return this;
        },
        destroy() {},
        end(body: string) {
          written = body;
          callback({
            statusCode,
            headersDistinct: { "retry-after": ["120"], "set-cookie": ["private-value"] },
            resume() {},
            destroy() {},
          });
        },
      };
    }) as unknown as typeof httpsRequest;
    const transport = createPinnedHttpsTransport(fakeRequest);
    const send = () =>
      transport({
        url: new URL("https://hooks.example.com:8443/p?q=1"),
        pinnedIp: PUBLIC_IP,
        headers: { "x-archway-topic": "review.published" },
        body: "{}",
        timeoutMs: 10_000,
      });
    expect(await send()).toEqual({ status: 301 });
    for (statusCode of [429, 503])
      expect(await send()).toEqual({ status: statusCode, retryAfter: { seconds: 120 } });
    statusCode = 500;
    expect(await send()).toEqual({ status: 500 });
    expect(written).toBe("{}");
    expect(captured).toMatchObject({
      method: "POST",
      hostname: "hooks.example.com",
      servername: "hooks.example.com",
      port: 8443,
      path: "/p?q=1",
      timeout: 10_000,
      headers: {
        host: "hooks.example.com:8443",
        "content-length": "2",
        "x-archway-topic": "review.published",
      },
    });
    const lookup = captured!.lookup as (
      h: string,
      o: unknown,
      cb: (...args: unknown[]) => void,
    ) => void;
    const got: unknown[] = [];
    lookup("hooks.example.com", { all: true }, (...args) => got.push(args));
    lookup("hooks.example.com", {}, (...args) => got.push(args));
    expect(got).toEqual([
      [null, [{ address: PUBLIC_IP, family: 4 }]],
      [null, PUBLIC_IP, 4],
    ]);
  });

  it("records subscription updates and resolves entitlements", async () => {
    const { id } = await w.tenant();
    const growth = await billing.recordSubscriptionUpdate(id, {
      planTier: "growth",
      billingInterval: "annual",
      status: "ACTIVE",
      externalSubscriptionId: "gid://shopify/AppSubscription/9",
      currentPeriodEnd: "2027-12-01T00:00:00Z",
    });
    expect(growth?.subscription).toMatchObject({
      planTier: "growth",
      billingInterval: "annual",
      status: "active",
      monthlyOrderLimit: 15000,
    });
    expect(growth?.entitlements.capabilities.checkoutCro).toBe(true);
    const frozen = await billing.recordSubscriptionUpdate(id, {
      planTier: "growth",
      status: "FROZEN",
    });
    expect(frozen?.entitlements).toMatchObject({ active: false, monthlyOrderLimit: 0 });
    const scale = await billing.recordSubscriptionUpdate(id, {
      planTier: "scale",
      status: "active",
    });
    expect(scale?.subscription.monthlyOrderLimit).toBeNull();
    expect((await billing.getSubscription(id)).subscription.planTier).toBe("scale");
    await expect(
      billing.recordSubscriptionUpdate(id, { planTier: "gold", status: "active" }),
    ).rejects.toMatchObject({
      code: "invalid_content",
      detail: { reason: "invalid_plan_tier" },
    });
  });

  it("starts a checkout without granting the requested tier before approval", async () => {
    const { id } = await w.tenant();
    const testBilling = createBillingService({
      pool: w.pool,
      clock: w.clock,
      provider,
      testMode: true,
    });
    const result = await testBilling.createSubscriptionCheckout(
      id,
      {
        planTier: "growth",
        billingInterval: "annual",
        returnUrl: "https://admin.example.com/billing",
        trialDays: 14,
      },
      lead,
    );
    expect(result.confirmationUrl).toMatch(/^https:\/\/billing\.invalid\/confirm\//);
    expect(result.requested).toEqual({
      planTier: "growth",
      billingInterval: "annual",
      priceUsd: 1500,
      test: true,
      trialDays: 14,
    });
    expect(result.subscription).toMatchObject({
      planTier: "starter",
      status: "trial",
      externalSubscriptionId: expect.stringMatching(/^memory-/),
    });
    expect(provider.requests.at(-1)).toMatchObject({
      name: "Archway Reviews Growth (annual)",
      test: true,
    });

    // Unapproved PENDING webhook must NEVER unlock paid entitlements or overwrite the current plan.
    const pendingRes = await billing.recordSubscriptionUpdate(id, {
      planTier: "scale",
      status: "PENDING",
      externalSubscriptionId: "gid://shopify/AppSubscription/pending-1",
    });
    expect(pendingRes?.subscription.planTier).toBe("starter");
    expect(pendingRes?.entitlements.capabilities.mcpAccess).toBe(false);

    await billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "CANCELLED" });
    const locked = await billing.createSubscriptionCheckout(
      id,
      { planTier: "scale", returnUrl: "https://admin.example.com/b" },
      lead,
    );
    expect(locked.subscription.status).toBe("cancelled");
    expect(locked.entitlements.active).toBe(false);

    await billing.recordSubscriptionUpdate(id, {
      planTier: "growth",
      status: "ACTIVE",
      externalSubscriptionId: "gid://shopify/AppSubscription/new-2",
    });
    // Obsolete CANCELLED webhook from an older subscription ID must NEVER downgrade the active one.
    const afterObsolete = await billing.recordSubscriptionUpdate(id, {
      planTier: "growth",
      status: "CANCELLED",
      externalSubscriptionId: "gid://shopify/AppSubscription/old-1",
    });
    expect(afterObsolete?.subscription).toMatchObject({
      planTier: "growth",
      status: "active",
      externalSubscriptionId: "gid://shopify/AppSubscription/new-2",
    });
    const upgrading = await billing.createSubscriptionCheckout(
      id,
      { planTier: "scale", returnUrl: "https://admin.example.com/b" },
      lead,
    );
    expect(upgrading.subscription).toMatchObject({ planTier: "growth", status: "active" });

    await expect(
      billing.createSubscriptionCheckout(
        id,
        { planTier: "enterprise", returnUrl: "https://a.example" },
        lead,
      ),
    ).rejects.toMatchObject({ detail: { reason: "plan_requires_sales_contact" } });
    await expect(
      billing.createSubscriptionCheckout(
        id,
        { planTier: "growth", returnUrl: "http://a.example" },
        lead,
      ),
    ).rejects.toMatchObject({ detail: { reason: "invalid_return_url" } });
    await expect(
      billing.createSubscriptionCheckout(
        id,
        { planTier: "growth", returnUrl: "https://a.example", trialDays: 90 },
        lead,
      ),
    ).rejects.toMatchObject({ code: "invalid_command" });
    await expect(
      billing.createSubscriptionCheckout(
        id,
        { planTier: "growth", returnUrl: "https://a.example" },
        agent,
      ),
    ).rejects.toMatchObject({ code: "actor_not_allowed" });
    const noProvider = createBillingService({ pool: w.pool, clock: w.clock });
    await expect(
      noProvider.createSubscriptionCheckout(
        id,
        { planTier: "growth", returnUrl: "https://a.example" },
        lead,
      ),
    ).rejects.toMatchObject({ detail: { reason: "billing_provider_unavailable" } });
  });

  it("calls Shopify appSubscriptionCreate with test mode and recurring pricing", async () => {
    const bodies: unknown[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://pilot.myshopify.com/admin/api/2026-10/graphql.json");
      expect(init).toMatchObject({
        redirect: "error",
        headers: { "x-shopify-access-token": "shpat_test" },
      });
      bodies.push(JSON.parse(String(init!.body)));
      return new Response(
        JSON.stringify({
          data: {
            appSubscriptionCreate: {
              userErrors: [],
              confirmationUrl: "https://pilot.myshopify.com/admin/charges/1/confirm",
              appSubscription: { id: "gid://shopify/AppSubscription/1", status: "PENDING" },
            },
          },
        }),
      );
    }) as typeof fetch;
    const shopify = createShopifyBillingProvider({
      resolveShopSession: async () => ({
        graphqlEndpoint: "https://pilot.myshopify.com/admin/api/{version}/graphql.json",
        accessToken: "shpat_test",
      }),
      fetchImpl,
    });
    const svc = createBillingService({
      pool: w.pool,
      clock: w.clock,
      provider: shopify,
      testMode: true,
    });
    const { id } = await w.tenant();
    const out = await svc.createSubscriptionCheckout(
      id,
      { planTier: "scale", returnUrl: "https://admin.example.com/b" },
      lead,
    );
    expect(out.confirmationUrl).toBe("https://pilot.myshopify.com/admin/charges/1/confirm");
    expect(out.subscription.externalSubscriptionId).toBe("gid://shopify/AppSubscription/1");
    expect(bodies[0]).toEqual({
      query: APP_SUBSCRIPTION_CREATE_MUTATION,
      variables: {
        name: "Archway Reviews Scale (monthly)",
        returnUrl: "https://admin.example.com/b",
        test: true,
        trialDays: 0,
        lineItems: [
          {
            plan: {
              appRecurringPricingDetails: {
                price: { amount: "499.00", currencyCode: "USD" },
                interval: "EVERY_30_DAYS",
              },
            },
          },
        ],
      },
    });
    expect(planFromShopifySubscriptionName(shopifySubscriptionName("scale", "annual"))).toEqual({
      planTier: "scale",
      billingInterval: "annual",
    });
    expect(planFromShopifySubscriptionName("Something else")).toBeNull();
  });

  it("serves the admin HTTP routes", async () => {
    const { id } = await growthTenant();
    const handler = createAdminWebhooksAndBillingHandler({
      outboundWebhooks: hooks,
      billing,
      authenticate: async (req) =>
        req.headers.get("authorization") === "Bearer lead"
          ? { tenantId: id, actor: lead }
          : req.headers.get("authorization") === "Bearer agent"
            ? { tenantId: id, actor: agent }
            : null,
    });
    const call = (method: string, path: string, body?: unknown, auth = "lead") =>
      handler(
        new Request(`https://api.example${path}`, {
          method,
          headers: { authorization: `Bearer ${auth}` },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );

    const created = await call("POST", "/v1/admin/outbound-webhooks", {
      url: "https://api-hook.example.com",
      topics: ["review.published"],
    });
    expect(created.status).toBe(201);
    const { endpoint, signingSecret } = (await created.json()) as {
      endpoint: { id: string };
      signingSecret: string;
    };
    expect(signingSecret).toMatch(/^whsec_/);

    const listed = await call("GET", "/v1/admin/outbound-webhooks");
    expect(listed.status).toBe(200);
    const listText = await listed.text();
    expect(listText).not.toContain(signingSecret);
    expect(listText).not.toContain("signing_secret");
    expect(JSON.parse(listText).endpoints).toHaveLength(1);

    expect(
      (
        await call(
          "GET",
          `/v1/admin/outbound-webhooks/deliveries?endpointId=${endpoint.id}&limit=5`,
        )
      ).status,
    ).toBe(200);
    expect((await call("GET", "/v1/admin/outbound-webhooks/deliveries?limit=abc")).status).toBe(
      400,
    );
    expect(
      (
        await call("POST", "/v1/admin/outbound-webhooks", {
          url: "https://127.0.0.1",
          topics: ["review.published"],
        })
      ).status,
    ).toBe(422);
    expect((await call("DELETE", `/v1/admin/outbound-webhooks/${endpoint.id}`)).status).toBe(200);
    expect((await call("DELETE", `/v1/admin/outbound-webhooks/${endpoint.id}`)).status).toBe(404);
    expect((await call("DELETE", "/v1/admin/outbound-webhooks/nope")).status).toBe(404);

    const sub = await call("GET", "/v1/admin/billing/subscription");
    expect(sub.status).toBe(200);
    expect(await sub.json()).toMatchObject({
      subscription: { planTier: "growth", status: "active" },
    });
    // Caller-supplied `test: true` on the HTTP body must be ignored (derived from trusted server config).
    const subscribe = await call("POST", "/v1/admin/billing/subscribe", {
      planTier: "scale",
      returnUrl: "https://admin.example.com/b",
      test: true,
    });
    expect(subscribe.status).toBe(201);
    expect(await subscribe.json()).toMatchObject({
      confirmationUrl: expect.stringMatching(/^https:/),
      requested: { test: false },
    });

    expect((await call("GET", "/v1/admin/outbound-webhooks", undefined, "nobody")).status).toBe(
      401,
    );
    expect((await call("GET", "/v1/admin/outbound-webhooks", undefined, "agent")).status).toBe(403);
    expect((await call("PUT", "/v1/admin/outbound-webhooks")).status).toBe(404);
    expect((await call("GET", "/v1/admin/other")).status).toBe(404);
  });

  it("isolates every new table under FORCE ROW LEVEL SECURITY for a non-superuser role", async () => {
    const { id } = await growthTenant();
    const { id: other } = await growthTenant();
    await hooks.createEndpoint(
      id,
      { url: "https://rls.example.com", topics: ["review.published"] },
      lead,
    );
    await hooks.enqueueEvent(id, { eventId: "rls-1", topic: "review.published", payload: {} });

    const tables = [
      "outbound_webhook_endpoint",
      "outbound_webhook_delivery",
      "tenant_billing_subscription",
    ];
    const db = await w.pool.connect();
    const role = "whb_test_" + id.replaceAll("-", "");
    try {
      await db.query("begin");
      expect(
        (
          await db.query(
            "select relname from pg_class where relnamespace='public'::regnamespace and relname=any($1) and relrowsecurity and relforcerowsecurity",
            [tables],
          )
        ).rowCount,
      ).toBe(tables.length);
      await db.query(`create role ${role} nosuperuser nobypassrls`);
      await db.query(`grant usage on schema public to ${role}`);
      await db.query(`grant select, insert, update, delete on ${tables.join(",")} to ${role}`);
      await db.query(`grant select on tenant to ${role}`);
      await db.query(`set local role ${role}`);
      // `other` has only a billing row; `id` has a row in every table.
      const visible = async (table: string) =>
        (
          await db.query(`select distinct tenant_id from ${table} where tenant_id = any($1)`, [
            [id, other],
          ])
        ).rows;
      for (const tenantId of [id, "", other]) {
        await db.query("select set_config('app.workspace_id',$1,true)", [tenantId]);
        for (const table of tables) {
          const expected =
            tenantId === id
              ? [{ tenant_id: id }]
              : tenantId === other && table === "tenant_billing_subscription"
                ? [{ tenant_id: other }]
                : [];
          expect(await visible(table)).toEqual(expected);
        }
      }
      // Writing another tenant's rows is refused by WITH CHECK.
      await db.query("select set_config('app.workspace_id',$1,true)", [other]);
      await db.query("savepoint s1");
      await expect(
        db.query(
          "insert into outbound_webhook_endpoint (tenant_id,url,topics,signing_secret_enc,signing_secret_key_id,created_at,updated_at) values ($1,'https://x.example','{review.published}','x','k1',now(),now())",
          [id],
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await db.query("rollback to savepoint s1");
      await expect(
        db.query(
          "insert into tenant_billing_subscription (tenant_id,host,plan_tier,billing_interval,status,updated_at) values ($1,'shopify','scale','monthly','active',now())",
          [id],
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await db.query("rollback to savepoint s1");
      // Updates and deletes across tenants touch nothing.
      expect(
        (
          await db.query(
            "update tenant_billing_subscription set plan_tier='enterprise' where tenant_id=$1",
            [id],
          )
        ).rowCount,
      ).toBe(0);
      expect(
        (await db.query("delete from outbound_webhook_delivery where tenant_id=$1", [id])).rowCount,
      ).toBe(0);
    } finally {
      await db.query("rollback");
      db.release();
    }
  });
});

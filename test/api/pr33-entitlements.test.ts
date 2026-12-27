import { randomSecret } from "@archwayai/host-kit/testing";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { handleStdioMcpRequest } from "../../src/cli/reviews-cli.ts";
import type { SubscriptionStatus } from "../../src/domain/billing.ts";
import { signCheckoutBlockPayload } from "../../src/domain/checkout-cro.ts";
import { mintCollectionLinkToken } from "../../src/domain/collection-link.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { signShopifySessionToken } from "../../src/domain/shopify-session-token.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createReviewsConfigService } from "../../src/service/config-v1.ts";
import type { SummarizeProvider } from "../../src/service/qa-and-ai.ts";
import {
  createRetailSyndicationDeliveryService,
  type SyndicationHttpRequest,
} from "../../src/service/retail-syndication-delivery.ts";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const PUBLIC_IP = "93.184.216.34";
const adminSecret = randomSecret();
const shopifySecret = randomSecret();
const commerceClientId = "commerce-client-pr33";
const commerceClientSecret = randomSecret();
const checkoutSecret = randomSecret();
const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: APP,
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: checkoutSecret,
  SENDER_HMAC_SECRET: randomSecret(),
  ADMIN_HMAC_SECRET: adminSecret,
  SHOPIFY_CLIENT_ID: "shopify-app-id",
  SHOPIFY_CLIENT_SECRET: shopifySecret,
  COMMERCE_API_ORIGIN: "https://commerce.example.org",
  COMMERCE_CLIENT_ID: commerceClientId,
  COMMERCE_CLIENT_SECRET: commerceClientSecret,
});

const summarize: SummarizeProvider = async (reviews) => ({
  modelId: "test-balanced-model",
  summaryText: `Customers across ${reviews.length} reviews praise quality and note slow shipping.`,
  positiveThemes: ["Sturdy build"],
  criticalThemes: ["Slow shipping"],
});
const PILOT_CRO = (
  JSON.parse(
    readFileSync(
      new URL("../../examples/magic-story-pilot.reviews-profile.json", import.meta.url),
      "utf8",
    ),
  ) as {
    checkoutCro: {
      blocks: { id: string }[];
      experiments: { variants: { variantKey: string }[] }[];
    };
  }
).checkoutCro;
const TRUST_GRID = PILOT_CRO.blocks.find((block) => block.id === "pilot-trust-highlights");
const EXPERIMENT = PILOT_CRO.experiments[0];
const WINNER = EXPERIMENT?.variants[0]?.variantKey ?? null;
const TARGET = {
  partner: "walmart",
  channel: "retail_syndication",
  transport: "https_push",
  endpointUrl: "https://walmart.example.com/reviews",
};
const GROUP = { groupKey: "mugs", scope: "sku_family", title: "Mugs" };
const LAPSED = ["starter", "cancelled"] as const;
const SLOT = "before_express_checkout";

type Plan = "starter" | "cancelled" | "growth" | "scale";
type Tenant = { readonly id: string; readonly publicKey: string; readonly shopKey: string };

function harness() {
  const partnerRequests: SyndicationHttpRequest[] = [];
  let w: World;
  let deps: ReturnType<typeof composeReviewsApp>;
  let app: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    w = await createWorld();
    deps = composeReviewsApp(w.pool, config, w.clock, {
      aiSummarizeProvider: summarize,
      aiDraftProvider: async () => "Thank you for sharing your honest feedback with us!",
      retailSyndicationResolveHostIps: async () => [PUBLIC_IP],
      retailSyndicationTransport: async (request) => {
        partnerRequests.push(request);
        return { status: 200 };
      },
    });
    app = createReviewsAppHandler(deps);
  });

  afterAll(async () => {
    await w?.close();
  });

  async function setPlan(tenantId: string, plan: Exclude<Plan, "starter">) {
    const status: SubscriptionStatus = plan === "cancelled" ? "cancelled" : "active";
    await deps.billing.recordSubscriptionUpdate(tenantId, {
      planTier: plan === "growth" ? "growth" : "scale",
      status,
    });
  }

  async function tenantOn(plan: Plan, host: "shopify" | "commerce" = "shopify"): Promise<Tenant> {
    const shopKey = host === "shopify" ? `ent-${randomUUID()}.myshopify.com` : randomUUID();
    const created = await deps.core.createTenant({ host, shopKey });
    if (plan !== "starter") await setPlan(created.id, plan);
    return { id: created.id, publicKey: created.publicKey, shopKey };
  }

  function admin(
    method: string,
    path: string,
    tenantId: string,
    body?: unknown,
    handler: (request: Request) => Promise<Response> = app,
  ) {
    const raw = body === undefined ? "" : JSON.stringify(body);
    const timestamp = Math.floor(w.clock.now().getTime() / 1000);
    const signature = signAdminS2SRequest({
      secret: adminSecret,
      timestamp,
      method,
      pathnameAndQuery: path,
      rawBody: raw,
      tenantId,
      actorId: lead.id,
      actorKind: "person",
      role: "lead",
    });
    return handler(
      new Request(APP + path, {
        method,
        headers: {
          "content-type": "application/json",
          "x-archway-timestamp": String(timestamp),
          "x-archway-tenant": tenantId,
          "x-archway-actor": lead.id,
          "x-archway-actor-kind": "person",
          "x-archway-role": "lead",
          "x-archway-admin-signature": signature,
        },
        ...(raw ? { body: raw } : {}),
      }),
    );
  }

  async function publishedReview(tenantId: string, tag: string, rating = 4) {
    const { reviewId } = await deps.core.submitReview(
      tenantId,
      reviewInput({
        content: { title: `Title ${tag}`, body: `Review body ${tag} about tea.`, rating },
        author: { customerId: `cust-${tag}`, displayName: `Buyer ${tag}` },
        order: { orderId: `order-${tag}`, lineItemId: `li-${tag}` },
      }),
    );
    await deps.core.decide(tenantId, reviewId, { action: "publish", revision: 1 }, lead, tag);
    return reviewId;
  }

  return {
    partnerRequests,
    get w() {
      return w;
    },
    get deps() {
      return deps;
    },
    get app() {
      return app;
    },
    setPlan,
    tenantOn,
    admin,
    publishedReview,
  };
}

async function expectUpgradeRequired(res: Response, detail: Record<string, unknown>) {
  expect(res.status).toBe(402);
  expect(await res.json()).toEqual({ error: "plan_upgrade_required", detail });
}

function cart() {
  return {
    slot: SLOT,
    cartToken: `cart-${randomUUID()}`,
    cartLines: [{ productId: "101", quantity: 1 }],
    subtotal: 3499,
    currencyCode: "USD",
  };
}

describe("PR33 billing capability entitlements over PostgreSQL", () => {
  const h = harness();

  async function rpc(tenantId: string, method: string, params: Record<string, unknown>) {
    const res = await h.admin("POST", "/v1/mcp", tenantId, {
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { result?: unknown; error?: unknown };
  }

  describe("MCP access", () => {
    it.each(LAPSED)(
      "a %s tenant gets plan_upgrade_required on the handshake, tool list and tools/call",
      async (plan) => {
        const t = await h.tenantOn(plan);
        const refused = {
          code: -32000,
          message: "plan_upgrade_required",
          data: { detail: { capability: "mcpAccess" } },
        };
        for (const method of ["initialize", "tools/list"])
          expect((await rpc(t.id, method, {})).error).toEqual(refused);
        const tools = await h.admin("GET", "/v1/mcp/tools", t.id);
        expect(tools.status).toBe(402);
        expect(await tools.json()).toEqual({ error: "plan_upgrade_required" });
        const call = { name: "reviews_moderation_queue", arguments: {} };
        expect((await rpc(t.id, "tools/call", call)).error).toEqual({
          code: -32000,
          message: "plan_upgrade_required",
          data: { detail: { capability: "mcpAccess" } },
        });

        const legacy = await h.admin("POST", "/v1/mcp", t.id, {
          tool: "reviews_moderation_queue",
          arguments: {},
        });
        expect(legacy.status).toBe(402);
        expect(await legacy.json()).toEqual({
          ok: false,
          error: "plan_upgrade_required",
          detail: { capability: "mcpAccess" },
        });
      },
    );

    it("holds remote stdio MCP config tools to the same mcpAccess check", async () => {
      const stdio = (tenantId: string, name: string, args: Record<string, unknown>) =>
        handleStdioMcpRequest(
          { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } },
          {
            env: { REVIEWS_URL: APP },
            fetchImpl: async (input, init) => {
              const url = new URL(String(input));
              return h.admin("POST", url.pathname, tenantId, JSON.parse(String(init?.body)));
            },
          },
        );
      const emptyDoc = { schema: "archway.reviews.config.v1", schema_version: "1", resources: {} };
      const denied = {
        code: -32000,
        message: "plan_upgrade_required",
        data: { detail: { capability: "mcpAccess" } },
      };

      const growth = await h.tenantOn("growth");
      for (const [name, args] of [
        ["reviews_config_export", {}],
        ["reviews_config_diff", { config: emptyDoc }],
        ["reviews_config_apply", { config: emptyDoc }],
      ] as const) {
        expect(await stdio(growth.id, name, args)).toEqual({
          jsonrpc: "2.0",
          id: 7,
          error: denied,
        });
      }

      const scale = await h.tenantOn("scale");
      const exported = await stdio(scale.id, "reviews_config_export", {});
      expect(exported?.error).toBeUndefined();
      expect(exported?.result).toMatchObject({
        structuredContent: { config: { schema: "archway.reviews.config.v1" } },
      });
    });

    it("a scale tenant calls tools", async () => {
      const t = await h.tenantOn("scale");
      const call = { name: "reviews_moderation_queue", arguments: {} };
      const res = await rpc(t.id, "tools/call", call);
      expect(res.error).toBeUndefined();
      expect(res.result).toBeDefined();
    });
  });

  async function fixture(t: Tenant) {
    const reviewIds = [];
    for (const [index, rating] of [5, 4, 2].entries()) {
      reviewIds.push(await h.publishedReview(t.id, `${t.id}-${index}`, rating));
    }
    const { id: questionId } = await h.deps.qaAndAi.submitQuestion(t.id, {
      productId: "prod-1",
      body: "Does it fit a standard cup holder?",
    });
    return [
      [`/v1/admin/qa/questions/${questionId}/moderate`, { state: "published" }, 200],
      [`/v1/admin/qa/questions/${questionId}/answers`, { body: "Yes, it fits most." }, 201],
      ["/v1/admin/ai/products/prod-1/summary", undefined, 200],
      [`/v1/admin/ai/reviews/${reviewIds[0]}/draft-reply`, undefined, 200],
    ] as const;
  }

  describe("Q&A and AI", () => {
    it.each(LAPSED)(
      "a %s tenant gets 402 on admin Q&A writes and AI generation, and still reads its queue",
      async (plan) => {
        const t = await h.tenantOn(plan);
        for (const [path, body] of await fixture(t)) {
          await expectUpgradeRequired(await h.admin("POST", path, t.id, body), {
            capability: "qaAndAi",
          });
        }
        expect((await h.admin("GET", "/v1/admin/qa/questions", t.id)).status).toBe(200);
      },
    );

    it("a scale tenant moderates, answers, summarizes and drafts", async () => {
      const t = await h.tenantOn("scale");
      for (const [path, body, status] of await fixture(t)) {
        expect([path, (await h.admin("POST", path, t.id, body)).status]).toEqual([path, status]);
      }
    });

    it("answers 404 to public questions and buyer answers while the plan lacks Q&A", async () => {
      const t = await h.tenantOn("starter");
      const ask = () =>
        h.app(
          new Request(`${APP}/v1/public/${t.publicKey}/products/prod-1/questions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ body: "Is the lid dishwasher safe?" }),
          }),
        );
      const published = await h.deps.qaAndAi.submitQuestion(t.id, {
        productId: "prod-1",
        body: "Does it fit a standard cup holder?",
      });
      await h.deps.qaAndAi.moderateQuestion(t.id, published.id, "published", lead);
      await h.deps.requests.recordOrderCreated(t.id, {
        orderId: "qa-order-1",
        customerId: "qa-buyer-1",
        displayName: "Pat",
        hasMarketingConsent: false,
        isTestOrder: false,
        items: [{ lineItemId: "li-1", productId: "prod-1", title: "Mug", imageUrl: null }],
      });
      const token = mintCollectionLinkToken(
        config.keyring,
        {
          tenantId: t.id,
          orderId: "qa-order-1",
          requestId: randomUUID(),
          boundIdentity: { customerId: "qa-buyer-1", emailHmac: null },
        },
        Math.floor(h.w.clock.now().getTime() / 1000),
      );
      const answer = () =>
        h.app(
          new Request(
            `${APP}/v1/collect/${encodeURIComponent(token)}/questions/${published.id}/answers`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ body: "Mine fits fine in a sedan cup holder." }),
            },
          ),
        );
      const publicQa = async () => {
        const res = await h.app(new Request(`${APP}/v1/public/${t.publicKey}/products/prod-1/qa`));
        expect(res.status).toBe(200);
        return (await res.json()) as { answers: unknown[] }[];
      };

      for (const refused of [await ask(), await answer()]) {
        expect(refused.status).toBe(404);
        expect(await refused.json()).toEqual({ error: "not_found" });
      }
      expect(await h.deps.qaAndAi.listAdminQuestions(t.id, { state: "pending" }, lead)).toEqual([]);
      expect(await publicQa()).toMatchObject([{ answers: [] }]);

      await h.setPlan(t.id, "growth");
      expect((await ask()).status).toBe(201);
      expect((await answer()).status).toBe(201);
      expect((await publicQa())[0]?.answers).toHaveLength(1);
    });

    it("omits the public AI summary while the plan lacks it and never refuses public reads", async () => {
      const t = await h.tenantOn("starter");
      for (const rating of [5, 4, 2]) await h.publishedReview(t.id, `pub-${rating}`, rating);
      await h.deps.qaAndAi.generateProductSummary(t.id, "prod-1", summarize, lead);
      const summaryPath = `${APP}/v1/public/${t.publicKey}/products/prod-1/summary-ai`;

      expect((await h.app(new Request(summaryPath))).status).toBe(404);
      for (const view of ["qa", "attributes"]) {
        const res = await h.app(
          new Request(`${APP}/v1/public/${t.publicKey}/products/prod-1/${view}`),
        );
        expect([view, res.status]).toEqual([view, 200]);
      }

      await h.setPlan(t.id, "growth");
      const shown = await h.app(new Request(summaryPath));
      expect(shown.status).toBe(200);
      expect(await shown.json()).toMatchObject({ modelId: "test-balanced-model" });
    });
  });

  describe("product groups", () => {
    it.each(LAPSED)(
      "a %s tenant cannot create a group or accept a share, and can still revoke one",
      async (plan) => {
        const t = await h.tenantOn(plan);
        const owner = await h.tenantOn("scale");
        await h.deps.productGroups.upsertGroup(owner.id, GROUP);
        const share = await h.deps.productGroups.grantShare(owner.id, {
          groupKey: GROUP.groupKey,
          targetTenantId: t.id,
          targetProductId: "their-mug",
        });
        const incoming = `/v1/admin/product-groups/incoming-shares/${share.id}`;

        await expectUpgradeRequired(
          await h.admin("POST", "/v1/admin/product-groups", t.id, GROUP),
          {
            capability: "productGroups",
          },
        );
        await expectUpgradeRequired(await h.admin("POST", `${incoming}/accept`, t.id), {
          capability: "productGroups",
        });
        expect((await h.admin("DELETE", incoming, t.id)).status).toBe(200);
        expect(await h.deps.productGroups.listGroups(t.id)).toEqual([]);
      },
    );

    it("a lapsed tenant cannot grow or share its group, and can still shrink and unshare it", async () => {
      const t = await h.tenantOn("scale");
      const target = await h.tenantOn("scale");
      const group = `/v1/admin/product-groups/${GROUP.groupKey}`;
      expect((await h.admin("POST", "/v1/admin/product-groups", t.id, GROUP)).status).toBe(200);
      const members = { members: [{ productId: "mug-blue" }] };
      expect((await h.admin("POST", `${group}/members`, t.id, members)).status).toBe(200);
      const shareBody = { targetTenantId: target.id, targetProductId: "their-mug" };
      const granted = await h.admin("POST", `${group}/shares`, t.id, shareBody);
      expect(granted.status).toBe(201);
      const { id: shareId } = (await granted.json()) as { id: string };

      await h.setPlan(t.id, "cancelled");
      const more = { members: [{ productId: "mug-red" }] };
      await expectUpgradeRequired(await h.admin("POST", `${group}/members`, t.id, more), {
        capability: "productGroups",
      });
      await expectUpgradeRequired(await h.admin("POST", `${group}/shares`, t.id, shareBody), {
        capability: "productGroups",
      });
      expect((await h.admin("DELETE", `${group}/members/mug-blue`, t.id)).status).toBe(200);
      expect((await h.admin("DELETE", `${group}/shares/${shareId}`, t.id)).status).toBe(200);
    });
  });

  async function installWithBlocks(t: Tenant, host: "shopify" | "commerce") {
    await withTenantTransaction(h.w.pool, t.id, (db) =>
      db.query(
        `insert into host_install (tenant_id, host, shop_domain, install_state, installed_at, updated_at)
         values ($1, $2, $3, 'installed', now(), now())`,
        [t.id, host, t.shopKey],
      ),
    );
    const exported = await h.deps.core.exportProfile(t.id);
    const profile = {
      ...exported.profile,
      checkoutCro: { blocks: [TRUST_GRID], experiments: [] },
    };
    const plan = await h.deps.core.planProfile(t.id, profile);
    await h.deps.core.applyProfile(t.id, profile, plan, lead);
  }

  function render(t: Tenant) {
    const ts = String(Math.floor(h.w.clock.now().getTime() / 1000));
    const body = JSON.stringify(cart());
    const secret = createHmac("sha256", checkoutSecret).update(t.id).digest("hex");
    return h.app(
      new Request(`${APP}/v1/checkout-blocks/render`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-archway-public-key": t.publicKey,
          "x-archway-timestamp": ts,
          "x-archway-signature": signCheckoutBlockPayload(body, secret, ts),
        },
        body,
      }),
    );
  }

  function shopifyRender(t: Tenant) {
    const nowSec = Math.floor(h.w.clock.now().getTime() / 1000);
    const token = signShopifySessionToken(
      { aud: "shopify-app-id", dest: t.shopKey, exp: nowSec + 120, iat: nowSec },
      shopifySecret,
    );
    return h.app(
      new Request(`${APP}/v1/checkout-blocks/shopify-render`, {
        method: "POST",
        headers: {
          origin: "https://extensions.shopifycdn.com",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(cart()),
      }),
    );
  }

  function commerceRender(t: Tenant) {
    const ts = String(Math.floor(h.w.clock.now().getTime() / 1000));
    const body = JSON.stringify({
      ...cart(),
      orgId: t.shopKey,
      clientId: commerceClientId,
      cartLines: [{ productId: "gid://shopify/Product/101", quantity: 1 }],
      subtotal: "34.99",
      countryCode: "US",
    });
    return h.app(
      new Request(`${APP}/v1/checkout-blocks/commerce-render`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-archway-client-id": commerceClientId,
          "x-archway-org-id": t.shopKey,
          "x-archway-timestamp": ts,
          "x-archway-signature": signCheckoutBlockPayload(body, commerceClientSecret, ts),
        },
        body,
      }),
    );
  }

  describe("checkout CRO", () => {
    it.each(LAPSED)(
      "a %s tenant gets each surface's empty contract until it upgrades",
      async (plan) => {
        const shop = await h.tenantOn(plan);
        const commerce = await h.tenantOn(plan, "commerce");
        await installWithBlocks(shop, "shopify");
        await installWithBlocks(commerce, "commerce");

        const empty = await render(shop);
        expect(empty.status).toBe(200);
        expect(await empty.json()).toEqual({ blocks: [], meta: { slot: SLOT, renderMs: 0 } });
        const shopifyEmpty = await shopifyRender(shop);
        expect(shopifyEmpty.status).toBe(200);
        expect(await shopifyEmpty.json()).toMatchObject({ blocks: [], cartAttributes: {} });
        expect((await commerceRender(commerce)).status).toBe(204);
        await expectUpgradeRequired(
          await h.admin("POST", "/v1/admin/experiments/rollup", shop.id),
          {
            capability: "checkoutCro",
          },
        );

        await h.setPlan(shop.id, "growth");
        await h.setPlan(commerce.id, "growth");
        const shown = (await (await render(shop)).json()) as { blocks: unknown[] };
        expect(shown.blocks).toHaveLength(1);
        const shopifyShown = (await (await shopifyRender(shop)).json()) as { blocks: unknown[] };
        expect(shopifyShown.blocks).toHaveLength(1);
        expect((await commerceRender(commerce)).status).toBe(200);
        expect((await h.admin("POST", "/v1/admin/experiments/rollup", shop.id)).status).toBe(200);
      },
    );
  });

  describe("syndication channels", () => {
    it("gates feed token rotation and target upsert by the plan's channels", async () => {
      const rotate = (tenantId: string, channel: string) =>
        h.admin("POST", `/v1/admin/feeds/${channel}/rotate`, tenantId);
      const targets = "/v1/admin/syndication/targets";

      const starter = await h.tenantOn("starter");
      await expectUpgradeRequired(await rotate(starter.id, "meta_commerce"), {
        capability: "syndicationChannels",
        channel: "meta_commerce",
      });
      expect((await rotate(starter.id, "google_v2_4")).status).toBe(200);
      await expectUpgradeRequired(await h.admin("PUT", targets, starter.id, TARGET), {
        capability: "syndicationChannels",
        channel: "retail_syndication",
      });

      const cancelled = await h.tenantOn("cancelled");
      await expectUpgradeRequired(await rotate(cancelled.id, "google_v2_4"), {
        capability: "syndicationChannels",
        channel: "google_v2_4",
      });

      const scale = await h.tenantOn("scale");
      expect((await rotate(scale.id, "meta_commerce")).status).toBe(200);
      expect((await h.admin("PUT", targets, scale.id, TARGET)).status).toBe(200);
    });

    it("stops a lapsed tenant's manual snapshot but still lets it disable the target", async () => {
      const t = await h.tenantOn("scale");
      await h.publishedReview(t.id, `snap-${t.id}`);
      const put = await h.admin("PUT", "/v1/admin/syndication/targets", t.id, TARGET);
      const { target } = (await put.json()) as { target: { id: string; updatedAt: string } };

      await h.setPlan(t.id, "cancelled");
      for (const targetId of [target.id, target.id.toUpperCase()]) {
        await expectUpgradeRequired(
          await h.admin("POST", "/v1/admin/syndication/deliveries", t.id, {
            targetId,
            batchKey: "2026-12-18",
          }),
          { capability: "syndicationChannels", channel: "retail_syndication" },
        );
      }
      const disabled = await h.admin(
        "POST",
        `/v1/admin/syndication/targets/${target.id}/disable`,
        t.id,
        { expectedUpdatedAt: target.updatedAt },
      );
      expect(disabled.status).toBe(200);
      expect(await h.deps.retailSyndicationDelivery.listDeliveries(t.id)).toEqual([]);
    });
  });
});

type Resources = Record<string, unknown>;
const GROUPS = {
  product_review_groups: [
    {
      group_key: "mug-family",
      scope: "sku_family",
      title: "Ceramic Mug Colorways",
      members: [{ product_id: "mug-clay", role: "primary" }],
    },
  ],
};
const webhookSection = (enabled: boolean) => ({
  outbound_webhooks: [
    {
      key: "crm-events",
      url: "https://hooks.example.com/reviews",
      topics: ["review.published"],
      enabled,
      signing_secret_ref: { $secretRef: "env:CRM_WEBHOOK_SECRET" },
    },
  ],
});
const targetSection = (enabled: boolean) => ({
  retail_syndication_targets: [
    {
      partner: "walmart",
      channel: "retail_syndication",
      transport: "https_push",
      endpoint_url: "https://walmart.example.com/reviews",
      partner_account_id: null,
      auth_header_name: "x-api-key",
      auth_secret_ref: null,
      enabled,
    },
  ],
});
const croSection = (enabled: boolean) => ({
  checkout_cro: { blocks: [{ ...TRUST_GRID, enabled }], experiments: [] },
});
const experiments = (status: string, winnerVariantKey: string | null) => ({
  checkout_cro: { blocks: [], experiments: [{ ...EXPERIMENT, status, winnerVariantKey }] },
});
const EVERYTHING = {
  ...GROUPS,
  ...webhookSection(true),
  ...targetSection(true),
  ...croSection(true),
};

const doc = (resources: Resources) => ({
  schema: "archway.reviews.config.v1",
  schema_version: "1",
  resources,
});

describe("PR33 Config-as-Code v1 live apply checks billing", () => {
  const h = harness();

  async function applyBody(tenantId: string, resources: Resources, prune = false) {
    const plan = await h.deps.configV1.diffConfigV1(tenantId, doc(resources), {
      actor: lead,
      prune,
    });
    return {
      config: doc(resources),
      prune,
      expected_revision: plan.base_revision,
      plan_hash: plan.plan_hash,
    };
  }

  async function apply(
    tenantId: string,
    resources: Resources,
    options: {
      prune?: boolean;
      authorizeDestructive?: boolean;
      handler?: (request: Request) => Promise<Response>;
    } = {},
  ) {
    return h.admin(
      "POST",
      "/v1/config/apply",
      tenantId,
      {
        ...(await applyBody(tenantId, resources, options.prune)),
        ...(options.authorizeDestructive ? { authorize_destructive: true } : {}),
        dry_run: false,
      },
      options.handler,
    );
  }

  async function gatedResources(tenantId: string) {
    const { resources } = (await h.deps.configV1.exportConfigV1(tenantId, lead)).config;
    return {
      product_review_groups: resources.product_review_groups,
      outbound_webhooks: resources.outbound_webhooks,
      retail_syndication_targets: resources.retail_syndication_targets,
      checkout_cro: resources.checkout_cro,
    };
  }

  it.each([
    ["product_review_groups", GROUPS, { capability: "productGroups" }],
    ["outbound_webhooks", webhookSection(true), { capability: "outboundWebhooks" }],
    ["a disabled outbound webhook", webhookSection(false), { capability: "outboundWebhooks" }],
    [
      "retail_syndication_targets",
      targetSection(true),
      { capability: "syndicationChannels", channel: "retail_syndication" },
    ],
    ["checkout_cro blocks", croSection(true), { capability: "checkoutCro" }],
  ])("refuses a starter tenant adding %s with 402 and still previews it", async (_n, res, body) => {
    const t = await h.tenantOn("starter");
    const before = await h.deps.configV1.exportConfigV1(t.id, lead);

    const refused = await apply(t.id, res);
    expect(refused.status).toBe(402);
    expect(await refused.json()).toEqual({ error: "plan_upgrade_required", ...body });
    expect((await h.deps.configV1.exportConfigV1(t.id, lead)).revision).toBe(before.revision);

    const preview = await h.admin("POST", "/v1/config/apply", t.id, {
      ...(await applyBody(t.id, res)),
      dry_run: true,
    });
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ dry_run: true, applied: false });
  });

  it("refuses a mixed apply whole when one section is outside the plan", async () => {
    const t = await h.tenantOn("growth");
    const before = await gatedResources(t.id);

    const refused = await apply(t.id, EVERYTHING);
    expect(refused.status).toBe(402);
    expect(await refused.json()).toEqual({
      error: "plan_upgrade_required",
      capability: "syndicationChannels",
      channel: "retail_syndication",
    });
    expect(await gatedResources(t.id)).toEqual(before);
    expect(await h.deps.productGroups.listGroups(t.id)).toEqual([]);
    expect(await h.deps.outboundWebhooks.listEndpoints(t.id, lead)).toEqual([]);
    expect(await h.deps.retailSyndicationDelivery.listTargets(t.id)).toEqual([]);

    const allowed = await apply(t.id, { ...GROUPS, ...webhookSection(true), ...croSection(true) });
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject({ dry_run: false, applied: true });
    expect(await h.deps.productGroups.listGroups(t.id)).toHaveLength(1);
  });

  it("lets a cancelled tenant re-apply, disable and prune, and refuses re-enabling", async () => {
    const t = await h.tenantOn("scale");
    expect((await apply(t.id, EVERYTHING)).status).toBe(200);
    await h.setPlan(t.id, "cancelled");

    const noop = await apply(t.id, EVERYTHING);
    expect(noop.status).toBe(200);

    const disabled = { ...webhookSection(false), ...targetSection(false), ...croSection(false) };
    expect((await apply(t.id, disabled)).status).toBe(200);
    expect(await gatedResources(t.id)).toMatchObject({
      outbound_webhooks: [{ key: "crm-events", enabled: false }],
      retail_syndication_targets: [{ partner: "walmart", enabled: false }],
      checkout_cro: { blocks: [{ enabled: false }] },
    });

    for (const [resources, capability] of [
      [webhookSection(true), "outboundWebhooks"],
      [targetSection(true), "syndicationChannels"],
      [croSection(true), "checkoutCro"],
      [
        { product_review_groups: [{ ...GROUPS.product_review_groups[0], title: "Mugs" }] },
        "productGroups",
      ],
    ] as const) {
      const refused = await apply(t.id, resources);
      expect(refused.status).toBe(402);
      expect(await refused.json()).toMatchObject({ error: "plan_upgrade_required", capability });
    }

    const unconfirmedPrune = await apply(
      t.id,
      {
        product_review_groups: [],
        outbound_webhooks: [],
        retail_syndication_targets: [],
        checkout_cro: { blocks: [], experiments: [] },
      },
      { prune: true },
    );
    expect(unconfirmedPrune.status).toBe(403);
    expect(await unconfirmedPrune.json()).toMatchObject({
      error: { code: "DESTRUCTIVE_NOT_AUTHORIZED" },
    });

    const pruned = await apply(
      t.id,
      {
        product_review_groups: [],
        outbound_webhooks: [],
        retail_syndication_targets: [],
        checkout_cro: { blocks: [], experiments: [] },
      },
      { prune: true, authorizeDestructive: true },
    );
    expect(pruned.status).toBe(200);
    expect(await gatedResources(t.id)).toEqual({
      product_review_groups: [],
      outbound_webhooks: [],
      retail_syndication_targets: [],
      checkout_cro: { blocks: [], experiments: [] },
    });
  });

  it("checks the plan on the apply transaction's own connection", async () => {
    const t = await h.tenantOn("growth");
    const pool = new pg.Pool({ ...h.w.pool.options, max: 1 });
    try {
      const single = composeReviewsApp(pool, config, h.w.clock);
      const body = await applyBody(t.id, GROUPS);
      const connect = vi.spyOn(pool, "connect");
      const receipt = await single.configV1.applyConfigV1(t.id, lead, body.config, {
        dryRun: false,
        expectedRevision: body.expected_revision,
        planHash: body.plan_hash,
      });
      expect(receipt.applied).toBe(true);
      expect(connect).toHaveBeenCalledTimes(1);
      connect.mockRestore();

      const refused = await apply(t.id, EVERYTHING, { handler: createReviewsAppHandler(single) });
      expect(refused.status).toBe(402);
      expect(await refused.json()).toEqual({
        error: "plan_upgrade_required",
        capability: "syndicationChannels",
        channel: "retail_syndication",
      });
      expect(await h.deps.retailSyndicationDelivery.listTargets(t.id)).toEqual([]);
    } finally {
      await pool.end();
    }
  });

  it("holds a billing downgrade back until a live apply that checked the plan commits", async () => {
    const t = await h.tenantOn("scale");
    let downgrade: Promise<unknown> | undefined;
    let downgraded = false;
    const guarded = composeReviewsApp(h.w.pool, config, h.w.clock);
    const configV1 = createReviewsConfigService({
      pool: h.w.pool,
      clock: h.w.clock,
      keyring: config.keyring,
      getEntitlements: (tenantId, db) => guarded.billing.entitlementsInTx(db, tenantId),
      beforeCommit: async () => {
        downgrade = guarded.billing
          .recordSubscriptionUpdate(t.id, { planTier: "scale", status: "cancelled" })
          .then(() => (downgraded = true));
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(downgraded).toBe(false);
      },
    });
    const body = await applyBody(t.id, GROUPS);
    const receipt = await configV1.applyConfigV1(t.id, lead, body.config, {
      dryRun: false,
      expectedRevision: body.expected_revision,
      planHash: body.plan_hash,
    });
    expect(receipt.applied).toBe(true);
    await downgrade;
    expect(downgraded).toBe(true);
    expect((await h.deps.billing.getSubscription(t.id)).entitlements.active).toBe(false);
  });

  it("lets a cancelled tenant remove a group member and refuses adding one or editing the group", async () => {
    const t = await h.tenantOn("scale");
    const [group] = GROUPS.product_review_groups;
    const variant = { product_id: "mug-sage", role: "member" };
    const two = { ...group, members: [...(group?.members ?? []), variant] };
    expect((await apply(t.id, { product_review_groups: [two] })).status).toBe(200);
    await h.setPlan(t.id, "cancelled");

    for (const changed of [
      { ...two, members: [...two.members, { product_id: "mug-rust", role: "member" }] },
      { ...two, title: "Mugs" },
      { ...two, members: [{ product_id: "mug-clay", role: "member" }] },
      { ...two, members: [{ product_id: "mug-rust", role: "primary" }] },
    ]) {
      const refused = await apply(t.id, { product_review_groups: [changed] });
      expect(refused.status).toBe(402);
      expect(await refused.json()).toEqual({
        error: "plan_upgrade_required",
        capability: "productGroups",
      });
    }

    expect((await apply(t.id, GROUPS)).status).toBe(200);
    expect((await gatedResources(t.id)).product_review_groups).toEqual(
      GROUPS.product_review_groups,
    );
  });

  it("refuses a cancelled tenant concluding an experiment with a winner", async () => {
    const t = await h.tenantOn("scale");
    expect(WINNER).not.toBeNull();
    expect((await apply(t.id, experiments("draft", null))).status).toBe(200);
    await h.setPlan(t.id, "cancelled");

    for (const resources of [experiments("concluded", WINNER), experiments("running", null)]) {
      const refused = await apply(t.id, resources);
      expect(refused.status).toBe(402);
      expect(await refused.json()).toEqual({
        error: "plan_upgrade_required",
        capability: "checkoutCro",
      });
    }
    expect((await apply(t.id, experiments("paused", null))).status).toBe(200);

    await h.setPlan(t.id, "scale");
    expect((await apply(t.id, experiments("concluded", WINNER))).status).toBe(200);
    await h.setPlan(t.id, "cancelled");
    expect((await apply(t.id, experiments("concluded", WINNER))).status).toBe(200);
    expect((await apply(t.id, experiments("paused", null))).status).toBe(200);
  });
});

describe("PR33 plan downgrade stops existing feeds and queued snapshots", () => {
  const h = harness();
  const POWERREVIEWS = {
    partner: "powerreviews",
    channel: "retail_syndication",
    transport: "https_push",
    endpointUrl: "https://powerreviews.example.com/ingest",
  };
  const sentKeys = () => h.partnerRequests.map((r) => r.headers["x-archway-batch-key"]);

  it("answers 404 on a public feed whose channel the plan no longer includes", async () => {
    const t = await h.tenantOn("scale");
    await h.publishedReview(t.id, "feed-1");
    const rotated = async (channel: string) => {
      const res = await h.admin("POST", `/v1/admin/feeds/${channel}/rotate`, t.id);
      return ((await res.json()) as { path: string }).path;
    };
    const metaPath = await rotated("meta_commerce");
    const googlePath = await rotated("google_v2_4");
    const legacyGooglePath = `/v1/feeds/google/${(await h.deps.feed.rotateToken(t.id)).token}`;
    const statuses = async () =>
      Promise.all(
        [metaPath, googlePath, legacyGooglePath].map(
          async (path) => (await h.app(new Request(APP + path))).status,
        ),
      );
    expect(await statuses()).toEqual([200, 200, 200]);

    await h.deps.billing.recordSubscriptionUpdate(t.id, { planTier: "starter", status: "active" });
    expect(await statuses()).toEqual([404, 200, 200]);

    await h.setPlan(t.id, "cancelled");
    expect(await statuses()).toEqual([404, 404, 404]);
    const refused = await h.app(new Request(APP + googlePath));
    expect(await refused.text()).toBe("Not Found");

    await h.setPlan(t.id, "scale");
    expect(await statuses()).toEqual([200, 200, 200]);
  });

  it("holds queued snapshots unsent while removals, PowerReviews snapshots included, go out", async () => {
    const t = await h.tenantOn("scale");
    const erased = await h.publishedReview(t.id, "hold-1");
    await h.publishedReview(t.id, "hold-2");
    const delivery = h.deps.retailSyndicationDelivery;
    const walmart = await delivery.upsertTarget(t.id, TARGET);
    await delivery.upsertTarget(t.id, POWERREVIEWS);
    const queued = await delivery.enqueueDelivery(t.id, walmart.id, { batchKey: "nightly-1" });
    const snapshot = async () =>
      (await delivery.listDeliveries(t.id)).find((d) => d.id === queued.deliveryId);

    await h.setPlan(t.id, "cancelled");
    await expect(
      delivery.enqueueDelivery(t.id, walmart.id, { batchKey: "nightly-2" }),
    ).rejects.toMatchObject({
      code: "plan_upgrade_required",
      detail: { capability: "syndicationChannels", channel: "retail_syndication" },
    });

    const runner = createReviewsWorkerRunner({
      ...h.deps,
      ratingSync: { drainOutbox: async () => 0 },
    });
    h.partnerRequests.length = 0;
    await runner.runTick();
    await runner.runTick();
    expect(sentKeys()).toEqual([]);
    expect(await snapshot()).toMatchObject({ status: "pending", attempts: 0, lastError: null });

    await h.deps.core.eraseReview(t.id, erased);
    await runner.runTick();
    expect(sentKeys()).toEqual([`removal#erase:${erased}`, `removal#erase:${erased}`]);
    expect(h.partnerRequests.map((r) => new URL(r.url).hostname).toSorted()).toEqual([
      "powerreviews.example.com",
      "walmart.example.com",
    ]);
    expect(await snapshot()).toMatchObject({ status: "pending", attempts: 0 });

    await h.setPlan(t.id, "scale");
    await runner.runTick();
    await runner.stop();
    expect(sentKeys().at(-1)).toBe("nightly-1");
    expect(await snapshot()).toMatchObject({ status: "delivered" });
  });
});

describe("PR33 GDPR syndication removals ignore billing", () => {
  const h = harness();

  it("sends a cancelled tenant's erasure removal and requeues a dead-lettered one", async () => {
    const t = await h.tenantOn("scale");
    const first = await h.publishedReview(t.id, "gdpr-1");
    const second = await h.publishedReview(t.id, "gdpr-2");
    const targets = "/v1/admin/syndication/targets";
    const put = await h.admin("PUT", targets, t.id, TARGET);
    expect(put.status).toBe(200);
    const { target } = (await put.json()) as { target: { id: string; updatedAt: string } };

    await h.setPlan(t.id, "cancelled");
    expect((await h.deps.billing.getSubscription(t.id)).entitlements.active).toBe(false);
    expect((await h.admin("PUT", targets, t.id, TARGET)).status).toBe(402);

    const runner = createReviewsWorkerRunner({
      ...h.deps,
      ratingSync: { drainOutbox: async () => 0 },
    });
    const sentKeys = () => h.partnerRequests.map((r) => r.headers["x-archway-batch-key"]);

    await h.deps.core.eraseReview(t.id, first);
    await runner.runTick();
    expect(sentKeys()).toEqual([`removal#erase:${first}`]);

    await h.deps.core.eraseReview(t.id, second);
    const disabled = await h.admin("POST", `${targets}/${target.id}/disable`, t.id, {
      expectedUpdatedAt: target.updatedAt,
    });
    expect(disabled.status).toBe(200);
    await runner.runTick();
    const [deadLetter, ...others] = await h.deps.retailSyndicationDelivery.listDeliveries(t.id, {
      status: "dead_letter",
    });
    expect(others).toEqual([]);
    expect(deadLetter?.batchKey).toBe(`erase:${second}`);
    expect(sentKeys()).toEqual([`removal#erase:${first}`]);

    expect(
      await h.deps.retailSyndicationDelivery.requeueDeadLetterRemoval(t.id, deadLetter?.id ?? "", {
        enableTargetForRemoval: true,
      }),
    ).toBe(true);
    await runner.runTick();
    await runner.stop();
    expect(sentKeys()).toEqual([`removal#erase:${first}`, `removal#erase:${second}`]);
  });

  it("sends and requeues removals while the billing lookup fails, and holds snapshots", async () => {
    const t = await h.tenantOn("scale");
    const first = await h.publishedReview(t.id, "outage-1");
    const second = await h.publishedReview(t.id, "outage-2");
    await h.publishedReview(t.id, "outage-3");
    const healthy = h.deps.retailSyndicationDelivery;
    const walmart = await healthy.upsertTarget(t.id, TARGET);
    await healthy.upsertTarget(t.id, {
      partner: "powerreviews",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://powerreviews.example.com/ingest",
    });
    const queued = await healthy.enqueueDelivery(t.id, walmart.id, { batchKey: "nightly-1" });
    const snapshot = async () =>
      (await healthy.listDeliveries(t.id)).find((d) => d.id === queued.deliveryId);

    const lookupErrors: unknown[] = [];
    const outage = createRetailSyndicationDeliveryService({
      pool: h.w.pool,
      clock: h.w.clock,
      keyring: config.keyring,
      syndicationFeed: h.deps.syndicationFeed,
      resolveHostIps: async () => [PUBLIC_IP],
      transportImpl: async (request) => {
        h.partnerRequests.push(request);
        return { status: 200 };
      },
      getEntitlements: async () => {
        throw new Error("billing_unavailable");
      },
      onEntitlementsError: (error) => lookupErrors.push(error),
    });
    const sent = () =>
      h.partnerRequests
        .map((r) => `${new URL(r.url).hostname} ${r.headers["x-archway-batch-key"]}`)
        .toSorted();
    h.partnerRequests.length = 0;

    expect(await outage.dispatchDueDeliveries(t.id)).toMatchObject({ claimed: 0 });
    expect(lookupErrors).toEqual([new Error("billing_unavailable")]);

    await h.deps.core.eraseReview(t.id, first);
    expect(await outage.dispatchDueDeliveries(t.id)).toMatchObject({ claimed: 2, delivered: 2 });
    expect(sent()).toEqual([
      `powerreviews.example.com removal#erase:${first}`,
      `walmart.example.com removal#erase:${first}`,
    ]);

    await h.deps.core.eraseReview(t.id, second);
    await healthy.disableTarget(t.id, walmart.id, { expectedUpdatedAt: walmart.updatedAt });
    expect(await outage.dispatchDueDeliveries(t.id)).toMatchObject({ deadLettered: 1 });
    const [deadLetter] = await healthy.listDeliveries(t.id, { status: "dead_letter" });
    expect(deadLetter?.batchKey).toBe(`erase:${second}`);
    expect(
      await outage.requeueDeadLetterRemoval(t.id, deadLetter?.id ?? "", {
        enableTargetForRemoval: true,
      }),
    ).toBe(true);
    expect(await outage.dispatchDueDeliveries(t.id)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(sent()).toEqual(
      [
        `powerreviews.example.com removal#erase:${first}`,
        `powerreviews.example.com removal#erase:${second}`,
        `walmart.example.com removal#erase:${first}`,
        `walmart.example.com removal#erase:${second}`,
      ].toSorted(),
    );
    expect(await outage.dispatchDueDeliveries(t.id)).toMatchObject({ claimed: 0 });
    expect(await snapshot()).toMatchObject({ status: "pending", attempts: 0, lastError: null });

    expect(await healthy.dispatchDueDeliveries(t.id)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(sent()).toContain("walmart.example.com nightly-1");
    expect(await snapshot()).toMatchObject({ status: "delivered" });
  });
});

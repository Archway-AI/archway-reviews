import { randomSecret } from "@archwayai/host-kit/testing";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import type { SubscriptionStatus } from "../../src/domain/billing.ts";
import { signCheckoutBlockPayload } from "../../src/domain/checkout-cro.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { signShopifySessionToken } from "../../src/domain/shopify-session-token.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import type { SummarizeProvider } from "../../src/service/qa-and-ai.ts";
import type { SyndicationHttpRequest } from "../../src/service/retail-syndication-delivery.ts";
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
const TRUST_GRID = (
  JSON.parse(
    readFileSync(
      new URL("../../examples/magic-story-pilot.reviews-profile.json", import.meta.url),
      "utf8",
    ),
  ) as { checkoutCro: { blocks: { id: string }[] } }
).checkoutCro.blocks.find((block) => block.id === "pilot-trust-highlights");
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

  function admin(method: string, path: string, tenantId: string, body?: unknown) {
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
    return app(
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
      "a %s tenant keeps the handshake but gets plan_upgrade_required on tools/call",
      async (plan) => {
        const t = await h.tenantOn(plan);
        expect((await rpc(t.id, "initialize", {})).result).toMatchObject({
          serverInfo: { name: "archway-reviews" },
        });
        expect((await rpc(t.id, "tools/list", {})).result).toMatchObject({
          tools: expect.arrayContaining([
            expect.objectContaining({ name: "reviews_moderation_queue" }),
          ]),
        });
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
    const asked = await h.app(
      new Request(`${APP}/v1/public/${t.publicKey}/products/prod-1/questions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body: "Does it fit a standard cup holder?" }),
      }),
    );
    expect(asked.status).toBe(201);
    const { id: questionId } = (await asked.json()) as { id: string };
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

    it("omits the public AI summary while the plan lacks it and never refuses public reads", async () => {
      const t = await h.tenantOn("starter");
      for (const rating of [5, 4, 2]) await h.publishedReview(t.id, `pub-${rating}`, rating);
      await h.deps.qaAndAi.generateProductSummary(t.id, "prod-1", summarize);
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
      const { target } = (await put.json()) as { target: { id: string } };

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
        {},
      );
      expect(disabled.status).toBe(200);
      expect(await h.deps.retailSyndicationDelivery.listDeliveries(t.id)).toEqual([]);
    });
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
    const { target } = (await put.json()) as { target: { id: string } };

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
    const disabled = await h.admin("POST", `${targets}/${target.id}/disable`, t.id, {});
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
});

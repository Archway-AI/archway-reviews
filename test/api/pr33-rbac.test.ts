import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createMemoryCouponProvider } from "../../src/service/incentives.ts";
import { createMemoryBillingProvider } from "../../src/service/webhooks-and-billing.ts";
import { createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const PUBLIC_IP = "93.184.216.34";
const adminSecret = randomSecret();
const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: APP,
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
  ADMIN_HMAC_SECRET: adminSecret,
});

const JUDGEME_CSV = [
  "id,product_id,product_handle,rating,title,body,reviewer_name,review_date,status",
  "rb-1,101,mug,5,Great,Keeps tea warm all day,Ana,2026-11-01T10:00:00Z,published",
  "rb-2,101,mug,2,Meh,Lid wobbles a bit,Ben,2026-11-02T10:00:00Z,published",
].join("\n");
const PROGRAM = {
  enabled: true,
  rewardType: "percentage_off",
  rewardValue: 10,
  codePrefix: "THANKS",
  expiresInDays: 30,
  requireMedia: false,
  disclosureText: renderStructuredIncentiveDisclosure({
    rewardType: "percentage_off",
    rewardValue: 10,
    requireMedia: false,
    presetId: "standard",
  }),
};
const TARGET = {
  partner: "walmart",
  channel: "retail_syndication",
  transport: "https_push",
  endpointUrl: "https://walmart.example.com/reviews",
};
const GROUP = { groupKey: "mugs", scope: "sku_family", title: "Mugs" };

type Role = "lead" | "moderator";
type Call = { readonly path: string; readonly body?: unknown };

describe("PR33 lead-only RBAC on privileged tenant mutations over PostgreSQL", () => {
  let w: World;
  let deps: ReturnType<typeof composeReviewsApp>;
  let app: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    w = await createWorld();
    deps = composeReviewsApp(w.pool, config, w.clock, {
      billingProvider: createMemoryBillingProvider(),
      // Enabling a coupon program needs a provider that can create its coupons.
      couponProvider: createMemoryCouponProvider(),
      resolveShopSession: async () => ({
        graphqlEndpoint: "https://rbac-shop.myshopify.com/admin/api/{version}/graphql.json",
        accessToken: "shpat_rbac_fixture",
      }),
      outboundWebhookResolveHostIps: async () => [PUBLIC_IP],
      retailSyndicationResolveHostIps: async () => [PUBLIC_IP],
      retailSyndicationTransport: async () => ({ status: 200 }),
    });
    app = createReviewsAppHandler(deps);
  });

  afterAll(async () => {
    await w?.close();
  });

  function admin(
    method: string,
    path: string,
    tenantId: string,
    role: Role,
    body?: unknown,
  ): Promise<Response> {
    const raw = body === undefined ? "" : JSON.stringify(body);
    const timestamp = Math.floor(w.clock.now().getTime() / 1000);
    const actorId = `person-${role}`;
    const signature = signAdminS2SRequest({
      secret: adminSecret,
      timestamp,
      method,
      pathnameAndQuery: path,
      rawBody: raw,
      tenantId,
      actorId,
      actorKind: "person",
      role,
    });
    return app(
      new Request(APP + path, {
        method,
        headers: {
          "content-type": "application/json",
          "x-archway-timestamp": String(timestamp),
          "x-archway-tenant": tenantId,
          "x-archway-actor": actorId,
          "x-archway-actor-kind": "person",
          "x-archway-role": role,
          "x-archway-admin-signature": signature,
        },
        ...(raw ? { body: raw } : {}),
      }),
    );
  }

  async function rpc(tenantId: string, role: Role, name: string, args: Record<string, unknown>) {
    const res = await admin("POST", "/v1/mcp", tenantId, role, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
  }

  async function tenant() {
    const created = await deps.core.createTenant({
      host: "shopify",
      shopKey: `rbac-${randomUUID()}.myshopify.com`,
    });
    await deps.billing.recordSubscriptionUpdate(created.id, {
      planTier: "scale",
      status: "active",
    });
    return created;
  }

  async function groupWithShare(ownerId: string, targetId: string) {
    await deps.productGroups.upsertGroup(ownerId, GROUP);
    return deps.productGroups.grantShare(ownerId, {
      groupKey: GROUP.groupKey,
      targetTenantId: targetId,
      targetProductId: "their-mug",
    });
  }

  async function profileApplyArgs(tenantId: string) {
    const exported = await deps.core.exportProfile(tenantId);
    const plan = await deps.core.planProfile(tenantId, exported.profile);
    return {
      proposal: exported.profile,
      expectedVersion: exported.version,
      planHash: plan.planHash,
    };
  }

  async function publishedReview(tenantId: string, tag: string) {
    const { reviewId } = await deps.core.submitReview(
      tenantId,
      reviewInput({
        author: { customerId: `cust-${tag}`, displayName: `Buyer ${tag}` },
        order: { orderId: `order-${tag}`, lineItemId: `li-${tag}` },
      }),
    );
    await deps.core.decide(tenantId, reviewId, { action: "publish", revision: 1 }, lead, tag);
    return reviewId;
  }

  const ROUTES: readonly {
    readonly route: string;
    readonly method: string;
    readonly leadStatus: number;
    readonly setup: (tenantId: string) => Promise<Call>;
  }[] = [
    {
      route: "POST /v1/admin/billing/subscribe",
      method: "POST",
      leadStatus: 201,
      setup: async () => ({
        path: "/v1/admin/billing/subscribe",
        body: { planTier: "growth", returnUrl: `${APP}/admin/billing/return` },
      }),
    },
    {
      route: "POST /v1/admin/outbound-webhooks",
      method: "POST",
      leadStatus: 201,
      setup: async () => ({
        path: "/v1/admin/outbound-webhooks",
        body: { url: "https://hooks.merchant.example/reviews", topics: ["review.published"] },
      }),
    },
    {
      route: "DELETE /v1/admin/outbound-webhooks/:id",
      method: "DELETE",
      leadStatus: 200,
      setup: async (tenantId) => {
        const created = await deps.outboundWebhooks.createEndpoint(
          tenantId,
          { url: "https://hooks.merchant.example/reviews", topics: ["review.published"] },
          lead,
        );
        return { path: `/v1/admin/outbound-webhooks/${created.endpoint.id}` };
      },
    },
    {
      route: "POST /v1/admin/profile/apply",
      method: "POST",
      leadStatus: 200,
      setup: async (tenantId) => ({
        path: "/v1/admin/profile/apply",
        body: await profileApplyArgs(tenantId),
      }),
    },
    {
      route: "PUT /v1/admin/syndication/targets",
      method: "PUT",
      leadStatus: 200,
      setup: async () => ({ path: "/v1/admin/syndication/targets", body: TARGET }),
    },
    {
      route: "POST /v1/admin/syndication/targets/:id/disable",
      method: "POST",
      leadStatus: 200,
      setup: async (tenantId) => {
        const target = await deps.retailSyndicationDelivery.upsertTarget(tenantId, TARGET);
        return {
          path: `/v1/admin/syndication/targets/${target.id}/disable`,
          body: { expectedUpdatedAt: target.updatedAt.toISOString() },
        };
      },
    },
    {
      route: "PUT /v1/admin/incentives/program",
      method: "PUT",
      leadStatus: 200,
      setup: async () => ({ path: "/v1/admin/incentives/program", body: PROGRAM }),
    },
    {
      route: "POST /v1/admin/feeds/:channel/rotate",
      method: "POST",
      leadStatus: 200,
      setup: async () => ({ path: "/v1/admin/feeds/google_v2_4/rotate" }),
    },
    {
      route: "POST /v1/admin/imports",
      method: "POST",
      leadStatus: 200,
      setup: async () => ({
        path: "/v1/admin/imports",
        body: { format: "judgeme", payload: JUDGEME_CSV },
      }),
    },
    {
      route: "POST /v1/admin/shop-app/ingest",
      method: "POST",
      leadStatus: 200,
      setup: async () => ({
        path: "/v1/admin/shop-app/ingest",
        body: {
          reviews: [
            {
              id: "sa-rbac-1",
              productId: "gid://shopify/Product/123456",
              rating: 4,
              body: "Solid mug, keeps tea warm.",
              createdAt: "2026-11-20T10:00:00.000Z",
              verifiedPurchase: false,
            },
          ],
        },
      }),
    },
    {
      route: "POST /v1/admin/product-groups",
      method: "POST",
      leadStatus: 200,
      setup: async () => ({ path: "/v1/admin/product-groups", body: GROUP }),
    },
    {
      route: "POST /v1/admin/product-groups/:groupId/members",
      method: "POST",
      leadStatus: 200,
      setup: async (tenantId) => {
        await deps.productGroups.upsertGroup(tenantId, GROUP);
        return {
          path: `/v1/admin/product-groups/${GROUP.groupKey}/members`,
          body: { members: [{ productId: "mug-blue" }] },
        };
      },
    },
    {
      route: "DELETE /v1/admin/product-groups/:groupId/members/:productId",
      method: "DELETE",
      leadStatus: 200,
      setup: async (tenantId) => {
        await deps.productGroups.upsertGroup(tenantId, GROUP);
        await deps.productGroups.addMembers(tenantId, GROUP.groupKey, [{ productId: "mug-blue" }]);
        return { path: `/v1/admin/product-groups/${GROUP.groupKey}/members/mug-blue` };
      },
    },
    {
      route: "POST /v1/admin/product-groups/:groupId/shares",
      method: "POST",
      leadStatus: 201,
      setup: async (tenantId) => {
        await deps.productGroups.upsertGroup(tenantId, GROUP);
        const target = await tenant();
        return {
          path: `/v1/admin/product-groups/${GROUP.groupKey}/shares`,
          body: { targetTenantId: target.id, targetProductId: "their-mug" },
        };
      },
    },
    {
      route: "DELETE /v1/admin/product-groups/:groupId/shares/:shareId",
      method: "DELETE",
      leadStatus: 200,
      setup: async (tenantId) => {
        const share = await groupWithShare(tenantId, (await tenant()).id);
        return { path: `/v1/admin/product-groups/${GROUP.groupKey}/shares/${share.id}` };
      },
    },
    {
      route: "POST /v1/admin/product-groups/incoming-shares/:shareId/accept",
      method: "POST",
      leadStatus: 200,
      setup: async (tenantId) => {
        const share = await groupWithShare((await tenant()).id, tenantId);
        return { path: `/v1/admin/product-groups/incoming-shares/${share.id}/accept` };
      },
    },
    {
      route: "DELETE /v1/admin/product-groups/incoming-shares/:shareId",
      method: "DELETE",
      leadStatus: 200,
      setup: async (tenantId) => {
        const share = await groupWithShare((await tenant()).id, tenantId);
        return { path: `/v1/admin/product-groups/incoming-shares/${share.id}` };
      },
    },
  ];

  it.each(ROUTES)(
    "$route answers 403 actor_not_allowed to a moderator and succeeds for a lead",
    async ({ method, leadStatus, setup }) => {
      const { id } = await tenant();
      const { path, body } = await setup(id);

      const refused = await admin(method, path, id, "moderator", body);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ error: "actor_not_allowed" });

      expect((await admin(method, path, id, "lead", body)).status).toBe(leadStatus);
    },
  );

  it("keeps the read routes beside the lead-only writes open to a moderator", async () => {
    const { id } = await tenant();
    for (const path of [
      "/v1/admin/billing/subscription",
      "/v1/admin/outbound-webhooks",
      "/v1/admin/syndication/targets",
      "/v1/admin/incentives/program",
      "/v1/admin/product-groups",
      "/v1/admin/product-groups/incoming-shares",
      "/v1/admin/profile",
    ]) {
      expect([path, (await admin("GET", path, id, "moderator")).status]).toEqual([path, 200]);
    }
  });

  const MCP_TOOLS: readonly {
    readonly tool: string;
    readonly setup: (tenantId: string) => Promise<Record<string, unknown>>;
  }[] = [
    { tool: "reviews_profile_apply", setup: profileApplyArgs },
    {
      tool: "reviews_import_csv",
      setup: async () => ({ format: "judgeme", payload: JUDGEME_CSV }),
    },
    {
      tool: "reviews_import_batch",
      setup: async () => ({ format: "judgeme", payload: JUDGEME_CSV }),
    },
    { tool: "reviews_product_group_upsert", setup: async () => GROUP },
    { tool: "reviews_syndication_token_rotate", setup: async () => ({ channel: "google_v2_4" }) },
    { tool: "reviews_incentive_program_set", setup: async () => PROGRAM },
    {
      tool: "reviews_config_apply",
      setup: async (tenantId) => {
        const exported = await deps.configV1.exportConfigV1(tenantId, lead);
        const plan = await deps.configV1.diffConfigV1(tenantId, exported.config, { actor: lead });
        return {
          config: exported.config,
          dry_run: false,
          confirm: true,
          expected_revision: exported.revision,
          plan_hash: plan.plan_hash,
        };
      },
    },
  ];

  it.each(MCP_TOOLS)(
    "MCP $tool refuses a moderator with the forbidden JSON-RPC error and runs for a lead",
    async ({ tool, setup }) => {
      const { id } = await tenant();
      const args = await setup(id);

      expect((await rpc(id, "moderator", tool, args)).error).toEqual({
        code: -32001,
        message: "actor_not_allowed",
        data: {},
      });

      const allowed = await rpc(id, "lead", tool, args);
      expect(allowed.error).toBeUndefined();
      expect(allowed.result).toBeDefined();
    },
  );

  it("refuses a moderator on the legacy MCP envelope with HTTP 403", async () => {
    const { id } = await tenant();
    const res = await admin("POST", "/v1/mcp", id, "moderator", {
      tool: "reviews_product_group_upsert",
      arguments: GROUP,
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ ok: false, error: "actor_not_allowed" });
    expect(await deps.productGroups.listGroups(id)).toEqual([]);
  });

  it("lets a moderator preview a config apply but keeps the live apply lead-only over HTTP", async () => {
    const { id } = await tenant();
    const exported = await deps.configV1.exportConfigV1(id, lead);
    const plan = await deps.configV1.diffConfigV1(id, exported.config, { actor: lead });
    const live = {
      config: exported.config,
      dry_run: false,
      expected_revision: exported.revision,
      plan_hash: plan.plan_hash,
    };

    const preview = await admin("POST", "/v1/config/apply", id, "moderator", {
      config: exported.config,
    });
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ dry_run: true, applied: false });

    const refused = await admin("POST", "/v1/config/apply", id, "moderator", live);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "ACTOR_NOT_ALLOWED" } });

    const applied = await admin("POST", "/v1/config/apply", id, "lead", live);
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({ dry_run: false });
  });

  it("still lets a moderator publish and reject reviews, answer Q&A and post a plain reply", async () => {
    const { id, publicKey } = await tenant();
    const decide = (reviewId: string, decision: Record<string, unknown>) =>
      admin("POST", `/v1/admin/moderation/items/${reviewId}/decide`, id, "moderator", {
        decision,
        commandId: `cmd-${randomUUID()}`,
      });

    const first = await deps.core.submitReview(id, reviewInput());
    const published = await decide(first.reviewId, { action: "publish", revision: 1 });
    expect(published.status).toBe(200);
    expect(await published.json()).toMatchObject({ action: "publish" });

    const second = await deps.core.submitReview(
      id,
      reviewInput({ order: { orderId: "order-2", lineItemId: "li-2" } }),
    );
    const rejected = await decide(second.reviewId, {
      action: "reject",
      revision: 1,
      reason: "unrelated",
      evidence: { kind: "span", quote: "tea" },
    });
    expect(rejected.status).toBe(200);
    expect(await rejected.json()).toMatchObject({ action: "reject" });

    const reply = await admin(
      "POST",
      `/v1/admin/reviews/${first.reviewId}/replies`,
      id,
      "moderator",
      { body: "Thank you for the kind words!", shownOnSite: true, emailed: false },
    );
    expect(reply.status).toBe(201);

    const asked = await app(
      new Request(`${APP}/v1/public/${publicKey}/products/prod-1/questions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body: "Does it fit a standard cup holder?" }),
      }),
    );
    expect(asked.status).toBe(201);
    const { id: questionId } = (await asked.json()) as { id: string };
    const moderated = await admin(
      "POST",
      `/v1/admin/qa/questions/${questionId}/moderate`,
      id,
      "moderator",
      { state: "published" },
    );
    expect(moderated.status).toBe(200);
    const answered = await admin(
      "POST",
      `/v1/admin/qa/questions/${questionId}/answers`,
      id,
      "moderator",
      { body: "Yes, it fits most standard cup holders." },
    );
    expect(answered.status).toBe(201);
  });

  async function affiliationOf(reviewId: string) {
    const { rows } = await w.pool.query<{ affiliation: string }>(
      "select affiliation::text as affiliation from review where id = $1",
      [reviewId],
    );
    return rows[0]?.affiliation;
  }

  function setAffiliation(
    tenantId: string,
    reviewId: string,
    role: Role,
    affiliation: string,
    commandId: string,
  ) {
    return admin("POST", `/v1/admin/reviews/${reviewId}/affiliation`, tenantId, role, {
      affiliation,
      reason: "Checked against the staff list",
      commandId,
    });
  }

  describe("service layer", () => {
    const SERVICE_WRITES: ReadonlyArray<{
      readonly name: string;
      readonly call: (tenantId: string) => Promise<unknown>;
    }> = [
      {
        name: "core.publishPolicy",
        call: async (id) =>
          deps.core.publishPolicy(id, (await deps.core.exportConfig(id)).config, moderator),
      },
      {
        name: "core.applyConfig",
        call: async (id) => {
          const { config: current } = await deps.core.exportConfig(id);
          return deps.core.applyConfig(
            id,
            current,
            await deps.core.planConfig(id, current),
            moderator,
          );
        },
      },
      {
        name: "core.applyProfile",
        call: async (id) => {
          const { profile } = await deps.core.exportProfile(id);
          return deps.core.applyProfile(
            id,
            profile,
            await deps.core.planProfile(id, profile),
            moderator,
          );
        },
      },
      {
        name: "incentives.upsertProgram",
        call: (id) => deps.incentives.upsertProgram(id, PROGRAM, moderator),
      },
      {
        name: "outboundWebhooks.createEndpoint",
        call: (id) =>
          deps.outboundWebhooks.createEndpoint(
            id,
            { url: "https://hooks.example.com/reviews", events: ["review.published"] },
            moderator,
          ),
      },
      {
        name: "outboundWebhooks.deleteEndpoint",
        call: (id) => deps.outboundWebhooks.deleteEndpoint(id, randomUUID(), moderator),
      },
      {
        name: "billing.createSubscriptionCheckout",
        call: (id) =>
          deps.billing.createSubscriptionCheckout(
            id,
            { planTier: "growth", returnUrl: `${APP}/billing/return` },
            moderator,
          ),
      },
    ];

    it.each(SERVICE_WRITES)("$name throws actor_not_allowed for a moderator", async ({ call }) => {
      const { id } = await tenant();
      await expect(call(id)).rejects.toMatchObject({ code: "actor_not_allowed" });
    });

    it("keeps the service reads beside those writes open to a moderator", async () => {
      const { id } = await tenant();
      expect(await deps.outboundWebhooks.listEndpoints(id, moderator)).toEqual([]);
      expect(await deps.outboundWebhooks.listDeliveries(id, {}, moderator)).toEqual([]);
      expect(await deps.incentives.listIssuances(id, {}, moderator)).toBeDefined();
    });
  });

  describe("review affiliation", () => {
    it("lets a moderator flag an insider but only a lead clear the flag back to none", async () => {
      const { id } = await tenant();
      const reviewId = await publishedReview(id, "aff-1");

      expect((await setAffiliation(id, reviewId, "moderator", "employee", "mod-1")).status).toBe(
        200,
      );
      expect(await affiliationOf(reviewId)).toBe("employee");

      expect((await setAffiliation(id, reviewId, "moderator", "affiliated", "mod-2")).status).toBe(
        200,
      );
      expect(await affiliationOf(reviewId)).toBe("affiliated");

      const refused = await setAffiliation(id, reviewId, "moderator", "none", "mod-3");
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ error: "actor_not_allowed" });
      expect(await affiliationOf(reviewId)).toBe("affiliated");

      expect((await setAffiliation(id, reviewId, "lead", "none", "mod-3")).status).toBe(200);
      expect(await affiliationOf(reviewId)).toBe("none");
    });

    it("decides a moderator's none by the stored affiliation, replays included", async () => {
      const { id } = await tenant();
      const reviewId = await publishedReview(id, "aff-2");

      expect((await setAffiliation(id, reviewId, "moderator", "none", "noop-1")).status).toBe(200);
      expect(await affiliationOf(reviewId)).toBe("none");

      expect((await setAffiliation(id, reviewId, "lead", "employee", "lead-1")).status).toBe(200);
      expect((await setAffiliation(id, reviewId, "lead", "none", "lead-2")).status).toBe(200);
      expect((await setAffiliation(id, reviewId, "moderator", "none", "lead-2")).status).toBe(200);

      expect((await setAffiliation(id, reviewId, "moderator", "employee", "mod-1")).status).toBe(
        200,
      );
      expect((await setAffiliation(id, reviewId, "moderator", "none", "lead-2")).status).toBe(403);
      expect(await affiliationOf(reviewId)).toBe("employee");
    });
  });
});

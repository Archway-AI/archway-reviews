import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { createReviewsMcpServer } from "../../src/api/mcp.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createWorld, DAY, lead, reviewInput, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const PATH = "/v1/admin/moderation/alerts";
const adminSecret = randomSecret();
const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: APP,
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
  BILLING_MODE: "shopify",
  ADMIN_HMAC_SECRET: adminSecret,
});
const FORBIDDEN = /rating|star|score|sentiment|title|body|span|author|email|customer/i;

interface AlertJson {
  readonly id: string;
  readonly kind: string;
  readonly reviewId: string;
  readonly triggeredAt: string;
}

const flagged = (order: string) =>
  reviewInput({
    content: {
      title: "Secret-title",
      body: `Secret-body ${order} https://x.example`,
      rating: 1,
    },
    author: { customerId: `cust-${order}`, displayName: "Secret-name", email: "s@example.com" },
    order: { orderId: order, lineItemId: `li-${order}` },
  });

describe("GET /v1/admin/moderation/alerts", () => {
  let w: World;
  let deps: ReturnType<typeof composeReviewsApp>;
  let app: (request: Request) => Promise<Response>;
  let tenantId: string;
  let otherTenantId: string;
  let decided: string;
  let waiting: string;

  beforeAll(async () => {
    w = await createWorld();
    deps = composeReviewsApp(w.pool, config, w.clock);
    app = createReviewsAppHandler(deps);
    tenantId = (await w.tenant()).id;
    otherTenantId = (await w.tenant()).id;
    decided = (await deps.core.submitReview(tenantId, flagged("order-a"))).reviewId;
    w.clock.advance(DAY);
    waiting = (await deps.core.submitReview(tenantId, flagged("order-b"))).reviewId;
    await deps.core.submitReview(otherTenantId, flagged("order-c"));
    w.clock.advance(2 * DAY);
    expect(await deps.core.sweepModerationAlerts(tenantId)).toHaveLength(3);
    w.clock.advance(DAY);
    expect(await deps.core.sweepModerationAlerts(tenantId)).toHaveLength(1);
    expect(await deps.core.sweepModerationAlerts(otherTenantId)).toHaveLength(2);
    await w.decide(tenantId, decided, { action: "publish" }, lead, "cmd-alerts-publish");
  });
  afterAll(() => w.close());

  function get(
    query: string,
    role: "lead" | "moderator" | null,
    tenant = tenantId,
    actorKind: "person" | "agent" = "person",
  ) {
    const path = PATH + query;
    if (!role) return app(new Request(APP + path));
    const timestamp = Math.floor(w.clock.now().getTime() / 1000);
    const actorId = `${actorKind}-${role}`;
    const signature = signAdminS2SRequest({
      secret: adminSecret,
      timestamp,
      method: "GET",
      pathnameAndQuery: path,
      rawBody: "",
      tenantId: tenant,
      actorId,
      ...(actorKind === "agent" ? { actorKind, role: "agent" as const } : { actorKind, role }),
    });
    return app(
      new Request(APP + path, {
        headers: {
          "x-archway-timestamp": String(timestamp),
          "x-archway-tenant": tenant,
          "x-archway-actor": actorId,
          "x-archway-actor-kind": actorKind,
          "x-archway-role": actorKind === "agent" ? "agent" : role,
          "x-archway-admin-signature": signature,
        },
      }),
    );
  }

  async function alerts(query: string, tenant = tenantId): Promise<AlertJson[]> {
    const response = await get(query, "lead", tenant);
    expect(response.status).toBe(200);
    return ((await response.json()) as { alerts: AlertJson[] }).alerts;
  }

  it("refuses a request without an admin credential", async () => {
    const response = await get("", null);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });

  it.each(["moderator", "lead"] as const)(
    "serves a %s, uncached and newest first",
    async (role) => {
      const response = await get("", role);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const body = (await response.json()) as { alerts: AlertJson[] };
      expect(Object.keys(body)).toEqual(["alerts"]);
      expect(body.alerts[0]).toMatchObject({ reviewId: waiting, kind: "flagged_day_3" });
      expect(body.alerts.map((alert) => `${alert.reviewId} ${alert.kind}`).toSorted()).toEqual(
        [
          `${decided} decision_sla`,
          `${decided} flagged_day_3`,
          `${waiting} decision_sla`,
          `${waiting} flagged_day_3`,
        ].toSorted(),
      );
      const newestFirst = body.alerts.toSorted(
        (a, b) => Date.parse(b.triggeredAt) - Date.parse(a.triggeredAt) || (a.id < b.id ? 1 : -1),
      );
      expect(body.alerts).toEqual(newestFirst);
    },
  );

  it("serves an agent the same alerts as a person, and nothing a person does not see", async () => {
    const asAgent = await get("", "moderator", tenantId, "agent");
    expect(asAgent.status).toBe(200);
    expect(asAgent.headers.get("cache-control")).toBe("private, no-store");
    const body = (await asAgent.json()) as { alerts: AlertJson[] };
    expect(body.alerts).toHaveLength(4);
    expect(body.alerts).toEqual(await alerts(""));
    expect((await get("", "moderator", otherTenantId, "agent")).status).toBe(200);
  });

  it("shows no rating, text, flag span or identity", async () => {
    const response = await get("", "moderator");
    const text = await response.text();
    expect(text).not.toMatch(/Secret|x\.example|s@example\.com|cust-order/);
    const body = JSON.parse(text) as { alerts: Record<string, unknown>[] };
    for (const alert of body.alerts) {
      expect(Object.keys(alert).filter((key) => FORBIDDEN.test(key))).toEqual([]);
      expect(Object.keys(alert).toSorted()).toEqual([
        "active",
        "deadlineAt",
        "deadlineDays",
        "decisionSlaHours",
        "dueAt",
        "flagChecks",
        "id",
        "kind",
        "policyVersion",
        "productId",
        "reviewId",
        "revisionN",
        "screening",
        "subjectKind",
        "submittedAt",
        "triggeredAt",
      ]);
      expect(alert).toMatchObject({ screening: "flagged", flagChecks: ["spam_links"] });
    }
  });

  it("respects limit and activeOnly", async () => {
    const all = await alerts("");
    expect(await alerts("?limit=2")).toEqual(all.slice(0, 2));
    expect(await alerts("?limit=500&activeOnly=false")).toEqual(all);
    const active = await alerts("?activeOnly=true");
    expect(active.map((alert) => [alert.reviewId, alert.kind]).toSorted()).toEqual([
      [waiting, "decision_sla"],
      [waiting, "flagged_day_3"],
    ]);
    expect(await alerts("?activeOnly=true&limit=1")).toEqual(active.slice(0, 1));
  });

  it("keeps each tenant to its own alerts", async () => {
    const mine = await alerts("");
    const theirs = await alerts("", otherTenantId);
    expect(theirs).toHaveLength(2);
    const ids = new Set(mine.map((alert) => alert.reviewId));
    expect(theirs.some((alert) => ids.has(alert.reviewId))).toBe(false);
  });

  it.each([
    "?limit=0",
    "?limit=501",
    "?limit=-1",
    "?limit=1.5",
    "?limit=abc",
    "?limit=",
    "?activeOnly=1",
    "?activeOnly=TRUE",
    "?activeOnly=",
    "?activeOnly=yes",
  ])("refuses %s with 400 invalid_command", async (query) => {
    const response = await get(query, "lead");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_command" });
  });

  it("answers 404 to any other method", async () => {
    const timestamp = Math.floor(w.clock.now().getTime() / 1000);
    const signature = signAdminS2SRequest({
      secret: adminSecret,
      timestamp,
      method: "POST",
      pathnameAndQuery: PATH,
      rawBody: "",
      tenantId,
      actorId: "person-lead",
      actorKind: "person",
      role: "lead",
    });
    const response = await app(
      new Request(APP + PATH, {
        method: "POST",
        headers: {
          "x-archway-timestamp": String(timestamp),
          "x-archway-tenant": tenantId,
          "x-archway-actor": "person-lead",
          "x-archway-actor-kind": "person",
          "x-archway-role": "lead",
          "x-archway-admin-signature": signature,
        },
      }),
    );
    expect(response.status).toBe(404);
  });
});

const ALERT_KEYS = [
  "active",
  "deadlineAt",
  "deadlineDays",
  "decisionSlaHours",
  "dueAt",
  "flagChecks",
  "id",
  "kind",
  "policyVersion",
  "productId",
  "reviewId",
  "revisionN",
  "screening",
  "subjectKind",
  "submittedAt",
  "triggeredAt",
];

const ALERTS_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 500,
      default: 100,
      description: "Most alerts to return.",
    },
    activeOnly: {
      type: "boolean",
      default: false,
      description: "Only alerts that are still open.",
    },
  },
};

describe("MCP reviews_moderation_alerts", () => {
  let w: World;
  let deps: ReturnType<typeof composeReviewsApp>;
  let app: (request: Request) => Promise<Response>;
  let tenantId: string;
  let otherTenantId: string;
  let starterTenantId: string;
  let growthTenantId: string;
  let waiting: string;

  beforeAll(async () => {
    w = await createWorld();
    deps = composeReviewsApp(w.pool, config, w.clock);
    app = createReviewsAppHandler(deps);
    tenantId = (await w.tenant()).id;
    otherTenantId = (await w.tenant()).id;
    starterTenantId = (await w.tenant()).id;
    growthTenantId = (await w.tenant()).id;
    for (const id of [tenantId, otherTenantId]) {
      await deps.billing.recordSubscriptionUpdate(id, { planTier: "scale", status: "active" });
    }
    await deps.billing.recordSubscriptionUpdate(growthTenantId, {
      planTier: "growth",
      status: "active",
    });
    const decided = (await deps.core.submitReview(tenantId, flagged("mcp-a"))).reviewId;
    w.clock.advance(DAY);
    waiting = (await deps.core.submitReview(tenantId, flagged("mcp-b"))).reviewId;
    await deps.core.submitReview(otherTenantId, flagged("mcp-c"));
    await deps.core.submitReview(starterTenantId, flagged("mcp-d"));
    w.clock.advance(3 * DAY);
    for (const id of [tenantId, otherTenantId, starterTenantId]) {
      await deps.core.sweepModerationAlerts(id);
    }
    await w.decide(tenantId, decided, { action: "publish" }, lead, "cmd-mcp-alerts-publish");
  });
  afterAll(() => w.close());

  function signed(
    method: "GET" | "POST",
    path: string,
    body: unknown,
    options: {
      readonly tenant?: string;
      readonly role?: "lead" | "moderator";
      readonly actorKind?: "person" | "agent";
      readonly handler?: (request: Request) => Promise<Response>;
    } = {},
  ) {
    const tenant = options.tenant ?? tenantId;
    const role = options.role ?? "moderator";
    const actorKind = options.actorKind ?? "person";
    const raw = body === undefined ? "" : JSON.stringify(body);
    const timestamp = Math.floor(w.clock.now().getTime() / 1000);
    const actorId = `${actorKind}-${role}`;
    const signature = signAdminS2SRequest({
      secret: adminSecret,
      timestamp,
      method,
      pathnameAndQuery: path,
      rawBody: raw,
      tenantId: tenant,
      actorId,
      ...(actorKind === "agent" ? { actorKind, role: "agent" as const } : { actorKind, role }),
    });
    return (options.handler ?? app)(
      new Request(APP + path, {
        method,
        headers: {
          "content-type": "application/json",
          "x-archway-timestamp": String(timestamp),
          "x-archway-tenant": tenant,
          "x-archway-actor": actorId,
          "x-archway-actor-kind": actorKind,
          "x-archway-role": actorKind === "agent" ? "agent" : role,
          "x-archway-admin-signature": signature,
        },
        ...(raw ? { body: raw } : {}),
      }),
    );
  }

  async function call(
    args: Record<string, unknown>,
    options: Parameters<typeof signed>[3] = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await signed(
      "POST",
      "/v1/mcp",
      { tool: "reviews_moderation_alerts", arguments: args },
      options,
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  async function alertsOf(args: Record<string, unknown>, tenant = tenantId) {
    const { status, body } = await call(args, { tenant });
    expect(status).toBe(200);
    return (body as { result: { alerts: AlertJson[] } }).result.alerts;
  }

  async function httpAlerts(query: string, tenant = tenantId) {
    const response = await signed("GET", PATH + query, undefined, { tenant });
    expect(response.status).toBe(200);
    return ((await response.json()) as { alerts: AlertJson[] }).alerts;
  }

  it.each(["person", "agent"] as const)(
    "lists the tool as read-only in tools/list for a %s",
    async (actorKind) => {
      const response = await signed(
        "POST",
        "/v1/mcp",
        { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
        { actorKind },
      );
      const { result } = (await response.json()) as {
        result: {
          tools: { name: string; annotations: Record<string, boolean>; inputSchema: unknown }[];
        };
      };
      const names = result.tools.map((tool) => tool.name);
      expect(names.indexOf("reviews_moderation_alerts")).toBe(
        names.indexOf("reviews_moderation_item") + 1,
      );
      expect(result.tools.find((tool) => tool.name === "reviews_moderation_alerts")).toMatchObject({
        annotations: { readOnlyHint: true, destructiveHint: false },
      });
      expect(
        result.tools.find((tool) => tool.name === "reviews_moderation_alerts")?.inputSchema,
      ).toEqual(ALERTS_INPUT_SCHEMA);
    },
  );

  it("publishes the same input schema on GET /v1/mcp/tools", async () => {
    const response = await signed("GET", "/v1/mcp/tools", undefined);
    expect(response.status).toBe(200);
    const { tools } = (await response.json()) as {
      tools: { name: string; inputSchema?: unknown }[];
    };
    expect(tools.find((tool) => tool.name === "reviews_moderation_alerts")?.inputSchema).toEqual(
      ALERTS_INPUT_SCHEMA,
    );
  });

  it.each([
    ["person", "moderator"],
    ["person", "lead"],
    ["agent", "moderator"],
  ] as const)("serves a %s %s the same alerts as the admin API", async (actorKind, role) => {
    const { status, body } = await call({}, { actorKind, role });
    expect(status).toBe(200);
    expect(body).toEqual({ ok: true, result: { alerts: await httpAlerts("") } });
    expect((body as { result: { alerts: AlertJson[] } }).result.alerts).toHaveLength(4);

    const rpc = await signed(
      "POST",
      "/v1/mcp",
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "reviews_moderation_alerts", arguments: {} },
      },
      { actorKind, role },
    );
    expect(((await rpc.json()) as { result: { structuredContent: unknown } }).result).toMatchObject(
      { structuredContent: { alerts: await httpAlerts("") } },
    );
  });

  it("respects limit and activeOnly", async () => {
    const all = await alertsOf({});
    expect(await alertsOf({ limit: 2 })).toEqual(all.slice(0, 2));
    expect(await alertsOf({ limit: 500, activeOnly: false })).toEqual(all);
    const active = await alertsOf({ activeOnly: true });
    expect(active).toEqual(await httpAlerts("?activeOnly=true"));
    expect(active.map((alert) => alert.reviewId)).toEqual([waiting, waiting]);
    expect(await alertsOf({ activeOnly: true, limit: 1 })).toEqual(active.slice(0, 1));
  });

  it.each([
    [{ limit: 0 }, "limit"],
    [{ limit: 501 }, "limit"],
    [{ limit: -1 }, "limit"],
    [{ limit: 1.5 }, "limit"],
    [{ limit: "10" }, "limit"],
    [{ limit: null }, "limit"],
    [{ activeOnly: "true" }, "activeOnly"],
    [{ activeOnly: 1 }, "activeOnly"],
    [{ activeOnly: null }, "activeOnly"],
  ])("refuses %o with 400 invalid_command", async (args, field) => {
    expect(await call(args)).toEqual({
      status: 400,
      body: { ok: false, error: "invalid_command", detail: { field } },
    });
  });

  it.each([
    [{ active_only: true }, "active_only"],
    [{ unknown: 1 }, "unknown"],
    [{ limit: 2, unknown: 1 }, "unknown"],
  ])("refuses the unknown argument in %o on both MCP transports", async (args, field) => {
    const detail = {
      code: "UNKNOWN_KEY",
      field,
      message: `Unknown argument "${field}" is not allowed`,
    };
    expect(await call(args)).toEqual({
      status: 400,
      body: { ok: false, error: "invalid_command", detail },
    });

    const rpc = await signed("POST", "/v1/mcp", {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "reviews_moderation_alerts", arguments: args },
    });
    expect({ status: rpc.status, body: await rpc.json() }).toEqual({
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: 4,
        error: { code: -32602, message: "invalid_command", data: { detail } },
      },
    });
  });

  it.each(["starter", "growth"] as const)(
    "answers 402 plan_upgrade_required on %s",
    async (plan) => {
      const tenant = plan === "starter" ? starterTenantId : growthTenantId;
      expect(await call({}, { tenant })).toEqual({
        status: 402,
        body: { ok: false, error: "plan_upgrade_required", detail: { capability: "mcpAccess" } },
      });
      const rpc = await signed(
        "POST",
        "/v1/mcp",
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "reviews_moderation_alerts", arguments: {} },
        },
        { tenant, actorKind: "agent" },
      );
      expect(((await rpc.json()) as { error: unknown }).error).toEqual({
        code: -32000,
        message: "plan_upgrade_required",
        data: { detail: { capability: "mcpAccess" } },
      });
    },
  );

  it("shows no rating, text, flag span or identity", async () => {
    const response = await signed("POST", "/v1/mcp", {
      tool: "reviews_moderation_alerts",
      arguments: {},
    });
    const text = await response.text();
    expect(text).not.toMatch(/Secret|x\.example|s@example\.com|cust-mcp/);
    const { result } = JSON.parse(text) as { result: { alerts: Record<string, unknown>[] } };
    expect(result.alerts.length).toBeGreaterThan(0);
    for (const alert of result.alerts) {
      expect(Object.keys(alert).filter((key) => FORBIDDEN.test(key))).toEqual([]);
      expect(Object.keys(alert).toSorted()).toEqual(ALERT_KEYS);
    }
  });

  it("keeps each tenant to its own alerts", async () => {
    const mine = new Set((await alertsOf({})).map((alert) => alert.reviewId));
    const theirs = await alertsOf({}, otherTenantId);
    expect(theirs).toHaveLength(2);
    expect(theirs.some((alert) => mine.has(alert.reviewId))).toBe(false);
  });

  it("hides the tool when the core cannot list alerts", async () => {
    const core = { ...deps.core };
    Reflect.deleteProperty(core, "listModerationAlerts");
    const bare = createReviewsMcpServer({
      core,
      cro: deps.cro,
      requests: deps.requests,
      replies: deps.replies,
      importer: deps.importer,
    });
    expect(bare.listTools().map((tool) => tool.name)).not.toContain("reviews_moderation_alerts");
    await expect(
      bare.callTool({ tenantId, actor: lead }, "reviews_moderation_alerts", {}),
    ).rejects.toMatchObject({ code: "not_found", detail: { tool: "reviews_moderation_alerts" } });
  });

  describe("as reviews_app under FORCE row level security", () => {
    let appPool: pg.Pool;
    beforeAll(async () => {
      await w.pool.query(`
        do $$
        begin
          if not exists (select 1 from pg_roles where rolname = 'reviews_app') then
            create role reviews_app nologin nosuperuser nocreatedb nocreaterole nobypassrls;
          end if;
        exception when duplicate_object or unique_violation then null;
        end $$;`);
      await w.pool.query(
        readFileSync(new URL("../../scripts/grant-app-role.sql", import.meta.url), "utf8"),
      );
      appPool = new pg.Pool({
        connectionString: w.pool.options.connectionString,
        options: "-c role=reviews_app",
        max: 2,
      });
    });
    afterAll(() => appPool.end());

    it("serves each tenant only its own alerts through the app role", async () => {
      const forced = await w.pool.query<{ forced: boolean }>(
        `select relforcerowsecurity as forced from pg_class
         where oid = 'public.moderation_alert'::regclass`,
      );
      expect(forced.rows).toEqual([{ forced: true }]);
      const handler = createReviewsAppHandler(composeReviewsApp(appPool, config, w.clock));
      for (const tenant of [tenantId, otherTenantId]) {
        const { status, body } = await call({}, { tenant, actorKind: "agent", handler });
        expect(status).toBe(200);
        expect((body as { result: { alerts: AlertJson[] } }).result.alerts).toEqual(
          await alertsOf({}, tenant),
        );
      }
      const db = await appPool.connect();
      try {
        await db.query("begin");
        await db.query("select set_config('app.workspace_id', $1, true)", [otherTenantId]);
        const seen = await db.query("select 1 from moderation_alert where tenant_id = $1", [
          tenantId,
        ]);
        expect(seen.rowCount).toBe(0);
      } finally {
        await db.query("rollback");
        db.release();
      }
    });
  });
});

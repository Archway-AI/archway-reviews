import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsMcpServer } from "../../src/api/mcp.ts";
import {
  createAdminAttributionHandler,
  createPublicTelemetryHandler,
} from "../../src/api/telemetry.ts";
import type { AttributionSummary } from "../../src/domain/attribution.ts";
import {
  createAttributionService,
  type AttributionService,
} from "../../src/service/attribution.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { agent, createWorld, lead, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const KEY = "attribution-session-hash-key-0123456789";
const SESSION = "session_0123456789abcdef";
const GOOD = {
  sessionToken: SESSION,
  events: [
    { type: "widget_viewed", productId: "gid://shopify/Product/1" },
    { type: "filter_used", productId: "1" },
  ],
};

let w: World;
let attribution: AttributionService;
let tenant: { id: string; publicKey: string };

beforeAll(async () => {
  w = await createWorld();
  attribution = createAttributionService({ pool: w.pool, clock: w.clock, sessionHashKey: KEY });
  tenant = await w.tenant();
});
afterAll(() => w.close());

function beacon(
  publicKey: string,
  body: unknown,
  init: { contentType?: string; ip?: string; method?: string } = {},
): Request {
  return new Request(`${APP}/v1/${publicKey}/telemetry`, {
    method: init.method ?? "POST",
    headers: {
      "content-type": init.contentType ?? "text/plain;charset=UTF-8",
      "x-forwarded-for": init.ip ?? "203.0.113.7",
    },
    ...(init.method === "GET"
      ? {}
      : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
}

function stubHandler(
  options: {
    recordEngagement?: AttributionService["recordEngagement"];
    tenantForKey?: (key: string) => Promise<string | null>;
    ipRateLimitPerMinute?: number;
    tenantRateLimitPerMinute?: number;
  } = {},
) {
  const calls = { lookups: 0, records: 0 };
  const handler = createPublicTelemetryHandler({
    clock: w.clock,
    ipRateLimitPerMinute: options.ipRateLimitPerMinute ?? 0,
    ...(options.tenantRateLimitPerMinute !== undefined
      ? { tenantRateLimitPerMinute: options.tenantRateLimitPerMinute }
      : {}),
    tenantForKey: async (key) => {
      calls.lookups++;
      return (options.tenantForKey ?? (async () => "tenant-1"))(key);
    },
    attribution: {
      recordEngagement: async (...args) => {
        calls.records++;
        await options.recordEngagement?.(...args);
      },
    },
  });
  return { handler, calls };
}

describe("POST /v1/:publicKey/telemetry", () => {
  it("stores a text/plain beacon from sendBeacon and answers 204 no-store", async () => {
    const handler = createPublicTelemetryHandler({
      attribution,
      tenantForKey: createPublicReads(w.pool, { cacheTtlMs: 0 }).tenantForKey,
      clock: w.clock,
    });
    const res = await handler(beacon(tenant.publicKey, GOOD));
    expect(res.status).toBe(204);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const json = await handler(beacon(tenant.publicKey, GOOD, { contentType: "application/json" }));
    expect(json.status).toBe(204);
    const { rows } = await w.pool.query<{ kind: string; event_count: number }>(
      "select kind, event_count from review_engagement_event where tenant_id = $1 order by kind",
      [tenant.id],
    );
    expect(rows).toEqual([
      { kind: "filter_used", event_count: 2 },
      { kind: "widget_viewed", event_count: 2 },
    ]);
  });

  it("answers 404 for an unknown key, a malformed key and other methods", async () => {
    const handler = createPublicTelemetryHandler({
      attribution,
      tenantForKey: createPublicReads(w.pool, { cacheTtlMs: 0 }).tenantForKey,
      clock: w.clock,
    });
    expect((await handler(beacon("pk_unknownunknown", GOOD))).status).toBe(404);
    const { handler: stub, calls } = stubHandler();
    expect((await stub(beacon("not-a-key", GOOD))).status).toBe(404);
    expect((await stub(beacon(tenant.publicKey, GOOD, { method: "GET" }))).status).toBe(404);
    expect(calls).toEqual({ lookups: 0, records: 0 });
  });

  it("answers 400 for a bad batch without touching the database", async () => {
    const { handler, calls } = stubHandler();
    for (const body of [
      "not json",
      "",
      { ...GOOD, sessionToken: "short" },
      { ...GOOD, events: Array.from({ length: 21 }, () => GOOD.events[0]) },
    ]) {
      const res = await handler(beacon(tenant.publicKey, body));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_command" });
    }
    expect(calls).toEqual({ lookups: 0, records: 0 });
  });

  it("refuses other content types and bodies over 8 KiB", async () => {
    const { handler, calls } = stubHandler();
    expect(
      (
        await handler(
          beacon(tenant.publicKey, GOOD, { contentType: "application/x-www-form-urlencoded" }),
        )
      ).status,
    ).toBe(415);
    const padded = { ...GOOD, padding: "x".repeat(9000) };
    expect((await handler(beacon(tenant.publicKey, padded))).status).toBe(413);
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1024;
        controller.enqueue(new Uint8Array(1024).fill(32));
        if (sent > 64 * 1024) controller.close();
      },
    });
    const streamed = new Request(`${APP}/v1/${tenant.publicKey}/telemetry`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: endless,
      duplex: "half",
    } as RequestInit);
    expect((await handler(streamed)).status).toBe(413);
    expect(sent).toBeLessThan(16 * 1024);
    expect(calls).toEqual({ lookups: 0, records: 0 });
  });

  it("answers 429 per client IP before reading the body or the database", async () => {
    const { handler, calls } = stubHandler({ ipRateLimitPerMinute: 2 });
    expect((await handler(beacon(tenant.publicKey, GOOD))).status).toBe(204);
    expect((await handler(beacon(tenant.publicKey, GOOD))).status).toBe(204);
    const third = beacon(tenant.publicKey, GOOD);
    const limited = await handler(third);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "rate_limited" });
    expect(third.bodyUsed).toBe(false);
    expect(calls).toEqual({ lookups: 2, records: 2 });
    expect((await handler(beacon(tenant.publicKey, GOOD, { ip: "198.51.100.1" }))).status).toBe(
      204,
    );
  });

  it("drops batches over the per-tenant budget with 204, from any IP, and stores nothing", async () => {
    const { handler, calls } = stubHandler({ tenantRateLimitPerMinute: 2 });
    for (const ip of ["203.0.113.1", "203.0.113.2", "203.0.113.3", "203.0.113.4"]) {
      const res = await handler(beacon(tenant.publicKey, GOOD, { ip }));
      expect(res.status).toBe(204);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(calls).toEqual({ lookups: 4, records: 2 });
    w.clock.advance(61_000);
    expect((await handler(beacon(tenant.publicKey, GOOD))).status).toBe(204);
    expect(calls.records).toBe(3);
  });

  it("does not limit per tenant when the budget is 0", async () => {
    const { handler, calls } = stubHandler({ tenantRateLimitPerMinute: 0 });
    for (let n = 0; n < 5; n++) await handler(beacon(tenant.publicKey, GOOD));
    expect(calls.records).toBe(5);
  });

  it("fails open with 204 when the lookup or the store throws", async () => {
    for (const failing of [
      stubHandler({ recordEngagement: () => Promise.reject(new Error("db down")) }),
      stubHandler({ tenantForKey: () => Promise.reject(new Error("db down")) }),
    ]) {
      const res = await failing.handler(beacon(tenant.publicKey, GOOD));
      expect(res.status).toBe(204);
    }
  });
});

const adminHandler = (authenticated: boolean) =>
  createAdminAttributionHandler({
    attribution,
    authenticate: async () => (authenticated ? { tenantId: tenant.id, actor: agent } : null),
  });
const get = (query = "", method = "GET", path = "/v1/admin/attribution/summary") =>
  new Request(`${APP}${path}${query}`, { method });

describe("GET /v1/admin/attribution/summary", () => {
  it("answers 401 without authentication", async () => {
    const res = await adminHandler(false)(get());
    expect(res.status).toBe(401);
  });

  it("returns the summary shape for any authenticated actor, 30 days by default", async () => {
    const res = await adminHandler(true)(get());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as AttributionSummary;
    expect(body).toMatchObject({
      days: 30,
      to: "2026-12-01",
      from: "2026-11-02",
      attributionWindowDays: 7,
      method: "interaction_within_7_days_engaged_line_items",
    });
    expect(Object.keys(body).toSorted()).toEqual(
      [
        "days",
        "from",
        "to",
        "widgetViews",
        "viewingSessions",
        "interactingSessions",
        "interactions",
        "interactionRate",
        "influencedOrders",
        "viewOnlyOrders",
        "influencedRevenueCents",
        "currencyCode",
        "influencedRevenueByCurrency",
        "influencedConversionRate",
        "attributionWindowDays",
        "method",
      ].toSorted(),
    );
    expect(
      (await (await adminHandler(true)(get("?days=7"))).json()) as AttributionSummary,
    ).toMatchObject({ days: 7, from: "2026-11-25" });
  });

  it("answers 400 for a bad days value and 404 for other paths and methods", async () => {
    for (const query of ["?days=0", "?days=91", "?days=abc", "?days=1.5", "?days=-1"]) {
      const res = await adminHandler(true)(get(query));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_command" });
    }
    expect((await adminHandler(true)(get("", "POST"))).status).toBe(404);
    expect((await adminHandler(true)(get("", "GET", "/v1/admin/attribution/other"))).status).toBe(
      404,
    );
  });
});

const server = (attributionDep?: Pick<AttributionService, "summary">) =>
  createReviewsMcpServer({
    core: w.core,
    cro: {} as never,
    requests: {} as never,
    replies: {} as never,
    importer: {} as never,
    ...(attributionDep ? { attribution: attributionDep } : {}),
  });

describe("MCP reviews_attribution_summary", () => {
  it("is listed only with the attribution service and is a read-only agent tool", () => {
    const tool = server(attribution)
      .listTools()
      .find((candidate) => candidate.name === "reviews_attribution_summary");
    expect(tool).toMatchObject({ readOnly: true, personOnly: false });
    expect(tool?.description).toMatch(/7 days/);
    expect(
      server()
        .listTools()
        .some((candidate) => candidate.name === "reviews_attribution_summary"),
    ).toBe(false);
  });

  it("returns the tenant's summary, 30 days by default", async () => {
    const asked: number[] = [];
    const mcp = server({
      summary: async (tenantId, days) => {
        asked.push(days);
        return attribution.summary(tenantId, days);
      },
    });
    const auth = { tenantId: tenant.id, actor: agent };
    expect(await mcp.callTool(auth, "reviews_attribution_summary", {})).toMatchObject({
      days: 30,
      method: "interaction_within_7_days_engaged_line_items",
    });
    await mcp.callTool({ tenantId: tenant.id, actor: lead }, "reviews_attribution_summary", {
      days: 90,
    });
    expect(asked).toEqual([30, 90]);
  });

  it("refuses unknown arguments, bad days and a missing service", async () => {
    const auth = { tenantId: tenant.id, actor: agent };
    const mcp = server(attribution);
    await expect(
      mcp.callTool(auth, "reviews_attribution_summary", { days: 7, tenant: "x" }),
    ).rejects.toMatchObject({ code: "invalid_command" });
    for (const days of [0, 91, 2.5, "7"]) {
      await expect(
        mcp.callTool(auth, "reviews_attribution_summary", { days }),
      ).rejects.toMatchObject({ code: "invalid_command" });
    }
    await expect(server().callTool(auth, "reviews_attribution_summary", {})).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

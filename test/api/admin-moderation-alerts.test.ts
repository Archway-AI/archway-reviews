import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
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
      actorKind,
      role,
    });
    return app(
      new Request(APP + path, {
        headers: {
          "x-archway-timestamp": String(timestamp),
          "x-archway-tenant": tenant,
          "x-archway-actor": actorId,
          "x-archway-actor-kind": actorKind,
          "x-archway-role": role,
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
      expect(response.headers.get("cache-control")).toBe("no-store");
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
    expect(asAgent.headers.get("cache-control")).toBe("no-store");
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

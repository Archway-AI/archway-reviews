import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminProfileHandler } from "../../src/api/admin-profile.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { agent, createWorld, lead, type World } from "../support/world.ts";

const pilotFixture = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "..", "..", "examples", "northwind-goods.reviews-profile.json"),
    "utf8",
  ),
) as Record<string, unknown>;

describe("Admin Profile HTTP API (/v1/admin/profile)", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("maps auth backend failures to a generic JSON 500", async () => {
    const handler = createAdminProfileHandler({
      core: w.core,
      authenticate: async () => {
        throw new Error("auth backend unavailable");
      },
    });
    const response = await handler(new Request("https://reviews.invalid/v1/admin/profile"));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "internal_error" });
  });

  it.each([
    [0, "a".repeat(64)],
    [-1, "a".repeat(64)],
    [1.25, "a".repeat(64)],
    [Number.MAX_SAFE_INTEGER + 1, "a".repeat(64)],
    [1, "a".repeat(63)],
    [1, "a".repeat(65)],
    [1, "g".repeat(64)],
  ])("returns 400 for malformed apply approval %j / %s", async (expectedVersion, planHash) => {
    const { id: tenantId } = await w.tenant();
    const handler = createAdminProfileHandler({
      core: w.core,
      authenticate: async () => ({ tenantId, actor: lead }),
    });
    const response = await handler(
      new Request("https://reviews.invalid/v1/admin/profile/apply", {
        method: "POST",
        body: JSON.stringify({
          proposal: { schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION },
          expectedVersion,
          planHash,
        }),
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "profile_invalid" });
  });

  it("exports, plans (dry-run), and applies profiles through the single governed write path", async () => {
    const { id: tenantId } = await w.core.createTenant({
      host: "commerce",
      shopKey: "api-profile.example.com",
    });
    const handler = createAdminProfileHandler({
      core: w.core,
      authenticate: async (req) => {
        const mode = req.headers.get("x-test-auth");
        if (mode === "lead") return { tenantId, actor: lead };
        if (mode === "agent") return { tenantId, actor: agent };
        return null;
      },
    });

    // Unauthenticated fails closed with 401
    const unauth = await handler(new Request("https://reviews.invalid/v1/admin/profile"));
    expect(unauth.status).toBe(401);

    // Export
    const exportedRes = await handler(
      new Request("https://reviews.invalid/v1/admin/profile", {
        headers: { "x-test-auth": "lead" },
      }),
    );
    expect(exportedRes.status).toBe(200);
    const exported = (await exportedRes.json()) as { version: number; tenantId: string };
    expect(exported.version).toBe(1);
    expect(exported.tenantId).toBe(tenantId);

    // Diff / plan (read-only)
    const diffRes = await handler(
      new Request("https://reviews.invalid/v1/admin/profile/diff", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-auth": "lead" },
        body: JSON.stringify({ proposal: pilotFixture }),
      }),
    );
    expect(diffRes.status).toBe(200);
    const plan = (await diffRes.json()) as {
      tenantId: string;
      baseVersion: number;
      planHash: string;
      changes: unknown[];
    };
    expect(plan.changes.length).toBeGreaterThan(0);

    // Agent cannot apply (403)
    const agentApply = await handler(
      new Request("https://reviews.invalid/v1/admin/profile/apply", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-auth": "agent" },
        body: JSON.stringify({
          proposal: pilotFixture,
          expectedVersion: plan.baseVersion,
          planHash: plan.planHash,
        }),
      }),
    );
    expect(agentApply.status).toBe(403);

    // Lead applies (200)
    const leadApply = await handler(
      new Request("https://reviews.invalid/v1/admin/profile/apply", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-auth": "lead" },
        body: JSON.stringify({
          proposal: pilotFixture,
          expectedVersion: plan.baseVersion,
          planHash: plan.planHash,
        }),
      }),
    );
    expect(leadApply.status).toBe(200);
    expect(await leadApply.json()).toEqual({ version: 2, changed: true, ratingSyncQueued: 0 });

    // Stale expectedVersion returns 409
    const staleApply = await handler(
      new Request("https://reviews.invalid/v1/admin/profile/apply", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-auth": "lead" },
        body: JSON.stringify({
          proposal: {
            schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
            publishPolicy: { deadline_days: 6 },
          },
          expectedVersion: 1,
          planHash: plan.planHash,
        }),
      }),
    );
    expect(staleApply.status).toBe(409);

    // Forbidden signal in proposal returns 400
    const badRes = await handler(
      new Request("https://reviews.invalid/v1/admin/profile/diff", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-auth": "lead" },
        body: JSON.stringify({
          proposal: {
            schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
            publishPolicy: { checks: { rating: true } },
          },
        }),
      }),
    );
    expect(badRes.status).toBe(400);
  });
});

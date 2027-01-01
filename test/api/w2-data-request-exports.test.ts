import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import type { Actor } from "../../src/domain/actor.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import {
  saveDataRequestExport,
  type DataRequestExport,
} from "../../src/store/data-request-exports.ts";
import { reviewsAppPool } from "../support/db.ts";
import { agent, createWorld, lead, moderator, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: APP,
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
});
const HOUR = 60 * 60 * 1000;

describe("GET /v1/admin/privacy/data-requests", () => {
  let w: World;
  let pool: pg.Pool;
  let tenantA: string;
  let tenantB: string;
  let live: DataRequestExport;
  let expiring: DataRequestExport;
  let otherTenant: DataRequestExport;
  let deps: ReturnType<typeof composeReviewsApp>;

  const get = (tenantId: string, actor: Actor, path = "") =>
    createReviewsAppHandler({
      ...deps,
      authenticateAdmin: async () => ({ tenantId, actor }),
    })(new Request(`${APP}/v1/admin/privacy/data-requests${path}`));

  const save = (tenantId: string, expiresInMs: number, dataRequestId: string) =>
    saveDataRequestExport(pool, {
      tenantId,
      shopifyDataRequestId: dataRequestId,
      payload: { tenantId, customerId: "9001", dataRequestId, reviews: [{ rating: 4 }] },
      reviewCount: 1,
      questionCount: 0,
      samplingCount: 0,
      createdAt: w.clock.now(),
      expiresAt: new Date(w.clock.now().getTime() + expiresInMs),
    });

  beforeAll(async () => {
    w = await createWorld();
    pool = await reviewsAppPool(w.pool);
    deps = composeReviewsApp(pool, config, w.clock);
    tenantA = (await w.tenant()).id;
    tenantB = (await w.tenant()).id;
    live = await save(tenantA, 48 * HOUR, "live");
    expiring = await save(tenantA, HOUR, "expiring");
    otherTenant = await save(tenantB, 48 * HOUR, "other");
  });
  afterAll(async () => {
    await pool?.end();
    await w?.close();
  });

  it("lists a lead's unexpired exports without payloads and serves each payload", async () => {
    const listed = await get(tenantA, lead);
    expect(listed.status).toBe(200);
    const { exports } = (await listed.json()) as { exports: Record<string, unknown>[] };
    expect(exports.map((row) => row.shopifyDataRequestId).toSorted()).toEqual(["expiring", "live"]);
    for (const row of exports) expect(row).not.toHaveProperty("payload");
    expect(exports.find((row) => row.id === live.id)).toMatchObject({
      reviewCount: 1,
      questionCount: 0,
      samplingCount: 0,
      expiresAt: live.expiresAt.toISOString(),
    });

    const payload = await get(tenantA, lead, `/${live.id}`);
    expect(payload.status).toBe(200);
    expect(await payload.json()).toEqual({
      tenantId: tenantA,
      customerId: "9001",
      dataRequestId: "live",
      reviews: [{ rating: 4 }],
    });
  });

  it("refuses moderators and agents", async () => {
    for (const actor of [moderator, agent]) {
      for (const path of ["", `/${live.id}`]) {
        const response = await get(tenantA, actor, path);
        expect(response.status, `${actor.kind} ${path}`).toBe(403);
        expect(await response.json()).toEqual({ error: "actor_not_allowed" });
      }
    }
  });

  it("answers 404 for another tenant's export and an unknown or malformed id", async () => {
    for (const path of [`/${otherTenant.id}`, `/${randomUUID()}`, "/not-a-uuid"]) {
      const response = await get(tenantA, lead, path);
      expect(response.status, path).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
    const listed = (await (await get(tenantB, lead)).json()) as { exports: { id: string }[] };
    expect(listed.exports.map((row) => row.id)).toEqual([otherTenant.id]);
  });

  it("answers 404 for an export once it expired and leaves it out of the list", async () => {
    expect((await get(tenantA, lead, `/${expiring.id}`)).status).toBe(200);
    w.clock.advance(2 * HOUR);
    const response = await get(tenantA, lead, `/${expiring.id}`);
    expect(response.status).toBe(404);
    const { exports } = (await (await get(tenantA, lead)).json()) as { exports: { id: string }[] };
    expect(exports.map((row) => row.id)).toEqual([live.id]);
  });

  it("pages through more than 50 exports, listing each one once", async () => {
    const { id: tenantId } = await w.tenant();
    const saved = new Set<string>();
    for (let i = 0; i < 120; i++) {
      // Every fourth export shares a creation time with others, so the id breaks the tie.
      if (i % 4 === 0) w.clock.advance(1000);
      saved.add((await save(tenantId, 48 * HOUR, `bulk-${i}`)).id);
    }
    const listed: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const response = await get(tenantId, lead, cursor ? `?cursor=${cursor}` : "");
      expect(response.status).toBe(200);
      const page = (await response.json()) as {
        exports: { id: string }[];
        nextCursor: string | null;
      };
      expect(page.exports.length).toBeLessThanOrEqual(50);
      listed.push(...page.exports.map((row) => row.id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor);
    expect(pages).toBe(3);
    expect(listed).toHaveLength(120);
    expect(new Set(listed)).toEqual(saved);
  });

  it("answers 400 for a cursor it did not issue", async () => {
    const response = await get(tenantA, lead, "?cursor=bm90LWEtY3Vyc29y");
    expect(response.status).toBe(400);
  });
});

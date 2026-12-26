import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createWorld, reviewInput, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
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

describe("a decision while another change holds the review", () => {
  let w: World;
  let impatient: pg.Pool;
  let app: (request: Request) => Promise<Response>;
  let tenantId: string;
  let reviewId: string;

  beforeAll(async () => {
    w = await createWorld();
    impatient = new pg.Pool({ ...w.pool.options, lock_timeout: 200, max: 2 });
    const deps = composeReviewsApp(impatient, config, w.clock);
    app = createReviewsAppHandler(deps);
    tenantId = (await w.tenant()).id;
    reviewId = (await deps.core.submitReview(tenantId, reviewInput())).reviewId;
  });
  afterAll(async () => {
    await impatient.end();
    await w.close();
  });

  function publish(): Promise<Response> {
    return post(`/v1/admin/moderation/items/${reviewId}/decide`, {
      decision: { action: "publish", revision: 1 },
      commandId: "cmd-busy",
    });
  }
  function post(path: string, body: unknown): Promise<Response> {
    const rawBody = JSON.stringify(body);
    const timestamp = Math.floor(w.clock.now().getTime() / 1000);
    const who = { tenantId, actorId: "person-lead", actorKind: "person", role: "lead" } as const;
    const signature = signAdminS2SRequest({
      secret: adminSecret,
      timestamp,
      method: "POST",
      pathnameAndQuery: path,
      rawBody,
      ...who,
    });
    return app(
      new Request(APP + path, {
        method: "POST",
        body: rawBody,
        headers: {
          "content-type": "application/json",
          "x-archway-timestamp": String(timestamp),
          "x-archway-tenant": tenantId,
          "x-archway-actor": who.actorId,
          "x-archway-actor-kind": who.actorKind,
          "x-archway-role": who.role,
          "x-archway-admin-signature": signature,
        },
      }),
    );
  }

  it("exposes store comparisons and versioned views on the combined admin router", async () => {
    const result = await post("/v1/admin/imports/preview", {
      format: "yotpo",
      payload:
        "Review ID,Product ID,Review Content,Review Score,Published\na,1,Great product,5,true",
    });
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      rows: [{ action: "create", productId: "1", row: 1 }],
    });
    const view = await post("/v1/admin/review-views", { version: 0, views: [] });
    expect(view.status).toBe(200);
    expect(await view.json()).toMatchObject({ version: 1, views: [], shared: [] });
  });
  const state = async () =>
    (await w.pool.query("select state from review where id = $1", [reviewId])).rows[0].state;

  it("answers busy, saves nothing, and takes the same request afterwards", async () => {
    const before = await state();
    const other = await w.pool.connect();
    try {
      await other.query("begin");
      await other.query("select 1 from review where id = $1 for update", [reviewId]);
      const refused = await publish();
      expect(refused.status).toBe(503);
      expect(await refused.json()).toEqual({ error: "busy" });
      expect(await state()).toBe(before);
    } finally {
      await other.query("rollback");
      other.release();
    }
    expect((await publish()).status).toBe(200);
    expect(await state()).toBe("published");
  });
});

import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import { createReviewsAppHandler, type ReviewsAppRouterDeps } from "../../src/api/app.ts";
import type { Actor } from "../../src/domain/actor.ts";
import { ReviewError } from "../../src/domain/errors.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import type {
  BackfillResult,
  HistoricalOrderBackfill,
  ManualReviewRequester,
} from "../../src/service/historical-order-backfill.ts";
import type { ImportPictures, ImportPicturesInput } from "../../src/service/import-pictures.ts";
import type { ReplyService } from "../../src/service/replies.ts";
import { agent, createWorld, lead, moderator, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: APP,
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
  ADMIN_HMAC_SECRET: randomSecret(),
});

const post = (app: (r: Request) => Promise<Response>, path: string, body: unknown) =>
  app(
    new Request(`${APP}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

const unused = async () => {
  throw new Error("Unexpected call");
};

/** Keeps the service contract: it parses the body itself and refuses unknown fields. */
function fakeRequester(calls: unknown[][]): ManualReviewRequester {
  return {
    async request(tenantId, body, actor) {
      calls.push([tenantId, body, actor]);
      const fields = body && typeof body === "object" ? Object.keys(body) : [];
      if (fields.some((key) => !["to", "productId", "orderId"].includes(key)))
        throw new ReviewError("invalid_command");
      return { requestId: "req-1", status: "queued", queued: true, internal: "x" } as never;
    },
  };
}

describe("W2-A POST /v1/admin/requests/manual and /v1/admin/orders/backfill through the router", () => {
  let w: World;
  let base: ReviewsAppRouterDeps;
  let tenantId: string;
  let actor: Actor | null = lead;

  const appWith = (overrides: Partial<ReviewsAppRouterDeps>) =>
    createReviewsAppHandler({
      ...base,
      authenticateAdmin: async () => (actor ? { tenantId, actor } : null),
      ...overrides,
    });

  beforeAll(async () => {
    w = await createWorld();
    base = composeReviewsApp(w.pool, config, w.clock);
    tenantId = (await w.tenant()).id;
  });

  afterAll(async () => {
    await w?.close();
  });

  it("asks one buyer for a review for a lead and answers only the result fields", async () => {
    actor = lead;
    const calls: unknown[][] = [];
    const app = appWith({ manualRequests: fakeRequester(calls) });
    const input = { to: "buyer@example.com", productId: "mug", orderId: "1001" };
    const res = await post(app, "/v1/admin/requests/manual", input);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(await res.json()).toEqual({ requestId: "req-1", status: "queued", queued: true });
    expect(calls).toEqual([[tenantId, input, lead]]);
  });

  it("refuses a body that is not a JSON object before the service and unknown fields from it", async () => {
    actor = lead;
    const calls: unknown[][] = [];
    const app = appWith({ manualRequests: fakeRequester(calls) });
    for (const body of ["[1]", '"x"', "not json"]) {
      const res = await post(app, "/v1/admin/requests/manual", body);
      expect(res.status, body).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_command" });
    }
    expect(calls).toEqual([]);
    const res = await post(app, "/v1/admin/requests/manual", {
      to: "buyer@example.com",
      productId: "mug",
      rating: 5,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_command" });
  });

  it("is lead only and needs a signed-in admin", async () => {
    const calls: unknown[][] = [];
    const ran: unknown[] = [];
    const orderBackfill: HistoricalOrderBackfill = {
      run: async (...args) => {
        ran.push(args);
        throw new Error("unreachable");
      },
    };
    const app = appWith({ manualRequests: fakeRequester(calls), orderBackfill });
    for (const who of [moderator, agent]) {
      actor = who;
      for (const path of ["/v1/admin/requests/manual", "/v1/admin/orders/backfill"]) {
        const res = await post(app, path, { to: "buyer@example.com", productId: "mug" });
        expect(res.status, `${who.kind} ${path}`).toBe(403);
        expect(await res.json()).toEqual({ error: "actor_not_allowed" });
      }
    }
    actor = null;
    expect((await post(app, "/v1/admin/requests/manual", {})).status).toBe(401);
    expect(calls).toEqual([]);
    expect(ran).toEqual([]);
  });

  it("counts both routes against the admin request limit", async () => {
    actor = lead;
    const app = appWith({ manualRequests: fakeRequester([]), adminRateLimitPerMinute: 1 });
    const input = { to: "buyer@example.com", productId: "mug" };
    expect((await post(app, "/v1/admin/requests/manual", input)).status).toBe(200);
    expect((await post(app, "/v1/admin/orders/backfill", { mode: "evidence_only" })).status).toBe(
      429,
    );
  });

  it("answers 404 for the backfill until the server supplies one", async () => {
    actor = lead;
    const res = await post(appWith({}), "/v1/admin/orders/backfill", { mode: "evidence_only" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  it("runs the backfill for a lead and passes its errors through", async () => {
    actor = lead;
    const calls: unknown[][] = [];
    const result: BackfillResult = {
      ordersScanned: 250,
      ordersStored: 240,
      requestsScheduled: 12,
      nextCursor: "cursor-2",
      windowTruncated: true,
      truncatedOrders: 1,
    };
    const app = appWith({
      orderBackfill: {
        async run(tenant, body, who) {
          calls.push([tenant, body, who]);
          if ((body as { mode?: unknown }).mode === "bogus")
            throw new ReviewError("invalid_command");
          return { ...result, extra: true } as BackfillResult;
        },
      },
    });
    const input = { mode: "schedule_requests", lookbackDays: 30 };
    const res = await post(app, "/v1/admin/orders/backfill", input);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(result);
    expect(calls).toEqual([[tenantId, input, lead]]);
    const bad = await post(app, "/v1/admin/orders/backfill", { mode: "bogus" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "invalid_command" });
  });
});

describe("W2-A PATCH /v1/admin/reviews/:reviewId/replies/:replyId hides a reply", () => {
  const reviewId = randomUUID();
  const replyId = randomUUID();
  const record = { id: replyId, reviewId, shownOnSite: false };

  const patch = (
    replies: Parameters<typeof createAdminModerationHandler>[0]["replies"],
    body: unknown,
    actor: Actor = lead,
  ) =>
    createAdminModerationHandler({
      core: {} as never,
      requests: { healthCard: unused },
      authenticate: async () => ({ tenantId: "t-1", actor }),
      ...(replies ? { replies } : {}),
    })(
      new Request(`${APP}/v1/admin/reviews/${reviewId}/replies/${replyId}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      }),
    );

  it("calls hideReply for { shownOnSite: false } and shows the result", async () => {
    const calls: unknown[][] = [];
    const replies = {
      postReply: unused,
      editReply: unused,
      showReply: unused,
      hideReply: (async (...args: unknown[]) => {
        calls.push(args);
        return record;
      }) as unknown as ReplyService["showReply"],
    };
    const res = await patch(replies, { shownOnSite: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(record);
    expect(calls).toEqual([["t-1", replyId, lead, { reviewId }]]);
    expect((await patch(replies, { shownOnSite: false }, agent)).status).toBe(403);
    expect(calls).toHaveLength(1);
  });

  it("answers 404 when the reply service cannot hide", async () => {
    const res = await patch(
      { postReply: unused, editReply: unused, showReply: unused },
      { shownOnSite: false },
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });
});

const payload = "Review ID,Product ID\n1,17";
const sendPictures = (body: unknown, calls: unknown[][], actor: Actor = lead) =>
  createAdminModerationHandler({
    core: {} as never,
    requests: { healthCard: unused },
    authenticate: async () => ({ tenantId: "t-1", actor }),
    importPictures: {
      async copyPictures(tenantId: string, input: ImportPicturesInput) {
        calls.push([tenantId, input]);
        return { nextIndex: null } as never;
      },
    } as ImportPictures,
  })(
    new Request(`${APP}/v1/admin/imports/pictures`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );

describe("W2-A POST /v1/admin/imports/pictures resumes and holds copies on request", () => {
  it("passes startIndex and publishApprovedMedia through, keeps from, and refuses bad values", async () => {
    const calls: unknown[][] = [];
    const ok = await sendPictures(
      { format: "yotpo", payload, startIndex: 40, publishApprovedMedia: false },
      calls,
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ nextIndex: null });
    expect((await sendPictures({ format: "yotpo", payload, from: 7 }, calls)).status).toBe(200);
    expect(calls).toEqual([
      [
        "t-1",
        { source: "yotpo_csv", payload, from: 0, startIndex: 40, publishApprovedMedia: false },
      ],
      ["t-1", { source: "yotpo_csv", payload, from: 7 }],
    ]);
    for (const bad of [
      { startIndex: -1 },
      { startIndex: 1.5 },
      { startIndex: "3" },
      { publishApprovedMedia: "no" },
      { from: -2 },
    ]) {
      const res = await sendPictures({ format: "yotpo", payload, ...bad }, calls);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(await res.json()).toMatchObject({
        error: "invalid_command",
        detail: { expected: "{ format, payload, from?, startIndex?, publishApprovedMedia? }" },
      });
    }
    expect((await sendPictures({ format: "yotpo", payload }, calls, moderator)).status).toBe(403);
    expect(calls).toHaveLength(2);
  });
});

const judgeme =
  "id,product_id,rating,body,review_date,curated,reply\nj1,41,5,Warm,2026-03-01,ok,Thanks";
const sendImport = (path: string, body: unknown, calls: unknown[][]) =>
  createAdminModerationHandler({
    core: {} as never,
    requests: { healthCard: unused },
    authenticate: async () => ({ tenantId: "t-1", actor: lead }),
    importer: {
      async importCsvStream(tenantId: string, input: Record<string, unknown>) {
        calls.push([tenantId, input.confirmPublicReplies]);
        return {} as never;
      },
      async previewCsv(...args: unknown[]) {
        calls.push([args[0], args[4]]);
        return { id: "p-1", rows: [] };
      },
    } as never,
  })(new Request(`${APP}${path}`, { method: "POST", body: JSON.stringify(body) }));

describe("W2-A POST /v1/admin/imports forwards confirmPublicReplies", () => {
  it("passes the flag to the import and the preview, and refuses a non-boolean", async () => {
    const calls: unknown[][] = [];
    for (const path of ["/v1/admin/imports", "/v1/admin/imports/preview"]) {
      const base = { format: "judgeme", payload: judgeme };
      expect((await sendImport(path, { ...base, confirmPublicReplies: true }, calls)).status).toBe(
        200,
      );
      expect((await sendImport(path, base, calls)).status).toBe(200);
      expect((await sendImport(path, { ...base, confirmPublicReplies: "yes" }, calls)).status).toBe(
        400,
      );
    }
    expect(calls).toEqual([
      ["t-1", true],
      ["t-1", undefined],
      ["t-1", { confirmPublicReplies: true }],
      ["t-1", undefined],
    ]);
  });
});

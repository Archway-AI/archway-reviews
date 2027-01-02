import { describe, expect, it } from "vitest";
import type { Actor } from "../../src/domain/actor.ts";
import { ReviewError } from "../../src/domain/errors.ts";
import { createAdminRemoderationHandler } from "../../src/api/admin-remoderation.ts";
import type { RemoderationItemView, RemoderationService } from "../../src/service/remoderation.ts";

const TENANT = "11111111-1111-4111-8111-111111111111";
const ITEM = "22222222-2222-4222-8222-222222222222";

const ITEM_VIEW: RemoderationItemView = {
  id: ITEM,
  reviewId: "33333333-3333-4333-8333-333333333333",
  importBatchId: "44444444-4444-4444-8444-444444444444",
  conflictKind: "multiple",
  sourceStatusBefore: "published",
  sourceStatusAfter: "hidden",
  createdAt: new Date("2026-12-01T09:00:00.000Z"),
  expectedReviewRevision: 3,
  currentReviewRevision: 4,
  review: {
    state: "published",
    subjectKind: "product",
    productId: "101",
    authorName: "Ana",
    title: "Good",
    body: "Pours well.",
    reply: { body: "Thanks.", shownOnSite: true },
    incentiveDisclosed: false,
    affiliation: "none",
  },
  incoming: {
    textChanged: false,
    title: null,
    body: null,
    reply: { body: "New lid sent.", public: false, permission: "unspecified", postedAt: null },
    disclosure: { incentiveDisclosed: true, incentiveKind: "coupon", affiliation: "employee" },
  },
  incomingRatingChanged: false,
};

function harness(actor: Actor | null, listed: readonly RemoderationItemView[] = []) {
  const calls: unknown[][] = [];
  const remoderation: RemoderationService = {
    async listOpen(...args) {
      calls.push(["listOpen", ...args]);
      return listed;
    },
    async resolve(tenantId, itemId, resolution, who, options) {
      calls.push(["resolve", tenantId, itemId, resolution, who, options]);
      if (who.kind !== "person" || who.role !== "lead") throw new ReviewError("actor_not_allowed");
      return {
        id: itemId,
        reviewId: "r",
        resolution,
        reviewState: "published",
        currentReviewRevision: 1,
      };
    },
    async bulkResolve(tenantId, ids, resolution, who, options) {
      calls.push(["bulkResolve", tenantId, ids, resolution, who, options]);
      return ids.map((id) => ({
        id,
        reviewId: "r",
        resolution,
        reviewState: "published",
        currentReviewRevision: 1,
      }));
    },
  };
  const handler = createAdminRemoderationHandler({
    remoderation,
    authenticate: async () => (actor ? { tenantId: TENANT, actor } : null),
  });
  const send = (method: string, path: string, body?: unknown) =>
    handler(
      new Request(`https://reviews.example.org/v1/admin/${path}`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  return { calls, send, remoderation };
}

const lead = { kind: "person", id: "p-lead", role: "lead" } as const;

const refuse = (error: ReviewError) => async () => {
  throw error;
};
const moderator = { kind: "person", id: "p-mod", role: "moderator" } as const;

describe("admin re-moderation routes", () => {
  it("lists open items for a moderator with bounded paging", async () => {
    const { calls, send } = harness(moderator);
    const res = await send("GET", "remoderation?limit=5&offset=10");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [], totalOpen: 0 });
    expect(calls).toEqual([["listOpen", TENANT, { limit: 5, offset: 10 }]]);
    expect((await send("GET", "remoderation?rating=5")).status).toBe(400);
    expect((await send("GET", "remoderation?limit=abc")).status).toBe(400);
  });

  it("resolves one item for a lead and refuses a moderator", async () => {
    const asLead = harness(lead);
    const res = await asLead.send("POST", `remoderation/${ITEM}/resolve`, {
      resolution: "accept_incoming",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, id: ITEM, resolution: "accept_incoming" });

    const mod = harness(moderator);
    const refused = await mod.send("POST", `remoderation/${ITEM}/resolve`, {
      resolution: "keep_existing",
    });
    expect(refused.status).toBe(403);
  });

  it("refuses unknown resolutions and extra fields before calling the service", async () => {
    const { calls, send } = harness(lead);
    for (const body of [
      { resolution: "publish" },
      { resolution: "keep_existing", rating: 5 },
      null,
    ]) {
      expect((await send("POST", `remoderation/${ITEM}/resolve`, body)).status).toBe(400);
    }
    expect(
      (await send("POST", "remoderation/bulk-resolve", { ids: [1], resolution: "hold_offline" }))
        .status,
    ).toBe(400);
    expect(calls).toEqual([]);
  });

  it("passes a bulk resolution through whole", async () => {
    const { calls, send } = harness(lead);
    const res = await send("POST", "remoderation/bulk-resolve", {
      ids: [ITEM],
      resolution: "hold_offline",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      resolved: 1,
      results: [
        {
          id: ITEM,
          reviewId: "r",
          resolution: "hold_offline",
          reviewState: "published",
          currentReviewRevision: 1,
        },
      ],
    });
    expect(calls).toEqual([["bulkResolve", TENANT, [ITEM], "hold_offline", lead, {}]]);
  });

  it("sends the revision, reply visibility and disclosures, and never a star rating", async () => {
    const res = await harness(moderator, [ITEM_VIEW]).send("GET", "remoderation");
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    expect(body.items[0]).toMatchObject({
      expectedReviewRevision: 3,
      currentReviewRevision: 4,
      incomingReplyBody: "New lid sent.",
      incomingReplyPublic: false,
      incomingReplyPermission: "unspecified",
      incomingDisclosureChanged: true,
      currentIncentiveDisclosed: false,
      incomingIncentiveDisclosed: true,
      incomingIncentiveKind: "coupon",
      currentAffiliation: "none",
      incomingAffiliation: "employee",
    });
    expect(JSON.stringify(body)).not.toMatch(/"(?:current|incoming)?[Rr]ating"\s*:/);
  });

  it("passes the revision a lead looked at, and refuses one that is not a number", async () => {
    const { calls, send } = harness(lead);
    const one = await send("POST", `remoderation/${ITEM}/resolve`, {
      resolution: "accept_incoming",
      expectedReviewRevision: 2,
    });
    expect(one.status).toBe(200);
    const many = await send("POST", "remoderation/bulk-resolve", {
      ids: [ITEM],
      resolution: "keep_existing",
      expectedReviewRevisions: { [ITEM]: 2 },
    });
    expect(many.status).toBe(200);
    // The listing sends null for an item opened before revisions were kept. Null pins nothing.
    const unpinned = await send("POST", `remoderation/${ITEM}/resolve`, {
      resolution: "keep_existing",
      expectedReviewRevision: null,
    });
    expect(unpinned.status).toBe(200);
    expect(calls).toEqual([
      ["resolve", TENANT, ITEM, "accept_incoming", lead, { expectedReviewRevision: 2 }],
      [
        "bulkResolve",
        TENANT,
        [ITEM],
        "keep_existing",
        lead,
        { expectedReviewRevisions: { [ITEM]: 2 } },
      ],
      ["resolve", TENANT, ITEM, "keep_existing", lead, {}],
    ]);
    for (const body of [
      { resolution: "keep_existing", expectedReviewRevision: "2" },
      { resolution: "keep_existing", expectedReviewRevision: 1.5 },
    ])
      expect((await send("POST", `remoderation/${ITEM}/resolve`, body)).status).toBe(400);
    expect(
      (
        await send("POST", "remoderation/bulk-resolve", {
          ids: [ITEM],
          resolution: "keep_existing",
          expectedReviewRevisions: [2],
        })
      ).status,
    ).toBe(400);
    expect(calls).toHaveLength(3);
  });

  it("answers 409 for a stale revision and a superseded item", async () => {
    const stale = harness(lead);
    for (const [error, expected] of [
      [new ReviewError("stale_revision"), { error: "stale_revision" }],
      [
        new ReviewError("command_conflict", { reason: "remoderation_superseded" }),
        { error: "command_conflict" },
      ],
    ] as const) {
      const handler = createAdminRemoderationHandler({
        remoderation: { ...stale.remoderation, resolve: refuse(error) },
        authenticate: async () => ({ tenantId: TENANT, actor: lead }),
      });
      const res = await handler(
        new Request(`https://reviews.example.org/v1/admin/remoderation/${ITEM}/resolve`, {
          method: "POST",
          body: JSON.stringify({ resolution: "accept_incoming" }),
        }),
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject(expected);
    }
  });

  it("answers 401 without a session, 403 for an agent and 405 for a wrong method", async () => {
    expect((await harness(null).send("GET", "remoderation")).status).toBe(401);
    expect((await harness({ kind: "agent", id: "a" }).send("GET", "remoderation")).status).toBe(
      403,
    );
    expect((await harness(lead).send("DELETE", "remoderation")).status).toBe(405);
    expect((await harness(lead).send("GET", `remoderation/${ITEM}/resolve`)).status).toBe(405);
    expect((await harness(lead).send("GET", "remoderation/else")).status).toBe(404);
  });
});

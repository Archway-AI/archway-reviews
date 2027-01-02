import { describe, expect, it } from "vitest";
import {
  createReviewsAdminClient,
  isAdminSetupStatus,
  ReviewsAdminApiError,
} from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";

const ISO = "2026-03-04T05:06:07.000Z";

function harness(status: number, body: unknown) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  const client = createReviewsAdminClient({
    baseUrl: "https://api.example.test",
    fetchImpl: async (input, init) => {
      calls.push({
        method: init?.method ?? "GET",
        url: String(input),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return new Response(body === null ? null : JSON.stringify(body), { status });
    },
  });
  return { client, calls };
}

const ITEM = {
  id: "rm-1",
  reviewId: "r-1",
  importBatchId: "b-1",
  productId: "p-1",
  authorName: "Ana",
  conflictKind: "multiple",
  currentState: "published",
  sourceStatusBefore: "published",
  sourceStatusAfter: "published",
  currentTitle: "Great",
  currentBody: "Great mug",
  incomingTitle: "Great",
  incomingBody: "Great mug, free sample",
  incomingRatingChanged: false,
  currentReplyBody: null,
  incomingReplyBody: "Thanks",
  incomingReplyPublic: null,
  createdAt: ISO,
};

const DELIVERY = {
  id: "fd-1",
  trigger: "review-published",
  status: "dead_letter",
  attempts: 6,
  lastError: "Flow trigger not enabled",
  reviewId: "r-1",
  createdAt: ISO,
  deliveredAt: null,
};

describe("R5-C remoderation revision guard on the wire", () => {
  it("sends expectedReviewRevision only when the caller has one", async () => {
    const result = { ok: true, id: "rm-1", reviewId: "r-1", resolution: "accept_incoming" };
    const guarded = harness(200, { ...result, reviewState: "pending" });
    await guarded.client.resolveRemoderation("rm-1", "accept_incoming", {
      expectedReviewRevision: 4,
    });
    expect(guarded.calls[0]).toMatchObject({
      method: "POST",
      url: "https://api.example.test/v1/admin/remoderation/rm-1/resolve",
      body: { resolution: "accept_incoming", expectedReviewRevision: 4 },
    });

    const bare = harness(200, { ...result, reviewState: "published" });
    await bare.client.resolveRemoderation("rm-1", "accept_incoming");
    expect(bare.calls[0]?.body).toEqual({ resolution: "accept_incoming" });
  });

  it("sends expectedReviewRevisions with a bulk resolve only when given", async () => {
    const guarded = harness(200, { ok: true, resolved: 2 });
    await guarded.client.bulkResolveRemoderation(["rm-1", "rm-2"], "hold_offline", {
      expectedReviewRevisions: { "rm-1": 3, "rm-2": 7 },
    });
    expect(guarded.calls[0]?.body).toEqual({
      ids: ["rm-1", "rm-2"],
      resolution: "hold_offline",
      expectedReviewRevisions: { "rm-1": 3, "rm-2": 7 },
    });

    const bare = harness(200, { ok: true, resolved: 1 });
    await bare.client.bulkResolveRemoderation(["rm-1"], "keep_existing");
    expect(bare.calls[0]?.body).toEqual({ ids: ["rm-1"], resolution: "keep_existing" });
  });

  it("reads the disclosure and reply-permission fields, and still reads an older item", async () => {
    const newer = {
      ...ITEM,
      expectedReviewRevision: 4,
      incomingReplyPermission: "unspecified",
      incomingDisclosureChanged: true,
      currentIncentiveDisclosed: false,
      incomingIncentiveDisclosed: true,
      incomingIncentiveKind: "free_product",
      currentAffiliation: "none",
      incomingAffiliation: "employee",
    };
    const page = await harness(200, {
      items: [newer, ITEM],
      totalOpen: 2,
    }).client.listRemoderation();
    expect(page.items[0]).toMatchObject({
      expectedReviewRevision: 4,
      incomingAffiliation: "employee",
      incomingIncentiveKind: "free_product",
    });
    expect(page.items[1]?.expectedReviewRevision).toBeUndefined();
  });

  it("rejects an item with an unknown affiliation", async () => {
    await expect(
      harness(200, {
        items: [{ ...ITEM, incomingAffiliation: "cousin" }],
        totalOpen: 1,
      }).client.listRemoderation(),
    ).rejects.toBeInstanceOf(ReviewsAdminApiError);
  });
});

describe("R5-C Flow trigger deliveries", () => {
  it("lists deliveries with limit and status filters", async () => {
    const log = harness(200, { deliveries: [DELIVERY] });
    const [delivery] = await log.client.listFlowDeliveries({ limit: 25, status: "dead_letter" });
    expect(log.calls[0]?.url).toBe(
      "https://api.example.test/v1/admin/integrations/flow-deliveries?limit=25&status=dead_letter",
    );
    expect(delivery?.createdAt).toBeInstanceOf(Date);
  });

  it("replays one delivery by id", async () => {
    const log = harness(200, { ok: true, id: "fd-1", status: "pending" });
    expect(await log.client.replayFlowDelivery("fd-1")).toEqual({
      ok: true,
      id: "fd-1",
      status: "pending",
    });
    expect(log.calls[0]).toMatchObject({
      method: "POST",
      url: "https://api.example.test/v1/admin/integrations/flow-deliveries/fd-1/replay",
    });
  });

  it("rejects a replay answer for another delivery and an unknown status", async () => {
    await expect(
      harness(200, { ok: true, id: "fd-2", status: "pending" }).client.replayFlowDelivery("fd-1"),
    ).rejects.toBeInstanceOf(ReviewsAdminApiError);
    await expect(
      harness(200, { deliveries: [{ ...DELIVERY, status: "lost" }] }).client.listFlowDeliveries(),
    ).rejects.toBeInstanceOf(ReviewsAdminApiError);
  });

  it("replays only failed or dead-lettered deliveries in sample mode", async () => {
    const client = createSampleReviewsAdminClient();
    const before = await client.listFlowDeliveries();
    const dead = before.find((d) => d.status === "dead_letter");
    const delivered = before.find((d) => d.status === "delivered");
    expect(dead && delivered).toBeTruthy();
    expect(await client.replayFlowDelivery(dead!.id)).toMatchObject({ status: "pending" });
    await expect(client.replayFlowDelivery(delivered!.id)).rejects.toMatchObject({ status: 409 });
  });
});

describe("R5-C setup status scopes and refresh progress", () => {
  it("accepts missing scopes, capability scopes and refresh progress, and rejects bad ones", async () => {
    const setup = await createSampleReviewsAdminClient().getSetupStatus();
    const withScopes = {
      ...setup,
      host: {
        ...setup.host,
        missingScopes: ["read_orders"],
        capabilityScopes: { orders: false, metafields: true },
      },
      metafieldSync: {
        ...setup.metafieldSync,
        refreshProgress: { pendingJobs: 3, processedProducts: 10, failedProducts: 0 },
      },
    };
    expect(isAdminSetupStatus(setup)).toBe(true);
    expect(isAdminSetupStatus(withScopes)).toBe(true);
    expect(
      isAdminSetupStatus({ ...withScopes, host: { ...withScopes.host, missingScopes: [1] } }),
    ).toBe(false);
    expect(
      isAdminSetupStatus({
        ...withScopes,
        metafieldSync: { ...withScopes.metafieldSync, refreshProgress: { pendingJobs: -1 } },
      }),
    ).toBe(false);
  });
});

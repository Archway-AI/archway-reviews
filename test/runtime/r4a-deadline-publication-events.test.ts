import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createWorld, DAY, lead, reviewInput } from "../support/world.ts";

const secret = () => randomBytes(32).toString("base64");
const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: secret() }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: secret(),
  SENDER_HMAC_SECRET: secret(),
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("a review the deadline publishes sends the same webhooks, integrations and Flow trigger as a person's publish, and one coupon check", async () => {
  const w = await createWorld();
  try {
    const flowTriggers: string[] = [];
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        query?: string;
        variables?: { handle?: string };
      };
      if (body.query?.includes("flowTriggerReceive")) {
        flowTriggers.push(String(body.variables?.handle));
        return Response.json({ data: { flowTriggerReceive: { userErrors: [] } } });
      }
      return Response.json({ data: {} });
    });
    const deps = composeReviewsApp(w.pool, config, w.clock, {
      resolveShopSession: async () => ({
        graphqlEndpoint: "https://deadline.myshopify.com/admin/api/{version}/graphql.json",
        accessToken: "shpat_deadline",
      }),
    });
    const { id } = await w.tenant("deadline.myshopify.com");
    await deps.billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "active" });
    await deps.outboundWebhooks.createEndpoint(
      id,
      {
        url: "https://deadline-hooks.example.com/reviews",
        topics: ["review.published"],
      },
      lead,
    );
    const integrations = vi.spyOn(deps.integrations, "enqueueForEvent");
    const latePass = vi.spyOn(deps.incentiveAutomation, "enqueueLatePass");

    const { reviewId } = await deps.core.submitReview(
      id,
      reviewInput({
        subject: { kind: "product", productId: "4242" },
        author: { customerId: "7777", displayName: "Sam", email: "sam@example.com" },
      }),
    );
    const { deadlineDays } = (await deps.setupStatus.setupStatus(id)).publishPolicy;
    w.clock.advance((deadlineDays + 1) * DAY);
    const decided = await deps.core.sweepDeadlines(id);
    expect(decided.map((d) => [d.reviewId, d.action])).toEqual([[reviewId, "publish"]]);
    // The Flow dispatch is awaited inside the event hook; integrations are fire-and-forget.
    await vi.waitFor(() => expect(integrations).toHaveBeenCalled());

    const publishedDeliveries = async () =>
      (
        await w.pool.query<{
          eventId: string;
          topic: string;
          payload: Record<string, unknown>;
          xmin: string;
        }>(
          `select event_id as "eventId", topic, payload_json as payload, xmin::text
           from outbound_webhook_delivery
           where tenant_id = $1 and topic = 'review.published'`,
          [id],
        )
      ).rows;
    const published = await publishedDeliveries();
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      eventId: `review.published:${decided[0]!.id}`,
      topic: "review.published",
      payload: expect.objectContaining({ reviewId, productId: "4242" }),
    });
    const {
      rows: [decisionRow],
    } = await w.pool.query<{ xmin: string }>(`select xmin::text from decision where id = $1`, [
      decided[0]!.id,
    ]);
    // Enqueued atomically inside the deadline publish transaction.
    expect(published[0]?.xmin).toBe(decisionRow?.xmin);
    expect(
      integrations.mock.calls.filter(([, event]) => event.kind === "review.published"),
    ).toEqual([
      [
        id,
        expect.objectContaining({
          kind: "review.published",
          reviewId,
          decisionId: decided[0]!.id,
        }),
      ],
    ]);
    expect(flowTriggers.filter((handle) => handle === "review-published")).toEqual([
      "review-published",
    ]);
    expect(latePass.mock.calls).toEqual([[id, reviewId]]);

    // A second sweep publishes nothing and sends nothing again.
    expect(await deps.core.sweepDeadlines(id)).toEqual([]);
    expect(await publishedDeliveries()).toHaveLength(1);
    expect(latePass).toHaveBeenCalledTimes(1);
  } finally {
    await w.close();
  }
});

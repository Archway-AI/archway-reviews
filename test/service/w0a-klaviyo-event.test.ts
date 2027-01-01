import { randomBytes } from "node:crypto";
import type { MailProviderSendPayload } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import {
  acceptsArchwayContext,
  createKlaviyoEventMailProvider,
  KLAVIYO_API_REVISION,
  KlaviyoEventError,
} from "../../src/service/mail-providers.ts";
import type { PinnedHttpsRequest } from "../../src/service/pinned-https.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createReplyService } from "../../src/service/replies.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createWorld, DAY, lead, moderator, reviewInput, type World } from "../support/world.ts";

const PUBLIC_IP = "93.184.216.34";
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

function recordingTransport(statuses: readonly (number | Error)[]) {
  const calls: PinnedHttpsRequest[] = [];
  let i = 0;
  const transport = async (request: PinnedHttpsRequest) => {
    calls.push(request);
    const next = statuses[Math.min(i++, statuses.length - 1)]!;
    if (next instanceof Error) throw next;
    return { status: next };
  };
  return { calls, transport };
}

function klaviyo(statuses: readonly (number | Error)[], ips: readonly string[] = [PUBLIC_IP]) {
  const recorder = recordingTransport(statuses);
  const sleeps: number[] = [];
  const provider = createKlaviyoEventMailProvider({
    apiKey: "pk_test_klaviyo_key",
    transport: recorder.transport,
    resolveHostIps: async () => ips,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { provider, sleeps, ...recorder };
}

function payload(overrides: Partial<MailProviderSendPayload> = {}): MailProviderSendPayload {
  return {
    workspaceId: "ws",
    tenantKey: "ws",
    toEmail: "buyer@example.com",
    fromName: "Test Store",
    fromEmail: "reviews@mail.example.com",
    subject: "How was your order?",
    html: "<p>hi</p>",
    text: "hi",
    headers: {
      "x-archway-event": "review_requested",
      "x-archway-prop-collect-url": "https://reviews.example.com/v1/collect/abc",
      "x-archway-prop-order-id": "ord-1",
      "x-archway-prop-step": "first",
      "List-Unsubscribe": "<https://reviews.example.com/v1/unsubscribe/one-click?token=t>",
    },
    idempotencyKey: "ws:reviews:req-1:first",
    ...overrides,
  };
}

const bodyOf = (request: PinnedHttpsRequest) => JSON.parse(request.body) as Record<string, any>;

describe("W0-A klaviyo_event sender adapter", () => {
  it("records an Archway Review Requested event over pinned HTTPS", async () => {
    const k = klaviyo([202]);
    const result = await k.provider.sendRaw(payload());
    expect(k.calls).toHaveLength(1);
    const [call] = k.calls;
    expect(call!.url.href).toBe("https://a.klaviyo.com/api/events/");
    expect(call!.pinnedIp).toBe(PUBLIC_IP);
    expect(call!.headers).toMatchObject({
      authorization: "Klaviyo-API-Key pk_test_klaviyo_key",
      revision: KLAVIYO_API_REVISION,
      "content-type": "application/vnd.api+json",
    });
    const attributes = bodyOf(call!).data.attributes;
    expect(bodyOf(call!).data.type).toBe("event");
    expect(attributes.metric).toEqual({
      data: { type: "metric", attributes: { name: "Archway Review Requested" } },
    });
    expect(attributes.profile).toEqual({
      data: { type: "profile", attributes: { email: "buyer@example.com" } },
    });
    expect(attributes.properties).toEqual({
      collect_url: "https://reviews.example.com/v1/collect/abc",
      order_id: "ord-1",
      step: "first",
      from_name: "Test Store",
      subject: "How was your order?",
      unsubscribe_url: "https://reviews.example.com/v1/unsubscribe/one-click?token=t",
      source_app: "reviews",
    });
    expect(attributes.unique_id).toMatch(/^[0-9a-f]{64}$/);
    expect(result.providerMessageId).toBe(`klaviyo:${attributes.unique_id}`);
    // The key travels only in the Authorization header.
    expect(call!.body).not.toContain("pk_test_klaviyo_key");
  });

  it("derives unique_id from the idempotency key alone", async () => {
    const k = klaviyo([202]);
    await k.provider.sendRaw(payload());
    await k.provider.sendRaw(payload({ subject: "Different subject" }));
    await k.provider.sendRaw(payload({ idempotencyKey: "ws:reviews:req-1:reminder" }));
    const ids = k.calls.map((call) => bodyOf(call).data.attributes.unique_id);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("retries 429 and 5xx with backoff, then gives up as retryable", async () => {
    const recovered = klaviyo([429, 503, 202]);
    await expect(recovered.provider.sendRaw(payload())).resolves.toMatchObject({
      providerMessageId: expect.stringMatching(/^klaviyo:/),
    });
    expect(recovered.calls).toHaveLength(3);
    expect(recovered.sleeps).toEqual([500, 1000]);
    const bodies = new Set(recovered.calls.map((call) => call.body));
    expect(bodies.size).toBe(1);

    const down = klaviyo([500, new Error("socket hang up"), 502]);
    const error = await down.provider.sendRaw(payload()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KlaviyoEventError);
    expect(error).toMatchObject({ retryable: true, status: 502 });
    expect(down.calls).toHaveLength(3);
  });

  it("fails at once on any other 4xx", async () => {
    for (const status of [400, 401, 403, 409]) {
      const k = klaviyo([status, 202]);
      const error = await k.provider.sendRaw(payload()).catch((e: unknown) => e);
      expect(error).toMatchObject({ name: "KlaviyoEventError", retryable: false, status });
      expect(String((error as Error).message)).not.toContain("pk_test_klaviyo_key");
      expect(k.calls).toHaveLength(1);
    }
  });

  it("refuses a private address and a message with no Archway event", async () => {
    const internal = klaviyo([202], ["10.0.0.5"]);
    await expect(internal.provider.sendRaw(payload())).rejects.toMatchObject({
      retryable: false,
    });
    expect(internal.calls).toHaveLength(0);

    const k = klaviyo([202]);
    await expect(k.provider.sendRaw(payload({ headers: {} }))).rejects.toMatchObject({
      retryable: false,
    });
    expect(k.calls).toHaveLength(0);
  });

  it("refuses a non-HTTPS or path-bearing KLAVIYO_API_BASE_URL", () => {
    for (const baseUrl of [
      "http://a.klaviyo.com",
      "https://a.klaviyo.com/api",
      "https://localhost",
    ]) {
      expect(() => createKlaviyoEventMailProvider({ apiKey: "pk", baseUrl })).toThrow(/origin/);
    }
    const k = createKlaviyoEventMailProvider({ apiKey: "pk", baseUrl: "https://klaviyo.test" });
    expect(k.provider).toBe("resend");
  });

  describe("with the request service and runtime", () => {
    let w: World;
    beforeAll(async () => {
      w = await createWorld();
    });
    afterAll(() => w.close());

    async function tenantWithAdapter(senderAdapter: "klaviyo_event" | "capture") {
      const { id: tenantId } = await w.tenant();
      const proposal = {
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        requestPolicy: {
          enabled: true,
          delayBasis: "delivered",
          delayDays: 7,
          fallbackDays: 14,
          reminders: 1,
          reminderDelayDays: 3,
          dedupWindowDays: 7,
          consentMode: "subscribed_only",
          excludedProductIds: [],
          senderName: "Test Store",
          senderDomain: "mail.test-store.example.com",
          postalAddress: "100 Main St, Austin, TX 78701",
          senderAdapter,
        },
      };
      await w.core.applyProfile(
        tenantId,
        proposal,
        await w.core.planProfile(tenantId, proposal),
        lead,
      );
      return tenantId;
    }

    async function seedOrder(
      requests: ReturnType<typeof createRequestService>,
      tenantId: string,
      orderId: string,
    ) {
      await requests.recordOrderCreated(tenantId, {
        orderId,
        customerId: null,
        email: `${orderId}@example.com`,
        displayName: "Buyer",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-1", productId: "prod-1", title: "Mug", imageUrl: null }],
      });
      await requests.handleFulfillmentDelivered(tenantId, orderId);
    }

    it("sends review requests and reminders as Klaviyo events instead of pausing them", async () => {
      const tenantId = await tenantWithAdapter("klaviyo_event");
      const k = klaviyo([202]);
      const requests = createRequestService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        core: w.core,
        mailProvider: k.provider,
        expectedSenderAdapter: "klaviyo_event",
        senderHmacSecret: "sender-hmac-secret-32bytes-test!",
        appBaseUrl: "https://reviews.example.com",
      });
      await seedOrder(requests, tenantId, "ord-klaviyo");
      w.clock.advance(7 * DAY);
      await requests.processDueJobs("w");
      w.clock.advance(3 * DAY);
      await requests.processDueJobs("w");

      expect(k.calls).toHaveLength(2);
      const [first, reminder] = k.calls.map((call) => bodyOf(call).data.attributes);
      expect(first.profile.data.attributes.email).toBe("ord-klaviyo@example.com");
      expect(first.properties).toMatchObject({
        order_id: "ord-klaviyo",
        step: "first",
        from_name: "Test Store",
        subject: "How was your order from Test Store?",
        source_app: "reviews",
      });
      expect(first.properties.collect_url).toMatch(
        /^https:\/\/reviews\.example\.com\/v1\/collect\//,
      );
      expect(first.properties.unsubscribe_url).toMatch(/\/v1\/unsubscribe\/one-click\?token=/);
      expect(reminder.properties.step).toBe("reminder");
      expect(reminder.unique_id).not.toBe(first.unique_id);

      const { rows } = await w.pool.query<{ state: string; provider_message_id: string }>(
        "select state::text, provider_message_id from request where tenant_id = $1 order by step",
        [tenantId],
      );
      expect(rows.map((r) => r.state)).toEqual(["sent", "sent"]);
      expect(rows[0]!.provider_message_id).toBe(`klaviyo:${first.unique_id}`);
    });

    it("emails a reply as an Archway Review Reply Posted event", async () => {
      const tenantId = await tenantWithAdapter("klaviyo_event");
      const k = klaviyo([202]);
      const senderHmacSecret = "sender-hmac-secret-32bytes-test!";
      const requests = createRequestService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        core: w.core,
        mailProvider: k.provider,
        expectedSenderAdapter: "klaviyo_event",
        senderHmacSecret,
        appBaseUrl: "https://reviews.example.com",
      });
      const { reviewId } = await w.core.submitReview(
        tenantId,
        reviewInput({
          author: { customerId: "cust-reply", displayName: "Sam", email: "sam@example.com" },
        }),
      );
      const replies = createReplyService({
        pool: w.pool,
        clock: w.clock,
        sender: requests.sender,
        keyring,
        senderHmacSecret,
        contextHeaders: acceptsArchwayContext(k.provider),
      });

      const reply = await replies.postReply(
        tenantId,
        reviewId,
        {
          body: "Sorry about the chip.\nA replacement ships today.",
          shownOnSite: true,
          emailed: true,
          recipientEmail: "sam@example.com",
        },
        moderator,
      );

      expect(reply).toMatchObject({ emailed: true, shownOnSite: true });
      expect(k.calls).toHaveLength(1);
      const attributes = bodyOf(k.calls[0]!).data.attributes;
      expect(attributes.metric.data.attributes.name).toBe("Archway Review Reply Posted");
      expect(attributes.profile.data.attributes.email).toBe("sam@example.com");
      expect(attributes.properties).toMatchObject({
        review_id: reviewId,
        reply_id: reply.id,
        reply_body: "Sorry about the chip. A replacement ships today.",
        subject: "A reply to your review",
        source_app: "reviews",
      });
      const { rows } = await withTenantTransaction(w.pool, tenantId, (db) =>
        db.query<{ state: string }>(
          "select record->>'state' as state from mail_send_idempotency where scoped_key like $1",
          [`%reply:${reply.id}%`],
        ),
      );
      expect(rows).toEqual([{ state: "completed" }]);
    });

    it("never hands Archway context headers to a non-Klaviyo provider", async () => {
      const tenantId = await tenantWithAdapter("capture");
      const seen: Record<string, string>[] = [];
      const requests = createRequestService({
        pool: w.pool,
        clock: w.clock,
        keyring,
        core: w.core,
        mailProvider: {
          provider: "capture",
          async sendRaw(p) {
            seen.push(p.headers);
            return { providerMessageId: `cap-${seen.length}` };
          },
        },
        senderHmacSecret: "sender-hmac-secret-32bytes-test!",
        appBaseUrl: "https://reviews.example.com",
      });
      await seedOrder(requests, tenantId, "ord-capture");
      w.clock.advance(7 * DAY);
      await requests.processDueJobs("w");
      expect(seen).toHaveLength(1);
      expect(Object.keys(seen[0]!).filter((h) => h.toLowerCase().startsWith("x-archway"))).toEqual(
        [],
      );
    });

    const secret32 = () => randomBytes(32).toString("base64");
    const env = (overrides: Record<string, string>) => ({
      DATABASE_URL: "postgresql://localhost/reviews",
      APP_BASE_URL: "https://reviews.example.org",
      KEYRING_JSON: JSON.stringify({ k1: Buffer.alloc(32, 7).toString("base64") }),
      KEYRING_PRIMARY_KEY_ID: "k1",
      CHECKOUT_SIGNING_SECRET: secret32(),
      SENDER_HMAC_SECRET: secret32(),
      DEFAULT_SENDER_DOMAIN: "reviews.example.org",
      ...overrides,
    });

    it("parses MAIL_PROVIDER=klaviyo_event and refuses stray provider keys", () => {
      expect(
        parseRuntimeConfig(env({ MAIL_PROVIDER: "klaviyo_event", KLAVIYO_API_KEY: "pk_live" }))
          .mail,
      ).toEqual({ provider: "klaviyo_event", apiKey: "pk_live" });
      expect(
        parseRuntimeConfig(
          env({
            MAIL_PROVIDER: "klaviyo_event",
            KLAVIYO_API_KEY: "pk_live",
            KLAVIYO_API_BASE_URL: "https://klaviyo.test",
          }),
        ).mail,
      ).toEqual({ provider: "klaviyo_event", apiKey: "pk_live", baseUrl: "https://klaviyo.test" });
      // Each store sends with its own Klaviyo key; the shared key is only a fallback.
      expect(parseRuntimeConfig(env({ MAIL_PROVIDER: "klaviyo_event" })).mail).toEqual({
        provider: "klaviyo_event",
      });
      expect(() =>
        parseRuntimeConfig(
          env({ MAIL_PROVIDER: "resend", RESEND_API_KEY: "re_x", KLAVIYO_API_KEY: "pk" }),
        ),
      ).toThrow(/unexpected KLAVIYO_API_KEY/);
    });

    it("REVIEWS_SHADOW_MODE=true routes a klaviyo_event tenant's request to the shadow sink", async () => {
      const tenantId = await tenantWithAdapter("klaviyo_event");
      const lines: string[] = [];
      const app = composeReviewsApp(
        w.pool,
        parseRuntimeConfig(
          env({
            MAIL_PROVIDER: "klaviyo_event",
            KLAVIYO_API_KEY: "pk_live_must_not_be_called",
            REVIEWS_SHADOW_MODE: "true",
          }),
        ),
        w.clock,
        {
          shadowLog: (line) => lines.push(line),
          shadowFetch: async () => {
            throw new Error("no sink URL is configured");
          },
        },
      );
      await app.billing.recordSubscriptionUpdate(tenantId, {
        planTier: "growth",
        status: "active",
      });
      await seedOrder(app.requests, tenantId, "ord-shadow");
      w.clock.advance(7 * DAY);
      await app.requests.processDueJobs("w");

      const captured = lines
        .map((line) => JSON.parse(line) as { event?: string; workspaceId?: string })
        .filter(
          (line) => line.event === "reviews_shadow_mail_captured" && line.workspaceId === tenantId,
        );
      expect(captured).toHaveLength(1);
      const { rows } = await w.pool.query<{ state: string }>(
        "select state::text from request where tenant_id = $1 and step = 'first'",
        [tenantId],
      );
      expect(rows[0]!.state).toBe("sent");
    });
  });
});

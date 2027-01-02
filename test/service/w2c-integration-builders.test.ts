import type { request as httpsRequest } from "node:https";
import { describe, expect, it } from "vitest";
import { HELPDESK_FTC_REMINDER } from "../../src/domain/ecosystem-integrations.ts";
import {
  HELPDESK_EXCERPT_MAX_CHARS,
  buildHelpdeskTicket,
  helpdeskExcerpt,
  helpdeskTestCall,
} from "../../src/service/helpdesk-routing.ts";
import {
  buildKlaviyoEventCall,
  buildKlaviyoProfileImportCall,
  klaviyoReviewEventProperties,
  klaviyoTestCall,
} from "../../src/service/klaviyo-sync.ts";
import { createPinnedHttpsTransport } from "../../src/service/pinned-https.ts";
import { createShadowIntegrationTransport } from "../../src/service/shadow-fence.ts";

const KEY = "klaviyo-test-key-0001";

describe("Klaviyo request builders", () => {
  it("builds a JSON:API event with identifiers only, and fixed keys win over attribute labels", () => {
    const properties = klaviyoReviewEventProperties(
      "rev-1",
      {
        metric: "Published Product Review",
        productId: "p-1",
        verifiedBuyer: true,
        hasMedia: false,
      },
      { "Skin Type": "Dry", review_id: "spoofed", source: "spoofed" },
    );
    const call = buildKlaviyoEventCall({
      credential: KEY,
      metric: "Published Product Review",
      email: "sam@example.com",
      uniqueId: "review.published:rev-1",
      time: new Date("2026-12-01T09:00:00.000Z"),
      properties,
    });
    expect(call).toMatchObject({
      url: "https://a.klaviyo.com/api/events/",
      method: "POST",
      headers: {
        authorization: `Klaviyo-API-Key ${KEY}`,
        revision: "2024-10-15",
        "content-type": "application/vnd.api+json",
        accept: "application/vnd.api+json",
      },
    });
    expect(JSON.parse(call.body)).toEqual({
      data: {
        type: "event",
        attributes: {
          properties: {
            "Skin Type": "Dry",
            review_id: "rev-1",
            product_id: "p-1",
            verified_buyer: true,
            incentive_disclosed: false,
            has_media: false,
            source: "Archway Reviews",
          },
          metric: { data: { type: "metric", attributes: { name: "Published Product Review" } } },
          profile: { data: { type: "profile", attributes: { email: "sam@example.com" } } },
          unique_id: "review.published:rev-1",
          time: "2026-12-01T09:00:00.000Z",
        },
      },
    });
  });

  it("builds a profile import and a GET connection test with no body", () => {
    const call = buildKlaviyoProfileImportCall({
      credential: KEY,
      email: "sam@example.com",
      attributes: { "Skin Type": "Dry" },
    });
    expect(call.url).toBe("https://a.klaviyo.com/api/profile-import/");
    expect(JSON.parse(call.body)).toEqual({
      data: {
        type: "profile",
        attributes: { email: "sam@example.com", properties: { "Skin Type": "Dry" } },
      },
    });
    expect(klaviyoTestCall(KEY)).toEqual({
      url: "https://a.klaviyo.com/api/accounts/",
      method: "GET",
      headers: {
        authorization: `Klaviyo-API-Key ${KEY}`,
        revision: "2024-10-15",
        accept: "application/vnd.api+json",
      },
      body: "",
    });
  });
});

describe("helpdesk ticket builder", () => {
  it("redacts addresses before it clips the excerpt", () => {
    const long = `Email me at sam@example.com ${"x".repeat(400)}`;
    const excerpt = helpdeskExcerpt(long);
    expect(excerpt).toHaveLength(HELPDESK_EXCERPT_MAX_CHARS);
    expect(excerpt.startsWith("Email me at [redacted] x")).toBe(true);
    expect(excerpt.endsWith("…")).toBe(true);
  });

  it("prints the rating of a published review, the Studio link and the FTC reminder", () => {
    const ticket = buildHelpdeskTicket({
      type: "review_follow_up",
      reviewId: "rev-1",
      orderId: "order-1",
      productId: "p-1",
      productTitle: null,
      rating: 2,
      text: "Broke after a week.",
      studioBaseUrl: "https://studio.example.com/",
      requesterEmail: null,
    });
    expect(ticket.subject).toBe("Review follow-up: product p-1");
    expect(ticket.studioUrl).toBe("https://studio.example.com/reviews?tab=published&review=rev-1");
    expect(ticket.body.split("\n")).toEqual(
      expect.arrayContaining([
        "Order ID: order-1",
        "Product ID: p-1",
        "Review ID: rev-1",
        "Rating: 2/5",
        "Review excerpt: Broke after a week.",
        `Open in Archway Studio: ${ticket.studioUrl}`,
      ]),
    );
    expect(ticket.body.endsWith(`\n\n${HELPDESK_FTC_REMINDER}`)).toBe(true);
  });

  it("omits the Studio link without a Studio origin and never prints a rating for a question", () => {
    const ticket = buildHelpdeskTicket({
      type: "product_question",
      questionId: "q-1",
      productId: "p-1",
      productTitle: null,
      text: "Is it dishwasher safe?",
      studioBaseUrl: null,
      requesterEmail: null,
    });
    expect(ticket.subject).toBe("New product question: product p-1");
    expect(ticket.studioUrl).toBeNull();
    expect(ticket.body).not.toContain("Studio");
    expect(ticket.body).not.toContain("Rating");
    expect(ticket.body).not.toContain("Product:");
    expect(ticket.body).toContain(HELPDESK_FTC_REMINDER);
  });

  it("tests Zendesk and Gorgias with a GET of the API user", () => {
    const now = new Date("2026-12-01T09:00:00.000Z");
    const zendesk = helpdeskTestCall(
      "zendesk",
      { triggerOn: "all_published", subdomain: "acme", apiUserEmail: "agent@acme.test" },
      "zd-token",
      now,
    );
    expect(zendesk).toMatchObject({
      url: "https://acme.zendesk.com/api/v2/users/me.json",
      method: "GET",
      body: "",
      headers: {
        authorization: `Basic ${Buffer.from("agent@acme.test/token:zd-token").toString("base64")}`,
      },
    });
    const gorgias = helpdeskTestCall(
      "gorgias",
      { triggerOn: "all_published", account: "acme", apiUserEmail: "agent@acme.test" },
      "gg-key",
      now,
    );
    expect(gorgias).toMatchObject({
      url: "https://acme.gorgias.com/api/account",
      method: "GET",
      headers: {
        authorization: `Basic ${Buffer.from("agent@acme.test:gg-key").toString("base64")}`,
      },
    });
  });
});

function fakeRequest() {
  const seen: { options?: Record<string, unknown>; endArgs?: unknown[] } = {};
  const impl = ((options: Record<string, unknown>, callback: (res: unknown) => void) => {
    seen.options = options;
    return {
      on() {
        return this;
      },
      destroy() {},
      end(...args: unknown[]) {
        seen.endArgs = args;
        callback({ statusCode: 200, destroy() {} });
      },
    };
  }) as unknown as typeof httpsRequest;
  return { impl, seen };
}

describe("pinned transport and shadow fence for integrations", () => {
  it("sends a GET with no body and no content-length", async () => {
    const { impl, seen } = fakeRequest();
    const result = await createPinnedHttpsTransport(impl)({
      url: new URL("https://a.klaviyo.com/api/accounts/"),
      pinnedIp: "93.184.216.34",
      method: "GET",
      headers: { accept: "application/vnd.api+json" },
      body: "",
      timeoutMs: 5_000,
    });
    expect(result).toEqual({ status: 200 });
    expect(seen.options).toMatchObject({ method: "GET", path: "/api/accounts/" });
    expect(seen.options!.headers).not.toHaveProperty("content-length");
    expect(seen.endArgs).toEqual([]);
  });

  it("still POSTs by default with a content-length", async () => {
    const { impl, seen } = fakeRequest();
    await createPinnedHttpsTransport(impl)({
      url: new URL("https://hooks.example.com/p"),
      pinnedIp: "93.184.216.34",
      headers: {},
      body: "{}",
      timeoutMs: 5_000,
    });
    expect(seen.options).toMatchObject({ method: "POST", headers: { "content-length": "2" } });
    expect(seen.endArgs).toEqual(["{}"]);
  });

  it("records only the URL, method and size of an integration call", async () => {
    const lines: string[] = [];
    const transport = createShadowIntegrationTransport({ log: (line) => lines.push(line) });
    await transport({
      url: new URL("https://a.klaviyo.com/api/events/"),
      pinnedIp: "93.184.216.34",
      headers: { authorization: `Klaviyo-API-Key ${KEY}` },
      body: '{"email":"sam@example.com"}',
      timeoutMs: 5_000,
    });
    expect(lines).toHaveLength(1);
    const line = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(line).toMatchObject({
      event: "reviews_shadow_fenced",
      action: "ecosystem_integration",
      intendedUrl: "https://a.klaviyo.com/api/events/",
      method: "POST",
      bodyBytes: 27,
    });
    expect(lines[0]).not.toContain(KEY);
    expect(lines[0]).not.toContain("sam@example.com");
  });

  it("drops the query string from the recorded URL", async () => {
    const lines: string[] = [];
    const transport = createShadowIntegrationTransport({ log: (line) => lines.push(line) });
    await transport({
      url: new URL("https://loyalty.example.com/hook?token=query-secret-0001"),
      pinnedIp: "93.184.216.34",
      headers: {},
      body: "{}",
      timeoutMs: 5_000,
    });
    expect(JSON.parse(lines[0]!)).toMatchObject({
      intendedUrl: "https://loyalty.example.com/hook",
    });
    expect(lines[0]).not.toContain("query-secret-0001");
  });
});

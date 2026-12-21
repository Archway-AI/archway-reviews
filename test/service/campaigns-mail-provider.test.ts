import { randomSecret } from "@archwayai/host-kit/testing";
import type { MailProviderSendPayload } from "@archwayai/sender-port";
import { assert, describe, expect, it, vi } from "vitest";
import {
  CampaignsMailSuppressedError,
  CampaignsWorkspaceNotMappedError,
  createCampaignsMailProvider,
} from "../../src/service/mail-providers.ts";

const tenantId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const workspaceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const options = {
  baseUrl: "https://campaigns.example.com/",
  adminKey: randomSecret(),
  stream: "reviews_request",
  workspaceIdsByTenant: new Map([[tenantId, workspaceId]]),
} as const;

const payload: MailProviderSendPayload = {
  workspaceId: tenantId,
  tenantKey: tenantId.toUpperCase(),
  idempotencyKey: "reviews:request-1:first",
  toEmail: "buyer@example.com",
  fromName: "Store Reviews",
  fromEmail: "reviews@example.com",
  subject: "How was your order?",
  html: "<p>Tell us about your order.</p>",
  text: "Tell us about your order.",
  headers: {},
};

const reservedHeaders = {
  BCC: "reserved",
  Cc: "reserved",
  "Content-Transfer-ENCODING": "reserved",
  "CONTENT-TYPE": "reserved",
  Date: "reserved",
  "Dkim-Signature": "reserved",
  FrOm: "reserved",
  "List-Unsubscribe": "<https://reviews.example.com/unsubscribe>",
  "lIsT-uNsUbScRiBe-PoSt": "List-Unsubscribe=One-Click",
  "message-id": "reserved",
  "MIME-Version": "reserved",
  Received: "reserved",
  "reply-to": "reserved",
  "Return-PATH": "reserved",
  Sender: "reserved",
  sUbJeCt: "reserved",
  To: "reserved",
};

describe("Campaigns mail provider", () => {
  it("sends the review request with Bearer auth and only custom message headers", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      Response.json({
        ok: true,
        status: "sent",
        delivery_id: "delivery-1",
        provider_message_id: "message-1",
      }),
    );
    const provider = createCampaignsMailProvider({ ...options, hasMarketingConsent: true, fetch });
    expect(provider.provider).toBe("resend");
    await expect(
      provider.sendRaw({
        ...payload,
        replyTo: "support@example.com",
        headers: { ...reservedHeaders, "X-Custom": "value" },
      }),
    ).resolves.toEqual({ providerMessageId: "message-1" });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [call] = fetch.mock.calls;
    assert.isDefined(call);
    const request = new Request(...call);
    expect(request.url).toBe("https://campaigns.example.com/internal/transactional/send");
    expect(request.method).toBe("POST");
    expect(request.redirect).toBe("error");
    expect(Object.fromEntries(request.headers)).toEqual({
      authorization: `Bearer ${options.adminKey}`,
      "content-type": "application/json",
    });
    expect(await request.json()).toEqual({
      workspace_id: workspaceId,
      tenant_key: payload.tenantKey,
      source_app: "reviews",
      stream: "reviews_request",
      idempotency_key: payload.idempotencyKey,
      to_email: payload.toEmail,
      from_name: payload.fromName,
      from_email: payload.fromEmail,
      reply_to: "support@example.com",
      has_marketing_consent: true,
      subject: payload.subject,
      html: payload.html,
      text: payload.text,
      headers: { "X-Custom": "value" },
    });
  });

  it("rejects a tenant with no workspace mapping before fetching", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const provider = createCampaignsMailProvider({ ...options, fetch });
    await expect(provider.sendRaw({ ...payload, tenantKey: workspaceId })).rejects.toBeInstanceOf(
      CampaignsWorkspaceNotMappedError,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each<Record<string, string>>([
    { X_Trace: "value" },
    { "X.Trace": "value" },
    { ["X".repeat(65)]: "value" },
    { "X-Trace": "a".repeat(999) },
    Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`X-Trace-${index}`, "value"])),
  ])("rejects invalid custom headers (%#) before fetching", async (headers) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ ok: true, status: "sent", delivery_id: "delivery-1" }));
    const provider = createCampaignsMailProvider({ ...options, fetch });
    await expect(provider.sendRaw({ ...payload, headers })).rejects.toThrow("Invalid mail header");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("accepts 20 custom headers at the length limits after sanitizing", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ ok: true, status: "sent", delivery_id: "delivery-1" }));
    const provider = createCampaignsMailProvider({ ...options, fetch });
    const name = "X".repeat(64);
    const value = "é".repeat(998);
    const otherHeaders = Object.fromEntries(
      Array.from({ length: 19 }, (_, index) => [`X-Trace-${index}`, "value"]),
    );
    await provider.sendRaw({
      ...payload,
      headers: { ...reservedHeaders, ...otherHeaders, [name]: `${value}\r\n\0` },
    });
    const [call] = fetch.mock.calls;
    assert.isDefined(call);
    expect(await new Request(...call).json()).toHaveProperty("headers", {
      ...otherHeaders,
      [name]: value,
    });
  });

  it("sends support without consent or empty headers and accepts a queued delivery ID", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      Response.json({
        ok: true,
        status: "queued",
        delivery_id: "delivery-2",
        provider_message_id: null,
      }),
    );
    const provider = createCampaignsMailProvider({ ...options, stream: "support", fetch });
    await expect(provider.sendRaw({ ...payload, headers: reservedHeaders })).resolves.toEqual({
      providerMessageId: "delivery-2",
    });
    const [call] = fetch.mock.calls;
    assert.isDefined(call);
    const body = await new Request(...call).json();
    expect(body).toMatchObject({ stream: "support" });
    expect(body).not.toHaveProperty("reply_to");
    expect(body).not.toHaveProperty("has_marketing_consent");
    expect(body).not.toHaveProperty("headers");
  });

  it("surfaces Campaigns suppression as a typed error", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () =>
        Response.json({ ok: false, status: "suppressed", suppress_reason: "unsubscribed" }),
      );
    const provider = createCampaignsMailProvider({ ...options, fetch });
    await expect(provider.sendRaw(payload)).rejects.toBeInstanceOf(CampaignsMailSuppressedError);
    await expect(provider.sendRaw(payload)).rejects.toMatchObject({ reason: "unsubscribed" });
  });

  it.each([
    { ok: false, status: "sent", delivery_id: "delivery-1" },
    { ok: true, status: "accepted", delivery_id: "delivery-1" },
    { ok: true, status: "sent" },
    { ok: true, status: "queued", provider_message_id: 1 },
  ])("rejects an invalid success body %j", async (body) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(body));
    const provider = createCampaignsMailProvider({ ...options, fetch });
    await expect(provider.sendRaw(payload)).rejects.toThrow("Campaigns mail delivery failed (200)");
  });

  it.each([
    new Response("malformed JSON"),
    Response.json({ ok: true, status: "queued", delivery_id: "delivery-1" }, { status: 202 }),
    Response.json({ error: "dual_credentials_rejected" }, { status: 401 }),
  ])("rejects a malformed or non-200 response (HTTP $status)", async (response) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response);
    const provider = createCampaignsMailProvider({ ...options, fetch });
    await expect(provider.sendRaw(payload)).rejects.toThrow(
      `Campaigns mail delivery failed (${response.status})`,
    );
  });

  it.each([
    "http://campaigns.example.com",
    "http://10.0.0.1",
    "https://10.0.0.1",
    "https://127.0.0.1",
    "https://[::1]",
    "https://metadata.google.internal",
    "https://user@campaigns.example.com",
    "https://campaigns.example.com/subpath",
    "https://campaigns.example.com/?query",
    "https://campaigns.example.com/#fragment",
  ])("rejects an unsafe origin %s even if loopback HTTP is allowed", (baseUrl) => {
    expect(() =>
      createCampaignsMailProvider({ ...options, baseUrl, allowLoopbackHttp: true }),
    ).toThrow("Invalid Campaigns API origin");
  });

  it("accepts a loopback HTTP origin only when explicitly allowed outside production", async () => {
    const baseUrl = "http://127.0.0.1:8080";
    expect(() => createCampaignsMailProvider({ ...options, baseUrl })).toThrow(
      "Invalid Campaigns API origin",
    );
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ ok: true, status: "sent", delivery_id: "delivery-1" }));
    try {
      vi.stubEnv("NODE_ENV", "development");
      const provider = createCampaignsMailProvider({
        ...options,
        allowLoopbackHttp: true,
        baseUrl,
        fetch,
      });
      await expect(provider.sendRaw(payload)).resolves.toEqual({ providerMessageId: "delivery-1" });
      const [call] = fetch.mock.calls;
      assert.isDefined(call);
      expect(new Request(...call).url).toBe(`${baseUrl}/internal/transactional/send`);

      vi.stubEnv("NODE_ENV", "production");
      expect(() =>
        createCampaignsMailProvider({ ...options, baseUrl, allowLoopbackHttp: true }),
      ).toThrow("Invalid Campaigns API origin");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

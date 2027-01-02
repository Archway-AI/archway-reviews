import type { MailProviderSendPayload } from "@archwayai/sender-port";
import { describe, expect, it } from "vitest";
import {
  createKlaviyoEventMailProvider,
  createPostmarkMailProvider,
} from "../../src/service/mail-providers.ts";
import type { PinnedHttpsRequest } from "../../src/service/pinned-https.ts";

const PUBLIC_V6 = "2606:2800:220:1:248:1893:25c8:1946";
const PUBLIC_V4 = "93.184.216.34";
const TOKEN = "postmark-server-token-test";

const payload: MailProviderSendPayload = {
  workspaceId: "ws",
  tenantKey: "ws",
  idempotencyKey: "ws:reviews:req-1:first",
  fromName: 'Tea "Shop"',
  fromEmail: "reviews@shop.example.com",
  toEmail: "buyer@example.com",
  replyTo: "help@shop.example.com",
  subject: "How was your order?",
  text: "Thanks",
  html: "<p>Thanks</p>",
  headers: { "List-Unsubscribe": "<https://reviews.example.com/u>", "X-Campaign": "first" },
};

function postmark(
  answer: (request: PinnedHttpsRequest) => Promise<{ status: number }>,
  options: { messageStream?: string; ips?: readonly string[] } = {},
) {
  const calls: PinnedHttpsRequest[] = [];
  const provider = createPostmarkMailProvider({
    serverToken: TOKEN,
    ...(options.messageStream ? { messageStream: options.messageStream } : {}),
    resolveHostIps: async () => options.ips ?? [PUBLIC_V6, PUBLIC_V4],
    transport: async (request) => {
      calls.push(request);
      return answer(request);
    },
  });
  return { provider, calls };
}

describe("W2-B Postmark mail provider", () => {
  it("posts one email to Postmark over pinned HTTPS with every resolved address", async () => {
    const { provider, calls } = postmark(async () => ({ status: 200 }), {
      messageStream: "reviews",
    });
    const result = await provider.sendRaw(payload);

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.url.href).toBe("https://api.postmarkapp.com/email");
    expect(call!.pinnedIp).toBe(PUBLIC_V6);
    expect(call!.pinnedIps).toEqual([PUBLIC_V6, PUBLIC_V4]);
    expect(call!.headers).toEqual({
      "x-postmark-server-token": TOKEN,
      accept: "application/json",
      "content-type": "application/json",
    });
    expect(JSON.parse(call!.body)).toEqual({
      From: '"Tea \\"Shop\\"" <reviews@shop.example.com>',
      To: "buyer@example.com",
      Subject: "How was your order?",
      HtmlBody: "<p>Thanks</p>",
      TextBody: "Thanks",
      ReplyTo: "help@shop.example.com",
      Headers: [
        { Name: "List-Unsubscribe", Value: "<https://reviews.example.com/u>" },
        { Name: "X-Campaign", Value: "first" },
      ],
      MessageStream: "reviews",
    });
    expect(result.providerMessageId).toMatch(/^postmark:[0-9a-f]{64}$/);
  });

  it("leaves out optional fields it was not given", async () => {
    const { provider, calls } = postmark(async () => ({ status: 200 }));
    const { replyTo: _replyTo, ...bare } = payload;
    await provider.sendRaw({ ...bare, headers: {} });
    expect(Object.keys(JSON.parse(calls[0]!.body))).toEqual([
      "From",
      "To",
      "Subject",
      "HtmlBody",
      "TextBody",
    ]);
  });

  it("does not call a Postmark host that resolves to a private address", async () => {
    const { provider, calls } = postmark(async () => ({ status: 200 }), {
      ips: [PUBLIC_V4, "10.0.0.5"],
    });
    await expect(provider.sendRaw(payload)).rejects.toMatchObject({ outcome: "refused" });
    expect(calls).toEqual([]);
  });

  it.each([401, 406, 422, 429])("did not send it after a %i", async (status) => {
    const { provider } = postmark(async () => ({ status }));
    await expect(provider.sendRaw(payload)).rejects.toMatchObject({ outcome: "refused" });
  });

  it.each([500, 503])("may have sent it after a %i", async (status) => {
    const { provider } = postmark(async () => ({ status }));
    await expect(provider.sendRaw(payload)).rejects.toMatchObject({ outcome: "unknown" });
  });

  it("did not send it when the connection was refused, and may have after a timeout", async () => {
    const refused = postmark(async () => {
      throw Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
    });
    await expect(refused.provider.sendRaw(payload)).rejects.toMatchObject({ outcome: "refused" });
    const timedOut = postmark(async () => {
      throw new Error("timeout");
    });
    await expect(timedOut.provider.sendRaw(payload)).rejects.toMatchObject({ outcome: "unknown" });
  });

  it("refuses a blank or multi-line server token", () => {
    for (const serverToken of ["", " ", "token\r\nX-Evil: 1"]) {
      expect(() => createPostmarkMailProvider({ serverToken })).toThrow(
        "Invalid Postmark server token",
      );
    }
  });
});

describe("W2-B Klaviyo pinning", () => {
  it("hands the transport every validated address, the first as the pin", async () => {
    const calls: PinnedHttpsRequest[] = [];
    const klaviyo = createKlaviyoEventMailProvider({
      apiKey: "pk_test_klaviyo_key",
      resolveHostIps: async () => [PUBLIC_V6, PUBLIC_V4],
      transport: async (request) => {
        calls.push(request);
        return { status: 202 };
      },
    });
    await klaviyo.sendRaw({ ...payload, headers: { "x-archway-event": "review_requested" } });
    expect(calls[0]).toMatchObject({ pinnedIp: PUBLIC_V6, pinnedIps: [PUBLIC_V6, PUBLIC_V4] });
  });
});

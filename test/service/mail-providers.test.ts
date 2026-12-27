import { randomSecret } from "@archwayai/host-kit/testing";
import type { MailProviderSendPayload } from "@archwayai/sender-port";
import { describe, expect, it, vi } from "vitest";
import {
  createCampaignsMailProvider,
  createKlaviyoEventMailProvider,
  createResendMailProvider,
  createSesMailProvider,
} from "../../src/service/mail-providers.ts";

const payload: MailProviderSendPayload = {
  workspaceId: "workspace",
  tenantKey: "tenant",
  idempotencyKey: "message",
  fromName: 'Reviews, "Tea\0m"',
  fromEmail: "reviews@example.com",
  toEmail: "recipient@example.com",
  replyTo: "support@example.com",
  subject: "Thank\0s!",
  text: "Thanks",
  html: "<p>Thanks</p>",
  headers: { "X-Custom": "a\0b" },
};

describe("mail headers", () => {
  it.each([
    "http://mail.example.com",
    "http://localhost:8080",
    "https://127.0.0.1/",
    "https://name@mail.example.com",
    "https://mail.example.com?query",
    "https://mail.example.com#fragment",
    "https://mail.example.com/subpath",
  ])("refuses an invalid Resend origin %s", (apiOrigin) => {
    expect(() => createResendMailProvider({ apiKey: randomSecret(), apiOrigin })).toThrow();
  });

  it.each([
    [payload.fromName, '"Reviews, \\"Team\\""'],
    ["Tea\\m\r\n\0", '"Tea\\\\m"'],
    ["Александра Владимировна Константинская", '"Александра Владимировна Константинская"'],
  ])("quotes the Resend name %j as UTF-8 without folding", async (fromName, expected) => {
    let sent: unknown;
    const provider = createResendMailProvider({
      apiKey: randomSecret(),
      apiOrigin: "https://mail.example.com/",
      fetchImpl: async (url, init) => {
        expect(url).toBe("https://mail.example.com/emails");
        sent = JSON.parse(String(init?.body));
        return Response.json({ id: "message" });
      },
    });
    await provider.sendRaw({ ...payload, fromName });
    expect(sent).toMatchObject({
      from: `${expected} <reviews@example.com>`,
      subject: "Thanks!",
      headers: { "X-Custom": "ab" },
    });
  });

  it.each([
    "From",
    "to",
    "Cc",
    "Bcc",
    "Reply-To",
    "Subject",
    "DATE",
    "Mime-Version",
    "Content-Type",
    "Content-Transfer-Encoding",
    "B\0cc",
  ])("rejects the reserved %s header before either provider sends mail", async (name) => {
    const fetchImpl = vi.fn<typeof fetch>();
    const providers = [
      createResendMailProvider({ apiKey: randomSecret(), fetchImpl }),
      createSesMailProvider({
        region: "us-east-1",
        accessKeyId: "test",
        secretAccessKey: randomSecret(),
        fetchImpl,
      }),
    ];
    for (const provider of providers) {
      await expect(
        provider.sendRaw({ ...payload, headers: { [name]: "override" } }),
      ).rejects.toThrow("Invalid mail header");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it.each([
    ["toEmail", "a@example.com,b@example.com"],
    ["toEmail", "Eve <eve@example.com>"],
    ["toEmail", "eve@example.com\r\nBcc: x@example.com"],
    ["fromEmail", "Spoof <reviews@example.com>"],
    ["fromEmail", "reviews@example.com;x@example.com"],
    ["replyTo", "a@example.com b@example.com"],
    ["replyTo", "support@example.com\nBcc: x@example.com"],
  ])(
    "rejects a non-single-address %s of %j before either provider sends mail",
    async (field, value) => {
      const fetchImpl = vi.fn<typeof fetch>();
      const providers = [
        createResendMailProvider({ apiKey: randomSecret(), fetchImpl }),
        createSesMailProvider({
          region: "us-east-1",
          accessKeyId: "test",
          secretAccessKey: randomSecret(),
          fetchImpl,
        }),
      ];
      for (const provider of providers) {
        await expect(provider.sendRaw({ ...payload, [field]: value })).rejects.toThrow(
          "Invalid mail address",
        );
      }
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );
});

describe("what is known about an email whose send failed", () => {
  const lost = new DOMException("timed out", "TimeoutError");
  const UNREACHABLE = ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"];
  const closed = Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
  const reset = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  const tenantKey = "8d0f5c1e-6d0b-4b0e-9d8e-0c7f1d2a3b4c";
  const services = {
    Resend: (fetch: typeof globalThis.fetch) =>
      createResendMailProvider({ apiKey: randomSecret(), fetchImpl: fetch }),
    SES: (fetch: typeof globalThis.fetch) =>
      createSesMailProvider({
        region: "us-east-1",
        accessKeyId: "test",
        secretAccessKey: randomSecret(),
        fetchImpl: fetch,
      }),
    Campaigns: (fetch: typeof globalThis.fetch) =>
      createCampaignsMailProvider({
        baseUrl: "https://campaigns.example.com",
        adminKey: randomSecret(),
        stream: "support",
        workspaceIdsByTenant: new Map([[tenantKey, tenantKey]]),
        fetch,
      }),
  };

  describe.each(Object.entries(services))("%s", (_name, service) => {
    const failure = (answer: () => Promise<Response>) =>
      service(answer)
        .sendRaw({ ...payload, tenantKey })
        .catch((error: unknown) => error);

    it.each([
      ["a lost answer", () => Promise.reject(lost)],
      ["a 500", async () => new Response("oops", { status: 500 })],
      ["a 503", async () => new Response(null, { status: 503 })],
      ["a 408", async () => new Response(null, { status: 408 })],
      ["a 409 for a key it already has", async () => new Response(null, { status: 409 })],
      ["an answer that names no email", async () => Response.json({ ok: true, status: "sent" })],
      ["an answer that is not JSON", async () => new Response("<html>")],
    ])("may have sent it after %s", async (_answer, answer) => {
      expect(await failure(answer)).toMatchObject({ outcome: "unknown" });
    });

    it.each(UNREACHABLE)("did not send it when the connection failed with %s", async (code) => {
      const failed = new TypeError("fetch failed", { cause: Object.assign(new Error(), { code }) });
      expect(await failure(() => Promise.reject(failed))).toMatchObject({ outcome: "refused" });
    });

    it.each([400, 401, 403, 422, 429])("did not send it after a %i", async (status) => {
      expect(await failure(async () => new Response(null, { status }))).toMatchObject({
        outcome: "refused",
      });
    });
  });

  it("did not send an email that Campaigns suppressed, or that has no workspace there", async () => {
    const suppressed = services.Campaigns(async () =>
      Response.json({ ok: false, status: "suppressed", suppress_reason: "unsubscribed" }),
    );
    await expect(suppressed.sendRaw({ ...payload, tenantKey })).rejects.toMatchObject({
      outcome: "refused",
    });
    await expect(suppressed.sendRaw(payload)).rejects.toMatchObject({ outcome: "refused" });
  });

  it.each([
    { answers: [400], outcome: "refused" },
    { answers: [429, 429, 429], outcome: "refused" },
    { answers: [lost, 400], outcome: "unknown" },
    { answers: [503, 429, 429], outcome: "unknown" },
    { answers: [429, 409], outcome: "unknown" },
    { answers: [lost, lost, lost], outcome: "unknown" },
    { answers: [closed, closed, closed], outcome: "refused" },
    { answers: [closed, reset, closed], outcome: "unknown" },
  ])("counts every try inside Klaviyo: $answers is $outcome", async ({ answers, outcome }) => {
    const left = [...answers];
    const klaviyo = createKlaviyoEventMailProvider({
      apiKey: randomSecret(),
      resolveHostIps: async () => ["93.184.216.34"],
      sleep: async () => {},
      transport: async () => {
        const next = left.shift();
        if (typeof next === "number") return { status: next };
        throw next;
      },
    });
    const headers = { "x-archway-event": "reply_posted" };
    await expect(klaviyo.sendRaw({ ...payload, headers })).rejects.toMatchObject({ outcome });
    expect(left).toEqual([]);
  });
});

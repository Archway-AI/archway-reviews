import { randomSecret } from "@archwayai/host-kit/testing";
import type { MailProviderSendPayload } from "@archwayai/sender-port";
import { describe, expect, it, vi } from "vitest";
import {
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

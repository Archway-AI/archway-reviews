import { describe, expect, it, vi } from "vitest";
import { normalizePhoneE164, type E164Phone } from "../../src/domain/sms.ts";
import {
  createCampaignsSmsProvider,
  createSmsProvider,
  createTwilioSmsProvider,
  type SmsSendInput,
} from "../../src/service/sms-providers.ts";

const SID = `AC${"1".repeat(32)}`;
const TOKEN = "e".repeat(32);
const TENANT = "6f1c0b8e-6a3b-4f5e-9d61-2f3b5b7c9a10";
const TO = normalizePhoneE164("+15550100001") as E164Phone;

const input: SmsSendInput = {
  tenantId: TENANT,
  idempotencyKey: "sms:o-1:first",
  to: TO,
  from: "+15550001111",
  body: "Test Store: how was it? https://r.example/v1/collect/t\nReply STOP to opt out.",
  statusCallbackUrl: "https://reviews.example.com/v1/webhooks/sms/twilio?t=pk_1",
};

function twilio(response: () => Response | Promise<Response>) {
  const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => response());
  return {
    fetchImpl,
    provider: createTwilioSmsProvider({ accountSid: SID, authToken: TOKEN, fetchImpl }),
  };
}

describe("TwilioSmsProvider", () => {
  it("posts a form with Basic auth, an idempotency token and the four fields", async () => {
    const { fetchImpl, provider } = twilio(() =>
      Response.json({ sid: "SM0123456789abcdef0123456789abcdef" }, { status: 201 }),
    );
    expect(await provider.send(input)).toEqual({
      ok: true,
      providerMessageId: "SM0123456789abcdef0123456789abcdef",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`);
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe(
      `Basic ${Buffer.from(`${SID}:${TOKEN}`).toString("base64")}`,
    );
    expect(headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(headers["I-Twilio-Idempotency-Token"]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const form = new URLSearchParams(init.body as string);
    expect(Object.fromEntries(form)).toEqual({
      To: "+15550100001",
      From: "+15550001111",
      Body: input.body,
      StatusCallback: input.statusCallbackUrl,
    });

    // The token is stable per tenant and key, and differs across tenants.
    await provider.send(input);
    await provider.send({ ...input, tenantId: "0b6c5a4d-2e1f-4a3b-8c7d-9e0f1a2b3c4d" });
    const tokens = fetchImpl.mock.calls.map(
      ([, i]) => (i.headers as Record<string, string>)["I-Twilio-Idempotency-Token"],
    );
    expect(tokens[1]).toBe(tokens[0]);
    expect(tokens[2]).not.toBe(tokens[0]);
  });

  it.each([
    [
      400,
      { code: 21610, message: "Attempt to send to unsubscribed recipient" },
      "opted_out",
      false,
    ],
    [400, { code: 21211, message: "Invalid 'To' Phone Number" }, "invalid_number", false],
    [
      400,
      { code: 21614, message: "'To' number is not a valid mobile number" },
      "invalid_number",
      false,
    ],
    [400, { code: 21606 }, "failed", false],
    [401, { code: 20003 }, "failed", false],
    [429, { code: 20429 }, "failed", true],
    [500, {}, "failed", true],
    [503, { code: 20500 }, "failed", true],
  ])("maps HTTP %i %o to %s (retryable %s)", async (status, body, reason, retryable) => {
    const { provider } = twilio(() => Response.json(body, { status }));
    expect(await provider.send(input)).toEqual({ ok: false, reason, retryable });
  });

  it("treats a transport error as retryable and a missing sender as a failure", async () => {
    const { provider } = twilio(() => Promise.reject(new Error("socket hang up")));
    expect(await provider.send(input)).toEqual({ ok: false, reason: "failed", retryable: true });
    const unused = twilio(() => Response.json({ sid: "SM1" }, { status: 201 }));
    expect(await unused.provider.send({ ...input, from: null })).toEqual({
      ok: false,
      reason: "failed",
      retryable: false,
    });
    expect(unused.fetchImpl).not.toHaveBeenCalled();
  });

  it("reads at most a bounded response", async () => {
    const huge = JSON.stringify({ code: 21610, pad: "x".repeat(200_000) });
    const { provider } = twilio(
      () => new Response(huge, { status: 400, headers: { "content-type": "application/json" } }),
    );
    expect(await provider.send(input)).toEqual({ ok: false, reason: "failed", retryable: false });
  });

  it("refuses malformed credentials", () => {
    expect(() => createTwilioSmsProvider({ accountSid: "AC123", authToken: TOKEN })).toThrow(
      "Invalid Twilio credentials",
    );
  });
});

describe("CampaignsSmsProvider", () => {
  it("forwards to the internal transactional SMS endpoint with the admin key", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({ ok: true, status: "queued", provider_message_id: "cmp-1" }),
    );
    const provider = createCampaignsSmsProvider({
      baseUrl: "https://campaigns.example.org",
      adminKey: "campaigns-admin-key-0123456789",
      workspaceIdsByTenant: new Map([[TENANT, "11111111-1111-4111-8111-111111111111"]]),
      fetch: fetchImpl as unknown as typeof fetch,
    });
    expect(await provider.send(input)).toEqual({ ok: true, providerMessageId: "cmp-1" });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://campaigns.example.org/internal/v1/transactional/sms");
    expect((init!.headers as Record<string, string>).authorization).toBe(
      "Bearer campaigns-admin-key-0123456789",
    );
    expect(JSON.parse(init!.body as string)).toMatchObject({
      workspace_id: "11111111-1111-4111-8111-111111111111",
      tenant_key: TENANT,
      source_app: "reviews",
      to_phone: "+15550100001",
      from_phone: "+15550001111",
      body: input.body,
    });

    fetchImpl.mockResolvedValueOnce(
      Response.json({ ok: false, status: "suppressed", suppress_reason: "stop" }),
    );
    expect(await provider.send(input)).toEqual({
      ok: false,
      reason: "opted_out",
      retryable: false,
    });
    expect(
      await provider.send({ ...input, tenantId: "0b6c5a4d-2e1f-4a3b-8c7d-9e0f1a2b3c4d" }),
    ).toEqual({ ok: false, reason: "failed", retryable: false });
  });
});

describe("createSmsProvider", () => {
  it("uses the shadow sink in Shadow Mode and never calls Twilio", async () => {
    const twilioFetch = vi.fn(async () => Response.json({ sid: "SM1" }, { status: 201 }));
    const lines: string[] = [];
    const provider = createSmsProvider(
      { provider: "twilio", accountSid: SID, authToken: TOKEN, senderBindings: new Map() },
      {
        shadowMode: true,
        shadow: { log: (line) => lines.push(line) },
        hmacSecret: "shadow-secret-0123456789abcdef!!",
        twilioFetch,
      },
    );
    expect(provider?.name).toBe("shadow_sink");
    expect(await provider!.send(input)).toMatchObject({ ok: true });
    expect(twilioFetch).not.toHaveBeenCalled();
    const record = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(record).toMatchObject({
      action: "sms_send",
      phoneHmacPrefix: expect.stringMatching(/^[0-9a-f]{12}$/),
      bodyLength: input.body.length,
    });
    expect(lines[0]).not.toContain("5550100001");
    expect(lines[0]).not.toContain("Test Store");
  });

  it("builds the configured transport, or none", () => {
    const options = { shadowMode: false, shadow: {}, hmacSecret: "s" };
    expect(createSmsProvider(undefined, options)).toBeUndefined();
    expect(createSmsProvider({ provider: "capture" }, options)?.name).toBe("capture");
    expect(createSmsProvider({ provider: "shadow_sink" }, options)?.name).toBe("shadow_sink");
    expect(
      createSmsProvider(
        { provider: "twilio", accountSid: SID, authToken: TOKEN, senderBindings: new Map() },
        options,
      )?.name,
    ).toBe("twilio");
  });
});

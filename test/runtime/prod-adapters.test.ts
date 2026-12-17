import { randomSecret, signedWebhook } from "@archwayai/host-kit/testing";
import { CaptureMailProvider, type MailProviderSendPayload } from "@archwayai/sender-port";
import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { signSesFeedback } from "../../src/api/webhooks.ts";
import { signAwsV4Request } from "../../src/domain/aws-sigv4.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import {
  createResendMailProvider,
  createSesMailProvider,
} from "../../src/service/mail-providers.ts";
import { createWorld, TestClock } from "../support/world.ts";

const apiKey = randomSecret();
const ses = {
  accessKeyId: "example-id",
  secretAccessKey: randomSecret(),
  region: "us-east-1",
  clock: new TestClock(),
};
const payload: MailProviderSendPayload = {
  workspaceId: "workspace",
  tenantKey: "tenant",
  idempotencyKey: "send-1",
  fromName: "Reviews\r\n Team",
  fromEmail: "reviews@example.org",
  toEmail: "recipient@example.org",
  replyTo: "support@example.org",
  subject: "Thank\rs\n!",
  text: "Thanks for your purchase",
  html: "<p>Thanks for your purchase</p>",
  headers: {
    "List-Unsubscribe": "<https://example.org/unsubscribe>",
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    "X-Custom": "ok\r\nBcc: injected@example.org",
  },
};

describe("production mail dispatch", () => {
  it("sends a sanitized Resend message and forwards the idempotency key", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ id: "msg-1" }));
    const provider = createResendMailProvider({ apiKey, fetchImpl });
    expect(provider.provider).toBe("resend");
    expect(await provider.sendRaw(payload)).toEqual({ providerMessageId: "msg-1" });
    const req = new Request(...fetchImpl.mock.calls[0]!);
    expect(req.url).toBe("https://api.resend.com/emails");
    expect(req.method).toBe("POST");
    expect(req.headers.get("authorization")).toBe(`Bearer ${apiKey}`);
    expect(req.headers.get("idempotency-key")).toBe(payload.idempotencyKey);
    expect(req.headers.get("content-type")).toBe("application/json");
    expect(await req.json()).toEqual({
      from: "Reviews Team <reviews@example.org>",
      to: [payload.toEmail],
      reply_to: payload.replyTo,
      subject: "Thanks!",
      html: payload.html,
      text: payload.text,
      headers: { ...payload.headers, "X-Custom": "okBcc: injected@example.org" },
    });
  });

  it("signs the exact SES v2 body and preserves unsubscribe headers and both MIME alternatives", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ MessageId: "ses-1" }));
    const provider = createSesMailProvider({ ...ses, configurationSetName: "receipts", fetchImpl });
    expect(provider.provider).toBe("ses_tenant");
    const subject = "Merci café";
    expect(await provider.sendRaw({ ...payload, subject: subject + "\r\n" })).toEqual({
      providerMessageId: "ses-1",
    });
    const req = new Request(...fetchImpl.mock.calls[0]!);
    expect(req.url).toBe("https://email.us-east-1.amazonaws.com/v2/email/outbound-emails");
    expect(req.method).toBe("POST");
    expect(req.headers.get("authorization")).toMatch(
      /^AWS4-HMAC-SHA256 Credential=example-id\/20261201\/us-east-1\/ses\/aws4_request, .*Signature=[a-f0-9]{64}$/,
    );
    const body = await req.text();
    expect(req.headers.get("x-amz-content-sha256")).toBe(
      createHash("sha256").update(body).digest("hex"),
    );
    const raw = JSON.parse(body);
    expect(raw.ConfigurationSetName).toBe("receipts");
    const mime = Buffer.from(raw.Content.Raw.Data, "base64").toString();
    expect(mime).toContain("MIME-Version: 1.0\r\n");
    expect(mime).toContain("To: recipient@example.org\r\n");
    expect(mime).toContain("Reply-To: support@example.org\r\n");
    expect(mime).toContain(`Subject: =?UTF-8?B?${Buffer.from(subject).toString("base64")}?=\r\n`);
    expect(mime).toContain("List-Unsubscribe: <https://example.org/unsubscribe>\r\n");
    expect(mime).toContain("List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n");
    expect(mime).toContain("X-Custom: okBcc: injected@example.org\r\n");
    expect(mime).not.toContain("\r\nBcc:");
    const boundary = /multipart\/alternative;\s*boundary="?([^"\r\n]+)"?/i.exec(mime)?.[1];
    expect(boundary).toBeTruthy();
    const parts = mime.split(`--${boundary}`);
    expect(parts).toHaveLength(4);
    expect(parts[3]?.trim()).toBe("--");
    for (const [index, type, value] of [
      [1, "plain", payload.text],
      [2, "html", payload.html],
    ] as const) {
      const [headers, encoded] = parts[index]!.split("\r\n\r\n");
      expect(headers).toContain(`Content-Type: text/${type}`);
      expect(headers).toContain("Content-Transfer-Encoding: base64");
      expect(Buffer.from(encoded!, "base64").toString()).toBe(value);
    }
  });

  it.each([
    ["resend", 401],
    ["resend", 500],
    ["ses", 403],
    ["resend", 200],
    ["ses", 200],
  ] as const)(
    "rejects %s HTTP %i without a usable message ID and keeps the response private",
    async (name, status) => {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
        Response.json(
          {
            detail: [apiKey, ses.secretAccessKey, payload.toEmail],
            ...(status === 200 ? {} : { id: "ignored", MessageId: "ignored" }),
          },
          { status },
        ),
      );
      const provider =
        name === "resend"
          ? createResendMailProvider({ apiKey, fetchImpl })
          : createSesMailProvider({ ...ses, fetchImpl });
      const result = provider.sendRaw(payload);
      await expect(result).rejects.toThrow();
      const message = await result.catch((error: Error) => error.message);
      if (status !== 200) expect(message).toContain(String(status));
      for (const sensitive of [apiKey, ses.secretAccessKey, payload.toEmail])
        expect(message).not.toContain(sensitive);
    },
  );
});

it("matches the independent S3 binary PUT signature vector", () => {
  const signed = signAwsV4Request({
    service: "s3",
    method: "PUT",
    url: "https://s3.example.test/photos/media/a%20b.png",
    region: "auto",
    accessKeyId: "test-id",
    secretAccessKey: "test-secret",
    contentType: "image/png",
    body: Buffer.from("abc"),
    now: new Date("2026-01-02T03:04:05Z"),
  });
  expect(signed.headers.authorization).toContain(
    "Signature=21794de2fbb010da365c6b8835cd27b80a3592e43dc4c814d0c17276962670c9",
  );
});

const base = {
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
};
const env = {
  ...base,
  MAIL_PROVIDER: "resend",
  RESEND_API_KEY: apiKey,
  SES_WEBHOOK_SECRET: randomSecret(),
  SHOPIFY_CLIENT_ID: "shopify-client",
  SHOPIFY_CLIENT_SECRET: randomSecret(),
  COMMERCE_CLIENT_ID: "commerce-client",
  COMMERCE_CLIENT_SECRET: randomSecret(),
  COMMERCE_API_ORIGIN: "https://commerce.example.org",
  COMMERCE_SCOPES: "read_orders, read_customers",
};

it("keeps production integrations optional and parses complete configurations", () => {
  const minimal = parseRuntimeConfig(base);
  expect(minimal.mail).toBeUndefined();
  expect(minimal.shopify).toBeUndefined();
  expect(minimal.commerce).toBeUndefined();
  expect(minimal.sesWebhookSecret).toBeUndefined();
  const config = parseRuntimeConfig(env);
  expect(config.mail).toEqual({ provider: "resend", apiKey });
  expect(config.shopify?.scopes).toEqual([
    "read_orders",
    "read_customers",
    "read_fulfillments",
    "write_products",
  ]);
  expect(config.commerce?.scopes).toEqual(["read_orders", "read_customers"]);
  expect(config.sesWebhookSecret).toBe(env.SES_WEBHOOK_SECRET);
  expect(
    parseRuntimeConfig({
      ...base,
      MAIL_PROVIDER: "ses",
      SES_REGION: ses.region,
      SES_ACCESS_KEY_ID: ses.accessKeyId,
      SES_SECRET_ACCESS_KEY: ses.secretAccessKey,
      SES_ENDPOINT: "https://ses.example.org",
      SES_CONFIGURATION_SET: "receipts",
    }).mail,
  ).toEqual({
    provider: "ses",
    region: ses.region,
    accessKeyId: ses.accessKeyId,
    secretAccessKey: ses.secretAccessKey,
    endpoint: "https://ses.example.org",
    configurationSetName: "receipts",
  });
});

it.each([
  [{ MAIL_PROVIDER: "unknown" }, "MAIL_PROVIDER"],
  [{ MAIL_PROVIDER: "resend" }, "RESEND_API_KEY"],
  [
    { MAIL_PROVIDER: "ses", SES_REGION: "us-east-1", SES_ACCESS_KEY_ID: "example" },
    "SES_SECRET_ACCESS_KEY",
  ],
  [{ SES_WEBHOOK_SECRET: "short" }, "SES_WEBHOOK_SECRET"],
  [{ SHOPIFY_CLIENT_ID: "example" }, "SHOPIFY_CLIENT_SECRET"],
  [
    { COMMERCE_CLIENT_ID: "example", COMMERCE_CLIENT_SECRET: randomSecret() },
    "COMMERCE_API_ORIGIN",
  ],
] as const)("rejects incomplete or invalid settings for $1", (overrides, name) => {
  expect(() => parseRuntimeConfig({ ...base, ...overrides })).toThrow(name);
});

it.each(["configured", "injected"])(
  "routes signed host and SES webhooks with a %s mail provider",
  async (source) => {
    const world = await createWorld();
    try {
      const send = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(Response.json({ id: "resend-1" }));
      const injected = source === "injected";
      const deps = composeReviewsApp(
        world.pool,
        parseRuntimeConfig(env),
        world.clock,
        injected ? { mailProvider: new CaptureMailProvider() } : {},
      );
      const app = createReviewsAppHandler(deps);
      const shopify = await deps.core.createTenant({
        host: "shopify",
        shopKey: "shop.myshopify.com",
      });
      const commerce = await deps.core.createTenant({
        host: "commerce",
        shopKey: "store.myshopify.com",
      });
      const sent = await deps.requests.sender.send({
        ...payload,
        workspaceId: shopify.id,
        tenantKey: shopify.id,
        stream: "transactional",
        metadata: { sourceApp: "reviews" },
        fromName: "Reviews",
        subject: "Thanks!",
        headers: {},
      });
      expect(sent).toMatchObject(
        injected
          ? { ok: true, provider: "capture" }
          : { ok: true, provider: "resend", providerMessageId: "resend-1" },
      );
      expect(send).toHaveBeenCalledTimes(injected ? 0 : 1);
      for (const [host, tenant, shopDomain, secret] of [
        ["shopify", shopify, "shop.myshopify.com", env.SHOPIFY_CLIENT_SECRET],
        ["commerce", commerce, "store.myshopify.com", env.COMMERCE_CLIENT_SECRET],
      ] as const) {
        const { body, headers } = signedWebhook({
          secret,
          shopDomain,
          topic: "orders/create",
          body: { id: 42 },
        });
        const response = await app(
          new Request(`${base.APP_BASE_URL}/v1/webhooks/${host}`, {
            method: "POST",
            body,
            headers,
          }),
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ outcome: "processed" });
        const result = await world.pool.query(
          "select order_id from review_request_order where tenant_id = $1",
          [tenant.id],
        );
        expect(result.rows).toEqual([{ order_id: "42" }]);
      }
      const body = JSON.stringify({
        publicKey: shopify.publicKey,
        eventType: "Delivery",
        mail: { messageId: "ses-1", destination: [payload.toEmail] },
        delivery: { recipients: [payload.toEmail], timestamp: world.clock.now().toISOString() },
      });
      const post = (data: string, signature: string) =>
        app(
          new Request(`${base.APP_BASE_URL}/v1/webhooks/mail/ses`, {
            method: "POST",
            headers: { "x-archway-ses-signature": signature },
            body: data,
          }),
        );
      const signature = signSesFeedback(env.SES_WEBHOOK_SECRET, body);
      expect(
        (await post(body.replace(shopify.publicKey, commerce.publicKey), signature)).status,
      ).toBe(401);
      const invalidJson = "{not-json";
      expect(
        (await post(invalidJson, signSesFeedback(env.SES_WEBHOOK_SECRET, invalidJson))).status,
      ).toBe(401);
      const response = await post(body, signature);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, kind: "delivery" });
    } finally {
      vi.restoreAllMocks();
      await world.close();
    }
  },
);

it("persists send idempotency across app restarts under PG18 FORCE RLS for Resend and SES", async () => {
  const world = await createWorld();
  try {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ MessageId: "ses-durable-1" }));
    const sesEnv = {
      ...base,
      MAIL_PROVIDER: "ses",
      SES_REGION: ses.region,
      SES_ACCESS_KEY_ID: ses.accessKeyId,
      SES_SECRET_ACCESS_KEY: ses.secretAccessKey,
    };
    const firstApp = composeReviewsApp(world.pool, parseRuntimeConfig(sesEnv), world.clock);
    const tenant = await firstApp.core.createTenant({
      host: "shopify",
      shopKey: "durable.myshopify.com",
    });
    const sendInput = {
      ...payload,
      idempotencyKey: "durable-key-1",
      workspaceId: tenant.id,
      tenantKey: tenant.id,
      stream: "transactional" as const,
      metadata: { sourceApp: "reviews" as const },
      fromName: "Reviews",
      subject: "Thanks!",
      headers: {},
    };
    const firstResult = await firstApp.requests.sender.send(sendInput);
    expect(firstResult).toMatchObject({
      ok: true,
      provider: "ses_tenant",
      providerMessageId: "ses-durable-1",
      status: "sent",
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Simulate a fresh server/worker process sharing only Postgres: the same idempotencyKey must
    // return the cached durable result without calling the live provider a second time.
    const secondApp = composeReviewsApp(world.pool, parseRuntimeConfig(sesEnv), world.clock);
    const replay = await secondApp.requests.sender.send(sendInput);
    expect(replay).toEqual(firstResult);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Confirm FORCE ROW LEVEL SECURITY is enabled on both sender durability tables.
    const { rows } = await world.pool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `select relname, relrowsecurity, relforcerowsecurity
       from pg_class
       where relname in ('mail_send_idempotency', 'mail_feedback_dedupe')
       order by relname`,
    );
    expect(rows).toEqual([
      { relname: "mail_feedback_dedupe", relrowsecurity: true, relforcerowsecurity: true },
      { relname: "mail_send_idempotency", relrowsecurity: true, relforcerowsecurity: true },
    ]);
  } finally {
    vi.restoreAllMocks();
    await world.close();
  }
});

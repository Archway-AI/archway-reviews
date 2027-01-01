import {
  SHOPIFY_DEPLOYMENT,
  Secret,
  createMemoryTokenCustody,
  parseShopDomain,
  parseTenantKey,
} from "@archwayai/host-kit";
import { randomSecret, signedWebhook } from "@archwayai/host-kit/testing";
import {
  ActiveDispatchInFlightError,
  CaptureMailProvider,
  type FeedbackResult,
  type MailProviderSendPayload,
} from "@archwayai/sender-port";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import pg from "pg";
import { assert, describe, expect, it, vi } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { signSesFeedback } from "../../src/api/webhooks.ts";
import { signAwsV4Request } from "../../src/domain/aws-sigv4.ts";
import { signCloudflareStreamWebhook } from "../../src/domain/video-processing.ts";
import { parseRuntimeConfig, resolveClientIp } from "../../src/runtime/config.ts";
import {
  composeReviewsApp,
  createNodeReviewsServer,
  DatabaseRoleError,
  databaseRoleProblems,
  httpWorkerEnv,
  startFromEnv,
} from "../../src/runtime/server.ts";
import {
  createResendMailProvider,
  createSesMailProvider,
} from "../../src/service/mail-providers.ts";
import { createPgFeedbackDedupeStore } from "../../src/service/sender-stores.ts";
import * as tokenCustody from "../../src/store/token-custody.ts";
import { createWorld, lead, reviewInput, TestClock } from "../support/world.ts";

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
    const [call] = fetchImpl.mock.calls;
    assert.isDefined(call);
    const req = new Request(...call);
    expect(req.url).toBe("https://api.resend.com/emails");
    expect(req.method).toBe("POST");
    expect(req.headers.get("authorization")).toBe(`Bearer ${apiKey}`);
    expect(req.headers.get("idempotency-key")).toBe(payload.idempotencyKey);
    expect(req.headers.get("content-type")).toBe("application/json");
    expect(await req.json()).toEqual({
      from: '"Reviews Team" <reviews@example.org>',
      to: [payload.toEmail],
      reply_to: payload.replyTo,
      subject: "Thanks!",
      html: payload.html,
      text: payload.text,
      headers: { ...payload.headers, "X-Custom": "okBcc: injected@example.org" },
      tags: [{ name: "workspace_id", value: payload.workspaceId }],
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
    const [call] = fetchImpl.mock.calls;
    assert.isDefined(call);
    const req = new Request(...call);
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
      const part = parts[index];
      assert.isDefined(part);
      const [headers, encoded] = part.split("\r\n\r\n");
      assert.isDefined(encoded);
      expect(headers).toContain(`Content-Type: text/${type}`);
      expect(headers).toContain("Content-Transfer-Encoding: base64");
      expect(Buffer.from(encoded, "base64").toString()).toBe(value);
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
  DEFAULT_SENDER_DOMAIN: "reviews.example.org",
};
const resendWebhookKeyBytes = randomBytes(32);
const resendWebhookSecret = `whsec_${resendWebhookKeyBytes.toString("base64")}`;

function signResendWebhook(
  secretBytes: Buffer,
  id: string,
  timestampSec: number,
  body: string,
): Record<string, string> {
  const sig = createHmac("sha256", secretBytes)
    .update(`${id}.${timestampSec}.${body}`)
    .digest("base64");
  return {
    "svix-id": id,
    "svix-timestamp": String(timestampSec),
    "svix-signature": `v1,${sig}`,
  };
}

const env = {
  ...base,
  MAIL_PROVIDER: "resend",
  RESEND_API_KEY: apiKey,
  RESEND_WEBHOOK_SECRET: resendWebhookSecret,
  SHOPIFY_CLIENT_ID: "shopify-client",
  SHOPIFY_CLIENT_SECRET: randomSecret(),
  COMMERCE_CLIENT_ID: "commerce-client",
  COMMERCE_CLIENT_SECRET: randomSecret(),
  COMMERCE_API_ORIGIN: "https://commerce.example.org",
  COMMERCE_SCOPES: "read_orders, read_customers",
};

const sesEnv = {
  ...base,
  MAIL_PROVIDER: "ses",
  SES_REGION: ses.region,
  SES_ACCESS_KEY_ID: ses.accessKeyId,
  SES_SECRET_ACCESS_KEY: ses.secretAccessKey,
  SES_WEBHOOK_SECRET: randomSecret(),
};

const campaignsWorkspaceId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const campaignsTenantId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const campaignsEnv = {
  ...base,
  MAIL_PROVIDER: "campaigns",
  CAMPAIGNS_BASE_URL: "https://campaigns.example.org",
  CAMPAIGNS_ADMIN_KEY: randomSecret(),
  EMAIL_OPT_OUT_WORKSPACE_BINDINGS_JSON: JSON.stringify({
    [campaignsWorkspaceId]: campaignsTenantId,
  }),
};

describe("Campaigns runtime configuration", () => {
  it("requires shared workspace bindings even with the opt-out webhook disabled", () => {
    const config = parseRuntimeConfig(campaignsEnv);
    expect(config.emailOptOut).toBeUndefined();
    expect(config.mail).toMatchObject({
      provider: "campaigns",
      workspaceIdsByTenant: new Map([[campaignsTenantId, campaignsWorkspaceId]]),
    });
    expect(() =>
      parseRuntimeConfig({ ...campaignsEnv, EMAIL_OPT_OUT_WORKSPACE_BINDINGS_JSON: undefined }),
    ).toThrow("EMAIL_OPT_OUT_WORKSPACE_BINDINGS_JSON");
  });

  it("allows a production HTTPS origin and development loopback HTTP", () => {
    expect(
      parseRuntimeConfig({
        ...campaignsEnv,
        NODE_ENV: "production",
        ALLOW_IN_MEMORY_MEDIA: "true",
      }).mail,
    ).toMatchObject({
      provider: "campaigns",
      baseUrl: campaignsEnv.CAMPAIGNS_BASE_URL,
      allowLoopbackHttp: false,
    });
    expect(
      parseRuntimeConfig({ ...campaignsEnv, CAMPAIGNS_BASE_URL: "http://127.0.0.1:8080" }).mail,
    ).toMatchObject({
      provider: "campaigns",
      baseUrl: "http://127.0.0.1:8080",
      allowLoopbackHttp: true,
    });
    expect(() =>
      parseRuntimeConfig({
        ...campaignsEnv,
        NODE_ENV: "production",
        CAMPAIGNS_BASE_URL: "http://127.0.0.1:8080",
      }),
    ).toThrow("CAMPAIGNS_BASE_URL");
  });

  it.each([
    undefined,
    "http://campaigns.example.org",
    "http://10.0.0.1",
    "https://campaigns.example.org/path",
    "https://campaigns.example.org?query",
    "https://campaigns.example.org#fragment",
    "https://account@campaigns.example.org",
  ])("rejects invalid Campaigns origins (%#)", (CAMPAIGNS_BASE_URL) => {
    expect(() => parseRuntimeConfig({ ...campaignsEnv, CAMPAIGNS_BASE_URL })).toThrow(
      "CAMPAIGNS_BASE_URL",
    );
  });

  it.each([undefined, "too-short", "REPLACE_WITH_CAMPAIGNS_ADMIN_KEY", "CHANGE_ME_CAMPAIGNS"])(
    "rejects invalid Campaigns credentials (%#)",
    (CAMPAIGNS_ADMIN_KEY) => {
      expect(() => parseRuntimeConfig({ ...campaignsEnv, CAMPAIGNS_ADMIN_KEY })).toThrow(
        "CAMPAIGNS_ADMIN_KEY",
      );
    },
  );
});

describe("Email opt-out runtime configuration", () => {
  const workspaceId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const tenantId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const optOutEnv = {
    ...base,
    EMAIL_OPT_OUT_WEBHOOK_SECRET: randomSecret(),
    EMAIL_OPT_OUT_WORKSPACE_BINDINGS_JSON: JSON.stringify({ [workspaceId]: tenantId }),
  };

  it("uses canonical workspace and tenant UUIDs with either binding format", () => {
    expect(parseRuntimeConfig(base).emailOptOut).toBeUndefined();
    for (const bindings of [
      { [workspaceId.toUpperCase()]: tenantId.toUpperCase() },
      [{ workspaceId: workspaceId.toUpperCase(), tenantId: tenantId.toUpperCase() }],
    ]) {
      const config = parseRuntimeConfig({
        ...optOutEnv,
        EMAIL_OPT_OUT_WORKSPACE_BINDINGS_JSON: JSON.stringify(bindings, null, 2),
      });
      expect(config.emailOptOut?.tenantIdsByWorkspace).toEqual(new Map([[workspaceId, tenantId]]));
    }
  });

  it.each([
    ["EMAIL_OPT_OUT_WEBHOOK_SECRET", undefined],
    ["EMAIL_OPT_OUT_WEBHOOK_SECRET", "short"],
    ["EMAIL_OPT_OUT_WEBHOOK_SECRET", "é".repeat(16)],
    ["EMAIL_OPT_OUT_WEBHOOK_SECRET", "REPLACE_WITH_EMAIL_OPT_OUT_WEBHOOK_SECRET"],
    ["EMAIL_OPT_OUT_WORKSPACE_BINDINGS_JSON", undefined],
  ] as const)("requires both settings and validates the secret (%#)", (name, value) => {
    expect(() => parseRuntimeConfig({ ...optOutEnv, [name]: value })).toThrow(name);
  });

  it.each([
    "{",
    "null",
    "42",
    JSON.stringify({ "not-a-workspace": tenantId }),
    JSON.stringify({ [workspaceId]: "not-a-tenant" }),
    JSON.stringify([{ workspaceId, tenantId: 42 }]),
    JSON.stringify([{ workspaceId, tenantId, customerId: tenantId }]),
    JSON.stringify([
      { workspaceId, tenantId },
      { workspaceId: workspaceId.toUpperCase(), tenantId },
    ]),
    JSON.stringify({
      [workspaceId]: tenantId,
      "cccccccc-cccc-4ccc-8ccc-cccccccccccc": tenantId.toUpperCase(),
    }),
  ])("rejects malformed or ambiguous workspace bindings (%#)", (bindings) => {
    expect(() =>
      parseRuntimeConfig({ ...optOutEnv, EMAIL_OPT_OUT_WORKSPACE_BINDINGS_JSON: bindings }),
    ).toThrow("EMAIL_OPT_OUT_WORKSPACE_BINDINGS_JSON");
  });
});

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
    "write_discounts",
  ]);
  expect(config.commerce?.scopes).toEqual(["read_orders", "read_customers"]);
  expect(config.sesWebhookSecret).toBeUndefined();
  expect(parseRuntimeConfig(sesEnv).sesWebhookSecret).toBe(sesEnv.SES_WEBHOOK_SECRET);
  expect(
    parseRuntimeConfig({
      ...sesEnv,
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

it("validates optional cache settings, preserving a zero browser lifetime", () => {
  expect(parseRuntimeConfig(base)).toMatchObject({
    mediaCacheMaxAgeSec: 300,
    shopifyApiVersion: "2026-10",
  });
  const config = parseRuntimeConfig({
    ...base,
    MEDIA_CACHE_MAX_AGE_SEC: "0",
    CDN_PURGE_PROVIDER: "fastly",
    CDN_FASTLY_SERVICE_ID: "service_1",
    CDN_FASTLY_API_KEY: apiKey,
    CDN_FASTLY_ENDPOINT: "http://localhost:1234/api",
  });
  expect(config.mediaCacheMaxAgeSec).toBe(0);
  expect(config.cdnPurge).toEqual({
    provider: "fastly",
    serviceId: "service_1",
    apiKey,
    endpoint: "http://localhost:1234/api",
  });
});

describe("runtime credentials and providers", () => {
  it.each(["http://localhost:3030/revalidate", "http://10.0.0.7/revalidate"])(
    "allows an operator storefront at %s",
    (revalidateUrl) => {
      const { storefrontRevalidate } = parseRuntimeConfig({
        ...base,
        STOREFRONT_REVALIDATE_URL: revalidateUrl,
        STOREFRONT_REVALIDATE_SECRET: randomSecret(),
      });
      expect(storefrontRevalidate?.allowPrivateEndpoint).toBe(true);
      expect(storefrontRevalidate?.revalidateUrl).toBe(revalidateUrl);
    },
  );

  const mediaEnv = {
    MEDIA_S3_ENDPOINT: "https://storage.example.org",
    MEDIA_S3_BUCKET: "reviews",
    MEDIA_S3_REGION: "auto",
    MEDIA_S3_ACCESS_KEY_ID: "example",
    MEDIA_S3_SECRET_ACCESS_KEY: randomSecret(),
  };
  it.each([
    [env, "SHOPIFY_CLIENT_ID"],
    [env, "SHOPIFY_CLIENT_SECRET"],
    [env, "COMMERCE_CLIENT_ID"],
    [env, "COMMERCE_CLIENT_SECRET"],
    [env, "RESEND_API_KEY"],
    [sesEnv, "SES_ACCESS_KEY_ID"],
    [sesEnv, "SES_SECRET_ACCESS_KEY"],
    [mediaEnv, "MEDIA_S3_ACCESS_KEY_ID"],
    [mediaEnv, "MEDIA_S3_SECRET_ACCESS_KEY"],
    [{ AI_PROVIDER: "openai", AI_API_KEY: apiKey }, "AI_MODEL"],
  ] as const)("rejects placeholder credentials in $1", (settings, name) => {
    for (const value of ["REPLACE_WITH_filler", "change_me"]) {
      expect(() => parseRuntimeConfig({ ...base, ...settings, [name]: value })).toThrow(name);
    }
  });

  it.each([
    "postgresql://change_me.example.org/reviews",
    "postgres://app:REPLACE_WITH_filler@localhost/reviews",
    "postgresql://app:%43HANGE_ME@localhost/reviews",
    "postgres://app:%ZZ@localhost/reviews",
    "postgresql://localhost/reviews?password=CHANGE_ME",
    "postgresql://localhost/reviews?host=REPLACE_WITH_database",
  ])("rejects placeholder or malformed database credentials (%#)", (databaseUrl) => {
    expect(() => parseRuntimeConfig({ ...base, DATABASE_URL: databaseUrl })).toThrow(
      /^Invalid or missing DATABASE_URL$/,
    );
  });

  it.each([
    ["MAIL_PROVIDER", "resend", "SES_REGION"],
    ["MAIL_PROVIDER", "resend", "SES_ENDPOINT"],
    ["MAIL_PROVIDER", "resend", "SES_ACCESS_KEY_ID"],
    ["MAIL_PROVIDER", "resend", "SES_SECRET_ACCESS_KEY"],
    ["MAIL_PROVIDER", "resend", "SES_CONFIGURATION_SET"],
    ["MAIL_PROVIDER", "resend", "SES_WEBHOOK_SECRET"],
    ["MAIL_PROVIDER", "ses", "RESEND_API_KEY"],
    ["MAIL_PROVIDER", "ses", "RESEND_WEBHOOK_SECRET"],
    ["MAIL_PROVIDER", "resend", "CAMPAIGNS_BASE_URL"],
    ["MAIL_PROVIDER", "resend", "CAMPAIGNS_ADMIN_KEY"],
    ["MAIL_PROVIDER", "ses", "CAMPAIGNS_BASE_URL"],
    ["MAIL_PROVIDER", "ses", "CAMPAIGNS_ADMIN_KEY"],
    ["MAIL_PROVIDER", "campaigns", "RESEND_API_KEY"],
    ["MAIL_PROVIDER", "campaigns", "RESEND_WEBHOOK_SECRET"],
    ["MAIL_PROVIDER", "campaigns", "SES_REGION"],
    ["MAIL_PROVIDER", "campaigns", "SES_ENDPOINT"],
    ["MAIL_PROVIDER", "campaigns", "SES_ACCESS_KEY_ID"],
    ["MAIL_PROVIDER", "campaigns", "SES_SECRET_ACCESS_KEY"],
    ["MAIL_PROVIDER", "campaigns", "SES_CONFIGURATION_SET"],
    ["MAIL_PROVIDER", "campaigns", "SES_WEBHOOK_SECRET"],
    ["CDN_PURGE_PROVIDER", "fastly", "CDN_CLOUDFLARE_ZONE_ID"],
    ["CDN_PURGE_PROVIDER", "fastly", "CDN_CLOUDFLARE_API_TOKEN"],
    ["CDN_PURGE_PROVIDER", "fastly", "CDN_CLOUDFLARE_ENDPOINT"],
    ["CDN_PURGE_PROVIDER", "cloudflare", "CDN_FASTLY_API_KEY"],
    ["CDN_PURGE_PROVIDER", "cloudflare", "CDN_FASTLY_SERVICE_ID"],
    ["CDN_PURGE_PROVIDER", "cloudflare", "CDN_FASTLY_ENDPOINT"],
  ] as const)("rejects orphaned $2 and its use with $1", (name, provider, key) => {
    for (const selection of [undefined, provider]) {
      expect(() => parseRuntimeConfig({ ...base, [name]: selection, [key]: "" })).toThrow(
        `Invalid or missing ${name} (unexpected ${key})`,
      );
    }
  });

  it("ignores unrelated platform settings", () => {
    const config = parseRuntimeConfig({
      ...base,
      SES_PLATFORM: "on",
      RESEND_REGION: "us",
      CDN_FASTLY_HOSTNAME: "platform",
    });
    expect(config.mail).toBeUndefined();
    expect(config.cdnPurge).toBeUndefined();
  });
});

describe("trusted proxy hops", () => {
  const peer = "192.0.2.1";
  it("ignores forwarded addresses by default", () => {
    const { trustProxyHops } = parseRuntimeConfig(base);
    expect(trustProxyHops).toBe(0);
    expect(resolveClientIp(peer, "203.0.113.5", trustProxyHops)).toBe(peer);
  });
  it("counts trusted hops from the right, ignoring any untrusted prefix", () => {
    const chain = "203.0.113.5, 2001:db8::1, 192.0.2.2";
    expect(resolveClientIp(peer, chain, 1)).toBe("192.0.2.2");
    expect(resolveClientIp(peer, chain, 2)).toBe("2001:db8:0:0::/64");
    expect(resolveClientIp(peer, chain, 3)).toBe("203.0.113.5");
  });
  it("falls back to the socket address on incomplete or invalid chains", () => {
    for (const chain of [
      undefined,
      null,
      "",
      "192.0.2.2",
      "unknown, 192.0.2.2",
      "203.0.113.5, ",
      "203.0.113.5, bad",
    ]) {
      expect(resolveClientIp(peer, chain, 2)).toBe(peer);
    }
    expect(resolveClientIp(undefined, "203.0.113.5", 1)).toBe("unknown");
    expect(resolveClientIp("invalid", "203.0.113.5", 1)).toBe("unknown");
    for (const hops of [-1, 1.5, 11]) {
      expect(resolveClientIp(peer, "203.0.113.5", hops)).toBe(peer);
    }
  });
  it("defaults the database pool to twenty connections and accepts one through one hundred", () => {
    expect(parseRuntimeConfig(base).databasePoolMax).toBe(20);
    for (const max of ["2", "20", "100"]) {
      expect(parseRuntimeConfig({ ...base, DATABASE_POOL_MAX: max }).databasePoolMax).toBe(
        Number(max),
      );
    }
    const withoutMaintenance = { ...base, REVIEWS_DISABLE_BACKGROUND_WORKER: "true" };
    expect(
      parseRuntimeConfig({ ...withoutMaintenance, DATABASE_POOL_MAX: "1" }).databasePoolMax,
    ).toBe(1);
    for (const max of ["0", "-1", "1.5", "101", "", "ten", "1e2"]) {
      expect(() => parseRuntimeConfig({ ...base, DATABASE_POOL_MAX: max })).toThrow(
        "DATABASE_POOL_MAX",
      );
    }
  });
  it("serves from one process by default and accepts one through thirty-two HTTP workers", () => {
    expect(parseRuntimeConfig(base)).toMatchObject({ httpWorkers: 1, backgroundWorker: true });
    for (const workers of ["1", "4", "32"]) {
      const clustered = { ...base, MEDIA_STORAGE_DIR: "/srv/reviews-media", HTTP_WORKERS: workers };
      expect(parseRuntimeConfig(clustered).httpWorkers).toBe(Number(workers));
    }
    for (const workers of ["0", "-1", "2.5", "33", "", "four", "1e1", " 2"]) {
      expect(() => parseRuntimeConfig({ ...base, HTTP_WORKERS: workers })).toThrow("HTTP_WORKERS");
    }
    expect(
      parseRuntimeConfig({ ...base, REVIEWS_DISABLE_BACKGROUND_WORKER: "true" }).backgroundWorker,
    ).toBe(false);
    expect(
      parseRuntimeConfig({ ...base, REVIEWS_DISABLE_BACKGROUND_WORKER: "false" }).backgroundWorker,
    ).toBe(true);
    expect(() => parseRuntimeConfig({ ...base, REVIEWS_DISABLE_BACKGROUND_WORKER: "yes" })).toThrow(
      "REVIEWS_DISABLE_BACKGROUND_WORKER",
    );
  });
  it("runs maintenance in the first cluster worker only", () => {
    const clusterEnv = { ...base, MEDIA_STORAGE_DIR: "/srv/reviews-media", HTTP_WORKERS: "3" };
    expect(httpWorkerEnv(clusterEnv, 1)).toBe(clusterEnv);
    expect(parseRuntimeConfig(httpWorkerEnv(clusterEnv, 1)).backgroundWorker).toBe(true);
    for (const index of [2, 3]) {
      expect(parseRuntimeConfig(httpWorkerEnv(clusterEnv, index)).backgroundWorker).toBe(false);
    }
  });
  it("accepts only zero through ten trusted hops", () => {
    for (const hops of ["0", "10"]) {
      expect(parseRuntimeConfig({ ...base, TRUST_PROXY_HOPS: hops }).trustProxyHops).toBe(
        Number(hops),
      );
    }
    for (const hops of ["-1", "1.5", "11", "", "true"]) {
      expect(() => parseRuntimeConfig({ ...base, TRUST_PROXY_HOPS: hops })).toThrow(
        "TRUST_PROXY_HOPS",
      );
    }
  });
});

describe("runtime AI and token custody", () => {
  const aiEnv = {
    AI_PROVIDER: "openai",
    AI_API_KEY: apiKey,
    AI_MODEL: "vendor/model:2026-12@1",
  };

  it("keeps AI optional", () => {
    expect(parseRuntimeConfig(base).ai).toBeUndefined();
  });

  it("ignores AI_ variables that belong to the host platform", () => {
    const platformEnv = { AI_AGENT: "1", AI_GATEWAY_API_KEY: "abc" };
    expect(parseRuntimeConfig({ ...base, ...platformEnv }).ai).toBeUndefined();
    expect(parseRuntimeConfig({ ...base, ...aiEnv, ...platformEnv }).ai).toMatchObject({
      provider: "openai",
    });
    expect(() => parseRuntimeConfig({ ...base, ...platformEnv, AI_API_KEY: apiKey })).toThrow(
      "AI_PROVIDER",
    );
  });

  it.each(["anthropic", "openai"])("parses AI configuration for %s", (provider) => {
    const ai = parseRuntimeConfig({ ...base, ...aiEnv, AI_PROVIDER: provider }).ai;
    expect(ai).toMatchObject({
      provider,
      model: aiEnv.AI_MODEL,
      timeoutMs: 20_000,
    });
    expect(ai?.apiKey === apiKey).toBe(true);
  });

  it.each([1_000, 120_000])("accepts timeout %i and an optional base URL", (timeoutMs) => {
    const baseUrl = "https://ai.example.org/proxy";
    expect(
      parseRuntimeConfig({
        ...base,
        ...aiEnv,
        AI_BASE_URL: baseUrl,
        AI_TIMEOUT_MS: String(timeoutMs),
      }).ai,
    ).toMatchObject({ timeoutMs, baseUrl });
  });

  it.each([
    [{ AI_PROVIDER: undefined, AI_API_KEY: apiKey }, "AI_PROVIDER"],
    [
      { AI_PROVIDER: undefined, AI_MODEL: undefined, AI_API_KEY: undefined, AI_TIMEOUT_MS: "" },
      "AI_PROVIDER",
    ],
    [{ AI_PROVIDER: "other" }, "AI_PROVIDER"],
    [{ AI_PROVIDER: "" }, "AI_PROVIDER"],
    [{ AI_API_KEY: undefined }, "AI_API_KEY"],
    [{ AI_API_KEY: "" }, "AI_API_KEY"],
    [{ AI_API_KEY: "short" }, "AI_API_KEY"],
    [{ AI_API_KEY: "REPLACE_WITH_AI_API_KEY" }, "AI_API_KEY"],
    [{ AI_API_KEY: "change_me_ai_api_key" }, "AI_API_KEY"],
    [{ AI_MODEL: undefined }, "AI_MODEL"],
    [{ AI_MODEL: "bad model" }, "AI_MODEL"],
    [{ AI_MODEL: "a".repeat(129) }, "AI_MODEL"],
    [{ AI_BASE_URL: "http://ai.example.org" }, "AI_BASE_URL"],
    [{ AI_BASE_URL: "https://ai.example.org/?secret=fixture" }, "AI_BASE_URL"],
    [{ AI_TIMEOUT_MS: "999" }, "AI_TIMEOUT_MS"],
    [{ AI_TIMEOUT_MS: "120001" }, "AI_TIMEOUT_MS"],
    [{ AI_TIMEOUT_MS: "1000.5" }, "AI_TIMEOUT_MS"],
  ] as const)("rejects invalid AI configuration (%#)", (overrides, name) => {
    expect(() => parseRuntimeConfig({ ...base, ...aiEnv, ...overrides })).toThrow(name);
  });

  it("uses PostgreSQL token custody unless an override is supplied", async () => {
    const pool = new pg.Pool();
    const clock = new TestClock();
    const config = parseRuntimeConfig(base);
    const createCustody = vi.spyOn(tokenCustody, "createPostgresTokenCustody");
    try {
      composeReviewsApp(pool, config, clock);
      expect(createCustody).toHaveBeenCalledExactlyOnceWith({
        pool,
        clock,
        keyring: config.keyring,
      });

      createCustody.mockClear();
      composeReviewsApp(pool, config, clock, { custody: createMemoryTokenCustody() });
      expect(createCustody).not.toHaveBeenCalled();
    } finally {
      createCustody.mockRestore();
      await pool.end();
    }
  });

  it("enables the configured AI providers for the app and MCP and keeps per-provider overrides", async () => {
    const pool = new pg.Pool();
    const config = parseRuntimeConfig({ ...base, ...aiEnv });
    const summary = {
      summaryText: "Buyers value the durable fabric.",
      positiveThemes: ["Durable fabric"],
      criticalThemes: [],
    };
    const draftBody = "Thank you for sharing your feedback.";
    const send = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({ choices: [{ message: { content: JSON.stringify(summary) } }] }),
      )
      .mockResolvedValueOnce(
        Response.json({ choices: [{ message: { content: JSON.stringify({ draftBody }) } }] }),
      );
    try {
      const deps = composeReviewsApp(pool, config, undefined, {
        aiFetch: (url, init) => fetch(url, init),
      });
      expect(deps.mcp.listTools().map(({ name }) => name)).toEqual(
        expect.arrayContaining(["reviews_ai_summary_generate", "reviews_ai_reply_draft"]),
      );
      const review = {
        id: "review-1",
        revision: 1,
        rating: 5,
        title: "Durable",
        body: "Fabric holds up well.",
      };
      await expect(deps.aiSummarizeProvider?.([review])).resolves.toMatchObject(summary);
      await expect(deps.aiDraftProvider?.(review)).resolves.toBe(draftBody);
      expect(send.mock.calls.map(([url]) => url)).toEqual([
        "https://api.openai.com/v1/chat/completions",
        "https://api.openai.com/v1/chat/completions",
      ]);

      const aiDraftProvider = vi.fn(async () => "Injected draft.");
      const overridden = composeReviewsApp(pool, config, undefined, { aiDraftProvider });
      expect(overridden.aiDraftProvider).toBe(aiDraftProvider);
      expect(overridden.aiSummarizeProvider).toBeTypeOf("function");
    } finally {
      send.mockRestore();
      await pool.end();
    }
  });
});

describe("runtime video processing", () => {
  const cloudflareEnv = {
    VIDEO_PROVIDER: "cloudflare_stream",
    VIDEO_CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    VIDEO_CLOUDFLARE_API_TOKEN: "cf-stream-token_1",
    VIDEO_CLOUDFLARE_WEBHOOK_SECRET: "cf-webhook-secret-123",
  };
  const muxEnv = {
    VIDEO_PROVIDER: "mux",
    VIDEO_MUX_TOKEN_ID: "01234567-89ab-4cde-8f01-23456789abcd",
    VIDEO_MUX_TOKEN_SECRET: "mux-token-secret",
    VIDEO_MUX_WEBHOOK_SECRET: "mux-webhook-secret-12",
  };

  it("keeps video optional", () => {
    expect(parseRuntimeConfig(base).video).toBeUndefined();
  });

  it("ignores VIDEO_ variables that belong to the host platform", () => {
    const platformEnv = { VIDEO_CODEC: "h264", VIDEO_DEVICE: "/dev/video0" };
    expect(parseRuntimeConfig({ ...base, ...platformEnv }).video).toBeUndefined();
    expect(parseRuntimeConfig({ ...base, ...cloudflareEnv, ...platformEnv }).video).toMatchObject({
      provider: "cloudflare_stream",
    });
    expect(parseRuntimeConfig({ ...base, ...muxEnv, ...platformEnv }).video).toMatchObject({
      provider: "mux",
    });
    expect(() =>
      parseRuntimeConfig({
        ...base,
        ...cloudflareEnv,
        ...platformEnv,
        VIDEO_MUX_TOKEN_ID: muxEnv.VIDEO_MUX_TOKEN_ID,
      }),
    ).toThrow("VIDEO_PROVIDER");
    expect(() =>
      parseRuntimeConfig({
        ...base,
        ...platformEnv,
        VIDEO_MUX_TOKEN_ID: muxEnv.VIDEO_MUX_TOKEN_ID,
      }),
    ).toThrow("VIDEO_PROVIDER");
  });

  it("parses Cloudflare Stream and Mux configurations", () => {
    expect(
      parseRuntimeConfig({
        ...base,
        ...cloudflareEnv,
        VIDEO_CLOUDFLARE_ENDPOINT: "http://localhost:8787/client/v4",
      }).video,
    ).toEqual({
      provider: "cloudflare_stream",
      cloudflareStream: {
        accountId: cloudflareEnv.VIDEO_CLOUDFLARE_ACCOUNT_ID,
        apiToken: cloudflareEnv.VIDEO_CLOUDFLARE_API_TOKEN,
        endpoint: "http://localhost:8787/client/v4",
      },
      webhookSecret: cloudflareEnv.VIDEO_CLOUDFLARE_WEBHOOK_SECRET,
    });
    expect(
      parseRuntimeConfig({ ...base, ...muxEnv, VIDEO_MUX_WEBHOOK_SECRET: undefined }).video,
    ).toEqual({
      provider: "mux",
      mux: { tokenId: muxEnv.VIDEO_MUX_TOKEN_ID, tokenSecret: muxEnv.VIDEO_MUX_TOKEN_SECRET },
    });
  });

  it.each([
    [{ VIDEO_CLOUDFLARE_API_TOKEN: "dangling" }, "VIDEO_PROVIDER"],
    [{ VIDEO_MUX_WEBHOOK_SECRET: "dangling-secret-123" }, "VIDEO_PROVIDER"],
    [{ ...cloudflareEnv, VIDEO_PROVIDER: "youtube" }, "VIDEO_PROVIDER"],
    [{ ...cloudflareEnv, VIDEO_PROVIDER: "" }, "VIDEO_PROVIDER"],
    [{ ...cloudflareEnv, VIDEO_MUX_TOKEN_ID: muxEnv.VIDEO_MUX_TOKEN_ID }, "VIDEO_PROVIDER"],
    [{ ...cloudflareEnv, VIDEO_CLOUDFLARE_API_TOKEN: undefined }, "VIDEO_CLOUDFLARE_API_TOKEN"],
    [{ ...cloudflareEnv, VIDEO_CLOUDFLARE_ACCOUNT_ID: undefined }, "VIDEO_CLOUDFLARE_ACCOUNT_ID"],
    [{ ...cloudflareEnv, VIDEO_CLOUDFLARE_ACCOUNT_ID: "not-hex" }, "Cloudflare Stream"],
    [
      { ...cloudflareEnv, VIDEO_CLOUDFLARE_ENDPOINT: "http://stream.example.org" },
      "VIDEO_CLOUDFLARE_ENDPOINT",
    ],
    [{ ...muxEnv, VIDEO_MUX_ENDPOINT: "http://mux.example.org/video/v1" }, "VIDEO_MUX_ENDPOINT"],
    [{ ...cloudflareEnv, VIDEO_CLOUDFLARE_WEBHOOK_SECRET: "short" }, "WEBHOOK_SECRET"],
    [
      { ...cloudflareEnv, VIDEO_CLOUDFLARE_WEBHOOK_SECRET: "REPLACE_WITH_WEBHOOK_SECRET" },
      "WEBHOOK_SECRET",
    ],
    [{ ...muxEnv, VIDEO_MUX_TOKEN_SECRET: undefined }, "VIDEO_MUX_TOKEN_SECRET"],
    [{ ...muxEnv, VIDEO_MUX_TOKEN_ID: "not-a-uuid" }, "Mux"],
    [{ ...muxEnv, VIDEO_MUX_WEBHOOK_SECRET: "change_me_mux_secret" }, "VIDEO_MUX_WEBHOOK_SECRET"],
    [
      { ...cloudflareEnv, VIDEO_CLOUDFLARE_API_TOKEN: "REPLACE_WITH_STREAM_API_TOKEN" },
      "VIDEO_CLOUDFLARE_API_TOKEN",
    ],
    [
      { ...cloudflareEnv, VIDEO_CLOUDFLARE_API_TOKEN: "CHANGE_ME_token" },
      "VIDEO_CLOUDFLARE_API_TOKEN",
    ],
    [
      { ...muxEnv, VIDEO_MUX_TOKEN_SECRET: "REPLACE_WITH_MUX_TOKEN_SECRET" },
      "VIDEO_MUX_TOKEN_SECRET",
    ],
    [{ ...muxEnv, VIDEO_MUX_TOKEN_SECRET: "CHANGE_ME_mux_secret" }, "VIDEO_MUX_TOKEN_SECRET"],
  ] as const)("fails closed on partial or invalid video configuration (%#)", (overrides, name) => {
    expect(() => parseRuntimeConfig({ ...base, ...overrides })).toThrow(name);
  });

  it("wires the configured provider's signed webhook route and the admin routes", async () => {
    const pool = new pg.Pool();
    try {
      const unconfigured = createReviewsAppHandler(
        composeReviewsApp(pool, parseRuntimeConfig(base)),
      );
      const post = (handler: typeof unconfigured, path: string, headers = {}) =>
        handler(
          new Request(`https://reviews.example.org${path}`, {
            method: "POST",
            headers,
            body: "{}",
          }),
        );
      expect((await post(unconfigured, "/v1/webhooks/video/mux")).status).toBe(404);
      expect((await post(unconfigured, "/v1/admin/syndication/deliveries/dispatch")).status).toBe(
        401,
      );
      expect((await post(unconfigured, "/v1/admin/shop-app/sync")).status).toBe(404);

      const clock = new TestClock();
      const deps = composeReviewsApp(
        pool,
        parseRuntimeConfig({ ...base, ...cloudflareEnv }),
        clock,
      );
      expect(deps.videoProcessing).toBeDefined();
      const app = createReviewsAppHandler(deps);
      expect((await post(app, "/v1/webhooks/video/cloudflare_stream")).status).toBe(401);
      expect((await post(app, "/v1/webhooks/video/mux")).status).toBe(401);
      const signature = signCloudflareStreamWebhook(
        "{}",
        cloudflareEnv.VIDEO_CLOUDFLARE_WEBHOOK_SECRET,
        Math.floor(clock.now().getTime() / 1000),
      );
      const signed = await post(app, "/v1/webhooks/video/cloudflare_stream", {
        "webhook-signature": signature,
      });
      expect(signed.status).toBe(200);
      expect(await signed.json()).toEqual({ outcome: "ignored" });

      const withShop = composeReviewsApp(pool, parseRuntimeConfig(env));
      expect(withShop.shopAppSync).toBeDefined();
      expect(
        (await post(createReviewsAppHandler(withShop), "/v1/admin/shop-app/sync")).status,
      ).toBe(401);
    } finally {
      await pool.end();
    }
  });
});

it("drains published reviews through configured host, CDN and storefront adapters unless overridden", async () => {
  const world = await createWorld();
  const revalidateUrl = "http://10.0.0.7/revalidate";
  const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({
      success: true,
      data: { metafieldsSet: { metafields: [], userErrors: [] } },
    }),
  );
  try {
    const { id } = await world.liveTenant();
    const { reviewId } = await world.core.submitReview(
      id,
      reviewInput({ subject: { kind: "product", productId: "123" } }),
    );
    await world.decide(id, reviewId, { action: "publish" }, lead, "publish-for-cache");
    const config = parseRuntimeConfig({
      ...env,
      SHOPIFY_API_VERSION: "2027-01",
      CDN_PURGE_PROVIDER: "cloudflare",
      CDN_CLOUDFLARE_ZONE_ID: "zone",
      CDN_CLOUDFLARE_API_TOKEN: apiKey,
      STOREFRONT_REVALIDATE_URL: revalidateUrl,
      STOREFRONT_REVALIDATE_SECRET: randomSecret(),
    });
    const ratingSync = { drainOutbox: vi.fn(async () => 0) };
    expect(composeReviewsApp(world.pool, config, world.clock, { ratingSync }).ratingSync).toBe(
      ratingSync,
    );
    expect(
      composeReviewsApp(world.pool, parseRuntimeConfig(base), world.clock).ratingSync,
    ).toBeUndefined();
    for (const options of [
      {
        SHOPIFY_CLIENT_ID: env.SHOPIFY_CLIENT_ID,
        SHOPIFY_CLIENT_SECRET: env.SHOPIFY_CLIENT_SECRET,
      },
      {
        CDN_PURGE_PROVIDER: "fastly",
        CDN_FASTLY_SERVICE_ID: "service",
        CDN_FASTLY_API_KEY: apiKey,
      },
      {
        STOREFRONT_REVALIDATE_URL: "https://store.example.org/revalidate",
        STOREFRONT_REVALIDATE_SECRET: randomSecret(),
      },
    ]) {
      expect(
        composeReviewsApp(world.pool, parseRuntimeConfig({ ...base, ...options }), world.clock)
          .ratingSync,
      ).toBeDefined();
    }
    const deps = composeReviewsApp(world.pool, config, world.clock, {
      resolveShopSession: async () => ({
        graphqlEndpoint: "https://shop.example.org/admin/api/{version}/graphql.json",
        accessToken: randomSecret(),
      }),
    });
    expect(await deps.ratingSync?.drainOutbox(id)).toBe(4);
    const graphql = "https://shop.example.org/admin/api/2027-01/graphql.json";
    expect(send.mock.calls.map(([url]) => String(url)).toSorted()).toEqual(
      [
        graphql,
        graphql,
        "https://api.cloudflare.com/client/v4/zones/zone/purge_cache",
        revalidateUrl,
      ].toSorted(),
    );
    const widget = send.mock.calls.find(([, init]) => String(init?.body).includes("widget_data"));
    const value = JSON.parse(String(widget?.[1]?.body)).variables.metafields[0].value;
    expect(JSON.parse(value)).toMatchObject({ summary: { count: 1 }, reviews: [{ id: reviewId }] });
  } finally {
    send.mockRestore();
    await world.close();
  }
});

it("keeps the rating job open without reading a grant when the installation belongs to a different shop", async () => {
  const world = await createWorld();
  const custody = createMemoryTokenCustody();
  const getGrant = vi.spyOn(custody, "get");
  const send = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("No upstream access"));
  try {
    const { id } = await world.liveTenant("rating-install.myshopify.com");
    await world.pool.query(
      `insert into host_install (tenant_id, host, deployment, shop_domain, installed_at, updated_at)
       values ($1,'shopify','424242','other-install.myshopify.com',$2,$2)`,
      [id, world.clock.now()],
    );
    const { reviewId } = await world.core.submitReview(
      id,
      reviewInput({ subject: { kind: "product", productId: "123" } }),
    );
    await world.decide(id, reviewId, { action: "publish" }, lead, "mismatch-rating");
    const deps = composeReviewsApp(world.pool, parseRuntimeConfig(env), world.clock, { custody });
    await expect(deps.ratingSync!.drainOutbox(id)).rejects.toThrow("No host session for tenant");
    expect(getGrant).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect((await world.core.outbox(id, { open: true })).map((job) => job.kind)).toContain(
      "sync_rating",
    );
  } finally {
    send.mockRestore();
    getGrant.mockRestore();
    await world.close();
  }
});

it("keeps the Shop App rewrite job open when the token refresh fails for a reason that may pass", async () => {
  const world = await createWorld();
  const shopDomain = "refresh-outage.myshopify.com";
  const parsedShop = parseShopDomain(shopDomain);
  const parsedKey = parseTenantKey({
    kind: "shop",
    host: "shopify",
    deployment: SHOPIFY_DEPLOYMENT,
    shopId: "424242",
  });
  if (!parsedShop.ok || !parsedKey.ok) throw new Error("invalid fixture");
  const tokenEndpoint = { status: 503 };
  const send = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname === "/admin/oauth/access_token") {
      if (tokenEndpoint.status !== 200) {
        return Response.json({ error: "unavailable" }, { status: tokenEndpoint.status });
      }
      return Response.json({
        access_token: randomSecret(),
        scope: "read_orders",
        expires_in: 3600,
        refresh_token: randomSecret(),
        refresh_token_expires_in: 86400,
      });
    }
    if ((await request.text()).includes("widget_data")) world.clock.advance(10 * 60_000);
    return Response.json({ data: { metafieldsSet: { metafields: [], userErrors: [] } } });
  });
  try {
    const { id } = await world.tenant(shopDomain);
    await world.pool.query(
      `insert into host_install (tenant_id, host, deployment, shop_domain, installed_at, updated_at)
       values ($1, 'shopify', '424242', $2, $3, $3)`,
      [id, shopDomain, world.clock.now()],
    );
    const custody = createMemoryTokenCustody();
    const now = world.clock.now().getTime();
    await custody.put(
      { tenant: parsedKey.value, app: "reviews" },
      {
        mode: "expiring",
        shop: parsedShop.value,
        host: "shopify",
        deployment: SHOPIFY_DEPLOYMENT,
        accessToken: new Secret(randomSecret()),
        refreshToken: new Secret(randomSecret()),
        expiresAt: new Date(now + 40 * 60_000),
        refreshTokenExpiresAt: new Date(now + 86_400_000),
        scopes: ["read_orders"],
        obtainedAt: new Date(now),
        grantId: "grant-1",
      },
    );
    const { reviewId } = await world.core.submitReview(
      id,
      reviewInput({ subject: { kind: "product", productId: "123" } }),
    );
    await world.decide(id, reviewId, { action: "publish" }, lead, "publish-for-refresh");
    await world.core.setReviewAffiliation(id, reviewId, {
      actor: lead,
      affiliation: "employee",
      reason: "Works here",
      commandId: "affiliation-for-refresh",
    });
    const deps = composeReviewsApp(
      world.pool,
      parseRuntimeConfig({ ...env, SHOPIFY_API_VERSION: "2027-01" }),
      world.clock,
      { custody },
    );
    const openKinds = async () =>
      (await world.core.outbox(id, { open: true })).map((job) => job.kind);

    await expect(deps.ratingSync?.drainOutbox(id)).rejects.toMatchObject({
      code: "refresh_failed",
    });
    expect(await openKinds()).toContain("rewrite_widget_metafield");
    expect(await openKinds()).not.toContain("sync_rating");

    tokenEndpoint.status = 200;
    await deps.ratingSync?.drainOutbox(id);
    expect(await openKinds()).not.toContain("rewrite_widget_metafield");
  } finally {
    send.mockRestore();
    await world.close();
  }
});

it.each([
  [{ CDN_PURGE_PROVIDER: "other" }, "CDN_PURGE_PROVIDER"],
  [{ CDN_PURGE_PROVIDER: "fastly", CDN_FASTLY_SERVICE_ID: "service" }, "CDN_FASTLY_API_KEY"],
  [
    {
      CDN_PURGE_PROVIDER: "cloudflare",
      CDN_CLOUDFLARE_ZONE_ID: "../zone",
      CDN_CLOUDFLARE_API_TOKEN: apiKey,
    },
    "CDN_CLOUDFLARE_ZONE_ID",
  ],
  [{ STOREFRONT_REVALIDATE_SECRET: randomSecret() }, "STOREFRONT_REVALIDATE_URL"],
  [
    {
      STOREFRONT_REVALIDATE_URL: "ftp://store.internal",
      STOREFRONT_REVALIDATE_SECRET: randomSecret(),
    },
    "STOREFRONT_REVALIDATE_URL",
  ],
  [{ APP_BASE_URL: "http://10.0.0.7" }, "APP_BASE_URL"],
  [{ STOREFRONT_REVALIDATE_URL: "https://example.org" }, "STOREFRONT_REVALIDATE_SECRET"],
  [
    {
      STOREFRONT_REVALIDATE_URL: "https://example.org",
      STOREFRONT_REVALIDATE_SECRET: "CHANGE_ME_" + "x".repeat(32),
    },
    "STOREFRONT_REVALIDATE_SECRET",
  ],
  [{ SHOPIFY_API_VERSION: "latest" }, "SHOPIFY_API_VERSION"],
  [{ MEDIA_CACHE_MAX_AGE_SEC: "-1" }, "MEDIA_CACHE_MAX_AGE_SEC"],
  [{ MEDIA_CACHE_MAX_AGE_SEC: "3601" }, "MEDIA_CACHE_MAX_AGE_SEC"],
  [{ MEDIA_CACHE_MAX_AGE_SEC: "1.5" }, "MEDIA_CACHE_MAX_AGE_SEC"],
  [{ MAIL_PROVIDER: "unknown" }, "MAIL_PROVIDER"],
  [{ MAIL_PROVIDER: "resend" }, "RESEND_API_KEY"],
  [
    { MAIL_PROVIDER: "ses", SES_REGION: "us-east-1", SES_ACCESS_KEY_ID: "example" },
    "SES_SECRET_ACCESS_KEY",
  ],
  [{ ...sesEnv, SES_WEBHOOK_SECRET: "short" }, "SES_WEBHOOK_SECRET"],
  [{ ...env, RESEND_WEBHOOK_SECRET: "whsec_c2hvcnQ=" }, "RESEND_WEBHOOK_SECRET"],
  [{ SHOPIFY_CLIENT_ID: "example" }, "SHOPIFY_CLIENT_SECRET"],
  [
    { COMMERCE_CLIENT_ID: "example", COMMERCE_CLIENT_SECRET: randomSecret() },
    "COMMERCE_API_ORIGIN",
  ],
  [{ ...env, COMMERCE_SHOP_DOMAIN: "not a shop" }, "COMMERCE_SHOP_DOMAIN"],
  [{ ...env, COMMERCE_SHOP_CREDENTIALS_JSON: "[]" }, "COMMERCE_SHOP_CREDENTIALS_JSON"],
  [
    {
      ...env,
      COMMERCE_SHOP_CREDENTIALS_JSON: JSON.stringify({
        "Store.myshopify.com": { clientId: "a", clientSecret: randomSecret() },
      }),
    },
    "COMMERCE_SHOP_CREDENTIALS_JSON",
  ],
  [
    {
      ...env,
      COMMERCE_SHOP_CREDENTIALS_JSON: JSON.stringify({
        "a.myshopify.com": { clientId: "a", clientSecret: "REPLACE_WITH_SECRET" },
      }),
    },
    "COMMERCE_SHOP_CREDENTIALS_JSON",
  ],
  [
    {
      ...env,
      COMMERCE_SHOP_DOMAIN: "a.myshopify.com",
      COMMERCE_SHOP_CREDENTIALS_JSON: JSON.stringify({
        "b.myshopify.com": { clientId: "b", clientSecret: env.COMMERCE_CLIENT_SECRET },
      }),
    },
    "COMMERCE_SHOP_CREDENTIALS_JSON",
  ],
] as const)("rejects incomplete or invalid settings for $1", (overrides, name) => {
  expect(() => parseRuntimeConfig({ ...base, ...overrides })).toThrow(name);
});

const shopSecret = randomSecret();
it.each([
  [
    "COMMERCE_SHOP_DOMAIN",
    { COMMERCE_SHOP_DOMAIN: "store.myshopify.com" },
    env.COMMERCE_CLIENT_SECRET,
  ],
  [
    "COMMERCE_SHOP_CREDENTIALS_JSON",
    {
      COMMERCE_SHOP_CREDENTIALS_JSON: JSON.stringify({
        "store.myshopify.com": { clientId: "store-client", clientSecret: shopSecret },
      }),
    },
    shopSecret,
  ],
] as const)(
  "records Commerce orders signed with per-shop credentials from %s",
  async (_name, overrides, secret) => {
    const world = await createWorld();
    try {
      const deps = composeReviewsApp(
        world.pool,
        parseRuntimeConfig({ ...env, ...overrides }),
        world.clock,
      );
      const app = createReviewsAppHandler(deps);
      const store = await deps.core.createTenant({
        host: "commerce",
        shopKey: "store.myshopify.com",
      });
      const other = await deps.core.createTenant({
        host: "commerce",
        shopKey: "other.myshopify.com",
      });
      const deliver = (shopDomain: string, key: string) => {
        const { body, headers } = signedWebhook({
          secret: key,
          shopDomain,
          topic: "orders/create",
          body: { id: 42, line_items: [] },
        });
        return app(
          new Request(`${base.APP_BASE_URL}/v1/webhooks/commerce`, {
            method: "POST",
            body,
            headers,
          }),
        );
      };
      const orders = async () =>
        (
          await world.pool.query<{ tenant_id: string; order_id: string }>(
            "select tenant_id, order_id from review_request_order",
          )
        ).rows;

      expect((await deliver("other.myshopify.com", secret)).status).toBe(401);
      expect((await deliver("store.myshopify.com", randomSecret())).status).toBe(401);
      expect(await orders()).toEqual([]);

      const response = await deliver("store.myshopify.com", secret);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ outcome: "processed" });
      expect(await orders()).toEqual([{ tenant_id: store.id, order_id: "42" }]);
      expect(other.id).not.toBe(store.id);
    } finally {
      await world.close();
    }
  },
);

it.each(["configured", "injected"])(
  "routes signed host and SES webhooks with a %s mail provider",
  async (source) => {
    const world = await createWorld();
    try {
      const send = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input) =>
          String(input).includes("/graphql.json")
            ? Response.json({ data: { order: { id: "gid://shopify/Order/42" } } })
            : Response.json({ id: "resend-1" }),
        );
      const injected = source === "injected";
      const deps = composeReviewsApp(world.pool, parseRuntimeConfig(env), world.clock, {
        resolveShopSession: async () => ({
          graphqlEndpoint: "https://shop.myshopify.com/admin/api/{version}/graphql.json",
          accessToken: randomSecret(),
        }),
        ...(injected ? { mailProvider: new CaptureMailProvider() } : {}),
      });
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
          body: { id: 42, line_items: [] },
        });
        const response = await app(
          new Request(`${base.APP_BASE_URL}/v1/webhooks/${host}`, {
            method: "POST",
            body,
            headers,
          }),
        );
        if (host === "shopify") {
          expect(response.status).toBe(200);
          expect(await response.json()).toEqual({ outcome: "processed" });
        } else {
          expect(response.status).toBe(404);
        }
        const result = await world.pool.query(
          "select order_id from review_request_order where tenant_id = $1",
          [tenant.id],
        );
        expect(result.rows).toEqual(host === "shopify" ? [{ order_id: "42" }] : []);
      }
      const body = JSON.stringify({
        publicKey: shopify.publicKey,
        eventType: "Delivery",
        mail: { messageId: "ses-1", destination: [payload.toEmail] },
        delivery: { recipients: [payload.toEmail], timestamp: world.clock.now().toISOString() },
      });
      const sesApp = createReviewsAppHandler(
        composeReviewsApp(
          world.pool,
          parseRuntimeConfig(sesEnv),
          world.clock,
          injected ? { mailProvider: new CaptureMailProvider() } : {},
        ),
      );
      const nowSec = Math.floor(world.clock.now().getTime() / 1000);
      const post = (
        data: string | Uint8Array,
        signature: string,
        timestamp: string | null = String(nowSec),
      ) =>
        sesApp(
          new Request(`${base.APP_BASE_URL}/v1/webhooks/mail/ses`, {
            method: "POST",
            headers: {
              "x-archway-ses-signature": signature,
              ...(timestamp === null ? {} : { "x-archway-ses-timestamp": timestamp }),
            },
            body: data,
          }),
        );
      const signature = signSesFeedback(sesEnv.SES_WEBHOOK_SECRET, body, nowSec);
      expect(
        (await post(body.replace(shopify.publicKey, commerce.publicKey), signature)).status,
      ).toBe(401);
      const invalidJson = "{not-json";
      expect(
        (await post(invalidJson, signSesFeedback(sesEnv.SES_WEBHOOK_SECRET, invalidJson, nowSec)))
          .status,
      ).toBe(401);
      expect((await post(body, signature, null)).status).toBe(401);
      const stale = nowSec - 301;
      expect(
        (await post(body, signSesFeedback(sesEnv.SES_WEBHOOK_SECRET, body, stale), String(stale)))
          .status,
      ).toBe(401);
      const response = await post(body, signature);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, kind: "delivery" });
      const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body)]);
      const bomSignature = signSesFeedback(sesEnv.SES_WEBHOOK_SECRET, withBom, nowSec);
      expect((await post(withBom, signature)).status).toBe(401);
      expect((await post(withBom, bomSignature)).status).toBe(200);

      const resendBody = JSON.stringify({
        type: "email.delivered",
        created_at: world.clock.now().toISOString(),
        data: {
          email_id: "resend-1",
          to: [payload.toEmail],
          tags: { workspace_id: shopify.id },
        },
      });
      const ts = Math.floor(world.clock.now().getTime() / 1000);
      const badResend = await app(
        new Request(`${base.APP_BASE_URL}/v1/webhooks/mail/resend`, {
          method: "POST",
          headers: signResendWebhook(randomBytes(32), "msg_bad", ts, resendBody),
          body: resendBody,
        }),
      );
      expect(badResend.status).toBe(401);
      const okResend = await app(
        new Request(`${base.APP_BASE_URL}/v1/webhooks/mail/resend`, {
          method: "POST",
          headers: signResendWebhook(resendWebhookKeyBytes, "msg_1", ts, resendBody),
          body: resendBody,
        }),
      );
      expect(okResend.status).toBe(200);
      expect(await okResend.json()).toEqual({ ok: true, kind: "delivery" });
    } finally {
      vi.restoreAllMocks();
      await world.close();
    }
  },
);

it.each([
  { adapter: "resend", settings: env },
  { adapter: "campaigns", settings: campaignsEnv },
] as const)(
  "gates $adapter invitations and replies by tenant senderAdapter",
  async ({ adapter, settings }) => {
    const world = await createWorld();
    try {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () =>
          Response.json(
            adapter === "campaigns"
              ? { ok: true, status: "sent", provider_message_id: "campaigns-live-1" }
              : { id: "resend-live-1" },
          ),
        );
      const tenant = await world.tenant("capture-guard.myshopify.com");
      const workspaceId = randomUUID();
      const config = parseRuntimeConfig(
        adapter === "campaigns"
          ? {
              ...settings,
              EMAIL_OPT_OUT_WORKSPACE_BINDINGS_JSON: JSON.stringify({ [workspaceId]: tenant.id }),
            }
          : settings,
      );
      const deps = composeReviewsApp(world.pool, config, world.clock);

      const exported = await deps.core.exportProfile(tenant.id);
      const captureProfile = {
        ...exported.profile,
        requestPolicy: {
          ...exported.profile.requestPolicy,
          enabled: true,
          delayDays: 0,
          consentMode: "existing_customer_optout" as const,
          senderName: "Example Store",
          senderDomain: "reviews.example.org",
          postalAddress: "123 Example St, Austin, TX 78701",
          senderAdapter: "capture" as const,
        },
      };
      const diff1 = await deps.core.planProfile(tenant.id, captureProfile);
      await deps.core.applyProfile(
        tenant.id,
        captureProfile,
        {
          tenantId: tenant.id,
          baseVersion: exported.version,
          planHash: diff1.planHash,
        },
        { kind: "person", id: "lead-1", role: "lead" },
      );

      await deps.requests.recordOrderCreated(tenant.id, {
        orderId: "ord-cap-1",
        email: "buyer@example.org",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-1", productId: "p-1", title: "Book", imageUrl: null }],
      });
      await deps.requests.handleFulfillmentDelivered(tenant.id, "ord-cap-1");
      await deps.requests.processDueJobs("w-1", 10);
      expect(fetchSpy).toHaveBeenCalledTimes(0);
      await expect(deps.setupStatus?.setupStatus(tenant.id)).resolves.toMatchObject({
        requests: { senderAdapter: "capture", senderConfigured: false },
      });

      const { reviewId } = await deps.core.submitReview(
        tenant.id,
        reviewInput({
          author: { customerId: "cust-1", displayName: "Sam", email: "buyer@example.org" },
        }),
      );
      const emailReply = () =>
        deps.replies.postReply(
          tenant.id,
          reviewId,
          {
            shownOnSite: false,
            emailed: true,
            body: "Thanks for your feedback!",
            recipientEmail: "buyer@example.org",
          },
          { kind: "person", id: "mod-1", role: "moderator" },
        );
      await expect(emailReply()).rejects.toMatchObject({
        code: "invalid_command",
        detail: { reason: "reply_not_delivered", status: "rejected" },
      });
      expect(fetchSpy).toHaveBeenCalledTimes(0);

      const exported2 = await deps.core.exportProfile(tenant.id);
      const liveProfile = {
        ...exported2.profile,
        requestPolicy: { ...exported2.profile.requestPolicy, senderAdapter: adapter },
      };
      const diff2 = await deps.core.planProfile(tenant.id, liveProfile);
      await deps.core.applyProfile(
        tenant.id,
        liveProfile,
        {
          tenantId: tenant.id,
          baseVersion: exported2.version,
          planHash: diff2.planHash,
        },
        { kind: "person", id: "lead-1", role: "lead" },
      );

      await deps.requests.recordOrderCreated(tenant.id, {
        orderId: "ord-live-1",
        email: "buyer2@example.org",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "li-2", productId: "p-1", title: "Book", imageUrl: null }],
      });
      await deps.requests.handleFulfillmentDelivered(tenant.id, "ord-live-1");
      await deps.requests.processDueJobs("w-1", 10);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      await expect(deps.requests.healthCard(tenant.id)).resolves.toMatchObject({
        byState: { sent: 1 },
      });
      await expect(deps.setupStatus?.setupStatus(tenant.id)).resolves.toMatchObject({
        requests: { senderAdapter: adapter, senderConfigured: true },
      });

      if (adapter === "campaigns") {
        fetchSpy.mockResolvedValueOnce(
          Response.json({ ok: true, status: "queued", delivery_id: "campaigns-reply-1" }),
        );
      }
      await expect(emailReply()).resolves.toMatchObject({ emailed: true });
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      if (adapter === "campaigns") {
        const [invitationCall, replyCall] = fetchSpy.mock.calls;
        assert.isDefined(invitationCall);
        assert.isDefined(replyCall);
        const invitation = new Request(...invitationCall);
        const reply = new Request(...replyCall);
        for (const message of [invitation, reply]) {
          expect(message.url).toBe("https://campaigns.example.org/internal/transactional/send");
          expect(Object.fromEntries(message.headers)).toEqual({
            authorization: `Bearer ${campaignsEnv.CAMPAIGNS_ADMIN_KEY}`,
            "content-type": "application/json",
          });
        }
        const invitationBody = await invitation.json();
        expect(invitationBody).toMatchObject({
          workspace_id: workspaceId,
          tenant_key: tenant.id,
          source_app: "reviews",
          stream: "reviews_request",
          has_marketing_consent: true,
          to_email: "buyer2@example.org",
        });
        expect(invitationBody).not.toHaveProperty("headers");
        const replyBody = await reply.json();
        expect(replyBody).toMatchObject({
          workspace_id: workspaceId,
          tenant_key: tenant.id,
          source_app: "reviews",
          stream: "support",
          to_email: "buyer@example.org",
        });
        expect(replyBody).not.toHaveProperty("has_marketing_consent");
      }
    } finally {
      vi.restoreAllMocks();
      await world.close();
    }
  },
);

it("serializes feedback deduplication across independent store instances via Postgres leases", async () => {
  const world = await createWorld();
  try {
    const tenant = await world.tenant();
    const storeA = createPgFeedbackDedupeStore(world.pool, world.clock);
    const storeB = createPgFeedbackDedupeStore(world.pool, world.clock);
    const dedupeKey = JSON.stringify([
      tenant.id,
      "resend",
      "transactional",
      "delivery",
      "m-1",
      "h",
    ]);
    const sampleResult: FeedbackResult = {
      event: {
        protocol_version: "archway.event.v1",
        event_id: "evt-1",
        tenant_id: tenant.id,
        type: "track",
        event_name: "message_delivered",
        occurred_at: world.clock.now().toISOString(),
        source: "server",
        identity: { instance_id: null, session_id: null, user_id: null },
        properties: {},
      },
      deliverability: { status: "healthy", complaintRate: 0, hardBounceRate: 0 },
    };

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let startedFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      startedFirst = resolve;
    });

    let runs = 0;
    const opA = storeA.runOnce(dedupeKey, async (ctx) => {
      runs++;
      startedFirst();
      await firstGate;
      await ctx.recordResult(sampleResult, { eventPublished: false });
      await ctx.markEventPublished();
      return sampleResult;
    });

    await firstStarted;
    await expect(
      storeB.runOnce(dedupeKey, async () => {
        runs++;
        return sampleResult;
      }),
    ).rejects.toBeInstanceOf(ActiveDispatchInFlightError);

    releaseFirst();
    expect(await opA).toEqual(sampleResult);
    expect(runs).toBe(1);

    expect(
      await storeB.runOnce(dedupeKey, async () => {
        runs++;
        return sampleResult;
      }),
    ).toEqual(sampleResult);
    expect(runs).toBe(1);
  } finally {
    await world.close();
  }
});

it("persists send idempotency across app restarts under PG18 FORCE RLS for Resend and SES", async () => {
  const world = await createWorld();
  try {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ MessageId: "ses-durable-1" }));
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

    const secondApp = composeReviewsApp(world.pool, parseRuntimeConfig(sesEnv), world.clock);
    const replay = await secondApp.requests.sender.send(sendInput);
    expect(replay).toEqual(firstResult);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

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

const rejectUnexpectedDbAccess = () => Promise.reject(new Error("Unexpected database access"));

function unusedPool(): pg.Pool {
  return {
    query: rejectUnexpectedDbAccess,
    connect: rejectUnexpectedDbAccess,
    on: () => {},
    end: async () => {},
  } as unknown as pg.Pool;
}

describe("request body caps before authentication", () => {
  it("allows a large import or MCP body only when the request presents a well-formed admin credential", async () => {
    const pool = unusedPool();
    const http = createNodeReviewsServer({
      ...composeReviewsApp(pool, parseRuntimeConfig(base), new TestClock()),
      port: 0,
      host: "127.0.0.1",
    });
    try {
      const { port } = await http.start();
      // Both the declared-size check and rejection of the malformed credentials
      // precede buffering. Avoid racing a rejected socket with a multi-MiB upload.
      const post = (path: string, bytes: number, headers: Record<string, string> = {}) =>
        new Promise<number>((resolve, reject) => {
          const request = httpRequest(
            {
              host: "127.0.0.1",
              port,
              path,
              method: "POST",
              headers: { connection: "close", "content-length": bytes, ...headers },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          request.on("error", reject);
          request.setTimeout(5000, () => request.destroy(new Error("No pre-body decision")));
          request.flushHeaders();
        });
      const twoMiB = 2 * 1024 * 1024;
      const qaPaths = ["/v1/admin/qa/imports/yotpo/preview", "/v1/admin/qa/imports/yotpo/apply"];
      for (const path of [
        "/v1/mcp",
        "/v1/admin/imports",
        "/v1/admin/imports/pictures",
        ...qaPaths,
        "/v1/admin/import-anything",
      ]) {
        expect(await post(path, twoMiB)).toBe(413);
        expect(await post(path, twoMiB, { authorization: "" })).toBe(413);
      }
      const wellFormedBearer = { authorization: "Bearer aaa.bbb.ccc" };
      expect(await post("/v1/mcp", twoMiB, { Authorization: "Bearer not-a-token" })).toBe(413);
      for (const path of qaPaths) expect(await post(path, twoMiB, wellFormedBearer)).toBe(401);
      expect(await post("/v1/mcp", twoMiB, wellFormedBearer)).toBe(401);
      expect(
        await post("/v1/admin/imports", twoMiB, { "X-Archway-Admin-Signature": "not-a-signature" }),
      ).toBe(413);
      expect(await post("/v1/admin/imports", twoMiB, wellFormedBearer)).toBe(401);
      expect(await post("/v1/admin/imports/pictures", twoMiB, wellFormedBearer)).toBe(401);
      expect(await post("/v1/mcp", 12 * 1024 * 1024 + 1, wellFormedBearer)).toBe(413);
      expect(await post("/v1/admin/moderation/queue", twoMiB, wellFormedBearer)).toBe(413);
    } finally {
      await http.close();
      await pool.end();
    }
  });
});

function postStatus(port: number, forwardedFor: string | string[]) {
  return new Promise<number>((resolve, reject) => {
    httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/v1/pk_proxy_test/reviews",
        method: "POST",
        headers: { connection: "close", "x-forwarded-for": forwardedFor },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    )
      .on("error", reject)
      .end();
  });
}

async function withServer(trustProxyHops: string, run: (port: number) => Promise<void>) {
  const world = await createWorld();
  const http = createNodeReviewsServer({
    ...composeReviewsApp(
      world.pool,
      parseRuntimeConfig({
        ...base,
        TRUST_PROXY_HOPS: trustProxyHops,
        PUBLIC_WRITE_IP_RATE_LIMIT_PER_MINUTE: "10",
      }),
      world.clock,
    ),
    port: 0,
    host: "127.0.0.1",
  });
  try {
    await run((await http.start()).port);
  } finally {
    await http.close();
    await world.close();
  }
}

describe("client address behind trusted proxies", () => {
  it("rate limits public posts by the client address that the trusted proxy appended", async () => {
    await withServer("1", async (port) => {
      for (let i = 0; i < 10; i++) {
        expect(await postStatus(port, ["198.51.100.66", "198.51.100.7"])).toBe(404);
      }
      expect(await postStatus(port, ["203.0.113.1", "198.51.100.7"])).toBe(429);
      expect(await postStatus(port, "203.0.113.9")).toBe(404);
    });
  });

  it("ignores a spoofed X-Forwarded-For and uses the socket address when no proxy is trusted", async () => {
    await withServer("0", async (port) => {
      for (let i = 0; i < 10; i++) {
        expect(await postStatus(port, "198.51.100.7")).toBe(404);
      }
      expect(await postStatus(port, "203.0.113.9")).toBe(429);
    });
  });
});

function readExchange(port: number, path: string, forwardedFor: string | string[]) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined> }>(
    (resolve, reject) => {
      httpRequest(
        {
          host: "127.0.0.1",
          port,
          path,
          method: "GET",
          headers: { connection: "close", "x-forwarded-for": forwardedFor },
        },
        (res) => {
          res.resume();
          resolve({ status: res.statusCode ?? 0, headers: res.headers });
        },
      )
        .on("error", reject)
        .end();
    },
  );
}

async function withReadLimitedServer(
  settings: Record<string, string>,
  run: (port: number, poolCalls: () => number) => Promise<void>,
) {
  const world = await createWorld();
  const query = vi.spyOn(world.pool, "query");
  const connect = vi.spyOn(world.pool, "connect");
  const http = createNodeReviewsServer({
    ...composeReviewsApp(world.pool, parseRuntimeConfig({ ...base, ...settings }), world.clock),
    port: 0,
    host: "127.0.0.1",
  });
  try {
    await run((await http.start()).port, () => query.mock.calls.length + connect.mock.calls.length);
  } finally {
    await http.close();
    await world.close();
  }
}

describe("public read rate limit on a real listener", () => {
  it("accepts 0 through 100000 for PUBLIC_READ_RATE_LIMIT_PER_MINUTE and defaults to 600", () => {
    expect(parseRuntimeConfig(base).publicReadRateLimitPerMinute).toBe(600);
    for (const value of ["0", "600", "100000"]) {
      expect(
        parseRuntimeConfig({ ...base, PUBLIC_READ_RATE_LIMIT_PER_MINUTE: value })
          .publicReadRateLimitPerMinute,
      ).toBe(Number(value));
    }
    for (const value of ["-1", "100001", "abc", "", "1.5", "1e3", " 600"]) {
      expect(() =>
        parseRuntimeConfig({ ...base, PUBLIC_READ_RATE_LIMIT_PER_MINUTE: value }),
      ).toThrow("PUBLIC_READ_RATE_LIMIT_PER_MINUTE");
    }
  });

  it("answers 429 with Retry-After, no-store, nosniff and any-origin CORS on every public read route", async () => {
    await withReadLimitedServer(
      { PUBLIC_READ_RATE_LIMIT_PER_MINUTE: "3", TRUST_PROXY_HOPS: "1" },
      async (port, poolCalls) => {
        const paths = [
          "/v1/pk_limit/products/p-1/reviews",
          "/v1/pk_limit/reviews/r-1",
          "/v1/pk_limit/media/m-1",
          "/v1/public/pk_limit/products/p-1/qa",
          "/v1/public/pk_limit/products/p-1/attributes",
          "/v1/public/pk_limit/products/p-1/summary-ai",
          "/v1/public/pk_limit/products/p-1/group-rollup",
          "/v1/public/pk_limit/products/p-1/group-reviews",
        ];
        for (const path of paths.slice(0, 3)) {
          const served = await readExchange(port, path, "203.0.113.5");
          expect(served.status).toBe(404);
          expect(served.headers["access-control-allow-origin"]).toBe("*");
          expect(served.headers["retry-after"]).toBeUndefined();
        }
        const callsWhenLimited = poolCalls();
        expect(callsWhenLimited).toBeGreaterThanOrEqual(3);
        for (const path of paths) {
          const refused = await readExchange(port, path, "203.0.113.5");
          expect([path, refused.status]).toEqual([path, 429]);
          expect(refused.headers).toMatchObject({
            "access-control-allow-origin": "*",
            "access-control-expose-headers": "Retry-After",
            "cache-control": "no-store",
            "content-type": "application/json; charset=utf-8",
            "retry-after": "61",
            "x-content-type-options": "nosniff",
          });
        }
        expect(poolCalls()).toBe(callsWhenLimited);
        expect((await readExchange(port, paths[0] ?? "", "203.0.113.6")).status).toBe(404);
        expect(poolCalls()).toBeGreaterThan(callsWhenLimited);
      },
    );
  });

  it("limits reads by the address the trusted proxy appended, whatever the client put first", async () => {
    await withReadLimitedServer(
      { PUBLIC_READ_RATE_LIMIT_PER_MINUTE: "5", TRUST_PROXY_HOPS: "1" },
      async (port) => {
        const path = "/v1/pk_spoof/products/p-1/reviews";
        for (let n = 0; n < 5; n++) {
          const served = await readExchange(port, path, [`198.51.100.${n + 1}`, "203.0.113.7"]);
          expect(served.status).toBe(404);
        }
        for (let n = 0; n < 5; n++) {
          const spoofed = await readExchange(port, path, [`192.0.2.${n + 1}`, "203.0.113.7"]);
          expect(spoofed.status).toBe(429);
        }
        expect((await readExchange(port, path, ["203.0.113.7", "203.0.113.8"])).status).toBe(404);
      },
    );
  });

  it("limits reads by the socket address when no proxy is trusted", async () => {
    await withReadLimitedServer(
      { PUBLIC_READ_RATE_LIMIT_PER_MINUTE: "4", TRUST_PROXY_HOPS: "0" },
      async (port) => {
        const path = "/v1/public/pk_socket/products/p-1/qa";
        for (let n = 0; n < 4; n++) {
          expect((await readExchange(port, path, `198.51.100.${n + 1}`)).status).toBe(404);
        }
        expect((await readExchange(port, path, "203.0.113.9")).status).toBe(429);
      },
    );
  });
});

interface Exchange {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
  readonly reusedSocket: boolean;
}

function exchange(
  port: number,
  agent: HttpAgent,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: string },
) {
  return new Promise<Exchange>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        agent,
        path: options.path,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString(),
            reusedSocket: req.reusedSocket,
          }),
        );
      },
    ).on("error", reject);
    req.end(options.body);
  });
}

const METADATA_PATH = "/.well-known/oauth-protected-resource";

describe("Node HTTP adapter", () => {
  it("answers bodiless reads with one sized write and keeps the connection open", async () => {
    await withServer("0", async (port) => {
      const agent = new HttpAgent({ keepAlive: true, maxSockets: 1 });
      try {
        const paths = [METADATA_PATH, "/v1/pk_adapter_test/summary", METADATA_PATH];
        const answers: Exchange[] = [];
        for (const path of paths) answers.push(await exchange(port, agent, { path }));
        expect(answers.map((answer) => answer.reusedSocket)).toEqual([false, true, true]);
        for (const answer of answers) {
          expect(answer.headers.connection).not.toBe("close");
          expect(answer.headers["transfer-encoding"]).toBeUndefined();
          expect(Number(answer.headers["content-length"])).toBe(Buffer.byteLength(answer.body));
        }
        expect(answers[0]?.status).toBe(200);
        expect(JSON.parse(answers[0]?.body ?? "")).toHaveProperty("resource");
        expect(answers[1]?.headers["access-control-allow-origin"]).toBe("*");
      } finally {
        agent.destroy();
      }
    });
  });

  it("refuses a read that carries a body, sized or chunked", async () => {
    await withServer("0", async (port) => {
      const agent = new HttpAgent({ keepAlive: true, maxSockets: 1 });
      try {
        for (const headers of [{ "content-length": "2" }, { "transfer-encoding": "chunked" }]) {
          for (const method of ["GET", "HEAD"]) {
            const refused = await exchange(port, agent, {
              method,
              path: METADATA_PATH,
              headers,
              body: "{}",
            });
            expect(refused.status).toBe(400);
          }
        }
        const empty = await exchange(port, agent, {
          path: METADATA_PATH,
          headers: { "content-length": "0" },
        });
        expect(empty.status).toBe(200);
        expect(JSON.parse(empty.body)).toHaveProperty("resource");
      } finally {
        agent.destroy();
      }
    });
  });

  it("streams feed exports through pipeline without buffering the full body via Response.bytes()", async () => {
    const pool = unusedPool();
    const appDeps = composeReviewsApp(pool, parseRuntimeConfig(base), new TestClock());
    const xml = `<?xml version="1.0" encoding="UTF-8"?><feed>${"x".repeat(4096)}</feed>`;
    const http = createNodeReviewsServer({
      ...appDeps,
      feed: {
        ...appDeps.feed,
        generateFeedForToken: async () => xml,
      },
      port: 0,
      host: "127.0.0.1",
    });
    const bytesSpy = vi.spyOn(Response.prototype, "bytes");
    const agent = new HttpAgent({ keepAlive: true, maxSockets: 1 });
    try {
      const { port } = await http.start();
      const feed = await exchange(port, agent, {
        path: "/v1/feeds/google/gfeed_abcdefghijklmnopqrstuvwxyz012345",
      });
      expect(feed.status).toBe(200);
      expect(feed.body).toBe(xml);
      expect(feed.headers["transfer-encoding"]).toBe("chunked");
      expect(bytesSpy).not.toHaveBeenCalled();

      const meta = await exchange(port, agent, { path: METADATA_PATH });
      expect(meta.status).toBe(200);
      expect(meta.headers["transfer-encoding"]).toBeUndefined();
      expect(bytesSpy).toHaveBeenCalledTimes(1);
    } finally {
      bytesSpy.mockRestore();
      agent.destroy();
      await http.close();
      await pool.end();
    }
  });
});

describe("production configuration fails closed", () => {
  const production = { ...base, NODE_ENV: "production", ALLOW_IN_MEMORY_MEDIA: "true" };
  const media = {
    MEDIA_S3_ENDPOINT: "https://s3.example.org",
    MEDIA_S3_BUCKET: "reviews-media",
    MEDIA_S3_REGION: "auto",
    MEDIA_S3_ACCESS_KEY_ID: "AKIDEXAMPLE",
    MEDIA_S3_SECRET_ACCESS_KEY: randomSecret(),
  };

  it("requires sslmode require, verify-ca or verify-full for a remote DATABASE_URL", () => {
    for (const url of [
      "postgresql://db.example.org/reviews",
      "postgresql://db.example.org/reviews?sslmode=prefer",
      "postgresql://db.example.org/reviews?sslmode=disable",
      "postgresql://db.example.org/reviews?sslmode=require&sslmode=disable",
      "postgresql://localhost/reviews?host=db.example.org",
    ]) {
      expect(() => parseRuntimeConfig({ ...production, DATABASE_URL: url })).toThrow(
        "DATABASE_URL",
      );
      expect(parseRuntimeConfig({ ...base, DATABASE_URL: url }).databaseUrl).toBe(url);
    }
    for (const url of [
      "postgresql://db.example.org/reviews?sslmode=require",
      "postgresql://db.example.org/reviews?sslmode=verify-ca",
      "postgresql://db.example.org:5432/reviews?sslmode=verify-full",
      "postgresql://localhost/reviews",
      "postgresql://127.0.0.1:5432/reviews",
      "postgresql://[::1]/reviews",
      "postgresql://%2Fvar%2Frun%2Fpostgresql/reviews",
      "postgresql://localhost/reviews?host=/var/run/postgresql",
    ]) {
      expect(parseRuntimeConfig({ ...production, DATABASE_URL: url }).databaseUrl).toBe(url);
    }
  });

  it("rejects http URLs, including localhost", () => {
    expect(parseRuntimeConfig(production).appBaseUrl).toBe("https://reviews.example.org");
    expect(() =>
      parseRuntimeConfig({ ...production, APP_BASE_URL: "http://localhost:3000" }),
    ).toThrow("APP_BASE_URL");
    expect(parseRuntimeConfig({ ...base, APP_BASE_URL: "http://localhost:3000" }).appBaseUrl).toBe(
      "http://localhost:3000",
    );
    expect(() =>
      parseRuntimeConfig({ ...production, ...media, MEDIA_S3_ENDPOINT: "http://127.0.0.1:9000" }),
    ).toThrow("MEDIA_S3_ENDPOINT");
  });

  it.each([
    [
      "VIDEO_CLOUDFLARE_ENDPOINT",
      "/client/v4",
      {
        VIDEO_PROVIDER: "cloudflare_stream",
        VIDEO_CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
        VIDEO_CLOUDFLARE_API_TOKEN: "cf-stream-token_1",
      },
    ],
    [
      "VIDEO_MUX_ENDPOINT",
      "/video/v1",
      {
        VIDEO_PROVIDER: "mux",
        VIDEO_MUX_TOKEN_ID: "01234567-89ab-4cde-8f01-23456789abcd",
        VIDEO_MUX_TOKEN_SECRET: "mux-token-secret",
      },
    ],
  ])("refuses an http %s, loopback included", (name, path, video) => {
    for (const origin of ["http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787"]) {
      expect(() => parseRuntimeConfig({ ...production, ...video, [name]: origin + path })).toThrow(
        name,
      );
      expect(parseRuntimeConfig({ ...base, ...video, [name]: origin + path }).video).toBeDefined();
    }
    expect(
      parseRuntimeConfig({ ...production, ...video, [name]: `https://video.example.org${path}` })
        .video,
    ).toBeDefined();
  });

  it("requires S3 media storage unless ALLOW_IN_MEMORY_MEDIA is true", () => {
    const strict = { ...base, NODE_ENV: "production" };
    expect(() => parseRuntimeConfig(strict)).toThrow("MEDIA_S3_");
    expect(() => parseRuntimeConfig({ ...strict, ALLOW_IN_MEMORY_MEDIA: "false" })).toThrow(
      "MEDIA_S3_",
    );
    expect(() => parseRuntimeConfig({ ...strict, ALLOW_IN_MEMORY_MEDIA: "yes" })).toThrow(
      "ALLOW_IN_MEMORY_MEDIA",
    );
    expect(parseRuntimeConfig({ ...strict, ALLOW_IN_MEMORY_MEDIA: "true" }).media).toBeUndefined();
    expect(parseRuntimeConfig({ ...strict, ...media }).media).toMatchObject({
      bucket: "reviews-media",
    });
    expect(parseRuntimeConfig(base).media).toBeUndefined();
  });
});

describe("database role preflight", () => {
  it("defaults REQUIRE_STRICT_DB_ROLE to true only in production and honors explicit overrides", () => {
    const production = { ...base, NODE_ENV: "production", ALLOW_IN_MEMORY_MEDIA: "true" };
    expect(parseRuntimeConfig(production).requireStrictDbRole).toBe(true);
    expect(
      parseRuntimeConfig({ ...production, REQUIRE_STRICT_DB_ROLE: "false" }).requireStrictDbRole,
    ).toBe(false);
    expect(parseRuntimeConfig({ ...base, NODE_ENV: "test" }).requireStrictDbRole).toBe(false);
    expect(parseRuntimeConfig(base).requireStrictDbRole).toBe(false);
    expect(
      parseRuntimeConfig({ ...base, REQUIRE_STRICT_DB_ROLE: "false" }).requireStrictDbRole,
    ).toBe(false);
    expect(
      parseRuntimeConfig({ ...base, REQUIRE_STRICT_DB_ROLE: "true" }).requireStrictDbRole,
    ).toBe(true);
    for (const value of ["", "1", "TRUE", "yes"]) {
      expect(() => parseRuntimeConfig({ ...base, REQUIRE_STRICT_DB_ROLE: value })).toThrow(
        "Invalid or missing REQUIRE_STRICT_DB_ROLE",
      );
    }
  });

  it("names a bypassing role and each missing lookup grant, and refuses to start when strict", async () => {
    const hotReads = [
      "fetch_product_page_bundle(uuid, text, timestamptz, uuid, int)",
      "fetch_product_page_bundle(uuid, text, timestamptz, uuid, int, text)",
      "product_feeding_groups(uuid, text)",
      "fetch_product_group_rollup(uuid, text)",
      "fetch_shared_product_reviews(uuid, text, int, int)",
      "fetch_published_questions(uuid, text, int, int)",
      "checkout_cro_top_quote(uuid, text[], boolean, int)",
      "checkout_cro_top_quote_verified_4(uuid, text[])",
      "checkout_cro_top_quote_verified_5(uuid, text[])",
      "checkout_cro_top_quote_any_4(uuid, text[])",
      "checkout_cro_top_quote_any_5(uuid, text[])",
      "read_checkout_cro_bundle(uuid, text, text[])",
      "read_shopify_checkout_cro_bundle(text, text, text[])",
      "assign_checkout_cro_variant(uuid, text, text, text, text, text[], text, text, bigint, timestamptz, bigint, text, uuid[], int[])",
    ];
    const world = await createWorld();
    const role = `reviews_preflight_${randomBytes(6).toString("hex")}`;
    const client = await world.pool.connect();
    try {
      const owner = await databaseRoleProblems(world.pool, { video: true });
      expect(owner.some((problem) => /has (rolsuper|rolbypassrls)\.$/.test(problem))).toBe(true);
      expect(owner.some((problem) => problem.includes("lacks execute"))).toBe(false);

      await client.query(`create role ${role} nosuperuser nocreatedb nocreaterole nobypassrls`);
      await client.query(`set role ${role}`);
      expect(await databaseRoleProblems(client, { video: true })).toEqual([
        `Database role ${role} lacks execute on resolve_feed_token(text, text, timestamptz).`,
        `Database role ${role} lacks execute on resolve_installed_commerce_tenant(text, uuid).`,
        `Database role ${role} lacks execute on resolve_installed_shopify_tenant(text).`,
        `Database role ${role} lacks execute on resolve_shopify_tenant_by_identity(text, text).`,
        `Database role ${role} lacks execute on shared_readable_products().`,
        ...hotReads.map((read) => `Database role ${role} lacks execute on ${read}.`),
        `Database role ${role} lacks execute on resolve_video_asset_tenant(text, text).`,
        `Database role ${role} lacks select, insert, update or delete on product_rating_sync_state.`,
        `Database role ${role} lacks select, insert, update or delete on shop_app_sync_lease.`,
        `Database role ${role} lacks select, insert or delete on moderation_alert.`,
        `Database role ${role} lacks select, insert, update or delete on product_name.`,
        `Database role ${role} lacks usage on sequence product_ai_summary_generation_seq.`,
        `Database role ${role} requires migration 0065 and the erased order reward grants.`,
      ]);
      await client.query("reset role");
      await client.query(
        `grant select, insert, update, delete on product_rating_sync_state, shop_app_sync_lease to ${role}`,
      );
      await client.query(`grant select, insert, delete on moderation_alert to ${role}`);
      await client.query(`grant select, insert, update, delete on product_name to ${role}`);
      await client.query(`grant usage on sequence product_ai_summary_generation_seq to ${role}`);
      await client.query(`grant select, insert, delete on review_erased_order_key to ${role}`);
      await client.query(`grant select, insert on review_erased_order_reward to ${role}`);
      await client.query(
        `grant execute on function resolve_feed_token(text, text, timestamptz),
           resolve_installed_commerce_tenant(text, uuid), resolve_installed_shopify_tenant(text),
           resolve_shopify_tenant_by_identity(text, text),
           shared_readable_products(), ${hotReads.join(", ")} to ${role}`,
      );
      await client.query(`set role ${role}`);
      expect(await databaseRoleProblems(client, { video: false })).toEqual([]);
      expect(await databaseRoleProblems(client, { video: true })).toEqual([
        `Database role ${role} lacks execute on resolve_video_asset_tenant(text, text).`,
      ]);
      await client.query("reset role");

      await client.query("begin");
      await client.query("create table rls_probe (id int)");
      await client.query("alter table rls_probe enable row level security");
      expect(await databaseRoleProblems(client, { video: false })).toContain(
        "Database role check: table rls_probe lacks FORCE ROW LEVEL SECURITY.",
      );
      await client.query("rollback");

      const databaseUrl = (world.pool as unknown as { options: { connectionString: string } })
        .options.connectionString;
      const started = startFromEnv({
        ...base,
        DATABASE_URL: databaseUrl,
        REQUIRE_STRICT_DB_ROLE: "true",
      });
      await expect(started).rejects.toBeInstanceOf(DatabaseRoleError);
      await expect(started).rejects.toThrow(
        /REQUIRE_STRICT_DB_ROLE refused startup\. .*(rolsuper|rolbypassrls)/,
      );

      const password = randomBytes(12).toString("hex");
      await client.query(`alter role ${role} login password '${password}'`);
      const roleUrl = new URL(databaseUrl);
      roleUrl.username = role;
      roleUrl.password = password;
      const withAdapter = startFromEnv(
        { ...base, DATABASE_URL: roleUrl.href, REQUIRE_STRICT_DB_ROLE: "true" },
        {
          videoAdapter: {
            provider: "mux",
            submitUpload: async () => ({ externalAssetId: "unused" }),
            deleteAsset: async () => {},
          },
        },
      );
      await expect(withAdapter).rejects.toBeInstanceOf(DatabaseRoleError);
      await expect(withAdapter).rejects.toThrow(
        `REQUIRE_STRICT_DB_ROLE refused startup. Database role ${role} lacks execute on resolve_video_asset_tenant(text, text).`,
      );
    } finally {
      await client.query("reset role").catch(() => undefined);
      await client.query(`drop owned by ${role}`).catch(() => undefined);
      await client.query(`drop role if exists ${role}`).catch(() => undefined);
      client.release();
      await world.close();
    }
  });
});

function settingNames(text: string, pattern: RegExp) {
  const names = Array.from(text.matchAll(pattern), (match) => match[1]);
  return new Set(names.filter((name) => name !== undefined));
}

function collectRuntimeEnvKeysReadByBehavior(): ReadonlySet<string> {
  const readKeys = new Set<string>();
  const base64Secret32 = Buffer.alloc(32, 7).toString("base64");
  const secret32 = "s".repeat(32);
  const wsId = "11111111-1111-4111-8111-111111111111";
  const tenantId = "22222222-2222-4222-8222-222222222222";
  const baseEnv: Record<string, string> = {
    NODE_ENV: "development",
    DATABASE_URL: "postgresql://reviews_app:secret@localhost:5432/reviews?sslmode=require",
    DATABASE_POOL_MAX: "20",
    HOST: "127.0.0.1",
    PORT: "3000",
    HTTP_WORKERS: "1",
    APP_BASE_URL: "https://reviews.example.com",
    STUDIO_BASE_URL: "https://studio.reviews.example.com",
    REQUIRE_STRICT_DB_ROLE: "true",
    TRUST_PROXY_HOPS: "1",
    PUBLIC_READ_RATE_LIMIT_PER_MINUTE: "600",
    ADMIN_RATE_LIMIT_PER_MINUTE: "600",
    PUBLIC_ENDPOINT_RATE_LIMIT_PER_MINUTE: "1200",
    CHECKOUT_RENDER_RATE_LIMIT_PER_MINUTE: "12000",
    PUBLIC_WRITE_IP_RATE_LIMIT_PER_MINUTE: "30",
    AI_GENERATION_RATE_LIMIT_PER_MINUTE: "30",
    AI_GENERATION_TENANT_RATE_LIMIT_PER_MINUTE: "30",
    KEYRING_JSON: JSON.stringify({ k1: base64Secret32 }),
    KEYRING_PRIMARY_KEY_ID: "k1",
    CHECKOUT_SIGNING_SECRET: secret32,
    SENDER_HMAC_SECRET: secret32,
    DEFAULT_SENDER_DOMAIN: "reviews.example.org",
    MEDIA_S3_ENDPOINT: "https://s3.example.com",
    MEDIA_S3_BUCKET: "reviews-media",
    MEDIA_S3_REGION: "auto",
    MEDIA_S3_ACCESS_KEY_ID: "access-key-id-1",
    MEDIA_S3_SECRET_ACCESS_KEY: "secret-access-key-1",
    ALLOW_IN_MEMORY_MEDIA: "false",
    MEDIA_CACHE_MAX_AGE_SEC: "300",
    WORKER_INTERVAL_MS: "60000",
    REVIEWS_DISABLE_BACKGROUND_WORKER: "false",
    SHOPIFY_CLIENT_ID: "shopify-client-1",
    SHOPIFY_CLIENT_SECRET: "shopify-secret-1",
    SHOPIFY_SCOPES: "read_orders,read_customers",
    SHOPIFY_BILLING_TEST_MODE: "false",
    SHOPIFY_APP_REDIRECT_URL: "https://studio.example.com/",
    SHOPIFY_ADMIN_SESSION_AUTH_ENABLED: "true",
    SHOPIFY_ADMIN_SESSION_ROLE: "lead",
    REVIEWS_SHOPIFY_SHELL_SECRET: secret32,
    REVIEWS_SHOPIFY_SHELL_URL: "https://app.example.com",
    REVIEWS_RATING_SYNC_SCOPE: "product",
    COMMERCE_CLIENT_ID: "commerce-client-1",
    COMMERCE_CLIENT_SECRET: "commerce-secret-1",
    COMMERCE_API_ORIGIN: "https://commerce.example.com",
    COMMERCE_ORG_ID: wsId,
    COMMERCE_SCOPES: "read_orders",
    COMMERCE_SHOP_DOMAIN: "example-shop.myshopify.com",
    COMMERCE_SHOP_CREDENTIALS_JSON: JSON.stringify({
      "other-shop.myshopify.com": { clientId: "other-cid", clientSecret: "other-csec" },
    }),
    SHOPIFY_API_VERSION: "2026-10",
    STOREFRONT_REVALIDATE_URL: "https://shop.example.com/api/revalidate",
    STOREFRONT_REVALIDATE_SECRET: secret32,
    ARCHWAY_PIXEL_INGEST_URL: "https://pixel.example.com/v1/ingest",
    REVIEWS_SHADOW_MODE: "false",
    REVIEWS_SHADOW_SINK_URL: "http://127.0.0.1:9922",
  };

  const runMode = (overrides: Record<string, string | undefined>) => {
    const merged: Record<string, string | undefined> = { ...baseEnv, ...overrides };
    for (const key of Object.keys(merged)) {
      if (merged[key] === undefined) delete merged[key];
    }
    const proxy = new Proxy(merged as NodeJS.ProcessEnv, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^[A-Z][A-Z0-9_]*$/.test(prop)) {
          readKeys.add(prop);
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    parseRuntimeConfig(proxy);
  };

  // Mode 1: Standalone auth (HMAC + OAuth + S2S) + Resend + Twilio + Cloudflare CDN + Anthropic + Cloudflare Stream
  runMode({
    ADMIN_HMAC_SECRET: secret32,
    OAUTH_ISSUER_URL: "https://auth.example.com/",
    OAUTH_JWKS_URL: "https://auth.example.com/.well-known/jwks.json",
    OAUTH_AUDIENCE: "https://reviews.example.com",
    CONSOLE_S2S_SECRET: base64Secret32,
    CONSOLE_S2S_STORE_BINDINGS_JSON: JSON.stringify([
      { orgId: "org_1", storeId: "store_1", tenantId },
    ]),
    MAIL_PROVIDER: "resend",
    RESEND_API_KEY: "re_test_valid_key_123456",
    RESEND_WEBHOOK_SECRET: `whsec_${base64Secret32}`,
    EMAIL_OPT_OUT_WEBHOOK_SECRET: secret32,
    EMAIL_OPT_OUT_WORKSPACE_BINDINGS_JSON: JSON.stringify({ [wsId]: tenantId }),
    SMS_PROVIDER: "twilio",
    TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`,
    TWILIO_AUTH_TOKEN: "b".repeat(32),
    TWILIO_SENDER_BINDINGS_JSON: JSON.stringify({ [tenantId]: ["+15550000000"] }),
    CDN_PURGE_PROVIDER: "cloudflare",
    CDN_CLOUDFLARE_ZONE_ID: "zone_123",
    CDN_CLOUDFLARE_API_TOKEN: "cf_token_123",
    CDN_CLOUDFLARE_ENDPOINT: "https://api.cloudflare.com/client/v4",
    AI_PROVIDER: "anthropic",
    AI_API_KEY: "anthropic-test-key-123",
    AI_MODEL: "claude-sonnet-4-5",
    AI_BASE_URL: "https://ai.example.com",
    AI_TIMEOUT_MS: "20000",
    VIDEO_PROVIDER: "cloudflare_stream",
    VIDEO_CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    VIDEO_CLOUDFLARE_API_TOKEN: "stream-token-123",
    VIDEO_CLOUDFLARE_ENDPOINT: "https://api.cloudflare.com/client/v4",
    VIDEO_CLOUDFLARE_WEBHOOK_SECRET: "cf-webhook-secret-16b",
  });

  // Mode 2: Console OIDC + SES + Fastly CDN + Mux Video
  runMode({
    CONSOLE_OIDC_ENABLED: "true",
    CONSOLE_OIDC_ISSUER: "https://console.example.com",
    CONSOLE_OIDC_JWKS_URL: "https://console.example.com/.well-known/jwks.json",
    CONSOLE_OIDC_AUDIENCE: "https://reviews.example.com",
    CONSOLE_OIDC_CLIENT_ID: "reviews",
    CONSOLE_OIDC_MAX_TOKEN_TTL_SECONDS: "3600",
    CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP: "false",
    CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([
      { orgId: "org_1", storeId: "store_1", tenantId },
    ]),
    MAIL_PROVIDER: "ses",
    SES_REGION: "us-east-1",
    SES_ACCESS_KEY_ID: "AKIAEXAMPLE12345678",
    SES_SECRET_ACCESS_KEY: "ses-secret-key-123",
    SES_CONFIGURATION_SET: "reviews-marketing",
    SES_ENDPOINT: "https://email.us-east-1.amazonaws.com",
    SES_WEBHOOK_SECRET: secret32,
    CDN_PURGE_PROVIDER: "fastly",
    CDN_FASTLY_SERVICE_ID: "svc_123",
    CDN_FASTLY_API_KEY: "fastly-key-123",
    CDN_FASTLY_ENDPOINT: "https://api.fastly.com",
    VIDEO_PROVIDER: "mux",
    VIDEO_MUX_TOKEN_ID: wsId,
    VIDEO_MUX_TOKEN_SECRET: "mux-secret-123",
    VIDEO_MUX_ENDPOINT: "https://api.mux.com/video/v1",
    VIDEO_MUX_WEBHOOK_SECRET: "mux-webhook-secret-16b",
  });

  // Mode 3: Campaigns Mail + Campaigns SMS
  runMode({
    MAIL_PROVIDER: "campaigns",
    CAMPAIGNS_BASE_URL: "https://campaigns.example.org",
    CAMPAIGNS_ADMIN_KEY: "campaigns-admin-key-16chars",
    EMAIL_OPT_OUT_WORKSPACE_BINDINGS_JSON: JSON.stringify({ [wsId]: tenantId }),
    SMS_PROVIDER: "campaigns",
  });

  // Mode 4: Klaviyo Event Mail
  runMode({
    MAIL_PROVIDER: "klaviyo_event",
    KLAVIYO_API_KEY: "klaviyo-private-key-123",
    KLAVIYO_API_BASE_URL: "https://a.klaviyo.com",
  });

  // Mode 5: Postmark Mail
  runMode({ MAIL_PROVIDER: "postmark", POSTMARK_SERVER_TOKEN: "postmark-server-token-123" });

  // Mode 6: SMTP Mail
  runMode({
    MAIL_PROVIDER: "smtp",
    SMTP_HOST: "smtp.example.com",
    SMTP_PORT: "587",
    SMTP_USER: "reviews",
    SMTP_PASS: "smtp-password-123",
    SMTP_SECURE: "false",
    SMTP_REQUIRE_TLS: "true",
    SMTP_ALLOW_PRIVATE_HOST: "false",
  });

  return readKeys;
}

describe(".env.example and the runtime configuration name the same settings", () => {
  const example = readFileSync(new URL("../../.env.example", import.meta.url), "utf8");
  const documented = settingNames(example, /^(?:# ?)?([A-Z][A-Z0-9_]*)=/gm);
  const runtimeRead = collectRuntimeEnvKeysReadByBehavior();
  const notRead = new Set(["STOREFRONT_BASE_URL"]);

  it("reads every setting that .env.example documents", () => {
    expect(documented.size).toBeGreaterThan(40);
    const unread = [...documented].filter((name) => !notRead.has(name) && !runtimeRead.has(name));
    expect(unread).toEqual([]);
  });

  it("documents every setting that parseRuntimeConfig reads across all runtime modes", () => {
    const undocumented = [...runtimeRead].filter((name) => !documented.has(name));
    expect(undocumented).toEqual([]);
  });
});

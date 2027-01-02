// Self-hosting settings: billing mode, sender defaults, local media, internal Postgres without
// TLS, HMAC beside console OIDC, and the startup failure line.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminAuthenticator } from "../../src/api/auth.ts";
import { FULL_ENTITLEMENTS, SYNDICATION_CHANNELS } from "../../src/domain/billing.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import {
  composeReviewsApp,
  createNodeReviewsServer,
  startupFailureMessage,
} from "../../src/runtime/server.ts";
import { createFileSystemMediaStorage } from "../../src/service/media-storage.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const secret = () => randomBytes(32).toString("base64");
const env: NodeJS.ProcessEnv = {
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: secret() }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: secret(),
  SENDER_HMAC_SECRET: secret(),
};
const production: NodeJS.ProcessEnv = {
  ...env,
  NODE_ENV: "production",
  ALLOW_IN_MEMORY_MEDIA: "true",
  DATABASE_URL: "postgresql://reviews:pw@db.example.org:5432/reviews?sslmode=require",
};
const parseError = (overrides: NodeJS.ProcessEnv, base = env) => {
  try {
    parseRuntimeConfig({ ...base, ...overrides });
  } catch (error) {
    return (error as Error).message;
  }
  return undefined;
};
const oidc: NodeJS.ProcessEnv = {
  CONSOLE_OIDC_ENABLED: "true",
  CONSOLE_OIDC_ISSUER: "https://console.example.com",
  CONSOLE_OIDC_JWKS_URL: "https://console.example.com/.well-known/jwks.json",
  CONSOLE_OIDC_AUDIENCE: "https://reviews.example.com",
  CONSOLE_OIDC_CLIENT_ID: "reviews",
  CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([
    { orgId: "org_1", storeId: "store_1", tenantId: "00000000-0000-4000-8000-000000000003" },
  ]),
};

describe("BILLING_MODE", () => {
  it("defaults to disabled without a Shopify app and accepts only shopify or disabled", () => {
    expect(parseRuntimeConfig(env).billingMode).toBe("disabled");
    expect(parseRuntimeConfig({ ...env, BILLING_MODE: "shopify" }).billingMode).toBe("shopify");
    expect(parseRuntimeConfig({ ...env, BILLING_MODE: "disabled" }).billingMode).toBe("disabled");
    expect(parseError({ BILLING_MODE: "free" })).toBe("Invalid or missing BILLING_MODE");
  });

  describe("over a composed app", () => {
    let w: World;
    beforeAll(async () => {
      w = await createWorld();
    });
    afterAll(async () => {
      await w?.close();
    });

    it("unlocks every capability for every tenant when disabled", async () => {
      const shopify = { SHOPIFY_CLIENT_ID: "client-id", SHOPIFY_CLIENT_SECRET: secret() };
      const { id } = await w.tenant();
      const metered = composeReviewsApp(
        w.pool,
        parseRuntimeConfig({ ...env, ...shopify }),
        w.clock,
      );
      const free = composeReviewsApp(
        w.pool,
        parseRuntimeConfig({ ...env, ...shopify, BILLING_MODE: "disabled" }),
        w.clock,
      );

      const meteredView = await metered.billing.getSubscription(id);
      expect(meteredView.billingMode).toBe("shopify");
      expect(meteredView.entitlements.monthlyOrderLimit).not.toBeNull();

      const freeView = await free.billing.getSubscription(id);
      expect(freeView.billingMode).toBe("disabled");
      expect(freeView.entitlements).toEqual(FULL_ENTITLEMENTS);
      expect(freeView.entitlements.monthlyOrderLimit).toBeNull();
      expect(freeView.entitlements.capabilities.syndicationChannels).toEqual(SYNDICATION_CHANNELS);
      expect(
        free.billing.entitlementsForSubscription({ planTier: "free", status: "cancelled" }),
      ).toEqual(FULL_ENTITLEMENTS);
      expect(
        metered.billing.entitlementsForSubscription({ planTier: "free", status: "cancelled" })
          .active,
      ).toBe(false);
    });

    it("serves one unlimited plan from GET /v1/admin/billing/subscription when disabled", async () => {
      const adminHmacSecret = secret();
      const config = parseRuntimeConfig({
        ...env,
        BILLING_MODE: "disabled",
        ADMIN_HMAC_SECRET: adminHmacSecret,
      });
      const http = createNodeReviewsServer({
        ...composeReviewsApp(w.pool, config, w.clock),
        port: 0,
        host: "127.0.0.1",
        authenticateAdmin: createAdminAuthenticator({ adminHmacSecret, clock: w.clock }),
      });
      try {
        const { id: tenantId } = await w.tenant();
        const { port } = await http.start();
        const path = "/v1/admin/billing/subscription";
        const timestamp = Math.floor(w.clock.now().getTime() / 1000);
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          headers: {
            "x-archway-tenant": tenantId,
            "x-archway-actor": lead.id,
            "x-archway-actor-kind": "person",
            "x-archway-role": lead.role,
            "x-archway-timestamp": String(timestamp),
            "x-archway-admin-signature": signAdminS2SRequest({
              secret: adminHmacSecret,
              timestamp,
              method: "GET",
              pathnameAndQuery: path,
              rawBody: "",
              tenantId,
              actorId: lead.id,
              actorKind: "person",
              role: "lead",
            }),
          },
        });
        expect(response.status).toBe(200);
        const body = await response.json();
        const unlimited = { planTier: "enterprise", status: "active", monthlyOrderLimit: null };
        expect(body).toMatchObject({
          billingMode: "disabled",
          subscription: { ...unlimited, externalSubscriptionId: null, currentPeriodEnd: null },
          entitlements: { ...unlimited, active: true },
        });
      } finally {
        await http.close();
      }
    });
  });
});

describe("DEFAULT_SENDER_DOMAIN and DEFAULT_SUPPORT_EMAIL", () => {
  it("names no sender domain unless asked, and accepts a valid override", () => {
    expect(parseRuntimeConfig(env).defaultSenderDomain).toBeUndefined();
    expect(parseRuntimeConfig(env).defaultSupportEmail).toBeUndefined();
    const config = parseRuntimeConfig({
      ...env,
      DEFAULT_SENDER_DOMAIN: "mail.shop.example",
      DEFAULT_SUPPORT_EMAIL: "help@shop.example",
    });
    expect(config.defaultSenderDomain).toBe("mail.shop.example");
    expect(config.defaultSupportEmail).toBe("help@shop.example");
  });

  it.each(["localhost", "shop..example", "-shop.example", "shop.example/", "Shop.Example"])(
    "rejects sender domain %s",
    (domain) => {
      expect(parseError({ DEFAULT_SENDER_DOMAIN: domain })).toBe(
        "Invalid or missing DEFAULT_SENDER_DOMAIN",
      );
    },
  );

  it.each(["help", "help@localhost", "a@b@shop.example", "help @shop.example"])(
    "rejects support email %s",
    (email) => {
      expect(parseError({ DEFAULT_SUPPORT_EMAIL: email })).toBe(
        "Invalid or missing DEFAULT_SUPPORT_EMAIL",
      );
    },
  );
});

describe("MEDIA_STORAGE_DIR", () => {
  it("satisfies production without S3 or in-memory media", () => {
    const { ALLOW_IN_MEMORY_MEDIA: _, ...prod } = production;
    expect(parseError({}, prod)).toBe(
      "Invalid or missing MEDIA_S3_* (or MEDIA_STORAGE_DIR, or ALLOW_IN_MEMORY_MEDIA=true)",
    );
    expect(
      parseRuntimeConfig({ ...prod, MEDIA_STORAGE_DIR: "/var/lib/reviews/media" }).mediaStorageDir,
    ).toBe("/var/lib/reviews/media");
  });

  it("must be absolute and cannot be combined with S3", () => {
    expect(parseError({ MEDIA_STORAGE_DIR: "media" })).toBe("Invalid or missing MEDIA_STORAGE_DIR");
    expect(
      parseError({
        MEDIA_STORAGE_DIR: "/var/lib/reviews/media",
        MEDIA_S3_ENDPOINT: "https://s3.example.org",
        MEDIA_S3_BUCKET: "reviews-media",
        MEDIA_S3_REGION: "auto",
        MEDIA_S3_ACCESS_KEY_ID: "access",
        MEDIA_S3_SECRET_ACCESS_KEY: secret(),
      }),
    ).toBe("Invalid or missing MEDIA_STORAGE_DIR (conflicts with MEDIA_S3_*)");
  });

  it("reads media from that directory in the composed app", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reviews-media-"));
    const w = await createWorld();
    try {
      const deps = composeReviewsApp(
        w.pool,
        parseRuntimeConfig({ ...env, MEDIA_STORAGE_DIR: dir }),
        w.clock,
      );
      const storageKey = "media/00000000-0000-4000-8000-000000000001/a.png";
      expect(await deps.getMediaBlob(storageKey)).toBeNull();
      await createFileSystemMediaStorage(dir).putMediaBlob({
        tenantId: "00000000-0000-4000-8000-000000000001",
        storageKey,
        mimeType: "image/png",
        bytes: new Uint8Array([1, 2, 3]),
      });
      expect(await deps.getMediaBlob(storageKey)).toEqual({
        mimeType: "image/png",
        bytes: new Uint8Array([1, 2, 3]),
      });
      const streamed = await deps.getMediaBlobStream?.(storageKey);
      expect(streamed?.contentLength).toBe(3);
    } finally {
      await w.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ALLOW_INSECURE_INTERNAL_DB", () => {
  const internal = "postgresql://reviews:pw@postgres:5432/reviews";

  it("keeps sslmode mandatory in production by default", () => {
    expect(parseError({ DATABASE_URL: internal }, production)).toBe(
      "Invalid or missing DATABASE_URL (sslmode)",
    );
  });

  it("accepts a Docker Compose service host without TLS when opted in", () => {
    expect(
      parseRuntimeConfig({
        ...production,
        DATABASE_URL: internal,
        ALLOW_INSECURE_INTERNAL_DB: "true",
      }).databaseUrl,
    ).toBe(internal);
  });

  it("still requires TLS for any dotted or public host when opted in", () => {
    for (const url of [
      "postgresql://reviews:pw@db.example.org:5432/reviews",
      "postgresql://reviews:pw@10.0.0.5:5432/reviews",
      "postgresql://reviews:pw@db.example.org:5432/reviews?sslmode=disable",
    ]) {
      expect(
        parseError({ DATABASE_URL: url, ALLOW_INSECURE_INTERNAL_DB: "true" }, production),
        url,
      ).toBe("Invalid or missing DATABASE_URL (sslmode)");
    }
  });

  it("accepts only true or false", () => {
    expect(parseError({ ALLOW_INSECURE_INTERNAL_DB: "yes" })).toBe(
      "Invalid or missing ALLOW_INSECURE_INTERNAL_DB",
    );
  });
});

describe("ALLOW_COEXISTENT_ADMIN_HMAC", () => {
  it("keeps console OIDC and ADMIN_HMAC_SECRET exclusive unless opted in", () => {
    const withHmac = { ...oidc, ADMIN_HMAC_SECRET: secret() };
    expect(parseError(withHmac)).toBe(
      "Invalid or missing CONSOLE_OIDC_ENABLED (conflicts with ADMIN_HMAC_SECRET)",
    );
    const config = parseRuntimeConfig({ ...env, ...withHmac, ALLOW_COEXISTENT_ADMIN_HMAC: "true" });
    expect(config.consoleOidc).toBeDefined();
    expect(config.adminHmacSecret).toBe(withHmac.ADMIN_HMAC_SECRET);
  });

  it("never lets OAuth bearer settings coexist with console OIDC", () => {
    expect(
      parseError({
        ...oidc,
        ALLOW_COEXISTENT_ADMIN_HMAC: "true",
        OAUTH_ISSUER_URL: "https://issuer.example.org",
        OAUTH_JWKS_URL: "https://issuer.example.org/jwks",
        OAUTH_AUDIENCE: "reviews",
      }),
    ).toMatch(/conflicts with OAUTH_/);
  });
});

describe("startupFailureMessage", () => {
  it("passes a config validation message through", () => {
    let error: unknown;
    try {
      parseRuntimeConfig({ ...env, BILLING_MODE: "nope" });
    } catch (caught) {
      error = caught;
    }
    expect(startupFailureMessage(error)).toBe("Invalid or missing BILLING_MODE");
  });

  it("redacts URL credentials and password parameters", () => {
    const message = startupFailureMessage(
      new Error(
        "connect failed for postgresql://reviews:hunter2@db.example.org/reviews?password=hunter3\nretry",
      ),
    );
    expect(message).not.toMatch(/hunter/);
    expect(message).toContain("postgresql://[redacted]@db.example.org/reviews");
    expect(message).not.toMatch(/\n/);
  });

  it("names an unknown thrown value without echoing it", () => {
    expect(startupFailureMessage("postgres://u:secret@h/db")).toBe("Unknown error.");
  });
});

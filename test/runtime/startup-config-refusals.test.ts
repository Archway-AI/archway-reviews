// Configurations the server refuses at startup instead of failing later under load.
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { startClusterFromEnv, startFromEnv } from "../../src/runtime/server.ts";

const secret = () => randomBytes(32).toString("base64");
const env: NodeJS.ProcessEnv = {
  DATABASE_URL: "postgresql://localhost:1/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: secret() }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: secret(),
  SENDER_HMAC_SECRET: secret(),
};
const parseError = (overrides: NodeJS.ProcessEnv) => {
  try {
    parseRuntimeConfig({ ...env, ...overrides });
  } catch (error) {
    return (error as Error).message;
  }
  return undefined;
};
const postmark = { MAIL_PROVIDER: "postmark", POSTMARK_SERVER_TOKEN: secret() };

describe("DATABASE_POOL_MAX", () => {
  it("refuses one connection when this process runs maintenance", () => {
    expect(parseError({ DATABASE_POOL_MAX: "1" })).toBe(
      "Invalid or missing DATABASE_POOL_MAX (background maintenance needs at least 2)",
    );
    expect(parseRuntimeConfig({ ...env, DATABASE_POOL_MAX: "2" }).databasePoolMax).toBe(2);
  });

  it("allows one connection when maintenance is off", () => {
    const config = parseRuntimeConfig({
      ...env,
      DATABASE_POOL_MAX: "1",
      REVIEWS_DISABLE_BACKGROUND_WORKER: "true",
    });
    expect(config.databasePoolMax).toBe(1);
  });
});

describe("HTTP_WORKERS", () => {
  it("refuses in-memory media for more than one worker", () => {
    const message =
      "Invalid or missing HTTP_WORKERS (more than 1 needs MEDIA_STORAGE_DIR or MEDIA_S3_*)";
    expect(parseError({ HTTP_WORKERS: "2" })).toBe(message);
    expect(parseError({ HTTP_WORKERS: "2", ALLOW_IN_MEMORY_MEDIA: "true" })).toBe(message);
  });

  it("accepts more than one worker over disk or S3 media", () => {
    expect(
      parseRuntimeConfig({ ...env, HTTP_WORKERS: "2", MEDIA_STORAGE_DIR: "/srv/media" })
        .httpWorkers,
    ).toBe(2);
    const s3 = {
      MEDIA_S3_ENDPOINT: "https://s3.example.com",
      MEDIA_S3_BUCKET: "reviews-media",
      MEDIA_S3_REGION: "us-east-1",
      MEDIA_S3_ACCESS_KEY_ID: "AKIAEXAMPLE",
      MEDIA_S3_SECRET_ACCESS_KEY: secret(),
    };
    expect(parseRuntimeConfig({ ...env, HTTP_WORKERS: "2", ...s3 }).httpWorkers).toBe(2);
    expect(parseRuntimeConfig(env).httpWorkers).toBe(1);
  });
});

describe("BILLING_MODE default", () => {
  const shopify = { SHOPIFY_CLIENT_ID: "client-id", SHOPIFY_CLIENT_SECRET: secret() };

  it("is disabled without a Shopify app and shopify with one", () => {
    expect(parseRuntimeConfig(env).billingMode).toBe("disabled");
    expect(parseRuntimeConfig({ ...env, ...shopify }).billingMode).toBe("shopify");
  });

  it("keeps an explicit choice either way", () => {
    expect(parseRuntimeConfig({ ...env, BILLING_MODE: "shopify" }).billingMode).toBe("shopify");
    expect(parseRuntimeConfig({ ...env, ...shopify, BILLING_MODE: "disabled" }).billingMode).toBe(
      "disabled",
    );
  });
});

describe("DEFAULT_SENDER_DOMAIN", () => {
  it("is required with a live MAIL_PROVIDER", () => {
    expect(parseError(postmark)).toBe(
      "Invalid or missing DEFAULT_SENDER_DOMAIN (required with a live MAIL_PROVIDER)",
    );
    expect(
      parseRuntimeConfig({ ...env, ...postmark, DEFAULT_SENDER_DOMAIN: "mail.shop.example" })
        .defaultSenderDomain,
    ).toBe("mail.shop.example");
  });

  it("stays unset without mail, and never names a domain the operator did not", () => {
    expect(parseRuntimeConfig(env).defaultSenderDomain).toBeUndefined();
  });
});

describe("MEDIA_STORAGE_DIR at startup", () => {
  const dir = mkdtempSync(join(tmpdir(), "reviews-media-ro-"));
  chmodSync(dir, 0o500);
  afterAll(() => {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });

  it("refuses a directory it cannot write, before it touches the database", async () => {
    const readOnly = { ...env, MEDIA_STORAGE_DIR: dir };
    await expect(startFromEnv(readOnly)).rejects.toThrow(
      `MEDIA_STORAGE_DIR ${dir} is not writable (EACCES)`,
    );
    await expect(startClusterFromEnv({ ...readOnly, HTTP_WORKERS: "2" })).rejects.toThrow(
      `MEDIA_STORAGE_DIR ${dir} is not writable (EACCES)`,
    );
  });
});

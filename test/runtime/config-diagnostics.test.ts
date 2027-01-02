// parseRuntimeConfig names every bad setting in one error, with a reason, and never a value.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseRuntimeConfig, RuntimeConfigError } from "../../src/runtime/config.ts";

const secret = () => randomBytes(32).toString("base64");
const env: NodeJS.ProcessEnv = {
  DATABASE_URL: "postgresql://localhost:1/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: secret() }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: secret(),
  SENDER_HMAC_SECRET: secret(),
};

function configError(overrides: NodeJS.ProcessEnv): RuntimeConfigError {
  try {
    parseRuntimeConfig({ ...env, ...overrides });
  } catch (error) {
    expect(error).toBeInstanceOf(RuntimeConfigError);
    return error as RuntimeConfigError;
  }
  throw new Error("expected parseRuntimeConfig to throw");
}

describe("parseRuntimeConfig diagnostics", () => {
  it("lists every bad setting with its reason in one error and echoes no value", () => {
    const short = "short-admin-secret-value";
    const placeholder = "REPLACE_WITH_a_real_secret_0123456789abcdef";
    const error = configError({
      PORT: "70000",
      ADMIN_HMAC_SECRET: short,
      CHECKOUT_SIGNING_SECRET: placeholder,
    });
    expect(error.problems.map((problem) => problem.variable).toSorted()).toEqual([
      "ADMIN_HMAC_SECRET",
      "CHECKOUT_SIGNING_SECRET",
      "PORT",
    ]);
    const lines = error.message.split("\n");
    expect(lines[0]).toBe("Invalid runtime configuration (3 problems):");
    expect(lines.slice(1).toSorted()).toEqual([
      "- Invalid or missing ADMIN_HMAC_SECRET: must be at least 32 bytes; generate one with `openssl rand -hex 32`",
      "- Invalid or missing CHECKOUT_SIGNING_SECRET: is a placeholder (starts with REPLACE_WITH_ or CHANGE_ME)",
      "- Invalid or missing PORT: must be an integer from 1 to 65535",
    ]);
    expect(error.message).not.toContain(short);
    expect(error.message).not.toContain(placeholder);
    expect(error.message).not.toContain("70000");
  });

  it("explains production database TLS and durable media requirements together", () => {
    const password = "db-password-not-for-output";
    const error = configError({
      NODE_ENV: "production",
      DATABASE_URL: `postgresql://reviews:${password}@db.example.org/reviews`,
    });
    expect(error.problems).toEqual([
      {
        variable: "DATABASE_URL",
        reason: "production PostgreSQL URL needs sslmode=require, verify-ca, or verify-full",
      },
      {
        variable: "MEDIA_S3_*",
        reason: "production needs MEDIA_STORAGE_DIR or MEDIA_S3_* so uploads survive a restart",
      },
    ]);
    expect(error.message).not.toContain(password);
  });

  it("does not report a setting again when it only failed because another one did", () => {
    const error = configError({ KEYRING_JSON: "not-json-keyring", PORT: "0" });
    expect(error.problems.map((problem) => problem.variable)).toEqual(["PORT", "KEYRING_JSON"]);
    expect(error.message).not.toContain("KEYRING_PRIMARY_KEY_ID");
    expect(error.message).not.toContain("not-json-keyring");
  });

  it("reports a half-set MEDIA_S3_* group as one problem naming every missing variable", () => {
    const error = configError({ MEDIA_S3_BUCKET: "media", MEDIA_S3_REGION: "us-east-1" });
    expect(error.message).toBe("Invalid or missing MEDIA_S3_ENDPOINT");
    expect(error.problems).toEqual([
      {
        variable: "MEDIA_S3_ENDPOINT",
        reason:
          "MEDIA_S3_* is only partly set; set MEDIA_S3_ENDPOINT, MEDIA_S3_ACCESS_KEY_ID, MEDIA_S3_SECRET_ACCESS_KEY",
      },
    ]);
  });

  it("throws RuntimeConfigError with problems for a lone invalid CONSOLE_OIDC_ENABLED", () => {
    const error = configError({ CONSOLE_OIDC_ENABLED: "maybe" });
    expect(error.message).toBe("Invalid or missing CONSOLE_OIDC_ENABLED");
    expect(error.problems).toHaveLength(1);
    expect(error.problems[0]?.variable).toBe("CONSOLE_OIDC_ENABLED");
    expect(error.message).not.toContain("maybe");
    expect(JSON.stringify(error.problems)).not.toContain("maybe");
  });

  it("reports a lone invalid CONSOLE_OIDC_ENABLED the same way as one among several", () => {
    const alone = configError({ CONSOLE_OIDC_ENABLED: "maybe" });
    const together = configError({ CONSOLE_OIDC_ENABLED: "maybe", PORT: "0" });
    expect(together.problems).toContainEqual(alone.problems[0]);
  });

  it("keeps a lone problem to its single Invalid or missing line", () => {
    const error = configError({ WORKER_INTERVAL_MS: "1.5" });
    expect(error.message).toBe("Invalid or missing WORKER_INTERVAL_MS");
    expect(error.problems).toHaveLength(1);
  });
});

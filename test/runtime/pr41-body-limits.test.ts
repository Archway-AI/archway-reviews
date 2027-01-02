import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { createAdminAuthenticator } from "../../src/api/auth.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp, createNodeReviewsServer } from "../../src/runtime/server.ts";
import type { ImportService } from "../../src/service/importers.ts";
import { createWorld, lead } from "../support/world.ts";

const secret = () => randomBytes(32).toString("base64");
const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: secret() }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: secret(),
  SENDER_HMAC_SECRET: secret(),
  ADMIN_HMAC_SECRET: secret(),
});

describe("AI generation limits", () => {
  const env = {
    DATABASE_URL: "postgresql://localhost/reviews",
    APP_BASE_URL: "https://reviews.example.org",
    KEYRING_JSON: JSON.stringify({ primary: secret() }),
    KEYRING_PRIMARY_KEY_ID: "primary",
    CHECKOUT_SIGNING_SECRET: secret(),
    SENDER_HMAC_SECRET: secret(),
  };
  it.each([
    [{}, 30, 30],
    [{ AI_GENERATION_RATE_LIMIT_PER_MINUTE: "5" }, 5, 5],
    [
      {
        AI_GENERATION_RATE_LIMIT_PER_MINUTE: "5",
        AI_GENERATION_TENANT_RATE_LIMIT_PER_MINUTE: "50",
      },
      5,
      50,
    ],
    [{ AI_GENERATION_RATE_LIMIT_PER_MINUTE: "0" }, 0, 0],
  ])("reads %j as actor %i and tenant %i", (extra, actor, tenant) => {
    const parsed = parseRuntimeConfig({ ...env, ...extra });
    expect(parsed.aiGenerationRateLimitPerMinute).toBe(actor);
    expect(parsed.aiGenerationTenantRateLimitPerMinute).toBe(tenant);
  });
});

describe("admin request limits", () => {
  it("keeps large bodies behind a well-formed credential", async () => {
    const w = await createWorld();
    const deps = composeReviewsApp(w.pool, config, w.clock);
    const http = createNodeReviewsServer({
      ...deps,
      port: 0,
      host: "127.0.0.1",
      authenticateAdmin: createAdminAuthenticator({
        adminHmacSecret: config.adminHmacSecret ?? "",
        clock: w.clock,
      }),
    });
    try {
      const { port } = await http.start();
      const now = Math.floor(w.clock.now().getTime() / 1000);
      const post = (path: string, headers: Record<string, string>) =>
        fetch(`http://127.0.0.1:${port}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: Buffer.alloc(2 * 1024 * 1024, 0x20),
        });
      const signature = "v1=" + "a".repeat(64);
      const s2s = {
        "x-archway-admin-signature": signature,
        "x-archway-timestamp": String(now),
        "x-archway-tenant": randomUUID(),
      };
      for (const headers of [
        { authorization: "x" },
        { authorization: "Bearer not-a-jwt" },
        { authorization: `Bearer a.b.${"c".repeat(9000)}` },
        { "x-archway-admin-signature": "x" },
        { ...s2s, "x-archway-timestamp": String(now - 3600) },
        { ...s2s, "x-archway-tenant": "tenant" },
        { ...s2s, "x-archway-admin-signature": "v1=zz" },
      ]) {
        expect((await post("/v1/mcp", headers)).status, JSON.stringify(headers)).toBe(413);
      }
      expect((await post("/v1/admin/import-anything", s2s)).status).toBe(413);
      expect((await post("/v1/mcp", { authorization: "Bearer a.b.c" })).status).toBe(401);
      expect((await post("/v1/mcp", s2s)).status).toBe(401);
      expect((await post("/v1/admin/imports", s2s)).status).toBe(401);
    } finally {
      await http.close();
      await w.close();
    }
  });

  it("accepts a large signed import with or without a trailing slash", async () => {
    const w = await createWorld();
    const imported: string[] = [];
    const importer = {
      importPowerReviewsXml: async (tenantId: string) => {
        imported.push(tenantId);
        return { imported: 0 };
      },
    } as unknown as ImportService;
    const http = createNodeReviewsServer({
      ...composeReviewsApp(w.pool, config, w.clock),
      importer,
      port: 0,
      host: "127.0.0.1",
      authenticateAdmin: createAdminAuthenticator({
        adminHmacSecret: config.adminHmacSecret ?? "",
        clock: w.clock,
      }),
    });
    try {
      const tenantId = (await w.tenant()).id;
      const { port } = await http.start();
      const timestamp = Math.floor(w.clock.now().getTime() / 1000);
      const body = JSON.stringify({
        format: "powerreviews_xml",
        payload: "x".repeat(2 * 1024 * 1024),
      });
      const post = async (path: string) =>
        (
          await fetch(`http://127.0.0.1:${port}${path}`, {
            method: "POST",
            body,
            headers: {
              "content-type": "application/json",
              "x-archway-tenant": tenantId,
              "x-archway-actor": lead.id,
              "x-archway-actor-kind": "person",
              "x-archway-role": lead.role,
              "x-archway-timestamp": String(timestamp),
              "x-archway-admin-signature": signAdminS2SRequest({
                secret: config.adminHmacSecret ?? "",
                timestamp,
                method: "POST",
                pathnameAndQuery: path,
                rawBody: body,
                tenantId,
                actorId: lead.id,
                actorKind: "person",
                role: "lead",
              }),
            },
          })
        ).status;
      expect(await post("/v1/admin/imports")).toBe(200);
      expect(await post("/v1/admin/imports/")).toBe(200);
      expect(await post("/v1/admin/imports/other")).toBe(413);
      // The opt-out import shares the 12 MiB import cap: the body reaches the handler.
      expect(await post("/v1/admin/imports/opt-outs")).not.toBe(413);
      expect(imported).toEqual([tenantId, tenantId]);
    } finally {
      await http.close();
      await w.close();
    }
  });

  it("limits admin and MCP requests per client IP before authentication", async () => {
    const w = await createWorld();
    try {
      const deps = composeReviewsApp(w.pool, config, w.clock);
      const app = createReviewsAppHandler({
        ...deps,
        authenticateAdmin: async () => null,
        adminRateLimitPerMinute: 2,
      });
      const from = (ip: string, path = "/v1/admin/moderation/queue") =>
        app(
          new Request("https://reviews.example.org" + path, { headers: { "x-forwarded-for": ip } }),
        );
      expect((await from("203.0.113.1")).status).toBe(401);
      expect((await from("203.0.113.1", "/v1/mcp/tools")).status).toBe(401);
      const limited = await from("203.0.113.1");
      expect(limited.status).toBe(429);
      expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);
      expect((await from("203.0.113.2")).status).toBe(401);
      expect((await from("203.0.113.1", "/healthz")).status).toBe(200);
    } finally {
      await w.close();
    }
  });
});

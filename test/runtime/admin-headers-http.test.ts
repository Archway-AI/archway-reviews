import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isAdminSurface, type ReviewsAppRouterDeps } from "../../src/api/app.ts";
import { UNAUTHORIZED } from "../../src/api/console-auth.ts";
import { createNodeReviewsServer } from "../../src/runtime/server.ts";

const MAX_JSON_BODY = 1024 * 1024;

function stubDeps(): ReviewsAppRouterDeps {
  const authenticateAdmin = Object.assign(async () => null, {
    detailed: async (request: Request) => {
      if (new URL(request.url).pathname === "/v1/admin/boom") throw new Error("auth store down");
      return UNAUTHORIZED;
    },
  });
  return {
    pool: {},
    clock: { now: () => new Date("2026-01-01T00:00:00Z") },
    core: {},
    cro: {},
    requests: {},
    collection: {},
    feed: {},
    mcp: { listTools: () => [] },
    authenticateAdmin,
    resolveCheckoutTenant: async () => null,
  } as unknown as ReviewsAppRouterDeps;
}

interface Reply {
  readonly status: number;
  readonly headers: Headers;
}

function expectAdminHeaders(reply: Reply) {
  expect(reply.headers.get("cache-control")).toBe("private, no-store");
  expect(reply.headers.get("vary")).toBe("Authorization");
  expect(reply.headers.get("x-content-type-options")).toBe("nosniff");
  expect(reply.headers.get("referrer-policy")).toBe("no-referrer");
}

describe("admin response headers on a real Node server", () => {
  const http = createNodeReviewsServer({
    ...stubDeps(),
    host: "127.0.0.1",
    port: 0,
    protectedResource: {
      resourceUrl: "https://reviews.example.org",
      authorizationServers: ["https://issuer.example.org"],
      scopesSupported: [],
    },
  });
  let base: string;
  let port: number;

  beforeAll(async () => {
    port = ((await http.start()) as AddressInfo).port;
    base = `http://127.0.0.1:${port}`;
  });
  afterAll(() => http.close());

  function rawRequest(
    method: string,
    path: string,
    body: string,
    headers: readonly string[] = [],
  ): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          method,
          path,
          headers: [
            "host",
            `127.0.0.1:${port}`,
            "content-length",
            String(Buffer.byteLength(body)),
            ...headers,
          ],
        },
        (res) => {
          const received = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            for (const item of Array.isArray(value) ? value : [value ?? ""]) {
              received.append(name, item);
            }
          }
          res.resume();
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: received }));
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  }

  it("sets them on an early 400 for a body on a GET", async () => {
    for (const path of ["/v1/config/export", "/v1/admin/profile", "/v1/mcp/tools"]) {
      const reply = await rawRequest("GET", path, "{}");
      expect(reply.status, path).toBe(400);
      expectAdminHeaders(reply);
    }
  });

  it("sets them on an early 400 for a repeated single-value header", async () => {
    const reply = await rawRequest("GET", "/v1/config/export", "", [
      "authorization",
      "Bearer a",
      "authorization",
      "Bearer b",
    ]);
    expect(reply.status).toBe(400);
    expectAdminHeaders(reply);
  });

  it("sets them on a 413 for an oversized config validate body", async () => {
    const res = await fetch(`${base}/v1/config/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(MAX_JSON_BODY + 1) }),
    });
    expect(res.status).toBe(413);
    expectAdminHeaders(res);
  });

  it("sets them on the fallback 500 before headers are sent", async () => {
    const res = await fetch(`${base}/v1/admin/boom`);
    expect(res.status).toBe(500);
    expectAdminHeaders(res);
  });

  it("sets them on a routed 401 as before", async () => {
    const res = await fetch(`${base}/v1/admin/profile`);
    expect(res.status).toBe(401);
    expectAdminHeaders(res);
  });

  it("keeps the public schema cacheable and free of admin headers", async () => {
    const res = await fetch(`${base}/v1/config/schema.json`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("referrer-policy")).toBeNull();
    expect(res.headers.get("vary")).toBeNull();
  });

  it("gives an early error on the schema path the router's treatment, not admin headers", async () => {
    const reply = await rawRequest("GET", "/v1/config/schema.json", "{}");
    expect(reply.status).toBe(400);
    expect(reply.headers.get("cache-control")).toBeNull();
    expect(reply.headers.get("referrer-policy")).toBeNull();
  });

  it("leaves a non-admin route without the admin cache header", async () => {
    const res = await fetch(`${base}/.well-known/oauth-protected-resource`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).not.toBe("private, no-store");
    expect(res.headers.get("referrer-policy")).toBeNull();
    const early = await rawRequest("GET", "/healthz", "{}");
    expect(early.status).toBe(400);
    expect(early.headers.get("cache-control")).toBeNull();
    expect(early.headers.get("referrer-policy")).toBeNull();
  });
});

describe("isAdminSurface", () => {
  it("classifies admin, config and MCP paths and spares the public schema", () => {
    for (const path of ["/v1/admin/profile", "/v1/config/export", "/v1/mcp", "/v1/mcp/tools/"]) {
      expect(isAdminSurface("GET", path), path).toBe(true);
    }
    expect(isAdminSurface("GET", "/v1/config/schema.json")).toBe(false);
    expect(isAdminSurface("GET", "/v1/config/schema.json/")).toBe(false);
    expect(isAdminSurface("POST", "/v1/config/schema.json")).toBe(true);
    expect(isAdminSurface("GET", "/v1/public/abc/reviews")).toBe(false);
    expect(isAdminSurface("GET", "/healthz")).toBe(false);
  });
});

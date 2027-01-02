import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AdminSetupStatus, ReviewsAdminClient } from "../src/client.ts";
import { createStudioAuth } from "../src/studio/auth.ts";
import {
  LEGACY_ROUTE_ALIASES,
  STUDIO_ROUTE_IDS,
  resolveStudioLocation,
  studioHref,
  type StudioLocation,
  type StudioRouteId,
} from "../src/studio/routes.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import {
  bootJson,
  createReviewsStudioHandler,
  parseFrameAncestors,
  startReviewsStudioServer,
} from "../src/studio/server.ts";
import {
  parseStudioSession,
  sampleStudioSession,
  type StudioSession,
} from "../src/studio/session.ts";
import { themeEditorLinks } from "../src/studio/setup.ts";
import {
  SETUP_STATUS_KEY,
  StudioApp,
  allAppsHref,
  type StudioViews,
} from "../src/studio/StudioApp.tsx";
import { STUDIO_VIEWS as browserViews, viewLoaders } from "../src/studio/views.ts";

import { billingReturnUrl } from "../src/studio/views/settings/BillingPanel.tsx";

// Static markup cannot suspend. Resolve the same modules that the browser loads on demand.
const STUDIO_VIEWS: Record<StudioRouteId, ComponentType> = { ...browserViews };
for (const id of STUDIO_ROUTE_IDS) STUDIO_VIEWS[id] = await viewLoaders[id]();

const APP_BRIDGE_HOST = "YWRtaW4uc2hvcGlmeS5jb20vc3RvcmUvZmllbGR3b3Jr";
const SHOP = "fieldworkgoods.myshopify.com";

let clientDir: string;
beforeAll(() => {
  clientDir = mkdtempSync(join(tmpdir(), "studio-client-"));
  mkdirSync(join(clientDir, ".vite"), { recursive: true });
  mkdirSync(join(clientDir, "assets"), { recursive: true });
  writeFileSync(
    join(clientDir, ".vite", "manifest.json"),
    JSON.stringify({
      "index.html": {
        file: "assets/index-abc123.js",
        css: ["assets/index-def456.css"],
        isEntry: true,
      },
    }),
  );
  writeFileSync(join(clientDir, "assets", "index-abc123.js"), "console.log('studio')");
  writeFileSync(join(clientDir, "assets", "index-def456.css"), "body{}");
  writeFileSync(join(clientDir, "secret.txt"), "outside assets");
});

function handler(env: Record<string, string> = {}, fetchImpl?: typeof fetch) {
  return createReviewsStudioHandler({ env, clientDir, ...(fetchImpl ? { fetchImpl } : {}) });
}

const get = (h: ReturnType<typeof handler>, path: string, init?: RequestInit) =>
  h(new Request(`https://studio.example.test${path}`, init));

function csp(response: Response): Record<string, string> {
  return Object.fromEntries(
    (response.headers.get("content-security-policy") ?? "")
      .split(";")
      .map((part): [string, string] => {
        const [name = "", ...values] = part.trim().split(/\s+/);
        return [name, values.join(" ")];
      }),
  );
}

describe("Studio HTML shell", () => {
  it("serves standalone pages with hashed pre-paint scripts and no framing", async () => {
    const response = await get(handler(), "/reviews");
    expect(response.status).toBe(200);
    const policy = csp(response);
    expect(policy["frame-ancestors"]).toBe("'none'");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(policy["script-src"]).toMatch(/^'self' 'sha256-[\w+/=]+' 'sha256-[\w+/=]+'$/);
    expect(policy["script-src"]).not.toContain("unsafe-inline");
    expect(policy["style-src"]).toBe("'self'");
    for (const [name, value] of <const>[
      ["cache-control", "private, no-store"],
      ["referrer-policy", "same-origin"],
      ["x-content-type-options", "nosniff"],
      ["vary", "Authorization"],
    ])
      expect(response.headers.get(name)).toBe(value);
    const html = await response.text();
    expect(html).toContain(
      '<html lang="en" data-ds-theme="archway" data-ds-surface="app" data-ds-preset="teal" data-ds-mode="light">',
    );
    expect(html).toContain('<script type="module" src="/assets/index-abc123.js"></script>');
    expect(html).toContain('<link rel="stylesheet" href="/assets/index-def456.css">');
    expect(html).toContain('<script type="application/json" id="reviews-studio-boot">');
    expect(html).not.toContain("app-bridge.js");
  });

  // The email preview is a sandboxed `srcdoc` iframe, which inherits this policy. Its email HTML
  // styles every element with a `style` attribute and loads the merchant's https logo and photos.
  it.each([
    ["standalone", "/reviews", {}],
    ["Shopify", `/?shop=${SHOP}&host=${APP_BRIDGE_HOST}`, { SHOPIFY_API_KEY: "client-id-123" }],
  ] as const)(
    "%s pages let the email preview keep its inline styles and https images",
    async (_, path, env) => {
      const policy = csp(await get(handler(env), path));
      expect(policy["style-src"]).toBe("'self'");
      expect(policy["style-src-elem"]).toBe("'self'");
      expect(policy["style-src-attr"]?.split(" ")).toContain("'unsafe-inline'");
      expect(policy["img-src"]?.split(" ")).toEqual(
        expect.arrayContaining(["'self'", "https:", "data:", "blob:"]),
      );
      expect(policy["script-src"]).not.toContain("unsafe-inline");
      expect(policy["default-src"]).toBe("'none'");
    },
  );

  it("frames Shopify App Bridge 4 only for a valid shop, host and API key", async () => {
    const env = { SHOPIFY_API_KEY: "client-id-123" };
    const response = await get(handler(env), `/?shop=${SHOP}&host=${APP_BRIDGE_HOST}`);
    expect(csp(response)["frame-ancestors"]).toBe(`https://${SHOP} https://admin.shopify.com`);
    expect(csp(response)["script-src"]).toContain("https://cdn.shopify.com");
    expect(response.headers.get("x-frame-options")).toBeNull();
    const html = await response.text();
    expect(html).toContain('<meta name="shopify-api-key" content="client-id-123">');
    expect(html).toContain(
      '<script src="https://cdn.shopify.com/shopifycloud/app-bridge.js"></script>',
    );
    expect(html).toContain('"shopifyEmbedded":true');

    for (const query of [
      `?shop=evil.example.com&host=${APP_BRIDGE_HOST}`,
      `?shop=${SHOP}&host=${encodeURIComponent("<bad host>")}`,
      `?shop=${SHOP}`,
    ]) {
      const refused = await get(handler(env), `/${query}`);
      expect(csp(refused)["frame-ancestors"]).toBe("'none'");
      expect(await refused.text()).not.toContain("app-bridge.js");
    }
    const noKey = await get(handler(), `/?shop=${SHOP}&host=${APP_BRIDGE_HOST}`);
    expect(csp(noKey)["frame-ancestors"]).toBe("'none'");
  });

  it("frames Console embeds only for validated ancestors", async () => {
    const env = {
      REVIEWS_ADMIN_FRAME_ANCESTORS: "https://console.archway.example https://*.archway.example",
    };
    const embedded = await get(handler(env), "/?embedded=1");
    expect(csp(embedded)["frame-ancestors"]).toBe(
      "https://console.archway.example https://*.archway.example",
    );
    expect(embedded.headers.get("x-frame-options")).toBeNull();
    const byEnv = await get(handler({ ...env, REVIEWS_ADMIN_EMBEDDED: "true" }), "/settings");
    expect(csp(byEnv)["frame-ancestors"]).toContain("https://console.archway.example");
    expect(csp(await get(handler(), "/?embedded=1"))["frame-ancestors"]).toBe("'none'");
    for (const bad of [
      "http://console.example",
      "https://x.example/path",
      "*",
      "'unsafe-inline'",
      "https://a.example;script-src",
    ])
      expect(parseFrameAncestors(bad)).toBe("'none'");
  });

  it("escapes the boot payload and never embeds server secrets", async () => {
    const env = {
      REVIEWS_OPERATOR_NAME: "Ops </script><script>alert(1)</script>",
      REVIEWS_STORE_NAME: "Configured Store",
      REVIEWS_STORE_DOMAIN: "fieldworkgoods.example.com",
      REVIEWS_STORE_TIMEZONE: "America/Chicago",
      REVIEWS_API_URL: "https://api.example.test",
      REVIEWS_API_TOKEN: "server-token-should-never-leak",
    };
    const html = await (await get(handler(env), "/?store=evil.example.com")).text();
    const boot = /id="reviews-studio-boot">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    expect(boot).not.toContain("<");
    expect(boot).toContain("\\u003c/script>");
    expect(JSON.parse(boot)).toMatchObject({
      operator: { name: env.REVIEWS_OPERATOR_NAME },
      mode: "live",
    });
    expect(html).not.toContain("server-token-should-never-leak");
    const session = await (await get(handler(env), "/api/session?store=evil.example.com")).text();
    expect(session).not.toContain("server-token-should-never-leak");
    expect(session).not.toContain("evil.example.com");
    expect(JSON.parse(session)).toMatchObject({
      storeName: "Connected store",
      storeDomain: "",
      timezone: "America/Chicago",
      peerApps: [],
      consoleUrl: null,
      mode: "live",
      embedded: false,
      shopifyEmbedded: false,
      shopifyApiKey: null,
      oidc: null,
    });
    expect(bootJson(sampleStudioSession({ storeName: "a\u2028b" }))).toContain("\\u2028");
  });

  it("serves health, readiness, legacy aliases, and 404s for unknown paths", async () => {
    const h = handler();
    expect(await (await get(h, "/api/health")).json()).toEqual({ ok: true });
    expect((await get(h, "/api/ready")).status).toBe(200);
    expect(
      (
        await createReviewsStudioHandler({ env: {}, clientDir: "/nonexistent" })(
          new Request("https://x.test/api/ready"),
        )
      ).status,
    ).toBe(503);
    for (const path of [
      "/",
      "/reviews",
      "/widgets",
      "/collect",
      "/cro",
      "/catalog",
      "/activity",
      "/settings",
      "/reviews/",
    ])
      expect((await get(h, path)).status, path).toBe(200);
    for (const alias of Object.keys(LEGACY_ROUTE_ALIASES))
      expect((await get(h, `/${alias}`)).status, alias).toBe(200);
    expect((await get(h, "/nope")).status).toBe(404);
    expect((await get(h, "/reviews", { method: "POST" })).status).toBe(405);
  });
});

describe("static assets", () => {
  it("serves hashed assets with immutable caching and refuses traversal", async () => {
    const h = handler();
    const js = await get(h, "/assets/index-abc123.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(js.headers.get("cache-control")).toContain("immutable");
    for (const path of [
      "/assets/%2e%2e/secret.txt",
      "/assets/..%2fsecret.txt",
      "/assets/%5c..%5csecret.txt",
      "/assets/missing.js",
      "/assets/",
    ])
      expect((await get(h, path)).status, path).not.toBe(200);
  });

  it("refuses raw dot segments, encoded separators and NUL at the Node edge", async () => {
    const server = startReviewsStudioServer({ env: {}, clientDir, port: 0 });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const status = (path: string) =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET" }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
    try {
      expect(server.keepAliveTimeout).toBe(65_000);
      expect(server.headersTimeout).toBe(66_000);
      expect(await status("/assets/index-abc123.js")).toBe(200);
      for (const path of [
        "/assets/../secret.txt",
        "/assets/..%2fsecret.txt",
        "/assets/%00",
        "/api/v1/admin/%2e%2e/x",
        "/assets/.\\secret.txt",
      ])
        expect(await status(path), path).toBe(400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

function upstream(response: () => Response = () => Response.json({ items: [] })) {
  return vi.fn<typeof fetch>(async () => response());
}

describe("favicon", () => {
  it("serves a small SVG icon with a day of caching and the security headers", async () => {
    const response = await get(handler(), "/favicon.ico");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    expect(response.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    const body = await response.text();
    expect(body.startsWith("<svg")).toBe(true);
    expect(body).not.toMatch(/<script|href=|src=/i);
  });

  it("answers HEAD with the same headers and no body", async () => {
    const response = await get(handler(), "/favicon.ico", { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    expect(await response.text()).toBe("");
  });

  it("refuses other methods with 405", async () => {
    const response = await get(handler(), "/favicon.ico", { method: "POST" });
    expect(response.status).toBe(405);
  });
});

/** The timeout the proxy gave the upstream call, read from the one AbortSignal.timeout it makes. */
async function timeoutFor(
  env: Record<string, string>,
  method: string,
  path: string,
): Promise<number> {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  try {
    const res = await get(handler(env, upstream()), path, {
      method,
      ...(method === "POST" ? { body: "{}" } : {}),
      headers: { "sec-fetch-site": "same-origin", "content-type": "application/json" },
    });
    expect(res.status).toBe(200);
    expect(timeout).toHaveBeenCalledTimes(1);
    return timeout.mock.calls[0]?.[0] ?? 0;
  } finally {
    timeout.mockRestore();
  }
}

describe("BFF proxy", () => {
  const liveEnv = { REVIEWS_API_URL: "https://api.example.test/base" };

  it.each([
    ["content-length", "3145728", "upstream_response_too_large"],
    ["content-type", "text/html", "upstream_unexpected_content_type"],
  ] as const)(
    "returns the %s refusal even if upstream cancellation stalls",
    async (header, value, error) => {
      const cancel = vi.fn(() => new Promise<void>(() => {}));
      const h = handler(
        liveEnv,
        async () => new Response(new ReadableStream({ cancel }), { headers: { [header]: value } }),
      );
      const response = await get(h, "/api/v1/admin/reviews?export=rows");
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ error });
      expect(cancel).toHaveBeenCalledOnce();
    },
    2000,
  );

  it("forwards only allowlisted headers to allowlisted upstream paths", async () => {
    const fetchImpl = upstream();
    const res = await get(handler(liveEnv, fetchImpl), "/api/v1/admin/reviews?state=published", {
      headers: {
        authorization: "Bearer session-token",
        accept: "application/json",
        cookie: "sid=1",
        "x-archway-admin-signature": "a".repeat(64),
        "x-forwarded-for": "203.0.113.9",
        "idempotency-key": "k-1",
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://api.example.test/base/v1/admin/reviews?state=published");
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect([...new Headers(init?.headers).keys()].toSorted()).toEqual([
      "accept",
      "authorization",
      "idempotency-key",
    ]);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer session-token");
  });

  it.each([
    [
      "GET",
      "/api/v1/admin/remoderation?limit=50&offset=0",
      "/v1/admin/remoderation?limit=50&offset=0",
    ],
    ["POST", "/api/v1/admin/remoderation/rm-1/resolve", "/v1/admin/remoderation/rm-1/resolve"],
    ["POST", "/api/v1/admin/remoderation/bulk-resolve", "/v1/admin/remoderation/bulk-resolve"],
    ["POST", "/api/v1/admin/setup/reconnect", "/v1/admin/setup/reconnect"],
    ["POST", "/api/v1/admin/setup/activate-cutover", "/v1/admin/setup/activate-cutover"],
    ["POST", "/api/v1/admin/orders/backfill", "/v1/admin/orders/backfill"],
    ["GET", "/api/v1/admin/setup/leads", "/v1/admin/setup/leads"],
  ] as const)(
    "forwards %s %s with method, path and query intact",
    async (method, path, upstreamPath) => {
      const fetchImpl = upstream();
      const res = await get(handler(liveEnv, fetchImpl), path, {
        method,
        ...(method === "POST" ? { body: "{}" } : {}),
        headers: { "sec-fetch-site": "same-origin", "content-type": "application/json" },
      });
      expect(res.status).toBe(200);
      const [url, init] = fetchImpl.mock.calls[0] ?? [];
      expect(String(url)).toBe(`https://api.example.test/base${upstreamPath}`);
      expect(init?.method).toBe(method);
    },
  );

  describe("upstream timeout", () => {
    it.each([
      ["POST", "/api/v1/admin/imports/pictures"],
      ["POST", "/api/v1/admin/orders/backfill"],
      ["POST", "/api/v1/admin/setup/reconnect"],
      ["POST", "/api/v1/admin/setup/activate-cutover"],
      ["POST", "/api/v1/admin/remoderation/bulk-resolve"],
    ])("gives %s %s 90 seconds", async (method, path) => {
      expect(await timeoutFor(liveEnv, method, path)).toBe(90_000);
    });

    it.each([
      ["GET", "/api/v1/admin/setup"],
      ["GET", "/api/v1/admin/setup/leads"],
      ["GET", "/api/v1/admin/remoderation?limit=50&offset=0"],
      ["POST", "/api/v1/admin/remoderation/rm-1/resolve"],
    ])("keeps the 15 second default for %s %s", async (method, path) => {
      expect(await timeoutFor(liveEnv, method, path)).toBe(15_000);
    });
  });

  it("allows config and MCP manifest reads and refuses everything else", async () => {
    const fetchImpl = upstream();
    const h = handler(liveEnv, fetchImpl);
    expect((await get(h, "/api/v1/config/export")).status).toBe(200);
    expect((await get(h, "/api/mcp/manifest")).status).toBe(200);
    for (const path of [
      "/api/v1/public/pk/reviews",
      "/api/v1/webhooks/shopify",
      "/api/v1/feeds/google/t",
      "/api/v1/admin%2fx",
      "/api/v1/admin/x%5cy",
      "/api/v1/admin/%00",
    ])
      expect((await get(h, path)).status, path).toBeGreaterThanOrEqual(400);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect((await get(h, "/api/v1/admin/reviews", { method: "OPTIONS" })).status).toBe(405);
  });

  it("forwards same-origin PATCH edits with their body", async () => {
    const fetchImpl = upstream();
    const h = handler(liveEnv, fetchImpl);
    const body = JSON.stringify({ state: "hidden" });
    const res = await get(h, "/api/v1/admin/qa/answers/a1", {
      method: "PATCH",
      body,
      headers: { "sec-fetch-site": "same-origin", "content-type": "application/json" },
    });
    expect(res.status).toBe(200);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://api.example.test/base/v1/admin/qa/answers/a1");
    expect(init?.method).toBe("PATCH");
    expect(new TextDecoder().decode(init?.body as Uint8Array)).toBe(body);
    const cross = await get(h, "/api/v1/admin/qa/answers/a1", {
      method: "PATCH",
      body,
      headers: { origin: "https://evil.example" },
    });
    expect(cross.status).toBe(403);
  });

  it("proxies PATCH only for one answer, reply or custom question, and refuses it elsewhere", async () => {
    const fetchImpl = upstream();
    const h = handler(liveEnv, fetchImpl);
    const patch = (path: string) =>
      get(h, path, {
        method: "PATCH",
        body: JSON.stringify({ enabled: false }),
        headers: { authorization: "Bearer session-token", "content-type": "application/json" },
      });
    expect((await patch("/api/v1/admin/custom-questions/q1")).status).toBe(200);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://api.example.test/base/v1/admin/custom-questions/q1");
    expect(init?.method).toBe("PATCH");
    expect(new TextDecoder().decode(init?.body as Uint8Array)).toBe('{"enabled":false}');
    for (const path of [
      "/api/v1/admin/custom-questions",
      "/api/v1/admin/custom-questions/q1/extra",
      "/api/v1/admin/reviews/r1",
    ])
      expect((await patch(path)).status, path).toBe(405);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((await patch("/api/v1/admin/reviews/r1/replies/p1")).status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const crossOrigin = await get(h, "/api/v1/admin/custom-questions/q1", {
      method: "PATCH",
      body: "{}",
      headers: { origin: "https://evil.example", "content-type": "application/json" },
    });
    expect(crossOrigin.status).toBe(403);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("proxies PATCH for one sampling campaign and refuses it for the campaign list and its sub-resources", async () => {
    const fetchImpl = upstream();
    const h = handler(liveEnv, fetchImpl);
    const patch = (path: string) =>
      get(h, path, {
        method: "PATCH",
        body: JSON.stringify({ name: "Spring drop" }),
        headers: { authorization: "Bearer session-token", "content-type": "application/json" },
      });
    const id = "6f1c1f0e-3c3b-4b0a-9c55-0e8f6a2f9d11";
    expect((await patch(`/api/v1/admin/sampling/campaigns/${id}`)).status).toBe(200);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(String(url)).toBe(`https://api.example.test/base/v1/admin/sampling/campaigns/${id}`);
    expect(init?.method).toBe("PATCH");
    expect(new TextDecoder().decode(init?.body as Uint8Array)).toBe('{"name":"Spring drop"}');
    for (const path of [
      "/api/v1/admin/sampling/campaigns",
      `/api/v1/admin/sampling/campaigns/${id}/recipients`,
      "/api/v1/admin/sampling/roster",
    ])
      expect((await patch(path)).status, path).toBe(405);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("never injects a server token and forwards only the caller's bearer", async () => {
    const fetchImpl = upstream();
    const h = handler({ ...liveEnv, REVIEWS_API_TOKEN: "srv-token" }, fetchImpl);
    const body = JSON.stringify({ state: "published" });
    const cross = await get(h, "/api/v1/admin/qa/questions/q1/moderate", {
      method: "POST",
      body,
      headers: { origin: "https://evil.example", "content-type": "application/json" },
    });
    expect(cross.status).toBe(403);
    const noOrigin = await get(h, "/api/v1/admin/qa/questions/q1/moderate", {
      method: "POST",
      body,
    });
    expect(noOrigin.status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
    const same = await get(h, "/api/v1/admin/qa/questions/q1/moderate", {
      method: "POST",
      body,
      headers: {
        origin: "https://studio.example.test",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
    });
    expect(same.status).toBe(200);
    const init = fetchImpl.mock.calls[0]?.[1];
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
    expect(new TextDecoder().decode(init?.body as Uint8Array)).toBe(body);
    const bearer = await get(h, "/api/v1/admin/qa/questions/q1/moderate", {
      method: "POST",
      body,
      headers: { authorization: "Bearer shopify-session", origin: "https://admin.shopify.com" },
    });
    expect(bearer.status).toBe(200);
    expect(new Headers(fetchImpl.mock.calls[1]?.[1]?.headers).get("authorization")).toBe(
      "Bearer shopify-session",
    );
  });

  it("preserves 402 and 403 store_selection_required bodies", async () => {
    for (const [status, error] of [
      [402, "plan_upgrade_required"],
      [403, "store_selection_required"],
    ] as const) {
      const res = await get(
        handler(
          liveEnv,
          upstream(() => Response.json({ error }, { status })),
        ),
        "/api/v1/admin/setup",
      );
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ error });
    }
  });

  it("caps upstream responses at 2 MiB and fails closed on upstream errors", async () => {
    const big = await get(
      handler(
        liveEnv,
        upstream(() => new Response(new Uint8Array(2 * 1024 * 1024 + 1))),
      ),
      "/api/v1/admin/reviews",
    );
    expect(big.status).toBe(502);
    const down = await get(
      handler(
        liveEnv,
        vi.fn<typeof fetch>(async () => {
          throw new TypeError("redirect");
        }),
      ),
      "/api/v1/admin/reviews",
    );
    expect(down.status).toBe(502);
    expect((await get(handler(), "/api/v1/admin/reviews")).status).toBe(503);
  });
});

describe("Studio routes", () => {
  it("resolves canonical paths with tabs and every legacy deep link", () => {
    for (const id of STUDIO_ROUTE_IDS) {
      const href = studioHref(id);
      expect(resolveStudioLocation(href).route).toBe(id);
    }
    const expected: Record<string, [StudioRouteId, string | null]> = {
      "/overview": ["overview", null],
      "/moderation": ["reviews", "queue"],
      "/replies": ["reviews", "published"],
      "/qa": ["reviews", "qa"],
      "/ai": ["reviews", "qa"],
      "/requests": ["collect", "requests"],
      "/incentives": ["collect", "incentives"],
      "/importers": ["catalog", "importers"],
      "/groups": ["catalog", "groups"],
      "/feeds": ["catalog", "syndication"],
      "/integrations": ["settings", "integrations"],
      "/profile": ["settings", "config"],
    };
    for (const [path, [route, tab]] of Object.entries(expected))
      expect(resolveStudioLocation(path), path).toMatchObject({ route, tab });
    expect(resolveStudioLocation("/", "", "#feeds")).toMatchObject({
      route: "catalog",
      tab: "syndication",
    });
    expect(resolveStudioLocation("/reviews", "?tab=bogus")).toMatchObject({
      route: "reviews",
      tab: null,
    });
    expect(resolveStudioLocation("/constructor")).toMatchObject({ route: "overview" });
    expect(resolveStudioLocation("/widgets", "?focus=1&embedded=1")).toMatchObject({
      focus: true,
      embedded: true,
    });
    expect(studioHref("reviews", { tab: "qa", embedded: true })).toBe("/reviews?tab=qa&embedded=1");
    expect(studioHref("reviews", { tab: "nope" })).toBe("/reviews");
  });
});

const completeStatus = (status: AdminSetupStatus): AdminSetupStatus => ({
  ...status,
  host: { ...status.host, connected: true },
  metafieldSync: { ...status.metafieldSync, enabled: true, syncedProducts: 3 },
  requests: { ...status.requests, enabled: true, senderConfigured: true },
  counts: { ...status.counts, decidedReviews: 4 },
});

function stubViews(): StudioViews {
  const views = {} as Record<StudioRouteId, ComponentType>;
  for (const id of STUDIO_ROUTE_IDS) views[id] = () => createElement("p", { "data-stub-view": id });
  return views;
}

function renderShell(options: {
  readonly session?: StudioSession;
  readonly status?: AdminSetupStatus;
  readonly location?: Partial<StudioLocation>;
  readonly views?: StudioViews;
  readonly preload?: ReadonlyMap<string, unknown>;
  readonly client?: ReviewsAdminClient;
}): string {
  const preload = new Map(options.preload ?? []);
  if (options.status) preload.set(SETUP_STATUS_KEY, options.status);
  return renderToStaticMarkup(
    createElement(StudioApp, {
      session: options.session ?? sampleStudioSession(),
      client: options.client ?? createSampleReviewsAdminClient(),
      views: options.views ?? stubViews(),
      initialLocation: {
        route: "overview",
        tab: null,
        focus: false,
        embedded: false,
        ...options.location,
      },
      preload,
    }),
  );
}

describe("Studio shell", () => {
  let status: AdminSetupStatus;
  beforeAll(async () => {
    status = await createSampleReviewsAdminClient().getSetupStatus();
  });

  it("lands single-app merchants in Reviews with no Console hub or peer apps", () => {
    const html = renderShell({ status });
    for (const path of [
      "/",
      "/reviews",
      "/widgets",
      "/collect",
      "/cro",
      "/catalog",
      "/activity",
      "/settings",
    ])
      expect(html).toContain(`href="${path}"`);
    expect(html).not.toMatch(/>Home<|>Apps<|>Other apps</);
    expect(html).toMatch(/<h1[^>]*>Overview</);
    expect(html).toContain("Fieldwork Goods");
    expect(html).toContain('data-workspace-mode="sample"');
    expect(html).toContain('data-stub-view="overview"');
    expect(html).not.toMatch(/Operator|Eve\b/);
  });

  it("lists the other apps this deployment names when Console does not", () => {
    const session = parseStudioSession({
      ...sampleStudioSession(),
      consoleUrl: "https://console.archway.example/",
      peerApps: [
        { id: "commerce", href: "https://commerce.archway.example/sso" },
        { id: "campaigns", href: "https://campaigns.archway.example/sso" },
        { id: "convert", href: "javascript:alert(1)" },
        { id: "unknown", href: "https://x.example" },
      ],
    });
    const html = renderShell({ session, status });
    expect(html).toContain("Other apps");
    expect(html).toContain('href="https://commerce.archway.example/sso"');
    expect(html).toContain('href="https://campaigns.archway.example/sso"');
    expect(html).not.toContain("https://x.example");
    expect(html).not.toContain("javascript:");
  });

  it("shows the active store as plain text even with several stores", () => {
    const session = parseStudioSession({
      ...sampleStudioSession(),
      stores: [
        {
          name: "Fieldwork Goods",
          domain: "fieldworkgoods.example.com",
          timezone: "America/Chicago",
        },
        {
          name: "Northwind Ceramics",
          domain: "northwindceramics.example.com",
          timezone: "America/New_York",
        },
      ],
    });
    const html = renderShell({ session, status });
    expect(html).not.toContain("<select");
    expect(html).toContain("Fieldwork Goods");
    expect(html).not.toContain("Northwind Ceramics");
  });

  it("keeps setup in settings regardless of progress", () => {
    const html = renderShell({ status });
    expect(html).toContain("Reviews settings");
    expect(html).not.toContain("Finish setup");
    // The menu says how many reviews wait beside Reviews.
    const entry = /<a[^>]*href="\/reviews"[^>]*>(.*?)<\/a>/.exec(html)?.[1];
    expect(entry?.replace(/<[^>]+>/g, "")).toBe(`Reviews${status.counts.pendingModeration}`);
    const storage = new Map([
      [
        "archway-reviews:setup-confirmed",
        JSON.stringify({ sample: ["app_embed", "theme_blocks"] }),
      ],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    try {
      expect(renderShell({ status: completeStatus(status) })).not.toContain("Finish setup");
      expect(renderShell({ status })).toContain("Reviews settings");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("leaves the shared menu out of embedded modes and keeps embedded links chrome-free", () => {
    const embedded = renderShell({
      session: sampleStudioSession({ embedded: true }),
      status,
      location: { route: "reviews", embedded: true },
    });
    expect(embedded).not.toContain('class="aui-frame"');
    expect(embedded).toContain('data-embedded-nav=""');
    expect(embedded).toContain('href="/reviews?embedded=1"');
    expect(embedded).not.toContain("<ui-nav-menu>");
    const shopify = renderShell({
      session: sampleStudioSession({
        embedded: true,
        shopifyEmbedded: true,
        shopifyApiKey: "client-id",
      }),
      status,
    });
    expect(shopify).not.toContain('class="aui-frame"');
    expect(shopify).toContain("<ui-nav-menu>");
    expect(shopify).toContain('<a href="/" rel="home">Overview</a>');
    expect(shopify).toContain("data-embedded-nav");
    expect(shopify.split("data-embedded-nav")[1]?.split("</nav>")[0]).toContain("Settings");
    // Reviews as its own Shopify app: "/" is Reviews itself, so there is nothing to go back to.
    expect(shopify).not.toContain("All apps");
    expect(embedded).not.toContain("All apps");
    expect(
      allAppsHref("?hmac=a&host=aG9zdA&id_token=secret&shop=fieldwork-goods.myshopify.com"),
    ).toBe("/?shop=fieldwork-goods.myshopify.com&host=aG9zdA");

    const mountedShopify = renderShell({
      session: sampleStudioSession({
        shopifyEmbedded: true,
        shopifyApiKey: "client-id",
        embedded: true,
        basePath: "/modules/reviews",
      }),
      status,
    });
    expect(mountedShopify).toContain("All apps");
    expect(mountedShopify).toContain('<a href="/" rel="home">Overview</a>');
    expect(mountedShopify).toContain('<a href="/modules/reviews">Reviews overview</a>');
    expect(mountedShopify).toContain('<a href="/modules/reviews/widgets">Widgets</a>');
  });

  it("supports trusted reverse-proxy mount prefix without reflecting arbitrary headers", async () => {
    expect(resolveStudioLocation("/modules/reviews", "", "", "/modules/reviews").route).toBe(
      "overview",
    );
    expect(
      resolveStudioLocation("/modules/reviews/widgets", "?tab=install", "", "/modules/reviews"),
    ).toMatchObject({ route: "widgets", tab: "install" });
    expect(studioHref("overview", { basePath: "/modules/reviews" })).toBe("/modules/reviews");
    expect(studioHref("widgets", { tab: "install", basePath: "/modules/reviews" })).toBe(
      "/modules/reviews/widgets?tab=install",
    );

    const untrusted = handler({});
    const untrustedRes = await get(untrusted, "/?shop=demo.myshopify.com&host=YWRtaW4", {
      headers: { "x-forwarded-prefix": "/modules/reviews" },
    });
    const untrustedHtml = await untrustedRes.text();
    expect(untrustedHtml).toContain('src="/assets/index-abc123.js"');
    expect(untrustedHtml).not.toContain("/modules/reviews/assets/");

    const trusted = handler({ STUDIO_TRUST_PROXY: "true", SHOPIFY_API_KEY: "client-id" });
    const spoofedRes = await get(trusted, "/?shop=demo.myshopify.com&host=YWRtaW4", {
      headers: { "x-forwarded-prefix": "/evil/path" },
    });
    expect(await spoofedRes.text()).not.toContain("/evil/path");

    const proxiedRes = await get(trusted, "/?shop=demo.myshopify.com&host=YWRtaW4", {
      headers: { "x-forwarded-prefix": "/modules/reviews" },
    });
    const proxiedHtml = await proxiedRes.text();
    expect(proxiedHtml).toContain('href="/modules/reviews/assets/index-def456.css"');
    expect(proxiedHtml).toContain('src="/modules/reviews/assets/index-abc123.js"');
    expect(proxiedHtml).toContain('"basePath":"/modules/reviews"');

    const sessionRes = await get(trusted, "/api/session", {
      headers: { "x-forwarded-prefix": "/modules/reviews" },
    });
    expect((await sessionRes.json()) as { basePath: string }).toMatchObject({
      basePath: "/modules/reviews",
    });
  });

  it("offers a way back in focus mode", () => {
    const widgets = renderShell({
      status,
      views: STUDIO_VIEWS,
      location: { route: "widgets", focus: true },
    });
    expect(widgets).toContain("Exit focus mode");
    const settings = renderShell({
      status,
      location: { route: "settings", tab: "config", focus: true },
    });
    expect(settings).toContain("Back to Settings");
  });
});

describe("Sample workspace", () => {
  it("publishing from the blind queue moves the review and updates setup counts", async () => {
    const client = createSampleReviewsAdminClient();
    const before = await client.getSetupStatus();
    const [item] = await client.getModerationQueue();
    if (!item) throw new Error("sample queue is empty");
    await client.decideReview(item.review.id, {
      decision: { action: "publish", revision: item.review.pending.n },
      commandId: "cmd-publish-1",
    });
    const after = await client.getSetupStatus();
    expect(after.counts.pendingModeration).toBe(before.counts.pendingModeration - 1);
    expect(after.counts.decidedReviews).toBe(before.counts.decidedReviews + 1);
    expect((await client.getModerationQueue()).some((q) => q.review.id === item.review.id)).toBe(
      false,
    );
    const decided = await client.getDecidedReview(item.review.id);
    expect(decided.revision).toHaveProperty("rating");
  });
});

function keysDeep(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const v of value) keysDeep(v, out);
  else if (value && typeof value === "object")
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      keysDeep(v, out);
    }
  return out;
}

describe("FTC 16 CFR 465 rating-blindness and clean-room output", () => {
  it("renders the real blind queue without any rating signal", async () => {
    const client = createSampleReviewsAdminClient();
    const queue = await client.getModerationQueue();
    expect(keysDeep(queue)).not.toContain("rating");
    const html = renderShell({
      client,
      views: STUDIO_VIEWS,
      location: { route: "reviews", tab: "queue" },
      preload: new Map<string, unknown>([["getModerationQueue:{}", queue]]),
    });
    const main = /<main\b[^>]*>([\s\S]*)<\/main>/.exec(html)?.[1] ?? "";
    expect(main).toContain(queue[0]?.review.pending.body.slice(0, 20) ?? "missing");
    expect(main).not.toMatch(/data-rating|★|out of 5 stars|lucide-star\b/);
    expect(main).not.toMatch(/\brating\b/i);
  });

  it("renders every route without forbidden strings", async () => {
    // Brand names that must never appear come from the environment, so none is written here.
    const brands = process.env.FORBIDDEN_BRAND_PATTERNS?.trim();
    const forbiddenBrands = brands ? new RegExp(brands, "i") : null;
    for (const route of STUDIO_ROUTE_IDS) {
      const html = renderShell({ views: STUDIO_VIEWS, location: { route } });
      expect(html, route).not.toMatch(/@archway-ai\//);
      if (forbiddenBrands) expect(html, route).not.toMatch(forbiddenBrands);
      expect(html, route).not.toMatch(/font-family:\s*["']?Inter\b/);
    }
  });
});

describe("Wave 2 security, DDoS and mounted-path hardening", () => {
  it("guards legacy hash prototype lookups, themeEditorLinks, billingReturnUrl and OIDC basePath", async () => {
    expect(resolveStudioLocation("/", "", "#constructor")).toMatchObject({ route: "overview" });
    expect(resolveStudioLocation("/", "", "#toString")).toMatchObject({ route: "overview" });

    const extensions = {
      appEmbed: "reviews-core",
      starRatingBlock: "star-rating",
      productReviewsBlock: "reviews",
      checkoutBlock: "archway-checkout-social-proof",
      customerAccountBlock: "archway-order-reviews",
    } as const;
    expect(themeEditorLinks("evil.example.com", extensions, "key-1")).toEqual({
      appEmbed: null,
      starRating: null,
      reviews: null,
    });
    expect(themeEditorLinks("fieldwork.myshopify.com/evil", extensions, "key-1")).toEqual({
      appEmbed: null,
      starRating: null,
      reviews: null,
    });
    expect(themeEditorLinks(SHOP, extensions, "key-1").appEmbed).toContain(
      `https://${SHOP}/admin/themes/current/editor?context=apps&activateAppId=key-1/reviews-core`,
    );

    expect(
      billingReturnUrl(
        {
          shopifyEmbedded: true,
          shopifyApiKey: "client-1",
          storeDomain: SHOP,
          basePath: "/modules/reviews",
        },
        "https://studio.example.test",
      ),
    ).toBe(`https://${SHOP}/admin/apps/client-1/modules/reviews/settings?tab=billing`);
    expect(
      billingReturnUrl(
        {
          shopifyEmbedded: false,
          shopifyApiKey: null,
          storeDomain: SHOP,
          basePath: "/modules/reviews",
        },
        "https://studio.example.test",
      ),
    ).toBe("https://studio.example.test/modules/reviews/settings?tab=billing");

    const store = new Map<string, string>();
    let redirectedTo = "";
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ accessToken: "tok_mounted", expiresIn: 300 }),
    );
    const location = {
      origin: "https://studio.example.test",
      pathname: "/modules/reviews/reviews",
      search: "",
      hash: "",
      assign: (url: string) => {
        redirectedTo = url;
      },
    };
    const auth = createStudioAuth(
      {
        issuer: "https://console.archway.example",
        clientId: "studio-client",
        audience: "reviews-api",
        scopes: "openid profile",
      },
      {
        storage: {
          getItem: (k) => store.get(k) ?? null,
          setItem: (k, v) => {
            store.set(k, v);
          },
          removeItem: (k) => {
            store.delete(k);
          },
        },
        location,
        isTopLevel: () => true,
        crypto: globalThis.crypto,
        fetchImpl,
        now: () => 1_700_000_000_000,
      },
      "/modules/reviews",
    );
    expect(await auth.signIn()).toBe("redirected");
    const parsedAuth = new URL(redirectedTo);
    expect(parsedAuth.searchParams.get("redirect_uri")).toBe(
      "https://studio.example.test/modules/reviews/auth/callback",
    );
    location.pathname = "/modules/reviews/auth/callback";
    location.search = `?code=abc123&state=${parsedAuth.searchParams.get("state")}`;
    const completed = await auth.completeSignIn();
    expect(completed).toEqual({ ok: true, returnTo: "/modules/reviews/reviews" });
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(
      "https://studio.example.test/modules/reviews/api/auth/token",
    );
  });

  it("compresses static assets with br/gzip, serves 304/HEAD and emits modulepreload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-precomp-"));
    mkdirSync(join(dir, ".vite"), { recursive: true });
    mkdirSync(join(dir, "assets"), { recursive: true });
    const bigJs = `export const payload = "${"a".repeat(2048)}";`;
    writeFileSync(
      join(dir, ".vite", "manifest.json"),
      JSON.stringify({
        "index.html": {
          file: "assets/index-main.js",
          css: ["assets/index-main.css"],
          imports: ["_chunk.js"],
          isEntry: true,
        },
        "_chunk.js": { file: "assets/chunk-123.js" },
      }),
    );
    writeFileSync(join(dir, "assets", "index-main.js"), bigJs);
    writeFileSync(join(dir, "assets", "chunk-123.js"), "export const c = 1;");
    writeFileSync(join(dir, "assets", "index-main.css"), "body{}");

    const h = createReviewsStudioHandler({ env: {}, clientDir: dir });
    const html = await (await get(h, "/")).text();
    expect(html).toContain('<link rel="modulepreload" href="/assets/chunk-123.js">');

    const brRes = await get(h, "/assets/index-main.js", {
      headers: { "accept-encoding": "gzip, br" },
    });
    expect(brRes.status).toBe(200);
    expect(brRes.headers.get("content-encoding")).toBe("br");
    expect(brRes.headers.get("vary")).toBe("Accept-Encoding");
    const etag = brRes.headers.get("etag");
    expect(etag).toMatch(/^"[A-Za-z0-9_-]{16}"$/);
    expect(brotliDecompressSync(Buffer.from(await brRes.arrayBuffer())).toString("utf8")).toBe(
      bigJs,
    );

    const gzRes = await get(h, "/assets/index-main.js", {
      headers: { "accept-encoding": "gzip" },
    });
    expect(gzRes.headers.get("content-encoding")).toBe("gzip");
    expect(gunzipSync(Buffer.from(await gzRes.arrayBuffer())).toString("utf8")).toBe(bigJs);

    const notModified = await get(h, "/assets/index-main.js", {
      headers: { "if-none-match": etag ?? "" },
    });
    expect(notModified.status).toBe(304);

    const headRes = await get(h, "/assets/index-main.js", { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);
  });

  it("enforces proxy security headers, trusted XFF forwarding and per-IP token rate limits", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes("/html-leak")) {
        return new Response("<html><script>alert(1)</script></html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (String(url).includes("/media/m1")) {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
          headers: { "content-type": "image/jpeg", "content-length": "3" },
        });
      }
      return Response.json({ ok: true });
    });
    const env = {
      REVIEWS_API_URL: "https://api.example.test",
      STUDIO_TRUST_PROXY: "true",
      CONSOLE_OIDC_ISSUER: "https://console.archway.example",
      CONSOLE_OIDC_CLIENT_ID: "studio-client",
      CONSOLE_OIDC_AUDIENCE: "reviews-api",
    };
    const h = handler(env, fetchImpl);

    const forwarded = await get(h, "/api/v1/admin/setup", {
      headers: { "x-forwarded-for": "198.51.100.1, 203.0.113.5" },
    });
    expect(forwarded.status).toBe(200);
    expect(forwarded.headers.get("content-security-policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
    expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get("x-forwarded-for")).toBe(
      "198.51.100.1, 203.0.113.5",
    );

    const htmlRefused = await get(h, "/api/v1/admin/html-leak");
    expect(htmlRefused.status).toBe(502);
    expect(await htmlRefused.json()).toEqual({ error: "upstream_unexpected_content_type" });

    const media = await get(h, "/api/v1/admin/moderation/items/rev-1/media/m1");
    expect(media.status).toBe(200);
    expect(media.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect((await media.arrayBuffer()).byteLength).toBe(3);

    const sessionRes = await get(h, "/api/session");
    expect(sessionRes.headers.get("vary")).toBe("Authorization, X-Forwarded-Prefix");

    // Token endpoint allows 20 requests/min per rightmost XFF IP; spoofed left IP cannot bypass.
    for (let i = 0; i < 20; i += 1) {
      const res = await get(h, "/api/auth/token", {
        method: "POST",
        headers: {
          origin: "https://studio.example.test",
          "content-type": "application/json",
          "x-forwarded-for": `198.51.100.${i + 1}, 203.0.113.77`,
        },
        body: JSON.stringify({ code: "bad" }),
      });
      expect(res.status).toBe(400);
    }
    const throttled = await get(h, "/api/auth/token", {
      method: "POST",
      headers: {
        origin: "https://studio.example.test",
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.99, 203.0.113.77",
      },
      body: JSON.stringify({ code: "bad" }),
    });
    expect(throttled.status).toBe(429);
    expect(Number(throttled.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    const otherIp = await get(h, "/api/auth/token", {
      method: "POST",
      headers: {
        origin: "https://studio.example.test",
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.88",
      },
      body: JSON.stringify({ code: "bad" }),
    });
    expect(otherIp.status).toBe(400);
  });

  it("enforces Node edge Host validation, GET-body refusal, server caps and chunked 413", async () => {
    const server = startReviewsStudioServer({
      env: {
        REVIEWS_API_URL: "https://api.example.test",
        CONSOLE_OIDC_ISSUER: "https://console.archway.example",
        CONSOLE_OIDC_CLIENT_ID: "studio-client",
        CONSOLE_OIDC_AUDIENCE: "reviews-api",
      },
      clientDir,
      port: 0,
    });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const { port } = server.address() as AddressInfo;

    const send = (opts: {
      path: string;
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    }) =>
      new Promise<{
        status: number;
        body: string;
        headers: Record<string, string | string[] | undefined>;
      }>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            path: opts.path,
            method: opts.method ?? "GET",
            headers: opts.headers,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
                headers: res.headers,
              }),
            );
          },
        );
        req.on("error", reject);
        if (opts.body) req.write(opts.body);
        req.end();
      });

    try {
      expect(server.requestTimeout).toBe(30_000);
      expect(server.maxRequestsPerSocket).toBe(1000);
      expect(server.maxConnections).toBe(2048);

      const badHost = await send({ path: "/api/health", headers: { host: "bad host:999999" } });
      expect(badHost.status).toBe(400);
      expect(JSON.parse(badHost.body)).toEqual({ error: "invalid_host" });

      const getBody = await send({
        path: "/api/health",
        method: "GET",
        headers: { "content-length": "5" },
        body: "hello",
      });
      expect(getBody.status).toBe(400);
      expect(JSON.parse(getBody.body)).toEqual({ error: "body_not_allowed" });

      const threeMiB = 3 * 1024 * 1024;
      const post = async (path: string, body: string, statedLength: number) =>
        (
          await send({
            path,
            method: "POST",
            headers: {
              origin: `http://127.0.0.1:${port}`,
              authorization: "Bearer aaa.bbb.ccc",
              "content-type": "application/json",
              "content-length": String(statedLength),
            },
            body,
          })
        ).status;
      const pictures = "x".repeat(threeMiB);
      expect(await post("/api/v1/admin/imports/pictures", pictures, threeMiB)).not.toBe(413);
      // Refused by the stated length, before the body. Sending all of it would race the close.
      expect(await post("/api/v1/admin/reviews", "x", threeMiB)).toBe(413);

      const chunkedBig = await send({
        path: "/api/auth/token",
        method: "POST",
        headers: {
          origin: `http://127.0.0.1:${port}`,
          "content-type": "application/json",
          "transfer-encoding": "chunked",
        },
        body: JSON.stringify({ code: "x".repeat(20_000) }),
      });
      expect(chunkedBig.status).toBe(413);
      expect(JSON.parse(chunkedBig.body)).toEqual({ error: "payload_too_large" });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("upstream API URL policy", () => {
  it("refuses non-localhost http REVIEWS_API_URL unless STUDIO_ALLOW_HTTP_API=true", async () => {
    const blocked = await (
      await get(handler({ REVIEWS_API_URL: "http://api:3000" }), "/api/ready")
    ).json();
    expect(blocked).toEqual({ ok: true, mode: "sample" });

    const allowed = await (
      await get(
        handler({ REVIEWS_API_URL: "http://api:3000", STUDIO_ALLOW_HTTP_API: "true" }),
        "/api/ready",
      )
    ).json();
    expect(allowed).toEqual({ ok: true, mode: "live" });

    for (const bad of ["http://user:pass@api:3000", "http://api:3000?x=1", "ftp://api:3000"]) {
      const res = await (
        await get(handler({ REVIEWS_API_URL: bad, STUDIO_ALLOW_HTTP_API: "true" }), "/api/ready")
      ).json();
      expect(res).toEqual({ ok: true, mode: "sample" });
    }
  });
});

afterAll(() => vi.unstubAllGlobals());

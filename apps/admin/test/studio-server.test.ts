import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AdminSetupStatus, ReviewsAdminClient } from "../src/client.ts";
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
import { SETUP_STATUS_KEY, StudioApp, type StudioViews } from "../src/studio/StudioApp.tsx";
import { STUDIO_VIEWS } from "../src/studio/views.ts";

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
      ["referrer-policy", "no-referrer"],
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

describe("BFF proxy", () => {
  const liveEnv = { REVIEWS_API_URL: "https://api.example.test/base" };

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
    expect((await get(h, "/api/v1/admin/reviews", { method: "PATCH" })).status).toBe(405);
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
    expect(html).toContain('data-rail="single-app"');
    const routes = [...html.matchAll(/data-rail-route="([a-z]+)"/g)].map((m) => m[1]);
    expect(routes).toEqual([
      "overview",
      "reviews",
      "widgets",
      "collect",
      "cro",
      "catalog",
      "activity",
      "settings",
    ]);
    expect(html).not.toContain("data-peer-app");
    expect(html).not.toMatch(/>Home<|>Apps</);
    expect(html).toContain('data-breadcrumb="overview"');
    expect(html).toMatch(/data-store-name=""[^>]*>Fieldwork Goods</);
    expect(html).not.toContain("data-store-switcher");
    expect(html).toContain('data-workspace-mode="sample"');
    expect(html).toContain('data-operator=""');
    expect(html).toContain('data-stub-view="overview"');
    expect(html).not.toMatch(/Operator|Eve\b/);
  });

  it("shows Home, a Reviews group, only the provided peer apps, and Apps for multi-app merchants", () => {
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
    expect(html).toContain('data-rail="multi-app"');
    expect(html).toContain('data-rail-group="reviews"');
    expect([...html.matchAll(/data-peer-app="([a-z]+)"/g)].map((m) => m[1])).toEqual([
      "commerce",
      "campaigns",
    ]);
    expect(html).toContain('href="https://console.archway.example/"');
    expect(html).toContain('href="https://console.archway.example/apps"');
    expect(html).not.toContain("javascript:");
    expect(html).toContain('data-console-link=""');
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
    expect(html).not.toContain("data-store-switcher");
    expect(html).not.toContain("<select");
    expect(html).toMatch(/data-store-name=""[^>]*>Fieldwork Goods</);
  });

  it("shows the Finish setup cue with progress until all six steps are done", () => {
    const html = renderShell({ status });
    expect(html).toMatch(/Finish setup \(\d\/6\)/);
    expect(html).toContain('data-rail-count=""');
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
      expect(renderShell({ status: completeStatus(status) })).not.toContain("data-finish-setup");
      expect(renderShell({ status })).toContain("data-finish-setup");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("omits the rail in embedded modes and keeps embedded links chrome-free", () => {
    const embedded = renderShell({
      session: sampleStudioSession({ embedded: true }),
      status,
      location: { route: "reviews", embedded: true },
    });
    expect(embedded).not.toContain("archway-shell__panel");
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
    expect(shopify).not.toContain("archway-shell__panel");
    expect(shopify).toContain("<ui-nav-menu>");
    expect(shopify).toContain('<a href="/" rel="home">Overview</a>');
    expect(shopify).not.toContain("data-embedded-nav");

    const mountedShopify = renderShell({
      session: sampleStudioSession({
        shopifyEmbedded: true,
        shopifyApiKey: "client-id",
        embedded: true,
        basePath: "/modules/reviews",
      }),
      status,
    });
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

  it("collapses the rail and offers a way back in focus mode", () => {
    const widgets = renderShell({ status, location: { route: "widgets", focus: true } });
    expect(widgets).toContain('data-rail="true"');
    expect(widgets).toContain("Back to Widgets");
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
    const forbidden = /Magic Story|Bali Body|@archway-ai\//;
    for (const route of STUDIO_ROUTE_IDS) {
      const html = renderShell({ views: STUDIO_VIEWS, location: { route } });
      expect(html, route).not.toMatch(forbidden);
      expect(html, route).not.toMatch(/font-family:\s*["']?Inter\b/);
    }
  });

  it("keeps client names out of the Studio source", () => {
    const root = join(import.meta.dirname, "..", "src");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(tsx?|css)$/.test(name)) files.push(path);
      }
    };
    walk(root);
    for (const file of files)
      expect(readFileSync(file, "utf8"), file).not.toMatch(/Magic Story|Bali Body/);
  });
});

afterAll(() => vi.unstubAllGlobals());

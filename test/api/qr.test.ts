import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AdminAuthContext } from "../../src/api/admin-profile.ts";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { DEFAULT_REVIEWS_PROFILE } from "../../src/domain/reviews-profile.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { agent, createWorld, lead, moderator, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const STOREFRONT = "https://fieldworkgoods.example.com";
const UTM = "utm_source=qr&utm_medium=packaging";
const ACTORS = { lead, moderator, agent } as const;
const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: APP,
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomBytes(32).toString("base64"),
  SENDER_HMAC_SECRET: randomBytes(32).toString("base64"),
});

async function authenticateAdmin(request: Request): Promise<AdminAuthContext | null> {
  const who = request.headers.get("x-test-auth");
  const tenantId = request.headers.get("x-test-tenant");
  if (!tenantId || (who !== "lead" && who !== "moderator" && who !== "agent")) return null;
  return { tenantId, actor: ACTORS[who] };
}

interface QrBody {
  readonly targetUrl: string;
  readonly svg: string;
  readonly filename: string;
}

describe("review QR codes", () => {
  let w: World;
  let app: (request: Request) => Promise<Response>;
  let tenant: { id: string; publicKey: string };
  let subpath: { id: string; publicKey: string };
  let shopOnly: { id: string; publicKey: string };
  let bare: { id: string; publicKey: string };

  beforeAll(async () => {
    w = await createWorld();
    app = createReviewsAppHandler({
      ...composeReviewsApp(w.pool, config, w.clock),
      authenticateAdmin,
    });
    tenant = await w.tenant();
    const profile = {
      ...DEFAULT_REVIEWS_PROFILE,
      host: { ...DEFAULT_REVIEWS_PROFILE.host, storefrontBaseUrl: STOREFRONT },
    };
    await w.core.applyProfile(
      tenant.id,
      profile,
      await w.core.planProfile(tenant.id, profile),
      lead,
    );
    subpath = await w.tenant("qr-subpath.myshopify.com");
    const subpathProfile = {
      ...DEFAULT_REVIEWS_PROFILE,
      host: {
        ...DEFAULT_REVIEWS_PROFILE.host,
        storefrontBaseUrl: "https://brand.example.com/shop",
      },
    };
    await w.core.applyProfile(
      subpath.id,
      subpathProfile,
      await w.core.planProfile(subpath.id, subpathProfile),
      lead,
    );
    shopOnly = await w.tenant("qr-shop.myshopify.com");
    bare = await w.tenant("no_domain_shop_key");
  });
  afterAll(() => w.close());

  function admin(path: string, as?: keyof typeof ACTORS, tenantId = tenant.id, method = "GET") {
    const headers: Record<string, string> = {};
    if (as) {
      headers["x-test-auth"] = as;
      headers["x-test-tenant"] = tenantId;
    }
    return app(new Request(`${APP}${path}`, { method, headers }));
  }

  function scan(path: string, ip = "198.51.100.7") {
    return app(new Request(`${APP}${path}`, { headers: { "x-forwarded-for": ip } }));
  }

  it("refuses unauthenticated callers, agents and other methods", async () => {
    expect((await admin("/v1/admin/qr/store")).status).toBe(401);
    expect((await admin("/v1/admin/qr/products/mug")).status).toBe(401);
    expect((await admin("/v1/admin/qr/store", "agent")).status).toBe(403);
    expect((await admin("/v1/admin/qr/store", "lead", tenant.id, "POST")).status).toBe(405);
    expect((await admin("/v1/admin/qr/other", "lead")).status).toBe(404);
  });

  it("returns the store code with its short link, SVG and filename", async () => {
    const res = await admin("/v1/admin/qr/store", "moderator");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    const body = (await res.json()) as QrBody;
    expect(body).toEqual({
      targetUrl: `${APP}/v1/${tenant.publicKey}/qr/store?${UTM}`,
      svg: expect.stringMatching(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/),
      filename: "archway-reviews-qr-store.svg",
    });
    expect(body.svg).toContain("<title>Share your honest review</title>");
    expect(body.svg).not.toContain("@");
  });

  it("returns a product code and encodes the product ID in the link", async () => {
    const res = await admin(
      `/v1/admin/qr/products/${encodeURIComponent("gid://shopify/Product/42")}`,
      "lead",
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as QrBody;
    expect(body.targetUrl).toBe(
      `${APP}/v1/${tenant.publicKey}/qr/gid%3A%2F%2Fshopify%2FProduct%2F42?${UTM}`,
    );
    expect(new URL(body.targetUrl).searchParams.get("utm_source")).toBe("qr");
    expect(new URL(body.targetUrl).searchParams.get("utm_medium")).toBe("packaging");
    expect(body.filename).toBe("archway-reviews-qr-gid-shopify-Product-42.svg");
    expect((await admin("/v1/admin/qr/products/bad%20id", "lead")).status).toBe(400);
  });

  it("carries a product page path in the short link, and a scan lands on that page's reviews", async () => {
    const res = await admin(
      `/v1/admin/qr/products/mug?path=${encodeURIComponent("/products/ceramic-mug")}`,
      "lead",
    );
    expect(res.status).toBe(200);
    const { targetUrl } = (await res.json()) as QrBody;
    expect(targetUrl).toBe(`${APP}/v1/${tenant.publicKey}/qr/mug?p=/products/ceramic-mug&${UTM}`);

    const scanned = await scan(targetUrl.slice(APP.length));
    expect(scanned.status).toBe(302);
    expect(scanned.headers.get("location")).toBe(
      `${STOREFRONT}/products/ceramic-mug?${UTM}#archway-reviews`,
    );
  });

  const BAD_PATHS = [
    "",
    "products/mug",
    "//evil.com",
    "/\\evil.com",
    "/a//b",
    "https://evil.com",
    "javascript:alert(1)",
    "/a?b",
    "/a#b",
    "/a b",
    "/a\tb",
    "/a\nb",
    "/a\u0000b",
    "/a‮b",
    "/%2F%2Fevil.com",
    "/%5cevil.com",
    `/${"a".repeat(200)}`,
    "/products/../../admin",
    "/products/%2e%2e/admin",
    "/products/%2E%2E/admin",
    "/products/%zz",
  ];

  it("answers 400 for a page path that is not a path on the storefront", async () => {
    for (const path of BAD_PATHS) {
      const res = await admin(`/v1/admin/qr/products/mug?path=${encodeURIComponent(path)}`, "lead");
      expect(res.status, JSON.stringify(path)).toBe(400);
    }
    // A store code has no product page.
    expect((await admin("/v1/admin/qr/store?path=%2Fproducts%2Fmug", "lead")).status).toBe(400);
    // The longest path passes the rule but, with the link around it, outgrows a printable code.
    const longest = await admin(
      `/v1/admin/qr/products/mug?path=${encodeURIComponent(`/${"a".repeat(199)}`)}`,
      "lead",
    );
    expect(longest.status).toBe(422);
    expect(await longest.json()).toEqual({ error: "qr_too_long" });
  });

  it("answers 400 to a scan whose page path is not a storefront path", async () => {
    for (const path of BAD_PATHS) {
      const res = await scan(`/v1/${tenant.publicKey}/qr/mug?p=${encodeURIComponent(path)}&${UTM}`);
      expect(res.status, JSON.stringify(path)).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }
    // Raw, unencoded dot segments reach the handler as written.
    const raw = await scan(`/v1/${tenant.publicKey}/qr/mug?p=/products/%2e%2e/admin&${UTM}`);
    expect(raw.status).toBe(400);
  });

  it("answers 400 to a store scan that carries a page path", async () => {
    const res = await scan(`/v1/${tenant.publicKey}/qr/store?p=/account/logout&${UTM}`);
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  it("keeps a scan under the storefront's subpath", async () => {
    const res = await scan(`/v1/${subpath.publicKey}/qr/mug?p=/products/x&${UTM}`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `https://brand.example.com/shop/products/x?${UTM}#archway-reviews`,
    );
  });

  it("serves the SVG file itself with an SVG content type", async () => {
    const res = await admin("/v1/admin/qr/products/mug?format=svg", "lead");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="archway-reviews-qr-mug.svg"',
    );
    expect(await res.text()).toMatch(/^<svg[^>]*>.*<path [^>]*d="M/);
    expect((await admin("/v1/admin/qr/store?format=png", "lead")).status).toBe(400);
  });

  it("answers 409 storefront_not_configured when the profile has no storefront", async () => {
    const res = await admin("/v1/admin/qr/store", "lead", bare.id);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "storefront_not_configured" });
  });

  it("redirects a scan to the storefront's review block and keeps the UTM parameters", async () => {
    for (const subject of ["store", "mug", "gid%3A%2F%2Fshopify%2FProduct%2F42"]) {
      const res = await scan(`/v1/${tenant.publicKey}/qr/${subject}?${UTM}`);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(`${STOREFRONT}/?${UTM}#archway-reviews`);
      expect(res.headers.get("cache-control")).toBe("public, max-age=300");
      expect(await res.text()).toBe("");
    }
    const viaShop = await scan(`/v1/${shopOnly.publicKey}/qr/store?${UTM}&utm_campaign=spring`);
    expect(viaShop.headers.get("location")).toBe(
      `https://qr-shop.myshopify.com/?${UTM}&utm_campaign=spring#archway-reviews`,
    );
  });

  it("never redirects off the storefront's origin", async () => {
    const attempts = [
      `/v1/${tenant.publicKey}/qr/store?next=https://evil.example&utm_source=//evil.example`,
      `/v1/${tenant.publicKey}/qr/%2F%2Fevil.example?url=https://evil.example`,
      `/v1/${tenant.publicKey}/qr/https:%2F%2Fevil.example`,
      `/v1/${tenant.publicKey}/qr/store?utm_medium=x%0d%0aLocation:%20https://evil.example`,
    ];
    for (const path of attempts) {
      const res = await scan(path);
      expect(res.status).toBe(302);
      const location = new URL(res.headers.get("location")!);
      expect(location.origin).toBe(STOREFRONT);
      expect(location.href).not.toContain("evil");
    }
  });

  it("answers 404 for an unknown key, a bad product ID, an inactive tenant or no storefront", async () => {
    const gone = await w.tenant();
    await withTenantTransaction(w.pool, gone.id, (db) =>
      db.query("update tenant set uninstalled_at = now() where id = $1", [gone.id]),
    );
    for (const path of [
      "/v1/pk_doesnotexist0123456789/qr/store",
      `/v1/${tenant.publicKey}/qr/bad%20id`,
      `/v1/${tenant.publicKey}/qr/${"x".repeat(129)}`,
      `/v1/${tenant.publicKey}/qr/%E0%A4%A`,
      `/v1/${gone.publicKey}/qr/store`,
      `/v1/${bare.publicKey}/qr/store`,
    ]) {
      const res = await scan(path);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    }
  });

  it.each([
    ["uninstall", false],
    ["shop/redact", true],
  ])("stops redirecting at once after %s, while the key is still cached", async (_, redact) => {
    const shop = await w.tenant(`qr-gone-${redact ? "redact" : "uninstall"}.myshopify.com`);
    const path = `/v1/${shop.publicKey}/qr/store`;
    // The first scan puts the key in the public read cache.
    expect((await scan(path, "198.51.100.40")).status).toBe(302);
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      shop.id,
      w.clock.now(),
    ]);
    if (redact) expect(await w.core.requestTenantRedaction(shop.id)).toBe(true);
    const res = await scan(path, "198.51.100.40");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  it("counts scans against the shared public read limit", async () => {
    const limited = createReviewsAppHandler({
      ...composeReviewsApp(w.pool, config, w.clock),
      authenticateAdmin,
      publicReadRateLimitPerMinute: 2,
    });
    const call = () =>
      limited(
        new Request(`${APP}/v1/${tenant.publicKey}/qr/store`, {
          headers: { "x-forwarded-for": "203.0.113.99" },
        }),
      );
    expect((await call()).status).toBe(302);
    expect((await call()).status).toBe(302);
    expect((await call()).status).toBe(429);
  });
});

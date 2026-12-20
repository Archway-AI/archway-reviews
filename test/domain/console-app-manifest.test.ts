import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ADMIN_SECTION_IDS, resolveReviewsAdminSection } from "../../apps/admin/src/sections.ts";
import { buildMcpManifestDocument } from "../../src/api/config-v1.ts";
import { REVIEWS_CONFIG_SCHEMA_ID } from "../../src/domain/config-v1.ts";
import {
  buildStoreScope,
  canonicalConsoleStoreId,
  CONSOLE_APP_SCHEMA_ID,
  CONSOLE_IDENTIFIER_RE,
  normalizeUuidLower,
  parseStoreScope,
  resolveAppDeepLink,
  validateConsoleAppManifest,
  type ConsoleAppManifest,
} from "../../src/domain/console-app.ts";
import {
  buildStoreScope as kitBuildStoreScope,
  parseStoreScope as kitParseStoreScope,
  resolveAppDeepLink as kitResolveAppDeepLink,
  validateConsoleAppManifest as kitValidateConsoleAppManifest,
} from "../support/console-kit-0.1.0/manifest.ts";

const raw: unknown = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "..", "console-app.manifest.json"), "utf8"),
);
const validated = validateConsoleAppManifest(raw);
if (!validated.ok) throw new Error(validated.errors.join("; "));
const manifest = validated.manifest;

function clone(): Record<string, any> {
  return structuredClone(raw) as Record<string, any>;
}

function errorsOf(value: unknown, options?: { allowLoopbackHttp?: boolean }): string[] {
  const result = validateConsoleAppManifest(value, options);
  return result.ok ? [] : [...result.errors];
}

function allKeys(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(allKeys);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) => [key, ...allKeys(child)]);
}

describe("console-app.manifest.json (archway.console-app.v1)", () => {
  it("has only the standard's keys and no secret fields", () => {
    expect(Object.keys(manifest)).toEqual([
      "schema",
      "appSlug",
      "displayName",
      "category",
      "tier",
      "launcherOrder",
      "storeScope",
      "surfaces",
      "auth",
      "config",
      "deepLinks",
      "pairedApps",
    ]);
    expect(Object.keys(manifest.surfaces)).toEqual([
      "studioUrl",
      "apiBaseUrl",
      "healthPath",
      "readyPath",
      "configBasePath",
      "mcpPath",
    ]);
    expect(Object.keys(manifest.auth)).toEqual(["mode", "actorKinds", "allowedRoles", "roleMap"]);
    expect(Object.keys(manifest.config)).toEqual(["schema", "supportsPlanHash", "supportsDryRun"]);
    expect(
      allKeys(manifest).filter((key) => /secret|token|password|credential|key/i.test(key)),
    ).toEqual([]);
  });

  it("identifies Reviews as a store-scoped Tier 1 growth app", () => {
    expect(manifest.schema).toBe("archway.console-app.v1");
    expect(manifest.appSlug).toBe("reviews");
    expect(manifest.appSlug).toMatch(/^[a-z][a-z0-9_-]{1,63}$/);
    expect(manifest.displayName).toBe("Reviews");
    expect(manifest.category).toBe("growth");
    expect(manifest.tier).toBe(1);
    expect(manifest.storeScope).toBe("required");
    expect(Number.isInteger(manifest.launcherOrder)).toBe(true);
    expect(manifest.launcherOrder).toBeGreaterThanOrEqual(0);
    expect(manifest.launcherOrder).toBeLessThanOrEqual(999);
    expect(manifest.pairedApps).toEqual(["commerce", "convert", "campaigns"]);
  });

  it("points at canonical HTTPS origins", () => {
    for (const origin of [manifest.surfaces.studioUrl, manifest.surfaces.apiBaseUrl]) {
      const url = new URL(origin ?? "");
      expect(url.protocol).toBe("https:");
      expect(url.username + url.password + url.search + url.hash).toBe("");
      expect(origin).toBe(url.origin);
    }
    expect(manifest.surfaces.studioUrl).toBe("https://reviews.archwayai.com");
    expect(manifest.surfaces.apiBaseUrl).toBe("https://api.reviews.archwayai.com");
  });

  it("names the routes Reviews serves", () => {
    const { healthPath, readyPath, configBasePath, mcpPath } = manifest.surfaces;
    expect({ healthPath, readyPath, configBasePath, mcpPath }).toEqual({
      healthPath: "/healthz",
      readyPath: "/readyz",
      configBasePath: "/v1/config",
      mcpPath: "/v1/mcp",
    });
    const { mcp, ...configRoutes } = buildMcpManifestDocument([]).endpoints;
    expect(mcpPath).toBe(mcp);
    for (const route of Object.values(configRoutes)) {
      expect(route.startsWith(`${configBasePath}/`)).toBe(true);
    }
  });

  it("admits people only and maps Console roles onto Reviews roles", () => {
    expect(manifest.auth.mode).toBe("oidc_jwt_v1");
    expect(manifest.auth.actorKinds).toEqual(["person"]);
    expect(manifest.auth.allowedRoles).toEqual(["owner", "admin", "member"]);
    expect(manifest.auth.roleMap).toEqual({ owner: "lead", admin: "lead", member: "moderator" });
  });

  it("declares the Reviews config schema with plan hash and dry run", () => {
    expect(manifest.config).toEqual({
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      supportsPlanHash: true,
      supportsDryRun: true,
    });
  });

  it("validates against the archway.console-app.v1 contract", () => {
    expect(CONSOLE_APP_SCHEMA_ID).toBe("archway.console-app.v1");
    expect(validateConsoleAppManifest(raw).ok).toBe(true);
  });

  it("resolves every deep link to an absolute Studio URL that maps to an admin section", () => {
    const sections: readonly string[] = ADMIN_SECTION_IDS;
    expect(manifest.deepLinks).toEqual({
      overview: "/",
      moderation: "/moderation",
      qa: "/qa",
      cro: "/cro",
      importers: "/importers",
      groups: "/groups",
      feeds: "/feeds",
      profile: "/profile",
    });
    const studio = new URL(manifest.surfaces.studioUrl);
    for (const name of Object.keys(manifest.deepLinks)) {
      const url = new URL(resolveAppDeepLink(manifest, name));
      expect(url.origin).toBe(studio.origin);
      const section = resolveReviewsAdminSection(url.pathname);
      expect(sections).toContain(section);
      expect(section).toBe(name === "overview" ? "moderation" : name);
    }
  });
});

describe("validateConsoleAppManifest rejections", () => {
  it("rejects non-objects", () => {
    expect(errorsOf(null)).not.toEqual([]);
    expect(errorsOf([])).not.toEqual([]);
  });

  it("rejects the old hash-anchor deep links", () => {
    const m = clone();
    m.deepLinks = { moderation: "/#moderation" };
    expect(errorsOf(m).join("\n")).toMatch(/deepLinks\.moderation/);
  });

  it("rejects unknown top-level and nested fields", () => {
    for (const path of [[], ["surfaces"], ["auth"], ["config"]] as const) {
      const m = clone();
      const target = path.length === 0 ? m : m[path[0]];
      target.extra = "x";
      expect(errorsOf(m).join("\n")).toMatch(/extra: unknown field/);
    }
  });

  it("rejects hostKit and extensionSurfaces", () => {
    for (const key of ["hostKit", "extensionSurfaces"]) {
      const m = clone();
      m[key] = {};
      expect(errorsOf(m)).toContain(`${key}: unknown field`);
    }
  });

  it("rejects secret-like keys and values", () => {
    const keyed = clone();
    keyed.config.apiKey = "x";
    expect(errorsOf(keyed).join("\n")).toMatch(/secret-like key/);
    for (const value of [
      "sk_live_abc",
      "-----BEGIN PRIVATE KEY-----",
      "eyJhbGci.eyJzdWI.sig",
      "Bearer abc",
    ]) {
      const m = clone();
      m.displayName = value;
      expect(errorsOf(m).join("\n")).toMatch(/credential/);
    }
  });

  it("rejects bad slugs and schema ids", () => {
    const slug = clone();
    slug.appSlug = "Reviews";
    expect(errorsOf(slug)).toContain("appSlug: invalid slug");
    const paired = clone();
    paired.pairedApps = ["ok", "Bad Slug"];
    expect(errorsOf(paired)).toContain("pairedApps[1]: invalid slug");
    const link = clone();
    link.deepLinks = { "Bad Key": "/x" };
    expect(errorsOf(link).join("\n")).toMatch(/deepLinks\.Bad Key: key must match/);
    const schema = clone();
    schema.schema = "archway.console-app.v2";
    expect(errorsOf(schema).join("\n")).toMatch(/schema: must equal/);
  });

  it("rejects non-canonical URLs", () => {
    for (const url of [
      "https://Reviews.archwayai.com",
      "https://reviews.archwayai.com:443",
      "https://reviews.archwayai.com/?a=1",
      "https://user:pw@reviews.archwayai.com",
      "https://reviews.archwayai.com#x",
      "https://xn--e1afmkfd.archwayai.com",
      "https://localhost",
      "http://reviews.archwayai.com",
      "http://localhost:3000",
    ]) {
      const m = clone();
      m.surfaces.studioUrl = url;
      expect(errorsOf(m).join("\n"), url).toMatch(/surfaces\.studioUrl: must be a canonical/);
    }
  });

  it("allows loopback http only when asked", () => {
    const m = clone();
    m.surfaces.studioUrl = "http://localhost:3000";
    m.surfaces.apiBaseUrl = "http://127.0.0.1:8080";
    expect(errorsOf(m)).not.toEqual([]);
    expect(errorsOf(m, { allowLoopbackHttp: true })).toEqual([]);
  });

  it("rejects bad route paths", () => {
    for (const path of [
      "healthz",
      "//x",
      "/a?b",
      "/a#b",
      "/a\\b",
      "/a%2e",
      "/a/../b",
      "/./a",
      "/a/",
    ]) {
      const m = clone();
      m.surfaces.healthPath = path;
      expect(errorsOf(m), path).not.toEqual([]);
    }
  });

  it("rejects bad tier, launcherOrder, storeScope, actorKinds and allowedRoles", () => {
    const cases: [string, unknown][] = [
      ["tier", 0],
      ["tier", 4],
      ["tier", 1.5],
      ["launcherOrder", -1],
      ["launcherOrder", 1000],
      ["storeScope", "always"],
    ];
    for (const [key, value] of cases) {
      const m = clone();
      m[key] = value;
      expect(errorsOf(m), `${key}=${String(value)}`).not.toEqual([]);
    }
    for (const actorKinds of [[], ["robot"]]) {
      const m = clone();
      m.auth.actorKinds = actorKinds;
      expect(errorsOf(m)).not.toEqual([]);
    }
    for (const allowedRoles of [[], ["root"]]) {
      const m = clone();
      m.auth.allowedRoles = allowedRoles;
      expect(errorsOf(m)).not.toEqual([]);
    }
  });

  it("requires roleMap to match allowedRoles exactly", () => {
    const missing = clone();
    delete missing.auth.roleMap.member;
    expect(errorsOf(missing)).toContain("auth.roleMap: missing entry for member");
    const extra = clone();
    extra.auth.roleMap.viewer = "viewer";
    expect(errorsOf(extra)).toContain(
      "auth.roleMap.viewer: role is not listed in auth.allowedRoles",
    );
  });

  it("rejects an own __proto__ key as unknown", () => {
    const m = JSON.parse(JSON.stringify(raw).replace("{", '{"__proto__":{"x":1},')) as unknown;
    expect(errorsOf(m)).toContain("__proto__: unknown field");
  });

  it("rejects param segments in surface paths and bad param names", () => {
    const surface = clone();
    surface.surfaces.mcpPath = "/v1/:id";
    expect(errorsOf(surface)).not.toEqual([]);
    const link = clone();
    link.deepLinks = { review: "/reviews/{Bad Name}" };
    expect(errorsOf(link)).not.toEqual([]);
    link.deepLinks = { review: "/reviews/:id" };
    expect(errorsOf(link).join("\n")).toMatch(/deepLinks\.review: invalid path segment :id/);
  });
});

const STUDIO = "https://reviews.archwayai.com";

function withLinks(deepLinks: Record<string, string>, extra: Record<string, unknown> = {}) {
  return { ...clone(), deepLinks, ...extra };
}

const templated = withLinks({
  review: "/moderation/{reviewId}",
  pair: "/a/{x}/b/{y}",
  root: "/",
}) as unknown as ConsoleAppManifest;

describe("resolveAppDeepLink", () => {
  it("substitutes params into an absolute URL and encodes them", () => {
    expect(resolveAppDeepLink(templated, "review", { reviewId: "rev-1" })).toBe(
      `${STUDIO}/moderation/rev-1`,
    );
    expect(resolveAppDeepLink(templated, "pair", { x: "1", y: "u:2.3" })).toBe(
      `${STUDIO}/a/1/b/u%3A2.3`,
    );
    expect(resolveAppDeepLink(templated, "root")).toBe(STUDIO);
  });

  it("rejects unknown and reserved keys", () => {
    expect(() => resolveAppDeepLink(manifest, "nope")).toThrow(/Unknown deep link/);
    for (const key of ["__proto__", "constructor", "prototype", "hasOwnProperty", "toString"]) {
      expect(() => resolveAppDeepLink(manifest, key), key).toThrow(/Unknown deep link/);
    }
  });

  it("rejects missing and unexpected params", () => {
    expect(() => resolveAppDeepLink(templated, "review")).toThrow(/Missing deep link parameter/);
    expect(() => resolveAppDeepLink(templated, "pair", { x: "1" })).toThrow(/Missing/);
    expect(() => resolveAppDeepLink(templated, "root", { extra: "1" })).toThrow(/Unexpected/);
    expect(() => resolveAppDeepLink(templated, "review", { reviewId: "a", extra: "b" })).toThrow(
      /Unexpected/,
    );
  });

  it("rejects traversal and malformed param values", () => {
    for (const value of ["..", ".", "a/b", "%2e", "", "a b", "caf\u00e9", "x".repeat(129)]) {
      expect(() => resolveAppDeepLink(templated, "review", { reviewId: value }), value).toThrow(
        /Invalid deep link parameter value/,
      );
    }
  });

  it("revalidates the template and the studio URL at resolution", () => {
    const badTemplate = withLinks({ bad: "/a/:id" }) as unknown as ConsoleAppManifest;
    expect(() => resolveAppDeepLink(badTemplate, "bad", { id: "1" })).toThrow(/Invalid deep link/);
    const badStudio = withLinks({ ok: "/ok" }, { surfaces: { studioUrl: "http://x.com" } });
    expect(() => resolveAppDeepLink(badStudio as unknown as ConsoleAppManifest, "ok")).toThrow(
      /studioUrl/,
    );
  });
});

type Outcome = { ok: true; value: string } | { ok: false };

function attempt(run: () => string): Outcome {
  try {
    return { ok: true, value: run() };
  } catch {
    return { ok: false };
  }
}

function mutate(change: (m: Record<string, any>) => void): Record<string, any> {
  const m = clone();
  change(m);
  return m;
}

const longSegment = "s".repeat(64);
const template160 = "/aaaaaaaaa".repeat(16);
const template161 = `/aaaaaaaaaa${"/aaaaaaaaa".repeat(15)}`;
const manyLinks = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`link${i}`, `/p${i}`]));
const asObject = (json: string): Record<string, any> => JSON.parse(json);

class NotPlain {
  appSlug = "reviews";
}

const descriptorCases: readonly { name: string; ok: boolean; descriptor: unknown }[] = [
  { name: "checked-in manifest", ok: true, descriptor: raw },
  { name: "unknown category", ok: false, descriptor: mutate((m) => (m.category = "misc")) },
  {
    name: "bad config.schema",
    ok: false,
    descriptor: mutate((m) => (m.config.schema = "reviews")),
  },
  {
    name: "config.schema version 0",
    ok: false,
    descriptor: mutate((m) => (m.config.schema = "archway.reviews.config.v0")),
  },
  { name: "self pair", ok: false, descriptor: mutate((m) => (m.pairedApps = ["reviews"])) },
  {
    name: "duplicate pairedApps",
    ok: true,
    descriptor: mutate((m) => (m.pairedApps = ["commerce", "commerce"])),
  },
  {
    name: "17 pairedApps",
    ok: false,
    descriptor: mutate((m) => (m.pairedApps = Array.from({ length: 17 }, (_, i) => `app${i}`))),
  },
  ...["constructor", "prototype", "hasOwnProperty", "isPrototypeOf", "toLocaleString"].map(
    (key) => ({
      name: `reserved own link key ${key}`,
      ok: false,
      descriptor: mutate((m) => (m.deepLinks = { [key]: "/x" })),
    }),
  ),
  {
    name: "own __proto__ link key",
    ok: false,
    descriptor: mutate((m) => (m.deepLinks = asObject('{"__proto__":"/x"}'))),
  },
  ...["__proto__", "constructor", "isPrototypeOf"].map((param) => ({
    name: `reserved param {${param}}`,
    ok: false,
    descriptor: mutate((m) => (m.deepLinks = { x: `/a/{${param}}` })),
  })),
  { name: "param template", ok: true, descriptor: withLinks({ a: "/a/{id}/b/{other_1}" }) },
  { name: ":param template", ok: false, descriptor: withLinks({ a: "/a/:id" }) },
  { name: "duplicate param", ok: false, descriptor: withLinks({ a: "/a/{id}/{id}" }) },
  { name: "32 links", ok: true, descriptor: withLinks(manyLinks(32)) },
  { name: "33 links", ok: false, descriptor: withLinks(manyLinks(33)) },
  { name: "160 char template", ok: true, descriptor: withLinks({ a: template160 }) },
  {
    name: "161 char template",
    ok: false,
    descriptor: withLinks({ a: template161 }),
  },
  { name: "64 char static segment", ok: true, descriptor: withLinks({ a: `/${longSegment}` }) },
  { name: "65 char static segment", ok: false, descriptor: withLinks({ a: `/${longSegment}s` }) },
  { name: "48 char link key", ok: true, descriptor: withLinks({ ["k".repeat(48)]: "/x" }) },
  { name: "49 char link key", ok: false, descriptor: withLinks({ ["k".repeat(49)]: "/x" }) },
  { name: "tilde segment", ok: true, descriptor: withLinks({ a: "/a~b" }) },
  { name: "percent in template", ok: false, descriptor: withLinks({ a: "/a%20b" }) },
  { name: "trailing slash template", ok: false, descriptor: withLinks({ a: "/a/" }) },
  { name: "non-plain manifest", ok: false, descriptor: new NotPlain() },
  {
    name: "null-prototype manifest",
    ok: true,
    descriptor: Object.assign(Object.create(null), raw),
  },
  {
    name: "non-plain surfaces",
    ok: false,
    descriptor: mutate((m) => (m.surfaces = Object.assign(new NotPlain(), m.surfaces))),
  },
  {
    name: "non-plain deepLinks",
    ok: false,
    descriptor: mutate((m) => (m.deepLinks = new Map([["a", "/a"]]))),
  },
  {
    name: "roleMap value with colon",
    ok: true,
    descriptor: mutate((m) => (m.auth.roleMap.admin = "lead:a")),
  },
  {
    name: "roleMap value uppercase",
    ok: false,
    descriptor: mutate((m) => (m.auth.roleMap.admin = "Lead")),
  },
  {
    name: "81 char displayName",
    ok: false,
    descriptor: mutate((m) => (m.displayName = "d".repeat(81))),
  },
  {
    name: "padded displayName",
    ok: true,
    descriptor: mutate((m) => (m.displayName = "  Reviews  ")),
  },
  {
    name: "duplicate actorKinds",
    ok: true,
    descriptor: mutate((m) => (m.auth.actorKinds = ["person", "person"])),
  },
  ...[
    "https://reviews.archwayai.com/",
    "https://reviews.archwayai.com/app",
    "https://reviews.archwayai.com/app/",
    "https://93.184.216.35",
    "https://[2606:2800:220:1:248:1893:25c8:1946]",
    "https://reviews.archwayai.com:8443",
    "https://reviews.archwayai.com:443",
    "https://Reviews.archwayai.com",
    "https://10.0.0.1",
    ...[
      "8.8.8.8",
      "127.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "172.32.0.1",
      "192.168.1.1",
      "100.64.0.1",
      "198.18.0.1",
      "198.51.100.1",
      "203.0.113.5",
      "192.0.0.1",
      "192.0.2.1",
      "192.88.99.1",
      "224.0.0.1",
      "0.1.2.3",
      "1.2.3",
      "0x7f.1",
    ].map((ip) => `https://${ip}`),
    "https://[::1]",
    "https://[::ffff:7f00:1]",
    "https://[2001:db8::1]",
    "https://reviews.internal",
    "https://reviews",
    "https://a..b.com",
    "https://xn--e1afmkfd.archwayai.com",
    "https://reviews.archwayai.com/a/../b",
    "https://reviews.archwayai.com//a",
    "https://reviews.archwayai.com/a%2e",
    "http://reviews.archwayai.com",
    "http://localhost:3000",
    `https://r.${"a".repeat(512)}.com`,
  ].map((url) => ({
    name: `studioUrl ${url.slice(0, 60)}`,
    ok: kitValidateConsoleAppManifest(mutate((m) => (m.surfaces.studioUrl = url))).ok,
    descriptor: mutate((m) => (m.surfaces.studioUrl = url)),
  })),
  ...["healthz", "//x", "/a?b", "/a/../b", "/a/", "/" + "a".repeat(128), "/a b"].map((path) => ({
    name: `healthPath ${path.slice(0, 20)}`,
    ok: false,
    descriptor: mutate((m) => (m.surfaces.healthPath = path)),
  })),
  { name: "root healthPath", ok: true, descriptor: mutate((m) => (m.surfaces.healthPath = "/")) },
];

describe("parity with @archwayai/console-kit 0.1.0", () => {
  it.each(descriptorCases)("validator agrees with the kit: $name", ({ ok, descriptor }) => {
    expect(validateConsoleAppManifest(descriptor).ok).toBe(ok);
    expect(kitValidateConsoleAppManifest(descriptor).ok).toBe(ok);
  });

  it("agrees on the loopback option", () => {
    const m = mutate((d) => {
      d.surfaces.studioUrl = "http://localhost:3000";
      d.surfaces.apiBaseUrl = "http://127.0.0.1:8080";
    });
    for (const options of [undefined, { allowLoopbackHttp: true }]) {
      expect(validateConsoleAppManifest(m, options).ok).toBe(
        kitValidateConsoleAppManifest(m, options).ok,
      );
    }
    expect(validateConsoleAppManifest(m, { allowLoopbackHttp: true }).ok).toBe(true);
  });

  it("returns the same normalized manifest as the kit", () => {
    const kit = kitValidateConsoleAppManifest(raw);
    const mine = validateConsoleAppManifest(raw);
    expect(kit.ok && mine.ok && mine.manifest).toEqual(kit.ok && kit.manifest);
  });

  it("keeps the Reviews rules the kit lacks: every field is required and secrets are refused", () => {
    const stricter = [
      mutate((m) => delete m.launcherOrder),
      mutate((m) => delete m.deepLinks),
      mutate((m) => delete m.pairedApps),
      mutate((m) => delete m.surfaces.mcpPath),
      mutate((m) => delete m.auth.roleMap),
      mutate((m) => {
        delete m.config;
        delete m.surfaces.configBasePath;
      }),
      mutate((m) => (m.displayName = "Bearer abc")),
    ];
    for (const descriptor of stricter) {
      expect(kitValidateConsoleAppManifest(descriptor).ok).toBe(true);
      expect(validateConsoleAppManifest(descriptor).ok).toBe(false);
    }
  });

  const params = { reviewId: "rev-1", x: "1", y: "u:2.3" };
  const resolveCases: readonly {
    name: string;
    ok: boolean;
    manifest: unknown;
    key: string;
    params?: unknown;
    options?: { allowLoopbackHttp?: boolean };
  }[] = [
    ...Object.keys(manifest.deepLinks).map((key) => ({
      name: `checked-in link ${key}`,
      ok: true,
      manifest: raw,
      key,
    })),
    { name: "param", ok: true, manifest: templated, key: "review", params: { reviewId: "rev-1" } },
    {
      name: "encoded colon",
      ok: true,
      manifest: templated,
      key: "pair",
      params: { x: "1", y: params.y },
    },
    {
      name: "dotted value",
      ok: true,
      manifest: templated,
      key: "review",
      params: { reviewId: "a.b_c-d" },
    },
    ...["a b", "caf\u00e9", "a%20b", "a/b", "..", ".", "", "x~y", "a+b", "x".repeat(129)].map(
      (value) => ({
        name: `param value ${JSON.stringify(value).slice(0, 20)}`,
        ok: false,
        manifest: templated,
        key: "review",
        params: { reviewId: value },
      }),
    ),
    {
      name: "max length value",
      ok: true,
      manifest: templated,
      key: "review",
      params: { reviewId: "x".repeat(128) },
    },
    { name: "missing param", ok: false, manifest: templated, key: "review" },
    { name: "extra param", ok: false, manifest: templated, key: "root", params: { extra: "1" } },
    {
      name: "non-string param",
      ok: false,
      manifest: templated,
      key: "review",
      params: { reviewId: 5 },
    },
    {
      name: "own __proto__ param",
      ok: false,
      manifest: templated,
      key: "review",
      params: asObject('{"reviewId":"a","__proto__":"b"}'),
    },
    {
      name: "non-plain params",
      ok: false,
      manifest: templated,
      key: "review",
      params: new NotPlain(),
    },
    { name: "unknown key", ok: false, manifest: raw, key: "nope" },
    { name: "reserved key", ok: false, manifest: raw, key: "constructor" },
    {
      name: "own reserved key",
      ok: false,
      manifest: withLinks(asObject('{"__proto__":"/x"}')),
      key: "__proto__",
    },
    { name: "49 char key", ok: false, manifest: raw, key: "k".repeat(49) },
    { name: "non-plain manifest", ok: false, manifest: new NotPlain(), key: "overview" },
    ...[
      "/a/:id",
      "/a//b",
      "/a/../b",
      "/a/{id}/{id}",
      "/a/{constructor}",
      `/${longSegment}s`,
      "/a%20b",
      "a",
      "/a/",
    ].map((template) => ({
      name: `invalid template ${template.slice(0, 20)}`,
      ok: false,
      manifest: withLinks({ bad: template }),
      key: "bad",
      params: { id: "1", constructor: "1" },
    })),
    {
      name: "template over 160",
      ok: false,
      manifest: withLinks({ bad: template161 }),
      key: "bad",
    },
    {
      name: "non-string template",
      ok: false,
      manifest: withLinks({ bad: 5 as never }),
      key: "bad",
    },
    {
      name: "missing deepLinks",
      ok: false,
      manifest: mutate((m) => delete m.deepLinks),
      key: "overview",
    },
    ...[
      "http://reviews.archwayai.com",
      "https://Reviews.archwayai.com",
      "https://localhost",
      "https://10.0.0.1",
      "not a url",
      "",
    ].map((url) => ({
      name: `bad studioUrl ${url}`,
      ok: false,
      manifest: mutate((m) => (m.surfaces.studioUrl = url)),
      key: "overview",
    })),
    {
      name: "non-string studioUrl",
      ok: false,
      manifest: mutate((m) => (m.surfaces.studioUrl = 5)),
      key: "overview",
    },
    {
      name: "missing surfaces",
      ok: false,
      manifest: mutate((m) => delete m.surfaces),
      key: "overview",
    },
    {
      name: "studioUrl with path",
      ok: true,
      manifest: mutate((m) => (m.surfaces.studioUrl = "https://reviews.archwayai.com/app/")),
      key: "moderation",
    },
    {
      name: "studioUrl public ip",
      ok: true,
      manifest: mutate((m) => (m.surfaces.studioUrl = "https://93.184.216.35")),
      key: "moderation",
    },
    {
      name: "studioUrl bracketed ipv6",
      ok: false,
      manifest: mutate(
        (m) => (m.surfaces.studioUrl = "https://[2606:2800:220:1:248:1893:25c8:1946]"),
      ),
      key: "overview",
    },
    {
      name: "loopback refused",
      ok: false,
      manifest: mutate((m) => (m.surfaces.studioUrl = "http://localhost:3000")),
      key: "overview",
    },
    {
      name: "loopback allowed",
      ok: true,
      manifest: mutate((m) => (m.surfaces.studioUrl = "http://localhost:3000")),
      key: "moderation",
      options: { allowLoopbackHttp: true },
    },
  ];

  it.each(resolveCases)("resolver agrees with the kit: $name", (c) => {
    const mine = attempt(() =>
      resolveAppDeepLink(c.manifest as ConsoleAppManifest, c.key, c.params as never, c.options),
    );
    const kit = attempt(() =>
      kitResolveAppDeepLink(c.manifest as never, c.key, c.params as never, c.options),
    );
    expect(mine.ok).toBe(c.ok);
    expect(mine).toEqual(kit);
    if (mine.ok) expect(mine.value).toMatch(/^(?:https|http):\/\//);
  });
});

describe("store scope helpers", () => {
  const id = "0A1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D";
  const lower = id.toLowerCase();

  it("lowercases UUID store ids and keeps opaque ids exact", () => {
    expect(buildStoreScope(id)).toBe(`store:${lower}`);
    expect(parseStoreScope(`store:${lower}`)).toBe(lower);
    expect(parseStoreScope(`store:${id}`)).toBe(lower);
    expect(buildStoreScope("Store_A:1.x-Y")).toBe("store:Store_A:1.x-Y");
    expect(parseStoreScope("store:Store_A:1.x-Y")).toBe("Store_A:1.x-Y");
    expect(normalizeUuidLower(id)).toBe(lower);
  });

  it("canonicalizes store ids", () => {
    expect(canonicalConsoleStoreId(id)).toBe(lower);
    expect(canonicalConsoleStoreId("org_Store-1")).toBe("org_Store-1");
    expect(canonicalConsoleStoreId("a".repeat(128))).toBe("a".repeat(128));
    for (const junk of ["", "a".repeat(129), "a b", "a/b", "caf\u00e9", 5, null, undefined]) {
      expect(canonicalConsoleStoreId(junk), String(junk)).toBeNull();
    }
    expect(CONSOLE_IDENTIFIER_RE.test("a:b")).toBe(true);
  });

  it("rejects junk", () => {
    expect(() => buildStoreScope("")).toThrow();
    expect(() => buildStoreScope("a b")).toThrow();
    for (const junk of ["", "store:", "store:a b", `tenant:${lower}`, `store:${lower} `]) {
      expect(parseStoreScope(junk), junk).toBeNull();
    }
    expect(normalizeUuidLower(5)).toBeNull();
    expect(normalizeUuidLower("{" + id + "}")).toBeNull();
  });

  it("agrees with the kit", () => {
    for (const storeId of [
      id,
      lower,
      "Store_A:1.x-Y",
      "x".repeat(128),
      "",
      "a b",
      "x".repeat(129),
    ]) {
      expect(attempt(() => buildStoreScope(storeId))).toEqual(
        attempt(() => kitBuildStoreScope(storeId)),
      );
      expect(parseStoreScope(`store:${storeId}`)).toBe(kitParseStoreScope(`store:${storeId}`));
    }
  });
});

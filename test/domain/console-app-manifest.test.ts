import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ADMIN_SECTION_IDS } from "../../apps/admin/src/sections.ts";
import { buildMcpManifestDocument } from "../../src/api/config-v1.ts";
import { REVIEWS_CONFIG_SCHEMA_ID } from "../../src/domain/config-v1.ts";

interface ConsoleAppManifest {
  readonly schema: string;
  readonly appSlug: string;
  readonly displayName: string;
  readonly category: string;
  readonly tier: number;
  readonly launcherOrder: number;
  readonly storeScope: string;
  readonly surfaces: Readonly<Record<string, string>>;
  readonly auth: {
    readonly mode: string;
    readonly actorKinds: readonly string[];
    readonly allowedRoles: readonly string[];
    readonly roleMap: Readonly<Record<string, string>>;
  };
  readonly config: {
    readonly schema: string;
    readonly supportsPlanHash: boolean;
    readonly supportsDryRun: boolean;
  };
  readonly deepLinks: Readonly<Record<string, string>>;
  readonly pairedApps: readonly string[];
}

const manifest = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "..", "console-app.manifest.json"), "utf8"),
) as ConsoleAppManifest;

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
    for (const raw of [manifest.surfaces.studioUrl, manifest.surfaces.apiBaseUrl]) {
      const url = new URL(raw ?? "");
      expect(url.protocol).toBe("https:");
      expect(url.username + url.password + url.search + url.hash).toBe("");
      expect(raw).toBe(url.origin);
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

  it("deep-links only to safe root-relative admin section anchors", () => {
    const sections: readonly string[] = ADMIN_SECTION_IDS;
    const studio = new URL(manifest.surfaces.studioUrl ?? "");
    expect(Object.keys(manifest.deepLinks)).toEqual([
      "moderation",
      "qa",
      "cro",
      "importers",
      "groups",
      "feeds",
      "profile",
    ]);
    for (const [name, link] of Object.entries(manifest.deepLinks)) {
      expect(link).toMatch(/^\/(?!\/)/);
      expect(link).not.toMatch(/\.\.|\\|^[a-z][a-z0-9+.-]*:/i);
      const resolved = new URL(link, studio);
      expect(resolved.origin).toBe(studio.origin);
      expect(resolved.pathname).toBe("/");
      expect(link).toBe(`/#${name}`);
      expect(sections).toContain(resolved.hash.slice(1));
    }
  });
});

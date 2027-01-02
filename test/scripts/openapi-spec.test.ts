import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildOpenApiDocument } from "../../scripts/generate-openapi.ts";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { REVIEWS_MCP_TOOLS } from "../../src/domain/mcp-catalog.ts";

type Node = { [key: string]: unknown };

/** The app with inert services: these routes never reach a database or a service. */
const app = (options: { enableApiDocs?: boolean; publicReadRateLimitPerMinute?: number } = {}) =>
  createReviewsAppHandler({
    pool: {} as never,
    clock: { now: () => new Date("2026-06-01T00:00:00Z") },
    core: {} as never,
    cro: {} as never,
    requests: {} as never,
    collection: {} as never,
    feed: {} as never,
    mcp: {} as never,
    authenticateAdmin: async () => null,
    resolveCheckoutTenant: async () => null,
    ...options,
  });

const get = (handler: ReturnType<typeof app>, path: string) =>
  handler(new Request(`https://reviews.example${path}`));

function refsIn(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) refsIn(item, found);
  else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (key === "$ref" && typeof child === "string") found.push(child);
      else refsIn(child, found);
    }
  }
  return found;
}

function resolve(doc: Node, pointer: string): unknown {
  if (!pointer.startsWith("#/")) return undefined;
  return pointer
    .slice(2)
    .split("/")
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
    .reduce<unknown>(
      (at, key) =>
        at && typeof at === "object" && Object.hasOwn(at, key) ? (at as Node)[key] : undefined,
      doc,
    );
}

const doc = buildOpenApiDocument() as Node;
const paths = doc.paths as Record<string, Record<string, Node>>;
const operations = Object.entries(paths).flatMap(([path, item]) =>
  Object.entries(item).map(([method, operation]) => ({ path, method, operation })),
);

describe("OpenAPI document", () => {
  it("is OpenAPI 3.1.0 and builds the same every time", () => {
    expect(doc.openapi).toBe("3.1.0");
    expect(buildOpenApiDocument()).toEqual(doc);
    expect(JSON.stringify(buildOpenApiDocument())).toBe(JSON.stringify(doc));
  });

  it("resolves every $ref inside the document", () => {
    const refs = refsIn(doc);
    expect(refs.length).toBeGreaterThan(50);
    expect(refs.filter((ref) => resolve(doc, ref) === undefined)).toEqual([]);
  });

  it("gives every operation a unique operationId", () => {
    const ids = operations.map(({ operation }) => operation.operationId);
    expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("declares every {param} of a path, and no other path parameter", () => {
    for (const { path, method, operation } of operations) {
      const declared = ((operation.parameters ?? []) as Node[])
        .map((param) => (param.$ref ? resolve(doc, param.$ref as string) : param) as Node)
        .filter((param) => param.in === "path")
        .map((param) => param.name);
      const inPath = [...path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => name);
      expect(declared.toSorted(), `${method} ${path}`).toEqual(inPath.toSorted());
    }
  });

  it("lists exactly the MCP catalog's tools", () => {
    const schemas = (doc.components as Node).schemas as Record<string, Node>;
    expect(schemas.McpToolName?.enum).toEqual(REVIEWS_MCP_TOOLS.map((tool) => tool.name));
  });

  it("documents the /v1/public alias of every canonical storefront read", () => {
    for (const [method, path] of [
      ["get", "/v1/{publicKey}/reviews"],
      ["get", "/v1/{publicKey}/reviews/{reviewId}"],
      ["get", "/v1/{publicKey}/media/{mediaId}"],
      ["get", "/v1/{publicKey}/products/{productId}/reviews"],
      ["post", "/v1/{publicKey}/products/ratings-batch"],
      ["get", "/v1/{publicKey}/products/{productId}/qa"],
      ["post", "/v1/{publicKey}/products/{productId}/questions"],
    ] as const) {
      const alias = path.replace("/v1/", "/v1/public/");
      expect(paths[path]?.[method], path).toBeDefined();
      expect(paths[alias]?.[method], alias).toBeDefined();
    }
  });
});

describe("GET /v1/openapi.json", () => {
  it("serves the generated document, so a stale schemas/openapi.v1.json fails here", async () => {
    const res = await get(app(), "/v1/openapi.json");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(res.headers.get("cache-control")).toMatch(/^public/);
    expect(await res.json()).toEqual(buildOpenApiDocument());
  });

  it("sits behind the public read rate limit", async () => {
    const handler = app({ publicReadRateLimitPerMinute: 1 });
    expect((await get(handler, "/v1/openapi.json")).status).toBe(200);
    const limited = await get(handler, "/v1/openapi.json");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();
  });
});

describe("GET /docs", () => {
  it("serves a self-contained explorer whose only script the CSP allows by hash", async () => {
    const res = await get(app({ enableApiDocs: true }), "/docs");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/html/);
    const csp = res.headers.get("content-security-policy") ?? "";
    const html = await res.text();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).not.toContain("unsafe-inline");
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, body]) => body!);
    expect(scripts).toHaveLength(1);
    const hash = createHash("sha256").update(scripts[0]!).digest("base64");
    expect(csp).toContain(`script-src 'sha256-${hash}'`);
    expect(html).not.toMatch(/<script[^>]*\ssrc=|<link[^>]*\shref=["']?https?:/);
    expect(html).toMatch(/<noscript>[\s\S]*href="\/v1\/openapi\.json"/);
  });

  it("is a 404 when API docs are off", async () => {
    const res = await get(app({ enableApiDocs: false }), "/docs");
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("<html");
  });
});

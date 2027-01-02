import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { buildOpenApiDocument } from "../../scripts/generate-openapi.ts";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { CONFIG_SCHEMA_RESOURCE_URI, REVIEWS_MCP_TOOLS } from "../../src/domain/mcp-catalog.ts";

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
const schemas = (doc.components as Node).schemas as Record<string, Node>;

const deref = (schema: Node): Node =>
  typeof schema.$ref === "string" ? deref(resolve(doc, schema.$ref) as Node) : schema;

/** Keywords `matches` evaluates, and annotations it may ignore. Anything else fails a test. */
const KEYWORDS = new Set([
  "$ref",
  "type",
  "enum",
  "const",
  "required",
  "properties",
  "additionalProperties",
  "minProperties",
  "items",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "pattern",
  "not",
  "allOf",
  "if",
  "then",
  "oneOf",
  "anyOf",
  "description",
  "default",
  "examples",
  "format",
  "contentMediaType",
]);

function typeOf(value: unknown): string[] {
  if (value === null) return ["null"];
  if (Array.isArray(value)) return ["array"];
  if (typeof value === "number")
    return Number.isInteger(value) ? ["number", "integer"] : ["number"];
  return [typeof value];
}

/** JSON Schema 2020-12 over the keywords in `KEYWORDS`; `oneOf` needs exactly one branch. */
function matches(raw: Node, value: unknown): boolean {
  const schema = deref(raw);
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!typeOf(value).some((type) => types.includes(type))) return false;
  }
  if (schema.enum && !(schema.enum as unknown[]).some((item) => isDeepStrictEqual(item, value)))
    return false;
  if ("const" in schema && !isDeepStrictEqual(schema.const, value)) return false;
  if (schema.not && matches(schema.not as Node, value)) return false;
  if (schema.allOf && !(schema.allOf as Node[]).every((sub) => matches(sub, value))) return false;
  if (schema.if && matches(schema.if as Node, value) && schema.then) {
    if (!matches(schema.then as Node, value)) return false;
  }
  if (schema.oneOf) {
    const count = (schema.oneOf as Node[]).filter((branch) => matches(branch, value)).length;
    if (count !== 1) return false;
  }
  if (schema.anyOf && !(schema.anyOf as Node[]).some((branch) => matches(branch, value)))
    return false;
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) return false;
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return false;
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value))
      return false;
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return false;
    if (typeof schema.maximum === "number" && value > schema.maximum) return false;
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return false;
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return false;
    if (schema.items && !value.every((item) => matches(schema.items as Node, item))) return false;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Node;
    const keys = Object.keys(record);
    if (typeof schema.minProperties === "number" && keys.length < schema.minProperties)
      return false;
    if (Array.isArray(schema.required) && !schema.required.every((key) => key in record))
      return false;
    const properties = (schema.properties ?? {}) as Record<string, Node>;
    for (const key of keys) {
      if (Object.hasOwn(properties, key)) {
        if (!matches(properties[key]!, record[key])) return false;
      } else if (schema.additionalProperties === false) {
        return false;
      } else if (
        schema.additionalProperties &&
        typeof schema.additionalProperties === "object" &&
        !matches(schema.additionalProperties as Node, record[key])
      ) {
        return false;
      }
    }
  }
  return true;
}

/** Calls `visit` on every schema in the document: components, parameters and bodies. */
function forEachSchema(root: Node, visit: (schema: Node, at: string) => void): void {
  const walk = (schema: unknown, at: string) => {
    if (!schema || typeof schema !== "object" || Array.isArray(schema)) return;
    const node = schema as Node;
    visit(node, at);
    for (const key of ["not", "if", "then", "items", "additionalProperties"] as const) {
      if (node[key] && typeof node[key] === "object") walk(node[key], `${at}/${key}`);
    }
    for (const key of ["allOf", "oneOf", "anyOf"] as const) {
      (node[key] as unknown[] | undefined)?.forEach((branch, i) =>
        walk(branch, `${at}/${key}/${i}`),
      );
    }
    for (const [name, child] of Object.entries((node.properties ?? {}) as Node)) {
      walk(child, `${at}/properties/${name}`);
    }
  };
  const components = root.components as Record<string, Record<string, Node>>;
  for (const [name, schema] of Object.entries(components.schemas!)) walk(schema, `#/${name}`);
  for (const [name, param] of Object.entries(components.parameters!)) {
    walk(param.schema, `#/parameters/${name}`);
  }
  for (const [path, item] of Object.entries(root.paths as Record<string, Record<string, Node>>)) {
    for (const [method, operation] of Object.entries(item)) {
      const body = (operation.requestBody as Node | undefined)?.content as
        Record<string, Node> | undefined;
      for (const media of Object.values(body ?? {})) walk(media.schema, `${method} ${path}`);
    }
  }
}
const paths = doc.paths as Record<string, Record<string, Node>>;
const operations = Object.entries(paths).flatMap(([path, item]) =>
  Object.entries(item).map(([method, operation]) => ({ path, method, operation })),
);

/** Every documented `method rest` under a path prefix, sorted. */
const documented = (prefix: string) =>
  operations
    .filter(({ path }) => path.startsWith(prefix))
    .map(({ path, method }) => `${method} ${path.slice(prefix.length)}`)
    .toSorted();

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
    expect(schemas.McpToolName?.enum).toEqual(REVIEWS_MCP_TOOLS.map((tool) => tool.name));
  });

  it("documents every storefront route at /v1/{publicKey} and at its /v1/public alias", () => {
    const storefront = [
      ["get", "reviews"],
      ["post", "reviews"],
      ["get", "reviews/{reviewId}"],
      ["post", "reviews/{reviewId}/media"],
      ["post", "reviews/{reviewId}/vote"],
      ["post", "reviews/{reviewId}/report"],
      ["get", "media/{mediaId}"],
      ["post", "products/ratings-batch"],
      ["get", "products/{productId}/reviews"],
      ["get", "products/{productId}/qa"],
      ["post", "products/{productId}/questions"],
      ["get", "products/{productId}/attributes"],
      ["get", "products/{productId}/summary-ai"],
      ["get", "products/{productId}/topics"],
      ["get", "products/{productId}/fit-evidence"],
      ["get", "products/{productId}/custom-questions"],
      ["get", "products/{productId}/attribute-summary"],
      ["get", "products/{productId}/group-rollup"],
      ["get", "products/{productId}/group-reviews"],
      ["get", "store-reviews"],
      ["post", "store-reviews"],
      ["post", "telemetry"],
    ] as const;
    for (const [method, rest] of storefront) {
      expect(paths[`/v1/{publicKey}/${rest}`]?.[method], `${method} ${rest}`).toBeDefined();
      expect(
        paths[`/v1/public/{publicKey}/${rest}`]?.[method],
        `${method} alias ${rest}`,
      ).toBeDefined();
    }
    const expected = storefront.map(([method, rest]) => `${method} ${rest}`).toSorted();
    expect(documented("/v1/{publicKey}/")).toEqual(expected);
    expect(documented("/v1/public/{publicKey}/")).toEqual(expected);
  });

  it("documents the incentive, sampling and store review routes", () => {
    for (const [method, path] of [
      ["post", "/v1/{publicKey}/store-reviews"],
      ["get", "/v1/admin/incentives/program"],
      ["put", "/v1/admin/incentives/program"],
      ["get", "/v1/admin/incentives/reservations"],
      ["get", "/v1/admin/incentives/issuances"],
      ["post", "/v1/admin/incentives/issue/{reviewId}"],
      ["get", "/v1/admin/sampling/campaigns"],
      ["post", "/v1/admin/sampling/campaigns"],
      ["get", "/v1/admin/sampling/campaigns/{campaignId}"],
      ["patch", "/v1/admin/sampling/campaigns/{campaignId}"],
      ["post", "/v1/admin/sampling/campaigns/{campaignId}/{action}"],
      ["get", "/v1/admin/sampling/campaigns/{campaignId}/recipients"],
      ["post", "/v1/admin/sampling/campaigns/{campaignId}/recipients"],
      ["post", "/v1/admin/sampling/campaigns/{campaignId}/recipients/ship"],
      ["post", "/v1/admin/sampling/campaigns/{campaignId}/recipients/{recipientId}/opt-out"],
      ["get", "/v1/sample/{token}"],
      ["post", "/v1/sample/{token}"],
    ] as const) {
      expect(paths[path]?.[method], `${method} ${path}`).toBeDefined();
    }
    const program = schemas.IncentiveProgramRequest!;
    const preset = resolve(
      doc,
      (program.properties as Record<string, Node>).disclosurePresetId!.$ref as string,
    ) as Node;
    expect(preset.enum).toEqual(["standard", "concise", "media_required"]);
    expect(Object.keys(program.properties as Node)).toContain("disclosureText");
    expect(Object.keys(schemas.SamplingCampaignRequest!.properties as Node)).toEqual(
      expect.arrayContaining([
        "disclosurePreset",
        "disclosureText",
        "shippingPaidByReviewer",
        "inviteDelayDays",
      ]),
    );
  });

  it.each([
    ["percentage_off", null, 95, 100],
    ["fixed_amount_off", "USD", 100_000, 10_000_000],
  ] as const)(
    "allows historical %s rewards only on disable",
    (rewardType, currencyCode, cap, historicalCap) => {
      const accepts = (enabled: boolean, rewardValue: number) =>
        matches(schemas.IncentiveProgramRequest!, {
          enabled,
          rewardType,
          currencyCode,
          rewardValue,
          codePrefix: "THANKS",
          expiresInDays: 30,
          requireMedia: false,
          disclosurePresetId: "standard",
        });

      expect(accepts(true, cap)).toBe(true);
      expect(accepts(true, cap + 1)).toBe(false);
      expect(accepts(true, historicalCap)).toBe(false);
      expect(accepts(false, cap + 1)).toBe(true);
      expect(accepts(false, historicalCap)).toBe(true);
      expect(accepts(false, historicalCap + 1)).toBe(false);
      expect(accepts(false, 0)).toBe(false);
    },
  );

  it("uses only JSON Schema keywords the checks below evaluate", () => {
    const unknown = new Set<string>();
    forEachSchema(doc, (schema) => {
      for (const key of Object.keys(schema)) if (!KEYWORDS.has(key)) unknown.add(key);
    });
    expect([...unknown]).toEqual([]);
  });

  it("gives every oneOf branch examples that match that branch and no other", () => {
    const branches: string[] = [];
    forEachSchema(doc, (schema, at) => {
      if (!Array.isArray(schema.oneOf)) return;
      const options = (schema.oneOf as Node[]).map((branch) => deref(branch));
      options.forEach((branch, index) => {
        const examples = branch.examples;
        expect(Array.isArray(examples) && examples.length > 0, `${at} oneOf[${index}]`).toBe(true);
        for (const example of examples as unknown[]) {
          const matching = options.flatMap((option, i) => (matches(option, example) ? [i] : []));
          expect(matching, `${at} oneOf[${index}] ${JSON.stringify(example)}`).toEqual([index]);
        }
        branches.push(`${at}[${index}]`);
      });
    });
    expect(branches.length).toBeGreaterThanOrEqual(6);
  });

  it("separates bare config documents from wrappers and reply visibility from reply text", () => {
    const bare = { schema: "archway.reviews.config.v1", schema_version: "1", resources: {} };
    for (const name of ["ConfigValidateRequest", "ConfigDiffRequest"] as const) {
      const branches = (schemas[name]!.oneOf as Node[]).map((branch) => deref(branch));
      expect(
        branches.map((branch) => matches(branch, bare)),
        name,
      ).toEqual([true, false]);
      expect(
        branches.map((branch) => matches(branch, { config: bare })),
        name,
      ).toEqual([false, true]);
    }
    expect(matches(schemas.ConfigValidateRequest!, { config: bare, prune: false })).toBe(false);
    expect(matches(schemas.ConfigDiffRequest!, { config: bare, prune: false })).toBe(true);
    const reply = (schemas.ReplyUpdateRequest!.oneOf as Node[]).map((branch) => deref(branch));
    expect(reply.map((branch) => matches(branch, { shownOnSite: true }))).toEqual([true, false]);
    expect(reply.map((branch) => matches(branch, { body: "x" }))).toEqual([false, true]);
    expect(reply.map((branch) => matches(branch, { shownOnSite: true, body: "x" }))).toEqual([
      false,
      false,
    ]);
  });

  it("requires method-specific params for MCP tool calls and resource reads", () => {
    const schema = schemas.JsonRpcRequest!;
    const rpc = { jsonrpc: "2.0", id: 1 };
    for (const method of ["initialize", "ping", "tools/list", "resources/list"]) {
      expect(matches(schema, { ...rpc, method }), method).toBe(true);
      expect(matches(schema, { ...rpc, method, params: {} }), method).toBe(true);
    }

    const call = { ...rpc, method: "tools/call" };
    expect(matches(schema, call)).toBe(false);
    expect(matches(schema, { ...call, params: {} })).toBe(false);
    expect(
      matches(schema, { ...call, params: { name: "reviews_moderation_queue", arguments: {} } }),
    ).toBe(true);

    const read = { ...rpc, method: "resources/read" };
    expect(matches(schema, read)).toBe(false);
    for (const params of [
      {},
      { uri: "" },
      { uri: 1 },
      { uri: CONFIG_SCHEMA_RESOURCE_URI, extra: true },
    ]) {
      expect(matches(schema, { ...read, params }), JSON.stringify(params)).toBe(false);
    }
    const uri = "archway://reviews/schemas/reviews-config-v1.schema.json";
    expect(matches(schema, { ...read, params: { uri } })).toBe(true);
    expect(
      matches(schema, { ...read, params: { uri: CONFIG_SCHEMA_RESOURCE_URI, _meta: {} } }),
    ).toBe(true);
  });

  it("validates every documented example against its schema, with oneOf matching exactly one branch", () => {
    let checked = 0;
    forEachSchema(doc, (schema, at) => {
      for (const example of (schema.examples as unknown[] | undefined) ?? []) {
        expect(matches(schema, example), `${at} ${JSON.stringify(example)}`).toBe(true);
        checked++;
      }
    });
    for (const { path, method, operation } of operations) {
      for (const [status, response] of Object.entries((operation.responses ?? {}) as Node)) {
        const content = (deref(response as Node).content ?? {}) as Record<string, Node>;
        for (const media of Object.values(content)) {
          if (media.example === undefined) continue;
          expect(
            matches(media.schema as Node, media.example),
            `${method} ${path} ${status} example`,
          ).toBe(true);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(10);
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

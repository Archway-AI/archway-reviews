import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { buildMcpManifestDocument, createConfigV1HttpHandler } from "../../src/api/config-v1.ts";
import { MCP_SERVER_INFO, createMcpHttpHandler } from "../../src/api/mcp.ts";
import { STOREFRONT_ROUTES } from "../../src/api/public-routes.ts";
import { getReviewsConfigJsonSchema } from "../../src/domain/config-v1.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createReviewsConfigService } from "../../src/service/config-v1.ts";
import { createWorld, lead } from "../support/world.ts";

interface Schema {
  $ref?: string;
  description?: string;
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  minLength?: number;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  required?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: boolean;
  oneOf?: Schema[];
  anyOf?: Schema[];
  allOf?: Schema[];
  if?: Schema;
  then?: Schema;
  not?: Schema;
}
type Operation = { requestBody: { content: { "application/json": { schema: Schema } } } };
const { info, paths, components } = JSON.parse(readFileSync("schemas/openapi.v1.json", "utf8")) as {
  info: { version: string };
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, Schema> };
};

function requestSchema(path: string, name: string, method = "post") {
  const schema = paths[path]![method]!.requestBody.content["application/json"].schema;
  expect(schema.$ref).toBe("#/components/schemas/" + name);
  return schema;
}

// Evaluate the request keywords exercised here, resolving local component references.
function matches(s: Schema, value: unknown): boolean {
  if (s.$ref) return matches(components.schemas[s.$ref.split("/").at(-1)!]!, value);
  const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (
    s.type &&
    ![s.type].flat().some((t) => t === type || (t === "integer" && Number.isInteger(value)))
  )
    return false;
  if ("const" in s && value !== s.const) return false;
  if (s.enum && !s.enum.includes(value)) return false;
  if (
    typeof value === "number" &&
    (value < (s.minimum ?? -Infinity) || value > (s.maximum ?? Infinity))
  )
    return false;
  if (typeof value === "string" && [...value].length < (s.minLength ?? 0)) return false;
  if (typeof value === "string" && s.pattern && !new RegExp(s.pattern, "u").test(value))
    return false;
  if (s.not && matches(s.not, value)) return false;
  if (s.oneOf && s.oneOf.filter((b) => matches(b, value)).length !== 1) return false;
  if (s.anyOf && !s.anyOf.some((b) => matches(b, value))) return false;
  if (s.allOf && !s.allOf.every((b) => matches(b, value))) return false;
  if (s.if && s.then && matches(s.if, value) && !matches(s.then, value)) return false;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    if (s.required?.some((k) => !Object.hasOwn(value, k))) return false;
    return Object.entries(value).every(([key, v]) => {
      const sub = s.properties?.[key];
      return sub ? matches(sub, v) : s.additionalProperties !== false;
    });
  }
  return true;
}

it("publishes the package version in MCP, its manifest and OpenAPI", () => {
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  expect(MCP_SERVER_INFO.version).toBe(version);
  expect(buildMcpManifestDocument([]).server.version).toBe(version);
  expect(info.version).toBe(version);
});

it("documents every storefront operation at both public URLs", () => {
  for (const route of STOREFRONT_ROUTES) {
    for (const prefix of ["/v1/{publicKey}/", "/v1/public/{publicKey}/"]) {
      const path = prefix + route.path.replace(/:(\w+)/g, "{$1}");
      for (const method of Object.keys(route.methods))
        expect(paths[path]?.[method.toLowerCase()], method + " " + path).toBeDefined();
    }
  }
});

const post = (path: string, body: unknown) =>
  new Request("https://reviews.example" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

it("allows prune only for diff in the schema and HTTP handlers", async () => {
  const w = await createWorld();
  try {
    const tenant = await w.tenant("contract.myshopify.com");
    const handler = createConfigV1HttpHandler({
      configV1: createReviewsConfigService({
        pool: w.pool,
        clock: w.clock,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(9) }, "k1"),
      }),
      authenticate: async () => ({ tenantId: tenant.id, actor: lead }),
      listMcpTools: () => [],
    });
    const config = { schema: "archway.reviews.config.v1", schema_version: "1", resources: {} };
    const body = { config, prune: false };
    const validate = "/v1/config/validate";
    const diff = "/v1/config/diff";
    const rejected = await handler(post(validate, body));
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: { code: "UNKNOWN_KEY" } });
    expect((await handler(post(diff, body))).status).toBe(200);
    for (const [path, name] of [
      [validate, "ConfigValidateRequest"],
      [diff, "ConfigDiffRequest"],
    ] as const) {
      const schema = requestSchema(path, name);
      expect(matches(schema, config)).toBe(true);
      expect(matches(schema, { config, overlay: {} })).toBe(true);
      expect(matches(schema, body)).toBe(path === diff);
      expect(matches(schema, { config, prune: "false" })).toBe(false);
    }
  } finally {
    await w.close();
  }
});

it.each([
  ["resources/read", { uri: "archway://reviews/config/schema" }],
  ["tools/call", { name: "reviews_moderation_queue", arguments: {} }],
] as const)("checks %s params in OpenAPI and POST /v1/mcp", async (method, params) => {
  const path = "/v1/mcp";
  const schema = requestSchema(path, "JsonRpcRequest");
  const handler = createMcpHttpHandler({
    authenticate: async () => ({ tenantId: "test", actor: lead }),
    mcp: {
      authorize: async () => {},
      listTools: () => [],
      callTool: async () => ({ items: [] }),
      readResource: (uri) => ({ uri, mimeType: "application/schema+json", text: "{}" }),
    },
  });
  const rpc = { jsonrpc: "2.0", id: 1, method };
  const invalid: [Record<string, unknown>, string][] = [
    [{ _meta: 1 }, "params._meta must be a JSON object"],
    [{ extra: 1 }, "Unknown params field: extra"],
  ];
  if (method === "tools/call") {
    invalid.push(
      [{ name: "" }, "params.name is required"],
      [{ arguments: [] }, "params.arguments must be a JSON object"],
    );
  } else {
    invalid.push([{ uri: "" }, "params.uri is required"]);
  }
  for (const [fields, message] of invalid) {
    const body = { ...rpc, params: { ...params, ...fields } };
    expect(matches(schema, body)).toBe(false);
    const response = await handler(post(path, body));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 1, error: { code: -32602, message } });
  }
  const valid = { ...rpc, params: { ...params, _meta: { requestId: "r1" } } };
  expect(matches(schema, valid)).toBe(true);
  const response = await handler(post(path, valid));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    id: 1,
    result: method === "tools/call" ? { structuredContent: { items: [] } } : { contents: [params] },
  });
});

it("requires params.name only on tools/call", async () => {
  const handler = createMcpHttpHandler({
    authenticate: async () => ({ tenantId: "test", actor: lead }),
    mcp: { authorize: async () => {}, listTools: () => [], callTool: async () => null },
  });
  const path = "/v1/mcp";
  const rpc = { jsonrpc: "2.0", id: 1, method: "tools/call" };
  const invalid = { ...rpc, params: {} };
  const response = await handler(post(path, invalid));
  expect(await response.json()).toMatchObject({
    error: { code: -32602, message: "params.name is required" },
  });
  const schema = requestSchema(path, "JsonRpcRequest");
  expect(matches(schema, invalid)).toBe(false);
  expect(matches(schema, rpc)).toBe(false);
  const params = { name: "reviews_moderation_queue" };
  expect(matches(schema, { ...rpc, params })).toBe(true);
  for (const method of ["initialize", "ping", "tools/list", "resources/list"]) {
    expect(matches(schema, { ...rpc, method })).toBe(true);
    expect(matches(schema, { ...rpc, method, params })).toBe(true);
  }
});

it("requires params.uri for resources/read in OpenAPI and POST /v1/mcp", async () => {
  const path = "/v1/mcp";
  const schema = requestSchema(path, "JsonRpcRequest");
  const rpc = { jsonrpc: "2.0", id: 1, method: "resources/read" };
  const resource = {
    uri: "archway://reviews/schemas/reviews-config-v1.schema.json",
    mimeType: "application/schema+json",
    text: JSON.stringify(getReviewsConfigJsonSchema()),
  };
  const handler = createMcpHttpHandler({
    authenticate: async () => ({ tenantId: "test", actor: lead }),
    mcp: {
      authorize: async () => {},
      listTools: () => [],
      callTool: async () => null,
      readResource: (uri) => (uri === resource.uri ? resource : null),
    },
  });

  for (const body of [rpc, { ...rpc, params: {} }, { ...rpc, params: { uri: "" } }]) {
    expect(matches(schema, body)).toBe(false);
    const response = await handler(post(path, body));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 1, error: { code: -32602 } });
  }

  const valid = { ...rpc, params: { uri: resource.uri } };
  expect(matches(schema, valid)).toBe(true);
  const response = await handler(post(path, valid));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    jsonrpc: "2.0",
    id: 1,
    result: { contents: [resource] },
  });
});

const program = {
  enabled: true,
  rewardType: "percentage_off",
  rewardValue: 10,
  codePrefix: "THANKS",
  expiresInDays: 30,
  requireMedia: false,
  disclosurePresetId: "standard",
};
const accepts = (fields: Record<string, unknown>) =>
  matches(requestSchema("/v1/admin/incentives/program", "IncentiveProgramRequest", "put"), {
    ...program,
    ...fields,
  });

it.each([
  ["percentage_off", 95, null],
  ["fixed_amount_off", 100000, "USD"],
  ["loyalty_points", 1000000, null],
  ["free_shipping", 0, null],
] as const)("enforces %s bounds and currency", (rewardType, rewardValue, currencyCode) => {
  const valid = { rewardType, rewardValue, currencyCode };
  expect(accepts(valid)).toBe(true);
  expect(accepts({ ...valid, rewardValue: rewardValue + 1 })).toBe(false);
  expect(accepts({ ...valid, rewardValue: 0 })).toBe(rewardValue === 0);
  expect(accepts({ ...valid, currencyCode: currencyCode ? null : "USD" })).toBe(false);
  expect(accepts({ ...valid, minOrderCents: 1 })).toBe(rewardType !== "loyalty_points");
});

it("explains fixed rewards and order minimums in currency minor units", () => {
  const fields = components.schemas.IncentiveProgramRequest!.properties!;
  expect(fields.rewardValue!.description).toContain(
    "minor units of currencyCode for fixed_amount_off (1-100000; 100 per USD, 1 per JPY, 1000 per KWD)",
  );
  expect(fields.minOrderCents!.description).toContain(
    "minor units of currencyCode (or hundredths when currencyCode is null)",
  );
});

it("enforces fixed currency and disclosure requirements", () => {
  expect(accepts({ rewardValue: 99 })).toBe(false);
  expect(accepts({ rewardType: "fixed_amount_off" })).toBe(false);
  expect(accepts({ rewardType: "fixed_amount_off", currencyCode: "usd" })).toBe(false);
  for (const requireMedia of [true, false]) {
    for (const disclosurePresetId of ["standard", "concise", "media_required"]) {
      expect(accepts({ requireMedia, disclosurePresetId })).toBe(
        requireMedia === (disclosurePresetId === "media_required"),
      );
    }
  }
});

it.each([
  ["percentage_off", 100, null, 101],
  ["fixed_amount_off", 100_001, "USD", 10_000_001],
] as const)(
  "allows historical %s values only on disable PUTs",
  (rewardType, rewardValue, currencyCode, overLimit) => {
    const fields = { rewardType, rewardValue, currencyCode };
    expect(accepts({ ...fields, enabled: false })).toBe(true);
    expect(accepts({ ...fields, enabled: true })).toBe(false);
    expect(accepts({ ...fields, enabled: false, rewardValue: overLimit })).toBe(false);
  },
);

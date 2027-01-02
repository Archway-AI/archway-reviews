import { describe, expect, it } from "vitest";
import {
  createMcpHttpHandler,
  createReviewsMcpServer,
  type ReviewsMcpServerDeps,
} from "../../src/api/mcp.ts";
import type { Actor } from "../../src/domain/actor.ts";
import { parseDecisionCommand } from "../../src/domain/decision.ts";
import { ReviewError } from "../../src/domain/errors.ts";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import {
  DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
  validateIncentiveProgramInput,
} from "../../src/domain/incentive-program.ts";
import {
  parseProductGroupInput,
  parseProductGroupMemberInput,
  parseProductId,
} from "../../src/domain/product-groups.ts";
import { FREE_PRODUCT_DISCLOSURE_TEXT, validateCampaignInput } from "../../src/domain/sampling.ts";
import { parseMediaModerationCommand } from "../../src/domain/views.ts";

const TENANT = "00000000-0000-4000-8000-000000000001";
const REVIEW = "00000000-0000-4000-8000-0000000000a1";
const MEDIA = "00000000-0000-4000-8000-0000000000b1";
const QUESTION = "00000000-0000-4000-8000-0000000000c1";
const COMMAND = "00000000-0000-4000-8000-0000000000d1";
const REPLY = "00000000-0000-4000-8000-0000000000e1";
const lead: Actor = { kind: "person", id: "person-lead", role: "lead" };

type Schema = Readonly<Record<string, unknown>>;
interface ListedTool {
  readonly name: string;
  readonly inputSchema: Schema;
}

// A small JSON Schema checker for the keywords the catalog uses. The keyword test below fails if
// the catalog starts using a keyword this checker would silently ignore.
const CHECKED = new Set([
  "type",
  "enum",
  "const",
  "pattern",
  "format",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "required",
  "additionalProperties",
  "properties",
  "items",
  "minItems",
  "maxItems",
  "uniqueItems",
  "oneOf",
  "anyOf",
]);
const ANNOTATIONS = new Set(["description", "default", "deprecated"]);
const FORMATS: Readonly<Record<string, RegExp>> = {
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  email: /^[^@\s]+@[^@\s]+\.[^@\s]+$/,
};

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (Number.isInteger(value)) return "integer";
  return typeof value;
}

function errors(schema: Schema, value: unknown, at = "$"): string[] {
  const out: string[] = [];
  if (schema.type !== undefined) {
    const types = [schema.type].flat() as string[];
    const actual = typeOf(value);
    if (!types.includes(actual) && !(actual === "integer" && types.includes("number"))) {
      return [`${at}: expected ${types.join("|")}, got ${actual}`];
    }
  }
  if (schema.const !== undefined && value !== schema.const) out.push(`${at}: const`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) out.push(`${at}: enum`);
  if (schema.oneOf !== undefined) {
    const matches = (schema.oneOf as Schema[]).filter((b) => errors(b, value, at).length === 0);
    if (matches.length !== 1) out.push(`${at}: oneOf matched ${matches.length}`);
  }
  if (schema.anyOf !== undefined) {
    const matches = (schema.anyOf as Schema[]).filter((b) => errors(b, value, at).length === 0);
    if (matches.length === 0) out.push(`${at}: anyOf matched 0`);
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength)
      out.push(`${at}: minLength`);
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength)
      out.push(`${at}: maxLength`);
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value))
      out.push(`${at}: pattern`);
    if (typeof schema.format === "string" && !FORMATS[schema.format]!.test(value))
      out.push(`${at}: format`);
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) out.push(`${at}: minimum`);
    if (typeof schema.maximum === "number" && value > schema.maximum) out.push(`${at}: maximum`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems)
      out.push(`${at}: minItems`);
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems)
      out.push(`${at}: maxItems`);
    if (
      schema.uniqueItems === true &&
      new Set(value.map((v) => JSON.stringify(v))).size !== value.length
    )
      out.push(`${at}: uniqueItems`);
    if (schema.items !== undefined)
      value.forEach((item, i) => out.push(...errors(schema.items as Schema, item, `${at}[${i}]`)));
  }
  if (typeOf(value) === "object") {
    const record = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, Schema>;
    for (const key of (schema.required ?? []) as string[]) {
      if (!(key in record)) out.push(`${at}.${key}: required`);
    }
    for (const [key, item] of Object.entries(record)) {
      const property = properties[key];
      if (property) out.push(...errors(property, item, `${at}.${key}`));
      else if (schema.additionalProperties === false) out.push(`${at}.${key}: not allowed`);
    }
  }
  return out;
}

/** Every schema node reachable from `schema`, with its path and whether it is a property. */
function nodes(schema: Schema, at = "$", property = false): [string, Schema, boolean][] {
  const out: [string, Schema, boolean][] = [[at, schema, property]];
  for (const [key, child] of Object.entries((schema.properties ?? {}) as Record<string, Schema>))
    out.push(...nodes(child, `${at}.${key}`, true));
  if (schema.items !== undefined) out.push(...nodes(schema.items as Schema, `${at}[]`));
  ((schema.oneOf ?? []) as Schema[]).forEach((b, i) => out.push(...nodes(b, `${at}|${i}`)));
  ((schema.anyOf ?? []) as Schema[]).forEach((b, i) => out.push(...nodes(b, `${at}&${i}`)));
  return out;
}

function refuse(result: { ok: boolean; error?: unknown }): void {
  if (!result.ok) throw new ReviewError("invalid_command", { error: result.error });
}

function decision(command: unknown) {
  const parsed = parseDecisionCommand(command);
  if (!parsed.ok) throw new ReviewError(parsed.error.code, parsed.error);
  return { id: COMMAND, reviewId: REVIEW, action: parsed.value.action, evidence: null };
}

function fakeDeps() {
  const calls: { method: string; args: unknown[] }[] = [];
  const fake =
    (method: string, run: (...args: unknown[]) => unknown = () => ({})) =>
    async (...args: unknown[]) => {
      calls.push({ method, args });
      return run(...args);
    };
  const deps = {
    core: {
      moderationQueue: fake("moderationQueue", () => []),
      moderationItem: fake("moderationItem", () => ({ review: { id: REVIEW } })),
      listModerationAlerts: fake("listModerationAlerts", () => []),
      decide: fake("decide", (_t, _r, command) => decision(command)),
      moderateMedia: fake("moderateMedia", (_t, _r, _m, command) =>
        refuse(parseMediaModerationCommand(command)),
      ),
      exportProfile: fake("exportProfile"),
      planProfile: fake("planProfile"),
      applyProfile: fake("applyProfile"),
    },
    cro: {
      listExperiments: fake("listExperiments", () => []),
      experimentLiftReport: fake("experimentLiftReport"),
    },
    requests: { healthCard: fake("healthCard") },
    replies: { postReply: fake("postReply") },
    importer: {
      importPowerReviewsXml: fake("importPowerReviewsXml"),
      importCsvStream: fake("importCsvStream"),
    },
    productGroups: {
      listGroups: fake("listGroups", () => []),
      upsertGroup: fake("upsertGroup", (_t, group, members) => {
        parseProductGroupInput(group);
        if (members !== undefined) parseProductGroupMemberInput(members);
      }),
      rollup: fake("rollup", (_t, productId) => parseProductId(productId)),
    },
    syndicationFeed: { rotateChannelToken: fake("rotateChannelToken") },
    qaAndAi: {
      listPublishedQa: fake("listPublishedQa", () => []),
      listAdminQuestions: fake("listAdminQuestions", () => []),
      moderateQuestion: fake("moderateQuestion"),
      answerQuestion: fake("answerQuestion"),
      getProductAttributeSummary: fake("getProductAttributeSummary"),
      getFitEvidence: fake("getFitEvidence"),
      getProductAiSummary: fake("getProductAiSummary", () => null),
      generateProductSummary: fake("generateProductSummary"),
      draftReplyForReview: fake("draftReplyForReview"),
    },
    aiSummarizeProvider: {},
    aiDraftProvider: {},
    customQuestions: {
      list: fake("listCustomQuestions", () => []),
      productRollup: fake("productRollup"),
    },
    incentives: {
      getProgram: fake("getProgram", () => null),
      upsertProgram: fake("upsertProgram", (_t, raw) => validateIncentiveProgramInput(raw)),
      issueForReview: fake("issueForReview"),
    },
    sampling: {
      listCampaigns: fake("listCampaigns", () => []),
      createCampaign: fake("createCampaign", (_t, raw) => refuse(validateCampaignInput(raw))),
    },
    outboundWebhooks: { listEndpoints: fake("listEndpoints", () => []) },
    billing: { getSubscription: fake("getSubscription") },
    configV1: {
      exportConfigV1: fake("exportConfigV1"),
      validateConfigV1: fake("validateConfigV1"),
      diffConfigV1: fake("diffConfigV1"),
      applyConfigV1: fake("applyConfigV1"),
    },
    attribution: { summary: fake("attributionSummary") },
  } as unknown as ReviewsMcpServerDeps;
  return { deps, calls };
}

function harness() {
  const { deps, calls } = fakeDeps();
  const handle = createMcpHttpHandler({
    mcp: createReviewsMcpServer(deps),
    authenticate: async () => ({ tenantId: TENANT, actor: lead }),
  });
  let id = 0;
  const rpc = async (method: string, params: Record<string, unknown>) => {
    const response = await handle(
      new Request("http://localhost/v1/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      }),
    );
    return (await response.json()) as {
      result?: Record<string, unknown>;
      error?: { code: number; message: string; data?: { detail?: Record<string, unknown> } };
    };
  };
  const call = (name: string, args: Record<string, unknown>) =>
    rpc("tools/call", { name, arguments: args });
  const listTools = async () => (await rpc("tools/list", {})).result!.tools as ListedTool[];
  return { rpc, call, listTools, calls };
}

/** One schema-valid call per tool, each exercising optional fields too. */
const VALID_ARGS: Readonly<Record<string, Record<string, unknown>>> = {
  reviews_moderation_queue: {},
  reviews_moderation_item: { reviewId: REVIEW },
  reviews_moderation_alerts: { limit: 500, activeOnly: true },
  reviews_moderation_decide: {
    reviewId: REVIEW,
    commandId: "decide-1",
    command: {
      action: "reject",
      revision: 2,
      reason: "fake",
      evidence: { kind: "note", text: "The order number does not exist in the store." },
    },
  },
  reviews_moderation_bulk_decide: {
    action: "reject",
    reason: "spam_or_advertising",
    commandId: "bulk-1",
    items: [{ reviewId: REVIEW, expectedRevision: 1, evidence: { kind: "flag", flagId: "f-1" } }],
  },
  reviews_moderation_media_decide: { reviewId: REVIEW, mediaId: MEDIA, action: "restore" },
  reviews_reply_post: {
    reviewId: REVIEW,
    body: "Thank you for the review.",
    shownOnSite: true,
    emailed: true,
    recipientEmail: "buyer@example.com",
    leadOverride: false,
    commandId: COMMAND,
    replyId: REPLY,
  },
  reviews_profile_export: {},
  reviews_profile_diff: {
    proposal: { schemaVersion: "archway.reviews.profile.v1", widgets: {} },
  },
  reviews_profile_apply: {
    proposal: { schemaVersion: "archway.reviews.profile.v1" },
    expectedVersion: 3,
    planHash: "a".repeat(64),
  },
  reviews_cro_experiments_list: {},
  reviews_cro_experiment_report: { experimentId: "exp-1" },
  reviews_requests_health: {},
  reviews_import_csv: { format: "powerreviews_xml", payload: "<Reviews/>" },
  reviews_import_batch: { format: "powerreviews_xml", payload: "<Reviews/>" },
  reviews_product_groups_list: {},
  reviews_product_group_upsert: {
    groupKey: "family:boots",
    scope: "sku_family",
    title: "Boots",
    members: [{ productId: "gid://shopify/Product/1", role: "primary" }, { productId: "boot-2" }],
  },
  reviews_product_group_rollup: { productId: "gid://shopify/Product/1" },
  reviews_syndication_token_rotate: { channel: "meta_commerce" },
  reviews_qa_list: { productId: "p-1", limit: 100, offset: 10_000 },
  reviews_qa_queue: { state: "hidden", productId: "p-1", limit: 1, offset: 0 },
  reviews_qa_moderate: { questionId: QUESTION, state: "published" },
  reviews_qa_answer: {
    questionId: QUESTION,
    body: "Yes, it fits wide feet.",
    authorDisplayName: "Store team",
    leadOverride: false,
  },
  reviews_attributes_summary: { productId: "p-1" },
  reviews_custom_questions_list: {},
  reviews_custom_attribute_summary: { productId: "p-1" },
  reviews_fit_evidence: { productId: "p-1", language: "es", variantId: "v-1" },
  reviews_ai_summary_get: { productId: "p-1" },
  reviews_ai_summary_generate: { productId: "p-1", force: true },
  reviews_ai_reply_draft: { reviewId: REVIEW },
  reviews_incentive_program_get: {},
  reviews_incentive_program_set: {
    enabled: true,
    rewardType: "fixed_amount_off",
    rewardValue: 500,
    currencyCode: "USD",
    minOrderCents: null,
    codePrefix: "THANKS",
    expiresInDays: 30,
    requireMedia: false,
    disclosureText: DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
  },
  reviews_incentive_issue: { reviewId: REVIEW },
  reviews_sampling_campaigns_list: {},
  reviews_sampling_campaign_create: {
    name: "Seeding",
    productIds: ["p-1"],
    disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
    inviteDelayDays: 60,
  },
  reviews_outbound_webhooks_list: {},
  reviews_billing_subscription_get: {},
  reviews_config_export: {},
  reviews_config_validate: { config: {}, overlay: {} },
  reviews_config_diff: { config: {}, overlay: {}, prune: true },
  reviews_config_apply: {
    config: {},
    overlay: {},
    dry_run: false,
    confirm: true,
    prune: false,
    authorize_destructive: false,
    expected_revision: "cfg_0123456789abcdef",
    plan_hash: `sha256:${"b".repeat(64)}`,
    idempotency_key: "apply-1",
  },
  reviews_attribution_summary: { days: 90 },
};

/** Calls the schema refuses; the handler or the parser it calls must refuse them too. */
const INVALID_ARGS: readonly [string, Record<string, unknown>][] = [
  ["reviews_moderation_item", { reviewId: 42 }],
  [
    "reviews_moderation_decide",
    { reviewId: REVIEW, commandId: "d-1", command: { action: "publish", revision: 0 } },
  ],
  [
    "reviews_moderation_decide",
    { reviewId: REVIEW, commandId: "d-1", command: { action: "publish", revision: 1, rating: 5 } },
  ],
  [
    "reviews_moderation_bulk_decide",
    {
      action: "reject",
      reason: "unrelated",
      commandId: "b-1",
      items: [{ reviewId: REVIEW, expectedRevision: 1 }],
    },
  ],
  [
    "reviews_moderation_bulk_decide",
    {
      action: "publish",
      commandId: "b-1",
      items: Array.from({ length: 51 }, (_, i) => ({
        reviewId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        expectedRevision: 1,
      })),
    },
  ],
  ["reviews_moderation_media_decide", { reviewId: REVIEW, mediaId: MEDIA, action: "delete" }],
  ["reviews_reply_post", { reviewId: REVIEW, body: "Thanks", shownOnSite: true }],
  ["reviews_profile_apply", { proposal: { schemaVersion: "archway.reviews.profile.v1" } }],
  ["reviews_import_csv", { format: "shopify", payload: "a,b" }],
  ["reviews_product_group_upsert", { groupKey: "has space", scope: "bundle", title: "Kit" }],
  ["reviews_product_group_upsert", { groupKey: "kit", scope: "collection", title: "Kit" }],
  ["reviews_product_group_rollup", { productId: "a,b" }],
  ["reviews_syndication_token_rotate", { channel: "google" }],
  ["reviews_qa_list", { productId: "p-1", limit: "10" }],
  ["reviews_qa_queue", { state: "all" }],
  ["reviews_qa_moderate", { questionId: QUESTION, state: "pending" }],
  ["reviews_fit_evidence", { productId: "p-1", variantId: "a b" }],
  ["reviews_ai_summary_generate", { productId: "p-1", force: "yes" }],
  [
    "reviews_incentive_program_set",
    { ...VALID_ARGS.reviews_incentive_program_set, codePrefix: "thanks" },
  ],
  [
    "reviews_incentive_program_set",
    { ...VALID_ARGS.reviews_incentive_program_set, disclosurePresetId: "custom_free_text" },
  ],
  [
    "reviews_sampling_campaign_create",
    { ...VALID_ARGS.reviews_sampling_campaign_create, inviteDelayDays: 61 },
  ],
  [
    "reviews_sampling_campaign_create",
    { ...VALID_ARGS.reviews_sampling_campaign_create, disclosurePreset: "unapproved" },
  ],
  ["reviews_custom_questions_list", { productId: "p-1" }],
  ["reviews_config_apply", { config: {}, expected_revision: "rev-1" }],
  ["reviews_attribution_summary", { days: 91 }],
];

describe("MCP tool input schemas", () => {
  it("publishes a strict, described input schema for all 42 tools", async () => {
    const tools = await harness().listTools();
    expect(tools).toHaveLength(42);
    expect(new Set(tools.map((tool) => tool.name)).size).toBe(42);
    for (const tool of tools) {
      for (const [path, node, property] of nodes(tool.inputSchema)) {
        const where = `${tool.name} ${path}`;
        if (property) expect(typeof node.description, where).toBe("string");
        for (const keyword of Object.keys(node)) {
          expect(CHECKED.has(keyword) || ANNOTATIONS.has(keyword), `${where} ${keyword}`).toBe(
            true,
          );
        }
        if (node.properties === undefined) continue;
        expect(node.additionalProperties, where).toBe(false);
        const branches = [...((node.oneOf ?? []) as Schema[]), ...((node.anyOf ?? []) as Schema[])];
        for (const key of [node, ...branches].flatMap((n) => (n.required ?? []) as string[])) {
          expect(Object.keys(node.properties as object), where).toContain(key);
        }
      }
      expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      // Anthropic Messages API and strict MCP hosts reject top-level combinators in input_schema.
      for (const keyword of ["anyOf", "oneOf", "allOf", "if", "then"]) {
        expect(tool.inputSchema[keyword], `${tool.name} top-level ${keyword}`).toBeUndefined();
      }
    }
  });

  it("serves the same schemas on the legacy GET tools route", async () => {
    const { deps } = fakeDeps();
    const handle = createMcpHttpHandler({
      mcp: createReviewsMcpServer(deps),
      authenticate: async () => ({ tenantId: TENANT, actor: lead }),
    });
    const legacy = (await (await handle(new Request("http://localhost/v1/mcp/tools"))).json()) as {
      tools: ListedTool[];
    };
    const listed = await harness().listTools();
    expect(legacy.tools.map((t) => [t.name, t.inputSchema])).toEqual(
      listed.map((t) => [t.name, t.inputSchema]),
    );
  });

  it("has one schema-valid example call for every listed tool", async () => {
    const tools = await harness().listTools();
    expect(Object.keys(VALID_ARGS).toSorted()).toEqual(tools.map((tool) => tool.name).toSorted());
    for (const tool of tools) {
      expect(errors(tool.inputSchema, VALID_ARGS[tool.name]), tool.name).toEqual([]);
    }
  });

  it("accepts every schema-valid example through tools/call", async () => {
    const { call, listTools } = harness();
    for (const tool of await listTools()) {
      const response = await call(tool.name, VALID_ARGS[tool.name]!);
      expect(response.error, tool.name).toBeUndefined();
      expect(response.result, tool.name).toBeDefined();
    }
  });

  it("forwards every optional reply field the schema lists", async () => {
    const { call, calls } = harness();
    await call("reviews_reply_post", VALID_ARGS.reviews_reply_post!);
    const input = calls.find((c) => c.method === "postReply")!.args[2];
    const { reviewId: _reviewId, ...rest } = VALID_ARGS.reviews_reply_post!;
    expect(input).toEqual(rest);
  });

  it("decides every bulk item the schema accepts", async () => {
    const { call } = harness();
    const response = await call(
      "reviews_moderation_bulk_decide",
      VALID_ARGS.reviews_moderation_bulk_decide!,
    );
    const result = response.result!.structuredContent as {
      succeeded: unknown[];
      failed: unknown[];
    };
    expect(result.failed).toEqual([]);
    expect(result.succeeded).toHaveLength(1);
  });

  it("accepts every import format and syndication channel the schema enumerates", async () => {
    const { call, listTools } = harness();
    const tools = await listTools();
    const schemaOf = (name: string) =>
      tools.find((tool) => tool.name === name)!.inputSchema.properties as Record<string, Schema>;
    for (const format of schemaOf("reviews_import_csv").format!.enum as string[]) {
      const response = await call("reviews_import_csv", { format, payload: "<Reviews/>" });
      expect(response.error?.data?.detail?.field, format).not.toBe("format");
    }
    for (const channel of schemaOf("reviews_syndication_token_rotate").channel!.enum as string[]) {
      const response = await call("reviews_syndication_token_rotate", { channel });
      expect(response.error, channel).toBeUndefined();
    }
  });

  it("accepts structured disclosure presets on incentive and sampling MCP tools", async () => {
    const { call, listTools } = harness();
    const tools = await listTools();
    const schemaOf = (name: string) => tools.find((tool) => tool.name === name)!.inputSchema;

    const incentiveArgs = {
      enabled: true,
      rewardType: "percentage_off",
      rewardValue: 10,
      currencyCode: null,
      minOrderCents: null,
      codePrefix: "THANKS",
      expiresInDays: 30,
      requireMedia: false,
      disclosurePresetId: "concise",
    };
    expect(errors(schemaOf("reviews_incentive_program_set"), incentiveArgs)).toEqual([]);
    const incentiveRes = await call("reviews_incentive_program_set", incentiveArgs);
    expect(incentiveRes.error).toBeUndefined();

    const samplingArgs = {
      name: "Seeding",
      productIds: ["p-1"],
      disclosurePreset: "free_product_shipping_paid",
      shippingPaidByReviewer: true,
    };
    expect(errors(schemaOf("reviews_sampling_campaign_create"), samplingArgs)).toEqual([]);
    const samplingRes = await call("reviews_sampling_campaign_create", samplingArgs);
    expect(samplingRes.error).toBeUndefined();
  });

  it("explains incentive reward limits and currency units in tools/list", async () => {
    const tool = (await harness().listTools()).find(
      (t) => t.name === "reviews_incentive_program_set",
    )!;
    const fields = tool.inputSchema.properties as Record<string, { description: string }>;
    expect(fields.rewardValue!.description).toContain("1 per JPY, 100 per USD, 1000 per KWD");
    expect(fields.minOrderCents!.description).toContain("hundredths");
    expect(fields.disclosurePresetId!.description).toContain(
      "When requireMedia is false, use standard or concise",
    );
  });

  it("reports the failing field and correction for each incentive reward type", async () => {
    const { call } = harness();
    const base = { enabled: true, codePrefix: "THANKS", expiresInDays: 30, requireMedia: false };
    const cases = [
      ["percentage_off", null, 1, 95, 99, /1-95/],
      ["fixed_amount_off", "JPY", 1, 100000, 100001, /1-100000/],
      ["loyalty_points", null, 1, 1000000, 1000001, /1-1000000/],
      ["free_shipping", null, 0, 0, 1, /free_shipping.*0/],
    ] as const;
    for (const [rewardType, currencyCode, min, max, over, reason] of cases) {
      const args = { ...base, rewardType, currencyCode, rewardValue: min };
      const set = (patch: Record<string, unknown>) =>
        call("reviews_incentive_program_set", { ...args, ...patch });
      for (const rewardValue of new Set([min, max])) {
        expect((await set({ rewardValue })).result, rewardType).toBeDefined();
      }
      for (const rewardValue of [min - 1, over]) {
        expect((await set({ rewardValue })).error, rewardType).toMatchObject({
          code: -32602,
          message: "invalid_command",
          data: { detail: { field: "rewardValue", reason: expect.stringMatching(reason) } },
        });
      }
      for (const invalidCurrency of currencyCode ? [undefined, null, "ZZZ"] : ["USD"]) {
        expect(
          (await set({ currencyCode: invalidCurrency })).error?.data?.detail,
          rewardType,
        ).toMatchObject({
          field: "currencyCode",
          reason: expect.stringMatching(/fixed_amount_off/),
        });
      }
      const minimum = await set({ minOrderCents: 100 });
      if (rewardType === "loyalty_points") {
        expect(minimum.error?.data?.detail).toMatchObject({
          field: "minOrderCents",
          reason: expect.stringMatching(/loyalty_points/),
        });
      } else {
        expect(minimum.result, rewardType).toBeDefined();
      }
    }
  });

  it("checks every incentive disclosure preset against the media requirement", async () => {
    const { call } = harness();
    for (const [requireMedia, disclosurePresetId, reason] of [
      [true, "standard", "media_requirement_undisclosed"],
      [true, "concise", "media_requirement_undisclosed"],
      [true, "media_required", null],
      [false, "standard", null],
      [false, "concise", null],
      [false, "media_required", "media_not_required"],
    ] as const) {
      const response = await call("reviews_incentive_program_set", {
        ...VALID_ARGS.reviews_incentive_program_set,
        disclosureText: undefined,
        requireMedia,
        disclosurePresetId,
      });
      if (reason) {
        expect(response.error).toMatchObject({
          code: -32602,
          data: { detail: { field: "disclosurePresetId", reason } },
        });
      } else {
        expect(response.result).toBeDefined();
      }
    }
  });

  it("defaults to the vetted disclosure preset when neither disclosure field is passed on reviews_incentive_program_set", async () => {
    const { call, calls, listTools } = harness();
    const schema = (await listTools()).find(
      (tool) => tool.name === "reviews_incentive_program_set",
    )!.inputSchema;
    const facts = {
      enabled: true,
      rewardType: "percentage_off",
      rewardValue: 10,
      currencyCode: null,
      minOrderCents: null,
      codePrefix: "THANKS",
      expiresInDays: 30,
      requireMedia: false,
    } as const;
    const presetText = renderStructuredIncentiveDisclosure({ ...facts, presetId: "concise" });
    const standardText = renderStructuredIncentiveDisclosure({ ...facts, presetId: "standard" });
    const mediaFacts = { ...facts, requireMedia: true } as const;
    const mediaText = renderStructuredIncentiveDisclosure({
      ...mediaFacts,
      presetId: "media_required",
    });

    const acceptedCases = [
      ["neither (standard default)", facts, standardText],
      ["neither (media_required default)", mediaFacts, mediaText],
      ["preset only", { ...facts, disclosurePresetId: "concise" }, presetText],
      [
        "text only",
        { ...facts, disclosureText: DEFAULT_INCENTIVE_DISCLOSURE_TEXT },
        DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
      ],
      [
        "matching preset and text",
        { ...facts, disclosurePresetId: "concise", disclosureText: presetText },
        presetText,
      ],
    ] as const;

    for (const [label, args, expectedDisclosure] of acceptedCases) {
      expect(errors(schema, args), `schema: ${label}`).toEqual([]);
      const response = await call("reviews_incentive_program_set", args);
      expect(response.error, `runtime: ${label}`).toBeUndefined();
      const lastUpsert = calls.findLast((c) => c.method === "upsertProgram")!;
      expect(
        validateIncentiveProgramInput(lastUpsert.args[1]).disclosureText,
        `stored: ${label}`,
      ).toBe(expectedDisclosure);
    }

    const conflict = await call("reviews_incentive_program_set", {
      ...facts,
      disclosurePresetId: "standard",
      disclosureText: presetText,
    });
    expect(conflict.error?.data?.detail).toEqual({
      field: "disclosureText",
      reason: "conflicts_with_preset",
    });

    const emptyTextArgs = { ...facts, disclosureText: "" };
    expect(errors(schema, emptyTextArgs).length).toBeGreaterThan(0);
    expect((await call("reviews_incentive_program_set", emptyTextArgs)).error).toBeDefined();
  });

  it.each(INVALID_ARGS)("refuses schema-invalid %s calls at runtime too", async (name, args) => {
    const { call, listTools } = harness();
    const tool = (await listTools()).find((candidate) => candidate.name === name)!;
    expect(errors(tool.inputSchema, args)).not.toEqual([]);
    const response = await call(name, args);
    expect(response.error).toBeDefined();
    expect(response.result).toBeUndefined();
  });
});

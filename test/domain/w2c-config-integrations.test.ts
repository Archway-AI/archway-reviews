import { describe, expect, it } from "vitest";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
  buildReviewsConfigDocument,
  canonicalizeReviewsConfigV1,
  createDefaultReviewsConfigV1,
  diffReviewsConfigV1,
  getReviewsConfigJsonSchema,
  validateReviewsConfigV1,
  type EcosystemIntegrationConfigV1,
} from "../../src/domain/config-v1.ts";
import {
  INTEGRATION_KINDS,
  INTEGRATION_SETTINGS_V1_KEYS,
  OPTIONAL_INTEGRATION_SETTINGS_V1,
} from "../../src/domain/ecosystem-integrations.ts";

const doc = (ecosystem_integrations: unknown) => ({
  schema: REVIEWS_CONFIG_SCHEMA_ID,
  schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
  resources: { ecosystem_integrations },
});

const ZENDESK = {
  kind: "zendesk",
  enabled: true,
  settings: {
    trigger_on: "low_rating_published",
    subdomain: "Acme",
    api_user_email: "cx@acme.example",
  },
  credential_ref: { $secretRef: "env:ZENDESK_API_TOKEN" },
};
const KLAVIYO = {
  kind: "klaviyo",
  enabled: false,
  settings: { sync_profile_attributes: true },
  credential_ref: null,
};

// Built at runtime so no token-shaped literal sits in the repository.
const RAW_TOKEN = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1"].join("_");

function issuesOf(raw: unknown) {
  return validateReviewsConfigV1(raw).issues.map((i) => ({ path: i.path, code: i.code }));
}

describe("resources.ecosystem_integrations validation", () => {
  it("canonicalizes entries in INTEGRATION_KINDS order with normalized snake_case settings", () => {
    const result = validateReviewsConfigV1(doc([ZENDESK, KLAVIYO]));
    expect(result.issues).toEqual([]);
    expect(result.specified_sections).toContain("ecosystem_integrations");
    expect(result.canonical?.resources.ecosystem_integrations).toEqual([
      KLAVIYO,
      { ...ZENDESK, settings: { ...ZENDESK.settings, subdomain: "acme" } },
    ]);
  });

  it("defaults to an empty list and is not specified when absent", () => {
    const result = validateReviewsConfigV1(doc(undefined));
    expect(result.canonical?.resources.ecosystem_integrations).toEqual([]);
    expect(result.specified_sections).not.toContain("ecosystem_integrations");
    expect(createDefaultReviewsConfigV1().resources.ecosystem_integrations).toEqual([]);
  });

  it("accepts the custody pointer an export writes for a Studio-set credential", () => {
    const entry = {
      kind: "archway_helpdesk",
      enabled: true,
      settings: { trigger_on: "new_question", endpoint_url: "https://help.acme.example/hook" },
      credential_ref: { $secretRef: "custody:integrations/archway_helpdesk" },
    };
    expect(issuesOf(doc([entry]))).toEqual([]);
  });

  it("reports settings errors at their snake_case config path", () => {
    const badUrl = {
      kind: "loyalty",
      enabled: true,
      settings: { provider: "smile", endpoint_url: "http://loyalty.acme.example/hook" },
    };
    expect(issuesOf(doc([badUrl]))).toEqual([
      {
        path: "resources.ecosystem_integrations[0].settings.endpoint_url",
        code: "INVALID_INTEGRATION_SETTINGS",
      },
    ]);
    const unknownKey = { ...KLAVIYO, settings: { sync_profile_attributes: true, extra: 1 } };
    expect(issuesOf(doc([unknownKey]))).toEqual([
      { path: "resources.ecosystem_integrations[0].settings.extra", code: "UNKNOWN_KEY" },
    ]);
    const notObject = { ...KLAVIYO, settings: "yes" };
    expect(issuesOf(doc([notObject]))).toEqual([
      {
        path: "resources.ecosystem_integrations[0].settings",
        code: "INVALID_INTEGRATION_SETTINGS",
      },
    ]);
  });

  it("refuses camelCase and mixed snake_case and camelCase settings keys as UNKNOWN_KEY", () => {
    const camel = {
      kind: "loyalty",
      enabled: true,
      settings: { provider: "smile", endpointUrl: "https://loyalty.acme.example/hook" },
    };
    expect(issuesOf(doc([camel]))).toEqual([
      { path: "resources.ecosystem_integrations[0].settings.endpointUrl", code: "UNKNOWN_KEY" },
    ]);
    const mixed = {
      ...ZENDESK,
      settings: { ...ZENDESK.settings, apiUserEmail: "other@acme.example" },
    };
    expect(issuesOf(doc([mixed]))).toEqual([
      { path: "resources.ecosystem_integrations[0].settings.apiUserEmail", code: "UNKNOWN_KEY" },
    ]);
    const allCamel = { ...KLAVIYO, settings: { syncProfileAttributes: true } };
    expect(issuesOf(doc([allCamel]))).toEqual([
      {
        path: "resources.ecosystem_integrations[0].settings.syncProfileAttributes",
        code: "UNKNOWN_KEY",
      },
    ]);
  });

  it("refuses a query string on a helpdesk or loyalty endpoint_url", () => {
    const withQuery = {
      kind: "loyalty",
      enabled: true,
      settings: { provider: "smile", endpoint_url: "https://loyalty.acme.example/hook?ref=abc" },
    };
    expect(issuesOf(doc([withQuery]))).toContainEqual({
      path: "resources.ecosystem_integrations[0].settings.endpoint_url",
      code: "INVALID_INTEGRATION_SETTINGS",
    });
  });

  it("refuses unknown entry keys, unknown kinds, a missing enabled flag, duplicates and overflow", () => {
    expect(issuesOf(doc([{ ...KLAVIYO, api_key_ref: null }]))).toEqual([
      { path: "resources.ecosystem_integrations[0].api_key_ref", code: "UNKNOWN_KEY" },
    ]);
    expect(issuesOf(doc([{ ...KLAVIYO, kind: "mailchimp" }]))).toEqual([
      { path: "resources.ecosystem_integrations[0].kind", code: "INVALID_INTEGRATION_KIND" },
    ]);
    const { enabled: _enabled, ...noEnabled } = KLAVIYO;
    expect(issuesOf(doc([noEnabled]))).toEqual([
      { path: "resources.ecosystem_integrations[0].enabled", code: "INVALID_TYPE" },
    ]);
    expect(issuesOf(doc([KLAVIYO, { ...KLAVIYO, enabled: true }]))).toEqual([
      { path: "resources.ecosystem_integrations[1].kind", code: "DUPLICATE_KEY" },
    ]);
    expect(issuesOf(doc(Array.from({ length: 6 }, () => KLAVIYO)))).toEqual([
      { path: "resources.ecosystem_integrations", code: "CONNECTOR_LIMIT_EXCEEDED" },
    ]);
    expect(issuesOf(doc({}))).toEqual([
      { path: "resources.ecosystem_integrations", code: "INVALID_TYPE" },
    ]);
  });

  it("refuses raw secrets in settings values and in credential_ref", () => {
    const inSettings = { ...ZENDESK, settings: { ...ZENDESK.settings, subdomain: RAW_TOKEN } };
    expect(issuesOf(doc([inSettings]))).toContainEqual({
      path: "resources.ecosystem_integrations[0].settings.subdomain",
      code: "RAW_SECRET_FORBIDDEN",
    });
    expect(issuesOf(doc([{ ...ZENDESK, credential_ref: RAW_TOKEN }]))).toContainEqual({
      path: "resources.ecosystem_integrations[0].credential_ref",
      code: "RAW_SECRET_FORBIDDEN",
    });
    expect(
      issuesOf(doc([{ ...ZENDESK, credential_ref: { $secretRef: RAW_TOKEN } }])),
    ).toContainEqual({
      path: "resources.ecosystem_integrations[0].credential_ref.$secretRef",
      code: "RAW_SECRET_FORBIDDEN",
    });
    expect(issuesOf(doc([{ ...ZENDESK, credential_ref: "env:ZENDESK_API_TOKEN" }]))).toEqual([
      { path: "resources.ecosystem_integrations[0].credential_ref", code: "INVALID_SECRET_REF" },
    ]);
    expect(() => canonicalizeReviewsConfigV1(doc([inSettings]))).toThrow(
      expect.objectContaining({ code: "profile_contains_secret" }),
    );
  });
});

describe("resources.ecosystem_integrations diff", () => {
  const current = buildReviewsConfigDocument({
    ...createDefaultReviewsConfigV1().resources,
    ecosystem_integrations: [
      canonicalizeReviewsConfigV1(doc([ZENDESK])).resources
        .ecosystem_integrations[0] as EcosystemIntegrationConfigV1,
    ],
  });

  it("is in sync with itself and leaves the section alone when unspecified", () => {
    const same = diffReviewsConfigV1(current, current);
    expect(same.has_changes).toBe(false);
    const partial = diffReviewsConfigV1(current, {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: {},
    });
    expect(partial.has_changes).toBe(false);
    expect(partial.effective_desired.resources.ecosystem_integrations).toEqual(
      current.resources.ecosystem_integrations,
    );
  });

  it("rates a new connector and a changed credential_ref at least medium", () => {
    const created = diffReviewsConfigV1(current, doc([KLAVIYO]));
    expect(created.operations).toContainEqual(
      expect.objectContaining({ resource: "ecosystem_integrations:klaviyo", action: "create" }),
    );
    // Without prune the listed entries merge with the current ones.
    expect(created.effective_desired.resources.ecosystem_integrations.map((e) => e.kind)).toEqual([
      "klaviyo",
      "zendesk",
    ]);
    expect(created.risk.level).toBe("medium");
    expect(created.risk.reasons).toContain(
      "ecosystem_integrations connectors or credentials modified",
    );

    const rotated = diffReviewsConfigV1(
      current,
      doc([{ ...ZENDESK, credential_ref: { $secretRef: "env:ZENDESK_API_TOKEN_2" } }]),
    );
    expect(rotated.operations).toContainEqual(
      expect.objectContaining({ resource: "ecosystem_integrations:zendesk", action: "update" }),
    );
    expect(rotated.risk.level).toBe("medium");
    expect(rotated.plan_hash).not.toBe(created.plan_hash);
  });

  it("deletes unlisted connectors only under prune, at high risk", () => {
    const pruned = diffReviewsConfigV1(current, doc([]), { prune: true });
    expect(pruned.operations).toContainEqual(
      expect.objectContaining({ resource: "ecosystem_integrations:zendesk", action: "delete" }),
    );
    expect(pruned.risk.level).toBe("high");
    expect(diffReviewsConfigV1(current, doc([])).has_changes).toBe(false);
  });
});

describe("incentive_program loyalty_points", () => {
  const withMinimum = buildReviewsConfigDocument({
    ...createDefaultReviewsConfigV1().resources,
    incentive_program: {
      ...createDefaultReviewsConfigV1().resources.incentive_program,
      enabled: true,
      min_order_cents: 2000,
    },
  });
  const switchTo = (program: Record<string, unknown>) =>
    validateReviewsConfigV1(
      {
        schema: REVIEWS_CONFIG_SCHEMA_ID,
        schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
        resources: { incentive_program: program },
      },
      { base: withMinimum.resources },
    );

  it("names min_order_cents when a partial switch inherits the current order minimum", () => {
    const result = switchTo({ reward_type: "loyalty_points", reward_value: 500 });
    expect(result.issues).toEqual([
      {
        path: "resources.incentive_program.min_order_cents",
        code: "INVALID_INCENTIVE_PROGRAM",
        message:
          'incentive_program.min_order_cents must be null for loyalty_points; send "min_order_cents": null to clear the current value',
      },
    ]);
    const cleared = switchTo({
      reward_type: "loyalty_points",
      reward_value: 500,
      min_order_cents: null,
    });
    expect(cleared.issues).toEqual([]);
    expect(cleared.canonical?.resources.incentive_program).toMatchObject({
      reward_type: "loyalty_points",
      reward_value: 500,
      min_order_cents: null,
    });
  });

  it("reports other incentive errors at their snake_case path", () => {
    expect(switchTo({ reward_value: 0 }).issues.map((i) => i.path)).toEqual([
      "resources.incentive_program.reward_value",
    ]);
  });

  it("rates more than 10,000 points medium risk", () => {
    expect(pointsRiskReasons(10_001)).toContain(
      "incentive_program awards a large loyalty_points reward (10001 points)",
    );
    expect(pointsRiskReasons(10_000).join()).not.toContain("loyalty_points");
  });
});

function pointsRiskReasons(reward_value: number): readonly string[] {
  return diffReviewsConfigV1(createDefaultReviewsConfigV1(), {
    schema: REVIEWS_CONFIG_SCHEMA_ID,
    schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
    resources: {
      incentive_program: { enabled: true, reward_type: "loyalty_points", reward_value },
    },
  }).risk.reasons;
}

describe("resources.ecosystem_integrations JSON Schema", () => {
  it("describes each kind's snake_case settings from INTEGRATION_SETTINGS_V1_KEYS", () => {
    const section =
      getReviewsConfigJsonSchema().properties.resources.properties.ecosystem_integrations;
    expect(section.maxItems).toBe(INTEGRATION_KINDS.length);
    expect(section.items.properties.kind.enum).toEqual([...INTEGRATION_KINDS]);
    expect(section.items.properties.credential_ref).toEqual({
      $ref: "#/$defs/NullableSecretRef",
    });
    for (const [i, kind] of INTEGRATION_KINDS.entries()) {
      const rule = section.items.allOf[i];
      expect(rule?.if.properties.kind.const).toBe(kind);
      expect(rule?.then.properties.settings.required).toEqual(
        Object.values(INTEGRATION_SETTINGS_V1_KEYS[kind]).filter(
          (key) => !OPTIONAL_INTEGRATION_SETTINGS_V1[kind].includes(key),
        ),
      );
    }
  });
});

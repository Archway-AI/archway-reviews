import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  createDefaultReviewsConfigV1,
  diffReviewsConfigV1,
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
  validateReviewsConfigV1,
  type ReviewsConfigDocumentV1,
} from "../../src/domain/config-v1.ts";
import { ReviewError } from "../../src/domain/errors.ts";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import { MAX_SIGNAL_FINDINGS, findForbiddenSignals } from "../../src/domain/policy.ts";
import { canonicalJson, diffProfile } from "../../src/domain/reviews-profile.ts";

const doc = (resources: Record<string, unknown>) => ({
  schema: REVIEWS_CONFIG_SCHEMA_ID,
  schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
  resources,
});

function applied(current: ReviewsConfigDocumentV1, resources: Record<string, unknown>) {
  return diffReviewsConfigV1(current, doc(resources)).effective_desired;
}

const base = createDefaultReviewsConfigV1("shopify");
const incentive = {
  ...base.resources.incentive_program,
  enabled: true,
  reward_type: "percentage_off" as const,
  reward_value: 10,
  require_media: true,
  min_order_cents: 2000,
  expires_in_days: 30,
};
const withIncentive = applied(base, { incentive_program: incentive });
const largePercent = { ...incentive, reward_value: 50, min_order_cents: null };
const largeFixed = {
  ...incentive,
  reward_type: "fixed_amount_off" as const,
  reward_value: 50_000,
  currency_code: "USD",
};
const withLargePercent = applied(base, { incentive_program: largePercent });
const withLargeFixed = applied(base, { incentive_program: largeFixed });
const request = base.resources.request_policy;
const group = {
  group_key: "mug-family",
  scope: "sku_family",
  title: "Mugs",
  members: [
    { product_id: "mug-sage", role: "variant" },
    { product_id: "mug-clay", role: "primary" },
  ],
};
const withGroup = applied(base, { product_review_groups: [group] });

function alternateMediaDisclosure(
  current: ReviewsConfigDocumentV1,
  program: Pick<
    ReviewsConfigDocumentV1["resources"]["incentive_program"],
    "reward_type" | "reward_value" | "currency_code" | "min_order_cents" | "require_media"
  >,
) {
  const facts = {
    rewardType: program.reward_type,
    currencyCode: program.currency_code,
    minOrderCents: program.min_order_cents,
    requireMedia: program.require_media,
    presetId: "media_required" as const,
  };
  const specific = renderStructuredIncentiveDisclosure({
    ...facts,
    rewardValue: program.reward_value,
  });
  return specific === current.resources.incentive_program.disclosure_text
    ? renderStructuredIncentiveDisclosure({ ...facts, rewardValue: null })
    : specific;
}

describe("config diff risk", () => {
  it.each([
    ["a larger reward", withIncentive, { incentive_program: { ...incentive, reward_value: 15 } }],
    ["enabling a 50% reward", base, { incentive_program: largePercent }],
    ["enabling a $500 fixed reward", base, { incentive_program: largeFixed }],
    ["raising a reward to 50%", withIncentive, { incentive_program: largePercent }],
    ["switching to a $500 fixed reward", withIncentive, { incentive_program: largeFixed }],
    [
      "raising a fixed reward to $500",
      applied(base, { incentive_program: { ...largeFixed, reward_value: 10_000 } }),
      { incentive_program: largeFixed },
    ],
    [
      "dropping require_media",
      withIncentive,
      { incentive_program: { ...incentive, require_media: false } },
    ],
    [
      "lowering min_order_cents",
      withIncentive,
      { incentive_program: { ...incentive, min_order_cents: 1000 } },
    ],
    [
      "clearing min_order_cents",
      withIncentive,
      { incentive_program: { ...incentive, min_order_cents: null } },
    ],
    ["long expiry", withIncentive, { incentive_program: { ...incentive, expires_in_days: 120 } }],
    [
      "weaker consent",
      base,
      { request_policy: { ...request, consent_mode: "existing_customer_optout" } },
    ],
    [
      "shorter dedup window",
      base,
      { request_policy: { ...request, dedup_window_days: request.dedup_window_days - 1 } },
    ],
    ["zero delay", base, { request_policy: { ...request, delay_days: 0 } }],
    [
      "longer decision SLA",
      base,
      {
        publish_policy: {
          decision_sla_hours: base.resources.publish_policy.decision_sla_hours + 1,
        },
      },
    ],
    [
      "new group members",
      withGroup,
      {
        product_review_groups: [
          { ...group, members: [...group.members, { product_id: "mug-ink", role: "variant" }] },
        ],
      },
    ],
    ["cleared group members", withGroup, { product_review_groups: [{ ...group, members: [] }] }],
  ])("rates %s as high risk", (_label, current, resources) => {
    const plan = diffReviewsConfigV1(current, doc(resources));
    expect(plan.risk.level, plan.risk.reasons.join("; ")).toBe("high");
  });

  it("keeps a harmless incentive copy change below high", () => {
    const plan = diffReviewsConfigV1(
      withIncentive,
      doc({
        incentive_program: {
          ...incentive,
          disclosure_text: alternateMediaDisclosure(withIncentive, incentive),
        },
      }),
    );
    expect(plan.risk.level).not.toBe("high");
  });

  it.each([
    ["50%", withLargePercent, largePercent],
    ["$500 fixed", withLargeFixed, largeFixed],
  ])("keeps an unchanged %s reward low risk", (_label, current, program) => {
    const noop = diffReviewsConfigV1(current, doc({ incentive_program: program }));
    expect(noop.has_changes).toBe(false);
    expect(noop.risk.level, noop.risk.reasons.join("; ")).toBe("low");
    const copy = diffReviewsConfigV1(
      current,
      doc({
        incentive_program: {
          ...program,
          disclosure_text: alternateMediaDisclosure(current, program),
        },
      }),
    );
    expect(copy.has_changes).toBe(true);
    expect(copy.risk.level, copy.risk.reasons.join("; ")).toBe("low");
  });

  it("rates a currency change on a large fixed reward as high risk", () => {
    const inCad = applied(base, { incentive_program: { ...largeFixed, currency_code: "CAD" } });
    const plan = diffReviewsConfigV1(inCad, doc({ incentive_program: largeFixed }));
    expect(plan.has_changes).toBe(true);
    expect(plan.risk.level, plan.risk.reasons.join("; ")).toBe("high");
  });

  it("binds the plan hash to the tenant", () => {
    const change = doc({ publish_policy: { deadline_days: 5 } });
    const a = diffReviewsConfigV1(base, change, {
      tenantId: "11111111-1111-4111-8111-111111111111",
    });
    const b = diffReviewsConfigV1(base, change, {
      tenantId: "22222222-2222-4222-8222-222222222222",
    });
    expect(a.plan_hash).not.toBe(b.plan_hash);
    expect(a.base_revision).toBe(b.base_revision);
  });
});

function nested(depth: number): unknown {
  let value: unknown = "leaf";
  for (let i = 0; i < depth; i++) value = { child: value };
  return value;
}

describe("profile JSON structure limits", () => {
  it("refuses deep and huge profile proposals without overflowing the stack", () => {
    const current = { tenantId: "11111111-1111-4111-8111-111111111111", version: 1, profile: {} };
    for (const proposal of [nested(100_000), { list: Array.from({ length: 20_000 }, () => 1) }]) {
      expect(() => diffProfile(current as never, proposal)).toThrow(ReviewError);
    }
  });

  it("caps forbidden-signal findings and refuses deep policies", () => {
    const wide = Object.fromEntries(
      Array.from({ length: 500 }, (_, i) => [`rating_${i}`, "stars"]),
    );
    expect(findForbiddenSignals(wide)).toHaveLength(MAX_SIGNAL_FINDINGS);
    expect(() => findForbiddenSignals(nested(100))).toThrow(ReviewError);
    expect(() => canonicalJson(nested(100))).toThrow(ReviewError);
    expect(canonicalJson({ b: 1, a: [2] })).toBe('{"a":[2],"b":1}');
  });
});

type Schema = Record<string, unknown>;

function typeMatches(type: unknown, value: unknown): boolean {
  if (Array.isArray(type)) return type.some((t) => typeMatches(t, value));
  if (type === "null") return value === null;
  if (type === "integer") return Number.isInteger(value);
  if (type === "object")
    return typeof value === "object" && value !== null && !Array.isArray(value);
  return typeof value === type;
}

function conforms(schema: Schema, value: unknown): boolean {
  const object = value as Record<string, unknown>;
  for (const [keyword, rule] of Object.entries(schema)) {
    const ok = (() => {
      switch (keyword) {
        case "type":
          return typeMatches(rule, value);
        case "const":
          return value === rule;
        case "enum":
          return (rule as unknown[]).includes(value);
        case "minimum":
          return typeof value !== "number" || value >= (rule as number);
        case "maximum":
          return typeof value !== "number" || value <= (rule as number);
        case "minLength":
          return typeof value !== "string" || value.length >= (rule as number);
        case "maxLength":
          return typeof value !== "string" || value.length <= (rule as number);
        case "pattern":
          return typeof value !== "string" || new RegExp(rule as string, "u").test(value);
        case "required":
          return (rule as string[]).every((key) => key in object);
        case "properties":
          return Object.entries(rule as Record<string, Schema>).every(
            ([key, sub]) => !(key in object) || conforms(sub, object[key]),
          );
        case "additionalProperties":
          return Object.keys(object).every((key) => key in (schema.properties as Schema));
        case "if":
          return !conforms(rule as Schema, value) || conforms(schema.then as Schema, value);
        case "then":
        case "description":
          return true;
        case "allOf":
          return (rule as Schema[]).every((sub) => conforms(sub, value));
        default:
          throw new Error(`unsupported keyword ${keyword}`);
      }
    })();
    if (!ok) return false;
  }
  return true;
}

describe("published incentive reward caps", () => {
  const published = JSON.parse(
    readFileSync(new URL("../../schemas/reviews-config.v1.schema.json", import.meta.url), "utf8"),
  ) as { properties: { resources: { properties: { incentive_program: Schema } } } };
  const incentiveSchema = published.properties.resources.properties.incentive_program;
  const fixedBase = applied(base, {
    incentive_program: { ...largeFixed, reward_value: 10_000 },
  }).resources;
  const runtimeValid = (program: Record<string, unknown>) =>
    validateReviewsConfigV1(doc({ incentive_program: program }), { base: fixedBase }).valid;

  it.each([
    [{ reward_type: "percentage_off", reward_value: 95, currency_code: null }, true],
    [{ reward_type: "percentage_off", reward_value: 96, currency_code: null }, false],
    [{ reward_type: "percentage_off", reward_value: 100, currency_code: null }, false],
    [{ reward_type: "fixed_amount_off", reward_value: 100_000, currency_code: "USD" }, true],
    [{ reward_type: "fixed_amount_off", reward_value: 100_001, currency_code: "USD" }, false],
    [{ reward_value: 500 }, true],
    [
      {
        reward_type: "loyalty_points",
        reward_value: 1_000_000,
        currency_code: null,
        min_order_cents: null,
      },
      true,
    ],
    [
      {
        reward_type: "loyalty_points",
        reward_value: 1_000_001,
        currency_code: null,
        min_order_cents: null,
      },
      false,
    ],
    [
      {
        reward_type: "loyalty_points",
        reward_value: 0,
        currency_code: null,
        min_order_cents: null,
      },
      false,
    ],
    [
      {
        reward_type: "loyalty_points",
        reward_value: 500,
        currency_code: "USD",
        min_order_cents: null,
      },
      false,
    ],
  ])("agrees with the runtime on %j", (program, valid) => {
    expect(conforms(incentiveSchema, program)).toBe(valid);
    expect(runtimeValid(program)).toBe(valid);
  });

  it("R14 P2-07 returns STRUCTURE_LIMIT_EXCEEDED when merged config + overlay exceeds 10,000 nodes", () => {
    const bigA = Array.from({ length: 5_000 }, () => 1);
    const bigB = Array.from({ length: 5_000 }, () => 2);
    const result = validateReviewsConfigV1(doc({ request_policy: { reminders: bigA } }), {
      overlay: { resources: { request_policy: { delay_days: bigB } } },
    });
    expect(result.valid).toBe(false);
    expect(result.issues[0]?.code).toBe("STRUCTURE_LIMIT_EXCEEDED");
  });

  it("R15 P2-07 rejects partial configs whose expanded canonical or effective document exceeds 10,000 nodes", () => {
    const excluded = Array.from({ length: 9_950 }, (_, i) => `sku-item-${i}`);
    const partial = doc({ request_policy: { excluded_product_ids: excluded } });
    const result = validateReviewsConfigV1(partial);
    expect(result.valid).toBe(false);
    expect(result.issues[0]?.code).toBe("STRUCTURE_LIMIT_EXCEEDED");

    const defaultBase = validateReviewsConfigV1(doc({})).canonical!;
    expect(() => diffReviewsConfigV1(defaultBase, partial)).toThrow(/10000|nodes|profile_invalid/i);
  });
});

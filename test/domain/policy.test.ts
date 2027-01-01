// Done-when: "a fixture policy naming rating is refused". The refusal must come from the lint on
// forbidden signals (RV2 §0.3), not from the unknown-key check that would also catch it.
import { describe, expect, it } from "vitest";
import { findForbiddenSignals, parsePublishPolicy } from "../../src/domain/policy.ts";

const valid = {
  checks: { profanity: true, personal_info: true, spam_links: true, duplicate: true },
  auto_publish_clean: false,
  decision_sla_hours: 48,
  deadline_days: 14,
};

describe("publish policy", () => {
  it("accepts a plain policy and keeps it as given", () => {
    expect(parsePublishPolicy(valid)).toEqual({ ok: true, value: valid });
  });

  it("refuses a policy that names rating, with the forbidden-signal error", () => {
    const fixture = { ...valid, auto_publish: { when: { rating_gte: 4 } } };
    const result = parsePublishPolicy(fixture);
    expect(result).toEqual({
      ok: false,
      error: {
        code: "policy_names_forbidden_signal",
        paths: ["auto_publish.when.rating_gte"],
      },
    });
  });

  it("finds a forbidden signal in a key or in a string value, at any depth", () => {
    expect(findForbiddenSignals({ min_stars: 4 })).toEqual(["min_stars"]);
    expect(findForbiddenSignals({ minStars: 4 })).toEqual(["minStars"]);
    expect(findForbiddenSignals({ rule: ["publish if rating >= 4"] })).toEqual(["rule[0]"]);
    expect(findForbiddenSignals({ a: { b: { sentiment: "negative" } } })).toEqual([
      "a.b.sentiment",
    ]);
    expect(findForbiddenSignals({ skip: "refunded orders" })).toEqual(["skip"]);
    expect(findForbiddenSignals({ open: "support ticket opened" })).toEqual(["open"]);
    expect(findForbiddenSignals({ when: "item was returned" })).toEqual(["when"]);
  });

  it("does not trip on harmless words that merely contain a forbidden one", () => {
    expect(
      findForbiddenSignals({ checks: { profanity: true }, note: "starter kit, narrating" }),
    ).toEqual([]);
    expect(findForbiddenSignals(valid)).toEqual([]);
  });

  it("refuses unknown keys, bad types and a deadline beyond 14 days", () => {
    const unknown = parsePublishPolicy({ ...valid, shipping_speed: "fast" });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error.code).toBe("policy_invalid");
    for (const patch of [
      { deadline_days: 15 },
      { deadline_days: 0 },
      { deadline_days: 7.5 },
      { auto_publish_clean: "yes" },
      { decision_sla_hours: 0 },
      { checks: { profanity: true } },
    ]) {
      expect(parsePublishPolicy({ ...valid, ...patch }).ok, JSON.stringify(patch)).toBe(false);
    }
  });

  it("accepts the optional auto-publish and custom profanity fields and keeps them", () => {
    const policy = {
      ...valid,
      auto_publish_verified_only: true,
      auto_publish_clean_media: true,
      custom_profanity_words: [" frak ", "gorram"],
    };
    expect(parsePublishPolicy(policy)).toEqual({
      ok: true,
      value: { ...policy, custom_profanity_words: ["frak", "gorram"] },
    });
  });

  it("refuses bad optional fields", () => {
    for (const patch of [
      { auto_publish_verified_only: "yes" },
      { auto_publish_clean_media: 1 },
      { custom_profanity_words: "frak" },
      { custom_profanity_words: [""] },
      { custom_profanity_words: ["x".repeat(41)] },
      { custom_profanity_words: Array.from({ length: 201 }, (_, i) => `w${i}`) },
    ]) {
      const result = parsePublishPolicy({ ...valid, ...patch });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("policy_invalid");
    }
  });
});

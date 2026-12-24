import { describe, expect, it } from "vitest";
import {
  createDefaultReviewsConfigV1,
  validateReviewsConfigV1,
} from "../../src/domain/config-v1.ts";

// Config v1 is snake_case. A camelCase key in a nested block must be an UNKNOWN_KEY at its own
// path, not silently accepted as a profile key.

function withResources(patch: Record<string, unknown>) {
  const base = createDefaultReviewsConfigV1();
  return JSON.parse(
    JSON.stringify({ ...base, resources: { ...base.resources, ...patch } }),
  ) as unknown;
}

function unknownKeyPaths(doc: unknown): string[] {
  return validateReviewsConfigV1(doc)
    .issues.filter((issue) => issue.code === "UNKNOWN_KEY")
    .map((issue) => issue.path);
}

describe("config v1 strict nested keys", () => {
  it("rejects camelCase keys under request_policy.sms", () => {
    const doc = withResources({
      request_policy: {
        sms: { senderNumber: "+15555550100", quietHoursStart: "21:00" },
      },
    });
    expect(validateReviewsConfigV1(doc).valid).toBe(false);
    expect(unknownKeyPaths(doc)).toEqual(
      expect.arrayContaining([
        "resources.request_policy.sms.senderNumber",
        "resources.request_policy.sms.quietHoursStart",
      ]),
    );
  });

  it("accepts the snake_case keys under request_policy.sms", () => {
    const doc = withResources({
      request_policy: {
        sms: {
          sender_number: "+15555550100",
          quiet_hours_start: "21:00",
          quiet_hours_end: "08:00",
        },
      },
    });
    expect(unknownKeyPaths(doc)).toEqual([]);
    const result = validateReviewsConfigV1(doc);
    expect(result.valid, JSON.stringify(result.issues)).toBe(true);
    expect(result.canonical?.resources.request_policy.sms).toMatchObject({
      sender_number: "+15555550100",
      quiet_hours_start: "21:00",
      quiet_hours_end: "08:00",
    });
  });

  it("rejects camelCase keys under request_policy.email_template", () => {
    const doc = withResources({
      request_policy: { email_template: { ctaLabel: "Review", show_quick_star_links: false } },
    });
    expect(validateReviewsConfigV1(doc).valid).toBe(false);
    expect(unknownKeyPaths(doc)).toEqual(["resources.request_policy.email_template.ctaLabel"]);
  });

  it("rejects camelCase keys under widgets.theme", () => {
    const doc = withResources({
      widgets: { theme: { accentColor: "#0f766e", starStyle: "hearts" } },
    });
    expect(validateReviewsConfigV1(doc).valid).toBe(false);
    expect(unknownKeyPaths(doc)).toEqual(
      expect.arrayContaining([
        "resources.widgets.theme.accentColor",
        "resources.widgets.theme.starStyle",
      ]),
    );
  });

  it("accepts the snake_case keys under widgets.theme", () => {
    const doc = withResources({
      widgets: { theme: { accent_color: "#0f766e", star_style: "stars" } },
    });
    expect(unknownKeyPaths(doc)).toEqual([]);
    const result = validateReviewsConfigV1(doc);
    expect(result.valid, JSON.stringify(result.issues)).toBe(true);
    expect(result.canonical?.resources.widgets.theme).toMatchObject({
      accent_color: "#0F766E",
      star_style: "stars",
    });
  });
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  canonicalizeReviewsConfigV1,
  createDefaultReviewsConfigV1,
  fromReviewsProfileV1,
  getReviewsConfigJsonSchema,
  toReviewsProfileV1,
  validateReviewsConfigV1,
} from "../../src/domain/config-v1.ts";
import { emailCopyProblem, isRatingGatedCopy } from "../../src/domain/email-template.ts";
import {
  DEFAULT_REVIEWS_PROFILE,
  diffProfile,
  exportProfile,
  parseProfile,
  profileSha256,
} from "../../src/domain/reviews-profile.ts";
import {
  DEFAULT_SMS_SETTINGS,
  SMS_OPT_OUT_LINE,
  parseSmsSettings,
  renderSmsRequestText,
  resolveSmsSettings,
  smsCopyProblem,
  type SmsRequestSettings,
} from "../../src/domain/sms-settings.ts";

const RESOLVED_DEFAULTS = { ...DEFAULT_SMS_SETTINGS, smsDelayHoursAfterEmail: 0 };

const TENANT_ID = "11111111-1111-4111-8111-111111111111";

function readSchema(name: string) {
  return JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "schemas", name), "utf8"));
}

function parse(raw: unknown, base?: SmsRequestSettings) {
  const issues: string[] = [];
  const sms = parseSmsSettings(raw, base, "requestPolicy.sms", issues);
  return { sms, issues };
}

describe("isRatingGatedCopy", () => {
  it("flags rating-gated wording and passes honest invitations", () => {
    expect(isRatingGatedCopy("Give us 5 stars")).toBe(true);
    expect(isRatingGatedCopy("Leave a great review")).toBe(true);
    expect(isRatingGatedCopy("Share your honest review")).toBe(false);
    expect(emailCopyProblem("heading", "Leave a 5-star review!")).toBe("rating_gated");
    expect(emailCopyProblem("heading", "How did we do?")).toBeNull();
  });

  it.each([
    "Give us fi​ve stars",
    "Leave a gr‌eat review",
    "Leave a 5­star review",
    "Leave a ⁦good⁩ review",
  ])("flags rating-gated wording split by format characters: %j", (text) => {
    expect(isRatingGatedCopy(text)).toBe(true);
    expect(emailCopyProblem("heading", text)).toBe("rating_gated");
    expect(smsCopyProblem(`${text} {{link}}`)).toBe("rating_gated");
  });
});

describe("smsCopyProblem", () => {
  it("accepts the default template", () => {
    expect(smsCopyProblem(DEFAULT_SMS_SETTINGS.messageTemplate)).toBeNull();
  });

  it.each([
    ["", "length"],
    ["x".repeat(321) + " {{link}}", "length"],
    ["Hi\u0007 {{link}}", "control"],
    ["Hi\n{{link}}", "control"],
    ["<b>Hi</b> {{link}}", "markup"],
    ["Hi {{firstName}} {{link}}", "placeholder"],
    ["How was your order?", "missing_link"],
    ["Give us 5 stars {{link}}", "rating_gated"],
  ])("flags %j as %s", (text, problem) => {
    expect(smsCopyProblem(text)).toBe(problem);
  });
});

describe("parseSmsSettings", () => {
  it("keeps the base on undefined and clears on null", () => {
    expect(parse(undefined, DEFAULT_SMS_SETTINGS).sms).toBe(DEFAULT_SMS_SETTINGS);
    expect(parse(undefined).sms).toBeUndefined();
    expect(parse(null, DEFAULT_SMS_SETTINGS)).toEqual({ sms: undefined, issues: [] });
  });

  it("merges a partial object onto the defaults", () => {
    const { sms, issues } = parse({
      enabled: true,
      provider: "twilio",
      senderNumber: "+15551234567",
      timeZone: "America/New_York",
      quietHoursStart: "20:30",
      quietHoursEnd: "08:00",
    });
    expect(issues).toEqual([]);
    expect(sms).toEqual({
      ...DEFAULT_SMS_SETTINGS,
      enabled: true,
      provider: "twilio",
      senderNumber: "+15551234567",
      timeZone: "America/New_York",
      quietHoursStart: "20:30",
      quietHoursEnd: "08:00",
    });
  });

  it("accepts the boundaries: quiet at least 21:00-08:00 and at most 18:00-10:00", () => {
    expect(parse({ quietHoursStart: "21:00", quietHoursEnd: "08:00" }).issues).toEqual([]);
    expect(parse({ quietHoursStart: "18:00", quietHoursEnd: "10:00" }).issues).toEqual([]);
  });

  it("refuses a quiet window longer than 16 hours", () => {
    expect(parse({ quietHoursStart: "12:00", quietHoursEnd: "12:00" }).issues).toHaveLength(2);
    expect(resolveSmsSettings({ quietHoursStart: "12:00", quietHoursEnd: "12:00" })).toEqual(
      RESOLVED_DEFAULTS,
    );
  });

  it.each([
    [
      { quietHoursStart: "22:00" },
      /quietHoursStart must be HH:MM from 18:00 to 21:00.*21:00 through 08:00/,
    ],
    [{ quietHoursStart: "17:59" }, /quietHoursStart/],
    [{ quietHoursStart: "12:00" }, /quietHoursStart/],
    [{ quietHoursStart: "9pm" }, /quietHoursStart/],
    [
      { quietHoursEnd: "07:59" },
      /quietHoursEnd must be HH:MM from 08:00 to 10:00.*21:00 through 08:00/,
    ],
    [{ quietHoursEnd: "10:01" }, /quietHoursEnd/],
    [{ quietHoursEnd: "12:00" }, /quietHoursEnd/],
    [{ messageTemplate: "How was your order?" }, /messageTemplate must include \{\{link\}\}/],
    [{ messageTemplate: "Give us 5 stars {{link}}" }, /messageTemplate must invite honest reviews/],
    [{ messageTemplate: "<a>Hi</a> {{link}}" }, /messageTemplate must be plain text/],
    [{ messageTemplate: "Hi {{name}} {{link}}" }, /messageTemplate may use only/],
    [{ timeZone: "Mars/Base" }, /timeZone must be an IANA time zone/],
    [{ timeZone: "A".repeat(65) }, /timeZone/],
    [{ senderNumber: "5551234567" }, /senderNumber must be null or an E\.164/],
    [{ senderNumber: "+0123456789" }, /senderNumber/],
    [{ provider: "smtp" }, /provider must be one of: capture, twilio, campaigns, shadow_sink/],
    [{ enabled: "yes" }, /enabled must be boolean/],
    [{ authToken: "x" }, /unknown key: authToken/],
    [
      { enabled: true, provider: "twilio" },
      /senderNumber is required when SMS is enabled with the twilio provider/,
    ],
  ])("refuses %j", (raw, message) => {
    expect(parse(raw).issues).toEqual(expect.arrayContaining([expect.stringMatching(message)]));
  });

  it("does not require a sender number for other providers or when disabled", () => {
    expect(parse({ enabled: true, provider: "capture" }).issues).toEqual([]);
    expect(parse({ enabled: false, provider: "twilio" }).issues).toEqual([]);
  });

  it("refuses a non-object", () => {
    expect(parse("on").issues).toEqual(["requestPolicy.sms must be an object or null"]);
  });
});

describe("resolveSmsSettings", () => {
  it("falls back to defaults for missing or invalid input", () => {
    expect(resolveSmsSettings(undefined)).toEqual(RESOLVED_DEFAULTS);
    expect(resolveSmsSettings([])).toEqual(RESOLVED_DEFAULTS);
    expect(
      resolveSmsSettings({
        enabled: true,
        provider: "carrier-pigeon",
        senderNumber: "nope",
        quietHoursStart: "23:00",
        quietHoursEnd: "09:30",
        timeZone: "Mars/Base",
        messageTemplate: "no link here",
      }),
    ).toEqual({ ...RESOLVED_DEFAULTS, enabled: true, quietHoursEnd: "09:30" });
  });

  it("turns a twilio setup without a sender back off", () => {
    expect(resolveSmsSettings({ enabled: true, provider: "twilio" }).enabled).toBe(false);
    expect(
      resolveSmsSettings({ enabled: true, provider: "twilio", senderNumber: "+15551234567" })
        .enabled,
    ).toBe(true);
  });
});

describe("renderSmsRequestText", () => {
  it("fills the placeholders and always appends the opt-out line", () => {
    const text = renderSmsRequestText({
      template: DEFAULT_SMS_SETTINGS.messageTemplate,
      storeName: "Fieldwork Goods",
      link: "https://r.example.com/c/abc",
    });
    expect(text).toBe(
      "Fieldwork Goods: how was your recent order? Share your honest review: https://r.example.com/c/abc\nReply STOP to opt out.",
    );
    expect(text.endsWith(`\n${SMS_OPT_OUT_LINE}`)).toBe(true);
  });

  it("appends the line even when the template tries to supply its own", () => {
    const text = renderSmsRequestText({
      template: "{{storeName}} {{link}}  ",
      storeName: "A\nB",
      link: "https://r.example.com/c/abc",
    });
    expect(text).toBe("A B https://r.example.com/c/abc\nReply STOP to opt out.");
  });
});

describe("requestPolicy.sms in the profile and config v1", () => {
  const sms: SmsRequestSettings = {
    ...DEFAULT_SMS_SETTINGS,
    enabled: true,
    provider: "twilio",
    senderNumber: "+15551234567",
    timeZone: "America/New_York",
    quietHoursStart: "20:00",
    quietHoursEnd: "09:00",
  };

  it("keeps profiles without sms byte-identical", () => {
    const parsed = parseProfile(DEFAULT_REVIEWS_PROFILE);
    expect("sms" in parsed.requestPolicy).toBe(false);
    expect(profileSha256(parsed)).toBe(profileSha256(DEFAULT_REVIEWS_PROFILE));
    expect(createDefaultReviewsConfigV1().resources.request_policy).not.toHaveProperty("sms");
  });

  it("round-trips profile -> config v1 -> profile", () => {
    const profile = parseProfile({
      ...DEFAULT_REVIEWS_PROFILE,
      requestPolicy: { ...DEFAULT_REVIEWS_PROFILE.requestPolicy, sms },
    });
    expect(profile.requestPolicy.sms).toEqual(sms);
    const doc = fromReviewsProfileV1(profile);
    expect(doc.resources.request_policy.sms).toEqual({
      enabled: true,
      provider: "twilio",
      sender_number: "+15551234567",
      quiet_hours_start: "20:00",
      quiet_hours_end: "09:00",
      time_zone: "America/New_York",
      message_template: DEFAULT_SMS_SETTINGS.messageTemplate,
    });
    const validated = validateReviewsConfigV1(JSON.parse(JSON.stringify(doc)));
    expect(validated.valid).toBe(true);
    expect(toReviewsProfileV1(validated.canonical!)).toEqual(profile);
    expect(toReviewsProfileV1(doc)).toEqual(profile);
    const again = canonicalizeReviewsConfigV1(JSON.parse(JSON.stringify(doc)));
    expect(again.content_sha256).toBe(doc.content_sha256);
  });

  it("clears sms with null", () => {
    const withSms = parseProfile({
      ...DEFAULT_REVIEWS_PROFILE,
      requestPolicy: { ...DEFAULT_REVIEWS_PROFILE.requestPolicy, sms },
    });
    const cleared = parseProfile(
      { schemaVersion: withSms.schemaVersion, requestPolicy: { sms: null } },
      withSms,
    );
    expect(cleared.requestPolicy).not.toHaveProperty("sms");
  });

  it("plans sms edits as named per-field changes", () => {
    const current = exportProfile(TENANT_ID, 1, {
      ...DEFAULT_REVIEWS_PROFILE,
      requestPolicy: { ...DEFAULT_REVIEWS_PROFILE.requestPolicy, sms },
    });
    const plan = diffProfile(current, {
      schemaVersion: DEFAULT_REVIEWS_PROFILE.schemaVersion,
      requestPolicy: { sms: { timeZone: "UTC" } },
    });
    expect(plan.changes).toEqual([
      {
        path: "requestPolicy.sms.timeZone",
        op: "change",
        before: "America/New_York",
        after: "UTC",
      },
    ]);
  });

  it("refuses bad sms in the profile and still refuses forbidden signals elsewhere", () => {
    expect(() =>
      parseProfile({
        ...DEFAULT_REVIEWS_PROFILE,
        requestPolicy: { sms: { quietHoursStart: "22:00" } },
      }),
    ).toThrow(
      expect.objectContaining({
        code: "profile_invalid",
        detail: {
          issues: expect.arrayContaining([
            expect.stringMatching(/requestPolicy\.sms\.quietHoursStart/),
          ]),
        },
      }),
    );
    expect(() =>
      parseProfile({
        ...DEFAULT_REVIEWS_PROFILE,
        requestPolicy: { sms, skipRefundedOrders: true },
      }),
    ).toThrow(expect.objectContaining({ code: "policy_names_forbidden_signal" }));
  });

  it("validates snake_case sms in config v1, unknown keys included", () => {
    const base = createDefaultReviewsConfigV1();
    const withSms = (value: unknown) => ({
      ...base,
      resources: {
        ...base.resources,
        request_policy: { ...base.resources.request_policy, sms: value },
      },
    });
    const ok = validateReviewsConfigV1(withSms({ time_zone: "America/Chicago" }));
    expect(ok.valid).toBe(true);
    expect(ok.canonical?.resources.request_policy.sms).toEqual({
      enabled: false,
      provider: "capture",
      sender_number: null,
      quiet_hours_start: "21:00",
      quiet_hours_end: "09:00",
      time_zone: "America/Chicago",
      message_template: DEFAULT_SMS_SETTINGS.messageTemplate,
    });
    for (const bad of [
      { quiet_hours_start: "22:00" },
      { quiet_hours_end: "07:59" },
      { message_template: "Give us 5 stars {{link}}" },
      { time_zone: "Mars/Base" },
      { enabled: true, provider: "twilio" },
      { nope: 1 },
    ]) {
      expect(validateReviewsConfigV1(withSms(bad)).valid).toBe(false);
    }
  });

  it("publishes matching JSON schemas for both documents", () => {
    const profileSchema = readSchema("reviews-profile.v1.schema.json");
    const configSchema = readSchema("reviews-config.v1.schema.json");
    const camel = Object.keys(profileSchema.properties.requestPolicy.properties.sms.properties);
    const snake = Object.keys(
      configSchema.properties.resources.properties.request_policy.properties.sms.properties,
    );
    expect(camel.toSorted()).toEqual(
      [...Object.keys(DEFAULT_SMS_SETTINGS), "smsDelayHoursAfterEmail"].toSorted(),
    );
    expect(snake).toEqual(camel.map((key) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)));
  });

  it("publishes the quiet-hours range the parser enforces", () => {
    const profileSms = readSchema("reviews-profile.v1.schema.json").properties.requestPolicy
      .properties.sms.properties;
    const configSms = readSchema("reviews-config.v1.schema.json").properties.resources.properties
      .request_policy.properties.sms.properties;
    const runtimeSms =
      getReviewsConfigJsonSchema().properties.resources.properties.request_policy.properties.sms
        .properties;
    const clocks: string[] = [];
    for (let minute = 0; minute < 1440; minute += 15) {
      clocks.push(
        `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`,
      );
    }
    clocks.push("10:01", "17:59", "21:01");
    for (const clock of clocks) {
      const startOk = parse({ quietHoursStart: clock }).issues.length === 0;
      const endOk = parse({ quietHoursEnd: clock }).issues.length === 0;
      for (const pattern of [
        profileSms.quietHoursStart.pattern,
        configSms.quiet_hours_start.pattern,
        runtimeSms.quiet_hours_start.pattern,
      ]) {
        expect(new RegExp(pattern).test(clock), `start ${clock}`).toBe(startOk);
      }
      for (const pattern of [
        profileSms.quietHoursEnd.pattern,
        configSms.quiet_hours_end.pattern,
        runtimeSms.quiet_hours_end.pattern,
      ]) {
        expect(new RegExp(pattern).test(clock), `end ${clock}`).toBe(endOk);
      }
    }
  });
});

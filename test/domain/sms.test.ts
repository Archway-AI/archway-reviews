import { createHmac } from "node:crypto";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  decideSmsEligibility,
  normalizePhoneE164,
  parseSmsKeyword,
  phoneHmac,
  quietHoursDecision,
  quietHoursDecisionAcross,
  recipientTimeZones,
  verifyTwilioSignature,
  type E164Phone,
  type QuietHours,
  type SmsEligibilityFacts,
} from "../../src/domain/sms.ts";

const NY = {
  quietHoursStart: "21:00",
  quietHoursEnd: "09:00",
  timeZone: "America/New_York",
} as const;

function phone(raw: string): E164Phone {
  const parsed = normalizePhoneE164(raw);
  if (!parsed) throw new Error(`not a phone: ${raw}`);
  return parsed;
}

/** Walks minute by minute until the decision allows a send: the oracle for `resumeAt`. */
function firstAllowedMinute(from: Date, hours: Parameters<typeof quietHoursDecision>[1]): Date {
  let at = Math.floor(from.getTime() / 60_000) * 60_000;
  for (let i = 0; i < 3000; i++, at += 60_000) {
    if (quietHoursDecision(new Date(at), hours).allowed) return new Date(at);
  }
  throw new Error("never allowed");
}

describe("normalizePhoneE164", () => {
  it.each([
    ["+1 (555) 123-4567", "+15551234567"],
    ["+44 20 7946 0958", "+442079460958"],
    ["0044 20 7946 0958", "+442079460958"],
    ["1-555-123-4567", "+15551234567"],
    ["1.555.123.4567", "+15551234567"],
    ["  +15551234567  ", "+15551234567"],
  ])("accepts %s", (raw, expected) => {
    expect(normalizePhoneE164(raw)).toBe(expected);
  });

  it.each([
    "555-123-4567",
    "07946 0958",
    "+0 555 123 4567",
    "+1234",
    "+1234567890123456",
    "",
    "call me",
    "+1 555 123 4567 ext 9",
    "1".repeat(80),
  ])("refuses %j without guessing a country", (raw) => {
    expect(normalizePhoneE164(raw)).toBeNull();
  });
});

describe("phoneHmac", () => {
  const tenantA = "6f1c0b8e-6a3b-4f5e-9d61-2f3b5b7c9a10";
  const tenantB = "0b6c5a4d-2e1f-4a3b-8c7d-9e0f1a2b3c4d";

  it("is stable, hex, and depends on the tenant and the secret", () => {
    const first = phoneHmac("secret-one", tenantA, phone("+15551234567"));
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(phoneHmac("secret-one", tenantA, phone("+1 555 123 4567"))).toBe(first);
    expect(phoneHmac("secret-one", tenantA.toUpperCase(), phone("+15551234567"))).toBe(first);
    expect(phoneHmac("secret-one", tenantB, phone("+15551234567"))).not.toBe(first);
    expect(phoneHmac("secret-two", tenantA, phone("+15551234567"))).not.toBe(first);
    expect(phoneHmac("secret-one", tenantA, phone("+15551234568"))).not.toBe(first);
  });

  it("matches HMAC(HMAC(secret, 'reviews.sms:' + tenant), phone)", () => {
    const key = createHmac("sha256", "s").update(`reviews.sms:${tenantA}`).digest();
    expect(phoneHmac("s", tenantA, phone("+15551234567"))).toBe(
      createHmac("sha256", key).update("+15551234567").digest("hex"),
    );
  });
});

describe("quietHoursDecision", () => {
  it.each([
    ["2026-07-15T00:59:00Z", false, "20:59 EDT is open"],
    ["2026-07-15T01:00:00Z", true, "21:00 EDT is quiet"],
    ["2026-07-15T12:59:00Z", true, "08:59 EDT is quiet"],
    ["2026-07-15T13:00:00Z", false, "09:00 EDT is open"],
  ])("%s quiet=%s (%s)", (iso, quiet) => {
    expect(quietHoursDecision(new Date(iso), NY).allowed).toBe(!quiet);
  });

  it("resumes at 09:00 local on an ordinary night", () => {
    const decision = quietHoursDecision(new Date("2026-07-15T02:00:30Z"), NY);
    expect(decision).toEqual({ allowed: false, resumeAt: new Date("2026-07-15T13:00:00Z") });
  });

  it("resumes a minute later at 08:59 local", () => {
    expect(quietHoursDecision(new Date("2026-07-15T12:59:00Z"), NY)).toEqual({
      allowed: false,
      resumeAt: new Date("2026-07-15T13:00:00Z"),
    });
  });

  it.each([
    // Spring forward: 2026-03-08 02:00 EST becomes 03:00 EDT, so the night is 10 hours long.
    ["2026-03-08T02:00:00Z", "2026-03-08T13:00:00Z"],
    ["2026-03-08T06:30:00Z", "2026-03-08T13:00:00Z"],
    ["2026-03-08T07:30:00Z", "2026-03-08T13:00:00Z"],
    // Fall back: 2026-11-01 02:00 EDT becomes 01:00 EST, so the night is 13 hours long.
    ["2026-11-01T01:00:00Z", "2026-11-01T14:00:00Z"],
    ["2026-11-01T05:30:00Z", "2026-11-01T14:00:00Z"],
    ["2026-11-01T06:30:00Z", "2026-11-01T14:00:00Z"],
  ])("across a DST change, %s resumes at the first 09:00 local, %s", (iso, expected) => {
    const now = new Date(iso);
    const decision = quietHoursDecision(now, NY);
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.resumeAt.toISOString()).toBe(new Date(expected).toISOString());
    expect(decision.resumeAt).toEqual(firstAllowedMinute(now, NY));
    expect(quietHoursDecision(decision.resumeAt, NY).allowed).toBe(true);
    expect(quietHoursDecision(new Date(decision.resumeAt.getTime() - 60_000), NY).allowed).toBe(
      false,
    );
  });

  it("agrees with the minute-by-minute oracle for every half hour of a DST week", () => {
    for (const startIso of ["2026-03-06T00:00:00Z", "2026-10-30T00:00:00Z"]) {
      const start = Date.parse(startIso);
      for (let at = start; at < start + 4 * 86_400_000; at += 30 * 60_000) {
        const decision = quietHoursDecision(new Date(at), NY);
        if (!decision.allowed) {
          expect(decision.resumeAt).toEqual(firstAllowedMinute(new Date(at), NY));
        }
      }
    }
  });

  it("reads an invalid zone as UTC", () => {
    const hours = { ...NY, timeZone: "Not/AZone" };
    expect(quietHoursDecision(new Date("2026-07-15T20:59:00Z"), hours).allowed).toBe(true);
    expect(quietHoursDecision(new Date("2026-07-15T21:00:00Z"), hours)).toEqual({
      allowed: false,
      resumeAt: new Date("2026-07-16T09:00:00Z"),
    });
  });
});

const US_ZONES = [
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Phoenix",
  "America/Los_Angeles",
  "America/Anchorage",
  "Pacific/Honolulu",
];

describe("recipientTimeZones", () => {
  it("gives every US zone for a +1 number and none for other countries", () => {
    expect(recipientTimeZones(phone("+15551234567"))).toEqual(US_ZONES);
    expect(recipientTimeZones(phone("+442079460958"))).toEqual([]);
    expect(recipientTimeZones(phone("+12345678"))).toEqual(US_ZONES);
  });
});

/** The oracle for `quietHoursDecisionAcross`: the store zone and every extra zone are open. */
function allowedEverywhere(at: Date, hours: QuietHours, zones: readonly string[]): boolean {
  return [hours.timeZone, ...zones].every(
    (timeZone) => quietHoursDecision(at, { ...hours, timeZone }).allowed,
  );
}

describe("quietHoursDecisionAcross", () => {
  it("holds a text until 09:00 in Honolulu when the store is in New York", () => {
    // 09:30 in New York, 04:30 in Honolulu.
    const now = new Date("2027-01-12T14:30:00Z");
    expect(quietHoursDecision(now, NY).allowed).toBe(true);
    expect(quietHoursDecisionAcross(now, NY, US_ZONES)).toEqual({
      allowed: false,
      resumeAt: new Date("2027-01-12T19:00:00Z"),
    });
    // 20:59 in New York is still open everywhere; 21:00 in New York is not.
    expect(quietHoursDecisionAcross(new Date("2027-01-13T01:59:00Z"), NY, US_ZONES)).toEqual({
      allowed: true,
    });
    expect(quietHoursDecisionAcross(new Date("2027-01-13T02:00:00Z"), NY, US_ZONES)).toEqual({
      allowed: false,
      resumeAt: new Date("2027-01-13T19:00:00Z"),
    });
  });

  it("is the store-zone decision when the number has no known zones", () => {
    for (const iso of ["2026-07-15T02:00:30Z", "2026-07-15T13:00:00Z", "2026-11-01T05:30:00Z"]) {
      expect(quietHoursDecisionAcross(new Date(iso), NY, [])).toEqual(
        quietHoursDecision(new Date(iso), NY),
      );
    }
  });

  it("refuses to pick a time when the zones share no allowed window", () => {
    const hours = { quietHoursStart: "18:00", quietHoursEnd: "10:00", timeZone: "Europe/London" };
    // London allows 10:00-18:00 UTC in January; Honolulu allows 20:00-04:00 UTC.
    expect(quietHoursDecisionAcross(new Date("2027-01-12T12:00:00Z"), hours, US_ZONES)).toEqual({
      allowed: false,
      resumeAt: null,
    });
  });

  // The narrowest settings the parser accepts leave 8 allowed hours per zone. The US zones span at
  // most 6 hours, so at least 2 hours a day are allowed in all of them and the search always ends.
  const EXTREMES = [
    ["18:00", "08:00"],
    ["18:00", "10:00"],
    ["21:00", "08:00"],
    ["21:00", "10:00"],
  ] as const;
  // A winter week, a summer week, and both DST changes.
  const DAYS = ["2027-01-12", "2027-07-13", "2027-03-14", "2027-11-07"];
  const SLOT_MS = 15 * 60_000;

  it.each(EXTREMES)(
    "with quiet hours %s-%s, every US zone shares at least 2 hours a day",
    (quietHoursStart, quietHoursEnd) => {
      const hours = { quietHoursStart, quietHoursEnd, timeZone: "America/New_York" };
      for (const day of DAYS) {
        const start = Date.parse(`${day}T00:00:00Z`);
        let open = 0;
        for (let at = start; at < start + 86_400_000; at += SLOT_MS) {
          if (allowedEverywhere(new Date(at), hours, US_ZONES)) open++;
        }
        expect(open * SLOT_MS, day).toBeGreaterThanOrEqual(2 * 3_600_000);
      }
    },
  );

  it.each(EXTREMES)(
    "with quiet hours %s-%s, always finds the first instant allowed in every US zone",
    (quietHoursStart, quietHoursEnd) => {
      // The store zone is one of the US zones, so New York stands for all of them.
      const hours = { quietHoursStart, quietHoursEnd, timeZone: "America/New_York" };
      for (const day of DAYS) {
        const start = Date.parse(`${day}T00:00:00Z`);
        for (let at = start; at < start + 86_400_000; at += SLOT_MS) {
          const now = new Date(at);
          const decision = quietHoursDecisionAcross(now, hours, US_ZONES);
          if (decision.allowed) {
            expect(allowedEverywhere(now, hours, US_ZONES)).toBe(true);
            continue;
          }
          expect(decision.resumeAt).not.toBeNull();
          const resumeAt = decision.resumeAt!;
          expect(resumeAt.getTime() - at).toBeLessThan(86_400_000);
          expect(allowedEverywhere(resumeAt, hours, US_ZONES)).toBe(true);
          const before = new Date(resumeAt.getTime() - 60_000);
          expect(before < now || !allowedEverywhere(before, hours, US_ZONES)).toBe(true);
        }
      }
    },
  );
});

describe("parseSmsKeyword", () => {
  it.each([
    ["STOP", "opt_out"],
    ["stop", "opt_out"],
    ["Stop.", "opt_out"],
    ["please stop texting me", "opt_out"],
    ["UNSUBSCRIBE", "opt_out"],
    ["stopall", "opt_out"],
    ["Cancel!", "opt_out"],
    ["end", "opt_out"],
    ["quit", "opt_out"],
    ["revoke", "opt_out"],
    ["optout", "opt_out"],
    ["opt out", "opt_out"],
    ["Opt-Out", "opt_out"],
    ["yes stop", "opt_out"],
    ["START", "opt_in"],
    ["unstop", "opt_in"],
    ["Yes!", "opt_in"],
    ["help", "help"],
    ["INFO?", "help"],
    ["thanks, loved it", null],
    ["yes please", null],
    ["", null],
  ])("%j is %s", (body, expected) => {
    expect(parseSmsKeyword(body)).toBe(expected);
  });
});

describe("verifyTwilioSignature", () => {
  // Computed outside this code with Python's hmac module (OpenSSL backed):
  // base64(HMAC-SHA1(token, url + "Body" + "STOP" + "From" + "+15551234567" + ...)).
  const vector = {
    authToken: "test_auth_token_not_a_real_one",
    url: "https://reviews.example.com/v1/webhooks/sms/twilio?t=pk_vector",
    params: {
      To: "+15557654321",
      OptOutType: "STOP",
      From: "+15551234567",
      MessageSid: "SM0123456789abcdef",
      Body: "STOP",
    },
    signature: "soauKbQdCm0yPHUvgwKu0rD1zvo=",
  };

  it("accepts the independently computed vector", () => {
    expect(verifyTwilioSignature(vector)).toBe(true);
  });

  it.each([
    ["a different token", { authToken: "another_token_value" }],
    ["a different url", { url: `${vector.url}x` }],
    ["a changed param", { params: { ...vector.params, Body: "START" } }],
    ["an extra param", { params: { ...vector.params, Extra: "1" } }],
    ["a different signature", { signature: "AAAAAAAAAAAAAAAAAAAAAAAAAAA=" }],
    ["a truncated signature", { signature: "soauKbQdCm0yPHUvgwKu0rD1" }],
    ["a malformed signature", { signature: "not base64!" }],
    ["an empty signature", { signature: "" }],
    ["an empty token", { authToken: "" }],
  ])("refuses %s", (_label, change) => {
    expect(verifyTwilioSignature({ ...vector, ...change })).toBe(false);
  });
});

describe("decideSmsEligibility", () => {
  const ok: SmsEligibilityFacts = {
    step: "first",
    tenantInstalled: true,
    testOrder: false,
    orderClosed: false,
    policyEnabled: true,
    smsEnabled: true,
    providerMatches: true,
    hasPhone: true,
    hasSmsConsent: true,
    eligibleItemCount: 1,
    phoneSuppressed: false,
    alreadyReviewed: false,
    recentSmsToPhone: false,
    firstSmsSent: false,
    firstRequestSubmitted: false,
  };

  it("sends only when every fact passes", () => {
    expect(decideSmsEligibility(ok)).toEqual({ send: true });
    expect(
      decideSmsEligibility({ ...ok, step: "reminder", firstSmsSent: true, recentSmsToPhone: true }),
    ).toEqual({ send: true });
  });

  it.each([
    [{ tenantInstalled: false }, "uninstalled"],
    [{ testOrder: true }, "test_order"],
    [{ orderClosed: true }, "order_closed"],
    [{ policyEnabled: false }, "paused"],
    [{ smsEnabled: false }, "paused"],
    [{ providerMatches: false }, "provider_mismatch"],
    [{ hasPhone: false }, "no_phone"],
    [{ hasSmsConsent: false }, "no_sms_consent"],
    [{ eligibleItemCount: 0 }, "product_excluded"],
    [{ phoneSuppressed: true }, "suppressed"],
    [{ alreadyReviewed: true }, "already_reviewed"],
    [{ recentSmsToPhone: true }, "recent_request"],
    [{ step: "reminder" as const }, "first_not_sent"],
    [
      { step: "reminder" as const, firstSmsSent: true, firstRequestSubmitted: true },
      "already_reviewed",
    ],
  ])("%o skips with %s", (change, reason) => {
    expect(decideSmsEligibility({ ...ok, ...change })).toEqual({ send: false, reason });
  });

  it("reads no rating, sentiment or review content", () => {
    expectTypeOf<keyof SmsEligibilityFacts>().toEqualTypeOf<
      | "step"
      | "tenantInstalled"
      | "testOrder"
      | "orderClosed"
      | "policyEnabled"
      | "smsEnabled"
      | "providerMatches"
      | "hasPhone"
      | "hasSmsConsent"
      | "eligibleItemCount"
      | "phoneSuppressed"
      | "alreadyReviewed"
      | "recentSmsToPhone"
      | "firstSmsSent"
      | "firstRequestSubmitted"
    >();
    const keys = Object.keys(ok).join(" ").toLowerCase();
    for (const banned of ["rating", "star", "sentiment", "score", "body", "content", "title"]) {
      expect(keys).not.toContain(banned);
    }
  });
});

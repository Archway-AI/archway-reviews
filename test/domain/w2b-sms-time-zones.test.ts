import { describe, expect, it } from "vitest";
import {
  normalizePhoneE164,
  quietHoursDecisionAcross,
  recipientTimeZones,
  type E164Phone,
} from "../../src/domain/sms.ts";

const STORE = "America/New_York";

function phone(raw: string): E164Phone {
  const parsed = normalizePhoneE164(raw);
  if (!parsed) throw new Error(`not a phone: ${raw}`);
  return parsed;
}

describe("recipientTimeZones for +1 territories and Atlantic Canada", () => {
  it.each([
    ["+17875551234", "America/Puerto_Rico"],
    ["+19395551234", "America/Puerto_Rico"],
    ["+13405551234", "America/St_Thomas"],
    ["+16715551234", "Pacific/Guam"],
    ["+16705551234", "Pacific/Saipan"],
    ["+16845551234", "Pacific/Pago_Pago"],
    ["+19025551234", "America/Halifax"],
    ["+17825551234", "America/Halifax"],
    ["+15065551234", "America/Moncton"],
    ["+14285551234", "America/Moncton"],
    ["+17095551234", "America/St_Johns"],
    ["+18795551234", "America/St_Johns"],
  ])("%s is in %s alone", (raw, zone) => {
    expect(recipientTimeZones(phone(raw), STORE)).toEqual([zone]);
  });

  it("keeps the store zone and the US zones for a mainland area code", () => {
    expect(recipientTimeZones(phone("+12125551234"), STORE)).toEqual([
      STORE,
      "America/New_York",
      "America/Chicago",
      "America/Denver",
      "America/Phoenix",
      "America/Los_Angeles",
      "America/Anchorage",
      "Pacific/Honolulu",
    ]);
  });
});

describe("recipientTimeZones by country code", () => {
  it.each([
    ["+442079460958", ["Europe/London"]],
    ["+61291234567", ["Australia/Sydney", "Australia/Perth"]],
    ["+33142685300", ["Europe/Paris"]],
    ["+4930123456", ["Europe/Berlin"]],
    ["+81312345678", ["Asia/Tokyo"]],
    ["+35312345678", ["Europe/Dublin"]],
    ["+31201234567", ["Europe/Amsterdam"]],
    ["+34912345678", ["Europe/Madrid", "Atlantic/Canary"]],
    ["+390612345678", ["Europe/Rome"]],
    ["+46812345678", ["Europe/Stockholm"]],
    ["+4721234567", ["Europe/Oslo"]],
    ["+4533123456", ["Europe/Copenhagen"]],
    ["+41441234567", ["Europe/Zurich"]],
    ["+4311234567", ["Europe/Vienna"]],
    ["+3221234567", ["Europe/Brussels"]],
    ["+351211234567", ["Europe/Lisbon", "Atlantic/Azores"]],
    ["+48221234567", ["Europe/Warsaw"]],
    ["+6491234567", ["Pacific/Auckland"]],
    ["+6561234567", ["Asia/Singapore"]],
    ["+85221234567", ["Asia/Hong_Kong"]],
    ["+911123456789", ["Asia/Kolkata"]],
    ["+8221234567", ["Asia/Seoul"]],
    ["+5511912345678", ["America/Noronha", "America/Rio_Branco"]],
    ["+525512345678", ["America/Cancun", "America/Tijuana"]],
    ["+27211234567", ["Africa/Johannesburg"]],
    ["+97141234567", ["Asia/Dubai"]],
  ])("%s is in %j and ignores the store zone", (raw, zones) => {
    expect(recipientTimeZones(phone(raw), STORE)).toEqual(zones);
  });

  it("matches the longest country code, so +353 is Ireland and not a +35x guess", () => {
    expect(recipientTimeZones(phone("+353861234567"), STORE)).toEqual(["Europe/Dublin"]);
    expect(recipientTimeZones(phone("+3512345678"), STORE)).toEqual([
      "Europe/Lisbon",
      "Atlantic/Azores",
    ]);
  });

  it.each(["+79161234567", "+8613812345678", "+2348031234567"])(
    "falls back to the store zone for an unknown country code (%s)",
    (raw) => {
      expect(recipientTimeZones(phone(raw), "Europe/Paris")).toEqual(["Europe/Paris"]);
    },
  );

  it("every listed zone is a zone the runtime knows", () => {
    for (const raw of ["+44", "+61", "+34", "+351", "+55", "+52", "+971", "+852"]) {
      for (const zone of recipientTimeZones(phone(`${raw}12345678`), STORE)) {
        expect(
          new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone,
        ).toBe(zone);
      }
    }
  });
});

const HOURS = { quietHoursStart: "21:00", quietHoursEnd: "09:00" } as const;

function decide(raw: string, iso: string) {
  const [timeZone, ...others] = recipientTimeZones(phone(raw), STORE);
  return quietHoursDecisionAcross(new Date(iso), { ...HOURS, timeZone }, others);
}

describe("quiet hours in the recipient's country", () => {
  it.each([
    // London in winter is UTC+0; in summer it is UTC+1.
    ["+442079460958", "2027-01-12T08:59:00Z", "2027-01-12T09:00:00Z"],
    ["+442079460958", "2027-01-12T09:00:00Z", null],
    ["+442079460958", "2027-07-13T07:59:00Z", "2027-07-13T08:00:00Z"],
    ["+442079460958", "2027-07-13T08:00:00Z", null],
    ["+442079460958", "2027-07-13T20:00:00Z", "2027-07-14T08:00:00Z"],
    // 10:00 in Tokyo is 01:00 UTC; New York would still be quiet then.
    ["+81312345678", "2027-01-12T01:00:00Z", null],
    // 10:00 in Sydney is 07:00 in Perth in January, so the text waits for Perth.
    ["+61291234567", "2027-01-11T23:00:00Z", "2027-01-12T01:00:00Z"],
  ])("%s at %s resumes at %s", (raw, iso, resume) => {
    expect(decide(raw, iso)).toEqual(
      resume === null ? { allowed: true } : { allowed: false, resumeAt: new Date(resume) },
    );
  });

  it("follows the London clock across the spring-forward night", () => {
    // 2027-03-28: 01:00 GMT becomes 02:00 BST. 08:30 UTC on that day is 09:30 BST.
    expect(decide("+442079460958", "2027-03-28T07:59:00Z")).toEqual({
      allowed: false,
      resumeAt: new Date("2027-03-28T08:00:00Z"),
    });
    expect(decide("+442079460958", "2027-03-28T08:00:00Z")).toEqual({ allowed: true });
    // The night before is still GMT: 21:00 local is 21:00 UTC.
    expect(decide("+442079460958", "2027-03-27T20:59:00Z")).toEqual({ allowed: true });
    expect(decide("+442079460958", "2027-03-27T21:00:00Z")).toEqual({
      allowed: false,
      resumeAt: new Date("2027-03-28T08:00:00Z"),
    });
  });

  it("follows the London clock across the fall-back night", () => {
    // 2027-10-31: 02:00 BST becomes 01:00 GMT, so 09:00 local is 09:00 UTC.
    expect(decide("+442079460958", "2027-10-30T19:59:00Z")).toEqual({ allowed: true });
    expect(decide("+442079460958", "2027-10-30T20:00:00Z")).toEqual({
      allowed: false,
      resumeAt: new Date("2027-10-31T09:00:00Z"),
    });
  });
});

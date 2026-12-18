import { describe, expect, it } from "vitest";
import { runScreening } from "../../src/domain/screening.ts";

const on = { profanity: true, personal_info: true, spam_links: true, duplicate: true };
const base = { title: "Nice", body: "Works well for my tea.", authorName: "Sam" };

describe("screening checks", () => {
  it("passes a plain review", () => {
    expect(runScreening(base, on, { duplicate: false })).toEqual([]);
  });

  it("counts digits rather than separators when flagging phones", () => {
    const spaced = { ...base, body: `1${".".repeat(100_000)}2` };
    const phone = { ...base, body: "12 34-56.78" };
    expect(runScreening(spaced, on, { duplicate: false })).toEqual([]);
    expect(runScreening(phone, on, { duplicate: false })).toEqual([
      { check: "personal_info", span: "12 34-56.78" },
    ]);
  });

  it("flags another person's email address or phone number, with the span", () => {
    const flags = runScreening(
      { ...base, body: "Ask Jo at jo.smith@example.com or +1 (415) 555-0100 for one." },
      on,
      { duplicate: false },
    );
    expect(flags.map((f) => [f.check, f.span])).toEqual([
      ["personal_info", "jo.smith@example.com"],
      ["personal_info", "+1 (415) 555-0100"],
    ]);
  });

  it("scans a long hostile body for email addresses in linear time", () => {
    for (const body of ["a".repeat(100_000), "a.".repeat(50_000), "a@".repeat(50_000)]) {
      const started = performance.now();
      expect(runScreening({ ...base, body }, on, { duplicate: false })).toEqual([]);
      expect(performance.now() - started).toBeLessThan(1_000);
    }
    const flags = runScreening(
      { ...base, body: `${"x".repeat(200)}@example.com wrote to me` },
      on,
      { duplicate: false },
    );
    expect(flags.map((f) => f.check)).toEqual(["personal_info"]);
  });

  it("flags links, profanity and a duplicate", () => {
    const flags = runScreening(
      { ...base, body: "this is shit, see https://deals.example/x or www.more.example" },
      on,
      { duplicate: true },
    );
    expect(flags.map((f) => f.check).toSorted()).toEqual([
      "duplicate",
      "profanity",
      "spam_links",
      "spam_links",
    ]);
  });

  it("does not run a check the policy turned off", () => {
    const off = { ...on, spam_links: false, profanity: false };
    expect(
      runScreening({ ...base, body: "shit https://x.example" }, off, { duplicate: false }),
    ).toEqual([]);
  });
});

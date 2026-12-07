import { describe, expect, it } from "vitest";
import { runScreening } from "../../src/domain/screening.ts";

const on = { profanity: true, personal_info: true, spam_links: true, duplicate: true };
const base = { title: "Nice", body: "Works well for my tea.", authorName: "Sam" };

describe("screening checks", () => {
  it("passes a plain review", () => {
    expect(runScreening(base, on, { duplicate: false })).toEqual([]);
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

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

  it.each([
    "Order #12345678 arrived fast.",
    "SKU 1234567890 is the one I bought.",
    "Item 98765432.",
  ])("does not flag an order or SKU number as a phone: %s", (body) => {
    expect(runScreening({ ...base, body }, on, { duplicate: false })).toEqual([]);
  });

  it.each([
    "Bought on 2024-01-15 and it still works.",
    "Delivered 2024-01-15 10:30, used 2024-01-16.",
    "I ordered sizes 32 34 36 to compare.",
    "Fits a 12 14 16 frame.",
  ])("does not flag a date or a list of sizes as a phone: %s", (body) => {
    expect(runScreening({ ...base, body }, on, { duplicate: false })).toEqual([]);
  });

  it.each(["5551234567", "(555) 123-4567", "+1 (555) 123-4567"])(
    "flags %s as a phone number",
    (phone) => {
      const flags = runScreening({ ...base, body: `Text ${phone} please.` }, on, {
        duplicate: false,
      });
      expect(flags).toMatchObject([{ check: "personal_info", span: phone }]);
    },
  );

  it("needs at least seven digits for a phone number", () => {
    expect(
      runScreening({ ...base, body: "Rated +1........2 by a friend, 1 2 3 and 4-5-6." }, on, {
        duplicate: false,
      }),
    ).toEqual([]);
  });

  it.each(["(555) 123-4567", "555-123-4567", "+1 555 123 4567"])(
    "still flags the formatted phone number %s",
    (phone) => {
      const flags = runScreening({ ...base, body: `Call me on ${phone} now.` }, on, {
        duplicate: false,
      });
      expect(flags.map((f) => f.check)).toEqual(["personal_info"]);
      expect(flags[0]?.span).toContain("555");
    },
  );

  it("flags a tenant's custom words, whole word and any case, next to the built-in list", () => {
    const flags = runScreening({ ...base, body: "This FRAK thing is a frakking shit." }, on, {
      duplicate: false,
      customProfanityWords: ["frak", "Gorram"],
    });
    expect(flags.map((f) => [f.check, f.span])).toEqual([
      ["profanity", "shit"],
      ["profanity", "FRAK"],
    ]);
    expect(
      runScreening({ ...base, body: "A gorram fine mug." }, on, {
        duplicate: false,
        customProfanityWords: ["frak", "Gorram"],
      }).map((f) => f.span),
    ).toEqual(["gorram"]);
    expect(runScreening({ ...base, body: "A frak." }, on, { duplicate: false })).toEqual([]);
    expect(
      runScreening(
        { ...base, body: "a.b (c) frak" },
        { ...on, profanity: false },
        {
          duplicate: false,
          customProfanityWords: ["frak", "a.b (c"],
        },
      ),
    ).toEqual([]);
  });

  it("escapes regex characters in custom words", () => {
    const flags = runScreening({ ...base, body: "what the f*ck" }, on, {
      duplicate: false,
      customProfanityWords: ["f*ck", "(["],
    });
    expect(flags.map((f) => f.span)).toEqual(["f*ck"]);
  });
});

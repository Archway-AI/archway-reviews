// §5.2: closed rejection reasons, each with the evidence it needs.
import { describe, expect, it } from "vitest";
import {
  checkEvidence,
  feedEventForRemoval,
  REJECTION_REASONS,
  type EvidenceContext,
} from "../../src/domain/reasons.ts";

const ctx: EvidenceContext = {
  text: "Great mug but call me on 555 0100 or visit www.deals.example now",
  flags: [
    { id: "f-personal", check: "personal_info", status: "open" },
    { id: "f-spam", check: "spam_links", status: "upheld" },
    { id: "f-profanity", check: "profanity", status: "cleared" },
  ],
};

describe("closed reasons (§5.2)", () => {
  it("has exactly the seven reasons, numbered 1 to 7, and no 'illegal' or 'clearly false'", () => {
    expect([...REJECTION_REASONS]).toEqual([
      "personal_info",
      "abusive_or_obscene",
      "unrelated",
      "spam_or_advertising",
      "fake",
      "confidential",
      "discriminatory",
    ]);
  });

  it("accepts a flag of the matching check, or a quoted span that is in the review", () => {
    expect(checkEvidence("personal_info", { kind: "flag", flagId: "f-personal" }, ctx).ok).toBe(
      true,
    );
    expect(checkEvidence("personal_info", { kind: "span", quote: "555 0100" }, ctx).ok).toBe(true);
    expect(checkEvidence("unrelated", { kind: "span", quote: "visit www.deals" }, ctx).ok).toBe(
      true,
    );
  });

  it("refuses a quote that is not in the review, an empty quote and a missing item", () => {
    expect(checkEvidence("unrelated", { kind: "span", quote: "not there" }, ctx)).toEqual({
      ok: false,
      error: "quote_not_in_review",
    });
    expect(checkEvidence("unrelated", { kind: "span", quote: "  " }, ctx)).toEqual({
      ok: false,
      error: "quote_not_in_review",
    });
    expect(checkEvidence("personal_info", { kind: "flag", flagId: "nope" }, ctx)).toEqual({
      ok: false,
      error: "flag_not_found",
    });
  });

  it("refuses a flag of the wrong check or one a person already cleared", () => {
    expect(checkEvidence("personal_info", { kind: "flag", flagId: "f-spam" }, ctx)).toEqual({
      ok: false,
      error: "flag_check_mismatch",
    });
    expect(
      checkEvidence("abusive_or_obscene", { kind: "flag", flagId: "f-profanity" }, ctx),
    ).toEqual({ ok: false, error: "flag_cleared" });
  });

  it("asks for the kind of evidence each reason allows", () => {
    // 4 spam_or_advertising: a flag or a quoted span (bare domains and handles have no link flag).
    // 3, 6, 7: a quoted span only.
    expect(checkEvidence("spam_or_advertising", { kind: "span", quote: "www.deals" }, ctx)).toEqual(
      { ok: true },
    );
    expect(
      checkEvidence("spam_or_advertising", { kind: "span", quote: "not in the review" }, ctx),
    ).toEqual({ ok: false, error: "quote_not_in_review" });
    expect(checkEvidence("spam_or_advertising", { kind: "flag", flagId: "f-spam" }, ctx).ok).toBe(
      true,
    );
    for (const reason of ["unrelated", "confidential", "discriminatory"] as const) {
      expect(checkEvidence(reason, { kind: "flag", flagId: "f-spam" }, ctx)).toEqual({
        ok: false,
        error: "evidence_kind_not_allowed",
      });
    }
  });

  it("takes a screening flag or a written note of 20 characters for 'fake'", () => {
    expect(checkEvidence("fake", { kind: "flag", flagId: "f-spam" }, ctx).ok).toBe(true);
    expect(checkEvidence("fake", { kind: "note", text: "x".repeat(20) }, ctx).ok).toBe(true);
    expect(checkEvidence("fake", { kind: "note", text: "x".repeat(19) }, ctx)).toEqual({
      ok: false,
      error: "note_too_short",
    });
    expect(checkEvidence("fake", { kind: "span", quote: "555 0100" }, ctx)).toEqual({
      ok: false,
      error: "evidence_kind_not_allowed",
    });
  });

  it("maps each reason to its feed event (§2.3 machine 3)", () => {
    expect(feedEventForRemoval("unrelated")).toBe("remove_as_spam");
    expect(feedEventForRemoval("spam_or_advertising")).toBe("remove_as_spam");
    expect(feedEventForRemoval("fake")).toBe("remove_as_spam");
    for (const reason of [
      "personal_info",
      "abusive_or_obscene",
      "confidential",
      "discriminatory",
    ] as const) {
      expect(feedEventForRemoval(reason)).toBe("remove_withdrawn");
    }
  });
});

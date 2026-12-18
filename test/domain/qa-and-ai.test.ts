import { describe, expect, it } from "vitest";
import {
  redactPiiForAi,
  safeText,
  validateAiDraftReply,
  validateBalancedAiSummary,
} from "../../src/domain/qa-and-ai.ts";

const distribution = { sourceReviewCount: 3, criticalCount: 1, positiveCount: 2 };
const summary = {
  summaryText: "Most buyers like the shape, but one found the handle too small.",
  positiveThemes: ["Good shape"],
  criticalThemes: ["Small handle"],
  modelId: "model-20261215",
};

describe("AI content checks", () => {
  it.each([
    ["h\u200bttps://example.org", "url_not_allowed"],
    ["ＷＷＷ．example.org", "url_not_allowed"],
    ["[help]\u2060(/support)", "url_not_allowed"],
    ["＜\u200dscript＞", "html_not_allowed"],
    ["sam＠example．org", "email_not_allowed"],
    ["１２３\u200b４５６７", "phone_not_allowed"],
  ])("rejects %s in summaries, themes and drafts", (text, reason) => {
    const failure = { code: "invalid_content", detail: { reason } };
    for (const output of [
      { ...summary, summaryText: `Read more about the product here: ${text}` },
      { ...summary, positiveThemes: [text] },
    ]) {
      expect(() => validateBalancedAiSummary(output, distribution)).toThrowError(
        expect.objectContaining(failure),
      );
    }
    expect(() => validateAiDraftReply(text)).toThrowError(expect.objectContaining(failure));
  });

  it("preserves model dates and multiline replies with ordinary punctuation", () => {
    expect(validateBalancedAiSummary(summary, distribution)).toEqual(summary);
    const draftBody = "Thanks for your feedback.\nWe will take a look.";
    expect(validateAiDraftReply(draftBody)).toMatchObject({
      draftBody,
      requiresHumanApproval: true,
    });
  });

  it("checks email after removing format characters and redacts obfuscated contact details", () => {
    expect(() => safeText("sam＠\u200bexample．org", 1, 100)).toThrow("email_not_allowed");
    expect(redactPiiForAi("Contact １２３\u200b４５６７ or sam＠example．org")).toBe(
      "Contact [redacted] or [redacted]",
    );
  });
});

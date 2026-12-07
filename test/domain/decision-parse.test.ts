// Done-when: "a reject without reason is refused" (the boundary half; the service and the
// database CHECK are tested in test/service/decide.test.ts).
import { describe, expect, it } from "vitest";
import { parseDecisionCommand } from "../../src/domain/decision.ts";

const span = { kind: "span", quote: "a quote" };

describe("parseDecisionCommand", () => {
  it("refuses a reject or unpublish with no reason", () => {
    for (const action of ["reject", "unpublish"]) {
      expect(parseDecisionCommand({ action, evidence: span })).toEqual({
        ok: false,
        error: { code: "reason_required", field: "reason" },
      });
    }
  });

  it("refuses a reason outside the closed set, such as one that names the rating", () => {
    for (const reason of ["low_rating", "illegal", "clearly_false", "", 1, null]) {
      const result = parseDecisionCommand({ action: "reject", reason, evidence: span });
      expect(result.ok, String(reason)).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("reason_unknown");
    }
  });

  it("refuses a reject with no evidence", () => {
    expect(parseDecisionCommand({ action: "reject", reason: "unrelated" })).toEqual({
      ok: false,
      error: { code: "evidence_required", field: "evidence" },
    });
  });

  it("refuses any field it does not know, so a rating or sentiment cannot ride along", () => {
    for (const extra of [{ rating: 1 }, { sentiment: "negative" }, { stars: 2 }]) {
      const result = parseDecisionCommand({ action: "publish", ...extra });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("unknown_field");
    }
  });

  it("parses the four commands", () => {
    expect(parseDecisionCommand({ action: "publish" })).toEqual({
      ok: true,
      value: { action: "publish" },
    });
    expect(parseDecisionCommand({ action: "reject", reason: "unrelated", evidence: span })).toEqual(
      { ok: true, value: { action: "reject", reason: "unrelated", evidence: span } },
    );
    expect(
      parseDecisionCommand({
        action: "unpublish",
        reason: "personal_info",
        evidence: { kind: "flag", flagId: "f1" },
      }).ok,
    ).toBe(true);
    expect(parseDecisionCommand({ action: "revert", decisionId: "d1" })).toEqual({
      ok: true,
      value: { action: "revert", decisionId: "d1" },
    });
  });

  it("refuses non-objects and unknown actions", () => {
    for (const bad of [null, "publish", 3, [], { action: "approve" }, {}]) {
      expect(parseDecisionCommand(bad).ok).toBe(false);
    }
  });
});

// Done-when: "a reject without reason is refused" (the boundary half; the service and the
// database CHECK are tested in test/service/decide.test.ts).
import { describe, expect, it } from "vitest";
import { parseDecisionCommand } from "../../src/domain/decision.ts";

const span = { kind: "span", quote: "a quote" };

const codes = (input: unknown) => {
  const result = parseDecisionCommand(input);
  return result.ok ? "ok" : result.error.code;
};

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

  it("parses the five commands", () => {
    expect(parseDecisionCommand({ action: "publish", revision: 2 })).toEqual({
      ok: true,
      value: { action: "publish", revision: 2 },
    });
    expect(
      parseDecisionCommand({ action: "reject", revision: 1, reason: "unrelated", evidence: span }),
    ).toEqual({
      ok: true,
      value: { action: "reject", revision: 1, reason: "unrelated", evidence: span },
    });
    expect(
      parseDecisionCommand({
        action: "unpublish",
        revision: 1,
        reason: "personal_info",
        evidence: { kind: "flag", flagId: "f1" },
      }).ok,
    ).toBe(true);
    expect(parseDecisionCommand({ action: "revert", decisionId: "d1" })).toEqual({
      ok: true,
      value: { action: "revert", decisionId: "d1" },
    });
    expect(
      parseDecisionCommand({
        action: "change_reason",
        decisionId: "d1",
        reason: "personal_info",
        evidence: span,
      }),
    ).toEqual({
      ok: true,
      value: { action: "change_reason", decisionId: "d1", reason: "personal_info", evidence: span },
    });
  });

  it("requires the revision on publish, reject and unpublish, as a positive whole number", () => {
    for (const revision of [undefined, 0, -3, 1.5, "1", null, Number.NaN]) {
      for (const base of [
        { action: "publish" },
        { action: "reject", reason: "unrelated", evidence: span },
        { action: "unpublish", reason: "unrelated", evidence: span },
      ]) {
        const result = parseDecisionCommand({ ...base, revision });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error.code).toBe("revision_required");
      }
    }
  });

  it("refuses a change of reason with no decision, no reason or no evidence, and any extra field", () => {
    expect(codes({ action: "change_reason", reason: "unrelated", evidence: span })).toBe(
      "decision_id_required",
    );
    expect(codes({ action: "change_reason", decisionId: "d1", evidence: span })).toBe(
      "reason_required",
    );
    expect(codes({ action: "change_reason", decisionId: "d1", reason: "unrelated" })).toBe(
      "evidence_required",
    );
    expect(
      codes({
        action: "change_reason",
        decisionId: "d1",
        reason: "unrelated",
        evidence: span,
        rating: 1,
      }),
    ).toBe("unknown_field");
  });

  it("refuses non-objects and unknown actions", () => {
    for (const bad of [null, "publish", 3, [], { action: "approve" }, {}]) {
      expect(parseDecisionCommand(bad).ok).toBe(false);
    }
  });
});

import { expect, it } from "vitest";
import { assertReplySource, parseReplySource } from "../../src/domain/reply-source.ts";

const decisionId = "52fdc253-698d-4574-b8df-c6ab7b310b29";
const source = { revision: 2, decisionId };

it("accepts only a complete reply source and compares UUIDs independently of case", () => {
  expect(parseReplySource(source)).toEqual(source);
  assertReplySource(source, { ...source, decisionId: decisionId.toUpperCase() });
  for (const invalid of [
    null,
    [source],
    { decisionId },
    { revision: 1 },
    { ...source, decisionId: "sample" },
    { ...source, rating: 3 },
    ...[0, -1, 1.1, 2147483648, "1"].map((revision) => ({ decisionId, revision })),
  ]) {
    expect(() => parseReplySource(invalid)).toThrow(
      expect.objectContaining({ code: "invalid_command" }),
    );
  }
});

it("rejects a different decision on the same revision and a new revision independently", () => {
  for (const actual of [
    { ...source, revision: 3 },
    { ...source, decisionId: "52fdc253-698d-4574-b8df-c6ab7b310b30" },
  ]) {
    expect(() => assertReplySource(source, actual)).toThrow(
      expect.objectContaining({ code: "stale_revision" }),
    );
  }
});

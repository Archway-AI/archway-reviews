import { describe, it, expect } from "vitest";
import { reconcileRatings } from "../../src/domain/migration-reconciliation.ts";
describe("Independent rating checks", () => {
  const product = { scope: "product", id: "one", stars: [0, 2, 0, 2, 0] };
  const group = { scope: "group", id: "one", stars: [1, 0, 2, 0, 1] };
  const store = { scope: "store", id: "shop", stars: [0, 0, 0, 0, 0] };
  it("does not accept equal totals and equal averages with different distributions", () => {
    const report = reconcileRatings(
      [product, group, store],
      [
        { ...product, stars: group.stars },
        { ...group, stars: product.stars },
      ],
    );
    expect(report.matched).toBe(false);
    expect(report.differences).toEqual([
      { subject: "group/one", reason: "rating_delta", byStar: [-1, 2, -2, 2, -1] },
      { subject: "product/one", reason: "rating_delta", byStar: [1, -2, 2, -2, 1] },
      { subject: "store/shop", reason: "missing_in_candidate", byStar: null },
    ]);
  });
  it("matches independent totals in any order", () =>
    expect(reconcileRatings([product, group, store], [group, store, product])).toEqual({
      matched: true,
      subjects: 3,
      differences: [],
    }));
  it("rejects incomplete, duplicate, unrecognized or invalid data", () => {
    for (const input of [
      [],
      [store, store],
      [{ ...store, email: "extra" }],
      [{ ...store, stars: [0, 1] }],
      [{ ...store, stars: [0, 1, 2, 3, -1] }],
    ])
      expect(() => reconcileRatings([store], input)).toThrow();
  });
});

it("orders only discrepancies by the full case-sensitive key and counts matching subjects once", () => {
  const row = (id: string, n = 0) => ({ scope: "product", id, stars: [0, 0, 0, 0, n] });
  const reference = [row("Z"), row("a", Number.MAX_SAFE_INTEGER), row("same")];
  const candidate = [row("same"), row("A"), row("a")];
  const expected = {
    matched: false,
    subjects: 4,
    differences: [
      { subject: "product/A", reason: "only_in_candidate", byStar: null },
      { subject: "product/Z", reason: "missing_in_candidate", byStar: null },
      {
        subject: "product/a",
        reason: "rating_delta",
        byStar: [0, 0, 0, 0, -Number.MAX_SAFE_INTEGER],
      },
    ],
  };
  expect(reconcileRatings(reference, candidate)).toEqual(expected);
  expect(reconcileRatings(reference.toReversed(), candidate.toReversed())).toEqual(expected);
});

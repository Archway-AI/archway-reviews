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

import { describe, it, expect } from "vitest";
import {
  previewRequest,
  requestItems,
  type SampleOrder,
} from "../../src/domain/request-preview.ts";
import { DEFAULT_REQUEST_POLICY } from "../../src/domain/reviews-profile.ts";

describe("Sample request schedule", () => {
  const policy = {
    ...DEFAULT_REQUEST_POLICY,
    enabled: true,
    delayDays: 4,
    fallbackDays: 11,
    maxProductsPerRequest: 2,
    excludedProductIds: ["x"],
    reminders: 2,
    reminderDelayDays: 3,
  };
  const order: SampleOrder = {
    products: ["x", "b", "a", "z"],
    trigger: "fulfilled",
    cancelled: false,
    subscribed: true,
    optedOut: false,
    submittedAfterFirst: false,
  };
  it("uses the configured event delay and filters products before capping the email", () => {
    expect(previewRequest(policy, order)).toEqual({
      products: ["b", "a"],
      days: [11, 14, 17],
      reason: null,
    });
    expect(previewRequest({ ...policy, delayBasis: "fulfilled" }, order).days).toEqual([4, 7, 10]);
    expect(previewRequest(policy, { ...order, trigger: "delivered" }).days).toEqual([4, 7, 10]);
    expect(previewRequest(policy, { ...order, submittedAfterFirst: true }).days).toEqual([11]);
    expect(previewRequest({ ...policy, reminders: 0 }, order).days).toEqual([11]);
  });
  it.each([{ cancelled: true }, { optedOut: true }, { subscribed: false }, { products: ["x"] }])(
    "suppresses this sample %j",
    (changes) => {
      expect(previewRequest(policy, { ...order, ...changes }).days).toEqual([]);
    },
  );
  it("honors paused schedules", () =>
    expect(previewRequest({ ...policy, enabled: false }, order).days).toEqual([]));

  it("counts distinct eligible products when filling the invitation", () => {
    expect(
      previewRequest(policy, { ...order, products: ["x", "b", "b", "x", "a", "z"] }).products,
    ).toEqual(["b", "a"]);
  });

  it.each([2, 100, 10000])("stops reading the %i lines once it fills the invitation", (count) => {
    let reads = 0;
    const lines = Array.from({ length: count }, (_, i) => ({
      line: i,
      get productId() {
        reads++;
        return String(i);
      },
    }));
    expect(requestItems(policy, lines).map((item) => item.line)).toEqual([0, 1]);
    expect(reads).toBeLessThanOrEqual(4);
  });
});

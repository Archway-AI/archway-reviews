import { describe, expect, it } from "vitest";
import {
  createWasmExperimentKernel,
  defaultTsExperimentKernel as reference,
  type WasmConvertKernelBindings,
} from "../../src/domain/experiment-kernel.ts";
import type { ExperimentLiftReport } from "../../src/domain/cro-stats.ts";

// First vector from convert-kernel's framed_hmac_matches_known_vector_at_weight_boundary.
// The middle two inputs collide under unframed concatenation.
const vectors = [
  [
    "fixture",
    "t",
    "e",
    "s",
    82,
    "84f5d765dc866d417ec33f6d0705934c9abe244ea5311fb189b50229b7e3a680",
  ],
  [
    "secret",
    "tenant",
    "experiment",
    "cart",
    57,
    "d55ba56899f4f25b59549ff8dd10c25ca5ca28cdfab7a899312243df0f6ea8f3",
  ],
  [
    "secret",
    "ten",
    "antexperiment",
    "cart",
    97,
    "78ebd5202e6827b4703847da0d174684fb5e60ba3caa7c27cefbbf4308d3403e",
  ],
  [
    "κλειδί",
    "店",
    "α",
    "🛒",
    86,
    "b60080c3f89c58ee616d4bdda5134a3c8f4b4cdee5f78251c2b4cb2687606a7b",
  ],
] as const;

const aggregates = [
  { variantKey: "test", sessions: 100, orders: 50, revenueCents: 6000, revenueSqSumCents: 720000 },
  { variantKey: "base", sessions: 100, orders: 25, revenueCents: 2500, revenueSqSumCents: 250000 },
];
const comparison = {
  completionRateRelative: 1,
  completionRateAbsolute: 0.25,
  rpsRelative: 1.4,
  rpsDeltaCents: 35,
  aovRelative: 0.2,
  aovDeltaCents: 20,
  completionZScore: 3.6514837167011076,
  completionPValue: 0.0002607296558196426,
  rpsZScore: 4.7064514160359545,
  rpsPValue: 0.0000025206602802907027,
  bayesianProbToBeatControl: 0.9999116949799127,
  isStatisticallySignificant: true,
};
const report = {
  experimentId: "exp",
  controlVariantKey: "base",
  variants: [
    {
      variantKey: "base",
      sessions: 100,
      orders: 25,
      revenueCents: 2500,
      completionRate: 0.25,
      revenuePerSessionCents: 25,
      aovCents: 100,
      liftVsControl: null,
    },
    {
      variantKey: "test",
      sessions: 100,
      orders: 50,
      revenueCents: 6000,
      completionRate: 0.5,
      revenuePerSessionCents: 60,
      aovCents: 120,
      liftVsControl: comparison,
    },
  ],
} as const satisfies ExperimentLiftReport;

function unexpected(): never {
  throw new Error("Unexpected binding call");
}

function mockKernel(bindings: Partial<WasmConvertKernelBindings>) {
  return createWasmExperimentKernel({
    bucket_v1: unexpected,
    exposure_hash_v1: unexpected,
    compute_lift_v1: unexpected,
    ...bindings,
  });
}

describe("Checkout experiment kernel parity", () => {
  it.each(vectors)(
    "matches Convert for %s / %s / %s",
    (tenantSecret, tenantId, experimentId, subjectToken, bucket, hash) => {
      const args = [tenantSecret, tenantId, experimentId, subjectToken] as const;
      function respond(json: string, output: string | number) {
        expect(JSON.parse(json)).toEqual({ tenantSecret, tenantId, experimentId, subjectToken });
        return JSON.stringify(output);
      }
      const wasm = mockKernel({
        bucket_v1: (json) => respond(json, bucket),
        exposure_hash_v1: (json) => respond(json, hash),
      });
      for (const kernel of [reference, wasm]) {
        expect(kernel.computeBucket(...args)).toBe(bucket);
        expect(kernel.computeExposureHash(...args)).toBe(hash);
      }
    },
  );

  it("preserves all lift statistics and the explicit control across JSON", () => {
    const wasm = mockKernel({
      compute_lift_v1(json) {
        expect(JSON.parse(json)).toEqual({
          experimentId: "exp",
          controlVariantKey: "base",
          aggregates,
        });
        return JSON.stringify(report);
      },
    });
    expect(reference.computeLift("exp", "base", aggregates)).toStrictEqual(report);
    expect(wasm.computeLift("exp", "base", aggregates)).toStrictEqual(report);
  });

  it("supports inferred controls and null comparisons for sparse data", () => {
    const inputs = [
      ...aggregates,
      { variantKey: "control", sessions: 0, orders: 0, revenueCents: 0, revenueSqSumCents: 0 },
    ];
    const expected = reference.computeLift("exp", null, inputs);
    const wasm = mockKernel({ compute_lift_v1: () => JSON.stringify(expected) });
    expect(wasm.computeLift("exp", null, inputs)).toStrictEqual(expected);
  });

  it.each(["-1", "100", "1.5", '"42"', "{"])("rejects invalid bucket response %s", (response) => {
    expect(() =>
      mockKernel({ bucket_v1: () => response }).computeBucket("fixture", "t", "e", "s"),
    ).toThrow(/WASM/);
  });
  it("rejects malformed hashes and invalid subject inputs", () => {
    const wasm = mockKernel({
      exposure_hash_v1: () => JSON.stringify("g".repeat(64)),
      bucket_v1: () => "82",
    });
    expect(() => wasm.computeExposureHash("fixture", "t", "e", "s")).toThrow(/exposure hash/);
    expect(() => wasm.computeBucket("fixture", "t", "e", "s\0")).toThrow();
  });
  it("accepts lift based on distinct carts even for repeat orders", () => {
    const inputs = aggregates.map((v) => ({
      ...v,
      convertedSessions: v.orders,
      orders: v.orders * 2,
    }));
    const expected = reference.computeLift("exp", "base", inputs);
    const wasm = mockKernel({ compute_lift_v1: () => JSON.stringify(expected) });
    expect(wasm.computeLift("exp", "base", inputs).variants[1]?.completionRate).toBe(0.5);
  });

  it.each([
    "completionRateAbsolute",
    "completionRateRelative",
    "rpsDeltaCents",
    "rpsRelative",
    "aovDeltaCents",
    "aovRelative",
  ] as const)("checks %s against control within tolerance", (field) => {
    function compute(delta: number | null) {
      const liftVsControl = { ...comparison, [field]: delta };
      const response = {
        ...report,
        variants: [report.variants[0], { ...report.variants[1], liftVsControl }],
      };
      return mockKernel({ compute_lift_v1: () => JSON.stringify(response) }).computeLift(
        "exp",
        "base",
        aggregates,
      );
    }
    expect(() => compute(comparison[field] + 1e-10)).not.toThrow();
    expect(() => compute(comparison[field] + 1e-8)).toThrow(/Invalid WASM lift report/);
    expect(() => compute(null)).toThrow(/Invalid WASM lift report/);
  });

  it("rejects malformed, mismatched and incomplete reports", () => {
    for (const response of [
      "{",
      JSON.stringify({ control: { variantKey: "base" }, treatments: [{ variantKey: "test" }] }),
      JSON.stringify({ ...report, experimentId: "other" }),
      JSON.stringify({
        ...report,
        variants: [report.variants[0], { ...report.variants[1], completionRate: 0.4 }],
      }),
      JSON.stringify({ ...report, variants: [] }),
      ...[
        null,
        {},
        { ...comparison, isStatisticallySignificant: false },
        { ...comparison, completionPValue: 2 },
        { ...comparison, bayesianProbToBeatControl: -1 },
        { ...comparison, rpsZScore: "NaN" },
      ].map((liftVsControl) =>
        JSON.stringify({
          ...report,
          variants: [report.variants[0], { ...report.variants[1], liftVsControl }],
        }),
      ),
    ]) {
      expect(() =>
        mockKernel({ compute_lift_v1: () => response }).computeLift("exp", "base", aggregates),
      ).toThrow(/WASM/);
    }
  });
});

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CONVERT_WASM_MAX_RESPONSE_BYTES,
  ConvertWasmError,
  createConvertWasmExperimentKernel,
  createConvertWasmInstance,
  instantiateConvertWasm,
  loadConvertWasmExperimentKernel,
  toConvertLiftInput,
  type ConvertWasmInstance,
} from "../../src/domain/convert-wasm-adapter.ts";
import type { ExperimentLiftReport, VariantAggregateInput } from "../../src/domain/cro-stats.ts";
import {
  createWasmExperimentKernel,
  defaultTsExperimentKernel as ts,
  type CheckoutExperimentKernel,
} from "../../src/domain/experiment-kernel.ts";
import { ReviewError } from "../../src/domain/errors.ts";

// ---------------------------------------------------------------------------------------------
// Shared helpers

interface MemoryLike {
  readonly buffer: ArrayBuffer;
  grow(pages: number): number;
}
const Wasm = (
  globalThis as unknown as {
    WebAssembly: { Memory: new (descriptor: { initial: number }) => MemoryLike };
  }
).WebAssembly;

function unexpected(): never {
  throw new Error("Unexpected binding call");
}

/**
 * Check that the original JSON bindings accept the projected report without changing it.
 */
function legacyValidated(
  kernel: CheckoutExperimentKernel,
  experimentId: string,
  controlVariantKey: string | null,
  aggregates: readonly VariantAggregateInput[],
): ExperimentLiftReport {
  const report = kernel.computeLift(experimentId, controlVariantKey, aggregates);
  const checked = createWasmExperimentKernel({
    bucket_v1: unexpected,
    exposure_hash_v1: unexpected,
    compute_lift_v1: () => JSON.stringify(report),
  }).computeLift(experimentId, controlVariantKey, aggregates);
  expect(checked).toStrictEqual(report);
  return report;
}

/** Arm aggregates with a deterministic spread of order values, including their exact squared sum. */
function arm(
  variantKey: string,
  sessions: number,
  conversions: number,
  baseCents = 5000,
  spreadCents = 750,
): VariantAggregateInput {
  let revenueCents = 0;
  let revenueSqSumCents = 0;
  for (let i = 0; i < conversions; i++) {
    const value = baseCents + ((i * 7919) % 11) * spreadCents;
    revenueCents += value;
    revenueSqSumCents += value * value;
  }
  return { variantKey, sessions, orders: conversions, revenueCents, revenueSqSumCents };
}

// ---------------------------------------------------------------------------------------------
// 1. Fake guest harness: always runs, needs no compiled binary

type Handler = (input: unknown) => string | { raw: bigint };

class FakeGuest {
  readonly memory = new Wasm.Memory({ initial: 1 });
  readonly live = new Map<number, number>();
  allocs = 0;
  deallocs = 0;
  private next = 8;
  version = 1n;

  private readonly handlers: Partial<Record<string, Handler>>;

  constructor(handlers: Partial<Record<string, Handler>>) {
    this.handlers = handlers;
  }

  alloc = (len: number): number => {
    const ptr = this.next;
    this.next += Math.max(len, 1) + 8;
    const missing = this.next - this.memory.buffer.byteLength;
    if (missing > 0) this.memory.grow(Math.ceil(missing / 65536));
    this.live.set(ptr, len);
    this.allocs++;
    return ptr;
  };

  dealloc = (ptr: number, len: number): void => {
    if (this.live.get(ptr) !== len) throw new Error(`bad dealloc ${ptr}/${len}`);
    this.live.delete(ptr);
    this.deallocs++;
  };

  private endpoint(name: string) {
    return (ptr: number, len: number): bigint => {
      const handler = this.handlers[name];
      if (!handler) throw new Error(`no handler for ${name}`);
      const input: unknown = JSON.parse(
        new TextDecoder().decode(new Uint8Array(this.memory.buffer, ptr, len)),
      );
      const out = handler(input);
      if (typeof out !== "string") return out.raw;
      const bytes = new TextEncoder().encode(out);
      const outPtr = this.alloc(bytes.byteLength);
      new Uint8Array(this.memory.buffer, outPtr, bytes.byteLength).set(bytes);
      return (BigInt(outPtr) << 32n) | BigInt(bytes.byteLength);
    };
  }

  /** Write raw bytes as a guest-owned response, for invalid UTF-8 cases. */
  rawResponse(bytes: Uint8Array): bigint {
    const ptr = this.alloc(bytes.byteLength);
    new Uint8Array(this.memory.buffer, ptr, bytes.byteLength).set(bytes);
    return (BigInt(ptr) << 32n) | BigInt(bytes.byteLength);
  }

  exports(): Record<string, unknown> {
    return {
      memory: this.memory,
      kernel_version: () => this.version,
      alloc: this.alloc,
      dealloc: this.dealloc,
      assign_bucket_json: this.endpoint("assign_bucket_json"),
      compute_lift_json: this.endpoint("compute_lift_json"),
    };
  }

  instance(): ConvertWasmInstance {
    return createConvertWasmInstance(this.exports());
  }
}

// Recorded verbatim from convert_kernel.wasm (`compute_lift_json`) for the 100-vs-100 fixture.
const recordedConvertLift = {
  control: {
    aovCents: 100.0,
    attachRate: 0.0,
    checkoutCompletionRate: 0.25,
    conversionRateCI95: [0.17545211362287672, 0.34304463548061603],
    rpsCents: 25.0,
    variantKey: "base",
  },
  srmDetected: false,
  srmPValue: 1.0,
  treatments: [
    {
      aovCents: 120.0,
      aovLiftCI95Cents: null,
      aovLiftCents: 20.0,
      aovLiftPValue: null,
      attachRate: 0.0,
      bayesianWinProbability: 0.9998713017266925,
      checkoutCompletionRate: 0.5,
      conversionLiftAbs: 0.25,
      conversionLiftCI95: [0.11618789761958326, 0.3716789296264678],
      conversionLiftRel: 1.0,
      conversionRateCI95: [0.4038315303659956, 0.5961684696340044],
      guardrailReasons: [],
      guardrailsPassed: true,
      isStatisticallySignificant: true,
      pValue: 0.0002607296328553168,
      rpsCents: 60.0,
      rpsLiftCI95Cents: [20.325936310875903, 49.6740636891241],
      rpsLiftCents: 35.0,
      rpsLiftPValue: 5.009630334133987e-6,
      variantKey: "test",
      zScore: 3.6514837167011076,
    },
  ],
};
const fixtureAggregates: VariantAggregateInput[] = [
  { variantKey: "test", sessions: 100, orders: 50, revenueCents: 6000, revenueSqSumCents: 720000 },
  { variantKey: "base", sessions: 100, orders: 25, revenueCents: 2500, revenueSqSumCents: 250000 },
];

function bucketResponse(overrides: Record<string, unknown> = {}): Handler {
  return (input) =>
    JSON.stringify({
      assigned: true,
      experimentId: (input as { experiment: { experimentId: string } }).experiment.experimentId,
      variantKey: "bucket",
      isHoldout: false,
      bucket: 82,
      exposureHash: "84f5d765dc866d417ec33f6d0705934c9abe244ea5311fb189b50229b7e3a680",
      ...overrides,
    });
}

/** Hand-assembled module whose only export is `kernel_version() -> i64` returning 2. */
const versionTwoModule = new Uint8Array([
  0x00,
  0x61,
  0x73,
  0x6d,
  0x01,
  0x00,
  0x00,
  0x00,
  0x01,
  0x05,
  0x01,
  0x60,
  0x00,
  0x01,
  0x7e,
  0x03,
  0x02,
  0x01,
  0x00,
  0x07,
  0x12,
  0x01,
  0x0e,
  ...new TextEncoder().encode("kernel_version"),
  0x00,
  0x00,
  0x0a,
  0x06,
  0x01,
  0x04,
  0x00,
  0x42,
  0x02,
  0x0b,
]);

describe("Convert WASM host bridge (fake guest)", () => {
  it("round-trips JSON and frees both buffers on success", () => {
    const guest = new FakeGuest({ assign_bucket_json: bucketResponse() });
    const kernel = createConvertWasmExperimentKernel(guest.instance());
    expect(kernel.id).toBe("convert-wasm-v1");
    expect(kernel.runtime).toBe("rust-wasm");
    for (let i = 0; i < 50; i++) expect(kernel.computeBucket("fixture", "t", "e", "s")).toBe(82);
    expect(guest.live.size).toBe(0);
    expect(guest.allocs).toBe(100);
    expect(guest.deallocs).toBe(100);
  });

  it("rejects error envelopes without leaking", () => {
    const guest = new FakeGuest({
      compute_lift_json: () => JSON.stringify({ error: "Invalid lift input" }),
    });
    expect(() => guest.instance().callJson("compute_lift_json", {})).toThrow(
      /compute_lift_json rejected input: Invalid lift input/,
    );
    expect(guest.live.size).toBe(0);
    expect(guest.deallocs).toBe(2);
  });

  it("frees the input and poisons the instance when the guest traps", () => {
    const guest = new FakeGuest({
      compute_lift_json: () => {
        throw new Error("unreachable");
      },
      assign_bucket_json: bucketResponse(),
    });
    const instance = guest.instance();
    expect(() => instance.callJson("compute_lift_json", {})).toThrow(/compute_lift_json trapped/);
    expect(guest.live.size).toBe(0);
    expect(() => instance.callJson("assign_bucket_json", {})).toThrow(/poisoned/);
  });

  it("enforces the response ceiling and still frees the oversized output", () => {
    const guest = new FakeGuest({
      compute_lift_json: () => `"${"x".repeat(CONVERT_WASM_MAX_RESPONSE_BYTES)}"`,
    });
    expect(() => guest.instance().callJson("compute_lift_json", {})).toThrow(/ceiling/);
    expect(guest.live.size).toBe(0);
  });

  it("rejects out-of-bounds, non-u64, invalid UTF-8 and invalid JSON responses", () => {
    const cases: Handler[] = [() => ({ raw: (0xffff_0000n << 32n) | 16n }), () => "{not json"];
    for (const handler of cases) {
      const guest = new FakeGuest({ compute_lift_json: handler });
      expect(() => guest.instance().callJson("compute_lift_json", {})).toThrow(ConvertWasmError);
      expect(guest.live.size).toBe(0);
    }
    const utf8 = new FakeGuest({});
    const exports = utf8.exports();
    exports.compute_lift_json = () => utf8.rawResponse(new Uint8Array([0x22, 0xff, 0x22]));
    expect(() => createConvertWasmInstance(exports).callJson("compute_lift_json", {})).toThrow(
      /invalid UTF-8/,
    );
    expect(utf8.live.size).toBe(0);
    const notBigint = new FakeGuest({});
    const exports2 = notBigint.exports();
    exports2.compute_lift_json = () => 5;
    expect(() => createConvertWasmInstance(exports2).callJson("compute_lift_json", {})).toThrow(
      /packed u64/,
    );
    expect(notBigint.live.size).toBe(0);
  });

  it("unpacks pointers above 2 GiB from a signed i64", () => {
    const guest = new FakeGuest({});
    const exports = guest.exports();
    // 0x8000_0000 pointer: the i64 high bit is set, so JS sees a negative BigInt.
    exports.compute_lift_json = () => BigInt.asIntN(64, (0x8000_0000n << 32n) | 4n);
    expect(() => createConvertWasmInstance(exports).callJson("compute_lift_json", {})).toThrow(
      /out-of-bounds/,
    );
  });

  it("never frees the same allocation twice when the response aliases the input", () => {
    const guest = new FakeGuest({});
    const exports = guest.exports();
    const freed: number[] = [];
    exports.compute_lift_json = (ptr: number, len: number) => (BigInt(ptr) << 32n) | BigInt(len);
    exports.dealloc = (ptr: number, len: number) => {
      freed.push(ptr);
      guest.dealloc(ptr, len);
    };
    const instance = createConvertWasmInstance(exports);
    expect(() => instance.callJson("compute_lift_json", {})).toThrow(/overlap/);
    expect(freed).toHaveLength(1);
    expect(guest.live.size).toBe(0);
    expect(() => instance.callJson("compute_lift_json", {})).toThrow(/poisoned/);
  });

  it("validates exports and kernel_version", async () => {
    const guest = new FakeGuest({});
    guest.version = 2n;
    expect(() => guest.instance()).toThrow(/Unsupported convert_kernel.wasm version 2/);
    const { compute_lift_json: _, memory: __, ...partial } = new FakeGuest({}).exports();
    expect(() => createConvertWasmInstance(partial)).toThrow(
      /missing exports: memory, compute_lift_json/,
    );
    await expect(
      instantiateConvertWasm(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])),
    ).rejects.toThrow(/missing exports: memory, kernel_version, alloc, dealloc/);
    await expect(instantiateConvertWasm(versionTwoModule)).rejects.toThrow(/missing exports/);
    await expect(instantiateConvertWasm(new Uint8Array([1, 2, 3]))).rejects.toThrow();
  });

  it.each([
    [{ bucket: 100 }, /bucket/],
    [{ bucket: -1 }, /bucket/],
    [{ bucket: 1.5 }, /bucket/],
    [{ bucket: "42" }, /bucket/],
    [{ assigned: false }, /bucket/],
    [{ experimentId: "other" }, /bucket/],
    [{ exposureHash: "G".repeat(64) }, /exposure hash/],
    [{ exposureHash: "ab" }, /exposure hash/],
  ] as const)("fails closed on invalid assignment output %j", (overrides, pattern) => {
    const guest = new FakeGuest({ assign_bucket_json: bucketResponse(overrides) });
    const kernel = createConvertWasmExperimentKernel(guest.instance());
    expect(() => kernel.computeBucket("fixture", "t", "e", "s")).toThrow(pattern);
    expect(() => kernel.computeExposureHash("fixture", "t", "e", "s")).toThrow(pattern);
    expect(guest.live.size).toBe(0);
  });

  it("rejects invalid subjects on the host with the TS kernel's ReviewError", () => {
    const guest = new FakeGuest({ assign_bucket_json: bucketResponse() });
    const kernel = createConvertWasmExperimentKernel(guest.instance());
    const cases: [string, string, string, string][] = [
      ["", "t", "e", "s"],
      ["k", " \t\uFEFF", "e", "s"],
      ["k", "t", "e", "s\0"],
    ];
    for (const args of cases) {
      expect(() => kernel.computeBucket(...args)).toThrow(ReviewError);
      expect(() => ts.computeBucket(...args)).toThrow(ReviewError);
    }
    expect(guest.allocs).toBe(0);
  });

  it("sends Convert a framed single-variant experiment", () => {
    let seen: unknown;
    const guest = new FakeGuest({
      assign_bucket_json: (input) => {
        seen = input;
        return bucketResponse()(input);
      },
    });
    createConvertWasmExperimentKernel(guest.instance()).computeExposureHash("k", "t", "e", "s");
    expect(seen).toStrictEqual({
      tenantSecret: "k",
      tenantId: "t",
      subjectToken: "s",
      experiment: {
        experimentId: "e",
        status: "running",
        variants: [{ variantKey: "bucket", weight: 100, isHoldout: false }],
      },
    });
  });

  it("projects a recorded Convert lift into a Reviews report that passes validReport", () => {
    let seen: unknown;
    const guest = new FakeGuest({
      compute_lift_json: (input) => {
        seen = input;
        return JSON.stringify(recordedConvertLift);
      },
    });
    const kernel = createConvertWasmExperimentKernel(guest.instance());
    const report = legacyValidated(kernel, "exp", "base", fixtureAggregates);
    expect(seen).toStrictEqual({
      control: {
        variantKey: "base",
        exposures: 100,
        orders: 25,
        accepts: 0,
        revenueCents: 2500,
        sumSquaredRevenueCents: 250000,
      },
      treatments: [
        {
          variantKey: "test",
          exposures: 100,
          orders: 50,
          accepts: 0,
          revenueCents: 6000,
          sumSquaredRevenueCents: 720000,
        },
      ],
    });
    expect(report.variants[1]?.liftVsControl).toStrictEqual({
      completionRateRelative: 1,
      completionRateAbsolute: 0.25,
      rpsRelative: 1.4,
      rpsDeltaCents: 35,
      aovRelative: 0.2,
      aovDeltaCents: 20,
      completionZScore: 3.6514837167011076,
      completionPValue: 0.0002607296328553168,
      // Rule D: host-derived Welch statistic. Convert's p-value is kept as emitted.
      rpsZScore: expect.closeTo(4.7064514160359545, 12),
      rpsPValue: 5.009630334133987e-6,
      bayesianProbToBeatControl: 0.9998713017266925,
      isStatisticallySignificant: true,
    });
    expect(guest.live.size).toBe(0);
  });

  it("maps Convert's zero-SE placeholder to null for two zero-order arms", () => {
    const rates = { checkoutCompletionRate: 0, aovCents: 0, rpsCents: 0 };
    const treatment = {
      variantKey: "test",
      ...rates,
      conversionLiftAbs: 0,
      conversionLiftRel: null,
      aovLiftCents: 0,
      rpsLiftCents: 0,
      rpsLiftPValue: null,
      bayesianWinProbability: 0.5,
      zScore: 0,
      pValue: 1,
      isStatisticallySignificant: false,
    };
    const guest = new FakeGuest({
      compute_lift_json: () =>
        JSON.stringify({ control: { variantKey: "base", ...rates }, treatments: [treatment] }),
    });
    const kernel = createConvertWasmExperimentKernel(guest.instance());
    const zero = [
      { variantKey: "base", sessions: 10, orders: 0, revenueCents: 0, revenueSqSumCents: 0 },
      { variantKey: "test", sessions: 10, orders: 0, revenueCents: 0, revenueSqSumCents: 0 },
    ];
    const lift = kernel.computeLift("exp", "base", zero).variants[1]?.liftVsControl;
    expect(lift?.completionZScore).toBeNull();
    expect(lift?.completionPValue).toBeNull();
    expect(lift?.isStatisticallySignificant).toBe(false);
  });

  it("refuses to claim significance Convert did not", () => {
    const treatment = { ...recordedConvertLift.treatments[0], isStatisticallySignificant: false };
    const guest = new FakeGuest({
      compute_lift_json: () => JSON.stringify({ ...recordedConvertLift, treatments: [treatment] }),
    });
    expect(() =>
      createConvertWasmExperimentKernel(guest.instance()).computeLift(
        "exp",
        "base",
        fixtureAggregates,
      ),
    ).toThrow(/disagree on significance/);
  });

  it.each([
    ["missing treatments", { ...recordedConvertLift, treatments: [] }],
    ["wrong control", { ...recordedConvertLift, control: { variantKey: "test" } }],
    [
      "inconsistent completion rate",
      {
        ...recordedConvertLift,
        treatments: [{ ...recordedConvertLift.treatments[0], checkoutCompletionRate: 0.4 }],
      },
    ],
    [
      "inconsistent revenue lift",
      {
        ...recordedConvertLift,
        treatments: [{ ...recordedConvertLift.treatments[0], rpsLiftCents: 34 }],
      },
    ],
    [
      "non-finite z",
      {
        ...recordedConvertLift,
        treatments: [{ ...recordedConvertLift.treatments[0], zScore: null }],
      },
    ],
    [
      "p > 1",
      { ...recordedConvertLift, treatments: [{ ...recordedConvertLift.treatments[0], pValue: 2 }] },
    ],
    [
      "unknown arm",
      {
        ...recordedConvertLift,
        treatments: [{ ...recordedConvertLift.treatments[0], variantKey: "x" }],
      },
    ],
  ])("fails closed on an invalid Convert lift (%s)", (_, output) => {
    const guest = new FakeGuest({ compute_lift_json: () => JSON.stringify(output) });
    expect(() =>
      createConvertWasmExperimentKernel(guest.instance()).computeLift(
        "exp",
        "base",
        fixtureAggregates,
      ),
    ).toThrow(ConvertWasmError);
  });

  it("does not call Convert when no comparison is defined (rule G)", () => {
    const guest = new FakeGuest({});
    const kernel = createConvertWasmExperimentKernel(guest.instance());
    for (const [control, inputs] of [
      [null, [arm("a", 50, 5), arm("b", 50, 6)]],
      ["base", [arm("base", 50, 5)]],
      [null, []],
    ] as const) {
      expect(toConvertLiftInput(control, inputs)).toBeNull();
      expect(legacyValidated(kernel, "exp", control, inputs)).toStrictEqual(
        ts.computeLift("exp", control, inputs),
      );
    }
    expect(guest.allocs).toBe(0);
  });

  it("rejects invalid counts before conversion or a descriptive-only report can hide them", () => {
    const guest = new FakeGuest({});
    const kernel = createConvertWasmExperimentKernel(guest.instance());
    for (const invalid of [
      { orders: 50.5, convertedSessions: 50 },
      { orders: 50.5 },
      { orders: -1 },
      { sessions: -1 },
      { convertedSessions: 0.5 },
      { convertedSessions: -1 },
    ]) {
      const treatment = { ...fixtureAggregates[0]!, ...invalid };
      expect(() => kernel.computeLift("exp", "base", [treatment])).toThrow(/Invalid counts/);
      expect(() => kernel.computeLift("exp", "base", [fixtureAggregates[1]!, treatment])).toThrow(
        /Invalid counts/,
      );
    }
    expect(guest.allocs).toBe(0);
  });

  it("forwards converted sessions and only in-bounds squared sums (rules A, F)", () => {
    const request = toConvertLiftInput("base", [
      { variantKey: "base", sessions: 10, orders: 4, revenueCents: 400, revenueSqSumCents: 1 },
      {
        variantKey: "test",
        sessions: 10,
        orders: 6,
        convertedSessions: 3,
        revenueCents: 600,
        revenueSqSumCents: 120000,
      },
    ]);
    expect(request?.control).not.toHaveProperty("sumSquaredRevenueCents");
    expect(request?.treatments[0]).toMatchObject({ orders: 3, sumSquaredRevenueCents: 120000 });
  });
});

// ---------------------------------------------------------------------------------------------
// 2. Live compiled convert_kernel.wasm parity

const DEFAULT_WASM =
  "/tmp/convert-kernel-wasm-target/wasm32-unknown-unknown/release/convert_kernel.wasm";
const explicitWasm = process.env.CONVERT_WASM_PATH;
const wasmPath = explicitWasm ?? (existsSync(DEFAULT_WASM) ? DEFAULT_WASM : undefined);
// An explicit path that does not exist is a misconfiguration: fail instead of skipping.
if (explicitWasm && !existsSync(explicitWasm))
  throw new Error(`CONVERT_WASM_PATH=${explicitWasm} does not exist`);
const reportPath = process.env.CONVERT_WASM_REPORT_PATH;

if (!wasmPath) {
  console.warn(
    `[convert-wasm-live-parity] skipped: no convert_kernel.wasm (set CONVERT_WASM_PATH or build ${DEFAULT_WASM})`,
  );
}

function subjectVectors(): [string, string, string, string][] {
  const alphabet = ["a", "Z", "0", "-", "_", ".", "é", "店", "🛒", "κ", " ", "\u00a0x", "/"];
  const pick = (seed: number, len: number) =>
    Array.from({ length: len }, (_, i) => alphabet[(seed * 31 + i * 17) % alphabet.length]).join(
      "",
    );
  const vectors: [string, string, string, string][] = [
    ["fixture", "t", "e", "s"],
    ["secret", "tenant", "experiment", "cart"],
    ["secret", "ten", "antexperiment", "cart"],
    ["κλειδί", "店", "α", "🛒"],
    ["k".repeat(200), "t".repeat(1000), "e", "s"],
  ];
  for (let i = 0; vectors.length < 520; i++) {
    vectors.push([
      `secret-${i % 7}-${pick(i, 1 + (i % 13))}`,
      `tenant_${(i * 2654435761) % 4093}`,
      `exp-${pick(i + 3, 1 + (i % 5))}-${i % 17}`,
      `cart:${i.toString(36)}${pick(i + 11, i % 9)}`,
    ]);
  }
  return vectors;
}

interface LiftScenario {
  name: string;
  control: string | null;
  aggregates: VariantAggregateInput[];
  /** Rule D divergence: TS has an RPS test where Convert's Welch test is undefined. */
  rpsNullOnlyInConvert?: boolean;
}

const liftScenarios: LiftScenario[] = [
  {
    name: "zero sessions everywhere",
    control: "control",
    aggregates: [arm("control", 0, 0), arm("v1", 0, 0)],
  },
  {
    name: "zero treatment sessions",
    control: "control",
    aggregates: [arm("control", 500, 40), arm("v1", 0, 0)],
  },
  {
    name: "equal rates",
    control: "control",
    aggregates: [arm("control", 1000, 100), arm("v1", 1000, 100)],
  },
  {
    name: "clear positive lift",
    control: "control",
    aggregates: [arm("control", 10_000, 500), arm("v1", 10_000, 650, 5200)],
  },
  {
    name: "negative lift",
    control: "control",
    aggregates: [arm("control", 8000, 640), arm("v1", 8000, 520, 4800)],
  },
  {
    name: "multi-variant",
    control: "control",
    aggregates: [
      arm("control", 4000, 200),
      arm("v1", 4000, 230),
      arm("v2", 4000, 180, 6100),
      arm("v3", 3900, 260, 4500),
    ],
  },
  {
    name: "small samples < 30",
    control: "control",
    aggregates: [arm("control", 20, 2), arm("v1", 25, 15)],
  },
  {
    name: "tiny samples (n=2)",
    control: "control",
    aggregates: [arm("control", 2, 1), arm("v1", 2, 2)],
  },
  {
    name: "large samples 100k+",
    control: "control",
    aggregates: [arm("control", 150_000, 4500), arm("v1", 150_000, 4800, 5100)],
  },
  {
    name: "very large samples 1M",
    control: "control",
    aggregates: [
      arm("control", 1_000_000, 31_000, 4000, 300),
      arm("v1", 1_000_000, 31_500, 4000, 300),
    ],
  },
  {
    name: "high conversion rate",
    control: "control",
    aggregates: [arm("control", 2000, 1800), arm("v1", 2000, 1900)],
  },
  {
    name: "low conversion rate",
    control: "control",
    aggregates: [arm("control", 50_000, 50), arm("v1", 50_000, 100)],
  },
  {
    name: "everyone converts",
    control: "control",
    aggregates: [arm("control", 40, 40), arm("v1", 40, 40, 5500)],
  },
  {
    name: "nobody converts",
    control: "control",
    aggregates: [arm("control", 300, 0), arm("v1", 300, 0)],
  },
  {
    name: "inferred control key",
    control: null,
    aggregates: [arm("variant-b", 900, 99), arm("control", 1000, 90)],
  },
  {
    name: "substring control",
    control: null,
    aggregates: [arm("v-holdout-control", 900, 70), arm("v-new", 900, 95)],
  },
  {
    name: "no control resolvable",
    control: null,
    aggregates: [arm("a", 900, 70), arm("b", 900, 95)],
  },
  { name: "control only", control: "control", aggregates: [arm("control", 900, 70)] },
  {
    name: "repeat orders (convertedSessions < orders)",
    control: "control",
    aggregates: [
      { ...arm("control", 1000, 80), orders: 95, convertedSessions: 80 },
      { ...arm("v1", 1000, 110), orders: 140, convertedSessions: 110 },
    ],
  },
  {
    name: "squared sums unavailable",
    control: "control",
    aggregates: [
      { ...arm("control", 1000, 80), revenueSqSumCents: 0 },
      { ...arm("v1", 1000, 110), revenueSqSumCents: 0 },
    ],
  },
  {
    // Every control session converts at one order value, so its zero-filled RPS variance is 0.
    name: "one-sided zero variance (constant 100% control)",
    control: "control",
    aggregates: [arm("control", 40, 40, 5000, 0), arm("v1", 40, 30)],
    rpsNullOnlyInConvert: true,
  },
  {
    name: "one-sided zero variance (control never converts)",
    control: "control",
    aggregates: [arm("control", 400, 0), arm("v1", 400, 12)],
    rpsNullOnlyInConvert: true,
  },
];

const invalidScenarios: [string, VariantAggregateInput[]][] = [
  ["negative revenue", [{ ...arm("control", 100, 10), revenueCents: -5 }, arm("v1", 100, 12)]],
  [
    "fractional revenue",
    [{ ...arm("control", 100, 10), revenueCents: 1000.5 }, arm("v1", 100, 12)],
  ],
  [
    "revenue without conversions",
    [
      { variantKey: "control", sessions: 100, orders: 0, revenueCents: 500, revenueSqSumCents: 0 },
      arm("v1", 100, 12),
    ],
  ],
  ["fractional sessions", [{ ...arm("control", 100, 10), sessions: 100.5 }, arm("v1", 100, 12)]],
  ["duplicate variant key", [arm("control", 100, 10), arm("v1", 100, 12), arm("v1", 100, 13)]],
  ["blank treatment key", [arm("control", 100, 10), arm("   ", 100, 12)]],
];

interface ParityRow {
  scenario: string;
  variant: string;
  completionPValueDelta: number | null;
  rpsPValueConvert: number | null;
  rpsPValueTs: number | null;
  bayesConvert: number;
  bayesTs: number;
}

function timed(fn: (i: number) => void, iterations = 1000): number {
  for (let i = 0; i < 100; i++) fn(i);
  const start = performance.now();
  for (let i = 0; i < iterations; i++) fn(i);
  return performance.now() - start;
}

describe.skipIf(!wasmPath)(`Convert WASM live parity (${wasmPath ?? "skipped"})`, () => {
  const bytes = wasmPath ? readFileSync(wasmPath) : new Uint8Array();
  const results: Record<string, unknown> = { wasmPath, wasmBytes: bytes.byteLength };
  const parityRows: ParityRow[] = [];

  async function kernel() {
    return loadConvertWasmExperimentKernel(bytes);
  }

  it("matches the TS kernel on 520 bucket and exposure-hash vectors, bit for bit", async () => {
    const wasm = await kernel();
    const vectors = subjectVectors();
    expect(vectors.length).toBeGreaterThanOrEqual(500);
    const buckets = new Set<number>();
    for (const args of vectors) {
      const bucket = wasm.computeBucket(...args);
      expect(bucket).toBe(ts.computeBucket(...args));
      expect(wasm.computeExposureHash(...args)).toBe(ts.computeExposureHash(...args));
      buckets.add(bucket);
    }
    // 520 draws should cover nearly every one of the 100 buckets.
    expect(buckets.size).toBeGreaterThan(95);
    expect(wasm.computeBucket("fixture", "t", "e", "s")).toBe(82);
    results.bucketVectors = vectors.length;
  });

  it("keeps known vectors stable through the legacy bucket validator", async () => {
    const wasm = await kernel();
    const legacy = createWasmExperimentKernel({
      bucket_v1: (json) => {
        const s = JSON.parse(json) as Record<string, string>;
        return JSON.stringify(
          wasm.computeBucket(s.tenantSecret!, s.tenantId!, s.experimentId!, s.subjectToken!),
        );
      },
      exposure_hash_v1: (json) => {
        const s = JSON.parse(json) as Record<string, string>;
        return JSON.stringify(
          wasm.computeExposureHash(s.tenantSecret!, s.tenantId!, s.experimentId!, s.subjectToken!),
        );
      },
      compute_lift_v1: unexpected,
    });
    expect(legacy.computeBucket("secret", "ten", "antexperiment", "cart")).toBe(97);
    expect(legacy.computeExposureHash("κλειδί", "店", "α", "🛒")).toBe(
      "b60080c3f89c58ee616d4bdda5134a3c8f4b4cdee5f78251c2b4cb2687606a7b",
    );
  });

  it("rejects the same blank and NUL subjects as the TS kernel", async () => {
    const wasm = await kernel();
    for (const blank of ["", " ", "\t\n", "\uFEFF", "\u00a0", "\u2028", "\u3000"]) {
      expect(() => wasm.computeBucket("k", blank, "e", "s")).toThrow(ReviewError);
      expect(() => ts.computeBucket("k", blank, "e", "s")).toThrow(ReviewError);
    }
    // U+0085 is not blank in either runtime.
    expect(wasm.computeBucket("k", "\u0085", "e", "s")).toBe(
      ts.computeBucket("k", "\u0085", "e", "s"),
    );
    // The host's assertion runs first. Convert's own guard rejects the same inputs.
    const instance = await instantiateConvertWasm(bytes);
    expect(() =>
      instance.callJson("assign_bucket_json", {
        tenantSecret: "k",
        tenantId: "\uFEFF ",
        subjectToken: "s",
        experiment: {
          experimentId: "e",
          status: "running",
          variants: [{ variantKey: "a", weight: 100, isHoldout: false }],
        },
      }),
    ).toThrow(/tenantId must be a non-empty string/);
  });

  it("frees every guest allocation across 2,000 real calls", async () => {
    const instanceExports = (
      await (
        globalThis as unknown as {
          WebAssembly: {
            instantiate(b: Uint8Array): Promise<{ instance: { exports: Record<string, unknown> } }>;
          };
        }
      ).WebAssembly.instantiate(new Uint8Array(bytes))
    ).instance.exports;
    const live = new Map<number, number>();
    const realAlloc = instanceExports.alloc as (len: number) => number;
    const realDealloc = instanceExports.dealloc as (ptr: number, len: number) => void;
    const counted = {
      ...instanceExports,
      alloc: (len: number) => {
        const ptr = realAlloc(len);
        live.set(ptr, len);
        return ptr;
      },
      dealloc: (ptr: number, len: number) => {
        if (live.has(ptr)) {
          expect(live.get(ptr)).toBe(len);
          live.delete(ptr);
        }
        realDealloc(ptr, len);
      },
      // Track the guest-allocated output buffers too.
      compute_lift_json: (ptr: number, len: number) => {
        const packed = BigInt.asUintN(
          64,
          (instanceExports.compute_lift_json as (p: number, l: number) => bigint)(ptr, len),
        );
        live.set(Number(packed >> 32n), Number(packed & 0xffff_ffffn));
        return packed;
      },
      assign_bucket_json: (ptr: number, len: number) => {
        const packed = BigInt.asUintN(
          64,
          (instanceExports.assign_bucket_json as (p: number, l: number) => bigint)(ptr, len),
        );
        live.set(Number(packed >> 32n), Number(packed & 0xffff_ffffn));
        return packed;
      },
    };
    const memory = instanceExports.memory as { buffer: ArrayBuffer };
    const wasm = createConvertWasmExperimentKernel(createConvertWasmInstance(counted));
    const scenario = liftScenarios[5]!;
    for (let i = 0; i < 50; i++) wasm.computeLift("exp", scenario.control, scenario.aggregates);
    const warmBytes = memory.buffer.byteLength;
    for (let i = 0; i < 1000; i++) {
      wasm.computeBucket("k", "t", "e", `cart-${i}`);
      wasm.computeLift("exp", scenario.control, scenario.aggregates);
    }
    expect(live.size).toBe(0);
    expect(memory.buffer.byteLength).toBe(warmBytes);
    // Error envelopes free their buffers as well.
    for (let i = 0; i < 100; i++)
      expect(() => wasm.computeLift("exp", "control", invalidScenarios[0]![1])).toThrow(
        ConvertWasmError,
      );
    expect(live.size).toBe(0);
    results.leakCheck = {
      calls: 2100,
      liveAfter: live.size,
      memoryBytes: memory.buffer.byteLength,
    };
  });

  it.each(liftScenarios)("lift parity: $name", async (scenario) => {
    const wasm = await kernel();
    const { control, aggregates } = scenario;
    const actual = legacyValidated(wasm, "exp", control, aggregates);
    const expected = ts.computeLift("exp", control, aggregates);
    expect(actual.controlVariantKey).toBe(expected.controlVariantKey);
    expect(actual.variants.map((v) => v.variantKey)).toStrictEqual(
      expected.variants.map((v) => v.variantKey),
    );
    actual.variants.forEach((row, i) => {
      const ref = expected.variants[i]!;
      const { liftVsControl: lift, ...metrics } = row;
      const { liftVsControl: refLift, ...refMetrics } = ref;
      // Descriptive metrics are bit-identical.
      expect(metrics).toStrictEqual(refMetrics);
      if (!lift || !refLift) {
        expect(lift).toBe(refLift);
        return;
      }
      // Bit-identical deltas and completion Z.
      for (const key of [
        "completionRateAbsolute",
        "completionRateRelative",
        "rpsDeltaCents",
        "rpsRelative",
        "aovDeltaCents",
        "aovRelative",
        "completionZScore",
        "isStatisticallySignificant",
      ] as const)
        expect([key, lift[key]]).toStrictEqual([key, refLift[key]]);
      // erfc: libm vs Abramowitz–Stegun 7.1.26.
      if (refLift.completionPValue === null) expect(lift.completionPValue).toBeNull();
      else expect(Math.abs(lift.completionPValue! - refLift.completionPValue)).toBeLessThan(2e-7);
      // RPS: same statistic, Student-t (Convert) vs normal (TS) tail.
      if (scenario.rpsNullOnlyInConvert) {
        expect(lift.rpsZScore).toBeNull();
        expect(refLift.rpsZScore).not.toBeNull();
      } else if (refLift.rpsZScore === null) {
        expect(lift.rpsZScore).toBeNull();
      } else {
        expect(lift.rpsZScore).toBeCloseTo(refLift.rpsZScore, 9);
        // A Student-t tail is never lighter than the normal tail.
        expect(lift.rpsPValue!).toBeGreaterThanOrEqual(refLift.rpsPValue! - 2e-7);
        if (
          Math.min(row.sessions, actual.variants.find((v) => v.liftVsControl === null)!.sessions) >=
          10_000
        )
          expect(Math.abs(lift.rpsPValue! - refLift.rpsPValue!)).toBeLessThan(1e-3);
      }
      // Bayesian: exact quadrature (Convert) vs normal approximation (TS).
      expect(
        Math.abs(lift.bayesianProbToBeatControl - refLift.bayesianProbToBeatControl),
      ).toBeLessThan(0.01);
      parityRows.push({
        scenario: scenario.name,
        variant: row.variantKey,
        completionPValueDelta:
          refLift.completionPValue === null
            ? null
            : lift.completionPValue! - refLift.completionPValue,
        rpsPValueConvert: lift.rpsPValue,
        rpsPValueTs: refLift.rpsPValue,
        bayesConvert: lift.bayesianProbToBeatControl,
        bayesTs: refLift.bayesianProbToBeatControl,
      });
    });
  });

  it.each(invalidScenarios)("fails closed on invalid input: %s", async (_, aggregates) => {
    const wasm = await kernel();
    expect(() => wasm.computeLift("exp", "control", aggregates)).toThrow(ConvertWasmError);
  });

  it("measures WASM vs TS latency over 1,000 calls and records the parity report", async () => {
    const wasm = await kernel();
    const two = liftScenarios[3]!;
    const four = liftScenarios[5]!;
    const bench = {
      bucketWasmMs: timed((i) => wasm.computeBucket("secret", "tenant", "exp", `cart-${i}`)),
      bucketTsMs: timed((i) => ts.computeBucket("secret", "tenant", "exp", `cart-${i}`)),
      hashWasmMs: timed((i) => wasm.computeExposureHash("secret", "tenant", "exp", `cart-${i}`)),
      hashTsMs: timed((i) => ts.computeExposureHash("secret", "tenant", "exp", `cart-${i}`)),
      lift2ArmWasmMs: timed(() => wasm.computeLift("exp", two.control, two.aggregates)),
      lift2ArmTsMs: timed(() => ts.computeLift("exp", two.control, two.aggregates)),
      lift4ArmWasmMs: timed(() => wasm.computeLift("exp", four.control, four.aggregates)),
      lift4ArmTsMs: timed(() => ts.computeLift("exp", four.control, four.aggregates)),
    };
    for (const value of Object.values(bench)) expect(value).toBeGreaterThan(0);
    results.benchmark = { iterations: 1000, ...bench };
    results.liftParity = parityRows;
    if (reportPath) writeFileSync(reportPath, JSON.stringify(results, null, 2));
  });
});

import {
  assertCheckoutExperimentInputs,
  computeCheckoutBucket,
  computeCheckoutExposureHash,
} from "./checkout-cro.ts";
import {
  computeExperimentLift,
  isCompletionSignificant,
  liftDeltas,
  variantRates,
  resolveExperimentVariants,
  type ExperimentLiftReport,
  type VariantAggregateInput,
  type VariantLiftComparison,
} from "./cro-stats.ts";

export interface CheckoutExperimentKernel {
  readonly id: string;
  readonly runtime: "ts-reference" | "rust-wasm";
  computeBucket(
    tenantSecret: string,
    tenantId: string,
    experimentId: string,
    subjectToken: string,
  ): number;
  computeExposureHash(
    tenantSecret: string,
    tenantId: string,
    experimentId: string,
    subjectToken: string,
  ): string;
  computeLift(
    experimentId: string,
    controlVariantKey: string | null,
    aggregates: readonly VariantAggregateInput[],
  ): ExperimentLiftReport;
}

export const defaultTsExperimentKernel: CheckoutExperimentKernel = {
  id: "checkout-ts-v1",
  runtime: "ts-reference",
  computeBucket: computeCheckoutBucket,
  computeExposureHash: computeCheckoutExposureHash,
  computeLift(experimentId, controlVariantKey, aggregates) {
    return computeExperimentLift(
      experimentId,
      aggregates,
      controlVariantKey === null ? {} : { controlVariantKey },
    );
  },
};

/**
 * Host wrapper over Convert WASM. Each call accepts a JSON object with the
 * kernel argument names and returns a JSON number, string or full report.
 * The host owns WASM memory. Convert’s raw assign_bucket_json combines both
 * subject outputs. Its compute_lift_json arm summary alone lacks the full
 * statistics required here, so it cannot serve as a v1 report.
 */
export interface WasmConvertKernelBindings {
  bucket_v1(inputJson: string): string;
  exposure_hash_v1(inputJson: string): string;
  compute_lift_v1(inputJson: string): string;
}

function subjectJson(
  tenantSecret: string,
  tenantId: string,
  experimentId: string,
  subjectToken: string,
): string {
  assertCheckoutExperimentInputs(tenantSecret, tenantId, experimentId, subjectToken);
  return JSON.stringify({ tenantSecret, tenantId, experimentId, subjectToken });
}

function decode(json: string): unknown {
  if (typeof json !== "string") throw new Error("Expected WASM JSON response");
  try {
    return JSON.parse(json);
  } catch {
    throw new Error("Invalid WASM JSON response");
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function probability(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 1;
}

function validTest(z: unknown, p: unknown): p is number | null {
  return z === null ? p === null : Number.isFinite(z) && probability(p);
}

function validComparison(
  value: unknown,
  control: VariantAggregateInput,
  variant: VariantAggregateInput,
): value is VariantLiftComparison {
  return (
    record(value) &&
    Object.entries(liftDeltas(variantRates(variant), variantRates(control))).every(
      ([key, expected]) => {
        const actual = value[key];
        return expected === null
          ? actual === null
          : typeof actual === "number" && Math.abs(actual - expected) <= 1e-9;
      },
    ) &&
    validTest(value.completionZScore, value.completionPValue) &&
    validTest(value.rpsZScore, value.rpsPValue) &&
    probability(value.bayesianProbToBeatControl) &&
    value.isStatisticallySignificant ===
      isCompletionSignificant(value.completionPValue, control.sessions, variant.sessions)
  );
}

export function validReport(
  value: unknown,
  experimentId: string,
  controlVariantKey: string | null,
  aggregates: readonly VariantAggregateInput[],
): value is ExperimentLiftReport {
  const { sorted, control } = resolveExperimentVariants(aggregates, controlVariantKey);
  if (
    !record(value) ||
    value.experimentId !== experimentId ||
    value.controlVariantKey !== (control?.variantKey ?? null) ||
    !Array.isArray(value.variants) ||
    value.variants.length !== sorted.length
  )
    return false;

  return value.variants.every((row: unknown, index) => {
    const input = sorted[index]!;
    const rates = variantRates(input);
    return (
      record(row) &&
      row.variantKey === input.variantKey &&
      row.sessions === input.sessions &&
      Number.isSafeInteger(row.sessions) &&
      row.sessions >= 0 &&
      row.orders === input.orders &&
      Number.isSafeInteger(row.orders) &&
      row.orders >= 0 &&
      row.revenueCents === input.revenueCents &&
      Number.isFinite(row.revenueCents) &&
      probability(row.completionRate) &&
      row.completionRate === rates.completionRate &&
      row.revenuePerSessionCents === rates.revenuePerSessionCents &&
      row.aovCents === rates.aovCents &&
      (control && row.variantKey !== control.variantKey
        ? validComparison(row.liftVsControl, control, input)
        : row.liftVsControl === null)
    );
  });
}

export function createWasmExperimentKernel(
  bindings: WasmConvertKernelBindings,
): CheckoutExperimentKernel {
  return {
    id: "convert-wasm-v1",
    runtime: "rust-wasm",
    computeBucket(...args) {
      const bucket = decode(bindings.bucket_v1(subjectJson(...args)));
      if (typeof bucket !== "number" || !Number.isInteger(bucket) || bucket < 0 || bucket > 99)
        throw new Error("Invalid WASM bucket");
      return bucket;
    },
    computeExposureHash(...args) {
      const hash = decode(bindings.exposure_hash_v1(subjectJson(...args)));
      if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash))
        throw new Error("Invalid WASM exposure hash");
      return hash;
    },
    computeLift(experimentId, controlVariantKey, aggregates) {
      const report = decode(
        bindings.compute_lift_v1(JSON.stringify({ experimentId, controlVariantKey, aggregates })),
      );
      if (!validReport(report, experimentId, controlVariantKey, aggregates))
        throw new Error("Invalid WASM lift report");
      return report;
    },
  };
}

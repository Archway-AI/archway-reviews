/**
 * Zero-dependency host bridge from Reviews' {@link CheckoutExperimentKernel} to the real
 * `archway-convert` `convert_kernel.wasm` binary (`crates/convert-kernel/src/wasm.rs`, ABI v1).
 *
 * The module stays pure domain: it takes wasm bytes (never a path) and uses only the
 * `WebAssembly` global that Node provides. Loading the bytes from disk is a caller concern.
 *
 * ## Parity audit against Convert `experiments.rs` (pinned at the time of writing)
 *
 * Bucketing and exposure hash: bit-for-bit identical. Both runtimes key HMAC-SHA256 with the
 * UTF-8 tenant secret and MAC the framed message `purpose \0 tenantId \0 experimentId \0
 * subjectToken`. Convert feeds `update(purpose)` then `update([0]); update(part)` per part, which
 * is the same byte stream. Both take the first 8 digest bytes as a big-endian u64 mod 100, and both
 * print the whole digest as lowercase hex. Blank checks agree as well: Rust's `blank` is
 * `White_Space` minus U+0085 plus U+FEFF, which is exactly the set that ECMAScript `trim()` strips.
 * This host runs `assertCheckoutExperimentInputs` first, so invalid input raises the same
 * `ReviewError` that the TS kernel raises.
 *
 * Lift: Convert's `compute_experiment_lift` is a different statistical engine. The adapter keeps
 * every value Convert emits and states each difference below instead of hiding it.
 *
 * | Reviews field | Convert source | Delta vs `cro-stats.ts` |
 * | --- | --- | --- |
 * | completionRate, revenuePerSessionCents | checkoutCompletionRate, rpsCents | bit-identical (same f64 division) |
 * | aovCents | aovCents | bit-identical when `convertedSessions === orders`; see rule A |
 * | completionRateAbsolute/Relative, rpsDeltaCents, aovDeltaCents | conversionLiftAbs/Rel, rpsLiftCents, aovLiftCents | bit-identical |
 * | rpsRelative, aovRelative | derived: Convert lift / Convert control metric | Convert omits them (rule B) |
 * | completionZScore | zScore | identical when defined. Convert emits z=0, p=1 where TS emits null (rule C) |
 * | completionPValue | pValue (`libm::erfc`, ~1 ulp) | TS uses A&S 7.1.26 erfc (abs err < 1.5e-7). Observed |Δp| ≤ ~1e-7 |
 * | rpsPValue | rpsLiftPValue | Convert: Welch t-test, Student-t tail with Welch–Satterthwaite df. TS: normal z tail. Material for small n (e.g. n=100: 5.0e-6 vs 2.5e-6) and converges as df→∞ |
 * | rpsZScore | derived Welch statistic (rule D) | Convert computes but does not emit it |
 * | bayesianProbToBeatControl | bayesianWinProbability | Convert: exact Beta posterior by Gauss–Legendre quadrature (err < 1e-11). TS: normal approximation (err ~1e-4 at n=100, larger for tiny or extreme samples) |
 * | isStatisticallySignificant | isStatisticallySignificant + Reviews sample floor (rule E) | Convert: `pValue < 0.05`. Reviews also requires ≥30 sessions per arm |
 *
 * Adapter rules. These are the only places where host code fills or reshapes a value.
 * - A. Convert's `orders` is a conversion count and must be ≤ exposures, so the adapter sends
 *   Reviews' `convertedSessions ?? orders`, clamped to `[0, sessions]` as in `variantRates`. When a
 *   variant has repeat orders (`orders !== convertedSessions`), Convert's AOV divides by converted
 *   sessions rather than orders. For those rows only, aovCents and aovDeltaCents come from the
 *   host's `variantRates`.
 * - B. Relative RPS and AOV lifts are Convert's absolute lift divided by Convert's control metric.
 *   The result is null when that metric is 0, matching TS.
 * - C. When either arm has 0 sessions, or the pooled conversion rate is 0 or 1, the standard error
 *   is 0. Convert then reports `zScore: 0, pValue: 1` and TS reports `null, null`. The adapter
 *   projects these cases to null.
 * - D. Convert's RPS standard error, √(s²_t/n_t + s²_c/n_c) built from the same zero-filled
 *   Σx² − (Σx)²/n, is the same quantity as TS `rpsVariance`. The adapter recomputes the statistic
 *   from inputs only when Convert returned an rpsLiftPValue, so z and p are null together. Convert
 *   returns null when either arm has fewer than 2 sessions or zero per-session variance. Because
 *   non-converting sessions count as zeros, that happens only at 0% conversion or at 100%
 *   conversion with a constant order value. TS returns non-null when exactly one arm is in that
 *   state, for example a control that never converted. That divergence is kept, not hidden.
 * - E. `isStatisticallySignificant` applies Reviews' policy, `isCompletionSignificant` (p < 0.05
 *   and ≥30 sessions per arm), to Convert's p-value. The adapter asserts that this never claims
 *   significance where Convert did not.
 * - F. `revenueSqSumCents` goes to Convert as `sumSquaredRevenueCents` only when it is a safe
 *   integer inside Convert's Cauchy–Schwarz bounds (`R²/k ≤ S ≤ R²`). Otherwise it is omitted,
 *   and the RPS test is then null rather than an error.
 * - G. Without a resolvable control or at least one treatment, Convert's lift endpoint is
 *   undefined (it requires both). Such reports carry no comparisons. Their descriptive rates come
 *   from `variantRates`, which uses the same formulas.
 * - H. Reviews validates counts before replacing orders with converted sessions. Convert rejects
 *   negative or fractional revenue, revenue with zero conversions and blank or duplicate keys
 *   when computing a comparison. The adapter throws on these errors.
 *
 * Minimal additive Convert change needed for full field parity (no behaviour change): emit
 * `rpsLiftTStat` and `rpsLiftDf` next to `rpsLiftPValue`, and `conversionLiftDefined`
 * (`se > 0`). Rule D's host recomputation and rule C's null projection could then be removed.
 * Matching TS's numeric p-values or Bayesian probability would mean replacing TS's
 * approximations with Convert's exact ones. That is a Reviews-side change, not a Convert one.
 */
import { assertCheckoutExperimentInputs } from "./checkout-cro.ts";
import {
  isCompletionSignificant,
  resolveExperimentVariants,
  variantRates,
  type ExperimentLiftReport,
  type VariantAggregateInput,
  type VariantLiftComparison,
  type VariantLiftMetrics,
} from "./cro-stats.ts";
import { validReport, type CheckoutExperimentKernel } from "./experiment-kernel.ts";

export const CONVERT_WASM_KERNEL_VERSION = 1n;
/** Largest JSON response the host will copy out of linear memory. */
export const CONVERT_WASM_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** Largest JSON request the host will copy into linear memory. */
export const CONVERT_WASM_MAX_REQUEST_BYTES = 4 * 1024 * 1024;

export type ConvertJsonExport = "assign_bucket_json" | "compute_lift_json";
export type WasmBytes = Uint8Array | ArrayBuffer | ArrayBufferView;

/** Minimal structural view of Node's `WebAssembly` global (absent from `@types/node`). */
interface WasmMemoryLike {
  readonly buffer: ArrayBuffer;
}
interface WasmGlobal {
  instantiate(
    bytes: WasmBytes,
    imports: Record<string, never>,
  ): Promise<{ instance: { exports: Record<string, unknown> } }>;
}

function wasmGlobal(): WasmGlobal {
  const runtime = (globalThis as { WebAssembly?: WasmGlobal }).WebAssembly;
  if (!runtime) throw new Error("WebAssembly is unavailable in this runtime");
  return runtime;
}

/** The raw ABI surface of `convert_kernel.wasm` that this bridge uses. */
export interface ConvertWasmExports {
  readonly memory: WasmMemoryLike;
  kernel_version(): bigint;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  assign_bucket_json(ptr: number, len: number): bigint;
  compute_lift_json(ptr: number, len: number): bigint;
}

export interface ConvertWasmInstance {
  readonly kernelVersion: bigint;
  /**
   * Encode `input` as UTF-8 JSON, call `exportName`, and return the parsed response. Both the
   * input and the output buffers are always freed. Throws on an `{"error": ...}` envelope.
   */
  callJson(exportName: ConvertJsonExport, input: unknown): unknown;
}

export class ConvertWasmError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ConvertWasmError";
  }
}

const REQUIRED_FUNCTIONS = [
  "kernel_version",
  "alloc",
  "dealloc",
  "assign_bucket_json",
  "compute_lift_json",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateExports(exports: Record<string, unknown>): ConvertWasmExports {
  const missing: string[] = REQUIRED_FUNCTIONS.filter(
    (name) => typeof exports[name] !== "function",
  );
  const memory = exports.memory;
  if (!isRecord(memory) || !(memory.buffer instanceof ArrayBuffer)) missing.unshift("memory");
  if (missing.length > 0)
    throw new ConvertWasmError(`convert_kernel.wasm is missing exports: ${missing.join(", ")}`);
  return exports as unknown as ConvertWasmExports;
}

/**
 * Wrap an already-instantiated export object. `instantiateConvertWasm` uses this; tests use it
 * to inject counting or fake exports.
 */
export function createConvertWasmInstance(exports: Record<string, unknown>): ConvertWasmInstance {
  const abi = validateExports(exports);
  const kernelVersion = abi.kernel_version();
  if (kernelVersion !== CONVERT_WASM_KERNEL_VERSION)
    throw new ConvertWasmError(
      `Unsupported convert_kernel.wasm version ${String(kernelVersion)} (expected ${CONVERT_WASM_KERNEL_VERSION})`,
    );

  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  // A trap such as a Rust panic → `unreachable` can leave the guest allocator inconsistent.
  // Refuse further calls rather than risk silent corruption.
  let poisoned: unknown = null;

  function guestRange(ptr: number, len: number): Uint8Array {
    const buffer = abi.memory.buffer;
    if (ptr === 0 || len === 0 || ptr + len > buffer.byteLength) {
      poisoned = new ConvertWasmError("convert_kernel.wasm returned an out-of-bounds buffer");
      throw poisoned;
    }
    return new Uint8Array(buffer, ptr, len);
  }

  function callJson(exportName: ConvertJsonExport, input: unknown): unknown {
    if (poisoned !== null)
      throw new ConvertWasmError("convert_kernel.wasm instance is poisoned by an earlier trap", {
        cause: poisoned,
      });
    if (exportName !== "assign_bucket_json" && exportName !== "compute_lift_json")
      throw new ConvertWasmError(`Unknown export ${exportName}`);
    const fn = abi[exportName];
    const json = JSON.stringify(input);
    if (json === undefined) throw new ConvertWasmError("Input is not JSON-serializable");
    const bytes = encoder.encode(json);
    if (bytes.byteLength > CONVERT_WASM_MAX_REQUEST_BYTES)
      throw new ConvertWasmError("Request exceeds the convert_kernel.wasm size ceiling");

    let inPtr: number | null = null;
    let outPtr: number | null = null;
    let outLen = 0;
    let text: string;
    try {
      const inputPtr = abi.alloc(bytes.byteLength) >>> 0;
      guestRange(inputPtr, bytes.byteLength).set(bytes);
      inPtr = inputPtr;
      const packed = fn.call(abi, inPtr, bytes.byteLength);
      if (typeof packed !== "bigint")
        throw new ConvertWasmError(`${exportName} did not return a packed u64`);
      // wasm i64 arrives as a signed BigInt; reinterpret as u64 before unpacking.
      const word = BigInt.asUintN(64, packed);
      const resultPtr = Number(word >> 32n);
      outLen = Number(word & 0xffff_ffffn);
      // Only register a distinct, valid result for deallocation. The Rust ABI owns two boxes.
      const view = guestRange(resultPtr, outLen);
      if (resultPtr < inPtr + bytes.byteLength && inPtr < resultPtr + outLen) {
        poisoned = new ConvertWasmError("WASM input and output buffers overlap");
        throw poisoned;
      }
      outPtr = resultPtr;
      if (outLen > CONVERT_WASM_MAX_RESPONSE_BYTES)
        throw new ConvertWasmError(
          `${exportName} response of ${outLen} bytes exceeds the ${CONVERT_WASM_MAX_RESPONSE_BYTES}-byte ceiling`,
        );
      try {
        text = decoder.decode(view);
      } catch (error) {
        throw new ConvertWasmError(`${exportName} returned invalid UTF-8`, { cause: error });
      }
    } catch (error) {
      if (!(error instanceof ConvertWasmError)) poisoned = error;
      throw error instanceof ConvertWasmError
        ? error
        : new ConvertWasmError(`${exportName} trapped`, { cause: error });
    } finally {
      for (const [ptr, len] of [
        [outPtr, outLen],
        [inPtr, bytes.byteLength],
      ] as const) {
        if (ptr === null) continue;
        try {
          abi.dealloc(ptr, len);
        } catch (error) {
          poisoned ??= error;
        }
      }
    }

    if (poisoned !== null)
      throw new ConvertWasmError("WASM deallocation failed", { cause: poisoned });
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw new ConvertWasmError(`${exportName} returned invalid JSON`, { cause: error });
    }
    if (isRecord(value) && "error" in value)
      throw new ConvertWasmError(
        `${exportName} rejected input: ${typeof value.error === "string" ? value.error : JSON.stringify(value.error)}`,
      );
    return value;
  }

  return { kernelVersion, callJson };
}

export async function instantiateConvertWasm(wasmBytes: WasmBytes): Promise<ConvertWasmInstance> {
  const { instance } = await wasmGlobal().instantiate(wasmBytes, {});
  return createConvertWasmInstance(instance.exports);
}

// ---------------------------------------------------------------------------------------------
// Bucket / exposure hash

const HEX64 = /^[0-9a-f]{64}$/;

function assignSubject(
  instance: ConvertWasmInstance,
  tenantSecret: string,
  tenantId: string,
  experimentId: string,
  subjectToken: string,
): { bucket: number; exposureHash: string } {
  assertCheckoutExperimentInputs(tenantSecret, tenantId, experimentId, subjectToken);
  // A single 100-weight running variant makes Convert return the raw HMAC bucket. Variant
  // selection stays with the Reviews caller (`assignExperimentVariant`).
  const result = instance.callJson("assign_bucket_json", {
    tenantSecret,
    tenantId,
    subjectToken,
    experiment: {
      experimentId,
      status: "running",
      variants: [{ variantKey: "bucket", weight: 100, isHoldout: false }],
    },
  });
  if (
    !isRecord(result) ||
    result.assigned !== true ||
    result.experimentId !== experimentId ||
    typeof result.bucket !== "number" ||
    !Number.isInteger(result.bucket) ||
    result.bucket < 0 ||
    result.bucket > 99
  )
    throw new ConvertWasmError("Invalid WASM bucket");
  if (typeof result.exposureHash !== "string" || !HEX64.test(result.exposureHash))
    throw new ConvertWasmError("Invalid WASM exposure hash");
  return { bucket: result.bucket, exposureHash: result.exposureHash };
}

// ---------------------------------------------------------------------------------------------
// Lift

interface ConvertArmInput {
  variantKey: string;
  exposures: number;
  orders: number;
  accepts: 0;
  revenueCents: number;
  sumSquaredRevenueCents?: number;
}

/** Rule F: forward the squared sum only inside Convert's Cauchy–Schwarz bounds. */
function squaredSum(input: VariantAggregateInput, conversions: number): number | undefined {
  const squares = input.revenueSqSumCents;
  if (!Number.isSafeInteger(squares) || squares < 0 || !Number.isSafeInteger(input.revenueCents))
    return undefined;
  const revenue = BigInt(input.revenueCents);
  const s = BigInt(squares);
  return s <= revenue * revenue && s * BigInt(conversions) >= revenue * revenue
    ? squares
    : undefined;
}

export function toConvertArm(input: VariantAggregateInput): ConvertArmInput {
  const { convertedSessions } = variantRates(input);
  const arm: ConvertArmInput = {
    variantKey: input.variantKey,
    exposures: input.sessions,
    orders: convertedSessions,
    accepts: 0,
    revenueCents: input.revenueCents,
  };
  const squares = squaredSum(input, convertedSessions);
  if (squares !== undefined) arm.sumSquaredRevenueCents = squares;
  return arm;
}

function finite(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new ConvertWasmError(`Invalid WASM lift field ${field}`);
  return value;
}

function nullableFinite(value: unknown, field: string): number | null {
  return value === null ? null : finite(value, field);
}

function probabilityField(value: unknown, field: string): number {
  const p = finite(value, field);
  if (p < 0 || p > 1) throw new ConvertWasmError(`Invalid WASM lift field ${field}`);
  return p;
}

/** Zero-filled per-session RPS variance of the mean, s²/n, the quantity Convert and TS share. */
function rpsVarianceOfMean({
  sessions: n,
  revenueCents,
  revenueSqSumCents,
}: VariantAggregateInput) {
  return Math.max(0, revenueSqSumCents - (revenueCents * revenueCents) / n) / (n * (n - 1));
}

/** Rule D: Welch statistic, Δ / √(s²_t/n_t + s²_c/n_c). */
function welchStatistic(
  delta: number,
  treatment: VariantAggregateInput,
  control: VariantAggregateInput,
) {
  const se = Math.sqrt(rpsVarianceOfMean(treatment) + rpsVarianceOfMean(control));
  return se > 0 ? delta / se : null;
}

function descriptive(input: VariantAggregateInput, liftVsControl: VariantLiftComparison | null) {
  const rates = variantRates(input);
  return {
    variantKey: input.variantKey,
    sessions: input.sessions,
    orders: input.orders,
    revenueCents: input.revenueCents,
    completionRate: rates.completionRate,
    revenuePerSessionCents: rates.revenuePerSessionCents,
    aovCents: rates.aovCents,
    liftVsControl,
  } satisfies VariantLiftMetrics;
}

function project(
  input: VariantAggregateInput,
  control: VariantAggregateInput,
  controlMetrics: Record<string, unknown>,
  arm: Record<string, unknown> | null,
): VariantLiftMetrics {
  const metrics = arm ?? controlMetrics;
  const repeatOrders = variantRates(input).convertedSessions !== input.orders;
  const controlRepeat = variantRates(control).convertedSessions !== control.orders;
  const hostRates = variantRates(input);
  const completionRate = probabilityField(metrics.checkoutCompletionRate, "checkoutCompletionRate");
  const revenuePerSessionCents = finite(metrics.rpsCents, "rpsCents");
  const aovCents = repeatOrders ? hostRates.aovCents : finite(metrics.aovCents, "aovCents");
  if (arm === null) {
    return { ...descriptive(input, null), completionRate, revenuePerSessionCents, aovCents };
  }

  const controlRps = finite(controlMetrics.rpsCents, "control.rpsCents");
  const controlAov = controlRepeat
    ? variantRates(control).aovCents
    : finite(controlMetrics.aovCents, "control.aovCents");
  const rpsDeltaCents = finite(arm.rpsLiftCents, "rpsLiftCents");
  const aovDeltaCents =
    repeatOrders || controlRepeat
      ? aovCents - controlAov
      : finite(arm.aovLiftCents, "aovLiftCents");

  // Rule C: Convert's z=0/p=1 placeholder for a zero standard error becomes null, as in TS.
  const conversions = variantRates(control).convertedSessions + hostRates.convertedSessions;
  const exposures = control.sessions + input.sessions;
  const conversionTestDefined =
    control.sessions > 0 && input.sessions > 0 && conversions > 0 && conversions < exposures;
  const z = finite(arm.zScore, "zScore");
  const p = probabilityField(arm.pValue, "pValue");
  const completionZScore = conversionTestDefined ? z : null;
  const completionPValue = conversionTestDefined ? p : null;

  const rpsPValue =
    arm.rpsLiftPValue === null ? null : probabilityField(arm.rpsLiftPValue, "rpsLiftPValue");
  const rpsZScore = rpsPValue === null ? null : welchStatistic(rpsDeltaCents, input, control);

  const convertSignificant = arm.isStatisticallySignificant;
  if (typeof convertSignificant !== "boolean")
    throw new ConvertWasmError("Invalid WASM lift field isStatisticallySignificant");
  const isStatisticallySignificant = isCompletionSignificant(
    completionPValue,
    control.sessions,
    input.sessions,
  );
  if (isStatisticallySignificant && !convertSignificant)
    throw new ConvertWasmError("Convert and Reviews disagree on significance");

  return {
    ...descriptive(input, {
      completionRateRelative: nullableFinite(arm.conversionLiftRel, "conversionLiftRel"),
      completionRateAbsolute: finite(arm.conversionLiftAbs, "conversionLiftAbs"),
      rpsRelative: controlRps > 0 ? rpsDeltaCents / controlRps : null,
      rpsDeltaCents,
      aovRelative: controlAov > 0 ? aovDeltaCents / controlAov : null,
      aovDeltaCents,
      completionZScore,
      completionPValue,
      // A zero Welch SE yields null z. Keep z and p null together.
      rpsZScore,
      rpsPValue: rpsZScore === null ? null : rpsPValue,
      bayesianProbToBeatControl: probabilityField(
        arm.bayesianWinProbability,
        "bayesianWinProbability",
      ),
      isStatisticallySignificant,
    }),
    completionRate,
    revenuePerSessionCents,
    aovCents,
  };
}

/** Project Convert's `compute_lift_json` output into Reviews' {@link ExperimentLiftReport}. */
export function projectConvertLift(
  experimentId: string,
  controlVariantKey: string | null,
  aggregates: readonly VariantAggregateInput[],
  convertOutput: unknown,
): ExperimentLiftReport {
  const { sorted, control } = resolveExperimentVariants(aggregates, controlVariantKey);
  if (!control || sorted.length < 2) {
    return {
      experimentId,
      controlVariantKey: control?.variantKey ?? null,
      variants: sorted.map((v) => descriptive(v, null)),
    };
  }
  if (
    !isRecord(convertOutput) ||
    !isRecord(convertOutput.control) ||
    !Array.isArray(convertOutput.treatments)
  )
    throw new ConvertWasmError("Invalid WASM lift report");
  const controlMetrics = convertOutput.control;
  if (controlMetrics.variantKey !== control.variantKey)
    throw new ConvertWasmError("Invalid WASM lift report");
  const arms = new Map<string, Record<string, unknown>>();
  for (const arm of convertOutput.treatments) {
    if (!isRecord(arm) || typeof arm.variantKey !== "string" || arms.has(arm.variantKey))
      throw new ConvertWasmError("Invalid WASM lift report");
    arms.set(arm.variantKey, arm);
  }
  if (arms.size !== sorted.length - 1) throw new ConvertWasmError("Invalid WASM lift report");

  const report = {
    experimentId,
    controlVariantKey: control.variantKey,
    variants: sorted.map((v) => {
      if (v.variantKey === control.variantKey) return project(v, control, controlMetrics, null);
      const arm = arms.get(v.variantKey);
      if (!arm) throw new ConvertWasmError("Invalid WASM lift report");
      return project(v, control, controlMetrics, arm);
    }),
  };
  if (!validReport(report, experimentId, controlVariantKey, aggregates))
    throw new ConvertWasmError("Invalid WASM lift report");
  return report;
}

/** Build the `compute_lift_json` request, or null when Convert's lift is undefined (rule G). */
export function toConvertLiftInput(
  controlVariantKey: string | null,
  aggregates: readonly VariantAggregateInput[],
) {
  for (const { sessions, orders, convertedSessions } of aggregates) {
    if (
      !Number.isSafeInteger(sessions) ||
      sessions < 0 ||
      !Number.isSafeInteger(orders) ||
      orders < 0 ||
      (convertedSessions !== undefined &&
        (!Number.isSafeInteger(convertedSessions) || convertedSessions < 0))
    )
      throw new ConvertWasmError("Invalid counts in experiment aggregate");
  }
  const { sorted, control } = resolveExperimentVariants(aggregates, controlVariantKey);
  if (!control || sorted.length < 2) return null;
  return {
    control: toConvertArm(control),
    treatments: sorted.filter((v) => v !== control).map(toConvertArm),
  };
}

export function createConvertWasmExperimentKernel(
  instance: ConvertWasmInstance,
): CheckoutExperimentKernel {
  return {
    id: "convert-wasm-v1",
    runtime: "rust-wasm",
    computeBucket: (...args) => assignSubject(instance, ...args).bucket,
    computeExposureHash: (...args) => assignSubject(instance, ...args).exposureHash,
    computeLift(experimentId, controlVariantKey, aggregates) {
      const request = toConvertLiftInput(controlVariantKey, aggregates);
      const output = request === null ? null : instance.callJson("compute_lift_json", request);
      return projectConvertLift(experimentId, controlVariantKey, aggregates, output);
    },
  };
}

export async function loadConvertWasmExperimentKernel(
  wasmBytes: WasmBytes,
): Promise<CheckoutExperimentKernel> {
  return createConvertWasmExperimentKernel(await instantiateConvertWasm(wasmBytes));
}

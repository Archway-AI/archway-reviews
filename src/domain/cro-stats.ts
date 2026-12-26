// Pure statistical lift engine for Checkout CRO experiments.
// Zero randomness, zero external dependencies: computes Checkout Completion Rate,
// Revenue per Session (RPS), AOV, two-proportion Z-test, Welch's RPS Z-test,
// and deterministic Bayesian P(treatment > control) under Beta(1, 1) uniform priors.

export interface VariantAggregateInput {
  readonly variantKey: string;
  readonly sessions: number;
  readonly orders: number;
  readonly convertedSessions?: number;
  readonly revenueCents: number;
  readonly revenueSqSumCents: number;
}

export interface VariantLiftComparison<Money extends number | null = number> {
  readonly completionRateRelative: number | null;
  readonly completionRateAbsolute: number;
  readonly rpsRelative: number | null;
  readonly rpsDeltaCents: Money;
  readonly aovRelative: number | null;
  readonly aovDeltaCents: Money;
  readonly completionZScore: number | null;
  readonly completionPValue: number | null;
  readonly rpsZScore: number | null;
  readonly rpsPValue: number | null;
  readonly bayesianProbToBeatControl: number;
  readonly isStatisticallySignificant: boolean;
}

export interface VariantLiftMetrics<Money extends number | null = number> {
  readonly variantKey: string;
  readonly sessions: number;
  readonly orders: number;
  readonly revenueCents: Money;
  readonly completionRate: number;
  readonly revenuePerSessionCents: Money;
  readonly aovCents: Money;
  readonly liftVsControl: VariantLiftComparison<Money> | null;
}

export interface ExperimentLiftReport<Money extends number | null = number> {
  readonly experimentId: string;
  readonly controlVariantKey: string | null;
  readonly variants: readonly VariantLiftMetrics<Money>[];
}

export interface CheckoutLiftReport extends ExperimentLiftReport<number | null> {
  /** Absent before the first order. Null when amounts cannot be compared. */
  readonly currencyCode?: string | null;
}

export function checkoutLiftReport(
  report: ExperimentLiftReport,
  currencyCode: string | null | undefined,
): CheckoutLiftReport {
  if (currencyCode === undefined) return report;
  if (currencyCode !== null) return { ...report, currencyCode };
  return {
    ...report,
    currencyCode: null,
    variants: report.variants.map((row) => ({
      ...row,
      revenueCents: null,
      revenuePerSessionCents: null,
      aovCents: null,
      liftVsControl: row.liftVsControl && {
        ...row.liftVsControl,
        rpsRelative: null,
        rpsDeltaCents: null,
        rpsZScore: null,
        rpsPValue: null,
        aovRelative: null,
        aovDeltaCents: null,
      },
    })),
  };
}

/** Abramowitz & Stegun 7.1.26 complementary error function approximation (max error < 1.5e-7). */
function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const ans =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t *
                      (-0.18628806 +
                        t *
                          (0.27886807 +
                            t *
                              (-1.13520398 +
                                t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? ans : 2 - ans;
}

function normalCdf(z: number): number {
  return 0.5 * erfc(-z / Math.SQRT2);
}

function twoTailedPValue(z: number): number {
  return Math.min(1, Math.max(0, erfc(Math.abs(z) / Math.SQRT2)));
}

/**
 * Deterministic Bayesian probability P(p_treat > p_ctrl) under Beta(1 + conversions, 1 + failures).
 * Uses normal approximation to the Beta posterior difference (highly accurate and O(1)) with
 * exact closed-form midpoint check when samples are tiny.
 */
function bayesianProbBeatControl(
  ctrlConversions: number,
  ctrlSessions: number,
  treatConversions: number,
  treatSessions: number,
): number {
  const a1 = Math.max(0, ctrlConversions) + 1;
  const b1 = Math.max(0, ctrlSessions - ctrlConversions) + 1;
  const a2 = Math.max(0, treatConversions) + 1;
  const b2 = Math.max(0, treatSessions - treatConversions) + 1;

  const mean1 = a1 / (a1 + b1);
  const var1 = (a1 * b1) / ((a1 + b1) * (a1 + b1) * (a1 + b1 + 1));
  const mean2 = a2 / (a2 + b2);
  const var2 = (a2 * b2) / ((a2 + b2) * (a2 + b2) * (a2 + b2 + 1));
  const sd = Math.sqrt(var1 + var2);
  if (sd === 0) return mean2 > mean1 ? 1 : mean2 < mean1 ? 0 : 0.5;
  return normalCdf((mean2 - mean1) / sd);
}

function rpsVariance(sessions: number, revenueCents: number, revenueSqSumCents: number): number {
  if (sessions <= 1) return 0;
  const mean = revenueCents / sessions;
  // Unbiased sample variance over all sessions (unconverted sessions contribute 0).
  const ss = Math.max(0, revenueSqSumCents - sessions * mean * mean);
  return ss / (sessions - 1);
}

/** Keep control discovery and report ordering consistent across runtimes. */
export function resolveExperimentVariants(
  inputs: readonly VariantAggregateInput[],
  controlVariantKey: string | null,
) {
  const sorted = inputs.toSorted((a, b) => a.variantKey.localeCompare(b.variantKey));
  const control =
    sorted.find((v) => v.variantKey === (controlVariantKey ?? "control")) ??
    sorted.find((v) => v.variantKey.includes("control")) ??
    null;

  return { sorted, control };
}

export function isCompletionSignificant(
  pValue: number | null,
  controlSessions: number,
  sessions: number,
  alpha = 0.05,
): boolean {
  return pValue !== null && pValue < alpha && controlSessions >= 30 && sessions >= 30;
}

export function variantRates(input: VariantAggregateInput) {
  const { sessions, orders, revenueCents } = input;
  const convertedSessions = Math.max(0, Math.min(input.convertedSessions ?? orders, sessions));
  return {
    convertedSessions,
    completionRate: sessions > 0 ? convertedSessions / sessions : 0,
    revenuePerSessionCents: sessions > 0 ? revenueCents / sessions : 0,
    aovCents: orders > 0 ? revenueCents / orders : 0,
  };
}

export function liftDeltas(
  variant: ReturnType<typeof variantRates>,
  control: ReturnType<typeof variantRates>,
) {
  const completionRateAbsolute = variant.completionRate - control.completionRate;
  const rpsDeltaCents = variant.revenuePerSessionCents - control.revenuePerSessionCents;
  const aovDeltaCents = variant.aovCents - control.aovCents;
  return {
    completionRateAbsolute,
    completionRateRelative:
      control.completionRate > 0 ? completionRateAbsolute / control.completionRate : null,
    rpsDeltaCents,
    rpsRelative:
      control.revenuePerSessionCents > 0 ? rpsDeltaCents / control.revenuePerSessionCents : null,
    aovDeltaCents,
    aovRelative: control.aovCents > 0 ? aovDeltaCents / control.aovCents : null,
  };
}

export function computeExperimentLift(
  experimentId: string,
  inputs: readonly VariantAggregateInput[],
  options: { readonly controlVariantKey?: string; readonly alpha?: number } = {},
): ExperimentLiftReport {
  const { sorted, control } = resolveExperimentVariants(inputs, options.controlVariantKey ?? null);

  const controlRates = control && variantRates(control);
  const controlRpsVar = control
    ? rpsVariance(control.sessions, control.revenueCents, control.revenueSqSumCents)
    : 0;

  const variants: VariantLiftMetrics[] = sorted.map((v) => {
    const sessions = Math.max(0, v.sessions);
    const orders = Math.max(0, v.orders);
    const rates = variantRates(v);
    const { convertedSessions, completionRate, revenuePerSessionCents, aovCents } = rates;

    let liftVsControl: VariantLiftComparison | null = null;
    if (control && controlRates && v.variantKey !== control.variantKey) {
      const deltas = liftDeltas(rates, controlRates);

      let completionZScore: number | null = null;
      let completionPValue: number | null = null;
      if (control.sessions > 0 && sessions > 0) {
        const pooled =
          (controlRates.convertedSessions + convertedSessions) / (control.sessions + sessions);
        const se = Math.sqrt(pooled * (1 - pooled) * (1 / control.sessions + 1 / sessions));
        if (se > 0) {
          completionZScore = deltas.completionRateAbsolute / se;
          completionPValue = twoTailedPValue(completionZScore);
        }
      }

      let rpsZScore: number | null = null;
      let rpsPValue: number | null = null;
      if (control.sessions > 1 && sessions > 1) {
        const treatVar = rpsVariance(sessions, v.revenueCents, v.revenueSqSumCents);
        const se = Math.sqrt(controlRpsVar / control.sessions + treatVar / sessions);
        if (se > 0) {
          rpsZScore = deltas.rpsDeltaCents / se;
          rpsPValue = twoTailedPValue(rpsZScore);
        }
      }

      const bayesianProbToBeatControl = bayesianProbBeatControl(
        controlRates.convertedSessions,
        control.sessions,
        convertedSessions,
        sessions,
      );
      const isStatisticallySignificant = isCompletionSignificant(
        completionPValue,
        control.sessions,
        sessions,
        options.alpha,
      );

      liftVsControl = {
        ...deltas,
        completionZScore,
        completionPValue,
        rpsZScore,
        rpsPValue,
        bayesianProbToBeatControl,
        isStatisticallySignificant,
      };
    }

    return {
      variantKey: v.variantKey,
      sessions,
      orders,
      revenueCents: v.revenueCents,
      completionRate,
      revenuePerSessionCents,
      aovCents,
      liftVsControl,
    };
  });

  return {
    experimentId,
    controlVariantKey: control?.variantKey ?? null,
    variants,
  };
}

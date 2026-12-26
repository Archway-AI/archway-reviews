export const FIT_LIMIT = 500;
export const FIT_MIN_REVIEWS = 10;
export const FIT_MIN_MATCHES = 3;
export const FIT_MIN_NARROW = 3;

export function supportsFitComparison(period: {
  readonly sampled: number;
  readonly matched: number;
  readonly truncated: boolean;
}) {
  return (
    !period.truncated &&
    period.sampled >= FIT_MIN_REVIEWS &&
    period.sampled <= FIT_LIMIT &&
    period.matched >= FIT_MIN_MATCHES &&
    period.matched <= period.sampled
  );
}

export function hasNarrowSample(sampled: number, narrow: number) {
  return (
    sampled >= FIT_MIN_REVIEWS &&
    sampled <= FIT_LIMIT &&
    narrow >= FIT_MIN_NARROW &&
    narrow <= sampled
  );
}

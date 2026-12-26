export const FIT_LIMIT = 500;
export const FIT_MIN_REVIEWS = 10;
export const FIT_MIN_MATCHES = 3;
export const FIT_MIN_NARROW = 3;

interface FitCounts {
  sampled: number;
  matched: number;
  truncated: boolean;
  mentions: { narrow: number; standard: number; wide: number };
}

function supportsFitComparison(period: FitCounts) {
  return (
    !period.truncated && period.sampled >= FIT_MIN_REVIEWS && period.matched >= FIT_MIN_MATCHES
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

export function compareFitCounts(current: FitCounts, previous: FitCounts) {
  const insufficient = current.matched < FIT_MIN_MATCHES;
  const mixed =
    current.mentions.narrow > 0 && current.mentions.standard + current.mentions.wide > 0;
  const comparable = supportsFitComparison(current) && supportsFitComparison(previous);
  const difference = comparable
    ? current.mentions.narrow / current.sampled - previous.mentions.narrow / previous.sampled
    : null;
  return {
    status: insufficient
      ? ("insufficient" as const)
      : mixed
        ? ("mixed" as const)
        : ("mentions" as const),
    narrowShareChangePoints: difference === null ? null : Math.round(difference * 1000) / 10,
    recurringNarrowFit:
      comparable &&
      hasNarrowSample(current.sampled, current.mentions.narrow) &&
      hasNarrowSample(previous.sampled, previous.mentions.narrow),
    fallback: insufficient ? ("read_reviews" as const) : null,
  };
}

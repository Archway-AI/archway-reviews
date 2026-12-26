import { redactPiiForAi } from "./qa-and-ai.ts";

export const FIT_LIMIT = 500;
export const FIT_PERIOD = 28 * 86400000;
export interface FitReview {
  id: string;
  revision: number;
  body: string;
}
export type FitSignal = "narrow" | "wide" | "standard";
const rules: Record<FitSignal, RegExp> = {
  narrow:
    /\b(?:(?:runs?|fits?|felt|feel[s]?|is|was|very|too|quite|slightly|bit) (?:a bit |too |very )?narrow|narrow (?:fit|toe ?box|width)|tight (?:across|around|in) (?:the |my )?(?:toes|toe ?box|forefoot))\b/i,
  wide: /\b(?:(?:runs?|fits?|felt|feels?|is|was|very|too|quite|slightly|bit) (?:a bit |too |very )?wide|roomy (?:fit|toe ?box)|plenty of toe room)\b/i,
  standard:
    /\b(?:normal width|regular width|standard width|true to width|width (?:is|was) (?:perfect|just right))\b/i,
};
// Exact excerpts only. A weak, negated or hypothetical phrase should not count as a complaint.
export function fitExcerpts(body: string) {
  const found = new Map<FitSignal, string>();
  for (const sentence of body.split(/(?<=[.!?])\s+|[\r\n]+/u)) {
    const quote = sentence.trim();
    if (
      !quote ||
      quote.length > 240 ||
      /[?@<>]|https?:|www\./i.test(quote) ||
      /\b(?:not|never|no|if|might|wish|would|expected|thought|usually|normally|my feet|narrow feet|wide feet|other shoes|used to)\b|n['’]t\b/i.test(
        quote,
      ) ||
      redactPiiForAi(quote) !== quote
    )
      continue;
    for (const signal of Object.keys(rules) as FitSignal[]) {
      if (!found.has(signal) && rules[signal].test(quote)) found.set(signal, quote);
    }
  }
  return found;
}

export function fitWindow(rows: readonly FitReview[], end: number) {
  const mentions = { narrow: 0, wide: 0, standard: 0 };
  const citations: { reviewId: string; revision: number; quote: string; signal: FitSignal }[] = [];
  let matched = 0;
  const sample = rows.slice(0, FIT_LIMIT);
  for (const row of sample) {
    const signals = fitExcerpts(row.body);
    if (signals.size) matched++;
    for (const [signal, quote] of signals) {
      if (++mentions[signal] <= 3)
        citations.push({ reviewId: row.id, revision: row.revision, signal, quote });
    }
  }
  return {
    from: new Date(end - FIT_PERIOD).toISOString(),
    untilExclusive: new Date(end).toISOString(),
    sampled: sample.length,
    truncated: rows.length > FIT_LIMIT,
    matched,
    mentions,
    citations,
  };
}

export function compareFit(
  current: ReturnType<typeof fitWindow>,
  previous: ReturnType<typeof fitWindow>,
) {
  const insufficient = current.matched < 3;
  const mixed =
    current.mentions.narrow > 0 && current.mentions.standard + current.mentions.wide > 0;
  const comparable =
    !current.truncated && !previous.truncated && current.sampled >= 10 && previous.sampled >= 10;
  const difference = comparable
    ? current.mentions.narrow / current.sampled - previous.mentions.narrow / previous.sampled
    : null;
  return {
    topic: "width" as const,
    language: "en" as const,
    current,
    previous,
    status: insufficient
      ? ("insufficient" as const)
      : mixed
        ? ("mixed" as const)
        : ("mentions" as const),
    narrowShareChangePoints: difference === null ? null : Math.round(difference * 1000) / 10,
    recurringNarrowFit: comparable && current.mentions.narrow >= 3 && previous.mentions.narrow >= 3,
    fallback: insufficient ? ("read_reviews" as const) : null,
  };
}

export type FitEvidence = ReturnType<typeof compareFit>;

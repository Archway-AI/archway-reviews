import { spanishFitExcerpts } from "./fit-spanish.ts";
import { isSafeAiExcerpt } from "./qa-and-ai.ts";
import { isSafeKey } from "./safe-key.ts";
import { FIT_LIMIT, FIT_MIN_REVIEWS, hasNarrowSample } from "./fit-thresholds.ts";

export { FIT_LIMIT };
export const FIT_PERIOD = 28 * 86400000;
export interface FitReview {
  id: string;
  revision: number;
  body: string;
  variantId?: string | null;
}
interface VariantSample {
  sampled: number;
  narrow: number;
}
export interface RecurringFitVariant {
  variantId: string;
  current: VariantSample;
  previous: VariantSample;
}
export type FitLanguage = "en" | "es";
export type FitSignal = "narrow" | "wide" | "standard";
// Match the start of a clause so an unrelated subject ("the packaging was narrow")
// cannot leave behind a free-floating "was narrow" match.
const product =
  /^(?:(?:(?:the|these|this|my) )?(?:boots?|shoes?|sneakers?|fit|toe[ -]?box|forefoot|width)|it|these|they|this) /;
const predicate = /^(?:runs?|fits?|felt|feels?|is|are|was|were) /;
const degree = /^(?:(?:a bit|a little|quite|slightly|very) (?:too )?|too )/;
const uncertain =
  /\b(?:not|never|no|neither|nor|if|might|could|may|maybe|perhaps|possibly|wish|would|expected|thought|usually|normally|other shoes|used to|said|told|according to|previous|worried|whether|enough|rather than)\b|n['’]t\b/i;

// Skip postal cues and unexplained digits. A clearly marked shoe size can still be useful.
function privateDetails(quote: string): boolean {
  if (
    /[?#]|\bp\.o\.|\b(?:order|invoice|contact|receipt|tracking|address|postcode|apartment|postal|po box|i live at|deliver to)\b/i.test(
      quote,
    )
  )
    return true;
  return /\p{Nd}/u.test(quote) && /\p{Nd}/u.test(quote.replace(/\bsize \d{1,2}(?:\.\d)?\b/gi, ""));
}

function clauseSignal(clause: string, continuation: boolean): FitSignal | null {
  if (
    /^(?:the )?width (?:is|was|feels?|felt) (?:perfect|just right|normal|standard)\b/.test(clause)
  )
    return "standard";
  if (/^(?:my )?toes (?:feel|felt|are|were) (?:squished|squeezed|cramped|pinched)\b/.test(clause))
    return "narrow";
  if (
    /^(?:(?:my )?toes have plenty of room|(?:lots|plenty) of (?:toe room|room for (?:my |the )?toes))\b/.test(
      clause,
    )
  )
    return "wide";

  const subjectless = clause.replace(/^i (?:found|find) (?:that )?/, "").replace(product, "");
  const description = subjectless.replace(predicate, "").replace(degree, "");
  if (/^(?:has|have) a narrow (?:fit|toe[ -]?box)\b/.test(subjectless)) return "narrow";
  if (/^(?:has|have) a roomy (?:fit|toe[ -]?box)\b/.test(subjectless)) return "wide";
  if (/^(?:(?:regular|normal|standard) width|true to width)\b/.test(description)) return "standard";
  if (
    /^(?:narrow (?:fit|toe[ -]?box|width)|(?:tight|snug) (?:across|around|in|through) (?:the |my )?(?:toes|toe[ -]?box|forefoot)|(?:pinch(?:es)?|squeezes?) (?:my |the )?(?:toes|forefoot))\b/.test(
      description,
    )
  )
    return "narrow";
  if (/^roomy (?:fit|toe[ -]?box)\b/.test(description)) return "wide";
  // A detached adjective after a conjunction may describe a different subject. Require the
  // product again. A following noun ("wide selection") also changes what the adjective means.
  if (description !== subjectless && (!continuation || product.test(clause))) {
    const width =
      /^(narrow|wide)(?=$|[.!]| (?:at|on|in|for|across|around|through|near|towards?|especially|only)\b)/.exec(
        description,
      )?.[1];
    if (width === "narrow" || width === "wide") return width;
    if (/^(?:the |my )?toe[ -]?box /.test(clause)) {
      if (/^cramped\b/.test(description)) return "narrow";
      if (/^roomy\b/.test(description)) return "wide";
    }
  }
  return null;
}

// Exact excerpts only. A weak, negated or hypothetical phrase should not count as a complaint.
export function fitExcerpts(body: string, language: FitLanguage = "en") {
  if (language === "es") return spanishFitExcerpts(body);
  const found = new Map<FitSignal, string>();
  // Most reviews have no relevant terms. Avoid splitting or normalizing those bodies.
  if (!/\b(?:narrow|wide|width|roomy|toes|toe[ -]?box|forefoot|room)\b/i.test(body)) return found;
  // A sentence about a previous pair can look conclusive when detached from its correction.
  if (
    /\b(?:wrong (?:item|product|pair|size)|(?:old|previous|other|different) (?:item|product|pair|shoes|boots)|i take (?:that|it) back)\b/i.test(
      body,
    )
  )
    return found;
  for (const sentence of body.split(/(?<=[.!?])\s+/u)) {
    const quote = sentence.trim();
    if (!quote || quote.length > 240 || privateDetails(quote) || uncertain.test(quote)) continue;
    let checked = false;
    const clauses = quote.toLowerCase().split(/[,;:]\s*|\b(?:but|and|yet)\s+/);
    for (const [index, clause] of clauses.entries()) {
      const signal = clauseSignal(clause.trim(), index > 0);
      if (!signal || found.has(signal)) continue;
      if (!checked && !isSafeAiExcerpt(quote)) break;
      checked = true;
      found.set(signal, quote);
    }
  }
  return found;
}

function measureWindow(
  rows: readonly FitReview[],
  end: number,
  byVariant: Map<string, VariantSample> | null,
  language: FitLanguage,
) {
  const mentions = { narrow: 0, wide: 0, standard: 0 };
  const citations: { reviewId: string; revision: number; quote: string; signal: FitSignal }[] = [];
  let matched = 0;
  const sample = rows.slice(0, FIT_LIMIT);
  for (const row of sample) {
    const signals = fitExcerpts(row.body, language);
    if (byVariant && row.variantId && isSafeKey(row.variantId)) {
      const counts = byVariant.get(row.variantId) ?? { sampled: 0, narrow: 0 };
      counts.sampled++;
      if (signals.has("narrow")) counts.narrow++;
      byVariant.set(row.variantId, counts);
    }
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

export function fitWindow(rows: readonly FitReview[], end: number, language: FitLanguage = "en") {
  return measureWindow(rows, end, null, language);
}

export function compareFit(
  current: ReturnType<typeof fitWindow>,
  previous: ReturnType<typeof fitWindow>,
  language: FitLanguage = "en",
) {
  const minimumMatches = 3;
  const insufficient = current.matched < minimumMatches;
  const mixed =
    current.mentions.narrow > 0 && current.mentions.standard + current.mentions.wide > 0;
  const comparable =
    !insufficient &&
    previous.matched >= minimumMatches &&
    !current.truncated &&
    !previous.truncated &&
    current.sampled >= FIT_MIN_REVIEWS &&
    previous.sampled >= FIT_MIN_REVIEWS;
  const difference = comparable
    ? current.mentions.narrow / current.sampled - previous.mentions.narrow / previous.sampled
    : null;
  return {
    topic: "width" as const,
    language,
    current,
    previous,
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

export type FitEvidence = ReturnType<typeof compareFit>;
export type MerchantFitEvidence = FitEvidence & { recurringVariants?: RecurringFitVariant[] };

export function merchantFitReport(
  recent: readonly FitReview[],
  earlier: readonly FitReview[],
  end: number,
  language: FitLanguage = "en",
): MerchantFitEvidence {
  if (recent.length > FIT_LIMIT || earlier.length > FIT_LIMIT) {
    return compareFit(
      fitWindow(recent, end, language),
      fitWindow(earlier, end - FIT_PERIOD, language),
      language,
    );
  }
  const now = new Map<string, VariantSample>();
  const before = new Map<string, VariantSample>();
  const evidence = compareFit(
    measureWindow(recent, end, now, language),
    measureWindow(earlier, end - FIT_PERIOD, before, language),
    language,
  );
  const recurringVariants: RecurringFitVariant[] = [];
  for (const [variantId, current] of now) {
    const previous = before.get(variantId);
    if (
      previous &&
      hasNarrowSample(current.sampled, current.narrow) &&
      hasNarrowSample(previous.sampled, previous.narrow)
    ) {
      recurringVariants.push({ variantId, current, previous });
    }
  }
  return { ...evidence, recurringVariants };
}

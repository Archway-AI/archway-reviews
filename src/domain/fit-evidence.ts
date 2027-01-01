import { spanishFitExcerpts } from "./fit-spanish.ts";
import { isSafeAiExcerpt } from "./qa-and-ai.ts";
import { isSafeKey } from "./safe-key.ts";
import { FIT_LIMIT, compareFitCounts, hasNarrowSample } from "./fit-thresholds.ts";

export { FIT_LIMIT };
export const FIT_DOMAIN = "footwear" as const;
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
  /^(?:(?:(?:the|these|this|my|both) )?(?:(?:left|right) )?(?:boots?|shoes?|sneakers?|trainers?|flats?|sandals?|loafers?|clogs?|fit|toe[ -]?box|heel cup|forefoot|midfoot|width)|it|these|they|this) /;
const observer = /^(?:i (?:found|find) (?:that )?|on my feet )/;
const namedShoe =
  /^(?:(?:the|my|this|these|both) )?(?:(left|right) )?(boot|shoe|sneaker|trainer|flat|sandal|loafer|clog)s? /;
const predicate = /^(?:runs?|fits?|felt|feels?|is|are|was|were) /;
const degree = /^(?:(?:a bit|a little|quite|slightly|very|really|way) (?:too )?|too )/;
const uncertain =
  /\b(?:not|never|no|neither|nor|if|might|could|may|maybe|perhaps|possibly|wish|would|expected|thought|usually|normally|other shoes|used to|said|says?|heard|told|according to|previous|worried|whether|enough|rather than)\b|n['’]t\b/i;

const differentProduct =
  /\b(?:wrong\s+size|(?:wrong|old|previous|other|another|different)\s+(?:ones?|items?|products?|pairs?|shoes?|boots?|models?|styles?|sneakers?|trainers?|flats?|sandals?|loafers?|clogs?))\b/i;
const correction =
  /\b(?:correction|scratch (?:that|my (?:review|comment))|i\s+was\s+(?:wrong|mistaken)|i\s+(?:retract|withdraw)|(?:i\s+am|i['’]m)\s+(?:wrong|mistaken|retracting|withdrawing))\b/i;
const takeBack = /\b(?:i\s+(?:take|took)|(?:i\s+am|i['’]m)\s+taking)\s+(?:that|it)\s+back\b/i;
const disregard =
  /\b(?:disregard|ignore|(?:take|taking|took)\s+back|retract(?:ing|ed)?|withdraw(?:ing|n)?)\s+(?:(?:that|this|it)(?=\s*(?:$|[.,!?;:]))|what\s+i\s+said|(?:my|the|this|that)\s+(?:(?:previous|earlier|last|original)\s+)?(?:review|comment|statement|feedback|above))\b/i;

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

function shoeArea(text: string) {
  return /\b(heel|forefoot|midfoot|toes|toe[ -]?box)\b/.exec(text)?.[1]?.replace(/[ -]/g, "");
}

function clauseSignal(clause: string, continuation: boolean): FitSignal | null {
  if (
    /^(?:the )?width (?:is|was|feels?|felt) (?:perfect|(?:just|exactly) right|spot[ -]on|(?:about )?(?:normal|standard|average|regular|medium))(?: for (?:me|my feet)| in size \d{1,2}(?:\.\d)?)?[.!]*$/.test(
      clause,
    )
  )
    return "standard";
  if (/^(?:my )?toes (?:feel|felt|are|were) (?:squished|squeezed|cramped|pinched)\b/.test(clause))
    return "narrow";
  if (
    /^(?:(?:my )?toes have (?:plenty|lots) of (?:room|space)|(?:lots|plenty) of (?:toe room|room for (?:my |the )?toes))\b/.test(
      clause,
    )
  )
    return "wide";

  const observation = clause.replace(observer, "");
  if (/^(?:my|our) (?:(?:left|right) )?(?:forefoot|midfoot|foot width) /.test(observation))
    return null;
  const subjectless = observation.replace(product, "");
  const predicateText = observation === clause ? subjectless : subjectless.replace(/^to be /, "");
  const description = predicateText.replace(predicate, "").replace(degree, "");
  if (/^(?:has|have) a narrow (?:fit|toe[ -]?box)\b/.test(subjectless)) return "narrow";
  if (/^(?:has|have) a (?:nice |really )?(?:roomy|wide) (?:fit|toe[ -]?box)\b/.test(subjectless))
    return "wide";
  if (
    (!continuation || description !== clause) &&
    /^(?:like )?(?:(?:an? )?(?:regular|normal|standard|medium|average) width|true to width)(?: for (?:me|my feet))?[.!]*$/.test(
      description,
    )
  )
    return "standard";
  if (/^narrow (?:fit|toe[ -]?box|width)\b/.test(description)) return "narrow";
  const fitAt =
    /^(?:(?:tight|snug|roomy) (?:across|around|in|through)|pinch(?:es)?|squeezes?|(?:there(?: is|['’]s) )?(?:lots|plenty) of room (?:in|across|around|through)) /.exec(
      description,
    );
  if (
    fitAt &&
    /^(?:the |my )?(?:toes|toe[ -]?box|forefoot|(?:sides?|balls?) of (?:the |my )?(?:foot|feet))\b/.test(
      description.slice(fitAt[0].length),
    )
  )
    return fitAt[0].includes("room") ? "wide" : "narrow";
  if (/^(?:tight|snug) across (?:my |the )?(?:foot|feet)\b/.test(description)) return "narrow";
  if (/^roomy (?:fit|toe[ -]?box)\b/.test(description)) return "wide";
  // A detached adjective after a conjunction may describe a different subject. Require the
  // product again. A following noun ("wide selection") also changes what the adjective means.
  const buyerObservation = observation !== clause && product.test(observation);
  if (
    buyerObservation ||
    (description !== subjectless && (!continuation || product.test(clause)))
  ) {
    const comparison = /^(narrower|wider) than (?:normal|usual|average)[.!]*$/.exec(description);
    if (comparison) return comparison[1] === "narrower" ? "narrow" : "wide";
    if (
      /^narrow even (?:with|in) (?:my |the )?(?:(?:very |really )?(?:thin|thinnest|light|lightest) )?socks[.!]*$/.test(
        description,
      )
    )
      return "narrow";
    if (
      /^wide even (?:with|in) (?:my |the )?(?:(?:very |really )?(?:thick|thickest|wool|winter) )?socks[.!]*$/.test(
        description,
      )
    )
      return "wide";
    const width =
      /^(?:on the )?(narrow|wide)(?: side)?(?=$|[.!]| (?:at|on|in|for|across|around|through|near|towards?|especially|only)\b)/.exec(
        description,
      )?.[1];
    if (width === "narrow" || width === "wide") return width;
    if (/^(?:the |my )?(?:toe[ -]?box|forefoot|midfoot|heel cup|width) /.test(observation)) {
      const fit =
        /^(cramped|tight|snug|roomy|generous)(?: for (?:me|my feet)| around (?:my|the) toes| in the front)?[.!]*$/.exec(
          description,
        );
      if (fit) return fit[1] === "roomy" || fit[1] === "generous" ? "wide" : "narrow";
    }
  }
  return null;
}

/**
 * Width and fit-scale excerpts are footwear evidence. A sample in which no review names footwear,
 * a foot part or a shoe fit scale ("runs narrow", "true to size", "half size up") says nothing
 * about shoe width, so a generic "it was wide" about a rug or a jacket must not surface as one.
 * Within a sample that does show footwear evidence, a plain "the width was just right" still counts.
 */
const footwearEvidence =
  /\b(?:boots?|shoes?|sneakers?|trainers?|flats?|sandals?|loafers?|clogs?|heels?|insoles?|toe[ -]?box|toes?|forefoot|midfoot|foot|feet|arch|socks?|half[ -]size|true to size|size (?:up|down)|runs? (?:small|large|big|narrow|wide|true))\b/i;

export function hasFootwearEvidence(body: string): boolean {
  return footwearEvidence.test(body);
}

// Exact excerpts only. A weak, negated or hypothetical phrase should not count as a complaint.
export function fitExcerpts(body: string, language: FitLanguage = "en") {
  if (language === "es") return spanishFitExcerpts(body);
  const found = new Map<FitSignal, string>();
  // Most reviews have no relevant terms. Avoid splitting or normalizing those bodies.
  if (
    !/\b(?:narrow(?:er)?|wider?|width|roomy|toes|toe[ -]?box|forefoot|midfoot|heel cup|foot|feet|room)\b/i.test(
      body,
    )
  )
    return found;
  // A later correction can invalidate an earlier sentence.
  if (
    differentProduct.test(body) ||
    correction.test(body) ||
    takeBack.test(body) ||
    disregard.test(body)
  )
    return found;
  for (const sentence of body.split(/(?<=[.!?])\s+/u)) {
    const quote = sentence.trim();
    if (!quote || quote.length > 240 || privateDetails(quote) || uncertain.test(quote)) continue;
    let checked = false;
    const clauses = quote
      .toLowerCase()
      .replace(/\bthey['’]re /g, "they are ")
      .replace(/\bit['’]s /g, "it is ")
      .replace(/\bnice and (?=(?:wide|roomy|snug)[.!]*$)/, "")
      .split(/[,;:]\s*(?:(?:but|and|yet|while)\s+)?|\b(?:but|and|yet|while)\s+/);
    const first = clauses[0]!;
    const shoe = clauses.length > 1 ? namedShoe.exec(first.replace(observer, "")) : null;
    if (/\bwhile\s/i.test(quote)) {
      const area = /^(?:(?:the|my) )?(?:toe[ -]?box|heel cup) /.test(first);
      if ((!shoe && !area) || !clauseSignal(first.trim(), false)) continue;
    }
    const second = shoe && namedShoe.exec(clauses[1]!.replace(observer, ""));
    if (shoe && second && second[2] !== shoe[2]) continue;
    let shoeContext = false;
    for (const [index, clause] of clauses.entries()) {
      let text = clause.trim();
      if (index === 1 && shoeContext && shoe?.[1]) {
        if (second?.[1] === shoe[1]) {
          const area = shoeArea(text);
          if (!area || area === shoeArea(first)) continue;
        }
        const opposite = shoe[1] === "left" ? "right" : "left";
        const reference =
          /^(?:the|my) (left|right) (?:one |(?=runs? |fits? |felt |feels? |is |was ))/.exec(text);
        if (reference?.[1] === opposite)
          text = "the " + shoe[2] + " " + text.slice(reference[0].length);
      }
      const paired = index === 1 && shoeContext;
      let signal = clauseSignal(text, index > 0);
      if (!signal && /^the heel (?:is|was|feels|felt) /.test(text)) {
        const next = clauses[1]?.trim();
        if (
          paired ||
          (index === 0 && next && /^(?:the )?toe[ -]?box /.test(next) && clauseSignal(next, true))
        )
          signal = clauseSignal(text.replace("the heel ", "the heel cup "), true);
      }
      if (!signal && clauses.length <= 2 && (paired || index === 0)) {
        const local =
          /^(narrow|wide) (?:at|in|across|around|through) the (heel|forefoot|midfoot|toe[ -]?box|toes)[.!]*$/.exec(
            text.replace(degree, ""),
          );
        if (local && (paired || (local[2] !== "heel" && local[2] !== "toes")))
          signal = local[1] === "narrow" ? "narrow" : "wide";
      }
      // Resolve "the left one" only after an actual observation about the right shoe, or vice versa.
      if (index === 0 && signal && clauses.length > 1) {
        shoeContext =
          product.test(text.replace(observer, "")) || /\b(?:forefoot|toe[ -]?box)\b/.test(text);
      }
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
  footwearSample?: boolean,
) {
  const mentions = { narrow: 0, wide: 0, standard: 0 };
  const citations: {
    reviewId: string;
    revision: number;
    quote: string;
    signal: FitSignal;
    domain: typeof FIT_DOMAIN;
  }[] = [];
  let matched = 0;
  const sample = rows.slice(0, FIT_LIMIT);
  const footwear =
    language === "es" || (footwearSample ?? sample.some((row) => hasFootwearEvidence(row.body)));
  for (const row of sample) {
    const signals = footwear ? fitExcerpts(row.body, language) : new Map<FitSignal, string>();
    if (byVariant && row.variantId && isSafeKey(row.variantId)) {
      const counts = byVariant.get(row.variantId) ?? { sampled: 0, narrow: 0 };
      counts.sampled++;
      if (signals.has("narrow")) counts.narrow++;
      byVariant.set(row.variantId, counts);
    }
    if (signals.size) matched++;
    for (const [signal, quote] of signals) {
      if (++mentions[signal] <= 3)
        citations.push({
          reviewId: row.id,
          revision: row.revision,
          signal,
          quote,
          domain: FIT_DOMAIN,
        });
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
  return {
    topic: "width" as const,
    domain: FIT_DOMAIN,
    language,
    current,
    previous,
    ...compareFitCounts(current, previous),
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
    const footwear = [...recent.slice(0, FIT_LIMIT), ...earlier.slice(0, FIT_LIMIT)].some((row) =>
      hasFootwearEvidence(row.body),
    );
    return compareFit(
      measureWindow(recent, end, null, language, footwear),
      measureWindow(earlier, end - FIT_PERIOD, null, language, footwear),
      language,
    );
  }
  const now = new Map<string, VariantSample>();
  const before = new Map<string, VariantSample>();
  // Footwear evidence in either period vouches for both, so a plain "width is perfect" counts.
  const footwear = [...recent.slice(0, FIT_LIMIT), ...earlier.slice(0, FIT_LIMIT)].some((row) =>
    hasFootwearEvidence(row.body),
  );
  const evidence = compareFit(
    measureWindow(recent, end, now, language, footwear),
    measureWindow(earlier, end - FIT_PERIOD, before, language, footwear),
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

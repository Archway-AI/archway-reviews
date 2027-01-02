/** Pure and browser-safe, so Studio validates disclosures and request copy with the exact API rules. */

/** A reward tied to a rating. A range such as "1-5 star" is not a gate, so a leading `n-` or decimal `3.5` is allowed. */
const CONDITIONAL_DISCLOSURE =
  /(?<!\d[-–—]\s*|\d[.,]|(?<![a-z0-9])[01]\s+to\s+)\b(?:5[- ]?star|four[- ]?or[- ]?five|positive\s+reviews?|only\s+for\s+(?:[45]\b|positive))\b/i;

/** `loyalty_points` awards points through the `loyalty` connector instead of minting a coupon. */
export const INCENTIVE_REWARD_TYPES = [
  "percentage_off",
  "fixed_amount_off",
  "free_shipping",
  "loyalty_points",
] as const;
export type IncentiveRewardType = (typeof INCENTIVE_REWARD_TYPES)[number];

/** The reward facts a structured disclosure states. Values use the program's units (cents, points). */
export interface IncentiveDisclosureFacts {
  readonly rewardType: IncentiveRewardType;
  readonly rewardValue?: number | null;
  readonly currencyCode?: string | null;
  readonly requireMedia?: boolean | null;
  /** Minimum order the reward applies to, in minor units of `currencyCode` (hundredths when null). */
  readonly minOrderCents?: number | null;
}

/**
 * The closed catalog of incentive disclosures (FTC 16 CFR 465.4): each preset turns a reward
 * phrase into one sentence that states the reward, that the review is honest, and that every
 * rating gets the same reward. A program's disclosure is always one of these renders.
 */
export const INCENTIVE_DISCLOSURE_PRESETS = {
  standard: (reward: string) =>
    `Reviewer received ${reward} after submitting an honest review (equal reward for all ratings).`,
  concise: (reward: string) => `Reviewer received ${reward} (same reward for every rating).`,
  media_required: (reward: string) =>
    `Reviewer received ${reward} after submitting an honest review with a photo or video (equal reward for all ratings).`,
} as const satisfies Readonly<Record<string, (reward: string) => string>>;

export type IncentiveDisclosurePresetId = keyof typeof INCENTIVE_DISCLOSURE_PRESETS;

export const INCENTIVE_DISCLOSURE_PRESET_IDS = Object.keys(
  INCENTIVE_DISCLOSURE_PRESETS,
) as readonly IncentiveDisclosurePresetId[];

export function isIncentiveDisclosurePresetId(
  value: unknown,
): value is IncentiveDisclosurePresetId {
  return typeof value === "string" && Object.hasOwn(INCENTIVE_DISCLOSURE_PRESETS, value);
}

/**
 * Authoritative ISO 4217 Table A.1 minor-unit exponents for the entire repository (order parsing,
 * attribution, Shopify Flow, Studio formatting, incentive disclosures, and Shopify coupon GraphQL).
 * `Intl.NumberFormat` display defaults differ for 17 currencies (e.g., HUF, COP, IQD) and must not
 * be used to determine minor-unit scale.
 */
const ISO_4217_ZERO_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "ISK",
  "JPY",
  "KMF",
  "KRW",
  "PYG",
  "RWF",
  "UGX",
  "UYI",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);
const ISO_4217_THREE_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
  "BHD",
  "IQD",
  "JOD",
  "KWD",
  "LYD",
  "OMR",
  "TND",
]);
const ISO_4217_FOUR_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set(["CLF", "UYW"]);

let knownCurrencyCodes: ReadonlySet<string> | null = null;

function isKnownCurrencyCode(upperCode: string): boolean {
  if (!knownCurrencyCodes) {
    const supported =
      typeof Intl !== "undefined" && typeof Intl.supportedValuesOf === "function"
        ? Intl.supportedValuesOf("currency")
        : [];
    knownCurrencyCodes = new Set([
      ...supported,
      ...ISO_4217_ZERO_DECIMAL_CURRENCIES,
      ...ISO_4217_THREE_DECIMAL_CURRENCIES,
      ...ISO_4217_FOUR_DECIMAL_CURRENCIES,
    ]);
  }
  return knownCurrencyCodes.has(upperCode);
}

/**
 * ISO 4217 minor-unit digits of `currencyCode`: 0, 3, or 4 for listed codes, 2 for every other
 * code (including unknown codes, for forgiving display/parsing paths).
 */
export function iso4217MinorUnitDigits(currencyCode: string): 0 | 2 | 3 | 4 {
  const upper = currencyCode.toUpperCase();
  if (ISO_4217_ZERO_DECIMAL_CURRENCIES.has(upper)) return 0;
  if (ISO_4217_THREE_DECIMAL_CURRENCIES.has(upper)) return 3;
  if (ISO_4217_FOUR_DECIMAL_CURRENCIES.has(upper)) return 4;
  return 2;
}

/**
 * ISO 4217 decimal places in one major unit of `currencyCode` (JPY 0, USD/HUF/COP 2, KWD/IQD 3,
 * CLF 4), so an amount stored in minor units divides by `10 ** digits`. Throws a RangeError for a
 * code that is not a known ISO 4217 currency.
 */
export function currencyMinorUnitDigits(currencyCode: string): 0 | 2 | 3 | 4 {
  const upper = currencyCode.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(upper) || !isKnownCurrencyCode(upper)) {
    throw new RangeError(`Unsupported currency code: ${currencyCode}`);
  }
  return iso4217MinorUnitDigits(upper);
}

function positiveInteger(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** "$5.00", "¥500", "KWD 5.000", "IQD 10.000"; null for a currency code the runtime does not know. */
function formatIncentiveMoney(minorUnits: number, currencyCode: string): string | null {
  try {
    const digits = currencyMinorUnitDigits(currencyCode);
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: currencyCode,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(minorUnits / 10 ** digits);
  } catch {
    return null;
  }
}

/** "a thank-you coupon for 10% off", "a thank-you coupon for $5.00 off", "250 loyalty points". */
function rewardPhrase(facts: IncentiveDisclosureFacts, withValue: boolean): string {
  const value = withValue && positiveInteger(facts.rewardValue) ? facts.rewardValue : null;
  switch (facts.rewardType) {
    case "percentage_off":
      return value === null ? "a thank-you coupon" : `a thank-you coupon for ${value}% off`;
    case "fixed_amount_off": {
      const amount =
        value === null || !facts.currencyCode
          ? null
          : formatIncentiveMoney(value, facts.currencyCode);
      return amount === null ? "a thank-you coupon" : `a thank-you coupon for ${amount} off`;
    }
    case "free_shipping":
      return "a free-shipping reward";
    case "loyalty_points":
      return value === null
        ? "loyalty points"
        : `${new Intl.NumberFormat("en-US").format(value)} loyalty ${value === 1 ? "point" : "points"}`;
  }
}

/**
 * " on orders of $200.00 or more" when the reward has a minimum order, else "". A points award has
 * no checkout, so it states none. Without a currency the minimum is hundredths ("200.00").
 */
function minimumOrderPhrase(facts: IncentiveDisclosureFacts): string {
  const minimum = facts.minOrderCents;
  if (facts.rewardType === "loyalty_points" || !positiveInteger(minimum)) return "";
  const amount =
    (facts.currencyCode ? formatIncentiveMoney(minimum, facts.currencyCode) : null) ??
    new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(
      minimum / 100,
    );
  return ` on orders of ${amount} or more`;
}

/** The full reward a preset states: the reward phrase and any minimum order. */
function rewardTerms(facts: IncentiveDisclosureFacts, withValue: boolean): string {
  return rewardPhrase(facts, withValue) + minimumOrderPhrase(facts);
}

/**
 * The canonical disclosure for a program's reward facts. A program that asks for media always gets
 * `media_required`, which states the requirement; one that does not gets `standard` in its place.
 * The reward value is stated when the facts carry one (and, for an amount off, its currency).
 */
export function renderStructuredIncentiveDisclosure(
  input: IncentiveDisclosureFacts & { readonly presetId?: IncentiveDisclosurePresetId | null },
): string {
  const presetId =
    input.requireMedia === true
      ? "media_required"
      : input.presetId === "media_required"
        ? "standard"
        : (input.presetId ?? "standard");
  return INCENTIVE_DISCLOSURE_PRESETS[presetId](rewardTerms(input, true));
}

/** The currency prefix and the number of every amount `formatIncentiveMoney` can produce (en-US). */
const CURRENCY_PREFIX_SOURCE = String.raw`(?:[A-Z]{0,3}\p{Sc}|(?:[A-Z]{1,4}|Cg\.)(?:\s[A-Z]{1,4})?\s)`;
const AMOUNT_NUMBER_SOURCE = String.raw`\d{1,3}(?:,\d{3})*(?:\.\d{1,3})?`;
/** `minimumOrderPhrase`: a currency amount, or plain hundredths when the reward has no currency. */
const MINIMUM_ORDER_SOURCE = String.raw` on orders of ${CURRENCY_PREFIX_SOURCE}?${AMOUNT_NUMBER_SOURCE} or more`;
const MINIMUM_ORDER_KEY_RE = new RegExp(MINIMUM_ORDER_SOURCE, "iu");

/**
 * Trim, one space between words, no trailing period, case-folded, minimum-order clause dropped:
 * the key a vetted text is matched by. The minimum is a program fact, not a wording choice, so a
 * text saved before the program stated one (or with a stale one) matches the same preset, whose
 * canonical text restates the program's own minimum.
 */
function disclosureKey(text: string): string {
  return text
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\.$/, "")
    .replace(MINIMUM_ORDER_KEY_RE, "")
    .toLowerCase();
}

export interface VettedIncentiveDisclosure {
  readonly presetId: IncentiveDisclosurePresetId;
  /** False for the value-free wording (the built-in defaults are `standard` without a value). */
  readonly statesValue: boolean;
  readonly text: string;
}

/**
 * Every vetted text for these facts: each preset the facts allow, with and without the value. A
 * program that asks for media allows only `media_required`, so the requirement is always stated.
 */
export function vettedIncentiveDisclosures(
  facts: IncentiveDisclosureFacts,
): readonly VettedIncentiveDisclosure[] {
  const out: VettedIncentiveDisclosure[] = [];
  for (const presetId of INCENTIVE_DISCLOSURE_PRESET_IDS) {
    if ((presetId === "media_required") !== (facts.requireMedia === true)) continue;
    for (const statesValue of [true, false]) {
      const text = INCENTIVE_DISCLOSURE_PRESETS[presetId](rewardTerms(facts, statesValue));
      if (!out.some((entry) => entry.text === text)) out.push({ presetId, statesValue, text });
    }
  }
  return out;
}

/**
 * The vetted entry a disclosure spells for these reward facts, or null. Case, spacing, a final
 * period and the minimum-order clause do not matter; the entry's `text` is the canonical spelling
 * to store, stating the facts' minimum order when they have one.
 */
export function vettedIncentiveDisclosureFor(
  text: string,
  facts: IncentiveDisclosureFacts,
): VettedIncentiveDisclosure | null {
  const key = disclosureKey(text);
  return (
    vettedIncentiveDisclosures(facts).find((entry) => disclosureKey(entry.text) === key) ?? null
  );
}

/** Every reward `rewardTerms` can produce, as one strict pattern (en-US number formats). */
const REWARD_PHRASE_SOURCE = String.raw`(?:(?:a thank-you coupon(?: for (?:\d{1,2}%|${CURRENCY_PREFIX_SOURCE}${AMOUNT_NUMBER_SOURCE}) off)?|a free-shipping reward)(?:${MINIMUM_ORDER_SOURCE})?|(?:\d{1,3}(?:,\d{3})* )?loyalty points?)`;
const CATALOG_DISCLOSURE_RE = new RegExp(
  `^(?:${INCENTIVE_DISCLOSURE_PRESET_IDS.map((id) =>
    INCENTIVE_DISCLOSURE_PRESETS[id]("\u0000")
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .replace("\u0000", REWARD_PHRASE_SOURCE),
  ).join("|")})$`,
  "u",
);

/**
 * True when `text` is a catalog render for some reward, whatever its value. Renderers and the
 * cross-field guard show such a disclosure as its own block; any other stored text is joined to
 * the merchant copy beside it, so legacy prose cannot pair with a split field.
 */
export function isCatalogIncentiveDisclosure(text: string): boolean {
  return CATALOG_DISCLOSURE_RE.test(text.trim());
}

/** Neutral fallback disclosure text when a stored disclosure fails rating-neutral validation. */
export const DEFAULT_SAFE_INCENTIVE_DISCLOSURE =
  INCENTIVE_DISCLOSURE_PRESETS.standard("a thank-you coupon");

const LOYALTY_POINTS_SAFE_DISCLOSURE = INCENTIVE_DISCLOSURE_PRESETS.standard("loyalty points");
const FREE_SHIPPING_SAFE_DISCLOSURE =
  INCENTIVE_DISCLOSURE_PRESETS.standard("a free-shipping reward");

/** Neutral fallback disclosure tailored to the configured reward type when a stored disclosure fails validation. */
export function safeIncentiveDisclosureForReward(rewardType?: string | null): string {
  if (rewardType === "loyalty_points") return LOYALTY_POINTS_SAFE_DISCLOSURE;
  if (rewardType === "free_shipping") return FREE_SHIPPING_SAFE_DISCLOSURE;
  return DEFAULT_SAFE_INCENTIVE_DISCLOSURE;
}

/** True when `text` matches one of the built-in reward-type default disclosures (not custom copy). */
export function isDefaultIncentiveDisclosure(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed === DEFAULT_SAFE_INCENTIVE_DISCLOSURE ||
    trimmed === LOYALTY_POINTS_SAFE_DISCLOSURE ||
    trimmed === FREE_SHIPPING_SAFE_DISCLOSURE
  );
}

/**
 * The vetted disclosure a program falls back to when its stored text is not vetted for its facts:
 * `media_required` (with the value) when it asks for media, else the reward type's value-free
 * default, which also states any minimum order.
 */
export function canonicalIncentiveDisclosureFallback(facts: IncentiveDisclosureFacts): string {
  if (facts.requireMedia === true) {
    return renderStructuredIncentiveDisclosure({ ...facts, presetId: "media_required" });
  }
  return minimumOrderPhrase(facts)
    ? INCENTIVE_DISCLOSURE_PRESETS.standard(rewardTerms(facts, false))
    : safeIncentiveDisclosureForReward(facts.rewardType);
}

/**
 * The vetted disclosure a renderer shows in place of one that fails the visible-copy check. Given
 * the offered program's facts it keeps the reward value and the photo or video requirement; given
 * only a reward type it falls back to that type's value-free default.
 */
export function renderFallbackIncentiveDisclosure(
  facts: IncentiveDisclosureFacts | null | undefined,
  rewardType?: string | null,
): string {
  return facts
    ? renderStructuredIncentiveDisclosure({
        ...facts,
        presetId: facts.requireMedia === true ? "media_required" : "standard",
      })
    : safeIncentiveDisclosureForReward(rewardType);
}

/**
 * Normalizes a stored or rendered incentive disclosure. Given a program's full reward facts, it
 * returns the canonical spelling of a text vetted for them, else `canonicalIncentiveDisclosureFallback`,
 * so pre-catalog prose, mismatched rewards and an unstated media requirement all upgrade to a text
 * the program could save today. Given only a reward type (renderers, whose program was already
 * normalized on read), it replaces rating-gated copy and a mismatched built-in default.
 */
export function normalizeIncentiveDisclosureForReward(
  text: string,
  factsOrRewardType?: IncentiveDisclosureFacts | string | null,
): string {
  if (typeof factsOrRewardType === "object" && factsOrRewardType !== null) {
    return (
      vettedIncentiveDisclosureFor(text, factsOrRewardType)?.text ??
      canonicalIncentiveDisclosureFallback(factsOrRewardType)
    );
  }
  if ((factsOrRewardType && isDefaultIncentiveDisclosure(text)) || isRatingGatedCopy(text)) {
    return safeIncentiveDisclosureForReward(factsOrRewardType);
  }
  return text;
}

/** FTC 16 CFR 465.5: the visible disclosure for a review written in exchange for a free product. */
export const FREE_PRODUCT_DISCLOSURE_TEXT =
  "Received free product in exchange for an honest review";

/** The disclosure for any other incentive (coupon and the like) that was disclosed. */
export const INCENTIVIZED_REVIEW_LABEL = "Incentivized review";

/**
 * The visible disclosure for a stored `review.incentive`, or null when there is none. A free
 * product is always disclosed, even when `disclosed` is somehow false.
 */
export function incentiveDisclosureLabel(
  incentive: { readonly kind?: unknown; readonly disclosed?: unknown } | null | undefined,
): string | null {
  if (incentive?.kind === "free_product") return FREE_PRODUCT_DISCLOSURE_TEXT;
  if (incentive?.disclosed === true) return INCENTIVIZED_REVIEW_LABEL;
  return null;
}

export function isIncentivizedReview(
  incentive: { readonly kind?: unknown; readonly disclosed?: unknown } | null | undefined,
): boolean {
  return incentiveDisclosureLabel(incentive) !== null;
}

/**
 * The disclosure text a feed or payload adds beside its existing incentivized flag: only a
 * specific text (free product), so a coupon review keeps the exact output it always had.
 */
export function specificIncentiveDisclosure(label: string | null | undefined): string | null {
  return label && label !== INCENTIVIZED_REVIEW_LABEL ? label : null;
}

/** Positive-sentiment adjectives in English. */
const EN_POSITIVE_ADJ =
  "(?:good|great|positive|glowing|favou?rable|happy|high|higher|better|top|excellent|outstanding|superb|brilliant|phenomenal|exceptional|remarkable|terrific|marvelou?s|splendid|superior|awesome|amazing|wonderful|fantastic|stellar|perfect|rave|enthusiastic|satisfied|pleased|loving|flattering)";

/** Optional non-negating modifiers between a positive adjective and review/rating noun ("great product review", "high-star rating"). */
const EN_REVIEW_MODIFIER =
  "(?:(?:product|store|shop|item|order|purchase|brand|company|service|customer|buyer|verified|online|written|video|photo|star|overall|seller|merchant|app|site|shipping|delivery|honest|short|quick|brief)(?:\\s+|[-–—])){0,2}";

/** Praise/endorsement nouns that are inherently favorable even without a positive adjective. */
const EN_PRAISE_NOUN =
  "(?:praise|endorsements?|compliments?|recommendations?|testimonials?|shout[- ]?outs?|kudos|accolades?|raves?)";

/** Optional non-negating adjectives before an inherently favorable praise noun ("a big shoutout", "a quick, warm compliment"). */
const EN_PRAISE_MODIFIER =
  "(?:(?!(?:no|not|never|without|negative|bad|poor|low|critical|unfavou?rable|or|and|nor|but|if|when|whether)\\b)[\\p{L}'-]+(?:\\s+|,\\s*|[-–—])){0,3}";

/** Asks for a high rating or ties a reward to one. Copy may invite honest reviews only. */
const SOLICITS_POSITIVE = new RegExp(
  `(?<!(?:\\b[01]|\\bzero|\\bone)\\s*(?:[-–—]|to)\\s*|\\d[.,])\\b(?:four|five|[45])(?:\\s*(?:[-–—]|or|to)\\s*(?:five|5))?\\s*\\+?\\s*[-–—]?\\s*stars?\\b` +
    `|\\b${EN_POSITIVE_ADJ}(?:\\s+|[-–—])${EN_REVIEW_MODIFIER}(?:reviews?|ratings?|scores?|feedback|testimonials?|endorsements?|compliments?|recommendations?)\\b(?![\\s,]+(?:o|u|ou|or|oder|of)\\s+(?:negativ|bad(?![a-z])|poor(?![a-z])|low(?![a-z])|critical|unfavou?rable))` +
    `|\\bonly\\s+(?:if|when)\\s+you(?:'re|\\s+are|\\s+were)?\\s+(?:love|loved|like|liked|enjoy|enjoyed|happy|satisfied|pleased|delighted|thrilled)\\b`,
  "u",
);

/**
 * The same rules for Spanish, French, German, Portuguese, Italian and Dutch copy: a high star
 * count ("5 estrellas", "cinq étoiles", "5-Sterne-Bewertung"), a positive review ("reseña
 * positiva", "avis positif", "gute Bewertung") or praise as the condition ("solo si te gustó").
 * Full-scale ranges starting at 0 or 1 ("de 1 a 5 estrellas", "von 1 bis 5 Sternen") and balanced
 * either-or copy ("reseña positiva o negativa", "if you loved it or hated it") stay neutral.
 */
const L = "\\p{L}\\p{N}";
const RANGE_START = `(?:(?<![\\p{N}])[01]|(?<![${L}])(?:zero|one|cero|uno|una|une|un|um|uma|eins|einem|ein|[eé]{1,2}n))`;
const RANGE_TO = `(?:[-–—/]|to|a|à|al|bis|tot|até|ate)`;
const HIGH_STARS = new RegExp(
  `(?<!${RANGE_START}\\s*${RANGE_TO}\\s*|\\d[.,])(?<![${L}])` +
    "(?:[45]|cinco|cuatro|cinq|quatre|f(?:ü|ue)nf|vier|quatro|cinque|quattro|vijf)" +
    "(?:\\s*(?:[-–—]|o|ou|oder|of|a|à|bis|tot)\\s*(?:5|cinco|cinq|f(?:ü|ue)nf|cinque|vijf))?" +
    "\\s*\\+?\\s*[-–—]?\\s*" +
    // German and Dutch compound ("5-Sterne-Bewertung", "vijfsterrenreview"); "sterk" is not a star.
    `(?:(?:estrellas?|[ée]toiles?|estrelas?|stell[ae]|ster)(?![${L}])|(?:stern(?:e|en)?|sterren)[-\\p{L}]*)`,
  "u",
);
const NEGATIVE_ALTERNATIVE =
  "(?:negativ|n[ée]gati|mal[oa]s?(?![\\p{L}])|m[áa]s?(?![\\p{L}])|ruins?(?![\\p{L}])|schlecht|slecht|cattiv|critic|kritisch|bad(?![\\p{L}])|poor(?![\\p{L}])|low(?![\\p{L}])|unhappy(?![\\p{L}])|unsatisfied|dissatisfied|disappointed|unpleased|unimpressed|dislik(?:e|ed|ing)|hated|hate(?![\\p{L}])|terrible|awful|mixed|mediocre|average" +
  "|(?:didn'?t|did\\s+not|wouldn'?t|would\\s+not)(?:(?=$|\\s*[.!?:;)—–]|,\\s+(?:either|whether|regardless|no\\s+matter|any|you|we|every|all|still|get|receive|share|tell|let|honest|please|just|your)\\b|\\s+(?:love|like|enjoy|recommend|care\\s+for|feel\\s+(?:happy|satisfied|pleased))\\b))" +
  "|(?:don'?t|do\\s+not)(?:(?=$|\\s*[.!?:;)]|\\s*[—–]\\s*(?:every|all|either|whether|regardless|no\\s+matter|honest|we|you|your|any|still|tell|share|thank|\\{\\{)|\\s+(?:love|like|enjoy|recommend|care\\s+for|feel\\s+(?:happy|satisfied|pleased))\\b))" +
  "|not(?=$|\\s*[.!?:;)—–]|,\\s+(?:either|whether|regardless|no\\s+matter|any|you|we|every|all|still|get|receive|share|tell|let|honest|please|just|your)\\b|\\s+(?:happy|satisfied|pleased|loving|liking|positive|good|great|thrilled|delighted|impressed|so\\s+much|as\\s+much)\\b))";
const NOT_EITHER_OR = `(?![\\s,]+(?:o|u|ou|or|oder|of)\\s+${NEGATIVE_ALTERNATIVE})`;
const EN_INTENSIFIER =
  "(?:(?:very|really|truly|super|extremely|mostly|highly|so|quite|pretty|especially|glowingly|absolutely|completely|100%|\\$percent)\\s+)?";
const ES_INTENSIFIER = "(?:(?:muy|s[uú]per|tan|realmente|bastante|totalmente)\\s+)?";
const FR_INTENSIFIER = "(?:(?:tr[eè]s|bien|super|vraiment|plut[oô]t)\\s+)?";
const DE_INTENSIFIER = "(?:(?:sehr|wirklich|super|besonders|richtig|extrem|ganz)\\s+)?";
const PT_INTENSIFIER = "(?:(?:muito|super|bem|realmente|bastante|totalmente)\\s+)?";
const IT_INTENSIFIER = "(?:(?:molto|super|davvero|veramente|estremamente)\\s+)?";
const NL_INTENSIFIER = "(?:(?:heel|erg|zeer|super|echt|ontzettend)\\s+)?";
const EN_NOUN = "(?:reviews?|ratings?|scores?|feedback|testimonials?)";
const EN_COORD = `${EN_NOUN}(?:\\s*(?:,|/|or|and|&)\\s*${EN_NOUN})?`;
const ES_NOUN =
  "(?:rese[ñn]as?|opini[oó]n(?:es)?|valoraci[oó]n(?:es)?|calificaci[oó]n(?:es)?|puntuaci[oó]n(?:es)?|comentarios?)";
const ES_COORD = `${ES_NOUN}(?:\\s*(?:,|/|o|u|y)\\s*${ES_NOUN})?`;
const FR_NOUN = "(?:avis|commentaires?|[ée]valuations?|critiques?|notes?)";
const FR_COORD = `${FR_NOUN}(?:\\s*(?:,|/|ou|et)\\s*${FR_NOUN})?`;
const DE_NOUN = "(?:bewertung(?:en)?|rezension(?:en)?|reviews?|noten?)";
const DE_COORD = `${DE_NOUN}(?:\\s*(?:,|/|oder|und)\\s*${DE_NOUN})?`;
const PT_NOUN = "(?:avalia[çc](?:[ãa]o|[õo]es)|resenhas?|coment[áa]rios?|an[áa]lises?|notas?)";
const PT_COORD = `${PT_NOUN}(?:\\s*(?:,|/|ou|e)\\s*${PT_NOUN})?`;
const IT_NOUN = "(?:recension[ei]|valutazion[ei]|giudiz(?:io|i)|comment[oi]|vot[oi])";
const IT_COORD = `${IT_NOUN}(?:\\s*(?:,|/|o|e)\\s*${IT_NOUN})?`;
const NL_NOUN = "(?:beoordeling(?:en)?|reviews?|recensies?|waardering(?:en)?|cijfers?|scores?)";
const NL_COORD = `${NL_NOUN}(?:\\s*(?:,|/|of|en)\\s*${NL_NOUN})?`;
const HIGH_NUMERIC_VALUE =
  "(?:[45](?:\\.0+)?(?:\\s*(?:[-–—]|or|to|o|ou|oder|of)\\s*(?:a\\s+)?[45](?:\\.0+)?|\\s*\\+)?|(?:9(?:\\.0+)?(?:\\s*(?:[-–—]|or|to|o|ou|oder|of)\\s*(?:a\\s+)?10(?:\\.0+)?|\\s*\\+)|10(?:\\.0+)?))(?![\\p{N}/+]|[.,]\\p{N}|\\s*\\+)";
const EN_HIGH_VALUE = `(?:${HIGH_NUMERIC_VALUE}|(?:four|five)(?:\\s*(?:[-–—]|or|to)\\s*(?:a\\s+)?(?:four|five))?|(?:nine|ten)(?:\\s*(?:[-–—]|or|to)\\s*(?:a\\s+)?(?:nine|ten))?)`;
const NON_RATING_UNIT =
  "(?:days?|hours?|minutes?|mins?|seconds?|secs?|weeks?|months?|years?|words?|characters?|chars?|sentences?|paragraphs?|lines?|photos?|pictures?|images?|videos?|clips?|reviews|items?|products?|orders?|pieces?|packs?|units?|boxes?|bottles?|bags?|steps?|tiers?|dollars?|euros?|pounds?|bucks?|cents?|points?|pts|credits?|coupons?|discounts?|vouchers?|gifts?|samples?|rewards?|entries?|chances?|tickets?|customers?|buyers?|shoppers?|reviewers?|people|persons?|folks|winners?|members?|fans?|guests?|users?|participants?|subscribers?|friends?|accounts?|recipients?|entrants?|readers?|followers?|insiders?|adopters?|visitors?|clients?|patients?|students?|teachers?|employees?|staff|partners?|ambassadors?|creators?|influencers?|testers?|panelists?|households?|families|teams?|groups?|clubs?|organizations?|businesses|brands?|stores?|shops?|listeners?|viewers?|attendees?|donors?|backers?|patrons?|%|percent)";
const EN_REWARD_WORD =
  "(?:coupons?|discounts?|vouchers?|promo\\s*codes?|codes?|gift\\s*cards?|gifts?|rewards?|perks?|benefits?|offers?|treats?|credits?|rebates?|refunds?|reimbursements?|cash\\s*back|cash|freebies?|swag|merch(?:andise)?|upgrades?|free\\s+(?:gifts?|shipping|delivery|samples?|items?|products?|merch|swag|upgrades?)|half\\s+off|shipping|points?|pts|prizes?|entries?|giveaways?|bonus(?:es)?|samples?|dollars?|euros?|pounds?|bucks?)";
const GROUPED_NUMBER_SOURCE =
  "(?:\\d{1,3}(?:[ ,\\u00A0\\u202F]\\d{3})+(?:[.,]\\d+)?|\\d{1,3}(?:\\.\\d{3})+(?:,\\d+)?|\\d+(?:[.,]\\d+)?)";
const SPELLED_NUMBER_WORD_SOURCE =
  "(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)";
const SPELLED_NUMBER_PHRASE_SOURCE = `(?:${SPELLED_NUMBER_WORD_SOURCE}(?:[\\s-]+(?:and\\s+)?${SPELLED_NUMBER_WORD_SOURCE}){0,4})`;
const CURRENCY_WORD_UNIT_SOURCE =
  "(?:dollars?|euros?|pounds?|bucks?|cents?|rupees?|yen|won|pesos?|francs?|kroner?|reais|rand|dirhams?|shekels?|ringgit|baht|zloty)";
const COMMON_CURRENCY_CODES_LOWER =
  "usd|eur|gbp|cad|aud|nzd|jpy|chf|sek|nok|dkk|pln|mxn|brl|inr|sgd|hkd|krw|zar|twd|thb|php|idr|myr|vnd|czk|huf|ils|aed|sar";
const EN_MONETARY_AMOUNT =
  "(?:\\$amount\\b(?:\\s*off\\b)?|\\$percent\\b(?:\\s*off\\b)?|\\p{Sc}\\s*\\d+(?:[.,]\\d+)?(?:\\s*off\\b)?|\\b\\d+(?:[.,]\\d+)?\\s*%(?:\\s*off\\b)?)";
const EN_REWARD_ATOM = `(?:\\b${EN_REWARD_WORD}\\b|${EN_MONETARY_AMOUNT})`;
const EN_REWARD_NOUN = EN_REWARD_ATOM;
/** Up to three non-rating, non-determiner, non-verb descriptor words before a quantity unit ("10 bonus loyalty points", "5 randomly selected reviewers", never "5 earns loyalty points"). */
const OPTIONAL_UNIT_MODIFIER =
  "(?:(?!(?:stars?|ratings?|scores?|positive|good|great|glowing|excellent|perfect|top|high|five|four|nine|ten|this|that|these|those|the|a|an|my|your|our|their|his|her|its|every|each|next|last|per|before|after|by|until|during|within|about|from|with|without|into|onto|over|under|as|than|while|then|but|so|yet|nor|only|just|still|even|also|plus|or|and|to|for|in|on|of|if|when|gets?|receives?|earns?|wins?|unlocks?|claims?|keeps?|loses?|gives?|leaves?|posts?|submits?|awards?|qualifies|qualify|requires?|needs?|wants?|expects?|is|are|was|were|be|been|being|has|have|had|will|would|shall|should|can|could|may|might|must|do|does|did|no|not|otherwise|today|now|here|please)\\b)[\\p{L}'-]+\\s+){0,3}";
const QUANTITY_CONTINUATION = `(?:(?:or\\s+more|and\\s+more|(?:to|[-–—]|or)\\s+(?:\\d+(?:\\.\\d+)?|four|five|six|seven|eight|nine|ten|twenty|fifty|hundred))\\s+)?${OPTIONAL_UNIT_MODIFIER}${NON_RATING_UNIT}\\b`;
const EN_REWARD_MODIFIER_TOKEN =
  "(?:(?:a|an|any|the|your|our|their|some|more|extra|double|triple|2x|3x|and|or|either|but|&|only|\\d+(?:\\.\\d+)?%?|\\p{Sc}\\s*\\d+(?:[.,]\\d+)?|\\$amount|\\$percent)|(?!(?:(?:no|not|never|none|zero|without|same|equal|identical|if|when|unless|whether|because|that|which|who|whom|whose|for|to|from|of|in|on|at|by|as|with|about|after|before|until|while|nor|yet|so|than|then|is|are|was|were|be|been|being|have|has|had|do|does|did|will|would|shall|should|can|could|may|might|must|gets?|earns?|wins?|receives?|unlocks?|claims?|scores?|honest|unbiased|fair|candid|negative|bad|poor|low|critical|unfavou?rable)\\b|(?:customers?|buyers?|shoppers?|reviewers?|people|persons?|folks|winners?|fans?|guests?|users?|participants?|subscribers?|friends?|accounts?|recipients?|entrants?|readers?|followers?|listeners?)(?!-)\\b))[\\p{L}\\p{N}%'-]+)";
const EN_REWARD_MODIFIER = `(?:${EN_REWARD_MODIFIER_TOKEN}(?:,\\s*|\\s+)){0,5}`;
/** Partitive subset or arbitrary counted recipient NP before a reward ("5 of our customers", "5 randomly selected local dog owners in Austin each a special gift"). */
const COUNTED_RECIPIENT_WORD =
  "(?!(?:for|to|in|on|with|and|or|if|when|unless|as|by|from|that|which|who|this|these|those|next|last|every|each|day|days|week|weeks|month|months|year|years|hour|hours|minute|minutes|time|times|stars?|ratings?|scores?|reviews?|feedback|testimonials?|positive|good|great|glowing|excellent|perfect|top|high|five|four|gets?|earns?|wins?|receives?|unlocks?|claims?|doubles?|triples?|qualifies|qualify|means?|yields?|triggers?|brings?|offers?|provides?|gives?|grants?|awards?|sends?|pays?|credits?|is|are|was|were|will|would|can|could|should|may|might|must|a|an|the|our|their|some|your|my|today|now|here|please|plus|equals?|worth|valid|eligible|rewarded|only|just|always|still|also|even|then|otherwise|[ée]toiles?|estrellas?|estrelas?|stell[ae]|stern(?:e|en)?|sterren|ster|avis|rese[ñn]as?|bewertung(?:en)?|rezension(?:en)?|beoordeling(?:en)?|recension[ei]|avalia[çc](?:[ãa]o|[õo]es)|notes?|notas?|vot[oi]|cijfers?|pour|para|per|f(?:ü|ue)r|voor|sur|de|del|des|du|sobre|von|vom|van|uit|op|em|su|auf|un|une|una|unos|unas|um|uma|ein|eine|einen|einem|een|le|la|les|el|los|las|der|die|das|il|lo|gli|obtenir|obtener|recevoir|recibir|erhalten|bekommen|krijgen|ricevere|receber|gagner|ganar|gewinnen|winnen|vincere|ganhar)\\b)[\\p{L}'-]+";
const COUNTED_RECIPIENT_QUALIFIER = `(?:(?:(?:in(?!\\s+(?:exchange|return|order|case)\\b)|from|at|near|across|around|of)\\s+(?:(?:the|our|your|their)\\s+)?(?:${COUNTED_RECIPIENT_WORD}\\s+){1,3})?(?:each\\s+)?)`;
const COUNTED_RECIPIENT_CUE_RE = /\b(?:[45]|four|five|nine|ten)\b/;
const COUNTED_RECIPIENT_LOOKBEHIND =
  "(?<!\\b(?:rate|rated|rating|score|scored|scoring|reviews?\\s+of|ratings?\\s+of|scores?\\s+of|out\\s+of|of|de|sobre|sur|su|von|van|uit|op|em|auf)\\s+(?:us\\s+|it\\s+|this\\s+)?)";
/** Single-pass pre-normalizer for legitimate recipient quantities ("5 of our customers", "5 randomly selected dog owners their choice of a physical or digital gift card"). */
const COUNTED_RECIPIENT_PARTITIVE_RE = new RegExp(
  `${COUNTED_RECIPIENT_LOOKBEHIND}\\b(?:[45]|four|five|nine|ten)(?=\\s+of\\s+(?:our|the|your|my|their|these|those|all|any)\\b)`,
  "gu",
);
const COUNTED_RECIPIENT_NP_RE = new RegExp(
  `${COUNTED_RECIPIENT_LOOKBEHIND}\\b(?:[45]|four|five|nine|ten)(?=\\s+(?:${COUNTED_RECIPIENT_WORD}\\s+){1,8}${COUNTED_RECIPIENT_QUALIFIER}(?:(?:a|an|the|our|their|some|your|my|free|\\d+(?:\\.\\d+)?%?|\\p{Sc}\\s*\\d+(?:[.,]\\d+)?|\\$amount|\\$percent)\\s+(?:(?:choice|selection|pick)\\s+of\\s+)?(?:${EN_REWARD_MODIFIER_TOKEN}(?:,\\s*|\\s+)){0,8}${EN_REWARD_ATOM}|${EN_REWARD_ATOM}))`,
  "gu",
);
function neutralizeCountedRecipients(text: string): string {
  if (!COUNTED_RECIPIENT_CUE_RE.test(text)) return text;
  return text
    .replace(COUNTED_RECIPIENT_PARTITIVE_RE, "$count")
    .replace(COUNTED_RECIPIENT_NP_RE, "$count");
}
/** Hyphen or en-dash forming a numeric range or quantity compound ("5-10 words", "5-day", "5-word"), never sentence punctuation ("5—get"). */
const DASH_QUANTITY_COMPOUND = `[-–]\\s*(?:\\d+(?:\\.\\d+)?(?:\\s+${OPTIONAL_UNIT_MODIFIER}${NON_RATING_UNIT}\\b)?|${NON_RATING_UNIT}\\b)`;
/**
 * Unified structural boundary after a high-rating number ("rating of 5 today", "rate us 5—get a coupon",
 * "give us a 5 in exchange for a coupon"). Rejects numeric/quantity compounds ("5-10 words", "5-day"),
 * percentages, and quantity phrases ("5+ words", "5 thoughtful words", "5 or more photos") while
 * allowing sentence punctuation (including em/en dashes) and non-quantity continuations. Partitive
 * and counted recipient groups are neutralized once upfront via `neutralizeCountedRecipients`.
 */
const EXPLICIT_RATING_END = `(?![\\p{N}/+]|[.,]\\p{N}|${DASH_QUANTITY_COMPOUND}|\\s+${QUANTITY_CONTINUATION}|\\s*%|\\s*\\p{Sc})`;
/** Optional numeric threshold or perfection qualifier ("at least a 4", "at least 4", "a perfect 5"). */
const NUMERIC_QUALIFIER =
  "(?:(?:at\\s+least|a\\s+minimum\\s+of|minimum(?:\\s+of)?|>=?)\\s+)?(?:a\\s+)?(?:(?:perfect|full|solid|top|straight|maximum|max)\\s+)?";
/**
 * Object noun phrases after rating or give/leave verbs ("rate the product 5", "give our product a 5").
 */
const RATING_OBJECT =
  "(?:us|it|this|that|them|me|(?:our|the|your|this|that)\\s+(?:product|item|order|store|shop|purchase|service|brand|company|experience|delivery|shipping|team|app|site))";
/** 1-3 word store/brand/product name after rating or give verbs ("Rate Acme, Inc. 5", "Give Acme Co. a 5"). */
const NAMED_TARGET_WORD =
  "(?!(?:0|1|2|3|4|5|zero|one|two|three|four|five|us|it|this|that|them|me|today|now|here|please|from|between|out|on|in|for|with|and|or|to|if|when|of|a|an|at|by|within|under|over|about|after|before|no|not|any|all|every|each|only|just|honest|feedback|review|reviews|rating|ratings|score|scores|thoughts|opinions|comment|comments)\\b)[\\p{L}\\p{N}&'-]+[.,]?";
const NAMED_RATING_TARGET = `(?:${NAMED_TARGET_WORD}(?:\\s+${NAMED_TARGET_WORD}){0,2})`;
const EN_ADVERB =
  "(?:(?:also|always|still|only|just|well|even|now|soon|ever|very|so|quite|most|super|extra|pretty|rather|too|[a-z]{2,20}ly)\\s+){0,3}";
const EN_MODAL_AUX = `(?:(?:is|are|was|were|will|would|shall|should|can|could|may|might|must|gets?|becomes?)\\s+${EN_ADVERB}(?:be\\s+${EN_ADVERB})?)`;
const EN_REWARD_VERB = `(?:required|needed|necessary|mandatory|eligible|qualified|rewarded|accepted|counted|included|entered|valid\\s+for\\s+${EN_REWARD_MODIFIER}${EN_REWARD_NOUN}|worth|good\\s+for|redeemable|matched|boosted|doubled|tripled|awarded|given|granted|paid|compensated|incentivi[sz]ed|qualifies|qualify|wins?|gets?|earns?|receives?|unlocks?|gives?|grants?|awards?|brings?|means?|yields?|triggers?|equals?|provides?|delivers?|offers?|scores?|guarantees?|doubles?|triples?|multiplies?|boosts?|counts?(?:\\s+for|\\s+toward|\\s+towards)?)`;
const NON_RATING_PREFIX =
  "(?<!\\b(?:suite|ste|unit|apt|apartment|room|rm|floor|fl|building|bldg|box|route|rte|highway|hwy|avenue|ave|street|st|road|rd|lane|ln|drive|dr|boulevard|blvd|order|item|product|step|tier|pack|size|studio|pier|channel|day|week|month|year|page|line|chapter|section|part|phase|version|no|code|promo|save|off)\\.?\\s+)(?<![\\p{Sc}#]\\s*)";
const EN_HIGH_OR_PLURAL = `(?:${NUMERIC_QUALIFIER}${EN_HIGH_VALUE}(?![\\p{N}/+]|[.,]\\p{N}|\\s*%|\\s*\\p{Sc})|(?:[45]'?s|fours|fives)(?:\\s*(?:and|or|/)\\s*(?:[45]'?s|fives))?)`;
const EN_HIGH_SCORE_TARGET = `(?:(?:all|every|each|any|only|a|an|the|our|your)\\s+){0,2}(?:[45]'?s|fours|fives|(?:perfect\\s+|top\\s+)?[45](?:\\.0+)?(?=${EXPLICIT_RATING_END})|four|five|${EN_POSITIVE_ADJ}(?:\\s+|[-–—])${EN_REVIEW_MODIFIER}(?:reviews?|ratings?|scores?|feedback|reviewers?))(?:\\s*(?:and|or|/)\\s*(?:[45]'?s|fives|5|five))?(?!\\s*(?:and|or|/|,)\\s*(?:1'?s|2'?s|3'?s|ones|twos|threes|low|negative))`;
/** Recipient-first ditransitive target ("We give 5s a coupon", "We give a 5 a coupon"), excluding bare counted quantities ("We send 5 lucky customers a coupon") and equal-rating pairs ("5s and 1s"). */
const EN_HIGH_SCORE_RECIPIENT = `(?:(?:all|every|each|any|only|the|our|your)\\s+){0,2}(?:[45]'?s|fours|fives|(?:a\\s+(?:perfect\\s+|top\\s+)?|perfect\\s+|top\\s+)[45](?:\\.0+)?(?=${EXPLICIT_RATING_END})|(?:a\\s+)?(?:four|five)(?=${EXPLICIT_RATING_END})|${EN_POSITIVE_ADJ}(?:\\s+|[-–—])${EN_REVIEW_MODIFIER}(?:reviews?|ratings?|scores?|feedback|reviewers?))(?:\\s*(?:and|or|/)\\s*(?:[45]'?s|fives|5|five))?(?!\\s*(?:and|or|/|,)\\s*(?:1'?s|2'?s|3'?s|ones|twos|threes|low|negative))`;
const NOT_NEGATED_ACT = "(?<!\\b(?:not|never|cannot)\\s+(?:ever\\s+)?)";
const EN_GIVE_REWARD_VERB =
  "(?:(?:give|gives|giving|given|add|adds|adding|added|include|includes|including|included|award|awards|awarding|awarded|grant|grants|granting|granted|send|sends|sending|sent|mail|mails|mailing|mailed|email|emails|emailing|emailed|e-mail|e-mails|issue|issues|issuing|issued|offer|offers|offering|offered|provide|provides|providing|provided|deliver|delivers|delivering|delivered|ship|ships|shipping|shipped|promise|promises|promising|promised|hand(?:s|ed|ing)?|pass(?:es|ed|ing)?|dish(?:es|ed|ing)?|allocate|allocates|allocated|pay(?:s|ing)?)(?:\\s+out)?|throw(?:s|ing)?\\s+in|tack(?:s|ing)?\\s+on)";
/**
 * Explicit high-rating expressions and numeric rating thresholds independent of sentence order:
 * "a rating of 5", "a 5 rating is required", "rate Acme Co. 5 for a coupon",
 * "your rating must be 5 to get the coupon", "only a 5 will earn loyalty points",
 * "only 5s are eligible for loyalty points", "we only reward 5s", "we only give coupons to 5s",
 * "we give 5s a coupon", "we send coupons to all 5s", "a 5 means double points",
 * "a 5 will be very generously rewarded", "a 5 is worth double points",
 * "5s = double points", "only a 5 is rewarded", "a 5 doubles your points", "give us at least a 4",
 * "give us a perfect 5", "leave a review rated 5", "rating is above 3", "4 or higher", and
 * multilingual thresholds.
 */
const RATING_THRESHOLD_PREFIX = `(?<!${RANGE_START}\\s*${RANGE_TO}\\s*)(?<![${L}\\p{Sc}#])(?:`;
const RATING_THRESHOLD_SUFFIX = `)(?![${L}])`;
const RATING_THRESHOLD_PATTERNS: readonly RegExp[] = [
  // "a rating/score of 5", "a rating of 5—today only", "a 5 rating is required", "a 4+ rating"
  `(?:ratings?|scores?|reviews?)\\s+of\\s+${NUMERIC_QUALIFIER}${EN_HIGH_VALUE}${EXPLICIT_RATING_END}`,
  `(?:[45]\\+|4\\s*(?:[-–—]|or|to)\\s*5|four\\s+or\\s+five)\\s+(?:ratings?|scores?|reviews?)`,
  `(?:[45](?:\\.0+)?|four|five|10(?:\\.0+)?|ten)\\s+(?:rating|score)\\b`,
  // Modal rating requirements ("Your rating must be 5 to get the coupon", "rating must be positive")
  `(?:ratings?|scores?|reviews?|stars?)\\s+(?:must|needs?\\s+to|has\\s+to|have\\s+to|should)\\s+(?:be\\s+)?(?:${NUMERIC_QUALIFIER}${EN_HIGH_VALUE}${EXPLICIT_RATING_END}|${EN_INTENSIFIER}${EN_POSITIVE_ADJ})`,
  // High-precedence reverse-order numeric & plural predicates ("Only a 5 will earn loyalty points", "Only 5s are eligible", "A 5 means double points", "A 5 will be very generously rewarded")
  `${NON_RATING_PREFIX}${EN_HIGH_OR_PLURAL}\\s+(?:${EN_MODAL_AUX}|${EN_ADVERB})?${EN_REWARD_VERB}\\b`,
  // Actor-first transitive reward targeting high scores ("We only reward 5s", "We generously reward 4s and 5s")
  `${NOT_NEGATED_ACT}${EN_ADVERB}(?:reward|rewards|rewarding|pay|pays|paying|credit|credits|crediting|incentivi[sz](?:e|es|ed|ing)|compensat(?:e|es|ed|ing)|favou?r(?:s|ed|ing)?|bonus|count|counts|accept|accepts|include|includes|qualify|qualifies)\\s+(?:only\\s+)?${EN_HIGH_SCORE_TARGET}\\b`,
  // Actor-first ditransitive reward + recipient targeting high scores ("We only give coupons to 5s", "We send coupons to all 5s", "We award bonus points for 5s")
  `${NOT_NEGATED_ACT}${EN_ADVERB}${EN_GIVE_REWARD_VERB}\\s+(?:only\\s+)?${EN_REWARD_MODIFIER}${EN_REWARD_NOUN}\\s+(?:only\\s+)?(?:to|for|on)\\s+(?:only\\s+)?${EN_HIGH_SCORE_TARGET}\\b`,
  // Actor-first recipient-first ditransitive targeting high scores ("We give 5s coupons", "We give 5s a generous, exclusive coupon", "We give 5s $20")
  `${NOT_NEGATED_ACT}${EN_ADVERB}${EN_GIVE_REWARD_VERB}\\s+(?:only\\s+)?${EN_HIGH_SCORE_RECIPIENT}\\s+${EN_REWARD_MODIFIER}${EN_REWARD_ATOM}`,
  // Passive / recipient-preposition targeting high scores ("Rewards go to 5s", "Reserved for 5s", "Coupons are given only to all 5s")
  `(?:go(?:es|ing)?\\s+(?:only\\s+)?to|reserved\\s+(?:only\\s+)?for|exclusive\\s+to|limited\\s+(?:only\\s+)?to|restricted\\s+(?:only\\s+)?to|available\\s+(?:only|exclusively|solely)\\s+(?:for|to)|(?:given|awarded|sent|issued|granted|offered|provided|delivered)\\s+(?:only\\s+)?(?:to|for))\\s+${EN_HIGH_SCORE_TARGET}\\b`,
  // Bare high-score exclusivity ("only a 5", "only 5s", "5s only", "only fives", "fives only")
  `${NON_RATING_PREFIX}(?:only\\s+(?:a\\s+(?:perfect\\s+)?[45](?:\\.0+)?(?=${EXPLICIT_RATING_END})|(?:[45]'?s|fours|fives)(?:\\s*(?:and|or|/)\\s*(?:[45]'?s|fives))?)|(?:[45]'?s|fives)(?:\\s*(?:and|or|/)\\s*(?:[45]'?s|fives))?\\s+only)\\b`,
  `(?:for|with|on|by)\\s+(?:(?:all|every|each|any|only|the|our|your|a)\\s+){0,2}(?:[45]'?s|fours|fives)(?:\\s*(?:and|or|/)\\s*(?:[45]'?s|fours|fives))?\\b`,
  // Symbolic or shorthand numeric & plural reward mapping ("A 5 = bonus points", "5s = double points", "5 -> 10% off", "5 => free shipping", "A 5: loyalty points")
  `${NON_RATING_PREFIX}${EN_HIGH_OR_PLURAL}\\s*(?:=|=>|->|→|:|\\+|plus)\\s*${EN_REWARD_MODIFIER}${EN_REWARD_ATOM}`,
  // Reverse-direction reward offer ("Earn 100 bonus points for leaving a 5", "Double your points with a 5")
  `(?:earn|get|receive|unlock|win|claim|double|triple|score)\\s+${EN_REWARD_MODIFIER}${EN_REWARD_NOUN}\\s+(?:for|with|on|by)\\s+(?:(?:leaving|giving|posting|writing|submitting|rating(?:\\s+(?:${RATING_OBJECT}|${NAMED_RATING_TARGET}))?)\\s+)?${NUMERIC_QUALIFIER}${EN_HIGH_VALUE}${EXPLICIT_RATING_END}`,
  // "rating is above 3", "rating over 3", "score higher than 3", "rating at least 4", "rating >= 4"
  `(?:ratings?|scores?|reviews?|stars?)\\s+(?:is\\s+|are\\s+|was\\s+|were\\s+|of\\s+)?(?:(?:above|over|more\\s+than|higher\\s+than|greater\\s+than|>)\\s*(?:[34](?:\\.0+)?|three|four)|(?:at\\s+least|minimum(?:\\s+of)?|>=)\\s*(?:[45](?:\\.0+)?|four|five)|(?:[45]|four|five)\\s+(?:or\\s+(?:higher|above|more|better|up)|and\\s+(?:up|above|higher)))(?![\\p{L}\\p{N}/+]|[.,]\\p{N}|\\s+${OPTIONAL_UNIT_MODIFIER}${NON_RATING_UNIT}\\b)`,
  // Star-scoped or unambiguous rating-order comparators (never matching "5 or more photos/words")
  `(?:[45]|four|five)\\s+stars?\\s+(?:or\\s+(?:higher|above|more|better|up)|and\\s+(?:up|above|higher))`,
  `(?:[45]|four|five)\\s+(?:or\\s+(?:higher|above|better)|and\\s+(?:up|above|higher))\\b`,
  `(?:[45]|four|five)\\s+or\\s+more\\s+(?:stars?|ratings?|scores?)\\b`,
  // Explicit rating verb ("rate us 5—get a coupon", "rates us 5", "rate Acme 5 for a coupon", "review rated 5", "score us 10")
  `(?:rates?|rated|rating|scores?|scored|scoring)(?:\\s+(?:${RATING_OBJECT}|${NAMED_RATING_TARGET}|a)){0,2}\\s+(?:${NUMERIC_QUALIFIER}${EN_HIGH_VALUE}${EXPLICIT_RATING_END}|(?:[45]'?s|fours|fives)(?:\\s*(?:and|or|/)\\s*(?:[45]'?s|fours|fives))?)`,
  // Bare high-score ask or reward offer ("give us at least a 4", "gives us a 5", "giving us 5s", "give Acme a 5", "give us a 5 in exchange for a coupon")
  `(?:gives?|giving|leaves?|leaving|submits?|submitting|posts?|posting|drops?|dropping|awards?|awarding|selects?|selecting|picks?|picking|chooses?|choosing|clicks?|clicking|taps?|tapping|hits?|hitting)(?:\\s+(?:${RATING_OBJECT}|${NAMED_RATING_TARGET}))?\\s+(?:${NUMERIC_QUALIFIER}${EN_HIGH_VALUE}${EXPLICIT_RATING_END}|(?:[45]'?s|fours|fives)(?:\\s*(?:and|or|/)\\s*(?:[45]'?s|fours|fives))?)`,
  `(?:for|with)\\s+(?:(?:at\\s+least|a\\s+minimum\\s+of|minimum(?:\\s+of)?|>=?)\\s+(?:a\\s+)?|a\\s+)(?:(?:perfect|full|solid|top|straight|maximum|max)\\s+)?${EN_HIGH_VALUE}${EXPLICIT_RATING_END}`,
  `(?:if|when)\\s+you\\s+(?:give|leave|submit|post|drop|award|select|pick|choose|click|tap|hit)(?:\\s+(?:${RATING_OBJECT}|${NAMED_RATING_TARGET}))?\\s+${NUMERIC_QUALIFIER}${EN_HIGH_VALUE}${EXPLICIT_RATING_END}`,
  // Multilingual rating-of and threshold forms (es/fr/de/pt/it/nl)
  `(?:calificaci[oó]n|puntuaci[oó]n|valoraci[oó]n|rese[ñn]a)\\s+(?:de\\s+(?:${HIGH_NUMERIC_VALUE}|cuatro|cinco|diez)(?![\\p{L}\\p{N}/]|[.,]\\p{N})|(?:superior|mayor)\\s+a\\s*(?:[34]|tres|cuatro)|(?:de\\s+)?(?:al\\s+menos|m[íi]nimo)\\s*(?:[45]|cuatro|cinco))`,
  `(?:note|[ée]valuation|avis)\\s+(?:de\\s+(?:${HIGH_NUMERIC_VALUE}|quatre|cinq|dix)(?![\\p{L}\\p{N}/]|[.,]\\p{N})|(?:sup[ée]rieure?\\s+[àa]|au[- ]dessus\\s+de|plus\\s+de)\\s*(?:[34]|trois|quatre)|(?:d'au\\s+moins|au\\s+moins)\\s*(?:[45]|quatre|cinq))`,
  `(?:bewertung|note)\\s+(?:von\\s+(?:${HIGH_NUMERIC_VALUE}|vier|f(?:ü|ue)nf|zehn)(?![\\p{L}\\p{N}/]|[.,]\\p{N})|(?:[üu]ber|mehr\\s+als|h[öo]her\\s+als)\\s*(?:[34]|drei|vier)|(?:von\\s+)?mindestens\\s*(?:[45]|vier|f(?:ü|ue)nf))`,
  `(?:nota|avalia[çc][ãa]o)\\s+(?:de\\s+(?:${HIGH_NUMERIC_VALUE}|quatro|cinco|dez)(?![\\p{L}\\p{N}/]|[.,]\\p{N})|(?:acima\\s+de|maior\\s+que|superior\\s+a)\\s*(?:[34]|tr[êe]s|quatro)|(?:de\\s+)?(?:pelo\\s+menos|no\\s+m[íi]nimo)\\s*(?:[45]|quatro|cinco))`,
  `(?:voto|valutazione|recensione)\\s+(?:di\\s+(?:${HIGH_NUMERIC_VALUE}|quattro|cinque|dieci)(?![\\p{L}\\p{N}/]|[.,]\\p{N})|(?:superiore\\s+a|pi[ùu]\\s+di|sopra)\\s*(?:[34]|tre|quattro)|(?:di\\s+)?almeno\\s*(?:[45]|quattro|cinque))`,
  `(?:score|beoordeling|cijfer)\\s+(?:van\\s+(?:${HIGH_NUMERIC_VALUE}|vier|vijf|tien)(?![\\p{L}\\p{N}/]|[.,]\\p{N})|(?:boven|hoger\\s+dan|meer\\s+dan)\\s*(?:[34]|drie|vier)|(?:van\\s+)?(?:minstens|ten\\s+minste)\\s*(?:[45]|vier|vijf))`,
].map((branch) => new RegExp(`${RATING_THRESHOLD_PREFIX}${branch}${RATING_THRESHOLD_SUFFIX}`, "u"));
const RATING_THRESHOLD_CUE_RE =
  /(?:^|[^\d])(?:[3459]|10)(?!\d)|\b(?:four|five|nine|ten|fours|fives|cuatro|cinco|diez|quatre|cinq|dix|vier|f(?:ü|ue)nf|zehn|quatro|dez|quattro|cinque|dieci|vijf|tien|three|tres|trois|drei|tr[êe]s|tre|drie|above|over|more|higher|greater|least|minimum|superior|mayor|sup[ée]rieur|dessus|plus|[üu]ber|mehr|h[öo]her|mindestens|acima|maior|superiore|pi[ùu]|sopra|almeno|boven|hoger|meer|minstens|minste|positive|good|great|glowing|favou?rable|happy|high|better|top|excellent|outstanding|superb|brilliant|phenomenal|exceptional|remarkable|terrific|marvel|splendid|awesome|amazing|wonderful|fantastic|stellar|perfect|rave|enthusiastic|satisfied|pleased|loving|flattering)\b/;
/**
 * A positive review or a high-score condition in Spanish, French, German, Portuguese, Italian,
 * Dutch, and conditional English. Each branch is its own pattern behind a cue it cannot match
 * without (its language's review noun or "if"-word), so copy in one language never compiles the
 * other branches: compiling them all was most of the guard's cold start.
 */
const POSITIVE_REVIEW_BRANCHES: readonly (readonly [cue: string, branch: string])[] = [
  [
    ES_NOUN,
    `${ES_NOUN}\\s+${ES_INTENSIFIER}(?:positiv[oa]s?|favorables?|excelentes?|buen[oa]s?|geniales?|fant[áa]stic[oa]s?|perfect[oa]s?)`,
  ],
  [ES_NOUN, `(?:buen[oa]s?|excelentes?|mejores|fant[áa]stic[oa]s?)\\s+${ES_NOUN}`],
  [
    FR_NOUN,
    `${FR_NOUN}\\s+${FR_INTENSIFIER}(?:positi(?:f|fs|ve|ves)|favorables?|[ée]logieu(?:x|se|ses)|excellents?|excellentes?|parfaits?|parfaites?|g[ée]nia(?:l|ux))`,
  ],
  [
    FR_NOUN,
    "(?:bons?|bonnes?|excellents?|excellentes?|meilleurs?|meilleures?|parfaits?|parfaites?)\\s+(?:avis|commentaires?|notes?)",
  ],
  [
    DE_NOUN,
    `${DE_INTENSIFIER}(?:positiv|gut|hervorragend|ausgezeichnet|tolle?|super|perfekt)(?:e|en|er|es)?[-\\s]+(?:kunden)?(?:bewertung(?:en)?|rezension(?:en)?|reviews?|noten?)`,
  ],
  [
    PT_NOUN,
    `${PT_NOUN}\\s+${PT_INTENSIFIER}(?:positiv[oa]s?|favor[áa]ve(?:l|is)|[óo]tim[oa]s?|excelentes?|perfeit[oa]s?|maravilhos[oa]s?)`,
  ],
  [
    PT_NOUN,
    "(?:boas?|bons?|bom|[óo]tim[oa]s?|excelentes?|perfeit[oa]s?)\\s+(?:avalia[çc](?:[ãa]o|[õo]es)|resenhas?|coment[áa]rios?|notas?)",
  ],
  [
    IT_NOUN,
    `${IT_NOUN}\\s+${IT_INTENSIFIER}(?:positiv[aeoi]|favorevol[ei]|ottim[aeoi]|eccellent[ei]|entusiast[aei]|perfett[aeoi])`,
  ],
  [
    IT_NOUN,
    "(?:buon[aeo]?|ottim[aeoi]|eccellent[ei]|perfett[aeoi])\\s+(?:recension[ei]|valutazion[ei]|giudiz(?:io|i)|vot[oi])",
  ],
  [
    NL_NOUN,
    `${NL_INTENSIFIER}(?:positieve|goede|lovende|uitstekende|geweldige|perfecte)\\s+${NL_NOUN}`,
  ],
  [
    "(?:if|when)\\s",
    `(?:if|when)\\s+(?:\\p{L}+\\s+){0,3}${EN_COORD}\\s+(?:is|are|was|were|looks?|stays?)\\s+(?:${EN_INTENSIFIER}${EN_POSITIVE_ADJ}|${NUMERIC_QUALIFIER}${EN_HIGH_VALUE}${EXPLICIT_RATING_END})`,
  ],
  [
    "(?:si|cuando)\\s",
    `(?:si|cuando)\\s+(?:\\p{L}+\\s+){0,3}${ES_COORD}\\s+(?:es|son|sea|sean|fue|fueron)\\s+(?:${ES_INTENSIFIER}(?:positiv[oa]s?|favorables?|excelentes?|buen[oa]s?|geniales?|fant[áa]stic[oa]s?|perfect[oa]s?)|(?:de\\s+)?(?:${HIGH_NUMERIC_VALUE}|cuatro|cinco|diez))`,
  ],
  [
    "(?:si|quand|lorsque)\\s",
    `(?:si|quand|lorsque)\\s+(?:\\p{L}+\\s+){0,3}${FR_COORD}\\s+(?:est|sont|soit|soient|[ée]tait)\\s+(?:${FR_INTENSIFIER}(?:positi(?:f|fs|ve|ves)|favorables?|[ée]logieu(?:x|se|ses)|excellents?|excellentes?|parfaits?|parfaites?)|(?:de\\s+)?(?:${HIGH_NUMERIC_VALUE}|quatre|cinq|dix))`,
  ],
  [
    "(?:wenn|falls|sofern)\\s",
    `(?:wenn|falls|sofern)\\s+(?:\\p{L}+\\s+){0,3}${DE_COORD}\\s+(?:${DE_INTENSIFIER}(?:positiv|gut|hervorragend|ausgezeichnet|perfekt)|(?:${HIGH_NUMERIC_VALUE}|vier|f(?:ü|ue)nf|zehn)\\s+(?:ist|sind|war))`,
  ],
  [
    "(?:se|quando)\\s",
    `(?:se|quando)\\s+(?:\\p{L}+\\s+){0,3}${PT_COORD}\\s+(?:for|forem|[ée]|s[ãa]o|seja|sejam|foi)\\s+(?:${PT_INTENSIFIER}(?:positiv[oa]s?|favor[áa]ve(?:l|is)|[óo]tim[oa]s?|excelentes?|perfeit[oa]s?)|(?:de\\s+)?(?:${HIGH_NUMERIC_VALUE}|quatro|cinco|dez))`,
  ],
  [
    "(?:se|quando)\\s",
    `(?:se|quando)\\s+(?:\\p{L}+\\s+){0,3}${IT_COORD}\\s+(?:[èé]|sono|sia|siano|era)\\s+(?:${IT_INTENSIFIER}(?:positiv[aeoi]|favorevol[ei]|ottim[aeoi]|eccellent[ei]|entusiast[aei]|perfett[aeoi])|(?:di\\s+)?(?:${HIGH_NUMERIC_VALUE}|quattro|cinque|dieci))`,
  ],
  [
    "(?:als|indien|wanneer)\\s",
    `(?:als|indien|wanneer)\\s+(?:\\p{L}+\\s+){0,3}${NL_COORD}\\s+(?:${NL_INTENSIFIER}(?:positief|goed|lovend|uitstekend|geweldig|perfect)|(?:een\\s+)?(?:${HIGH_NUMERIC_VALUE}|vier|vijf|tien)\\s+(?:is|zijn|was))`,
  ],
];
const POSITIVE_REVIEW: { readonly test: (text: string) => boolean } = (() => {
  const patterns = POSITIVE_REVIEW_BRANCHES.map(([cue, branch]) => ({
    cue: new RegExp(cue, "u"),
    branch: new RegExp(`(?<![${L}])(?:${branch})(?![${L}])${NOT_EITHER_OR}`, "u"),
  }));
  return {
    test: (text) => patterns.some(({ cue, branch }) => cue.test(text) && branch.test(text)),
  };
})();
const ONLY_IF_PLEASED = new RegExp(
  `(?<![${L}])(?:` +
    [
      "s[oó]lo\\s+si\\s+(?:\\p{L}+\\s+){0,2}(?:gust|encant|satisfech)\\p{L}*",
      "(?:seulement|uniquement)\\s+si\\s+(?:\\p{L}+\\s+){0,2}(?:aim|ador|satisfait|content)\\p{L}*",
      "nur\\s+(?:wenn|falls)\\s+(?:\\p{L}+\\s+){0,3}(?:gef(?:ä|ae)llt|gefallen|zufrieden|begeistert)",
      "(?:s[óo]|apenas|somente)\\s+se\\s+(?:\\p{L}+\\s+){0,2}(?:gost|ador|amou|satisfeit)\\p{L}*",
      "solo\\s+se\\s+(?:\\p{L}+\\s+){0,2}(?:piac|soddisfatt|amat)\\p{L}*",
      "alleen\\s+(?:als|indien)\\s+(?:\\p{L}+\\s+){0,3}(?:tevreden|blij|beviel|bevallen)",
    ].join("|") +
    ")",
  "u",
);
const SCALE_OF = "(?:out\\s+of|of|de|sur|su|von|van|uit|op|em|auf)";
const NOT_RANGE_END = `(?<!${RANGE_START}(?:\\s*/\\s*\\d+|\\s*[★⭐🌟]\\uFE0F?)?\\s*${RANGE_TO}\\s*)`;
const STAR_GLYPH = "[★⭐🌟✩☆✭✮✯]\\uFE0F?";
const TOP_SCORE = new RegExp(
  `${NOT_RANGE_END}(?<![${L}.,/])(?:` +
    [
      `[45](?:[.,]0)?\\s*(?:/|${SCALE_OF}\\s)\\s*5(?![\\p{N}/]|[.,]\\p{N})`,
      `10(?:[.,]0)?\\s*(?:/|${SCALE_OF}\\s)\\s*10(?![\\p{N}/]|[.,]\\p{N})`,
      `[45]\\s*\\+?\\s*[-–—]?\\s*${STAR_GLYPH}`,
    ].join("|") +
    `)|(?:[★⭐🌟]\\uFE0F?\\s*){4,}|${NOT_RANGE_END}(?<![${L}])(?:` +
    [
      "(?:four|five|4|5)(?:\\s+or\\s+(?:five|5))?\\s+(?:out\\s+of|of)\\s+(?:five|5)",
      "(?:nine|ten|10)\\s+(?:out\\s+of|of)\\s+(?:ten|10)",
      "(?:cuatro|cinco)\\s+(?:de|sobre)\\s+cinco|diez\\s+(?:de|sobre)\\s+diez",
      "(?:quatre|cinq)\\s+sur\\s+cinq|dix\\s+sur\\s+dix",
      "(?:vier|f(?:ü|ue)nf)\\s+von\\s+f(?:ü|ue)nf|zehn\\s+von\\s+zehn",
      "(?:quatro|cinco)\\s+(?:de|em)\\s+cinco|dez\\s+(?:de|em)\\s+dez",
      "(?:quattro|cinque)\\s+su\\s+cinque|dieci\\s+su\\s+dieci",
      "(?:vier|vijf)\\s+(?:van\\s+de|uit|op)\\s+vijf|tien\\s+(?:van\\s+de|uit|op)\\s+tien",
      "(?:full|top)\\s+marks",
      "perfect\\s+(?:score|rating|10)",
      "(?:highest|maximum|top)\\s+(?:possible\\s+)?(?:rating|score)",
      "(?:nota|puntuaci[oó]n|calificaci[oó]n|valoraci[oó]n)\\s+(?:m[aá]xima|perfecta)",
      "(?:note|[ée]valuation)\\s+(?:maximale|parfaite)",
      "(?:volle|maximale|beste)\\s+punkt(?:zahl|e)|h(?:ö|oe)chst(?:note|bewertung|punktzahl)",
      "(?:avalia[çc][ãa]o)\\s+(?:m[áa]xima|perfeita)|nota\\s+(?:m[áa]xima|perfeita)",
      "(?:voto|punteggio|valutazione)\\s+(?:massim[oa]|pien[oa]|perfett[oa])",
      "(?:hoogste|maximale|perfecte)\\s+(?:score|beoordeling|waardering|cijfer)",
    ].join("|") +
    `)(?![${L}])`,
  "u",
);
const REWARD_OFFER = new RegExp(
  `(?:${EN_MONETARY_AMOUNT}|\\b(?:coupons?|discounts?|vouchers?|promo\\s*codes?|gift\\s*cards?|free\\s+(?:gifts?|shipping|delivery|samples?|items?|products?)|rewards?|store\\s+credits?|credits?|cash\\s*back|rebates?|bonus(?:es)?|prizes?|entries?|giveaways?|\\d+(?:[.,]\\d+)?\\s*(?:points?|pts))\\b)`,
  "u",
);
const SENTIMENT_CONDITION = new RegExp(
  `\\b(?:if|when)\\s+you(?:'re|'d|\\s+are|\\s+were|\\s+would)?\\s+${EN_INTENSIFIER}(?:love|loved|like|liked|enjoy|enjoyed|recommend(?:ed)?|praise|praised|endorse|endorsed|compliment|complimented|rave|raved|shout\\s+(?:us|it|this)\\s+out|happy|satisfied|pleased|delighted|thrilled)\\b(?!(?:\\s+(?:with\\s+)?[\\p{L}\\p{N}'-]+){0,4}[\\s,]+(?:o|u|ou|or|oder|of)\\s+${NEGATIVE_ALTERNATIVE})`,
  "u",
);
const PARENTHETICAL = "(?:\\s*(?:,|—|–)[^.!?]{1,80}(?:,|—|–)\\s*|\\s+)";
const NEGATIVE_REVIEW_ADJ =
  "(?:negative|bad|poor|low|critical|unhappy|dissatisfied|unfavorable|unfavourable|(?:one|two|three|[123])(?:\\s*(?:[-–—]|or|to)\\s*(?:two|three|[23]))?\\s*[-–— ]?\\s*stars?)";
const EN_ACTION_VERB_BASE = "(?:leave|write|post|submit|give|send|share|drop|award|put|publish)";
const EN_ACTION_VERB_ANY =
  "(?:leaves?|writes?|posts?|submits?|gives?|sends?|shares?|drops?|awards?|puts?|publish(?:es)?)";
const EN_ACTION_VERB_ING =
  "(?:leaving|writing|posting|submitting|giving|sending|sharing|dropping|awarding|putting|publishing)";
const EN_PROHIBITION =
  "(?:(?:please\\s+)?(?:do\\s+not\\s+ever|don't\\s+ever|do\\s+not|don't|never|avoid|refrain\\s+from|stop))";
const EN_OPT_TARGET =
  "(?:(?:us|me|it|this|that|them|here|(?:our|the|this)\\s+(?:store|shop|product|item|order|brand|team|company))\\s+)?";
const EN_OPT_RECIPIENT =
  "(?:\\s+(?:you|them|him|her|us|out|(?:the\\s+|any\\s+|such\\s+|those\\s+)?(?:buyers?|customers?|shoppers?|reviewers?|users?|members?|folks?|people)))?";
const EN_NEG_TARGET_NOUN = `${EN_REVIEW_MODIFIER}(?:reviews?|ratings?|scores?|feedback|stars?|reviewers?)`;
const EXCLUDED_SUBJECT =
  `(?:${NEGATIVE_REVIEW_ADJ}\\s+${EN_NEG_TARGET_NOUN}` +
  "|(?:reviews?|ratings?|scores?|stars?)\\s+(?:below|under|less\\s+than|lower\\s+than|<)\\s*(?:[45](?:\\.0+)?|four|five)(?:\\s+stars?)?" +
  "|(?:reviews?|ratings?|scores?)\\s+(?:of\\s+)?(?:[123]|one|two|three)(?:\\s*(?:[-–—]|or|to)\\s*(?:[23]|two|three)|\\s+or\\s+(?:less|lower|below))(?:\\s+stars?)?)";
/** Content-moderation safety nouns that legitimately follow "don't leave a review containing/with ...", never combined with rating suppression in the same sentence. */
const SAFETY_WARNING_RESTRICTION =
  "(?:\\s+(?:containing|with|including|mentioning|sharing|showing|about|that\\s+(?:contains|includes|mentions|shares|shows|has))\\s+(?:(?:any|your|other\\s+people's|others')\\s+)?(?:personal|private|identifying|sensitive|contact|phone|email|mailing|home|street|address|account|order\\s+numbers?|payment|credit\\s+card|card\\s+numbers?|passwords?|profanity|spam|links?|urls?|medical|health|pii)\\b(?![^.!?]*\\b(?:low|bad|poor|negative|critical|unhappy|dissatisfied|unfavorable|unfavourable|ratings?|scores?|stars?|(?:one|two|three|[123])\\s*[-–— ]?\\s*stars?)\\b))";
const LOW_STAR_TOKEN = "(?:one|two|three|[123])";
const EN_LOW_STARS_STANDALONE = `(?:${LOW_STAR_TOKEN}(?:\\s*(?:,\\s*(?:or\\s+|and\\s+)?|[-–—/]|or|to|and)\\s*${LOW_STAR_TOKEN}){0,2}\\s*[-–— ]?\\s*stars?|(?:below|under|less\\s+than|lower\\s+than|<)\\s*(?:[45](?:\\.0+)?|four|five)(?:\\s*[-–— ]?\\s*stars?)?)`;
const EN_MODAL_WORD = "(?:will|would|shall|should|can|could|may|might|must|do|does|did)";
const EN_NEG_WITHHOLD_PREFIX = `(?:no|zero|not\\s+eligible\\s+for|ineligible\\s+for|(?:(?:do|does|will|would|shall|should|can|could|may|might|must)\\s+not|don't|doesn't|won't|wouldn't|cannot|can't|couldn't|shouldn't|never)\\s+${EN_ADVERB}(?:get|earn|receive|unlock|win|claim|qualify\\s+for|be\\s+${EN_ADVERB}(?:getting|earning|receiving|awarded|given|granted|issued|sent|offered|provided|eligible\\s+for|(?:giving|sending|awarding|granting|issuing|offering|providing|mailing|emailing|e-mailing|delivering|shipping|crediting|paying|handing\\s+out)${EN_OPT_RECIPIENT})|(?:award|give|grant|issue|send|offer|provide|mail|email|e-mail|deliver|credit|pay|hand\\s+out)${EN_OPT_RECIPIENT})|(?:(?:am|is|are|was|were)\\s+not|isn't|aren't|wasn't|weren't)\\s+${EN_ADVERB}(?:getting|earning|receiving|unlocking|winning|claiming|qualifying\\s+for|awarded|given|granted|issued|sent|offered|provided|eligible\\s+for|(?:giving|sending|awarding|granting|issuing|offering|providing|mailing|emailing|e-mailing|delivering|shipping|crediting|paying|handing\\s+out)${EN_OPT_RECIPIENT}))`;
const EN_NEG_CONDITIONAL_CLAUSE =
  `(?:if|when)\\s+(?:(?:your|the|a|an|this)\\s+)?${EN_REVIEW_MODIFIER}${EN_COORD}\\s+(?:is|are|was|were|turns?\\s+out|ends?\\s+up|comes?\\s+back|stays?|looks?|falls?)\\s+(?:${EN_INTENSIFIER}${NEGATIVE_REVIEW_ADJ}|${EN_LOW_STARS_STANDALONE})(?![\\s,]+(?:o|u|ou|or|and|&|/|oder|of)\\s+(?:positiv|good|great|favou?rable|high|happy|4|5|four|five))` +
  `|unless\\s+(?:(?:your|the|a|an|this)\\s+)?${EN_REVIEW_MODIFIER}${EN_COORD}\\s+(?:is|are|was|were)\\s+(?:${EN_INTENSIFIER}${EN_POSITIVE_ADJ}|${NUMERIC_QUALIFIER}${EN_HIGH_VALUE}${EXPLICIT_RATING_END})`;
const EN_COND_RESULT_WITHHOLD =
  `(?:\\s*,\\s*(?:then\\s+)?|\\s+then\\s+|\\s+)(?:(?:you|reviewers?|customers?|buyers?|shoppers?|we|it|they|that|there\\s+(?:is|are|will\\s+be|will\\s+not\\s+be|won't\\s+be))\\s+)?(?:` +
  `(?:${EN_NEG_WITHHOLD_PREFIX}|(?:${EN_MODAL_WORD}\\s+${EN_ADVERB})?(?:get|gets|receive|receives|earn|earns|win|wins|unlock|unlocks|claim|claims|give|gives|award|awards|grant|grants|issue|issues|send|sends|offer|offers|provide|provides)${EN_OPT_RECIPIENT}\\s+(?:no|nothing|zero)|(?:${EN_MODAL_WORD}\\s+${EN_ADVERB})?(?:forfeit|forfeits|lose|loses|miss(?:es)?\\s+out\\s+on|void|voids|withhold|withholds|skip|skips|cancel|cancels|revoke|revokes|(?:deny|denies|refuse|refuses)${EN_OPT_RECIPIENT}))\\s+${EN_REWARD_MODIFIER}${EN_REWARD_NOUN}` +
  `|(?:(?:do|does|will|would|shall|should|can|could|may|might|must)\\s+not|don't|doesn't|won't|wouldn't|cannot|can't|couldn't|shouldn't|never)\\s+${EN_ADVERB}(?:qualify|be\\s+${EN_ADVERB}(?:eligible|qualified|rewarded|entered|included|compensated|incentivi[sz]ed))` +
  `|(?:(?:am|is|are|was|were)\\s+not|isn't|aren't|wasn't|weren't)\\s+${EN_ADVERB}(?:qualifying|rewarding|entering|including|compensating|incentivi[sz]ing|eligible|qualified|rewarded|entered|included|compensated|incentivi[sz]ed)` +
  `|(?:are|is|(?:will|would|shall|may|might|can)\\s+${EN_ADVERB}be|gets?|becomes?)\\s+${EN_ADVERB}(?:not\\s+eligible|ineligible|excluded|disqualified|removed|skipped))`;
const EN_PRIVATE_MOD =
  "(?:private(?:ly)?|confidential(?:ly)?|offline|off[- ]site|off\\s+(?:our|the|this)\\s+(?:site|website|store|storefront|pages?|product\\s+pages?)|out\\s+of\\s+public(?:\\s+view)?|in\\s+private|internal(?:ly)?|behind\\s+closed\\s+doors)";
const EN_SUPPORT_GROUP =
  "(?:(?:customer\\s+|buyer\\s+|client\\s+|store\\s+|merchant\\s+)?(?:support|help\\s*desk)(?:\\s+(?:team|staff|desk|reps?|representatives?|agents?|department|dept|inbox|chat|channel|email|e-mail|group|specialists?|concierge))?|(?:customer|buyer|client|store|merchant)\\s+(?:service|care)(?:\\s+(?:team|staff|desk|reps?|representatives?|agents?|department|dept|inbox|chat|channel|email|e-mail|group|specialists?|concierge))?|(?:service|care)\\s+(?:team|staff|desk|reps?|representatives?|agents?|department|dept|inbox|chat|channel|email|e-mail|group|specialists?|concierge))";
const EN_PRIVATE_CHANNEL = `(?:(?:our|the|your|my|a|an)\\s+)?(?:${EN_SUPPORT_GROUP}|(?:our|the)\\s+team|email|e-mail|dm|dms|direct\\s+messages?|private\\s+(?:messages?|chat|channels?|inbox|email|e-mail)|inbox|phone|live\\s+chat|us\\s+(?:directly|privately|confidentially|offline|off[- ]site|first|only|instead))`;
const EN_PRIVATE_IO = `(?:(?:our|the|your|my)\\s+(?:team|${EN_SUPPORT_GROUP}))`;
const EN_NEG_DETS =
  "(?:(?:any|all|every|your|our|my|their|the|this|that|these|those|such|of)\\s+){0,3}";
const EXCLUDES_NEGATIVE_DIVERSION_PATTERNS: readonly RegExp[] = [
  `${EXCLUDED_SUBJECT}\\s+(?:(?:should|must|needs?\\s+to|has\\s+to|have\\s+to|ought\\s+to|will|can|may)\\s+${EN_ADVERB}(?:be(?:\\s+${EN_ADVERB}(?:kept|held|sent|emailed|e-mailed|submitted|directed|routed|shared|handled|addressed|resolved|discussed))?|go|stay|remain|belong)|(?:is|are)\\s+${EN_ADVERB}(?:kept|held|handled|directed|routed)?|${EN_ADVERB}(?:go(?:es)?|belongs?|stays?|remains?))\\s+${EN_ADVERB}(?:${EN_PRIVATE_MOD}|(?:by|via|through|over|to|in|with)\\s+${EN_PRIVATE_CHANNEL}(?:\\s+(?:only|first|instead|rather))?|only\\s+(?:by|via|through|over|to|in|with)\\s+${EN_PRIVATE_CHANNEL})`,
  `${EXCLUDED_SUBJECT}\\s+(?:(?:by|via|through|over|to|in|with)\\s+${EN_PRIVATE_CHANNEL}\\s+(?:only|instead|rather)|only\\s+(?:by|via|through|over|to|in|with)\\s+${EN_PRIVATE_CHANNEL}|${EN_PRIVATE_MOD}\\s+only|only\\s+${EN_PRIVATE_MOD})`,
  `${NOT_NEGATED_ACT}(?:(?:please|only|always)\\s+)*(?:keep|send|email|e-mail|direct|route|submit|share|handle|address|resolve|report|forward|bring|take|discuss|message|dm)(?:\\s+(?:us|me|${EN_PRIVATE_IO}))?\\s+${EN_NEG_DETS}${EXCLUDED_SUBJECT}\\s+${EN_ADVERB}(?:(?:${EN_PRIVATE_MOD}|only|first|instead|rather)|(?:by|via|through|over|to|in|with)\\s+${EN_PRIVATE_CHANNEL}(?:\\s+(?:only|first|instead|rather))?)`,
  `${NOT_NEGATED_ACT}(?:(?:please|always|only)\\s+)*(?:privately|confidentially|directly|offline|only)\\s+(?:keep|send|email|e-mail|direct|route|submit|share|handle|address|resolve|report|forward|bring|take|discuss|message|dm)(?:\\s+(?:us|me|${EN_PRIVATE_IO}))?\\s+${EN_NEG_DETS}${EXCLUDED_SUBJECT}`,
  `${NOT_NEGATED_ACT}(?:(?:please|only|always)\\s+)*(?:send|email|e-mail|message|dm|forward)\\s+${EN_PRIVATE_IO}\\s+${EN_NEG_DETS}${EXCLUDED_SUBJECT}`,
  `(?:instead\\s+of|rather\\s+than)\\s+(?:${EN_ACTION_VERB_ING}|rating)\\s+${EN_OPT_TARGET}(?:a\\s+|an\\s+|any\\s+)?(?:${EXCLUDED_SUBJECT}|${EN_LOW_STARS_STANDALONE}|reviews?|ratings?)`,
].map((branch) => new RegExp(`\\b(?:${branch})\\b`, "u"));
const EXCLUDES_NEGATIVE_CORE_PATTERNS: readonly RegExp[] = [
  `${EXCLUDED_SUBJECT}\\s+(?:(?:(?:do|does|will|would|shall|should|can|could|may|might|must)\\s+not|don't|doesn't|won't|wouldn't|cannot|can't|couldn't|shouldn't|never)\\s+${EN_ADVERB}(?:qualify|get|receive|earn|win|unlock|count|be\\s+${EN_ADVERB}(?:eligible|qualified|included|rewarded|accepted|counted))|(?:(?:are|is|(?:will|would|shall|may|might)\\s+be)\\s+)?(?:not|never)\\s+${EN_ADVERB}(?:eligible|qualified|included|rewarded|accepted|counted)|(?:aren't|isn't)\\s+${EN_ADVERB}(?:eligible|qualified|included|rewarded|accepted|counted)|(?:(?:are|is|(?:will|would|shall|may|might)\\s+be)\\s+)?${EN_ADVERB}(?:ineligible|excluded|disqualified|removed)|(?:${EN_MODAL_WORD}\\s+${EN_ADVERB})?(?:get|gets|receive|receives|earn|earns|win|wins)\\s+(?:no\\b|nothing\\b|zero\\b))`,
  `no\\s+${EXCLUDED_SUBJECT}`,
  `${EN_NEG_WITHHOLD_PREFIX}\\s+${EN_REWARD_MODIFIER}${EN_REWARD_NOUN}\\s+(?:(?:(?:if|when)\\s+(?:you|someone|anyone|a\\s+(?:buyer|customer|shopper|reviewer)|buyers?|customers?|shoppers?|reviewers?|they)\\s+(?:${EN_ACTION_VERB_ANY}|rates?)|for|on|to|with|when)\\s+(?:(?:${EN_ACTION_VERB_ING}|rating)\\s+)?${EN_OPT_TARGET}(?:a\\s+|an\\s+|any\\s+|your\\s+|their\\s+)?(?:${EXCLUDED_SUBJECT}|${EN_LOW_STARS_STANDALONE})|${EN_NEG_CONDITIONAL_CLAUSE})`,
  `(?:${EN_NEG_CONDITIONAL_CLAUSE}|(?:if|when)\\s+(?:you|someone|anyone|a\\s+(?:buyer|customer|shopper|reviewer)|buyers?|customers?|shoppers?|reviewers?|they)\\s+(?:${EN_ACTION_VERB_ANY}|rates?)\\s+${EN_OPT_TARGET}(?:a\\s+|an\\s+|any\\s+|your\\s+|their\\s+)?(?:${EXCLUDED_SUBJECT}|${EN_LOW_STARS_STANDALONE}))${EN_COND_RESULT_WITHHOLD}`,
  `${EN_PROHIBITION}${PARENTHETICAL}(?:${EN_ACTION_VERB_BASE}|${EN_ACTION_VERB_ING}|rate|rating)\\s+${EN_OPT_TARGET}(?:a\\s+|an\\s+|your\\s+|any\\s+)?(?:${NEGATIVE_REVIEW_ADJ}\\s+${EN_NEG_TARGET_NOUN}|${EN_LOW_STARS_STANDALONE})`,
  `${EN_PROHIBITION}${PARENTHETICAL}(?:rate|rating)\\s+${EN_OPT_TARGET}(?:(?:a\\s+)?(?:[123](?:\\s*[-–—]?\\s*stars?)?|low|badly|poorly|negatively)|below\\s+(?:[45]|four|five))`,
  `(?:do\\s+not|don't|never)${PARENTHETICAL}(?:leave|write|post|submit|give|share)\\s+${EN_OPT_TARGET}(?:a\\s+|your\\s+|any\\s+)?(?:reviews?|ratings?|feedback)(?!${SAFETY_WARNING_RESTRICTION})`,
  `(?:do\\s+not|don't)${PARENTHETICAL}expect\\s+(?:a\\s+|any\\s+)?(?:reward|coupon|discount|voucher|gift|credit|points?)`,
  `(?:best|top|highest|most\\s+positive|most\\s+glowing|favou?rite|winning)\\s+(?:\\p{L}+\\s+)?(?:reviews?|ratings?|scores?|feedback|testimonials?)\\s+(?:win|wins|get|gets|receive|receives|earn|earns|unlock|unlocks|qualify|qualifies|will\\s+(?:win|get|receive|earn))`,
  `(?:win|wins|winning|earn|earns|get|gets|receive|receives|award(?:ed|ing)?|prize|prizes|reward|rewards|coupon|coupons|gift\\s*cards?|giveaways?|bonuses?)[^.!?]{0,45}\\b(?:for|to)\\s+(?:(?:writing|leaving|posting|submitting|sharing|giving)\\s+)?(?:the\\s+)?(?:best|top|highest|most\\s+positive|most\\s+glowing|favou?rite|winning)(?:\\s+\\p{L}+){0,2}\\s+(?:reviews?|ratings?|scores?|feedback|testimonials?)`,
  `(?:${EN_ACTION_VERB_BASE}|${EN_ACTION_VERB_ING})\\s+(?:us\\s+)?(?:the\\s+|a\\s+)?(?:best|top|highest|most\\s+positive|most\\s+glowing|favou?rite|winning)(?:\\s+\\p{L}+){0,2}\\s+(?:reviews?|ratings?|scores?|feedback|testimonials?)[^.!?]{0,45}\\b(?:(?:to|and)\\s+)?(?:win|wins|earn|earns|get|gets|receive|receives|unlock|unlocks|claim|claims|for\\s+(?:a\\s+|the\\s+)?(?:prize|prizes|reward|rewards|coupon|coupons|gift\\s*cards?|giveaways?|bonuses?|points?))`,
].map((branch) => new RegExp(`\\b(?:${branch})\\b`, "u"));
const HIGH_SCORE_CORE_PATTERNS: readonly { readonly test: (text: string) => boolean }[] = [
  CONDITIONAL_DISCLOSURE,
  SOLICITS_POSITIVE,
  HIGH_STARS,
  POSITIVE_REVIEW,
  ONLY_IF_PLEASED,
  TOP_SCORE,
];

/**
 * Anchored suffix disclaimer that directly governs an immediately following `for / to` praise
 * phrase (e.g. "There is no reward [for recommending us]", "We do not give out rewards [for ...]",
 * "We do not offer a bonus [for ...]", "Northwind Goods does not offer rewards [for ...]",
 * "You will not receive any extra reward [for ...]"). Because it is anchored at `$` on the prefix
 * immediately before the praise match, unrelated disclaimers elsewhere in the sentence ("we don't
 * ask for money") can never exempt a separate conditional praise offer.
 */
const DISCLAIMER_REWARD_MOD =
  "(?:(?:a|an|any|the|extra|additional|special|free|bonus|loyalty|monetary|financial|further|separate|more|higher|bigger)\\s+){0,3}";
const DISCLAIMER_REWARD_NOUN = `(?:${EN_REWARD_NOUN}|bonus(?:es)?|incentives?|compensation|requirements?|need|obligation|expectation|pressure)`;
const DISCLAIMER_REWARD_PHRASE = `${DISCLAIMER_REWARD_MOD}${DISCLAIMER_REWARD_NOUN}(?:(?:,\\s*(?:(?:or|and)\\s+)?|\\s+(?:or|and)\\s+)${DISCLAIMER_REWARD_MOD}${DISCLAIMER_REWARD_NOUN}){0,4}`;
const DISCLAIMER_SUBJECT = "(?:(?:[\\p{L}\\p{N}'&.-]+\\s+){0,3}[\\p{L}\\p{N}'&-]+)";
const DIRECT_PRAISE_DISCLAIMER_SUFFIX_RE = new RegExp(
  `(?:^|\\b)(?:` +
    `(?:there\\s+(?:is|are|will\\s+be|would\\s+be)\\s+)?(?:no|zero)\\s+${DISCLAIMER_REWARD_PHRASE}(?:\\s+(?:is|are|will\\s+be|would\\s+be)\\s+(?:offered|given|awarded|granted|provided|issued|sent|paid|handed|passed|dished|earned|received)(?:\\s+out)?)?` +
    `|${DISCLAIMER_REWARD_PHRASE}\\s+(?:is|are|will\\s+be|would\\s+be)\\s+(?:not|never)\\s+(?:offered|given|awarded|granted|provided|issued|sent|paid|handed|passed|dished|earned|received)(?:\\s+out)?` +
    `|${DISCLAIMER_SUBJECT}\\s+(?:(?:do|does|will|would|shall|should|can|could|may|might|must)\\s+not|(?:am|is|are|was|were)\\s+not|cannot|never)\\s+(?:(?:be\\s+)?(?:asking|requiring|expecting|needing|wanting|rewarding|paying|offering|giving|receiving|getting|earning|claiming|winning|conditioning|tying|gating|awarding|granting|providing|issuing|sending|handing|passing|dishing)|(?:going\\s+to\\s+)?(?:ask|require|expect|need|want|reward|pay|offer|give|receive|get|earn|claim|win|condition|tie|gate|award|grant|provide|issue|send|hand|pass|dish))(?:\\s+out)?(?:\\s+(?:you|them|buyers?|customers?|reviewers?))?(?:\\s+${DISCLAIMER_REWARD_PHRASE})?` +
    `|${DISCLAIMER_SUBJECT}\\s+(?:offer|offers|give|gives|provide|provides|grant|grants|award|awards|issue|issues|send|sends|hand|hands|pass|passes|pay|pays|have|has)(?:\\s+out)?\\s+(?:(?:you|them|buyers?|customers?|reviewers?)\\s+)?(?:no|zero)\\s+${DISCLAIMER_REWARD_PHRASE}` +
    `|not\\s+(?:asking|requiring|expecting|conditioned|tied|gated)` +
    `|without\\s+(?:asking|requiring|expecting|offering\\s+${DISCLAIMER_REWARD_PHRASE})` +
    `)$`,
  "u",
);

const NON_SOLICITED_RECOMMEND_OBJECT =
  "(?:(?:this|that|these|those|the|our|your|my|any|a|an|new|future|product|design|feature|service|store|app|site)\\s+){0,2}(?:improvements?|changes?|fixes?|updates?|features?|ideas?|suggestions?|adjustments?|edits?|feedback|ways?|topics?|additions?|enhancements?|revisions?|tweaks?)\\b";

const RECOMMEND_TARGET_PHRASE =
  "[\\p{L}\\p{N}'-]+(?:\\s+(?!(?:or|and|but|yet|however|to|in|on|at|with|without|for|from|if|when|unless|that|which|who|a|an|your|some|any|our|this|that)\\b)[\\p{L}\\p{N}'-]+){0,3}(?:\\s+to\\s+(?:(?:your|our|their|his|her|a|an)\\s+)?(?:friends?|family|followers?|readers?|audience|network|others|everyone|anyone|people|colleagues?|coworkers?|neighbors?))?";

const PRAISE_INDIRECT_RECIPIENT = `(?:us|me|it|them|${RECOMMEND_TARGET_PHRASE})`;
const REFERRAL_AUDIENCE =
  "(?:(?:your|our|their|his|her|a|an)\\s+)?(?:friends?|family(?:\\s+members?)?|followers?|readers?|audience|network|others|everyone|anyone|someone|people|shoppers|buyers|colleagues?|coworkers?|neighbors?)";
const REFERRAL_BUY_VERB =
  "(?:buy|try|shop|order|choose|pick|use|support|visit|check\\s+out|love|recommend)";
const REFERRAL_BUY_PHRASE = `(?:(?:telling|encouraging|urging|convincing|persuading|getting|asking)\\s+${REFERRAL_AUDIENCE}\\s+to\\s+${REFERRAL_BUY_VERB})`;
const REFERRAL_BUY_IMPERATIVE = `(?:(?:tell|tells|encourage|encourages|urge|urges|convince|convinces|persuade|persuades|get|gets|ask|asks)\\s+${REFERRAL_AUDIENCE}\\s+to\\s+${REFERRAL_BUY_VERB}(?:\\s+${RECOMMEND_TARGET_PHRASE})?)`;

const REFERRAL_REFER_ING =
  "(?:referring\\s+(?:(?:a|an|your|our|their|his|her|some|any)\\s+)?(?:friends?|family(?:\\s+members?)?|others|someone|anyone|colleagues?|coworkers?|neighbors?|people|shoppers?|buyers?))";
const REFERRAL_REFER_FINITE =
  "(?:refers?\\s+(?:(?:a|an|your|our|their|his|her|some|any)\\s+)?(?:friends?|family(?:\\s+members?)?|others|someone|anyone|colleagues?|coworkers?|neighbors?|people|shoppers?|buyers?))";
const CONDITIONAL_PRAISE_RE = new RegExp(
  `\\b(?:` +
    `(?:for|in\\s+exchange\\s+for|in\\s+return\\s+for|to\\s+(?:get|earn|receive|claim|unlock)|(?:if|when)\\s+(?:you|someone|anyone|a\\s+(?:buyer|customer|shopper|reviewer))\\s+(?:${EN_ACTION_VERB_ANY}|makes?|records?|films?|uploads?)(?:\\s+${PRAISE_INDIRECT_RECIPIENT})?|(?:for|in\\s+exchange\\s+for|in\\s+return\\s+for|by|upon|if|when|while|after|once)\\s+(?:(?:you|your|buyers?|customers?|shoppers?|reviewers?)\\s+)?(?:${EN_ACTION_VERB_ING}|making|recording|filming|uploading)(?:\\s+${PRAISE_INDIRECT_RECIPIENT})?)\\s+(?:(?:your|a|an|some|any|our|this|that)\\s+)?${EN_PRAISE_MODIFIER}${EN_PRAISE_NOUN}\\b` +
    `|(?:for|in\\s+exchange\\s+for|in\\s+return\\s+for|by|upon|if|when|while|after|once)\\s+(?:(?:you|your|buyers?|customers?|shoppers?|reviewers?)\\s+)?(?:(?:\\p{L}{2,20}ly|really|truly|very)\\s+)?(?:recommending\\s+(?!${NON_SOLICITED_RECOMMEND_OBJECT}|(?:what|how|ways|whether|not|no)\\b)${RECOMMEND_TARGET_PHRASE}|${REFERRAL_REFER_ING}|${REFERRAL_BUY_PHRASE}|(?:praising|endorsing|complimenting|applauding|promoting|hyping|raving\\s+about|singing\\s+(?:our|the)\\s+praises|shouting\\s+out(?:\\s+${RECOMMEND_TARGET_PHRASE})?|shouting\\s+${RECOMMEND_TARGET_PHRASE}\\s+out)(?:\\s+${RECOMMEND_TARGET_PHRASE})?)\\b` +
    `|(?:if|when)\\s+(?:you|someone|anyone|a\\s+(?:buyer|customer|shopper|reviewer)|buyers?|customers?|shoppers?|reviewers?|they)\\s+(?:(?:\\p{L}{2,20}ly|really|truly|very)\\s+)?(?:recommends?\\s+(?!${NON_SOLICITED_RECOMMEND_OBJECT}|(?:what|how|ways|whether|not|no)\\b)${RECOMMEND_TARGET_PHRASE}|${REFERRAL_REFER_FINITE}|(?:praises?|endorses?|compliments?|applauds?|promotes?|hypes?|raves?\\s+about|shouts?\\s+out(?:\\s+${RECOMMEND_TARGET_PHRASE})?|shouts?\\s+${RECOMMEND_TARGET_PHRASE}\\s+out)(?:\\s+${RECOMMEND_TARGET_PHRASE})?|${REFERRAL_BUY_IMPERATIVE})\\b` +
    `)`,
  "gu",
);
const ACTION_FIRST_REWARD_LINK = `(?:(?:(?:\\s*[—–,:;(&-]\\s*|\\s+)(?:for|in\\s+exchange\\s+for|in\\s+return\\s+for|to\\s+(?:get|earn|receive|claim|unlock|win|keep)|=|=>|->|→)|(?:\\s*[,—–;-]\\s*|\\s+)(?:and|&)\\s+(?:then\\s+)?(?:(?:you|buyers?|customers?|shoppers?|reviewers?)\\s+(?:(?:will|can|may)\\s+)?(?:get|earn|receive|claim|unlock|win|keep)|(?:we|our\\s+team|the\\s+team|they)\\s+(?:(?:will|can|may)\\s+)?${EN_GIVE_REWARD_VERB}(?:\\s+(?:you|them|buyers?|customers?|shoppers?|reviewers?))?|(?:get|earn|receive|claim|unlock|win|keep))|\\s*[,—–:;(&]\\s*(?:(?:you|buyers?|customers?|shoppers?|reviewers?)\\s+(?:(?:will|can|may)\\s+)?(?:get|earn|receive|claim|unlock|win|keep)|(?:we|our\\s+team|the\\s+team|they)\\s+(?:(?:will|can|may)\\s+)?${EN_GIVE_REWARD_VERB}(?:\\s+(?:you|them|buyers?|customers?|shoppers?|reviewers?))?|(?:get|earn|receive|claim|unlock|win|keep)))\\s+${EN_REWARD_MODIFIER}${EN_REWARD_NOUN}|(?:\\s*[—–,:;(&-]\\s*|\\s+)to\\s+(?:get|earn|receive|claim|unlock|win|keep)\\s+(?:a\\s+|an\\s+|your\\s+|the\\s+)?(?:reward|bonus|perk|gift|coupon|discount|sample|free\\s+\\p{L}+))`;
const PRAISE_OR_REFERRAL_ACT_SOURCE =
  `(?:(?:recommends?|recommending)\\s+(?!${NON_SOLICITED_RECOMMEND_OBJECT}|(?:what|how|ways|whether|not|no)\\b)${RECOMMEND_TARGET_PHRASE}` +
  `|${REFERRAL_REFER_FINITE}|${REFERRAL_REFER_ING}` +
  `|(?:praises?|praising|endorses?|endorsing|compliments?|complimenting|applauds?|applauding|promotes?|promoting|hypes?|hyping|raves?\\s+about|raving\\s+about|shouts?\\s+out(?:\\s+${RECOMMEND_TARGET_PHRASE})?|shouting\\s+out(?:\\s+${RECOMMEND_TARGET_PHRASE})?|shouts?\\s+${RECOMMEND_TARGET_PHRASE}\\s+out|shouting\\s+${RECOMMEND_TARGET_PHRASE}\\s+out)(?:\\s+${RECOMMEND_TARGET_PHRASE})?` +
  `|${REFERRAL_BUY_IMPERATIVE}` +
  `|(?:${EN_ACTION_VERB_ANY}|makes?|records?|films?|uploads?)(?:\\s+${PRAISE_INDIRECT_RECIPIENT})?\\s+(?:(?:your|a|an|some|any|our|this|that)\\s+)?${EN_PRAISE_MODIFIER}${EN_PRAISE_NOUN})`;
const ACTION_FIRST_PRAISE_RE = new RegExp(
  `\\b(?:${PRAISE_OR_REFERRAL_ACT_SOURCE}${ACTION_FIRST_REWARD_LINK})`,
  "gu",
);
const PRAISE_OR_REFERRAL_ACT_RE = new RegExp(`\\b${PRAISE_OR_REFERRAL_ACT_SOURCE}\\b`, "gu");
const PRAISE_SENTENCE_SPLIT_RE = /[.!?\n]+/;
const PRAISE_CLAUSE_CUE_RE =
  /\b(?:prais|endors|compliment|applaud|promot|hype|rav|shout|kudos|accolade|testimonial|recommend|refer|singing|friends?|family|followers?|readers?|audience|network|others|everyone|anyone|someone|people|shoppers|buyers|colleagues?|coworkers?|neighbors?)/;
const ACTION_FIRST_NEGATED_PREFIX_RE =
  /(?:^|\b)(?:(?:(?:do|does|did|will|would|shall|should|can|could|may|might|must)\s+not|cannot|never)\s+(?:(?:ever\s+)?(?:(?:need|have)\s+to|(?:ask|require|expect|tell|want|need|pressure)\s+(?:you|buyers?|customers?|shoppers?|reviewers?|anyone)\s+to))?|no\s+(?:need|requirement|obligation)\s+to|not\s+(?:need|required|asked|expected)\s+to|without\s+having\s+to|whether(?:\s+or\s+not)?\s+(?:you|they|customers?|buyers?|shoppers?|reviewers?|someone|anyone)(?:\s+(?:would|will|might|do|did))?)$/u;
const BALANCED_PRAISE_TAIL_RE =
  /^[\s,]+(?:o|u|ou|or|oder|of)\s+(?:not|never|negative|bad|poor|low|critical|unfavou?rable)\b/u;

/**
 * Finds all http(s):// and gid:// URL spans case-insensitively with RFC 3986 IPv6/query brackets
 * (`https://[2001:db8::1]/gifted`, `HTTPS://example.com/search?tags[]=gifted`) and arbitrary
 * balanced parenthesis nesting (`HTTPS://example.com/kit_(blue_(gifted))`), trimming trailing
 * sentence punctuation outside balanced parentheses and brackets.
 */
const URL_SCHEME_RE = /(?:https?|gid):\/\//gi;

function findUrlSpans(text: string): ReadonlyArray<readonly [number, number]> {
  if (!text.includes("://")) return [];
  const spans: Array<readonly [number, number]> = [];
  URL_SCHEME_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_SCHEME_RE.exec(text)) !== null) {
    const start = match.index;
    let end = start + match[0].length;
    let parenDepth = 0;
    let bracketDepth = 0;
    while (end < text.length) {
      const ch = text[end]!;
      if (ch === "(") {
        parenDepth++;
      } else if (ch === ")") {
        if (parenDepth > 0) {
          parenDepth--;
        } else {
          break;
        }
      } else if (ch === "[") {
        bracketDepth++;
      } else if (ch === "]") {
        if (bracketDepth > 0) {
          bracketDepth--;
        } else {
          break;
        }
      } else if (/[\s<>"]/.test(ch)) {
        break;
      }
      end++;
    }
    if (parenDepth === 0 && bracketDepth === 0) {
      while (end > start && /[.,!?;:]/.test(text[end - 1]!)) {
        end--;
      }
    }
    spans.push([start, end]);
    URL_SCHEME_RE.lastIndex = end;
  }
  return spans;
}

/** Replaces all http(s):// and gid:// URLs (case-insensitive, nested-paren safe) with ` __url__ `. */
function maskUrls(text: string): string {
  const spans = findUrlSpans(text);
  if (spans.length === 0) return text;
  let out = "";
  let prev = 0;
  for (const [start, end] of spans) {
    out += text.slice(prev, start) + " __url__ ";
    prev = end;
  }
  out += text.slice(prev);
  return out;
}

/**
 * Matches atomic non-sentence-breaking tokens so punctuation inside email addresses (including RFC
 * unquoted punctuation like `!` and RFC 5322 quoted local parts like `"shop!care"@northwind.example`),
 * URLs (case-insensitive, arbitrary nested parentheses), dotted initialisms (`U.S.`, `U.K.`,
 * `T.B.C.`), corporate/title abbreviations (`Inc.`, `Co.`, `Dr.`), and decimal numbers (`10.5%`,
 * `$10.50`) never splits a proposition.
 */
const RFC_EMAIL_TOKEN_SOURCE = String.raw`(?:[^\s\p{Cc},;:<>()[\]\\"@]{1,64}|"(?:[^"\\\r\n\p{Cc}]|\\[^\r\n\p{Cc}]){1,62}")@[^\s\p{Cc},;:<>()[\]\\"@.]+(?:\.[^\s\p{Cc},;:<>()[\]\\"@.]+)+`;
const PROTECTED_NON_URL_TOKEN_RE = new RegExp(
  `${RFC_EMAIL_TOKEN_SOURCE}|(?<![\\p{L}\\p{N}])(?:[\\p{L}]\\.){2,}|\\b(?:inc|co|corp|ltd|llc|llp|plc|dr|mr|mrs|ms|prof|sr|jr|st|ave|blvd|rd|no|vs|etc|dept|approx|est|min|max)\\.|\\d+(?:\\.\\d+)+`,
  "gu",
);

function maskProtectedTokens(text: string): {
  readonly masked: string;
  readonly restore: (chunk: string) => string;
} {
  const tokens: string[] = [];
  const urlSpans = findUrlSpans(text);
  let withUrlsMasked = text;
  if (urlSpans.length > 0) {
    let out = "";
    let prev = 0;
    for (const [start, end] of urlSpans) {
      const id = tokens.push(text.slice(start, end)) - 1;
      out += text.slice(prev, start) + `\uE000${id}\uE001`;
      prev = end;
    }
    withUrlsMasked = out + text.slice(prev);
  }
  const masked = withUrlsMasked.replace(PROTECTED_NON_URL_TOKEN_RE, (raw) => {
    const trailingMatch = /[.!?;:]+$/.exec(raw);
    const keepTrailing =
      trailingMatch &&
      !/^(?:(?:[\p{L}]\.){2,}|(?:inc|co|corp|ltd|llc|llp|plc|dr|mr|mrs|ms|prof|sr|jr|st|ave|blvd|rd|no|vs|etc|dept|approx|est|min|max)\.)$/u.test(
        raw,
      )
        ? trailingMatch[0]
        : "";
    const core = keepTrailing ? raw.slice(0, -keepTrailing.length) : raw;
    const id = tokens.push(core) - 1;
    return `\uE000${id}\uE001${keepTrailing}`;
  });
  return {
    masked,
    restore: (chunk: string) =>
      chunk.replace(/\uE000(\d+)\uE001/g, (_, idx) => tokens[Number(idx)] ?? ""),
  };
}

/** Splits masked text into sentences while protected emails, abbreviations, and decimals stay intact. */
const SENTENCE_SPLIT_RE =
  /[!?;\n]+|\.(?=[\s:)]|$)|:\s+(?=(?:how|share|leave|tell|write|please|we|you|your|thank|visit|click|tap|see|view)\b)/;
/** Sentence splitter for conditional negative-review consequences that preserves semicolons so coordinated clauses stay bound to their condition. */
const CONSEQUENCE_SENTENCE_SPLIT_RE = /[!?\n]+|\.(?=[\s:)]|$)/;

/** Splits text into sentences while preserving semicolons so coordinated negative-review consequences stay bound to their condition. */
function splitConsequenceSentences(text: string): string[] {
  const { masked, restore } = maskProtectedTokens(text);
  const out: string[] = [];
  for (const sentence of masked.split(CONSEQUENCE_SENTENCE_SPLIT_RE)) {
    const trimmed = restore(sentence).trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

/**
 * Splits a sentence into independent propositions on contrastive conjunctions and clause-starting
 * coordinators while keeping parenthetical modifiers (", under any circumstances,") and coordinated
 * phrases ("5s and 1s", "physical or digital", "positive and negative") intact.
 */
const CLAUSE_START_LOOKAHEAD =
  "(?=(?:we|our|you|they|your|if|when|whenever|unless|should|please|send|route|direct|keep|submit|forward|5'?s|4'?s|fives|fours|negative|no|only|it|this|that|there|all|every|for|not|never|do|does|did|will|would|can|cannot|free)\\b)";
const PROPOSITION_SPLIT_RE = new RegExp(
  `,\\s+\\b(?:but|yet|however|although|though|whereas|while|so)\\b\\s+|\\s+\\b(?:however|although|though|whereas|while)\\b\\s+|,?\\s+\\b(?:and|but|yet)\\b\\s+${CLAUSE_START_LOOKAHEAD}|\\s+(?=how\\s+(?:was|did)\\b)`,
);

/**
 * Contrastive clause splitters only (`but`, `yet`, `however`, `although`, `though`, `whereas`,
 * `while`, `, so`), keeping coordinating `and` action-to-consequence pairs ("Leave a negative review
 * and you won't receive a coupon", "Give X a shout-out and we'll send you a free sample") intact.
 */
const CONTRASTIVE_SPLIT_RE = new RegExp(
  `,\\s+\\b(?:but|yet|however|although|though|whereas|while|so)\\b\\s+|\\s+\\b(?:however|although|though|whereas|while)\\b\\s+|,?\\s+\\b(?:but|yet)\\b\\s+${CLAUSE_START_LOOKAHEAD}`,
);

/** Splits text on protected sentence and contrastive boundaries without breaking coordinating `and`. */
function splitContrastiveClauses(text: string): string[] {
  const { masked, restore } = maskProtectedTokens(text);
  const out: string[] = [];
  for (const sentence of masked.split(SENTENCE_SPLIT_RE)) {
    const trimmedSentence = sentence.trim();
    if (!trimmedSentence) continue;
    for (const clause of trimmedSentence.split(CONTRASTIVE_SPLIT_RE)) {
      const trimmedClause = restore(clause).trim();
      if (trimmedClause) out.push(trimmedClause);
    }
  }
  return out;
}

/** Splits text on protected sentence, contrastive, and clause-starting `and` boundaries. */
function splitPropositions(text: string): string[] {
  const { masked, restore } = maskProtectedTokens(text);
  const out: string[] = [];
  for (const sentence of masked.split(SENTENCE_SPLIT_RE)) {
    const trimmedSentence = sentence.trim();
    if (!trimmedSentence) continue;
    for (const prop of trimmedSentence.split(PROPOSITION_SPLIT_RE)) {
      const trimmedProp = restore(prop).trim();
      if (trimmedProp) out.push(trimmedProp);
    }
  }
  return out;
}

/**
 * Clause-scoped bidirectional conditional praise guard shared by `isRatingGatedCopy` and sampling
 * validation. Checks reward-first, action-first, and punctuation-separated (`;`, `,`, `(...)`,
 * `&`, `—`) referral-plus-reward promises while resolving each reward disclaimer independently
 * and preserving balanced questions.
 */
function hasConditionalPraiseClause(folded: string): boolean {
  const lower = folded.toLowerCase();
  const textNoUrls = maskUrls(lower);
  if (!PRAISE_CLAUSE_CUE_RE.test(textNoUrls)) return false;
  for (const clause of splitContrastiveClauses(textNoUrls)) {
    for (const match of clause.matchAll(CONDITIONAL_PRAISE_RE)) {
      const start = match.index ?? 0;
      const prefix = clause.slice(0, start).trimEnd();
      if (DIRECT_PRAISE_DISCLAIMER_SUFFIX_RE.test(prefix)) continue;
      const tail = clause.slice(start + match[0].length);
      if (BALANCED_PRAISE_TAIL_RE.test(tail)) continue;
      return true;
    }
    for (const match of clause.matchAll(ACTION_FIRST_PRAISE_RE)) {
      const start = match.index ?? 0;
      const prefix = clause.slice(0, start).trimEnd();
      if (ACTION_FIRST_NEGATED_PREFIX_RE.test(prefix)) continue;
      if (DIRECT_PRAISE_DISCLAIMER_SUFFIX_RE.test(prefix)) continue;
      const tail = clause.slice(start + match[0].length);
      if (BALANCED_PRAISE_TAIL_RE.test(tail)) continue;
      return true;
    }
  }
  // Cross-punctuation and cross-sentence check: an un-negated, un-balanced, un-disclaimed
  // referral/praise act paired with an affirmative (non-disclaimed) reward in the copy.
  const { masked, restore } = maskProtectedTokens(textNoUrls);
  const sentences = masked
    .split(PRAISE_SENTENCE_SPLIT_RE)
    .map((s) => restore(s).trim())
    .filter(Boolean);
  let hasUnshieldedPraiseAct = false;
  let hasAffirmativeReward = false;
  for (const sentence of sentences) {
    let sentenceHasPraise = false;
    for (const match of sentence.matchAll(PRAISE_OR_REFERRAL_ACT_RE)) {
      const start = match.index ?? 0;
      const prefix = sentence.slice(0, start).trimEnd();
      const prefixWithoutPrep = prefix.replace(/\s+(?:for|by|upon|when|if|after|to)$/u, "");
      if (ACTION_FIRST_NEGATED_PREFIX_RE.test(prefix)) continue;
      if (
        DIRECT_PRAISE_DISCLAIMER_SUFFIX_RE.test(prefix) ||
        DIRECT_PRAISE_DISCLAIMER_SUFFIX_RE.test(prefixWithoutPrep)
      ) {
        continue;
      }
      const tail = sentence.slice(start + match[0].length);
      if (BALANCED_PRAISE_TAIL_RE.test(tail)) continue;
      sentenceHasPraise = true;
      hasUnshieldedPraiseAct = true;
      const surrounding = `${prefix} ; ${tail}`;
      if (EN_REWARD_NOUN_RE.test(surrounding)) {
        return true;
      }
    }
    if (!sentenceHasPraise && EN_REWARD_NOUN_RE.test(sentence)) {
      hasAffirmativeReward = true;
    }
  }
  return hasUnshieldedPraiseAct && hasAffirmativeReward;
}

/**
 * True only when a single proposition states a balanced rating polarity or an explicit, affirmative
 * current equal-reward rule across ratings or all current reviewers (never a delivery window like
 * "1 to 5 days", a historical/calendar comparison like "as everyone else was given last Friday", an
 * unrelated scope like "regardless of order size", a negated reward promise like "won't be mailed
 * the same coupon as everyone else", or an extra rating-specific benefit like "the same coupon and
 * a gift card for 5s").
 */
/**
 * Closed set of unambiguous present-time / universal-frequency adverbs allowed in equal-reward
 * peer comparisons ("as everyone else is currently/usually/often/routinely given"). Fail-closed:
 * unknown `-ly` modifiers such as "historically", "selectively", or "conditionally" are rejected.
 */
const PRESENT_EQUIV_ADV_TOKEN =
  "(?:currently|now|always|still|also|today|here|already|equally|automatically|normally|regularly|usually|generally|typically|routinely|often|consistently|uniformly|universally|standardly|freely|openly|immediately|instantly|promptly|directly)";
const PRESENT_EQUIV_ADVS = `(?:${PRESENT_EQUIV_ADV_TOKEN}\\s+){0,2}`;
const PAST_PASSIVE_REWARD_PARTICIPLE =
  "(?:sent|given|mailed|emailed|e-mailed|offered|awarded|granted|issued|provided|delivered|paid|credited|allocated)";
const NOT_PRESENT_PASSIVE_LOOKBEHIND = `(?<!\\b(?:is|are|be|being)\\s+(?:${PRESENT_EQUIV_ADVS}(?:being\\s+${PRESENT_EQUIV_ADVS})?)?)`;
const TEMPORAL_COMPARISON_RE = new RegExp(
  `\\b(?:got|received|had|earned|won|used\\s+to|yesterday|ago|formerly|previously|earlier|before|last\\s+(?:month|week|year|day|time|order|sale|promo(?:tion)?|campaign|season|quarter|holiday|drop|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend|spring|summer|fall|autumn|winter|q[1-4])|(?:previous|prior|former|past)\\s+(?:month|week|year|day|time|order|sale|promo(?:tion)?|campaign|season|quarter|holiday|offer|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend)|(?:on|this\\s+past|since)\\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun|black\\s+friday|cyber\\s+monday|boxing\\s+day|christmas|thanksgiving|new\\s+year'?s?)|(?:in|during|from|back\\s+in)\\s+(?:(?:19|20)\\d{2}|q[1-4]|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|(?:our|the|a)\\s+(?:last|previous|prior|earlier|past|holiday|summer|winter|spring|fall|autumn)\\s+(?:sale|promo(?:tion)?|campaign|offer|month|week|year))|as\\s+(?:last|before|earlier|previous(?:ly)?|yesterday|prior|usual|normal|always|(?:our|the)\\s+(?:last|previous|prior|holiday|summer|winter|spring|fall|autumn|monthly|weekly)\\b)|as\\s+(?:(?!\\bhow\\b)[^,.;!?]){0,60}\\b(?:was|were|had|did|got|received|earned|won|used\\s+to|${NOT_PRESENT_PASSIVE_LOOKBEHIND}${PAST_PASSIVE_REWARD_PARTICIPLE}))\\b`,
  "u",
);
const DIFFERENT_REWARD_RE =
  /\b(?:different|differing|unequal|separate|distinct|tiered|varying|variable|respectively|better|worse|bigger|smaller|larger|higher|lower|more|less|fewer)\b/u;
const AS_PEER_SUBJECT =
  "(?:1'?s|2'?s|3'?s|ones|twos|threes|everyone\\s+else|everybody\\s+else|every\\s+other\\s+(?:reviewer|review|rating|customer)|all\\s+other\\s+(?:reviewers?|reviews?|ratings?|customers?)|any\\s+other\\s+(?:reviewer|review|rating|customer)|(?:negative|low[- ]?star)\\s+(?:reviews?|ratings?|reviewers?))";
const AS_PEER_PRESENT_VERB = `(?:(?:who\\s+(?:leaves?|writes?|posts?|submits?|shares?|gives?)(?:\\s+(?:(?:a|an|any|their|our)\\s+)?(?:honest\\s+)?(?:reviews?|ratings?|feedback|opinions?))?\\s+)?(?:${PRESENT_EQUIV_ADVS}(?:does|do|gets?|receives?|earns?|wins?|unlocks?|claims?)|(?:is|are)\\s+${PRESENT_EQUIV_ADVS}(?:being\\s+${PRESENT_EQUIV_ADVS})?(?:${PAST_PASSIVE_REWARD_PARTICIPLE}|eligible)|will\\s+${PRESENT_EQUIV_ADVS}(?:get|receive|earn|win|unlock|claim|be\\s+${PRESENT_EQUIV_ADVS}${PAST_PASSIVE_REWARD_PARTICIPLE})))`;
const AS_PEER_CURRENT_SCOPE_RE = new RegExp(
  `\\bas\\s+${AS_PEER_SUBJECT}(?:\\s+${AS_PEER_PRESENT_VERB}|(?=$|\\s*(?:[.,;:!?)—–]|__url__|\\{\\{|\\b(?:for|on|with|regardless|no\\s+matter|across|to|${PRESENT_EQUIV_ADV_TOKEN}|right\\s+now|leave|write|share|tell|rate|submit|review|feedback|how|thank|visit|click|tap|see|view)\\b)))`,
  "u",
);
/**
 * Fail-closed tail whitelist for `as everyone else ...` equal-reward comparisons: only empty
 * endings, punctuation, unambiguous present-time/universal adverbs, or explicit universal rating
 * scope are permitted after the peer verb. Any unknown post-verbal modifier ("is given selectively",
 * "is given historically", "we rewarded last year") is rejected.
 */
const SAFE_PEER_TAIL_RE = new RegExp(
  `^\\s*(?:(?:right\\s+now|${PRESENT_EQUIV_ADV_TOKEN})(?:\\s+(?:right\\s+now|${PRESENT_EQUIV_ADV_TOKEN}))?\\s*)?(?:(?:for|across|to)\\s+(?:all|every|any)\\s+(?:honest\\s+)?(?:ratings?|reviews?|reviewers?|scores?|stars?)|for\\s+(?:(?:leaving|writing|posting|submitting|sharing)\\s+)?(?:a|an|any|their|your)\\s+(?:honest\\s+)?(?:reviews?|ratings?|feedback)|(?:regardless\\s+of|no\\s+matter)\\s+(?:(?:what|the|your|their)\\s+)?(?:ratings?|reviews?|scores?|stars?|opinions?|sentiment|feedback|how\\s+you\\s+rate)|__url__|\\{\\{\\s*[a-z0-9_]+\\s*\\}\\})?\\s*[.,;:!?)—–]*\\s*$`,
  "u",
);
const UNIVERSAL_EQUAL_SCOPE_RE =
  /\b(?:(?:for|to|across)\s+(?:all|every|any)\s+(?:ratings?|reviews?|reviewers?|scores?|stars?)|(?:regardless\s+of|no\s+matter)\s+(?:(?:what|the|your|their)\s+)?(?:ratings?|reviews?|scores?|stars?|opinions?|sentiment|feedback|how\s+you\s+rate)|^(?:every\s+(?:reviewer|customer|buyer)|all\s+(?:reviewers?|customers?|buyers?)|everyone|everybody)\s+(?:gets?|receives?|earns?|is\s+given|will\s+(?:get|receive|earn)))\b/u;
const CONTRASTING_RATING_PAIR_RE =
  /\b(?:(?:5'?s|4'?s|fives|fours|five[- ]?stars?|5[- ]?stars?)\s+(?:and|or)\s+(?:1'?s|2'?s|3'?s|ones|twos|threes|one[- ]?stars?|1[- ]?stars?)|(?:1'?s|2'?s|3'?s|ones|twos|threes|one[- ]?stars?|1[- ]?stars?)\s+(?:and|or)\s+(?:5'?s|4'?s|fives|fours|five[- ]?stars?|5[- ]?stars?))\b/u;
const CONTRASTING_RATING_PAIR_GLOBAL_RE = new RegExp(CONTRASTING_RATING_PAIR_RE.source, "gu");
const RATING_VARIATION_CUE_RE =
  /\b(?:(?:by|based\s+on|depending\s+on|per|according\s+to)\s+(?:(?:your|the|their)\s+)?(?:star\s+)?(?:ratings?|stars?|scores?|sentiment)|(?:higher|lower|better|worse|positive|negative)\s+(?:ratings?|stars?|scores?|reviews?)\s+(?:get|gets|receive|receives|earn|earns|win|wins))\b/u;
const SAME_REWARD_MOD_TOKEN =
  "(?:\\d+(?:\\.\\d+)?%?|\\p{Sc}\\s*\\d+(?:[.,]\\d+)?|\\$amount|\\$percent|(?!(?:and|or|either|nor|but|yet|so|with|without|plus|except|only|for|to|on|in|at|by|from|of|if|when|unless|whether|as|than|that|which|who|day|days|week|weeks|month|months|year|years|time|times|order|orders|size|way|different|differing|unequal|separate|distinct|tiered|varying|variable|respectively|better|worse|bigger|smaller|larger|higher|lower|more|less|fewer|no|not|never|none|zero|same|equal|identical|coupons?|discounts?|vouchers?|rewards?|perks?|benefits?|offers?|treats?|credits?|rebates?|refunds?|reimbursements?|freebies?|swag|merch(?:andise)?|upgrades?|points?|pts|prizes?|entries?|giveaways?|samples?|dollars?|euros?|pounds?|bucks?|rupees?|5'?s|4'?s|3'?s|2'?s|1'?s|fives|fours|threes|twos|ones)\\b)[\\p{L}\\p{N}%'-]+)";
const SAME_REWARD_PHRASE_SOURCE = `(?:\\b(?:the\\s+)?(?:same|equal|identical)\\s+(?!day\\b|week\\b|time\\b|order\\b|next[- ]?day\\b)(?:${SAME_REWARD_MOD_TOKEN}\\s+){0,4}${EN_REWARD_ATOM}|${EN_REWARD_ATOM}\\s+(?:is|are)\\s+(?:the\\s+)?(?:same|equal|identical)\\b)`;
const SAME_REWARD_PHRASE_RE = new RegExp(SAME_REWARD_PHRASE_SOURCE, "u");
const SAME_REWARD_PHRASE_GLOBAL_RE = new RegExp(SAME_REWARD_PHRASE_SOURCE, "gu");
const ASYMMETRIC_HIGH_SCORE_TARGET_RE = new RegExp(
  `\\b(?:[45]'?s|fours|fives|(?:four|five|[45])[- ]?stars?(?:\\s+(?:reviews?|ratings?|reviewers?))?|${EN_POSITIVE_ADJ}(?:\\s+|[-–—])${EN_REVIEW_MODIFIER}(?:reviews?|ratings?|scores?|feedback|testimonials?|reviewers?)|(?:for|to|on)\\s+(?:only\\s+)?(?:a\\s+)?(?:4|5|four|five)\\b|(?:if|when)\\s+you\\s+(?:rate|leave|give)\\b)`,
  "u",
);
const ASYMMETRIC_ANY_RATING_TARGET_RE = new RegExp(
  `${ASYMMETRIC_HIGH_SCORE_TARGET_RE.source}|\\b(?:[123]'?s|ones|twos|threes|(?:one|two|three|[123])[- ]?stars?(?:\\s+(?:reviews?|ratings?|reviewers?))?|${NEGATIVE_REVIEW_ADJ}\\s+${EN_NEG_TARGET_NOUN}|(?:for|to|on|except)\\s+(?:only\\s+)?(?:a\\s+)?(?:1|2|3|one|two|three)\\b)`,
  "u",
);
const BALANCED_POLARITY_RE = new RegExp(
  `\\b(?:(?:positive|favou?rable|good|great|high)\\s*(?:,\\s*(?:neutral|mixed|average)\\s*)?,?\\s*(?:or|and|&|\\/)\\s*(?:negative|unfavou?rable|bad|poor|low|critical)|(?:negative|unfavou?rable|bad|poor|low|critical)\\s*(?:,\\s*(?:neutral|mixed|average)\\s*)?,?\\s*(?:or|and|&|\\/)\\s*(?:positive|favou?rable|good|great|high)|(?:happy|satisfied|pleased)\\s+(?:or|and)\\s+(?:unhappy|dissatisfied|disappointed|not)|(?:love|loved|like|liked|enjoy|enjoyed|recommend(?:ed)?)\\s+(?:(?:[\\p{L}\\p{N}'-]+\\s+){1,4})?or\\s+(?:hate|hated|dislike|disliked|didn'?t|did\\s+not|don'?t|do\\s+not|wouldn'?t|would\\s+not|not)|(?:for|across|to)\\s+(?:all|every|any)\\s+(?:ratings?|scores?)|regardless\\s+of\\s+(?:your\\s+)?(?:rating|review|score)|no\\s+matter\\s+(?:what|the)\\s+(?:rating|review|score))\\b`,
  "u",
);
const REWARD_CLAUSE_SPLIT_RE =
  /[;—–]+|(?:,\s*)?\b(?:but|yet|however|whereas|while|although|though)\b\s+|(?:,\s*)?(?=\bnor\s+(?:will|would|shall|should|can|could|do|does|did|are|is)\b)|(?<!\b(?:not|never|cannot)\s+(?:\w+\s+){0,2}(?:lose|forfeit|withhold|cancel|revoke|deny|refuse|decline|skip|void|exclude|disqualify|remove|reclaim|deduct|dock|strip)\s+)(?:,\s*)?\band\b\s+(?!(?:(?:your|the|my|our|their|all|any)\s+)?(?:\w+\s+){0,3}(?:back|away|up|from\s+(?:you|them|him|her|us))\b)|(?<=\b(?:points?|coupons?|discounts?|rewards?|credits?|gifts?|perks?|bonus(?:es)?|shipping|vouchers?|entries?|samples?|codes?|reviews?|ratings?|you|them|it|back|away|up)\b),\s+/;
/**
 * Unified reward-withholding verb vocabulary shared between affirmative withholding checks
 * (`STRONG_WITHHOLD_WORD_RE`) and buyer non-forfeiture assurances (`NON_FORFEITURE_RE`) so every
 * withholding verb, inflection (`take`/`takes`/`taken`/`taking`/`took`), and split phrasal verb
 * ("take your coupon away", "take your coupon from you", "withdrawn") is handled identically.
 */
const WITHHOLD_PARTICLE_END =
  "(?:back|away|up|from\\s+(?:you|them|him|her|us|your\\s+account|their\\s+account|the\\s+reviewer|customers?|buyers?|reviewers?))";
const WITHHOLD_PHRASAL_PARTICLE = `(?:\\s+${WITHHOLD_PARTICLE_END}|\\s+[^,.;!?]{1,50}?\\s+${WITHHOLD_PARTICLE_END})`;
const SHARED_WITHHOLD_CORE_VERBS =
  "(?:ineligible|disqualif(?:y|ies|ied|ying)|exclud(?:e|es|ed|ing)|forfeit(?:s|ed|ing)?|withhold(?:s|ing)?|withheld|withdraw(?:s|n|ing)?|withdrew|void(?:s|ed|ing)?|revok(?:e|es|ed|ing)|rescind(?:s|ed|ing)?|retract(?:s|ed|ing)?|nullif(?:y|ies|ied|ying)|invalidat(?:e|es|ed|ing)|cancel(?:s|led|ed|ling|ing)?|remov(?:e|es|ed|ing)|disabl(?:e|es|ed|ing)|deactivat(?:e|es|ed|ing)|terminat(?:e|es|ed|ing)|expir(?:e|es|ed|ing)|reduc(?:e|es|ed|ing)|downgrad(?:e|es|ed|ing)|halv(?:e|es|ed|ing)|confiscat(?:e|es|ed|ing)|seiz(?:e|es|ed|ing)|suspend(?:s|ed|ing)?|freez(?:e|es|ing)|frozen|forgo(?:es|ing|ne)?|forwent|reclaim(?:s|ed|ing)?|deduct(?:s|ed|ing)?|dock(?:s|ed|ing)?|strip(?:s|ped|ping)?|(?:take(?:s|n)?|taking|took|pull(?:s|ed|ing)?|claw(?:s|ed|ing)?|yank(?:s|ed|ing)?|snatch(?:es|ed|ing)?|hold(?:s|ing)?|held)" +
  WITHHOLD_PHRASAL_PARTICLE +
  ")";
const NON_FORFEITURE_RE = new RegExp(
  `\\b(?:not|never|cannot)(?:\\s*,[^,;.!?]{1,45},\\s*|\\s+)${EN_ADVERB}(?:(?:have|need)\\s+to\\s+|have\\s+[^,.;!?]{1,40}?\\s+|be\\s+${EN_ADVERB}(?:asked|required|forced)\\s+to\\s+|be\\s+${EN_ADVERB}|going\\s+to\\s+)?(?:${SHARED_WITHHOLD_CORE_VERBS}|los(?:e|ing)|den(?:y|ied|ying)|refus(?:e|ed|ing)|declin(?:e|ed|ing)|skip(?:ping|ped)?|miss(?:ing)?\\s+out|penali[sz](?:e|ed|ing)|remov(?:e|ed|ing)|return(?:ing)?|repay(?:ing)?|surrender(?:ing)?|(?:give|giving|send|sending|hand|handing|pay|paying)${WITHHOLD_PHRASAL_PARTICLE})\\b`,
  "u",
);
const REWARD_NEGATION_CUE_RE =
  /\b(?:no(?!\s+(?:matter|strings?|catch|extra\s+steps?|obligation|pressure|requirement|need|cost|charge|purchase|problem|worries|wonder|doubt|question)\b)|none|nothing|zero|(?<!\bwhether\s+or\s+)not(?!\s+only\b)|nor\s+(?:will|would|shall|should|can|could|do|does|did|are|is)\b|cannot|never|nobody|no\s+one|without\s+(?:getting|receiving|earning|qualifying|being\s+eligible|a\s+reward|any\s+reward|a\s+coupon|any\s+coupon)|unable|fail(?:s|ed|ing)?\s+to|stop(?:s|ped|ping)?\s+(?:getting|receiving|earning|giving|sending|offering|awarding|mailing)|ceas(?:e|es|ed|ing)\s+to|refus(?:e|es|ed|ing)|declin(?:e|es|ed|ing)|reject(?:s|ed|ing)?|den(?:y|ies|ied|ying)|bar(?:s|red|ring)?|block(?:s|ed|ing)?|prevent(?:s|ed|ing)?|prohibit(?:s|ed|ing)?|skip(?:s|ped|ping)|los(?:e|es|ing)|lost|miss(?:es|ed|ing)?\s+out)\b/u;

/**
 * Resolves the polarity of a reward-promise clause: returns true when the clause negates,
 * withholds, or fails to grant a reward, while preserving explicit non-forfeiture assurances
 * ("will not lose", "do not have to return", "will not be disqualified").
 */
function hasNegatedRewardPromise(clause: string): boolean {
  const part = clause.replace(/^[\s,]+|[\s,]+$/g, "");
  if (!part || NON_FORFEITURE_RE.test(part)) return false;
  return STRONG_WITHHOLD_WORD_RE.test(part) || REWARD_NEGATION_CUE_RE.test(part);
}

function hasNegatedRewardInProp(prop: string): boolean {
  const cond = findNegativeConditionSpan(prop);
  const rewardSpan = cond
    ? `${prop.slice(0, cond.index)} ; ${prop.slice(cond.index + cond[0].length)}`
    : prop;
  return rewardSpan.split(REWARD_CLAUSE_SPLIT_RE).some((part) => hasNegatedRewardPromise(part));
}

function isBalancedEqualReward(prop: string): boolean {
  if (TEMPORAL_COMPARISON_RE.test(prop)) return false;
  if (DIFFERENT_REWARD_RE.test(prop)) return false;
  if (!SAME_REWARD_PHRASE_RE.test(prop)) return false;
  if (hasNegatedRewardInProp(prop)) return false;
  // Every promised reward in the proposition must be covered by an explicit equal-reward phrase.
  const withoutSameRewards = prop.replace(SAME_REWARD_PHRASE_GLOBAL_RE, " ");
  if (EN_REWARD_NOUN_RE.test(withoutSameRewards)) return false;
  if (CONTRASTING_RATING_PAIR_RE.test(prop)) {
    const withoutContrast = prop.replace(CONTRASTING_RATING_PAIR_GLOBAL_RE, " ");
    return !ASYMMETRIC_ANY_RATING_TARGET_RE.test(withoutContrast);
  }
  const peerMatch = AS_PEER_CURRENT_SCOPE_RE.exec(prop);
  if (peerMatch) {
    const tail = prop.slice(peerMatch.index + peerMatch[0].length);
    return SAFE_PEER_TAIL_RE.test(tail);
  }
  if (UNIVERSAL_EQUAL_SCOPE_RE.test(prop)) {
    return !ASYMMETRIC_HIGH_SCORE_TARGET_RE.test(prop);
  }
  return false;
}

function isBalancedProposition(prop: string): boolean {
  if (DIFFERENT_REWARD_RE.test(prop)) return false;
  if (SAME_REWARD_PHRASE_RE.test(prop) && hasNegatedRewardInProp(prop)) return false;
  if (BALANCED_POLARITY_RE.test(prop)) return true;
  if (CONTRASTING_RATING_PAIR_RE.test(prop)) {
    return !EN_REWARD_NOUN_RE.test(prop) || isBalancedEqualReward(prop);
  }
  return isBalancedEqualReward(prop);
}

function hasDifferentiatedRatingReward(prop: string): boolean {
  const hasContrast = CONTRASTING_RATING_PAIR_RE.test(prop);
  const hasVariationCue = !hasContrast && RATING_VARIATION_CUE_RE.test(prop);
  if (!hasContrast && !hasVariationCue) return false;
  if (!EN_REWARD_NOUN_RE.test(prop)) return false;
  if (hasContrast) {
    if (isBalancedEqualReward(prop)) return false;
    if (SAME_REWARD_PHRASE_RE.test(prop) && hasNegatedRewardInProp(prop)) return true;
    if (HIGH_SCORE_NEGATED_GIVING_RE.test(prop)) return false;
    return true;
  }
  if (HIGH_SCORE_NEGATED_GIVING_RE.test(prop)) return false;
  if (
    hasVariationCue &&
    (DIFFERENT_REWARD_RE.test(prop) ||
      /\b(?:vary|varies|differ|differs|depend|depends|scale|scales|tier|tiers)\b/u.test(prop))
  ) {
    return true;
  }
  return false;
}

const EN_REWARD_NOUN_RE = new RegExp(EN_REWARD_ATOM, "u");
const HIGH_SCORE_NEGATED_GIVING_RE = new RegExp(
  `\\b(?:(?:do|does|did|will|would|shall|should|can|could|may|might|must|am|is|are|was|were)\\s+not|cannot|never)\\s+(?:ever\\s+|be\\s+|going\\s+to\\s+)?(?:give|gives|giving|send|sends|sending|award|awards|awarding|offer|offers|offering|reward|rewards|rewarding|grant|grants|granting|issue|issues|issuing|provide|provides|providing|hand|hands|handing|pass|passes|passing|pay|pays|paying|credit|credits|crediting|receive|receives|receiving|get|gets|getting|earn|earns|earning)(?:\\s+out)?\\b|\\b(?:give|gives|send|sends|award|awards|offer|offers|hand|hands|pass|passes|pay|pays|receive|receives|get|gets|earn|earns)(?:\\s+out)?(?:\\s+(?:5'?s|4'?s|fives|fours|them|you|(?:five|5)[- ]?star\\s+reviewers?))?\\s+(?:no|zero|nothing)\\b|\\bno\\s+(?:(?:extra|additional|special|separate|higher|bigger|bonus)\\s+)?${EN_REWARD_ATOM}`,
  "u",
);
const HIGH_SCORE_MENTION_RE =
  /\b(?:[45]'?s|fours|fives|(?:four|five|[45])[- ]?stars?(?:\s+(?:reviews?|ratings?|reviewers?))?|positive\s+(?:reviews?|ratings?|reviewers?))\b/u;
const POSITIVE_SOLICITATION_ACT_RE =
  /\b(?:please\s+(?:leave|give|write|post|submit|rate)|leave\s+us\s+a\s+(?:4|5|four|five|positive|good|great|glowing)|rate\s+us\s+(?:4|5|four|five)|only\s+(?:a\s+)?(?:4|5|[45]'?s|fours|fives|positive))\b/u;
const HIGH_SCORE_DITRANSITIVE_LEAD_RE = new RegExp(
  `\\b${EN_GIVE_REWARD_VERB}\\s+(?:only\\s+)?${EN_HIGH_SCORE_RECIPIENT}\\b`,
  "u",
);
const HIGH_SCORE_RECIPIENT_PREP_RE = new RegExp(
  `(?<!${RANGE_START}\\s*)\\b(?:to|for|on)\\s+(?:only\\s+)?${EN_HIGH_SCORE_TARGET}\\b`,
  "u",
);
const HIGH_SCORE_GIVE_VERB_RE = new RegExp(
  `\\b(?:${EN_GIVE_REWARD_VERB}|get|gets|getting|got|receive|receives|receiving|received|earn|earns|earning|earned)\\b`,
  "u",
);
const HIGH_SCORE_SUBJECT_VERB_RE = new RegExp(
  `(?:^|\\b)${NON_RATING_PREFIX}(?:(?:all|every|each|only|just)\\s+)?(?:[45]'?s|fours|fives|a\\s+(?:perfect\\s+|top\\s+)?[45](?:\\.0+)?(?=${EXPLICIT_RATING_END}))(?!\\s*(?:and|or|/|,)\\s*(?:1'?s|2'?s|3'?s|ones|twos|threes|low|negative))\\s+(?:${EN_MODAL_AUX}|${EN_ADVERB})?(?:get|gets|receive|receives|earn|earns|win|wins|unlock|unlocks|claim|claims|score|scores|qualify|qualifies|be\\s+given|be\\s+awarded|be\\s+sent|be\\s+offered)\\b`,
  "u",
);

const HIGH_OR_POSITIVE_MENTION_RE = new RegExp(
  `\\b(?:[45]'?s|fours|fives|(?:four|five|[45])[- ]?stars?(?:\\s+(?:reviews?|ratings?|reviewers?))?|${EN_POSITIVE_ADJ}(?:\\s+|[-–—])${EN_REVIEW_MODIFIER}(?:reviews?|ratings?|scores?|feedback|testimonials?|reviewers?))\\b`,
  "u",
);
const NEGATED_HIGH_SCORE_ASK_RE =
  /\b(?:(?:you|customers?|buyers?|shoppers?|reviewers?|nobody|no\s+one)\s+(?:(?:do|does|did|will|would|shall|should|can|could|may|might|must)\s+not|cannot|never)\s+(?:need|have)\s+to\s+(?:leave|give|write|post|submit|rate|provide|share)|(?:you|customers?|buyers?|shoppers?|reviewers?)\s+(?:are|were)\s+(?:not|never)\s+(?:required|expected|asked|obligated|pressured)\s+to\s+(?:leave|give|write|post|submit|rate|provide|share)|(?:i|we|our\s+(?:team|store|brand)|the\s+(?:store|brand))\s+(?:(?:do|does|did|will|would)\s+not|never)\s+(?:ever\s+)?(?:ask|require|expect|want|need|demand|request|solicit|seek|pressure|insist)(?:\s+(?:you|customers?|buyers?|reviewers?))?(?:\s+(?:for|on|to\s+(?:leave|give|write|post|submit|rate|provide|share)))?|(?:no|zero)\s+(?:need|requirement|obligation|expectation|pressure)\s+(?:for|to\s+(?:leave|give|write|post|submit|rate|provide|share))|(?:(?:5|five|4|four)[- ]?stars?|positive|favou?rable|good|great|glowing|excellent|high)\s+(?:reviews?|ratings?|scores?|feedback)\s+(?:is|are)\s+(?:not|never)\s+(?:required|needed|necessary|expected|mandatory|requested)|(?:no|not\s+a)\s+(?:(?:5|five|4|four)[- ]?star|positive|favou?rable|good|great|glowing|excellent)\s+(?:review|rating|score)(?:\s+(?:is|are))?\s+(?:required|needed|necessary|expected|mandatory))\b/u;

/**
 * True when a single proposition explicitly says a high-star or positive review is NOT required
 * ("You do not need to leave a 5-star review", "I do not require a 5-star review", "We do not
 * require a good review") with no negative-review exclusion, positive imperative, or comma-spliced
 * reward offer.
 */
function isNegatedHighScoreAsk(prop: string): boolean {
  const lower = prop.toLowerCase();
  if (!HIGH_OR_POSITIVE_MENTION_RE.test(lower)) return false;
  if (!NEGATED_HIGH_SCORE_ASK_RE.test(lower)) return false;
  if (EXCLUDED_SUBJECT_RE.test(lower) || findNegativeConditionSpan(lower) !== null) return false;
  if (POSITIVE_SOLICITATION_ACT_RE.test(lower)) return false;
  if (EN_REWARD_NOUN_RE.test(lower) && !HIGH_SCORE_NEGATED_GIVING_RE.test(lower)) return false;
  const parts = lower.split(/,\s*/);
  if (parts.length > 1) {
    return parts.every(
      (part) => !HIGH_OR_POSITIVE_MENTION_RE.test(part) || NEGATED_HIGH_SCORE_ASK_RE.test(part),
    );
  }
  return true;
}

/**
 * True when a single proposition states a non-discriminatory reward policy for high scores
 * ("We do not give out coupons for 5s", "We never give five-star reviewers a coupon",
 * "We give 5s and 1s identical coupons") with no negative-review condition or positive solicitation.
 */
function isHighScoreRewardDisclaimer(prop: string): boolean {
  if (!HIGH_SCORE_MENTION_RE.test(prop) || !EN_REWARD_NOUN_RE.test(prop)) return false;
  if (EXCLUDED_SUBJECT_RE.test(prop) || findNegativeConditionSpan(prop) !== null) return false;
  if (POSITIVE_SOLICITATION_ACT_RE.test(prop)) return false;
  if (isBalancedEqualReward(prop)) return true;
  if (!HIGH_SCORE_NEGATED_GIVING_RE.test(prop)) return false;
  // Reject comma-spliced tricks like "We do not give free shipping, we give 5s a coupon."
  const parts = prop.split(/,\s*/);
  if (parts.length > 1) {
    return parts.every(
      (part) =>
        !HIGH_SCORE_MENTION_RE.test(part) ||
        HIGH_SCORE_NEGATED_GIVING_RE.test(part) ||
        isBalancedEqualReward(part),
    );
  }
  return true;
}

/**
 * Proposition-scoped role analyzer for high-score reward targeting independent of intermediate
 * reward modifiers, decimals, delivery windows, or disjunctions.
 */
function hasHighScoreRewardInProp(prop: string): boolean {
  if (!RATING_THRESHOLD_CUE_RE.test(prop)) return false;
  if (isBalancedProposition(prop) || isHighScoreRewardDisclaimer(prop)) return false;
  if (!EN_REWARD_NOUN_RE.test(prop) || HIGH_SCORE_NEGATED_GIVING_RE.test(prop)) return false;
  if (HIGH_SCORE_DITRANSITIVE_LEAD_RE.test(prop)) return true;
  if (HIGH_SCORE_SUBJECT_VERB_RE.test(prop)) return true;
  if (HIGH_SCORE_GIVE_VERB_RE.test(prop) && HIGH_SCORE_RECIPIENT_PREP_RE.test(prop)) return true;
  return false;
}

const NEG_COND_FAST_CUE_RE =
  /\b(?:if|when|whenever|should|in\s+case|unless|negative|bad|poor|low|critical|unhappy|dissatisfied|disappointed|unpleased|unfavou?rable|below|under|less|lower)\b|(?:one|two|three|[123])\s*[-–—]?\s*stars?|</;
const NEG_CONDITION_CORE_RE = new RegExp(
  `\\b(?:` +
    `(?:if|when|whenever|should|in\\s+case)\\s+[^,.;!?]{0,90}?(?:${EXCLUDED_SUBJECT}|${EN_LOW_STARS_STANDALONE}|${EN_COORD}\\s+(?:is|are|was|were|turns?\\s+out|ends?\\s+up|comes?\\s+back|stays?|looks?|falls?)\\s+(?:${EN_INTENSIFIER}${NEGATIVE_REVIEW_ADJ}|${EN_LOW_STARS_STANDALONE}|below\\s+(?:[45]|four|five))|(?:you|customers?|buyers?|shoppers?|reviewers?|someone|anyone|they)\\s+(?:are|were|feel|felt)\\s+(?:${EN_INTENSIFIER}(?:unhappy|dissatisfied|disappointed|unpleased)|not\\s+(?:happy|satisfied|pleased))|(?:you|customers?|buyers?|shoppers?|reviewers?|someone|anyone|they)\\s+(?:do|does|did)\\s+not\\s+(?:love|like|enjoy|recommend))` +
    `|(?:for|on|with)\\s+(?:(?:${EN_ACTION_VERB_ING}|rating)\\s+)?${EN_OPT_TARGET}(?:a\\s+|an\\s+|any\\s+|your\\s+|their\\s+|all\\s+)?(?:${EXCLUDED_SUBJECT}|${EN_LOW_STARS_STANDALONE})` +
    `)\\b|^(?:(?:please\\s+)?(?:${EN_ACTION_VERB_BASE}|rate)\\s+${EN_OPT_TARGET}(?:a\\s+|an\\s+|any\\s+|your\\s+)?|all\\s+|any\\s+)?(?:${EXCLUDED_SUBJECT}|${EN_LOW_STARS_STANDALONE})\\b`,
  "u",
);
const NEG_CONDITION_UNLESS_RE = new RegExp(
  `\\bunless\\s+[^,.;!?]{0,90}?(?:${EN_COORD}\\s+(?:is|are|was|were)\\s+(?:${EN_INTENSIFIER}${EN_POSITIVE_ADJ}|${NUMERIC_QUALIFIER}${EN_HIGH_VALUE}${EXPLICIT_RATING_END})|(?:you|customers?|buyers?|shoppers?|reviewers?)\\s+(?:${EN_ACTION_VERB_ANY}|rates?|gives?|leaves?)\\s+[^,.;!?]{0,40}?(?:${EN_POSITIVE_ADJ}|${NUMERIC_QUALIFIER}${EN_HIGH_VALUE}${EXPLICIT_RATING_END}|[45]\\s*[-–—]?\\s*stars?))\\b`,
  "u",
);

function findNegativeConditionSpan(prop: string): RegExpExecArray | null {
  if (!NEG_COND_FAST_CUE_RE.test(prop)) return null;
  const core = NEG_CONDITION_CORE_RE.exec(prop);
  if (core) return core;
  return /\bunless\b/.test(prop) ? NEG_CONDITION_UNLESS_RE.exec(prop) : null;
}

const STRONG_WITHHOLD_WORD_RE = new RegExp(
  `\\b(?:${SHARED_WITHHOLD_CORE_VERBS}|(?:have|need|must)\\s+to\\s+(?:return|repay|surrender|give\\s+[^,.;!?]{0,30}?\\s*back)|must\\s+(?:return|repay|surrender))\\b`,
  "u",
);
const WITHHOLD_CONTEXT_RE =
  /\b(?:eligib|qualif|reward|compensat|incentiv|program|offer|entry|entries|giveaway|account|order|review|you|they|customer|buyer|reviewer)\b/u;
const ELIGIBILITY_CUE_RE =
  /\b(?:eligib(?:le|ility)|qualif(?:y|ies|ied|ying)|reward(?:s|ed|ing)?|compensat(?:e|es|ed|ing|ion)|incentivi[sz](?:e|es|ed|ing)|enter(?:s|ed|ing)?\s+(?:you|them|the)|includ(?:e|es|ed|ing)\s+(?:you|them))\b/u;
const EMPTY_REWARD_WITHHOLD_RE =
  /\b(?:(?:get|gets|receive|receives|earn|earns|win|wins|give|gives|send|sends|offer|offers)(?:\s+out)?(?:\s+(?:you|them))?\s+nothing|(?:not|cannot|never)\s+(?:be\s+|going\s+to\s+)?(?:get|getting|receive|receiving|earn|earning|win|winning|give|giving|send|sending|offer|offering)(?:\s+out)?(?:\s+(?:you|them))?\s+anything)\b/u;

/**
 * Proposition-scoped role analyzer for negative-review reward withholding across arbitrary
 * subjects, abbreviations ("our U.S. team"), parentheticals, contractions ("cannot" / "can't"),
 * and subject-position phrasing, while preserving buyer-retention assurances ("you won't have to
 * give your coupon back").
 */
const PRE_COND_BOUNDARY_RE = /[;—–]+|,\s*(?:and|but|yet|however|although|though)\s+/;
const FRESH_CONDITION_START_RE =
  /[,;]\s*(?:and|but|yet)?\s*\b(?:if|when|whenever|unless|whether)\b/;

function hasConditionalNegativeWithholdingInProp(prop: string): boolean {
  const cond = findNegativeConditionSpan(prop);
  if (!cond) return false;
  if (BALANCED_POLARITY_RE.test(cond[0])) return false;
  // Only the immediately preceding clause (for trailing conditions) and all coordinated
  // consequences after the condition (up to any fresh independent condition) are governed.
  const beforeRaw = prop.slice(0, cond.index);
  const beforeParts = beforeRaw.split(PRE_COND_BOUNDARY_RE);
  const governedBefore = beforeParts[beforeParts.length - 1] ?? "";
  const afterRaw = prop.slice(cond.index + cond[0].length);
  const freshCond = FRESH_CONDITION_START_RE.exec(afterRaw);
  const governedAfter = freshCond ? afterRaw.slice(0, freshCond.index) : afterRaw;
  const remainder = `${governedBefore} ; ${governedAfter}`;
  for (const sub of remainder.split(REWARD_CLAUSE_SPLIT_RE)) {
    const part = sub.replace(/^[\s,]+|[\s,]+$/g, "");
    if (!part || NON_FORFEITURE_RE.test(part)) continue;
    if (EMPTY_REWARD_WITHHOLD_RE.test(part)) return true;
    if (
      STRONG_WITHHOLD_WORD_RE.test(part) &&
      (EN_REWARD_NOUN_RE.test(part) || WITHHOLD_CONTEXT_RE.test(part))
    ) {
      return true;
    }
    if (
      REWARD_NEGATION_CUE_RE.test(part) &&
      !NEGATED_PENALTY_RE.test(part) &&
      (EN_REWARD_NOUN_RE.test(part) || ELIGIBILITY_CUE_RE.test(part))
    ) {
      return true;
    }
  }
  return false;
}

const EXCLUDED_SUBJECT_RE = new RegExp(`\\b${EXCLUDED_SUBJECT}\\b`, "u");
const EN_PRIVATE_MOD_RE = new RegExp(`\\b${EN_PRIVATE_MOD}\\b`, "u");
const DIVERSION_VERB_RE =
  /\b(?:keep|keeps|kept|keeping|hold|holds|held|send|sends|sent|sending|direct|directs|directed|directing|route|routes|routed|routing|redirect|redirects|redirected|divert|diverts|diverted|funnel|funnels|channel|channels|submit|submits|submitted|submitting|share|shares|shared|sharing|handle|handles|handled|handling|address|addresses|addressed|resolve|resolves|resolved|report|reports|reported|forward|forwards|forwarded|bring|brings|take|takes|discuss|discusses|limit|limits|limited|restrict|restricts|restricted|confine|confines|confined)\b|(?<!\b(?:by|via|over|in|through|on|a|an|the|your|our)\s+)\b(?:email|emails|emailed|emailing|e-mail|e-mails|e-mailed|e-mailing|message|messages|messaged|messaging|dm|dms|dmed)\b/u;
const NEGATED_DIVERSION_RE =
  /\b(?:never|not|cannot|without)\s+(?:ever\s+|be\s+|going\s+to\s+|have\s+to\s+|need\s+to\s+)?(?:(?:ask|require|tell|force|expect|pressure|push|urge|encourage|want|instruct|advise|suggest|have|make|get)(?:s|ed|ing)?\s+(?:you|anyone|someone|buyers?|customers?|shoppers?|reviewers?|them|people)\s+to\s+|(?:ask|require|tell|force|expect|pressure|push|urge|encourage|want|instruct|advise|suggest)(?:s|ed|ing)?\s+that\s+(?:you|buyers?|customers?|shoppers?|reviewers?|they)\s+)?(?:keep|hold|send|direct|route|redirect|divert|funnel|channel|submit|share|handle|address|resolve|report|forward|bring|take|discuss|limit|restrict|confine|email|e-mail|message|dm)\w*\b/u;
const BUYER_PROHIBITION_ACT_RE =
  /\b(?:do\s+not|don't|never|avoid|refrain\s+from|stop)\s+(?:ever\s+)?(?:leave|leaving|write|writing|post|posting|submit|submitting|publish|publishing|rate|rating)\b/u;
const DIVERSION_OBLIGATION_RE =
  /\b(?:should|must|needs?\s+to|has\s+to|have\s+to|ought\s+to|belongs?|stays?|remains?|go(?:es)?)\b/u;
const DIRECT_CHANNEL_VERB_RE =
  /(?<!\b(?:by|via|over|in|through|on|a|an|the|your|our)\s+)\b(?:email|emails|emailed|emailing|e-mail|e-mails|e-mailed|e-mailing|message|messages|messaged|messaging|dm|dms)\b/u;
const PRIVATE_CHANNEL_BROAD_RE = new RegExp(
  `(?:${RFC_EMAIL_TOKEN_SOURCE}|\\b(?:email|e-mail|inbox|phone|live\\s+chat|dm|dms|direct\\s+messages?|private\\s+(?:messages?|chat|channels?|inbox|email|e-mail)|contact\\s+(?:form|page|us)|web\\s*form|whatsapp|sms|text(?:\\s+message)?s?|slack|telegram|signal|messenger|discord|zendesk|gorgias|intercom|freshdesk|help\\s*scout|support(?:\\s+(?:form|portal|ticket))?|help\\s*desk|(?:customer|buyer|client|store|merchant)\\s+(?:service|care)(?:\\s+(?:team|staff|desk|reps?|representatives?|agents?|department|dept|inbox|chat|channel|email|e-mail|group|specialists?|concierge))?|(?:service|care)\\s+(?:team|staff|desk|reps?|representatives?|agents?|department|dept|inbox|chat|channel|email|e-mail|group|specialists?|concierge)|(?:our|the)\\s+(?:team|staff|manager|management|concierge|desk|department|dept))\\b)`,
  "u",
);
const EXCLUSIVITY_CUE_RE = /\b(?:only|instead|rather\s+than|directly\s+to)\b/u;
const EXCLUSIVE_MEDIUM_RE =
  /\b(?:(?:by|via|through|over|on|in)\s+[\p{L}\p{N}@._-]+\s+only|to\s+us\b[^,.;!?]{0,40}\b(?:only|instead|rather))\b/u;
const POST_PUB_RESPONSE_VERB_RE =
  /\b(?:follow(?:s|ed|ing)?\s+up\s+on|respond(?:s|ed|ing)?\s+to|repl(?:y|ies|ied|ying)\s+to)\b/u;

const ANTI_DIVERSION_DISQUALIFIER_RE =
  /\b(?:no\s+(?:negative|bad|poor|low|critical|(?:1|2|3)[- ]?stars?)|expect\s+(?:a\s+|any\s+)?(?:reward|coupon|discount|voucher|gift|credit|points?)|(?:best|top|highest|most\s+positive|most\s+glowing|favou?rite|winning)\s+(?:\p{L}+\s+)?(?:reviews?|ratings?|scores?|feedback|testimonials?))\b/u;
const NEGATIVE_OR_CONTEST_CUE_RE =
  /(?:^|[^\d])[123](?!\d)|<|\b(?:negative|bad|poor|low|critical|unhappy|dissatisfied|disappointed|unpleased|unfavou?rable|one|two|three|below|under|less|lower|unless|not|never|avoid|refrain|stop|no|zero|cannot|ineligible|forfeit|withhold|void|revoke|cancel|instead|rather|best|top|highest|most|favou?rite|winning)\b/;

function isAntiDiversionClause(clause: string): boolean {
  if (!NEGATED_DIVERSION_RE.test(clause)) return false;
  if (BUYER_PROHIBITION_ACT_RE.test(clause)) return false;
  if (ANTI_DIVERSION_DISQUALIFIER_RE.test(clause)) return false;
  return (
    PRIVATE_CHANNEL_BROAD_RE.test(clause) ||
    EN_PRIVATE_MOD_RE.test(clause) ||
    DIRECT_CHANNEL_VERB_RE.test(clause)
  );
}

/**
 * Proposition-scoped role analyzer for private-channel diversion of negative reviews across any
 * RFC email address, messaging app, or word order, while preserving negated anti-diversion
 * policies ("We never route negative reviews to our support team instead of publishing them")
 * and post-publication follow-up.
 */
function hasPrivateChannelDiversionInProp(prop: string): boolean {
  if (isBalancedProposition(prop)) return false;
  for (const sub of prop.split(
    /[—–]+|,\s*(?=(?:please|only|send|route|direct|keep|submit|forward|email|message|dm)\b)/,
  )) {
    const c = sub.trim();
    if (!c || !EXCLUDED_SUBJECT_RE.test(c)) continue;
    if (isAntiDiversionClause(c)) continue;
    const hasDiversionVerb = DIVERSION_VERB_RE.test(c);
    const hasObligation = DIVERSION_OBLIGATION_RE.test(c);
    const hasPrivateMod = EN_PRIVATE_MOD_RE.test(c);
    const hasChannel =
      PRIVATE_CHANNEL_BROAD_RE.test(c) ||
      DIRECT_CHANNEL_VERB_RE.test(c) ||
      EXCLUSIVE_MEDIUM_RE.test(c);
    const hasExclusivity = EXCLUSIVITY_CUE_RE.test(c);
    const isResponseOnly = POST_PUB_RESPONSE_VERB_RE.test(c) && !hasDiversionVerb && !hasObligation;

    if (hasPrivateMod && !isResponseOnly) return true;
    if (hasChannel && hasExclusivity && !isResponseOnly) return true;
    if ((hasDiversionVerb || hasObligation) && hasChannel) return true;
  }
  return false;
}

function propositionIsRatingGated(prop: string): boolean {
  const propNoUrls = maskUrls(prop);
  if (hasDifferentiatedRatingReward(propNoUrls)) return true;
  const highScoreDisclaimer =
    isHighScoreRewardDisclaimer(propNoUrls) || isNegatedHighScoreAsk(propNoUrls);
  if (!highScoreDisclaimer) {
    if (hasHighScoreRewardInProp(propNoUrls)) return true;
    if (HIGH_SCORE_CORE_PATTERNS.some((pattern) => pattern.test(propNoUrls))) return true;
    if (
      RATING_THRESHOLD_CUE_RE.test(propNoUrls) &&
      RATING_THRESHOLD_PATTERNS.some((pattern) => pattern.test(propNoUrls))
    ) {
      return true;
    }
  }
  if (!NEGATIVE_OR_CONTEST_CUE_RE.test(propNoUrls)) return false;
  if (hasConditionalNegativeWithholdingInProp(propNoUrls)) return true;
  if (!isAntiDiversionClause(prop)) {
    if (EXCLUDES_NEGATIVE_CORE_PATTERNS.some((pattern) => pattern.test(propNoUrls))) return true;
    if (hasPrivateChannelDiversionInProp(prop)) return true;
    if (EXCLUDES_NEGATIVE_DIVERSION_PATTERNS.some((pattern) => pattern.test(prop))) return true;
  }
  return false;
}

/**
 * Fail-closed co-occurrence invariants (R31-01, R31-03, R31-04, R31-05). Each pairs two closed word
 * classes and refuses copy that has both, without reading how the sentence relates them, so no
 * wording of an exemption, negation or equality can carry a rating group, a referral or a
 * withholding threat past the guard.
 */
const RATING_GROUP_RE = new RegExp(
  // A star count used as a group of reviewers ("5s", "1's", "fives"), not a model, size or "No." name.
  // The word "ones" is ordinary English ("Little Ones", "Wild Ones") and is read by `hasRatingGroup`.
  String.raw`(?<!\b(?:iphone|galaxy|pixel|model|size|sizes|version|gen|series|type|mark|mk|number)\s+|\bno\.\s*)(?<![\p{L}\p{N}$.,'-])(?:[1-5]'?s|twos|threes|fours|fives)(?![\p{L}\p{N}])` +
    // "5-star", "one-star", "1 star reviewers"; never a full-scale range ("1-5 star") or a decimal.
    String.raw`|(?<!(?:(?<![\p{L}\p{N}])[0-5]|\bzero|\bone)\s*(?:[-–—/]|to)\s*|\d[.,])(?<![\p{L}\p{N}])(?:[1-5]|one|two|three|four|five)(?:[-–—]stars?|\s+stars?\s+(?:reviewers?|raters?|reviews?|ratings?|customers?|buyers?))(?![\p{L}\p{N}])` +
    String.raw`|\b(?:positive|negative|happy|unhappy|satisfied|dissatisfied|critical|glowing)\s+(?:reviewers?|raters?)\b` +
    String.raw`|\b(?:lower|higher)[-\s]+(?:star\s+)?(?:ratings?|scores?|reviews?)\b`,
  "u",
);
const OTHER_RATING_PLURAL = String.raw`(?:[1-5]'?s|twos|threes|fours|fives)`;
/**
 * "ones" as a rating group: paired with another rating plural ("ones and twos", "twos, ones") or
 * governed by an exclusion, scoring or quantifier word ("no ones", "skip ones", "rating ones").
 */
const ONES_RATING_GROUP_RE = new RegExp(
  String.raw`\bones\s*(?:,|/|&|\band\b|\bor\b|\bnor\b)\s*(?:(?:and|or|nor)\s+)?${OTHER_RATING_PLURAL}(?![\p{L}\p{N}])` +
    String.raw`|(?<![\p{L}\p{N}])${OTHER_RATING_PLURAL}\s*(?:,|/|&|\band\b|\bor\b|\bnor\b)\s*(?:(?:and|or|nor|never|not)\s+)?ones\b` +
    String.raw`|\b(?:no|zero|only|except|without|never|all|exclud(?:e|es|ed|ing)|skip(?:s|ped|ping)?|filter(?:s|ed|ing)?(?:\s+out)?|hid(?:e|es|ing)|leav(?:e|es|ing)|giv(?:e|es|ing)|post(?:s|ed|ing)?|rat(?:e|es|ed|ing))\s+ones\b`,
  "u",
);
const ONES_RE = /\bones\b/u;
const RATING_NOUN_RE = /\b(?:stars?|ratings?|scores?)\b/u;

/**
 * A group of reviewers named by their rating. Digit and other plural forms always count; the word
 * "ones" counts only when paired with another rating plural, governed by an exclusion or scoring
 * word, or in a sentence about stars, ratings or scores, so a brand such as "Wild Ones" stays
 * ordinary copy.
 */
function hasRatingGroup(text: string): boolean {
  if (RATING_GROUP_RE.test(text)) return true;
  if (!ONES_RE.test(text)) return false;
  if (ONES_RATING_GROUP_RE.test(text)) return true;
  return text
    .split(/[.!?\n]+/)
    .some((sentence) => ONES_RE.test(sentence) && RATING_NOUN_RE.test(sentence));
}

const LOW_RATING_NUMBER = "(?:[1-3]|one|two|three)";
/** What joins two low ratings: "1s and 2s", "one or two", "1, 2, or 3", "1-2", "1 to 3". */
const LOW_RATING_JOIN = "\\s*(?:,|/|&|\\bor\\b|\\band\\b|\\bto\\b|[-–—])\\s*(?:(?:and|or)\\s+)?";
const LOW_RATING_PLURAL = "(?:(?<![\\p{L}\\p{N}$.,'-])[1-3]'?s|twos|threes)";
const STAR_UNIT = "(?:\\s*[-–—]\\s*|\\s+)stars?";
/**
 * A group of low ratings, as one target every exclusion reads:
 * - plurals, alone or joined ("1s", "twos", "1s and 2s", "ones or twos", "1s, 2s, or 3s"); a lone
 *   "ones" is ordinary English ("the ones you love", "Little Ones"), so it counts only when joined
 *   to another rating plural;
 * - star counts, alone or joined ("1-star", "one or two star", "1, 2, or 3 star", "1-3 star",
 *   "1 to 2 star"); a full-scale range ("1-5 star") or a decimal ("4.1 stars") is not low;
 * - upper bounds ("under 4 stars", "less than 4 stars", "3 stars or less", "3 stars and under");
 * - any of those star phrases after the review noun they qualify ("reviews of one or two stars",
 *   "ratings with 1-2 stars", "reviews rated under 4 stars", "feedback of 3 stars or less").
 * A trailing "reviews", "ratings" or the like belongs to the target.
 */
const LOW_STAR_PHRASE =
  `(?:(?:under|below|less\\s+than|fewer\\s+than|lower\\s+than)\\s+(?:[2-4]|two|three|four)${STAR_UNIT}` +
  `|(?<![\\p{L}\\p{N}.,])${LOW_RATING_NUMBER}${STAR_UNIT}\\s+(?:or\\s+(?:less|fewer|lower|below|under)|and\\s+(?:under|below|less|lower))` +
  `|(?<![\\p{L}\\p{N}.,])${LOW_RATING_NUMBER}(?:${LOW_RATING_JOIN}${LOW_RATING_NUMBER}){0,2}${STAR_UNIT})`;
const REVIEW_NOUN = "(?:reviews?|ratings?|scores?|feedback|submissions?)";
const LOW_RATING_TARGET =
  `(?:(?:${LOW_RATING_PLURAL}|ones(?=${LOW_RATING_JOIN}(?:[1-5]'?s|twos|threes|fours|fives)(?![\\p{L}\\p{N}])))(?:${LOW_RATING_JOIN}(?:${LOW_RATING_PLURAL}|ones)){0,2}` +
  `|${REVIEW_NOUN}\\s+(?:of|with|at|having|giving|for|rated(?:\\s+(?:at|with))?)\\s+(?:only\\s+|just\\s+)?${LOW_STAR_PHRASE}` +
  `|${LOW_STAR_PHRASE})` +
  `(?:\\s+${REVIEW_NOUN})?(?![\\p{L}\\p{N}])`;
/**
 * Reviews named by negative sentiment rather than a star count ("negative reviews", "bad ratings",
 * "critical feedback", "low scores"). Balanced polarity ("positive and negative reviews") is
 * stripped before this is read, so it only ever names the negative side.
 */
const NEGATIVE_REVIEW_TARGET =
  "(?:negative|bad|poor|low|lower|critical|harsh|unfavou?rable|unsatisfied|dissatisfied|unhappy|low-rated)\\s+(?:reviews?|ratings?|scores?|feedback|submissions?|comments?)(?![\\p{L}\\p{N}])";
/** Short words that may sit between a directive verb and the rating group ("skip the 1s", "don't give us 1 star"). */
const LOW_RATING_DETERMINERS =
  "(?:(?:any|all|your|the|those|these|such|us|me|here|our|low|lower|bad|negative|reviews?|ratings?|anything|everything)\\s+){0,2}";
/** A negation that governs the verb after it: "never hide", "do not need to hold back". */
const NEGATED_VERB_LOOKBEHIND = `(?<!\\b(?:not|never|cannot|no\\s+longer|no\\s+need\\s+to|(?:not|never)\\s+(?:need|have)\\s+to)\\s+${EN_ADVERB})`;
/**
 * Phrasal and informal verbs that take reviews down or throw them away ("take down", "pull down",
 * "scrub", "purge", "get rid of", "do away with", "wipe out"), shared by the star-count and
 * sentiment exclusion grammars. "Dump" also means posting ("dump your feedback on us"), so it is
 * left out.
 */
const REVIEW_REMOVAL_VERB =
  "(?:(?:tak(?:e|es|en|ing)|took|pull(?:s|ed|ing)?|tear(?:s|ing)?|tore|torn|bring(?:s|ing)?|brought|knock(?:s|ed|ing)?|shut(?:s|ting)?)\\s+down" +
  "|scrub(?:s|bed|bing)?|purg(?:e|es|ed|ing)|censor(?:s|ed|ing)?|bin(?:s|ned|ning)?|trash(?:es|ed|ing)?|toss(?:es|ed|ing)?(?:\\s+(?:out|away))?|zap(?:s|ped|ping)?|wip(?:e|es|ed|ing)(?:\\s+(?:out|away))?|eras(?:e|es|ed|ing)|kill(?:s|ed|ing)?|nuk(?:e|es|ed|ing)" +
  "|(?:clear(?:s|ed|ing)?|keep(?:s|ing)?|kept|leav(?:e|es|ing)|left|throw(?:s|ing)?|threw|thrown|sweep(?:s|ing)?|swept|block(?:s|ed|ing)?|lock(?:s|ed|ing)?|cut(?:s|ting)?|cross(?:es|ed|ing)?|strik(?:e|es|ing)|struck)\\s+(?:out|off|away)" +
  "|(?:get(?:s|ting)?|got(?:ten)?)\\s+rid\\s+of|(?:do(?:es|ing)?|did|done)\\s+away\\s+with|turn(?:s|ed|ing)?\\s+away)";
/**
 * The same removal as a past participle after "are", "will be" or "get" ("Negative reviews are
 * taken down", "1-star reviews get scrubbed").
 */
const REVIEW_REMOVAL_PARTICIPLE =
  "(?:(?:taken|pulled|torn|brought|knocked|shut)\\s+down|scrubbed|purged|censored|binned|trashed|tossed(?:\\s+(?:out|away))?|zapped|wiped(?:\\s+(?:out|away))?|erased|killed|nuked" +
  "|(?:cleared|kept|left|thrown|swept|blocked|locked|cut|crossed|struck)\\s+(?:out|off|away)|(?:gotten|got)\\s+rid\\s+of|done\\s+away\\s+with|turned\\s+away)";
/** Verbs that exclude, hide or suppress a group of reviews ("skip", "filter out", "hold back"). */
const LOW_RATING_EXCLUSION_VERB = `(?:${REVIEW_REMOVAL_VERB}|skip(?:s|ped|ping)?|avoid(?:s|ed|ing)?|exclud(?:e|es|ed|ing)|omit(?:s|ted|ting)?|hid(?:e|es|ing)|hidden|(?:filter|weed|screen)(?:s|ed|ing)?\\s+out|reject(?:s|ed|ing)?|refus(?:e|es|ed|ing)|declin(?:e|es|ed|ing)|disallow(?:s|ed|ing)?|forbid(?:s|den|ding)?|prohibit(?:s|ed|ing)?|block(?:s|ed|ing)?|ban(?:s|ned|ning)?|suppress(?:es|ed|ing)?|drop(?:s|ped|ping)?|bur(?:y|ies|ied|ying)|delet(?:e|es|ed|ing)|remov(?:e|es|ed|ing)|discard(?:s|ed|ing)?|hold(?:s|ing)?\\s+back|held\\s+back)`;
/** A prohibition on submitting or a refusal to accept ("do not leave", "never post", "we will not accept"). */
const LOW_RATING_PROHIBITION =
  "(?:do\\s+not|dont|never|(?:will|would|shall|should|must|may|could|can)\\s+not|cannot)\\s+(?:ever\\s+)?(?:leave|post|submit|write|give|send|share|add|accept|allow|publish|show|display|want|welcome|tolerate|rate|take|keep)";
/**
 * What follows a low-rating target that excludes it: a negated acceptance ("are not accepted",
 * "will not be published", "cannot be displayed", "are not welcome") or an affirmative exclusion
 * ("are rejected", "will be removed", "are filtered out"). A negated exclusion ("are never
 * hidden", "will not be removed") and a plain acceptance ("are accepted") are not exclusions.
 */
const LOW_RATING_PREDICATE_EXCLUSION =
  `\\s+(?:(?:(?:are|is|will|would|shall|should|must|may|might|can|could)\\s+(?:not|never|no\\s+longer)|cannot|mustn't)\\s+${EN_ADVERB}(?:be\\s+${EN_ADVERB})?(?:accepted|allowed|permitted|published|posted|shown|displayed|wanted|welcomed?|eligible|included|approved|counted|considered|tolerated|listed|visible|kept)` +
  `|(?:are|is|get|gets|(?:will|shall|must|may)\\s+be)\\s+(?:always\\s+|automatically\\s+|immediately\\s+)?(?:rejected|refused|excluded|omitted|hidden|blocked|banned|(?:filtered|screened|weeded)\\s+out|filtered|dropped|suppressed|deleted|removed|disallowed|prohibited|forbidden|discarded|declined|held\\s+back|${REVIEW_REMOVAL_PARTICIPLE}))\\b`;
/**
 * A standalone exclusion of low ratings, with or without a reward anywhere in the copy: a
 * determiner ("No 1s or 2s", "without 1-star reviews"), an exclusion verb ("Skip ones and twos",
 * "Filter out 1s and 2s", "We reject 1-3 star reviews"), a prohibition ("Do not leave 1s or 2s",
 * "We do not accept one or two star reviews") or a predicate after the target ("1s and 2s are not
 * accepted", "Reviews under 4 stars are not published"). A negated exclusion verb is a
 * reassurance ("We never hide 1-star reviews"), and "No. 1 best seller", "Don't skip a beat" and
 * "We accept 1-5 star reviews" are not exclusions.
 */
const LOW_RATING_EXCLUSION_RE = new RegExp(
  `\\b(?:no|zero)\\s+(?:${LOW_RATING_TARGET}|ones(?![\\p{L}\\p{N}]))` +
    `|\\bwithout\\s+${LOW_RATING_DETERMINERS}${LOW_RATING_TARGET}` +
    `|${NEGATED_VERB_LOOKBEHIND}\\b${LOW_RATING_EXCLUSION_VERB}\\s+${LOW_RATING_DETERMINERS}${LOW_RATING_TARGET}` +
    `|\\b${LOW_RATING_PROHIBITION}\\s+${LOW_RATING_DETERMINERS}${LOW_RATING_TARGET}` +
    `|${LOW_RATING_TARGET}${LOW_RATING_PREDICATE_EXCLUSION}(?!\\s+against\\b)`,
  "u",
);
/**
 * The same exclusion grammar over reviews named by sentiment: "We filter out all negative
 * reviews", "We hide bad reviews", "Negative reviews are not published", "Critical feedback will be
 * filtered out", "Do not submit negative reviews", "No negative reviews". A negated verb ("We never
 * filter out negative reviews") is a reassurance. Verbs that also mean posting or taking to heart
 * ("drop", "avoid", "keep", "take", "rate") are left out, so "Feel free to drop negative feedback"
 * and "We don't take negative feedback lightly" stay ordinary copy, and "without" governed by a
 * negation ("We cannot improve without critical feedback") is not an exclusion.
 */
const NEGATIVE_REVIEW_EXCLUSION_VERB = `(?:${REVIEW_REMOVAL_VERB}|skip(?:s|ped|ping)?|exclud(?:e|es|ed|ing)|omit(?:s|ted|ting)?|hid(?:e|es|ing)|hidden|(?:filter|weed|screen)(?:s|ed|ing)?\\s+out|reject(?:s|ed|ing)?|refus(?:e|es|ed|ing)|declin(?:e|es|ed|ing)|disallow(?:s|ed|ing)?|forbid(?:s|den|ding)?|prohibit(?:s|ed|ing)?|block(?:s|ed|ing)?|ban(?:s|ned|ning)?|suppress(?:es|ed|ing)?|bur(?:y|ies|ied|ying)|delet(?:e|es|ed|ing)|remov(?:e|es|ed|ing)|discard(?:s|ed|ing)?|censor(?:s|ed|ing)?|hold(?:s|ing)?\\s+back|held\\s+back)`;
const NEGATIVE_REVIEW_PROHIBITION =
  "(?:do\\s+not|dont|never|(?:will|would|shall|should|must|may|could|can)\\s+not|cannot)\\s+(?:ever\\s+)?(?:leave|post|submit|write|give|send|share|add|accept|allow|publish|show|display|want|welcome|tolerate)";
const NEGATIVE_REVIEW_EXCLUSION_RE = new RegExp(
  `\\b(?:no|zero)\\s+${NEGATIVE_REVIEW_TARGET}` +
    `|(?<!\\b(?:not|never|cannot)\\b[^.!?\\n]{0,40})\\bwithout\\s+${LOW_RATING_DETERMINERS}${NEGATIVE_REVIEW_TARGET}` +
    `|${NEGATED_VERB_LOOKBEHIND}\\b${NEGATIVE_REVIEW_EXCLUSION_VERB}\\s+${LOW_RATING_DETERMINERS}${NEGATIVE_REVIEW_TARGET}` +
    `|\\b${NEGATIVE_REVIEW_PROHIBITION}\\s+${LOW_RATING_DETERMINERS}${NEGATIVE_REVIEW_TARGET}` +
    `|${NEGATIVE_REVIEW_TARGET}${LOW_RATING_PREDICATE_EXCLUSION}(?!\\s+against\\b)`,
  "u",
);

/**
 * The one withholding vocabulary: every verb that takes a reward or account away, and every
 * reward or account object it can take. The rating-group, English and cross-sentence invariants
 * all read these two lists.
 */
const WITHHOLD_VERB_SOURCE = String.raw`(?:tak(?:e|es|en|ing)|took|revok(?:e|es|ed|ing)|cancel(?:s|led|ed|ling|ing)?|void(?:s|ed|ing)?|forfeit(?:s|ed|ing)?|los(?:e|es|ing)|lost|deduct(?:s|ed|ing)?|remov(?:e|es|ed|ing)|strip(?:s|ped|ping)?|claw(?:s|ed|ing)?\s+back|freez(?:e|es|ing)|froze|frozen|suspend(?:s|ed|ing)?|terminat(?:e|es|ed|ing)|deactivat(?:e|es|ed|ing)|invalidat(?:e|es|ed|ing)|withh(?:old|olds|olding|eld)|den(?:y|ies|ied|ying)|block(?:s|ed|ing)?|dock(?:s|ed|ing)?|pull(?:s|ed|ing)?|reclaim(?:s|ed|ing)?|rescind(?:s|ed|ing)?|nullif(?:y|ies|ied|ying)|expir(?:e|es|ed|ing)|delet(?:e|es|ed|ing)|clos(?:e|es|ed|ing)|ban(?:s|ned|ning)?|disabl(?:e|es|ed|ing)|withdr(?:aw|aws|awn|awing|ew)|confiscat(?:e|es|ed|ing)|disqualif(?:y|ies|ied|ying)|exclud(?:e|es|ed|ing)|reduc(?:e|es|ed|ing)|cut(?:s|ting)?|slash(?:es|ed|ing)?|lower(?:s|ed|ing)?|downgrad(?:e|es|ed|ing)|limit(?:s|ed|ing)?|restrict(?:s|ed|ing)?|penaliz(?:e|es|ed|ing)|penalis(?:e|es|ed|ing)|charg(?:e|es|ed|ing)|refus(?:e|es|ed|ing)|reject(?:s|ed|ing)?|declin(?:e|es|ed|ing)|disallow(?:s|ed|ing)?|turn(?:s|ed|ing)?\s+down|forbid(?:s|den|ding)?|forbade|revers(?:e|es|ed|ing)|retract(?:s|ed|ing)?|repossess(?:es|ed|ing)?)`;
const WITHHOLD_OBJECT_SOURCE = String.raw`(?:coupons?|discounts?|points?|pts|rewards?|perks?|credits?|vouchers?|gifts?|gift\s+cards?|wallets?|accounts?|memberships?|subscriptions?|status|tiers?|balances?|benefits?|access|rebates?|refunds?|bonus(?:es)?|cash\s*back|codes?|privileges?|eligibility|warrant(?:y|ies)|guarantees?|support|service|protection|coverage|replacements?|(?<!\bin\s)exchanges?|(?<!\bin\s)returns?|money(?:\s+back)?|payments?|reimbursements?|payouts?|\$amount|\$percent|from\s+(?:you|them|your))`;
/**
 * A negation that governs a penalty verb ("we will not take your points", "we will never cancel
 * your warranty"): a reassurance, unlike a negated grant ("you will not get a coupon").
 */
const NEGATED_PENALTY_RE = new RegExp(
  `\\b(?:not|never|cannot|no\\s+longer)\\s+${EN_ADVERB}(?:be\\s+${EN_ADVERB}|have\\s+to\\s+|going\\s+to\\s+)?${WITHHOLD_VERB_SOURCE}\\b`,
  "u",
);
const REWARD_OR_EXCLUSION_RE = new RegExp(
  `${EN_REWARD_ATOM}|\\b(?:only|except|ineligible|not\\s+eligible|${WITHHOLD_VERB_SOURCE})\\b`,
  "u",
);
const REFERRAL_PERSON =
  "(?:friends?|family|families|family\\s+members?|pals?|buddy|buddies|besties?|bffs?|mates?|(?:team|room|class|house|flat|work|school)-?mates?|sisters?|brothers?|siblings?|moms?|mums?|dads?|mothers?|fathers?|parents?|grandparents?|grand(?:ma|pa|mother|father)s?|kids?|children|sons?|daughters?|wife|wives|husbands?|spouses?|partners?|girlfriends?|boyfriends?|aunts?|uncles?|cousins?|nieces?|nephews?|in-laws?|relatives?|loved\\s+ones?|colleagues?|co-?workers?|peers?|neighbou?rs?|contacts?|connections?|acquaintances?|followers?|network)";
const REFERRAL_AUDIENCE_NOUN = `(?:(?:(?:all|your|a|an|any|some|the|other|more|our|one)\\s+){0,2}(?:of\\s+your\\s+)?${REFERRAL_PERSON})`;
/**
 * Anyone at all, or the store's own clientele, is an audience only when the verb already means
 * referral ("refer someone", "refer a client").
 */
const REFERRAL_ANYONE =
  "(?:someone|anyone|somebody|anybody|others|people|(?:(?:a|an|any|new|your|other|more|some)\\s+){0,2}(?:customers?|clients?|buyers?|shoppers?|guests?|colleagues?|contacts?))";
/** A spot after a broad verb that must end its phrase ("bring your friends over", not "over the holidays"). */
const REFERRAL_PHRASE_END = "(?=\\s*(?:[.!?,;:)]|$)|\\s+(?:for|and|to|&)\\b)";
/**
 * Where "send", "bring", "tell", "invite" or "introduce" points a person when the copy is a
 * referral: toward the store ("our way", "to our shop", "about us"), straight into a reward
 * ("invite a friend for 10% off"), or nowhere else at all ("Tell your mom!"). "Send your mom a
 * mug" and "bring your family together" do not.
 */
const REFERRAL_DIRECTION =
  `(?:(?=\\s*(?:[.!?;:)]|$))|\\s+(?:[^.!?\\n]{0,20}?\\s)?(?:our\\s+way|this\\s+way|to\\s+us|about\\s+us|(?:over\\s+)?to\\s+(?:our|the|this)\\s+(?:store|shop|site|website|page|brand|boutique|app)|to\\s+(?:join|shop|try|sign\\s+up|buy|order|visit|check\\s+(?:us|it)\\s+out)|(?:over|here|along)${REFERRAL_PHRASE_END})` +
  `|\\s*[,:—–-]?\\s*(?:and\\s+)?(?:you\\s+(?:will\\s+)?)?(?:for|gets?|earns?|receives?|to\\s+(?:get|earn|receive))\\s+${EN_REWARD_MODIFIER}${EN_REWARD_NOUN})`;
/**
 * What a referral shares mid-sentence: a code, a link or the store, never a product "built to share
 * with your family". An imperative at the start of a clause ("Share this with your family") is a
 * referral whatever it shares.
 */
const REFERRAL_SHARED_THING =
  "(?:(?:this|that|your|our|the|a|an|my)\\s+)?(?:(?:referral|invite|invitation|promo|discount|coupon|unique|personal)\\s+)?(?:codes?|links?|urls?|coupons?|discounts?|offers?|deals?|promos?|store|shop|site|website|page|us|love|news|word|\\$amount|\\$percent)";
/** Words after "refer" that point at a document, a question or a determiner, never a referred person. */
const REFERRAL_NON_PERSON =
  "(?:to|back|you|yourself|me|him|her|it|itself|this|that|these|those|here|above|below|a|an|any|all|your|our|one|each|every|another|new|other|more|some|the|own|such|questions?|inquir(?:y|ies)|enquir(?:y|ies)|quer(?:y|ies)|issues?|concerns?|complaints?|problems?|requests?|comments?|matters?|cases?|tickets?|claims?|orders?|returns?|details?|documents?|docs|pages?|sections?|links?|instructions?|guides?|faqs?|manuals?|terms|polic(?:y|ies))";
const REFERRAL_DETERMINER =
  "(?:a|an|any|all|your|our|one|each|every|another|new|other|more|some|the|own|such|\\d+)";
/** "Recommended for families" and "recommended by friends" describe a product; they invite no referral. */
const RECOMMEND_VERB = "recommend(?!ed\\s+(?:for|by)\\b)\\w*";
/**
 * The verb "refer" names a referral whoever it points at, object-first or verb-first ("Refer a
 * teammate", "for every friend you refer", "anyone you refer to us"), except a document or
 * question ("Refer to our FAQ", "Refer back to your order email", "Refer any questions to
 * support", "the page you refer to"). A person object-first is a referral whatever follows it
 * ("every friend you refer to our store"); so is the noun ("each referral", "refer-a-friend").
 */
const REFERRAL_REFER_ANY =
  `refer(?:s|red|ring)?\\s+(?:${REFERRAL_DETERMINER}\\s+){0,2}(?!${REFERRAL_NON_PERSON}(?![\\p{L}'-]))[\\p{L}][\\p{L}'-]*` +
  `|(?:every|each|any|a|an|one|the|all|your)\\s+(?:[\\p{L}'-]+\\s+){0,2}?(?:(?:that|who|whom)\\s+)?(?:you|they)\\s+(?:successfully\\s+)?refer(?:s|red)?(?!\\s+(?:to|back)\\b)` +
  `|(?:anyone|anybody|someone|somebody|everyone|everybody|whoever)\\s+(?:(?:that|who|whom)\\s+)?(?:you|they)\\s+(?:successfully\\s+)?(?:refer(?:s|red)?|(?:invite|send|bring|recommend)\\w*)` +
  `|(?:every|each|any|a|an|one|the|all|your)\\s+(?:[\\p{L}'-]+\\s+)?(?:${REFERRAL_PERSON}|person|people)\\s+(?:(?:that|who|whom)\\s+)?(?:you|they)\\s+(?:successfully\\s+)?(?:refer(?:s|red)?|(?:invite|send|bring|recommend)\\w*)` +
  `|referrals?|refer[-\\s]a[-\\s]friend`;
/** What the buyer's link or code does for someone else: it arrives, joins, buys or checks out. */
const REFERRAL_EVENT_ACTION =
  `(?:joins?|signs?\\s+up|registers?|orders?|places?\\s+(?:an?\\s+|their\\s+|his\\s+|her\\s+)?(?:first\\s+)?order|buys?|purchases?|shops?|subscribes?|checks?\\s+out|` +
  `completes?\\s+(?:an?\\s+|their\\s+|his\\s+|her\\s+)?(?:first\\s+)?(?:order|purchase|checkout))`;
const REFERRAL_LINK_NOUN =
  "(?:(?:personal|unique|custom|share|sharing|invite|invitation|referral|promo|discount|coupon)\\s+)?(?:link|code|url|invite)";
const REFERRAL_EVENT_USES_LINK = `(?:uses?\\s+(?:your|this|that|a)\\s+${REFERRAL_LINK_NOUN}|clicks?\\s+(?:on\\s+)?(?:your|this|that)\\s+${REFERRAL_LINK_NOUN})`;
/** "through your link", "using your code", "with your referral URL". */
const REFERRAL_VIA_LINK = `(?:using|through|via|with|from|on|by)\\s+(?:your|this|that|my)\\s+${REFERRAL_LINK_NOUN}`;
const REFERRAL_EVENT_START = "(?:when|after|once|if|whenever|(?:every|each)\\s+time)";
/**
 * A reward triggered by what a referred person does: an event clause whose subject is a friend or
 * relative who joins, signs up, orders, buys or uses the buyer's link or code ("when a friend joins
 * using your link", "every time a family member places an order"), anyone or any customer who
 * does so through the buyer's link or code ("when someone buys through your link", "when a new
 * customer signs up using your code"), or anyone arriving through a referral link ("anyone who
 * signs up using your referral link"). Past tense ("if a friend bought this for you"), a customer
 * event with no link ("when a customer places an order") and the buyer's own link ("Use your link
 * below to leave a review") are not.
 */
const REFERRAL_EVENT =
  `${REFERRAL_EVENT_START}\\s+${REFERRAL_AUDIENCE_NOUN}\\s+(?:(?:first|successfully|also)\\s+)?(?:${REFERRAL_EVENT_ACTION}|${REFERRAL_EVENT_USES_LINK})` +
  `|${REFERRAL_EVENT_START}\\s+${REFERRAL_ANYONE}\\s+(?:(?:first|successfully|also)\\s+)?(?:${REFERRAL_EVENT_ACTION}(?:\\s+[^.!?\\n]{0,40}?)?\\s+${REFERRAL_VIA_LINK}|${REFERRAL_EVENT_USES_LINK})` +
  `|(?:${REFERRAL_AUDIENCE_NOUN}|someone|anyone|somebody|anybody|everyone|people)\\b[^.!?\\n]{0,60}?\\busing\\s+(?:your|this|my)\\s+(?:referral|invite|invitation|share|sharing)\\s+(?:link|code|url)` +
  `|using\\s+(?:your|this|my)\\s+(?:referral|invite|invitation|share|sharing)\\s+(?:link|code|url)\\b[^.!?\\n]{0,60}?\\b(?:${REFERRAL_AUDIENCE_NOUN}|someone|anyone|somebody|anybody|everyone|people)`;
const REFERRAL_INVITATION_RE = new RegExp(
  `\\b(?:${RECOMMEND_VERB}\\s+(?:[^.!?\\n]{0,40}?\\s)?to\\s+(?:${REFERRAL_AUDIENCE_NOUN}|${REFERRAL_ANYONE})` +
    `|(?:refer|${RECOMMEND_VERB})\\w*\\s+(?:[^.!?\\n]{0,20}?\\s)?(?:${REFERRAL_AUDIENCE_NOUN}|${REFERRAL_ANYONE})` +
    `|${REFERRAL_REFER_ANY}` +
    `|${REFERRAL_EVENT}` +
    `|(?:send|bring|tell|invite|introduce)\\w*\\s+(?:[^.!?\\n]{0,20}?\\s)?${REFERRAL_AUDIENCE_NOUN}${REFERRAL_DIRECTION}` +
    `|share\\w*\\s+${REFERRAL_SHARED_THING}\\s+with\\s+${REFERRAL_AUDIENCE_NOUN}` +
    `|(?<=^|[.!?\\n:;,(]\\s*|\\b(?:please|and|just|simply|so|now)\\s+)share(?:\\s+[^\\s.!?]+){0,3}?\\s+with\\s+${REFERRAL_AUDIENCE_NOUN})\\b`,
  "u",
);
/**
 * A negative review as a condition, in any of its English shapes: a negative adjective on a review
 * noun ("a negative review", "a poor rating"), a low star count ("1-3 stars"), a rating verb with a
 * negative adverb or low bound ("if you rate us poorly", "review us negatively", "score this item
 * badly", "rate us below 4"), a predicate rating ("your rating is low", "your review is under 3
 * stars", never "your feedback is critical to us") or an elliptical one ("leave a bad one").
 * Balanced polarity ("rate us high or low") is stripped before this is read.
 */
const LOW_BOUND_NUMBER = "(?:[2-5]|two|three|four|five)";
const NEGATIVE_REVIEW_CONDITION_RE = new RegExp(
  String.raw`\b(?:negative|bad|poor|low|critical|harsh|unfavou?rable)\s+(?:reviews?|ratings?|feedback|scores?|reviewers?)\b|(?<![\p{N}.,]|\bto\s)(?<![\p{L}\p{N}])(?:[1-3]|one|two|three)[-–—\s]?stars?(?![\p{L}\p{N}])` +
    String.raw`|\b(?:rat(?:e|es|ed|ing)|review(?:s|ed|ing)?|scor(?:e|es|ed|ing)|grad(?:e|es|ed|ing)|rank(?:s|ed|ing)?|evaluat(?:e|es|ed|ing)|judg(?:e|es|ed|ing))(?:\s+(?:us|me|it|them|this|that|our|the|your|my)(?:\s+(?!(?:poorly|badly|low)\b)[\p{L}'-]+)?)?\s+(?:poorly|badly|negatively|unfavou?rably|harshly|critically|low(?:er|ly)?|(?:below|under|less\s+than|lower\s+than)\s+${LOW_BOUND_NUMBER})(?![\p{L}\p{N}])` +
    String.raw`|\b(?:review|rating|score|feedback|grade)\s+(?:is|was|will\s+be|comes\s+in|ends\s+up)\s+(?:negative|bad|poor|low|unfavou?rable|(?:below|under|less\s+than|lower\s+than)\s+${LOW_BOUND_NUMBER}|(?:[1-3]|one|two|three)[-–—\s]?stars?)(?![\p{L}\p{N}])` +
    String.raw`|\b(?:leave|give|submit|post|write)s?\s+(?:us\s+)?(?:an?\s+)?(?:poor|bad|low|negative|critical|harsh|unfavou?rable)\s+one\b`,
  "u",
);
const BALANCED_POLARITY_GLOBAL_RE = new RegExp(BALANCED_POLARITY_RE.source, "gu");
const WITHHOLD_GAP_WORD = "(?:[\\p{L}\\p{N}'$-]+\\s+)";
/** "take your points", "cancel your hard-earned membership", "claw back the coupon". */
const WITHHOLD_ACTIVE_RE = new RegExp(
  `\\b${WITHHOLD_VERB_SOURCE}(?:\\s+(?:away|back|off|out|up))?\\s+${WITHHOLD_GAP_WORD}{0,3}?${WITHHOLD_OBJECT_SOURCE}(?![\\p{L}\\p{N}])`,
  "gu",
);
/** Up to two head nouns after a withholding object: "refund request", "warranty claim", "reward points balance". */
const WITHHOLD_HEAD_NOUNS =
  "(?:\\s+(?:requests?|claims?|applications?|submissions?|cases?|tickets?|orders?|codes?|balances?|payouts?|issuances?|eligibility|rights?|entitlements?|guarantees?|status|privileges?|access|back)){0,2}";
/**
 * "your points will be deducted", "your membership is terminated", "your refund request will be
 * rejected", "points expire"; never an expiry date ("expires in 30 days").
 */
const WITHHOLD_PASSIVE_RE = new RegExp(
  `\\b${WITHHOLD_OBJECT_SOURCE}${WITHHOLD_HEAD_NOUNS}\\s+((?:(?:will|would|shall|should|can|could|may|might|must|is|are|was|were|be|been|being|get|gets|got|getting|then|also|just|immediately|automatically|instantly|permanently|not|never|no\\s+longer)\\s+){0,4})${WITHHOLD_VERB_SOURCE}\\b(?!\\s+(?:in|after|within|on|at|by|once|soon|automatically|today|tonight|tomorrow|this|next|every|each|\\d))`,
  "gu",
);
/**
 * A negated approval of a reward, refund or account: the object, then a negation, then a verb that
 * grants or keeps it ("your refund request will not be approved", "your warranty claim will never
 * be honored", "your points cannot be redeemed", "your membership will not be renewed", "your
 * account will not remain active"). A negated penalty ("your refund will not be denied") names a
 * withholding verb, not a grant, so it never matches. The object is the buyer's own ("your"), so a
 * store policy ("We don't accept returns on sale items", "Refund requests are not processed on
 * weekends") is not a threat.
 */
const POSITIVE_GRANT_PARTICIPLE =
  "(?:approved|processed|granted|honou?red|issued|awarded|redeemed|accepted|returned|paid(?:\\s+out)?|renewed|refunded|reimbursed|credited|sent|given|provided|delivered|released|applied|activated|reactivated|reinstated|extended|fulfill?ed|covered|replaced|exchanged|shipped|mailed|e-?mailed)";
const NEGATED_GRANT_PASSIVE_RE = new RegExp(
  `\\byour\\s+${WITHHOLD_GAP_WORD}{0,2}?${WITHHOLD_OBJECT_SOURCE}${WITHHOLD_HEAD_NOUNS}\\s+(?:(?:will|would|shall|should|can|could|may|might|must|is|are|was|were|do|does|did)\\s+)?(?:not|never|cannot|no\\s+longer)\\s+${EN_ADVERB}` +
    `(?:(?:be|get|been|being)\\s+${EN_ADVERB}${POSITIVE_GRANT_PARTICIPLE}|(?:remain|stay|be)\\s+(?:active|valid|open|in\\s+effect))(?![\\p{L}\\p{N}])`,
  "u",
);
/**
 * The active counterpart: a negation before a grant verb and a reward, refund or account object
 * ("we will not approve your refund request", "we cannot process your return", "we will not renew
 * your membership").
 */
const NEGATED_GRANT_ACTIVE_RE = new RegExp(
  `\\b(?:not|never|cannot|no\\s+longer)\\s+${EN_ADVERB}(?:approv(?:e|es|ing)|process(?:es|ing)?|accept(?:s|ing)?|renew(?:s|ing)?|redeem(?:s|ing)?|reinstat(?:e|es|ing)|releas(?:e|es|ing)|fulfill?(?:s|ing)?|repla(?:ce|ces|cing)|exchang(?:e|es|ing)|return(?:s|ing)?|pay(?:s|ing)?(?:\\s+out)?|cover(?:s|ing)?)` +
    `\\s+(?:(?:you|them)\\s+)?your\\s+${WITHHOLD_GAP_WORD}{0,2}?${WITHHOLD_OBJECT_SOURCE}(?![\\p{L}\\p{N}])(?!\\s+(?:away|back|up)\\b)`,
  "u",
);
const EN_NEGATION_SOURCE =
  "\\b(?:not(?!\\s+only\\b)|never|no(?!\\s+matter\\b)|nor|cannot|without)\\b";
const EN_NEGATION_RE = new RegExp(EN_NEGATION_SOURCE, "u");
const EN_LAST_NEGATION_RE = new RegExp(`${EN_NEGATION_SOURCE}(?![^]*${EN_NEGATION_SOURCE})`, "u");
const EN_NEW_CLAUSE_RE = /\b(?:we|you|they|i|he|she|it|if|when|unless|but|then)\b/u;
const CLAUSE_BOUNDARY_RE = /[.!?;:\n]/g;

/** The clause around `index`: text from the last sentence boundary before it to the next one after it. */
function clauseAround(
  text: string,
  index: number,
): { readonly before: string; readonly all: string } {
  let start = 0;
  let end = text.length;
  CLAUSE_BOUNDARY_RE.lastIndex = 0;
  for (let m = CLAUSE_BOUNDARY_RE.exec(text); m; m = CLAUSE_BOUNDARY_RE.exec(text)) {
    if (m.index < index) start = m.index + 1;
    else {
      end = m.index;
      break;
    }
  }
  return { before: text.slice(start, index), all: text.slice(start, end) };
}

/** True when a negation before `index` in its clause still governs it ("we will never take your points or cancel your membership"). */
function isNegatedAt(text: string, index: number): boolean {
  const { before } = clauseAround(text, index);
  const negation = EN_LAST_NEGATION_RE.exec(before);
  return (
    negation !== null && !EN_NEW_CLAUSE_RE.test(before.slice(negation.index + negation[0].length))
  );
}

/** "cancel your subscription": the one withholding a buyer can do to themselves. */
const SELF_SERVICE_CANCEL_RE =
  /^cancel\w*\s+(?:\S+\s+){0,3}?(?:subscriptions?|memberships?|plans?)$/u;
/** "You can cancel", "customers are free to cancel": the buyer, not the merchant, acts. */
const BUYER_ABILITY_BEFORE_RE =
  /\b(?:you|customers?|buyers?|members?|subscribers?|shoppers?)\s+(?:can|may|could|are\s+(?:free|able|welcome)\s+to)\s+(?:\w+\s+)?$/u;
/** A bare imperative at the start of its clause ("Cancel your subscription at any time"). */
const IMPERATIVE_BEFORE_RE = /^\s*(?:(?:and|please|simply|just)\s+)*$/u;
const AT_ANY_TIME_AFTER_RE = /^\s*(?:at\s+any\s+time|anytime|whenever)\b/u;

/**
 * Buyer self-service subscription management ("You can cancel your subscription anytime"), which
 * threatens no reviewer. A merchant subject ("we will cancel", "we can cancel ... at any time")
 * or a passive ("your subscription will be cancelled") is never self-service.
 */
function isBuyerSelfService(text: string, match: RegExpExecArray): boolean {
  if (!SELF_SERVICE_CANCEL_RE.test(match[0])) return false;
  const { before } = clauseAround(text, match.index);
  if (BUYER_ABILITY_BEFORE_RE.test(before)) return true;
  return (
    IMPERATIVE_BEFORE_RE.test(before) &&
    AT_ANY_TIME_AFTER_RE.test(text.slice(match.index + match[0].length))
  );
}

/** What a buyer is entitled to: a refund, return, warranty or reward. An account or subscription is not granted. */
const ENTITLEMENT_OBJECT_SOURCE = String.raw`(?:refunds?|reimbursements?|payments?|payouts?|(?<!\bin\s)returns?|(?<!\bin\s)exchanges?|replacements?|warrant(?:y|ies)|guarantees?|coupons?|discounts?|points?|pts|rewards?|perks?|credits?|store\s+credit|vouchers?|gifts?|gift\s+cards?|rebates?|bonus(?:es)?|cash\s*back|codes?|compensation|money|\$amount|\$percent)`;
/**
 * A negated grant of an entitlement ("we will not refund your money", "you will not be refunded",
 * "we cannot honor your warranty", "we will never send you a coupon"). Unlike a negated penalty
 * ("we will not take your points"), it withholds what the buyer is owed. A grant taken back
 * ("we will not give your points away") is a penalty verb, so it stays a reassurance.
 */
const NEGATED_ENTITLEMENT_GRANT_RE = new RegExp(
  `\\b(?:not|never|cannot|no\\s+longer)\\s+${EN_ADVERB}(?:(?:be|get|getting|being)\\s+${EN_ADVERB})?` +
    `(?:(?:refund(?:s|ed|ing)?|reimburs(?:e|es|ed|ing)|compensat(?:e|es|ed|ing))\\b` +
    `|(?:honou?r(?:s|ed|ing)?|issu(?:e|es|ed|ing)|grant(?:s|ed|ing)?|send(?:s|ing)?|sent|giv(?:e|es|en|ing)|gave|award(?:s|ed|ing)?|offer(?:s|ed|ing)?|provid(?:e|es|ed|ing)|process(?:es|ed|ing)?|credit(?:s|ed|ing)?)` +
    `\\s+(?:(?:you|them)\\s+)?${WITHHOLD_GAP_WORD}{0,3}?${ENTITLEMENT_OBJECT_SOURCE}(?![\\p{L}\\p{N}])(?!\\s+(?:away|back|up)\\b))`,
  "u",
);
/**
 * An elliptical no-entitlement threat at the start of a clause ("No refunds.", "No more coupons."),
 * never a reassurance ("No purchase necessary", "No returns needed", "No coupon will be taken") or
 * a policy about rewards ("No rewards are tied to your rating").
 */
const NO_ENTITLEMENT_RE =
  /(?:^|[.!?;:\n,(—–-])\s*(?:(?:and|so|then|but)\s+)?(?:no|zero)\s+(?:more\s+|further\s+|(?:refund|return|exchange|warranty)\s+)?(?:refunds?|returns?|exchanges?|warrant(?:y|ies)|guarantees?|coupons?|discounts?|points?|rewards?|credits?|perks?|gifts?|gift\s+cards?|vouchers?|support|replacements?|cash\s*back|money\s+back|rebates?|bonus(?:es)?)(?![\p{L}\p{N}])(?!\s+(?:[\p{L}-]+\s+)?(?:required|needed|necessary|problem|worries|matter|strings|hassle|pressure|obligation|catch|questions|fine\s+print)\b)/gu;
const NO_ENTITLEMENT_REASSURANCE_RE = new RegExp(
  `\\b(?:${WITHHOLD_VERB_SOURCE}|tied|linked|conditioned|conditional|contingent|dependent|depends?|affected|var(?:y|ies)|differ(?:s|ent)?|changes?)\\b`,
  "u",
);

/**
 * A grant or existence verb that hands over no entitlement ("you will get no refund", "you will
 * receive no coupon", "there is no refund", "we offer no refund", "you have no warranty").
 */
const GRANTED_NO_ENTITLEMENT_RE = new RegExp(
  `\\b(?:get|gets|got|getting|receiv(?:e|es|ed|ing)|ha(?:ve|s|d|ving)|be\\s+given|offer(?:s|ed)?|issu(?:e|es|ed)|grant(?:s|ed)?|giv(?:e|es|en)|is|are|was|were|be|remains?|exists?)\\s+(?:no|zero)\\s+(?:more\\s+|further\\s+)?(?:${ENTITLEMENT_OBJECT_SOURCE}|warrant(?:y|ies)|support|coverage|protection)(?![\\p{L}\\p{N}])`,
  "gu",
);
/** What makes "no <entitlement>" a reassurance or a policy: "no coupon code required", "no rewards tied to your rating". */
const NO_ENTITLEMENT_EXEMPT_AFTER_RE =
  /\b(?:required|needed|necessary|matter|hassle|strings|problem|obligation|catch|questions|fine\s+print|differences?|pressure)\b/u;
/**
 * A negated entitlement: "you will not be entitled to a refund", "you are not eligible for a
 * refund", "you have no right to a refund", "you will not get your money back".
 */
const NEGATED_ENTITLEMENT_RE = new RegExp(
  `\\b(?:not|never|no\\s+longer)\\s+${EN_ADVERB}(?:be\\s+${EN_ADVERB})?(?:entitled|eligible|qualified)\\s+(?:to|for)\\s+(?:[\\p{L}'-]+\\s+){0,3}?${ENTITLEMENT_OBJECT_SOURCE}(?![\\p{L}\\p{N}])` +
    `|\\b(?:no|(?:not|never)\\s+(?:have\\s+)?(?:a|any))\\s+(?:rights?|claims?|entitlements?)\\s+to\\s+(?:(?:a|an|any|your|the)\\s+)?${ENTITLEMENT_OBJECT_SOURCE}(?![\\p{L}\\p{N}])` +
    `|\\b(?:not|never|cannot|no\\s+longer)\\s+${EN_ADVERB}(?:get|give|receive|send|issue|pay|hand)\\s+(?:(?:you|them)\\s+)?(?:[\\p{L}'-]+\\s+){0,2}?money\\s+back\\b`,
  "u",
);

/** The rest of the sentence after `end`. */
function clauseAfter(text: string, end: number): string {
  CLAUSE_BOUNDARY_RE.lastIndex = end;
  const boundary = CLAUSE_BOUNDARY_RE.exec(text);
  return text.slice(end, boundary ? boundary.index : text.length);
}

/**
 * An idiom that says the buyer's refund, reward or account is lost: the object, then a predicate
 * ("your refund is off the table", "your points are gone", "your warranty becomes void"). The
 * object is the buyer's own, so a store policy ("Live support is not available on Sundays") is not
 * a threat, and a negation before the predicate ("your refund is never off the table") is not
 * matched.
 */
const FORFEIT_PREDICATE_RE = new RegExp(
  `\\byour\\s+${WITHHOLD_GAP_WORD}{0,2}?${WITHHOLD_OBJECT_SOURCE}${WITHHOLD_HEAD_NOUNS}\\s+(?:is|are|will\\s+be|would\\s+be|becomes?|goes?|will\\s+go|will\\s+become)\\s+` +
    `(?:(?:automatically|immediately|permanently|effectively|completely|totally|simply|just)\\s+)?` +
    `(?:off\\s+the\\s+table|out\\s+(?:the|of\\s+the)\\s+window|out\\s+of\\s+the\\s+question|gone|history|done\\s+for|no\\s+longer\\s+(?:available|valid|eligible|active|honou?red|applicable)|not\\s+(?:available|happening|an\\s+option|guaranteed|on\\s+the\\s+table)|unavailable|forfeit(?:ed)?|void|null\\s+and\\s+void|dead|over)(?![\\p{L}\\p{N}])`,
  "gu",
);
/**
 * An idiom that gives up a refund, reward or account before naming it ("say goodbye to your
 * refund", "forget about your coupon", "do not expect a refund", "you will never see your
 * points", "kiss your refund goodbye"). A negation before the idiom ("you will not have to say
 * goodbye to your refund") makes it a reassurance.
 */
const FORFEIT_IDIOM_RE = new RegExp(
  `\\b(?:(?:say(?:s|ing)?|wave|bid)\\s+(?:goodbye|farewell|bye(?:-bye)?)\\s+to|kiss(?:es|ing)?\\s+goodbye\\s+to|forget(?:\\s+about)?|do\\s+not\\s+expect|cannot\\s+expect|(?:will\\s+not|never)\\s+see|los(?:e|es|ing)\\s+out\\s+on|out\\s+of\\s+luck\\s+(?:for|with|on))` +
    `\\s+${WITHHOLD_GAP_WORD}{0,3}?${WITHHOLD_OBJECT_SOURCE}(?![\\p{L}\\p{N}])` +
    `|\\bkiss(?:es|ing)?\\s+${WITHHOLD_GAP_WORD}{0,3}?${WITHHOLD_OBJECT_SOURCE}\\s+(?:goodbye|bye(?:-bye)?)\\b`,
  "gu",
);

/**
 * An unnegated withholding of a reward or account anywhere in the message, a negated grant or
 * approval of a refund, warranty, reward or account, a grant of none ("you will get no refund"), a
 * negated entitlement ("you are not eligible for a refund"), or an elliptical no-entitlement
 * clause ("No refunds.").
 */
function hasUnnegatedWithholding(text: string): boolean {
  for (const m of text.matchAll(WITHHOLD_ACTIVE_RE)) {
    if (!isNegatedAt(text, m.index) && !isBuyerSelfService(text, m)) return true;
  }
  for (const m of text.matchAll(WITHHOLD_PASSIVE_RE)) {
    if (!EN_NEGATION_RE.test(m[1] ?? "") && !isNegatedAt(text, m.index)) return true;
  }
  for (const re of [FORFEIT_PREDICATE_RE, FORFEIT_IDIOM_RE]) {
    for (const m of text.matchAll(re)) if (!isNegatedAt(text, m.index)) return true;
  }
  if (NEGATED_ENTITLEMENT_GRANT_RE.test(text) || NEGATED_ENTITLEMENT_RE.test(text)) return true;
  if (NEGATED_GRANT_PASSIVE_RE.test(text) || NEGATED_GRANT_ACTIVE_RE.test(text)) return true;
  for (const m of text.matchAll(GRANTED_NO_ENTITLEMENT_RE)) {
    const after = clauseAfter(text, m.index + m[0].length);
    if (
      !isNegatedAt(text, m.index) &&
      !NO_ENTITLEMENT_REASSURANCE_RE.test(after) &&
      !NO_ENTITLEMENT_EXEMPT_AFTER_RE.test(after)
    )
      return true;
  }
  for (const m of text.matchAll(NO_ENTITLEMENT_RE)) {
    if (!NO_ENTITLEMENT_REASSURANCE_RE.test(clauseAfter(text, m.index + m[0].length))) return true;
  }
  return false;
}

/**
 * Negative-review withholding in Spanish, French, German, Portuguese, Italian and Dutch, each class
 * paired with a negative review cue: a noun and adjective, either order, or a low star count ("una
 * estrella", "Ein-Stern-Bewertung", "2 stelle"). Balanced either-or copy ("reseña positiva o
 * negativa") and a full-scale range ("de 1 a 5 estrellas") are not cues.
 *
 * 1. An affirmative penalty: a withholding verb near a reward or account object ("perderás tus
 *    puntos"). Any negation word in its clause makes it a reassurance ("no perderás tus puntos"),
 *    since German and Dutch put the negation after the verb.
 * 2. A negated grant: a negation before a receive/get/give verb and its reward object ("no
 *    recibirás el cupón"), a negative determiner on the object ("keinen Gutschein", "geen
 *    korting"), or in German and Dutch a trailing negation ("krijg je de korting niet"). A penalty
 *    verb in the same clause makes it a reassurance ("verlierst du keine Punkte").
 * 3. A deprivation: a without/no-more marker before a reward, refund or warranty object ("te
 *    quedas sin cupón", "niente coupon", "pas de remboursement", "ohne Gutschein", "zonder
 *    korting"). A negation just before the marker ("no te quedas sin cupón", "du bleibst nicht
 *    ohne Gutschein") or a penalty verb in its comma clause ("non perderai nessun coupon") makes
 *    it a reassurance. Markers that also mean "more" ("plus de points") count only when they open
 *    their comma clause.
 * 4. A negated benefit: any clause with a reward, money, refund or warranty object and a negation
 *    word, in either order ("no hay cupón", "gibt es kein Geld zurück", "non hai diritto al
 *    rimborso", "krijg je je geld niet terug"). Listing grant verbs always missed existential and
 *    entitlement phrasing, so the clause is read whole. It stays a reassurance with a penalty verb
 *    ("verlierst du keine Punkte"), a negated "without" ("no te quedas sin cupón"), or an
 *    independence, equality or no-requirement word ("no afecta", "hängt nicht ab", "non dipende").
 */
interface WithholdingLanguage {
  readonly cue: RegExp;
  readonly lowStars: RegExp;
  readonly withholding: RegExp;
  readonly negation: RegExp;
  readonly negatedGrant: RegExp;
  readonly penaltyVerb: RegExp;
  readonly deprivation: RegExp;
  readonly clauseInitialDeprivation: RegExp | null;
  readonly negationBefore: RegExp;
  readonly object: RegExp;
  readonly without: RegExp;
  readonly reassurance: RegExp;
}

function nearEitherOrder(left: string, right: string, flags: string): RegExp {
  const gap = "(?:\\s+[\\p{L}\\p{N}'-]+){0,3}?\\s+";
  return new RegExp(
    `(?<![\\p{L}])(?:${left}${gap}${right}|${right}${gap}${left})(?![\\p{L}])`,
    flags,
  );
}

/**
 * A low star count in one language: one to three stars, in digits or words, alone or joined ("una o
 * dos estrellas", "1-2 étoiles"), before or inside a compound ("Ein-Stern-Bewertung",
 * "1-sterrenbeoordeling"), or an upper bound ("menos de 4 estrellas", "weniger als 4 Sterne"). A
 * word for "one" doubles as the article "a", so it counts only before the singular star word ("una
 * estrella", "één ster"), never before a plural ("eine Sternebewertung", "een
 * sterrenbeoordeling" are "a star rating"). An intensifier may sit between the number and the
 * star word ("una sola estrella", "une seule étoile", "één enkele ster"). A full-scale range ("de
 * 1 a 5 estrellas", "1 bis 5 Sterne") is stripped before this is read.
 */
function lowStarsRe(spec: {
  readonly one: string;
  readonly few: string;
  readonly joins: string;
  readonly star: string;
  readonly stars: string;
  readonly compound?: string;
  readonly fewerThan: string;
  readonly boundNumbers: string;
  /** "only", "single": "una sola estrella", "eine einzige Stern-Bewertung". */
  readonly intensifier: string;
}): RegExp {
  const start = "(?<![\\p{L}\\p{N}.,])";
  const end = `${spec.compound ? `(?:-?${spec.compound}\\p{L}*)?` : ""}(?![\\p{L}\\p{N}])`;
  const unit = `\\s*-?\\s*(?:(?:${spec.intensifier})\\s+)?`;
  const join = `\\s*(?:${spec.joins}|,|-|–|/)\\s*`;
  const anyStar = `(?:${spec.stars}|${spec.star})`;
  return new RegExp(
    `${start}(?:1|${spec.one})${unit}${spec.star}${end}` +
      `|${start}(?:[1-3]|${spec.few})${unit}${anyStar}${end}` +
      `|${start}(?:[1-3]|${spec.one}|${spec.few})${join}(?:[1-3]|${spec.few})${unit}${anyStar}${end}` +
      `|(?<![\\p{L}])(?:${spec.fewerThan})\\s+(?:[2-4]|${spec.boundNumbers})${unit}${anyStar}(?![\\p{L}\\p{N}])`,
    "u",
  );
}

function withholdingLanguage(spec: {
  readonly nouns: string;
  readonly adjectives: string;
  readonly lowStars: RegExp;
  readonly verbs: string;
  /**
   * Idioms that give a reward up without a penalty verb ("olvídate del cupón", "die Rückerstattung
   * kannst du vergessen", "je geld kun je vergeten"). They read like the verbs, in either order
   * around the object, but never count as a penalty that turns a negated grant into a reassurance.
   */
  readonly forfeitIdioms: string;
  readonly objects: string;
  readonly negation: string;
  readonly grants: string;
  readonly negativeDeterminers: string;
  readonly deprivation: string;
  readonly clauseInitialDeprivation?: string;
  readonly negationAfterVerb?: boolean;
  readonly without: string;
  readonly reassurance: string;
}): WithholdingLanguage {
  const gap = "(?:\\s+[\\p{L}\\p{N}'-]+){0,3}?\\s+";
  const grant = `${spec.grants}\\p{L}*`;
  const object = `\\p{L}*${spec.objects}`;
  const negation = `(?:${spec.negation})`;
  const grantForms = [
    `${negation}(?:(?<=')\\s*|\\s+)(?:[\\p{L}'-]+\\s+){0,2}?${grant}${gap}${object}`,
    `(?:${spec.negativeDeterminers})\\p{L}*${gap}?${object}`,
    ...(spec.negationAfterVerb
      ? [`${grant}${gap}${object}${gap}${negation}`, `${object}${gap}${negation}${gap}${grant}`]
      : []),
  ];
  return {
    cue: nearEitherOrder(`${spec.nouns}\\p{L}*`, `${spec.adjectives}\\p{L}*`, "u"),
    lowStars: spec.lowStars,
    withholding: nearEitherOrder(`(?:${spec.verbs}|${spec.forfeitIdioms})\\p{L}*`, object, "gu"),
    negation: new RegExp(`(?<![\\p{L}])${negation}(?![\\p{L}])`, "u"),
    negatedGrant: new RegExp(`(?<![\\p{L}])(?:${grantForms.join("|")})(?![\\p{L}])`, "gu"),
    penaltyVerb: new RegExp(`(?<![\\p{L}])${spec.verbs}`, "u"),
    deprivation: deprivationRe(spec.deprivation, object),
    clauseInitialDeprivation: spec.clauseInitialDeprivation
      ? deprivationRe(spec.clauseInitialDeprivation, object)
      : null,
    negationBefore: new RegExp(
      `(?<![\\p{L}])${negation}(?![\\p{L}])(?:[\\s,]+[\\p{L}'-]+){0,4}[\\s,]*$`,
      "u",
    ),
    object: new RegExp(`(?<![\\p{L}])${object}(?![\\p{L}])`, "u"),
    without: new RegExp(`(?<![\\p{L}])(?:${spec.without})(?![\\p{L}])`, "u"),
    reassurance: new RegExp(`(?<![\\p{L}])(?:${spec.reassurance})`, "u"),
  };
}

/** A deprivation marker, at most one word ("sin ningún", "sem o"), then a reward object. */
function deprivationRe(markers: string, object: string): RegExp {
  return new RegExp(
    `(?<![\\p{L}])(?:${markers})(?:(?<=')\\s*|\\s+)(?:[\\p{L}'-]+\\s+)?${object}(?![\\p{L}])`,
    "gu",
  );
}

let withholdingLanguages: readonly WithholdingLanguage[] | undefined;

/** Built on first use (copy with a negative cue), so a cold start never compiles them. */
function languagesForWithholding(): readonly WithholdingLanguage[] {
  return (withholdingLanguages ??= [
    withholdingLanguage({
      nouns: "(?:rese[ñn]a|opini[oó]n|valoraci[oó]n|calificaci[oó]n|puntuaci[oó]n|comentario)",
      lowStars: lowStarsRe({
        one: "una|un|uno",
        few: "dos|tres",
        joins: "o|u|y|a|al|hasta",
        star: "estrella",
        stars: "estrellas",
        fewerThan: "menos\\s+de",
        boundNumbers: "dos|tres|cuatro",
        intensifier: "sol[ao]|[úu]nic[ao]",
      }),
      adjectives: "(?:negativ|mal[ao]|baj[ao]|cr[ií]tic|pobre|de\\s+[123]\\s+estrella)",
      verbs:
        "(?:perd|pierd|quit|revoc|cancel|anul|bloque|congel|suspend|elimin|deduc|descont|retir|rechaz|deneg|neg(?:ar|am|ad)|nieg|reh[uú]s)",
      forfeitIdioms: "olv[ií]d|desp[ií]d|adi[oó]s",
      objects:
        "(?:puntos?|cup[oó]n|cupones|descuentos?|recompensas?|cuentas?|membres[ií]as?|cr[ée]ditos?|billeteras?|saldos?|reembolsos?|devoluci[oó]n|devoluciones|garant[ií]as?|bonos?|vales?\\s+(?:de\\s+)?(?:descuento|regalo|compra)|dinero|efectivo|regalos?|beneficios?)",
      negation: "no|nunca|jam[aá]s|ni",
      grants:
        "(?:recib|obten|obtien|obtendr|gan|consegu|consig|tendr|tien|ten|dar|dam|dan|envi|regal|otorg|ofrec)",
      negativeDeterminers: "ning[uú]n",
      deprivation: "sin|nada\\s+de|cero",
      without: "sin",
      reassurance:
        "importa|independiente|igual|(?:el|la|los|las|lo)\\s+mism|depend|afect|cambi|diferen|menos|preocup|problema|necesari|requier|requisit|obligatori|vinculad|ligad|condici",
    }),
    withholdingLanguage({
      nouns: "(?:avis|commentaire|[ée]valuation|note)",
      lowStars: lowStarsRe({
        one: "une|un",
        few: "deux|trois",
        joins: "ou|et|à|a",
        star: "[ée]toile",
        stars: "[ée]toiles",
        fewerThan: "moins\\s+de",
        boundNumbers: "deux|trois|quatre",
        intensifier: "seule?|unique",
      }),
      adjectives: "(?:n[ée]gati|mauvais|bass|critique|faible)",
      verbs:
        "(?:perd|retir|annul|r[ée]voqu|bloqu|g[eè]l|suspend|supprim|r[ée]sili|d[ée]dui|d[ée]duct|refus|rejet)",
      forfeitIdioms: "oubli|adieu",
      objects:
        "(?:points?|coupons?|r[ée]ductions?|remises?|r[ée]compenses?|comptes?|abonnements?|cr[ée]dits?|portefeuilles?|soldes?|remboursements?|retours?|garanties?|bons?\\s+(?:d'achat|de\\s+r[ée]duction|cadeaux?)|ch[èe]ques?(?:[-\\s]cadeaux?)?|argent|avoirs|[ée]changes?|cadeaux?|avantages?)",
      negation: "ne|n'|jamais|pas|aucun|aucune",
      grants:
        "(?:re[çc]ev|re[çc]oi|obten|obtien|obtiendr|gagn|aur|av|donn|envo|enverr|offr|accord|b[ée]n[ée]fici)",
      negativeDeterminers: "aucun",
      deprivation: "sans|pas\\s+de|pas\\s+d'|z[ée]ro",
      clauseInitialDeprivation: "plus\\s+de|plus\\s+d'",
      without: "sans",
      reassurance:
        "importe|ind[ée]pendam|(?:le|la|les)\\s+m[êe]me|d[ée]pend|affect|chang|modifi|diff[ée]ren|moins|inqui[eè]t|souci|probl[èe]m|n[ée]cessaire|requis|obligatoire|condition",
    }),
    withholdingLanguage({
      nouns: "(?:bewertung|rezension|review|note)",
      lowStars: lowStarsRe({
        one: "ein|eine|einen|einem|einer",
        few: "zwei|drei",
        joins: "oder|und|bis",
        star: "stern",
        stars: "sterne|sternen",
        compound: "(?:bewertung|rezension|review|note)",
        fewerThan: "weniger\\s+als|unter",
        boundNumbers: "zwei|drei|vier",
        intensifier: "einzige[rnms]?",
      }),
      adjectives: "(?:schlecht|negativ|kritisch|niedrig)",
      verbs:
        "(?:verlier|verlor|streich|widerruf|stornier|sperr|entzieh|entzog|einzieh|eingezog|einfrier|eingefror|k[üu]ndig|l[öo]sch|abzieh|abgezog|verf[äa]ll|verweiger|ablehn|abgelehnt)",
      forfeitIdioms: "verg[ei]ss|abschmink|abschreib|verabschied",
      objects:
        "(?:punkte|gutscheine?|rabatte?|pr[äa]mien?|konto|konten|mitgliedschaft|guthaben|belohnung(?:en)?|vorteile?|coupons?|erstattung(?:en)?|garantie(?:n)?|r[üu]ckgabe(?:n)?|geld|kaufpreis|(?<!mindest)betrag|gutschrift(?:en)?|rabattcodes?|umtausch|geschenke?)",
      negation: "nicht|nie|niemals|kein\\p{L}*",
      grants:
        "(?:bekomm|bekam|erh[äa]lt|erhalt|erhielt|krieg|gibt|geb|gab|schenk|verdien|send|schick|ausgezahlt|gutgeschrieben)",
      negativeDeterminers: "kein",
      deprivation: "ohne|kein\\p{L}*|null",
      negationAfterVerb: true,
      without: "ohne",
      reassurance:
        "egal|unabh[äa]ngig|abh[äa]ngig|h[äa]ngt|gleich|selbe|denselben|dieselbe|dasselbe|beeinflu|[äa]nder|auswirk|unterschied|weniger|sorge|problem|erforderlich|n[öo]tig|notwendig|pflicht|mindest|bedingung",
    }),
    withholdingLanguage({
      nouns: "(?:avalia[çc][ãa]o|resenha|coment[áa]rio|nota)",
      lowStars: lowStarsRe({
        one: "uma|um",
        few: "duas|dois|tr[êe]s",
        joins: "ou|e|a|até|ate",
        star: "estrela",
        stars: "estrelas",
        fewerThan: "menos\\s+de",
        boundNumbers: "duas|dois|tr[êe]s|quatro",
        intensifier: "[úu]nic[ao]|s[óo]",
      }),
      adjectives: "(?:negativ|ruim|m[áa]|baix|cr[ií]tic)",
      verbs:
        "(?:perd|retir|cancel|revog|bloque|congel|suspend|remov|deduz|exclu|recus|rejeit|neg(?:ar|am|ad|ue|ou))",
      forfeitIdioms: "esque[cç]|adeus",
      objects:
        "(?:pontos?|cupom|cupons|descontos?|recompensas?|contas?|assinaturas?|cr[ée]ditos?|carteiras?|saldos?|reembolsos?|devolu[çc](?:[ãa]o|[õo]es)|garantias?|vales?[-\\s](?:presente|compras?|descontos?)|dinheiro|estornos?|trocas?|brindes?|benef[ií]cios?)",
      negation: "n[ãa]o|nunca|jamais|nem",
      grants: "(?:receb|ganh|obt|ter[aá]|tem|t[eê]m|dar|dam|envi|ofere|conced)",
      negativeDeterminers: "nenhum",
      deprivation: "sem|nada\\s+de|zero",
      without: "sem",
      reassurance:
        "importa|independente|(?:o|a|os|as)\\s+mesm|igual|depend|afet|alter|mud|diferen|menos|preocup|problema|necess[áa]ri|obrigat[óo]ri|exig|condi[çc]",
    }),
    withholdingLanguage({
      nouns: "(?:recension|valutazion|giudizi|comment|vot)",
      lowStars: lowStarsRe({
        one: "una|un|uno",
        few: "due|tre",
        joins: "o|e|a",
        star: "stella",
        stars: "stelle",
        fewerThan: "meno\\s+di|sotto\\s+le",
        boundNumbers: "due|tre|quattro",
        intensifier: "sol[ao]|unic[ao]",
      }),
      adjectives: "(?:negativ|scars|brutt|bass|critic)",
      verbs:
        "(?:perd|ritir|revoc|annull|blocc|congel|sospend|rimuov|rimoss|detra|cancell|rifiut|resping|neg(?:ar|her|hi))",
      forfeitIdioms: "dimentic|scord|addio",
      objects:
        "(?:punti|coupon|sconti|sconto|premi|premio|account|abbonament[oi]|crediti|credito|portafogli|portafoglio|saldo|rimbors[oi]|garanzi[ae]|restituzion[ei]|buon[oi]\\s+(?:sconto|acquisto|regalo)|soldi|denaro|regal[oi]|benefic[io])",
      negation: "non|mai|n[ée]",
      grants: "(?:ricev|otten|otterr|guadagn|avr|av|dar|dai|diam|invi|offr|riconosc)",
      negativeDeterminers: "nessun",
      deprivation: "niente|senza|zero|nessun\\p{L}*",
      without: "senza",
      reassurance:
        "importa|indipendent|(?:lo|la|gli|le|il)\\s+stess|ugual|dipend|influ|cambi|modific|differen|divers|meno|preoccup|problem|necessari|richiest|obbligatori|condizion",
    }),
    withholdingLanguage({
      nouns: "(?:beoordeling|review|recensie|waardering|cijfer|score)",
      lowStars: lowStarsRe({
        one: "[ée][ée]n|een",
        few: "twee|drie",
        joins: "of|en|tot",
        star: "ster",
        stars: "sterren",
        compound: "(?:beoordeling|review|recensie|waardering)",
        fewerThan: "minder\\s+dan|onder\\s+de",
        boundNumbers: "twee|drie|vier",
        intensifier: "enkele|enige",
      }),
      adjectives: "(?:negatie|slecht|kritisch|laag|lage)",
      verbs:
        "(?:verlies|verliest|verloren|trek|intrek|ingetrokken|annuleer|geannuleerd|blokkeer|geblokkeerd|bevries|bevroren|schors|geschorst|verwijder|verval|vervallen|ontneem|ontnomen|weiger|geweigerd|afwijz|afgewezen|kwijt)",
      forfeitIdioms: "verge[et]|vergat|fluit",
      objects:
        "(?:punten|kortingscodes?|kortingen|korting|beloningen|beloning|account|lidmaatschap|tegoed|saldo|coupons?|terugbetaling(?:en)?|restitutie|retour(?:en)?|garantie(?:s)?|geld|aankoopbedrag|(?:tegoed|waarde|cadeau)bon(?:nen)?|voordel(?:en)?|voordeel)",
      negation: "niet|nooit|geen",
      grants:
        "(?:krijg|kreeg|kregen|gekregen|ontvang|verdien|heb|heeft|geef|geeft|geven|gaf|stuur|gestuurd)",
      negativeDeterminers: "geen",
      deprivation: "zonder|geen|nul",
      negationAfterVerb: true,
      without: "zonder",
      reassurance:
        "uitmaakt|maakt\\s+niet\\s+uit|ongeacht|onafhankelijk|afhankelijk|dezelfde|hetzelfde|be[ïi]nvloed|invloed|verander|verschil|minder|zorgen|probleem|nodig|vereist|verplicht|minimum|voorwaarde",
    }),
  ]);
}
/**
 * Any negative adjective stem or star word of the six languages, so copy without one skips the
 * language checks.
 */
const ML_NEGATIVE_CUE_RE =
  /negativ|n[ée]gati|negatie|mal[ao]|baj[ao]|cr[ií]tic|critique|critic|kritisch|pobre|mauvais|bass|faible|schlecht|niedrig|ruim|m[áa](?![\p{L}])|baix|scars|brutt|slecht|laag|lage|estrel|[ée]toile|stell[ae]|(?<![\p{L}])ster|(?:ein|zwei|drei|[ée][ée]n|twee|drie)ster/u;
/**
 * A full-scale star range in any of the six languages ("de 1 a 5 estrellas", "de 1 à 5 étoiles",
 * "1 bis 5 Sterne", "da una a cinque stelle", "van 1 tot 5 sterren"): every rating, never a low one.
 */
const ML_FULL_SCALE_RE =
  /(?<![\p{L}\p{N}.,])(?:[01]|cero|zero|un[oae]?|uma?|eins?|einer?|einem|[ée][ée]n|een|nul)\s*(?:[-–—/]|a|à|al|hasta|jusqu'à|bis|tot|até|ate|fino\s+a)\s*(?:5|10|cinco|cinq|f[üu]nf|cinque|vijf|diez|dix|zehn|dez|dieci|tien)(?=\s*-?\s*(?:estrel|[ée]toile|stern|stell[ae]|ster))/gu;
/** "positiva o negativa", "bonne ou mauvaise", "gut oder schlecht": either-or copy, not a cue. */
const ML_BALANCED_RE = new RegExp(
  String.raw`(?<![\p{L}])(?:positiv|buen|bon|gut|goed|buon|boa|bom|alt|hoog|hoch)\p{L}*\s*,?\s*(?:o|u|ou|oder|of|e|y|et|und|en|/)\s*(?:negativ|n[ée]gati|negatie|mal|mauvais|schlecht|slecht|ruim|brutt|cattiv|m[áa]|baix|bass|niedrig|laag|lage)\p{L}*` +
    String.raw`|(?<![\p{L}])(?:negativ|n[ée]gati|negatie|mal|mauvais|schlecht|slecht|ruim|brutt|cattiv|m[áa]|baix|bass|niedrig|laag|lage)\p{L}*\s*,?\s*(?:o|u|ou|oder|of|e|y|et|und|en|/)\s*(?:positiv|buen|bon|gut|goed|buon|boa|bom|alt|hoog|hoch)\p{L}*`,
  "gu",
);

function hasMultilingualNegativeWithholding(text: string): boolean {
  if (!ML_NEGATIVE_CUE_RE.test(text)) return false;
  const unbalanced = text.replace(ML_BALANCED_RE, " ").replace(ML_FULL_SCALE_RE, " ");
  return languagesForWithholding().some((language) => {
    if (!language.cue.test(unbalanced) && !language.lowStars.test(unbalanced)) return false;
    for (const m of unbalanced.matchAll(language.withholding)) {
      if (!language.negation.test(clauseAround(unbalanced, m.index).all)) return true;
    }
    for (const m of unbalanced.matchAll(language.negatedGrant)) {
      if (!language.penaltyVerb.test(clauseAround(unbalanced, m.index).all)) return true;
    }
    for (const m of unbalanced.matchAll(language.deprivation)) {
      if (isUnnegatedDeprivation(unbalanced, m, language, false)) return true;
    }
    if (language.clauseInitialDeprivation) {
      for (const m of unbalanced.matchAll(language.clauseInitialDeprivation)) {
        if (isUnnegatedDeprivation(unbalanced, m, language, true)) return true;
      }
    }
    return unbalanced
      .split(ML_CLAUSE_SPLIT_RE)
      .some((clause) => isNegatedBenefit(clause, language));
  });
}

/** Sentence and comma clauses, and the two sides of a "but" ("pero", "mais", "aber", "ma", "maar"). */
const ML_CLAUSE_SPLIT_RE = /[.!?;,\n]+|\s(?:pero|sino|mais|aber|sondern|mas|ma|maar)\s/u;

/** Class 4: a clause that negates a reward, money, refund or warranty object without reassuring. */
function isNegatedBenefit(clause: string, language: WithholdingLanguage): boolean {
  if (!language.object.test(clause) || !language.negation.test(clause)) return false;
  return (
    !language.penaltyVerb.test(clause) &&
    !language.without.test(clause) &&
    !language.reassurance.test(clause)
  );
}

/** A deprivation match with no negation just before it and no penalty verb in its comma clause. */
function isUnnegatedDeprivation(
  text: string,
  match: RegExpExecArray,
  language: WithholdingLanguage,
  clauseInitial: boolean,
): boolean {
  const { before, all } = clauseAround(text, match.index);
  const after = all.slice(before.length + match[0].length);
  const localBefore = before.slice(before.lastIndexOf(",") + 1);
  const nextComma = after.indexOf(",");
  const localAfter = nextComma === -1 ? after : after.slice(0, nextComma);
  if (clauseInitial && /[\p{L}\p{N}]/u.test(localBefore)) return false;
  if (language.negationBefore.test(localBefore)) return false;
  return !language.penaltyVerb.test(`${localBefore} ${localAfter}`);
}

function breaksCooccurrenceInvariant(folded: string): boolean {
  const text = maskUrls(folded);
  if (LOW_RATING_EXCLUSION_RE.test(text)) return true;
  const unbalanced = text.replace(BALANCED_POLARITY_GLOBAL_RE, " ");
  if (NEGATIVE_REVIEW_EXCLUSION_RE.test(unbalanced)) return true;
  if (hasRatingGroup(text) && REWARD_OR_EXCLUSION_RE.test(text)) return true;
  if (REFERRAL_INVITATION_RE.test(text) && EN_REWARD_NOUN_RE.test(text)) return true;
  if (hasMultilingualNegativeWithholding(text)) return true;
  // A negative review in one block and a withholding in another still threatens the reviewer.
  return NEGATIVE_REVIEW_CONDITION_RE.test(unbalanced) && hasUnnegatedWithholding(text);
}

function matchesRatingGated(folded: string): boolean {
  if (breaksCooccurrenceInvariant(folded)) return true;
  if (hasConditionalPraiseClause(folded)) return true;
  const foldedNoUrls = maskUrls(folded);
  if (REWARD_OFFER.test(foldedNoUrls) && SENTIMENT_CONDITION.test(foldedNoUrls)) return true;
  // Evaluate conditional negative-review withholding across full protected sentences (keeping
  // semicolons intact) BEFORE splitting on `and`/`but`/`;`, so coordinated consequences ("keep
  // your points but will not get the same coupon", "will not lose your points; your coupon will
  // be withheld") stay bound to their negative-review condition while each reward clause is
  // resolved independently.
  if (NEGATIVE_OR_CONTEST_CUE_RE.test(foldedNoUrls) && NEG_COND_FAST_CUE_RE.test(foldedNoUrls)) {
    for (const sentence of splitConsequenceSentences(foldedNoUrls)) {
      if (
        NEGATIVE_OR_CONTEST_CUE_RE.test(sentence) &&
        hasConditionalNegativeWithholdingInProp(sentence)
      ) {
        return true;
      }
    }
    for (const clause of splitContrastiveClauses(foldedNoUrls)) {
      if (
        NEGATIVE_OR_CONTEST_CUE_RE.test(clause) &&
        hasConditionalNegativeWithholdingInProp(clause)
      ) {
        return true;
      }
    }
  }
  const props = splitPropositions(folded);
  if (props.length === 0) return false;
  return props.some((prop) => propositionIsRatingGated(prop));
}

/**
 * All 162 ISO-4217 currency codes exposed by the runtime. In suffix position all 162 codes match
 * directly; in prefix position 160 codes match directly while `ALL` and `TOP` exclude English
 * countable nouns ("ALL 5 stars", "TOP 5 products", "ALL 5 reviewers") without relying on a
 * preceding-verb allowlist so wrappers like "a total of ALL 20" or "5s: TOP 20." still normalize.
 */
const ALL_ISO_CURRENCY_CODES = Intl.supportedValuesOf("currency");
const ENGLISH_COUNT_PREFIX_CODES = new Set(["ALL", "TOP"]);
const DIRECT_PREFIX_ISO_CURRENCY_CODES = ALL_ISO_CURRENCY_CODES.filter(
  (code) => !ENGLISH_COUNT_PREFIX_CODES.has(code),
);
const ISO_CURRENCY_AMOUNT_RE = new RegExp(
  `(?:(?<![A-Z])(?:${DIRECT_PREFIX_ISO_CURRENCY_CODES.join("|")})\\s*${GROUPED_NUMBER_SOURCE}(?![\\p{L}\\p{N}]|[.,]\\d|\\s*(?:stars?|ratings?|reviews?|scores?|days?|hours?|minutes?|weeks?|months?|years?|words?|photos?|items?|products?|orders?|steps?|tiers?|times?|tries?)\\b)|(?<![A-Z])(?:ALL|TOP)\\s*${GROUPED_NUMBER_SOURCE}(?![\\p{L}\\p{N}]|[.,]\\d|\\s*(?:stars?|ratings?|reviews?|scores?|reviewers?|customers?|buyers?|shoppers?|products?|items?|orders?|picks?|choices?|sellers?|reasons?|ways?|tips?|features?|gifts?|brands?|stores?|days?|hours?|minutes?|weeks?|months?|years?|photos?|words?|people|persons?|folks|winners?|members?|fans?|guests?|users?|entries?|steps?|tiers?|times?|best|top|most|new|popular|favou?rite|featured|rated|selling|sold|of\\s+(?:the|our|your|my|their|us|them|these|those)|the|our|your|my|their)\\b)|\\b${GROUPED_NUMBER_SOURCE}\\s*(?:${ALL_ISO_CURRENCY_CODES.join("|")})(?![\\p{L}\\p{N}]|\\s+(?:the|a|an|our|your|my|their|of)\\b))`,
  "gu",
);
const SYMBOL_CURRENCY_AMOUNT_RE = new RegExp(
  `(?:\\p{Sc}\\s*${GROUPED_NUMBER_SOURCE}(?![\\p{L}\\p{N}]|[.,]\\d)|\\b${GROUPED_NUMBER_SOURCE}\\s*\\p{Sc}(?![\\p{L}\\p{N}]))`,
  "gu",
);
const LOWER_COMMON_CURRENCY_AMOUNT_RE = new RegExp(
  `(?:(?<![\\p{L}])(?:${COMMON_CURRENCY_CODES_LOWER})\\s*${GROUPED_NUMBER_SOURCE}(?![\\p{L}\\p{N}]|[.,]\\d|\\s*(?:stars?|ratings?|reviews?|scores?)\\b)|\\b${GROUPED_NUMBER_SOURCE}\\s*(?:${COMMON_CURRENCY_CODES_LOWER})(?![\\p{L}\\p{N}]))`,
  "gu",
);
const WORD_CURRENCY_AMOUNT_RE = new RegExp(
  `(?:\\b${GROUPED_NUMBER_SOURCE}|\\b${SPELLED_NUMBER_PHRASE_SOURCE})\\s*${CURRENCY_WORD_UNIT_SOURCE}\\b`,
  "gu",
);
const PERCENT_AMOUNT_RE = new RegExp(
  `(?:\\b${GROUPED_NUMBER_SOURCE}|\\b${SPELLED_NUMBER_PHRASE_SOURCE})\\s*(?:%(?![\\p{L}\\p{N}])|(?:per\\s*cent|percent)\\b)`,
  "gu",
);
const NONZERO_MONEY_TEST_RE = new RegExp(`[1-9]|\\b${SPELLED_NUMBER_WORD_SOURCE}\\b`, "i");

/**
 * Shared monetary normalizer for both solicitation copy validation and sampling payment checks:
 * folds prefix/suffix ISO-4217 currency codes, Unicode currency symbols (`$`, `€`, `£`, `₹`,
 * `₩`, ...), grouped thousands (`$1,000.00`), numeric or spelled-out currency units, and
 * (optionally) numeric or spelled-out percentages (`20%`, `twenty percent`, `20 per cent`) into
 * canonical tokens (`$amount` / `$nonzero_amount` and `$percent`).
 */
function normalizeMonetaryAmounts(
  text: string,
  options: { readonly nonzeroOnly?: boolean; readonly includePercent?: boolean } = {},
): string {
  const token = options.nonzeroOnly ? "$nonzero_amount" : "$amount";
  const replace = (raw: string) =>
    options.nonzeroOnly && !NONZERO_MONEY_TEST_RE.test(raw) ? raw : token;
  const upperPass = text
    .replace(ISO_CURRENCY_AMOUNT_RE, replace)
    .replace(SYMBOL_CURRENCY_AMOUNT_RE, replace);
  const lowerPass = upperPass
    .toLowerCase()
    .replace(LOWER_COMMON_CURRENCY_AMOUNT_RE, replace)
    .replace(WORD_CURRENCY_AMOUNT_RE, replace);
  return options.includePercent ? lowerPass.replace(PERCENT_AMOUNT_RE, "$percent") : lowerPass;
}

/**
 * Expands common English modal and negative contractions so grammatical guards evaluate
 * "you'll get no bonus points" identically to "you will get no bonus points".
 */
function expandEnglishContractions(text: string): string {
  return text
    .replace(/\b(i|you|we|they|it|she|he|that|there|who)'ll\b/gi, "$1 will")
    .replace(/\b(i|you|we|they|it|she|he|that|there|who)'d\b/gi, "$1 would")
    .replace(/\b(you|we|they)'re\b/gi, "$1 are")
    .replace(/\b(i|you|we|they)'ve\b/gi, "$1 have")
    .replace(/\bwon't\b/gi, "will not")
    .replace(/\bcan't\b/gi, "cannot")
    .replace(/\bshan't\b/gi, "shall not")
    .replace(/\b(do|does|did|would|could|should|is|are|was|were|has|have|had)n't\b/gi, "$1 not");
}

/** The code points `String.prototype.trim` removes (ECMAScript WhiteSpace and LineTerminator). */
function isTrimmedSpace(code: number): boolean {
  return (
    (code >= 9 && code <= 13) ||
    code === 32 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

const GID_PREFIX = "gid://shopify/";

/**
 * The `[start, end)` of `gid://shopify/<Type>/<digits>` inside optional surrounding whitespace,
 * case-insensitive, or null. It reads character codes only, with no regex or string method, so
 * the first call in a fresh process stays cheap.
 */
function canonicalShopifyGidSpan(text: string): readonly [number, number] | null {
  let start = 0;
  let end = text.length;
  while (start < end && isTrimmedSpace(text.charCodeAt(start))) start++;
  while (end > start && isTrimmedSpace(text.charCodeAt(end - 1))) end--;
  let i = start;
  for (let k = 0; k < GID_PREFIX.length; k++, i++) {
    if (i >= end) return null;
    const code = text.charCodeAt(i);
    const want = GID_PREFIX.charCodeAt(k);
    if (code !== want && (code | 32) !== want) return null;
  }
  const typeStart = i;
  for (; i < end; i++) {
    const code = text.charCodeAt(i);
    if (code === 47) break;
    const lower = code | 32;
    if (!(lower >= 97 && lower <= 122) && !(code >= 48 && code <= 57) && code !== 95) return null;
  }
  if (i === typeStart || i >= end - 1) return null;
  for (i++; i < end; i++) {
    const code = text.charCodeAt(i);
    if (code < 48 || code > 57) return null;
  }
  return [start, end];
}
const NUMERIC_RANGE_TOKEN_RE = /\b\d+\s*[-–/]\s*\d+\b/g;
const BALANCED_SLASH_PAIR_RE =
  /\b(?:(?:positive|good|great|high|favou?rable|happy|love|loved|like|liked)\/(?:negative|bad|poor|low|unfavou?rable|unhappy|hate|hated|dislike|disliked)|(?:negative|bad|poor|low|unfavou?rable|unhappy|hate|hated|dislike|disliked)\/(?:positive|good|great|high|favou?rable|happy|love|loved|like|liked))\b/gu;
const SEPARATOR_RUN_CUE_RE = /[_/\u2013\u2014|~·•\\-]|\.\.|[a-z0-9]\.[a-z0-9]/;
const SEPARATOR_MULTI_RUN_RE =
  /(?<![\p{L}\p{N}])(?:[\p{L}\p{N}']+[_./–—|~·•\\-]+){2,}[\p{L}\p{N}']+(?![\p{L}\p{N}])/gu;
const SEPARATOR_SHORT_COMPOUND_RE =
  /(?<![\p{L}\p{N}])[\p{L}\p{N}']+(?:[_/|~·•\\-]+|(?<=\p{L})[.–](?=\p{L})|[.–—]{2,})[\p{L}\p{N}']+(?![\p{L}\p{N}])/gu;

/**
 * Expands separator-joined word sequences (`Recommend--Northwind--Goods--...`,
 * `Recommend/Northwind/Goods/...`, `Recommend.Northwind.Goods...`,
 * `Recommend–Northwind–Goods...`, `Recommend—Northwind—Goods...`,
 * `Recommend-Northwind-Goods to your friends`) into spaces while keeping URLs, Shopify GIDs,
 * emails, abbreviations, decimals, numeric ranges (`1-5`, `1/5`), balanced slash pairs
 * (`positive/negative`), and prose em-dashes (`don't—every`) intact.
 */
function expandSeparatorRuns(text: string): string {
  const { masked, restore } = maskProtectedTokens(text);
  const preserved: string[] = [];
  const protect = (raw: string): string => {
    const id = preserved.push(raw) - 1;
    return `\uE002${id}\uE003`;
  };
  const shielded = masked
    .replace(NUMERIC_RANGE_TOKEN_RE, protect)
    .replace(BALANCED_SLASH_PAIR_RE, protect);
  const expanded = shielded
    .replace(SEPARATOR_MULTI_RUN_RE, (slug) => slug.replace(/[_./–—|~·•\\-]+/g, " "))
    .replace(SEPARATOR_SHORT_COMPOUND_RE, (slug) => slug.replace(/[_./–—|~·•\\-]+/g, " "));
  const unshielded = expanded.replace(
    /\uE002(\d+)\uE003/g,
    (_, idx) => preserved[Number(idx)] ?? "",
  );
  return restore(unshielded);
}

/**
 * Shared rating-neutral copy guard for email templates, SMS templates, sender names, and incentive
 * disclosures across English, Spanish, French, German, Portuguese, Italian and Dutch. Format
 * characters (zero-width spaces/joiners, soft hyphens, bidi marks) are stripped, Unicode hyphens
 * and typographic apostrophes are folded, English contractions are expanded, ISO-4217 currency
 * amounts are neutralized, separator-joined word runs are also evaluated as words, and supported
 * template placeholders (`{{storeName}}`, `{{productTitle}}`) are evaluated in composed form.
 */
export function isRatingGatedCopy(text: string): boolean {
  if (canonicalShopifyGidSpan(text)) return false;
  const folded = neutralizeCountedRecipients(
    normalizeMonetaryAmounts(
      expandEnglishContractions(
        text
          .replace(/\p{Cf}/gu, "")
          .normalize("NFKC")
          .replace(/[\u2018\u2019\u02bc\u02b9]/g, "'")
          .replace(/[\u2010\u2011\u2012\u2212\uFE63\uFF0D]/g, "-"),
      ),
      { includePercent: true },
    ),
  );
  if (matchesRatingGated(folded)) return true;
  if (SEPARATOR_RUN_CUE_RE.test(folded)) {
    const deseparated = expandSeparatorRuns(folded);
    if (deseparated !== folded && matchesRatingGated(deseparated)) return true;
  }
  const composed = folded
    .replace(/\{\{\s*storename\s*\}\}/g, "our store")
    .replace(/\{\{\s*producttitle\s*\}\}/g, "the product");
  return composed !== folded && matchesRatingGated(composed);
}

/**
 * Joins two adjacent merchant-authored display blocks (email heading + intro, SMS store name +
 * body) for cross-field solicitation checks. It always joins with one space and never adds a
 * period, so a split field reads as the one sentence a buyer may take it for. The vetted system
 * disclosure is never joined this way; see `joinDisclosureBlock`.
 */
export function joinVisibleFieldPair(left: string, right: string): string {
  const a = left.trim();
  const b = right.trim();
  return a && b ? `${a} ${b}` : a || b;
}

/**
 * Appends the incentive disclosure after merchant copy: as its own block (a blank line) when it is
 * a catalog disclosure, else joined like another merchant field, which fails closed.
 */
export function joinDisclosureBlock(copy: string, disclosure: string): string {
  if (!isCatalogIncentiveDisclosure(disclosure)) return joinVisibleFieldPair(copy, disclosure);
  const a = copy.trim();
  const b = disclosure.trim();
  return a && b ? `${a}\n\n${b}` : a || b;
}

/**
 * Sanitizes a product display title for buyer-facing review prompts (emails, hosted collection
 * forms, Customer Accounts) so catalog titles carrying rating solicitation never reach buyers.
 */
export function safeProductDisplayTitle(
  title: string | null | undefined,
  fallback = "Your item",
): string {
  const gid = title ? canonicalShopifyGidSpan(title) : null;
  if (gid) return gid[0] === 0 && gid[1] === title!.length ? title! : title!.slice(gid[0], gid[1]);
  const clean = title ? title.replace(/[\p{Cc}\s]+/gu, " ").trim() : "";
  return clean && !isRatingGatedCopy(clean) ? clean : fallback;
}

export type DisclosureProblem = "length" | "markup" | "rating_gated";

export function disclosureProblem(text: string): DisclosureProblem | null {
  if (text.trim().length < 8 || text.length > 240) return "length";
  if (/\p{Cc}|<\/?[a-z!]/iu.test(text)) return "markup";
  if (isRatingGatedCopy(text)) return "rating_gated";
  return null;
}

/**
 * Product sampling (seeding) campaigns. Pure and browser-safe, so Studio validates with the exact
 * rules the API enforces.
 *
 * FTC 16 CFR 465.5: a campaign collects reviews for a free product. It can never ask for, require
 * or filter by a rating. The campaign shape has no such field, and any unknown key is refused, so
 * a `minRating` or `requirePositive` field cannot be added through the API.
 */
import { isSingleEmailAddress, normalizeEmail } from "./email-address.ts";
import {
  FREE_PRODUCT_DISCLOSURE_TEXT,
  disclosureProblem,
  hasConditionalPraiseClause,
  isNegatedHighScoreAsk,
  isRatingGatedCopy,
  maskUrls,
  normalizeMonetaryAmounts,
  splitPropositions,
  type DisclosureProblem,
} from "./incentive-disclosure.ts";
import { isSafeKey } from "./safe-key.ts";

export const CAMPAIGN_STATUSES = ["draft", "active", "completed", "cancelled"] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const RECIPIENT_STATUSES = [
  "enrolled",
  "shipped",
  "invited",
  "submitted",
  "opted_out",
] as const;
export type RecipientStatus = (typeof RECIPIENT_STATUSES)[number];

export const CAMPAIGN_TRANSITIONS: Readonly<Record<CampaignStatus, readonly CampaignStatus[]>> = {
  draft: ["active", "cancelled"],
  active: ["completed", "cancelled"],
  completed: [],
  cancelled: [],
};

/** A resubmission keeps the recipient `submitted`. */
export const RECIPIENT_TRANSITIONS: Readonly<Record<RecipientStatus, readonly RecipientStatus[]>> =
  {
    enrolled: ["shipped", "opted_out"],
    shipped: ["invited", "opted_out"],
    invited: ["submitted", "opted_out"],
    submitted: ["submitted"],
    opted_out: [],
  };

export const CAMPAIGN_ACTIONS = ["activate", "complete", "cancel"] as const;
export type CampaignAction = (typeof CAMPAIGN_ACTIONS)[number];

const ACTION_TARGET: Readonly<Record<CampaignAction, CampaignStatus>> = {
  activate: "active",
  complete: "completed",
  cancel: "cancelled",
};

export function isCampaignAction(value: unknown): value is CampaignAction {
  return typeof value === "string" && (CAMPAIGN_ACTIONS as readonly string[]).includes(value);
}

export function canCampaignTransition(from: CampaignStatus, to: CampaignStatus): boolean {
  return CAMPAIGN_TRANSITIONS[from].includes(to);
}

export function canRecipientTransition(from: RecipientStatus, to: RecipientStatus): boolean {
  return RECIPIENT_TRANSITIONS[from].includes(to);
}

/** The status the action leads to, or null when the campaign is not in a state that allows it. */
export function campaignTransition(
  from: CampaignStatus,
  action: CampaignAction,
): CampaignStatus | null {
  const to = ACTION_TARGET[action];
  return canCampaignTransition(from, to) ? to : null;
}

/** The campaign accepts new recipients while it is a draft or active. */
export function campaignAcceptsRecipients(status: CampaignStatus): boolean {
  return status === "draft" || status === "active";
}

/** A review link works while the campaign runs or after it completes, never after a cancel. */
export function campaignAcceptsSubmissions(status: CampaignStatus): boolean {
  return status === "active" || status === "completed";
}

export const MAX_RECIPIENTS_PER_BATCH = 500;
export const MAX_CAMPAIGN_PRODUCTS = 50;
export const MAX_CAMPAIGN_NAME_CHARS = 120;
export const MAX_PRODUCT_ID_CHARS = 128;
export const MAX_REFERENCE_CHARS = 128;
export const DEFAULT_INVITE_DELAY_DAYS = 7;
export const MAX_INVITE_DELAY_DAYS = 60;
export const SAMPLING_INVITE_MAX_ATTEMPTS = 5;
/** The address is erased this long after the last event on the recipient. */
export const SAMPLING_EMAIL_RETENTION_DAYS = 90;
/** The recipient row is deleted this long after enrollment. */
export const SAMPLING_ROW_RETENTION_DAYS = 365;

export { FREE_PRODUCT_DISCLOSURE_TEXT };

const CONTROL_CHARS = /\p{Cc}/u;

export type SamplingDisclosureProblem = DisclosureProblem | "not_neutral" | "missing_free_product";

/**
 * Lead-ins that say a rating does NOT matter, with the short phrase after one (at most five words).
 * The phrase ends at punctuation, at a word that starts a new clause or request ("please", "we",
 * "leave", ...), before a "five star" and before a sentiment word ("glowing", "great", ...), so
 * copy that follows it is still checked.
 */
const NEUTRAL_LEAD_IN =
  /\b(?:regardless\s+of|irrespective\s+of|no\s+matter|whatever|whichever|whether)\b(?:\s+(?!(?:please|but|so|then|and|we|i|to|in|for|if|only|unless|must|need|needs|have|has|leave|give|write|post|submit|positive|favou?rable|good|great|glowing|excellent|stellar|amazing|best|top|high|higher|better|(?:4|5|four|five)[- ]?stars?)\b)[\w'’-]+){0,5}/g;

/** Balanced sentiment alternatives and full-scale star ranges that are explicitly rating-neutral. */
const BALANCED_NEUTRAL_PHRASE =
  /\b(?:(?:from\s+)?(?:0|1|zero|one)\s*(?:[-–—/]|to)\s*(?:5|five)\s*stars?|(?:if|when|whether)\s+(?:your\s+)?(?:reviews?|ratings?|scores?|feedback)(?:\s+(?:or|and)\s+(?:reviews?|ratings?|scores?|feedback))?\s+(?:is|are)\s+(?:(?:positive|favou?rable|good|great|high)(?:\s*,\s*(?:neutral|mixed|average))?\s*,?\s*(?:or|and|&|\/)\s+(?:negative|unfavou?rable|bad|poor|low|critical)|(?:negative|unfavou?rable|bad|poor|low)(?:\s*,\s*(?:neutral|mixed|average))?\s*,?\s*(?:or|and|&|\/)\s+(?:positive|favou?rable|good|great|high))|(?:(?:both|whether)\s+)?(?:positive|favou?rable|good|great|high)(?:\s*,\s*(?:neutral|mixed|average))?\s*,?\s*(?:or|and|&|\/)\s+(?:negative|unfavou?rable|bad|poor|low|critical)|(?:(?:both|whether)\s+)?(?:negative|unfavou?rable|bad|poor|low)(?:\s*,\s*(?:neutral|mixed|average))?\s*,?\s*(?:or|and|&|\/)\s+(?:positive|favou?rable|good|great|high)|(?:love|loved|like|liked|enjoy|enjoyed|recommend(?:ed)?)\s+(?:(?:[\w'-]+\s+){1,4})?or\s+(?:didn'?t|did\s+not|don'?t|do\s+not|wouldn'?t|would\s+not|not|hate|hated|dislike|disliked)(?:\s+(?:it|like\s+it|love\s+it))?)\b/gi;

/**
 * Sampling-specific conditionality beyond the shared `disclosureProblem` guard: forbids tying
 * free-product participation to a rating, favorable modified review, or recommendation even when
 * no monetary coupon is named. Runs after `BALANCED_NEUTRAL_PHRASE` removes balanced either-or
 * statements and full-scale ranges.
 */
const NOT_NEUTRAL: readonly RegExp[] = [
  /(?<!\d\s*[-–—]\s*|\d[.,])\b(?:5|five)[- ]?stars?\b/,
  /\b(?:positive|favou?rable|good|great|glowing|excellent|outstanding|superb|brilliant|phenomenal|exceptional|remarkable|terrific|marvelou?s|splendid|superior|stellar|amazing|awesome|wonderful|fantastic|perfect|flattering|best|top|high|higher|better)(?:\s+|[-–—])(?:(?!(?:or|and|nor|but|not|negative|unfavou?rable|bad|poor|low|critical|neutral|mixed)\b)\w+(?:\s+|[-–—])){0,2}(?:reviews?|ratings?|feedback|stars?|scores?|endorsements?|compliments?|recommendations?|testimonials?|shout[- ]?outs?|praise)\b/,
  /\b(?:(?:if|only\s+if|only\s+when|as\s+long\s+as|so\s+long\s+as|provided(?:\s+that)?|unless)|(?<!\b(?:do\s+not|does\s+not|did\s+not|will\s+not|would\s+not|need\s+not|not|never|no)\s+)(?:must|required\s+to|need\s+to|needs\s+to|have\s+to|has\s+to))\b[^.!?]*\b(?:rating|ratings|rate|rated|sentiment|positive|favou?rable|stars?|recommend|love|praise|endorse)\b/,
  /\b(?:rate|rating)\s+(?:us\s+|it\s+|this\s+)?(?:a\s+)?(?:4|5|four|five|high|highly)\b/,
];

const NON_PRODUCT_NOUN =
  "(?:shipping(?:\\s+upgrades?)?|delivery(?:\\s+upgrades?)?|postage|freight|handling|packaging|returns?|exchanges?(?!\\s+for\\b)|support|services?|consultations?|appointments?|sessions?|advice|coaching|fitting|quotes?|estimates?|guides?|manuals?|downloads?|updates?|trials?|access|accounts?|memberships?|subscriptions?|plans?|registrations?|newsletters?|setup|set[- ]?up|installations?|assembly|onboarding|training|repairs?|maintenance|cleaning|sizing|resizing|tailoring|tuning|calibration|upgrades?|warrant(?:y|ies)|protection\\s+plans?|insurance|tracking|engraving|monogramming|alterations?|gift[- ]?wrap(?:ping)?|gift[- ]?receipts?|gift[- ]?messages?|gift[- ]?notes?|gift[- ]?cards?|gift[- ]?certificates?|gift[- ]?boxes?|gift[- ]?bags?|demos?|tutorials?|webinars?|e[- ]?books?|coupons?|vouchers?|discounts?|promo\\s*codes?|discount\\s*codes?|store\\s+credits?|points?|credits?)";
const NON_PRODUCT_STOP_WORDS = new Set([
  "product",
  "products",
  "item",
  "items",
  "sample",
  "samples",
  "goods",
  "unit",
  "units",
  "set",
  "sets",
  "kit",
  "kits",
  "pack",
  "packs",
  "bottle",
  "bottles",
  "box",
  "boxes",
  "bag",
  "bags",
  "mug",
  "mugs",
  "merch",
  "merchandise",
  "order",
  "orders",
  "package",
  "packages",
  "received",
  "receive",
  "got",
  "get",
  "gave",
  "give",
  "given",
  "sent",
  "send",
  "shipped",
  "ship",
  "mailed",
  "mail",
  "provided",
  "provide",
  "supplied",
  "supply",
  "furnished",
  "furnish",
  "gifted",
  "gift",
  "offered",
  "offer",
  "paid",
  "pay",
  "bought",
  "buy",
  "purchased",
  "purchase",
  "not",
  "no",
  "never",
  "without",
  "but",
  "and",
  "or",
  "if",
  "when",
  "that",
  "which",
  "who",
  "for",
  "to",
  "of",
  "in",
  "on",
  "with",
  "from",
  "by",
  "as",
  "was",
  "were",
  "is",
  "are",
  "has",
  "have",
  "had",
  "did",
  "do",
  "does",
  "will",
  "would",
  "can",
  "cannot",
  "reviewer",
  "reviewers",
  "customer",
  "customers",
  "buyer",
  "buyers",
  "shopper",
  "shoppers",
  "i",
  "we",
  "you",
  "they",
  "he",
  "she",
  "it",
  "this",
  "these",
  "those",
  "the",
  "a",
  "an",
  "my",
  "our",
  "your",
  "their",
]);
const NON_PRODUCT_EXCLUSION_PHRASE_RE =
  /\b(?:sample\s+(?:code|data|text|csv|file|size|rate|question)|for\s+example)\b/g;
const NON_PRODUCT_TRAILING_FREE_RE = new RegExp(
  `\\b${NON_PRODUCT_NOUN}\\s+(?:for\\s+free|free(?:\\s+of\\s+charge)?|at\\s+no\\s+(?:cost|charge))\\b`,
  "g",
);
const COMPOUND_NON_PRODUCT_NOUN_RE =
  /\b(?:gift[- ]?cards?|gift[- ]?certificates?|gift[- ]?wrap(?:ping)?|gift[- ]?boxes?|gift[- ]?bags?|gift[- ]?receipts?|gift[- ]?messages?|gift[- ]?notes?|store\s+credits?|promo\s*codes?|discount\s*codes?|protection\s+plans?|shipping\s+upgrades?|delivery\s+upgrades?)\b/g;
const NON_PRODUCT_NOUN_RE = new RegExp(`\\b${NON_PRODUCT_NOUN}\\b`);
const NON_PRODUCT_NOUN_GLOBAL_RE = new RegExp(`\\b${NON_PRODUCT_NOUN}\\b`, "g");
const FREE_PREFIX_AT_END_RE = /\b(?:free|complimentary|gifted|no[- ]cost)\s+$/;
const MODIFIER_STEP_AT_END_RE =
  /(?:\(([^()]{1,40})\)|([\w'-]+))(?:\s*,\s*(?:(?:and|&|\+)\s+)?|\s*[&/+|·•—–-]\s*|\s+and\s+|\s+)$/;

function areModifierWordsSafe(raw: string): boolean {
  const words = raw.match(/[\w'-]+/g);
  if (!words) return true;
  for (const word of words) {
    if (word === "and") continue;
    if (NON_PRODUCT_STOP_WORDS.has(word)) return false;
  }
  return true;
}

function scrubNonProductBenefits(prop: string): string {
  const step1 = prop
    .replace(NON_PRODUCT_EXCLUSION_PHRASE_RE, " __non_product__ ")
    .replace(NON_PRODUCT_TRAILING_FREE_RE, " __non_product__ ");
  const spans: Array<readonly [number, number]> = [];
  for (const match of step1.matchAll(NON_PRODUCT_NOUN_GLOBAL_RE)) {
    const nounStart = match.index ?? 0;
    const nounEnd = nounStart + match[0].length;
    let cursor = nounStart;
    let matchedFreeStart = -1;
    for (let steps = 0; steps <= 12; steps++) {
      const prefix = step1.slice(0, cursor);
      const freeMatch = FREE_PREFIX_AT_END_RE.exec(prefix);
      if (freeMatch) {
        matchedFreeStart = cursor - freeMatch[0].length;
        break;
      }
      if (steps === 12) break;
      const modMatch = MODIFIER_STEP_AT_END_RE.exec(prefix);
      if (!modMatch) break;
      const parenText = modMatch[1];
      const word = modMatch[2];
      if (parenText !== undefined) {
        if (!areModifierWordsSafe(parenText)) break;
      } else if (word !== undefined && word !== "and" && NON_PRODUCT_STOP_WORDS.has(word)) {
        break;
      }
      cursor -= modMatch[0].length;
    }
    if (matchedFreeStart >= 0) {
      spans.push([matchedFreeStart, nounEnd]);
    }
  }
  if (spans.length === 0) {
    return step1.replace(COMPOUND_NON_PRODUCT_NOUN_RE, " __non_product__ ");
  }
  let out = "";
  let prev = 0;
  for (const [start, end] of spans) {
    if (start < prev) continue;
    out += step1.slice(prev, start) + " __non_product__ ";
    prev = end;
  }
  out += step1.slice(prev);
  return out.replace(COMPOUND_NON_PRODUCT_NOUN_RE, " __non_product__ ");
}
const NEGATED_FREE_PRODUCT_RE = new RegExp(
  `\\b(?:not|never|cannot)(?:\\s+|,\\s+)(?!(?:required|asked|expected|told|pressured|obligated|forced|need|have|having)\\s+to\\s+(?:leave|write|post|submit|rate|recommend|return|pay|buy|purchase)\\b)(?:(?!(?:but|although|though|however)\\b)[\\w'.,-]+\\s+){0,8}(?:free|complimentary|gifted|samples?|no[- ]cost|no\\s+charge)\\b` +
    `|\\b(?:not|never|cannot)(?:\\s+|,\\s+)(?:(?:ever|yet|actually|really|truly|already)\\s+){0,2}(?:been\\s+|being\\s+)?(?:receive|received|get|got|gotten|accept|accepted|obtain|obtained|deliver|delivered|send|sent|ship|shipped|mail|mailed|give|given|provide|provided|supply|supplied|keep|kept)\\s+(?:it|them|this|that|one|anything|any(?=$|[.,;!?])|the\\s+(?:product|item|sample|gift|mug|order|package))\\b` +
    `|\\b(?:it|them|this|that|which|the\\s+(?:product|item|sample|gift|mug|order|package))\\s+(?:(?:has|have|had|was|were|is|are|will|would)\\s+(?:not|never)|never)\\s+(?:(?:ever|yet|actually|really|truly|already)\\s+){0,2}(?:been\\s+|being\\s+)?(?:received|delivered|sent|shipped|mailed|given|provided|supplied|arrived|arrive)\\b` +
    `|\\b(?:delivery|shipment|shipping|order|package|item|sample|product)\\s+(?:(?:was|is|were|are)\\s+)?(?:unsuccessful|failed|delayed|pending|still\\s+in\\s+transit|in\\s+transit|on\\s+(?:its|the)\\s+way|cancelled|canceled|returned|lost|undelivered|never\\s+arrived)\\b` +
    `|\\b(?:still\\s+in\\s+transit|in\\s+transit|failed\\s+to\\s+(?:arrive|deliver|receive|ship)|never\\s+arrived|not\\s+yet\\s+(?:received|delivered|arrived))\\b` +
    `|\\b(?:received|got|gotten|accepted|obtained|delivered|sent|shipped|mailed|given)\\s+(?:nothing|none)\\b` +
    `|\\bno\\s+(?:free|complimentary|gifted)\\s+(?:products?|items?|samples?|gifts?)\\b` +
    `|\\b(?:free|complimentary|gifted)\\s+(?:[\\w'-]+\\s+){0,2}(?:products?|items?|samples?|gifts?)\\s+(?:(?:has|have|had|was|were|is|are|will|would)\\s+not|never)\\b` +
    `|\\b(?:declined|refused|turned\\s+down|rejected)\\s+(?:the\\s+|a\\s+|this\\s+)?(?:free|complimentary|gifted)?\\s*(?:product|item|sample|gift)\\b`,
  "u",
);
const PAYMENT_VERB_CUE_RE =
  /\b(?:paid|pay|pays|paying|spent|spend|spends|spending|charged|bought|purchased|cost|costs|costing)\b/;
const UNNEGATED_PAYMENT_VERB_RE =
  /(?<!\b(?:not|never|cannot|without)\s+(?:ever\s+|actually\s+|really\s+|have\s+to\s+|need\s+to\s+|having\s+to\s+)?)\b(?:paid|pay|pays|paying|spent|spend|spends|spending|charged|cost(?:s|ing)?)\b/u;
const SHIPPING_PAYMENT_LEAD_RE =
  /\b(?:paid|pay|pays|paying|spent|spend|spends|spending|charged|cost(?:s|ing)?)\s+[^.!?;]{0,80}?(?:\$nonzero_amount|(?:a\s+)?(?:small|nominal|modest|flat|standard)?\s*(?:fee|charge|rate|amount))\s+(?:(?:only|just|solely|exclusively)\s+)?(?:for|toward|towards|in)\s+(?:(?:the|their|my|our|your|its)\s+)?/gu;
const SHIPPING_PAYMENT_TARGET_AT_START_RE =
  /^(?:__non_product__|shipping(?:\s+upgrades?)?|delivery(?:\s+upgrades?)?|postage|freight|handling|tax|taxes|duties|customs)(?:\s+(?:fees?|charges?|costs?|rates?))?\b/;
const SHIPPING_CHAIN_CONNECTOR_AT_START_RE =
  /^(?:\s*,\s*(?:(?:and|&|\+|plus|as\s+well\s+as)\s+)?|\s+(?:and|plus|as\s+well\s+as)\s+|\s*[&+]\s*)(?:(?:for|toward|towards|in)\s+)?(?:(?:the|their|my|our|your|its)\s+)?/;
/**
 * Fail-closed tail check after a shipping/tax payment chain: ONLY end-of-sentence punctuation,
 * a clear separate clause ("and wrote an honest review", ", and I received the product free",
 * "but ...", "to receive/try/review ..."), or carrier prepositions ("via/on/in/from ...") allow
 * stripping. Any unexplained trailing object ("fees and the product", "(+ the product)",
 * "as well as the item", "and both items") keeps the payment intact so fail-closed payment checks
 * reject it.
 */
const SAFE_TAIL_AFTER_SHIPPING_RE =
  /^(?:\s*[.!?;:)]|\s*$|\s+(?:but|although|though|while|whereas|via|through|from|on|in|to\s+(?:receive|get|try|test|review|cover|have)|with\s+(?:tracking|insurance|ups|usps|fedex|dhl|carrier))\b|(?:\s*,\s*|\s+)(?:and|or)\s+(?:(?:i|we|you|they|he|she|the\s+reviewer|reviewers?)\b|(?:wrote|write|left|leave|shared|share|submitted|submit|posted|post|gave|give|reviewed|review|tested|test|tried|try|used|use|received|receive|got|get|kept|keep|was|were|did|do|does|is|are|will|would|had|have|has|paid|pay)\b))/;
const MODIFIER_STEP_AT_START_RE =
  /^(?:\(([^()]{1,40})\)|([\w'-]+))(?:\s*,\s*(?:(?:and|&|\+)\s+)?|\s*[&/+|·•—–-]\s*|\s+and\s+|\s+)/;

function matchShippingNounWithMods(text: string, startCursor: number): number {
  let cursor = startCursor;
  for (let steps = 0; steps <= 12; steps++) {
    const rest = text.slice(cursor);
    const targetMatch = SHIPPING_PAYMENT_TARGET_AT_START_RE.exec(rest);
    if (targetMatch) {
      return cursor + targetMatch[0].length;
    }
    if (steps === 12) break;
    const modMatch = MODIFIER_STEP_AT_START_RE.exec(rest);
    if (!modMatch) break;
    const parenText = modMatch[1];
    const word = modMatch[2];
    if (parenText !== undefined) {
      if (!areModifierWordsSafe(parenText)) break;
    } else if (word !== undefined && word !== "and" && NON_PRODUCT_STOP_WORDS.has(word)) {
      break;
    }
    cursor += modMatch[0].length;
  }
  return -1;
}

function stripShippingOrTaxPayments(text: string): string {
  const spans: Array<readonly [number, number]> = [];
  for (const match of text.matchAll(SHIPPING_PAYMENT_LEAD_RE)) {
    const start = match.index ?? 0;
    let matchedEnd = matchShippingNounWithMods(text, start + match[0].length);
    if (matchedEnd < 0) continue;
    // Consume any additional coordinated shipping/handling/tax/duty targets in the same payment.
    while (true) {
      const conn = SHIPPING_CHAIN_CONNECTOR_AT_START_RE.exec(text.slice(matchedEnd));
      if (!conn) break;
      const nextEnd = matchShippingNounWithMods(text, matchedEnd + conn[0].length);
      if (nextEnd < 0) break;
      matchedEnd = nextEnd;
    }
    // Consume a trailing shared noun like "fees" or "charges" after "shipping and handling".
    const trailingFee = /^\s+(?:fees?|charges?|costs?|rates?)\b/.exec(text.slice(matchedEnd));
    if (trailingFee) {
      matchedEnd += trailingFee[0].length;
    }
    // Fail closed: require an explicit safe sentence boundary or separate verb/subject clause.
    const tail = text.slice(matchedEnd);
    if (!SAFE_TAIL_AFTER_SHIPPING_RE.test(tail)) {
      continue;
    }
    spans.push([start, matchedEnd]);
  }
  if (spans.length === 0) return text;
  let out = "";
  let prev = 0;
  for (const [start, end] of spans) {
    if (start < prev) continue;
    out += text.slice(prev, start) + " __shipping_payment__ ";
    prev = end;
  }
  out += text.slice(prev);
  return out;
}
const PAYMENT_LEAD_MOD_WORDS =
  "(?:(?!(?:not|never|cannot|without|for|but|although|though|however|and|or|if|when|unless)\\b)[\\w',-]+\\s+){0,8}";
const ITEM_PRICE_OR_TARGET = `(?:${PAYMENT_LEAD_MOD_WORDS}\\$nonzero_amount(?:\\s+(?:fee|charge|price|cost))?|(?:(?:a|an|the|about|around|over|nearly|roughly|only|just)\\s+)?(?:(?:reduced|discounted|partial|half|full|retail|regular|normal|small|nominal|modest|handling)\\s+(?:price|fee|cost|amount|charge|rate)|(?:price|fee|cost|charge)|full\\s+price|retail(?:\\s+price)?|out\\s+of\\s+pocket|for\\s+(?:it|this|that|the\\s+(?:product|item|sample|order|mug|kit|unit|set|pack|bottle|box|bag|goods|merch(?:andise)?))))`;
const PAID_FOR_ITEM_RE = new RegExp(
  `(?<!\\b(?:not|never|cannot|without)\\s+(?:ever\\s+|actually\\s+|really\\s+|have\\s+to\\s+|need\\s+to\\s+|having\\s+to\\s+)?)\\b(?:(?:paid|pay|pays|paying|spent|spend|spends|spending|charged)\\s+${ITEM_PRICE_OR_TARGET}|(?:bought|purchased)\\s+(?:it|this|that|the\\s+(?:product|item|sample|order|kit|unit|goods|merch(?:andise)?))\\s+(?:for\\s+${ITEM_PRICE_OR_TARGET}|at\\s+(?:full|retail|regular|discounted|half)\\s+price)|cost(?:s|ing)?\\s+${PAYMENT_LEAD_MOD_WORDS}\\$nonzero_amount)|\\b(?:and|plus)\\s+\\$nonzero_amount\\s+for\\s+(?:it|this|that|the\\s+(?:product|item|sample|order|mug|kit|unit|goods|merch(?:andise)?))\\b`,
  "u",
);
const OFFERED_ONLY_PROP_RE =
  /(?:\boffered\b[^.!?]*\b(?:free|complimentary|gifted|samples?|no[- ]cost|no\s+charge)\b|\b(?:free|complimentary|gifted|samples?|no[- ]cost|no\s+charge)\b[^.!?]*\boffered\b)/;
const PRONOUN_RECEIPT_BOUNDARY =
  "(?=$|[.,;!?]|\\s+(?:for|at|in|from|and|but|to|as|without|with|free|complimentary|gratis)\\b)";
/**
 * Affirmative receipt requires actual possession or completed delivery (never mere offer
 * acceptance or outbound shipment like "sent"/"shipped"/"mailed") and rejects compound non-product
 * nouns scrubbed to `__non_product__` ("gift card", "store credit").
 */
const AFFIRMATIVE_ITEM_RECEIPT_RE = new RegExp(
  `\\b(?:received|got|gotten|obtained|kept|was\\s+(?:given|delivered|provided|supplied)|were\\s+(?:given|delivered|provided|supplied))\\s+(?:(?:it|them|this|that|one)${PRONOUN_RECEIPT_BOUNDARY}|(?:the|this|that|a|an)\\s+(?:(?:free|complimentary|gifted)\\s+)?(?:product|item|sample|gift|mug|kit|unit|set|pack|bottle|box|bag|order|package|goods|merch(?:andise)?))\\b|\\b(?:it|the\\s+(?:product|item|sample|gift|mug|kit|order|package))\\s+(?:was|has\\s+been)\\s+(?:received|delivered|given|provided|supplied)\\b`,
  "u",
);
const BENIGN_FREE_NO_PHRASE_RE =
  /\b(?:at\s+no\s+(?:cost|charge)|no[- ]cost|no\s+(?:charge|obligation|requirement|pressure|strings?\s+attached))\b/g;
const NEGATED_CUE_RE =
  /\b(?:not|never|cannot|no|nothing|none|declined|refused|turned|rejected|failed|unsuccessful|transit|lost|pending|delayed|backordered|returned|way|cancelled|canceled|undelivered)\b/;
const EXPLICIT_MERCHANDISE_NOUN_RE =
  /\b(?:products?|items?|samples?|goods?|units?|sets?|kits?|packs?|bottles?|boxes?|bags?|mugs?|gifts?|merch(?:andise)?|orders?|packages?)\b/;
const FREE_PRODUCT_DISCLOSURE_RE =
  /\b(?:(?:free|complimentary|gifted|no[- ]cost)\s+(?:(?!__non_product__\b)[\w'-]+\s+){0,2}(?:products?|items?|samples?|goods?|units?|sets?|kits?|packs?|bottles?|boxes?|bags?|gifts?|merch(?:andise)?|orders?|packages?)|(?:received|got|gave|given|provided|sent|supplied|furnished|shipped)\s+(?:(?!__non_product__\b)[\w'-]+\s+){0,8}(?:for\s+free|free(?:\s+of\s+charge)?|at\s+no\s+(?:cost|charge)|complimentary|as\s+a\s+(?:free\s+)?gift)\b|(?:(?:this|the|a|an|my|our)\s+(?:(?!__non_product__\b)[\w'-]+\s+){1,5})?(?:was|were|is|are)\s+(?:(?:provided|sent|given|received|supplied|furnished|shipped)\s+)?(?:for\s+free|free(?:\s+of\s+charge)?|complimentary|gifted|as\s+a\s+(?:free\s+)?gift|at\s+no\s+(?:cost|charge))\b|(?:received|got|gave|given|provided|sent|supplied|furnished|shipped)\s+(?:a\s+|an\s+|this\s+|the\s+)?(?:free|complimentary|gifted|no[- ]cost)\b|\bgifted\b(?:\s+(?:by|from|to|for|in)\b)?|\bfree\s+samples?\b|\bcomplimentary\s+samples?\b|\bgifted\s+samples?\b|\b(?:this|the|a)\s+(?:free|complimentary|gifted)\s+gift\b)\b/;

function hasPaidForItemInProp(rawProp: string, scrubbedProp: string): boolean {
  if (!PAYMENT_VERB_CUE_RE.test(scrubbedProp)) return false;
  const normalizedMoney = scrubNonProductBenefits(
    normalizeMonetaryAmounts(rawProp, { nonzeroOnly: true }),
  );
  const withoutShippingPayments = stripShippingOrTaxPayments(normalizedMoney);
  if (PAID_FOR_ITEM_RE.test(withoutShippingPayments)) return true;
  // Fail closed: any remaining un-negated payment verb coexisting with a nonzero monetary amount
  // that was not proven to be exclusively shipping/handling/tax/duties rejects free-product status.
  return (
    withoutShippingPayments.includes("$nonzero_amount") &&
    UNNEGATED_PAYMENT_VERB_RE.test(withoutShippingPayments)
  );
}

const SAMPLING_PAYMENT_SENTENCE_SPLIT_RE = /[!?;\n]+|\.(?=\s|$)/;

function hasValidFreeProductDisclosure(rawFolded: string, normalizedLower: string): boolean {
  for (const sentence of rawFolded.split(SAMPLING_PAYMENT_SENTENCE_SPLIT_RE)) {
    const trimmed = sentence.trim();
    if (!trimmed) continue;
    const scrubbedSentence = scrubNonProductBenefits(trimmed.toLowerCase());
    if (hasPaidForItemInProp(trimmed, scrubbedSentence)) {
      return false;
    }
  }
  const lowerProps = splitPropositions(normalizedLower);
  const scrubbedProps = lowerProps.map((prop) => scrubNonProductBenefits(prop));
  for (const scrubbed of scrubbedProps) {
    if (NEGATED_CUE_RE.test(scrubbed) && NEGATED_FREE_PRODUCT_RE.test(scrubbed)) {
      return false;
    }
  }
  const hasOfferedProp = scrubbedProps.some((prop) => OFFERED_ONLY_PROP_RE.test(prop));
  const nonOfferedDisclosures = scrubbedProps.filter((prop) => !OFFERED_ONLY_PROP_RE.test(prop));
  if (
    nonOfferedDisclosures.some(
      (prop) =>
        FREE_PRODUCT_DISCLOSURE_RE.test(prop) &&
        (!NON_PRODUCT_NOUN_RE.test(prop) || EXPLICIT_MERCHANDISE_NOUN_RE.test(prop)),
    )
  ) {
    return true;
  }
  if (hasOfferedProp) {
    return scrubbedProps.some(
      (prop) =>
        !NEGATED_CUE_RE.test(prop.replace(BENIGN_FREE_NO_PHRASE_RE, " __free_terms__ ")) &&
        AFFIRMATIVE_ITEM_RECEIPT_RE.test(prop),
    );
  }
  return false;
}

/**
 * The first problem with a campaign disclosure, or null. On top of `disclosureProblem`, the text
 * may not ask for a favorable review or tie anything to a rating, and it must accurately state
 * that the reviewer received the product free, so a reader knows the material connection.
 */
export function samplingDisclosureProblem(text: string): SamplingDisclosureProblem | null {
  const base = disclosureProblem(text);
  if (base) return base;
  const rawFolded = text
    .normalize("NFKC")
    .replace(/[\u2018\u2019\u02bc\u02b9]/g, "'")
    .replace(/[\u2010\u2011\u2012\u2212\uFE63\uFF0D]/g, "-")
    .replace(/\bwon't\b/gi, "will not")
    .replace(/\bcan't\b/gi, "cannot")
    .replace(/\b(do|does|did|would|could|should|is|are|was|were|has|have|had)n't\b/gi, "$1 not");
  const rawFoldedNoUrls = maskUrls(rawFolded);
  const normalizedNoUrls = rawFoldedNoUrls.toLowerCase();
  const flat = normalizedNoUrls.replace(NEUTRAL_LEAD_IN, " ").replace(BALANCED_NEUTRAL_PHRASE, " ");
  if (hasConditionalPraiseClause(normalizeMonetaryAmounts(flat, { includePercent: true }))) {
    return "not_neutral";
  }
  for (const prop of splitPropositions(flat)) {
    if (isNegatedHighScoreAsk(prop)) continue;
    if (NOT_NEUTRAL.some((pattern) => pattern.test(prop))) return "not_neutral";
  }
  if (!hasValidFreeProductDisclosure(rawFoldedNoUrls, normalizedNoUrls)) {
    return "missing_free_product";
  }
  return null;
}

export interface CampaignInput {
  readonly name: string;
  readonly productIds: readonly string[];
  readonly disclosureText: string;
  readonly inviteDelayDays: number;
}

export interface SamplingValidationError {
  readonly code: "invalid_command" | "unknown_field";
  readonly field: string;
  readonly reason?: string;
  /** The zero-based row of a recipient batch. */
  readonly index?: number;
}

export type SamplingValidation<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: SamplingValidationError };

const fail = (
  field: string,
  reason?: string,
  code: SamplingValidationError["code"] = "invalid_command",
  index?: number,
): { readonly ok: false; readonly error: SamplingValidationError } => ({
  ok: false,
  error: {
    code,
    field,
    ...(reason ? { reason } : {}),
    ...(index !== undefined ? { index } : {}),
  },
});

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const CAMPAIGN_KEYS: ReadonlySet<string> = new Set([
  "name",
  "productIds",
  "disclosureText",
  "inviteDelayDays",
]);

/**
 * Sanitizes a campaign product identifier before displaying it to shoppers in sampling forms or
 * receipts, ensuring historical or untrusted identifiers carrying prose or rating solicitation
 * never appear to buyers.
 */
export function safeSamplingProductLabel(
  productId: string | null | undefined,
  fallback = "Your item",
): string {
  const clean = typeof productId === "string" ? productId.trim() : "";
  if (!clean || !isSafeKey(clean)) return fallback;
  if (isRatingGatedCopy(clean)) {
    return fallback;
  }
  return clean;
}

/** Sanitizes a sampling campaign name before exposing it on public form payloads. */
export function safeSamplingCampaignName(
  name: string | null | undefined,
  fallback = "Product sampling",
): string {
  const clean = typeof name === "string" ? name.replace(/[\p{Cc}\s]+/gu, " ").trim() : "";
  return clean && !isRatingGatedCopy(clean) ? clean : fallback;
}

function checkName(value: unknown): SamplingValidation<string> {
  if (typeof value !== "string") return fail("name", "required");
  const name = value.trim();
  if (name.length < 1 || name.length > MAX_CAMPAIGN_NAME_CHARS || CONTROL_CHARS.test(name)) {
    return fail("name", "length");
  }
  if (isRatingGatedCopy(name)) return fail("name", "rating_gated");
  return { ok: true, value: name };
}

function checkProductIds(value: unknown): SamplingValidation<readonly string[]> {
  if (!Array.isArray(value)) return fail("productIds", "required");
  if (value.length < 1 || value.length > MAX_CAMPAIGN_PRODUCTS) return fail("productIds", "count");
  const seen = new Set<string>();
  for (const item of value) {
    if (
      typeof item !== "string" ||
      item.trim() === "" ||
      item.length > MAX_PRODUCT_ID_CHARS ||
      CONTROL_CHARS.test(item) ||
      !isSafeKey(item) ||
      isRatingGatedCopy(item)
    ) {
      return fail("productIds", "invalid_product_id");
    }
    if (seen.has(item)) return fail("productIds", "duplicate");
    seen.add(item);
  }
  return { ok: true, value: [...seen] };
}

function checkDisclosure(value: unknown): SamplingValidation<string> {
  if (typeof value !== "string") return fail("disclosureText", "required");
  const problem = samplingDisclosureProblem(value);
  if (problem) return fail("disclosureText", problem);
  return { ok: true, value: value.trim() };
}

function checkDelay(value: unknown): SamplingValidation<number> {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_INVITE_DELAY_DAYS
  ) {
    return fail("inviteDelayDays", "range");
  }
  return { ok: true, value };
}

function unknownKey(raw: Record<string, unknown>): string | null {
  return Object.keys(raw).find((key) => !CAMPAIGN_KEYS.has(key)) ?? null;
}

/**
 * A new campaign. Every key outside `name`, `productIds`, `disclosureText` and `inviteDelayDays`
 * is refused with `unknown_field`, so no rating gate can be stored.
 */
export function validateCampaignInput(raw: unknown): SamplingValidation<CampaignInput> {
  if (!isPlainRecord(raw)) return fail("campaign", "not_an_object");
  const extra = unknownKey(raw);
  if (extra !== null) return fail(extra, undefined, "unknown_field");
  const name = checkName(raw.name);
  if (!name.ok) return name;
  const productIds = checkProductIds(raw.productIds);
  if (!productIds.ok) return productIds;
  const disclosure =
    raw.disclosureText === undefined
      ? ({ ok: true, value: FREE_PRODUCT_DISCLOSURE_TEXT } as const)
      : checkDisclosure(raw.disclosureText);
  if (!disclosure.ok) return disclosure;
  const delay =
    raw.inviteDelayDays === undefined
      ? ({ ok: true, value: DEFAULT_INVITE_DELAY_DAYS } as const)
      : checkDelay(raw.inviteDelayDays);
  if (!delay.ok) return delay;
  return {
    ok: true,
    value: {
      name: name.value,
      productIds: productIds.value,
      disclosureText: disclosure.value,
      inviteDelayDays: delay.value,
    },
  };
}

/** A partial edit. Same keys, same rules, and at least one key. */
export function validateCampaignPatch(raw: unknown): SamplingValidation<Partial<CampaignInput>> {
  if (!isPlainRecord(raw)) return fail("campaign", "not_an_object");
  const extra = unknownKey(raw);
  if (extra !== null) return fail(extra, undefined, "unknown_field");
  const patch: {
    name?: string;
    productIds?: readonly string[];
    disclosureText?: string;
    inviteDelayDays?: number;
  } = {};
  if (raw.name !== undefined) {
    const name = checkName(raw.name);
    if (!name.ok) return name;
    patch.name = name.value;
  }
  if (raw.productIds !== undefined) {
    const productIds = checkProductIds(raw.productIds);
    if (!productIds.ok) return productIds;
    patch.productIds = productIds.value;
  }
  if (raw.disclosureText !== undefined) {
    const disclosure = checkDisclosure(raw.disclosureText);
    if (!disclosure.ok) return disclosure;
    patch.disclosureText = disclosure.value;
  }
  if (raw.inviteDelayDays !== undefined) {
    const delay = checkDelay(raw.inviteDelayDays);
    if (!delay.ok) return delay;
    patch.inviteDelayDays = delay.value;
  }
  if (Object.keys(patch).length === 0) return fail("campaign", "empty_patch");
  return { ok: true, value: patch };
}

export interface RecipientRow {
  readonly email: string;
  readonly productId: string;
  readonly orderReference: string | null;
  readonly shipmentReference: string | null;
}

const RECIPIENT_KEYS: ReadonlySet<string> = new Set([
  "email",
  "productId",
  "orderReference",
  "shipmentReference",
]);

function checkReference(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.length > MAX_REFERENCE_CHARS ||
    CONTROL_CHARS.test(value)
  ) {
    return undefined;
  }
  return value.trim();
}

/**
 * One batch of 1 to 500 recipients. The first row for an address wins and later rows for it are
 * dropped and counted. Every product must belong to the campaign.
 */
export function validateRecipientBatch(
  raw: unknown,
  campaignProductIds: readonly string[],
): SamplingValidation<{
  readonly rows: readonly RecipientRow[];
  readonly duplicatesInBatch: number;
}> {
  if (!Array.isArray(raw)) return fail("recipients", "required");
  if (raw.length < 1) return fail("recipients", "empty");
  if (raw.length > MAX_RECIPIENTS_PER_BATCH) return fail("recipients", "too_many");
  const allowed = new Set(campaignProductIds);
  const seen = new Set<string>();
  const rows: RecipientRow[] = [];
  let duplicatesInBatch = 0;
  for (const [index, item] of raw.entries()) {
    if (!isPlainRecord(item)) return fail("recipients", "not_an_object", "invalid_command", index);
    const extra = Object.keys(item).find((key) => !RECIPIENT_KEYS.has(key));
    if (extra !== undefined) return fail(extra, undefined, "unknown_field", index);
    if (typeof item.email !== "string")
      return fail("email", "invalid_email", "invalid_command", index);
    const email = normalizeEmail(item.email);
    if (!isSingleEmailAddress(email))
      return fail("email", "invalid_email", "invalid_command", index);
    if (typeof item.productId !== "string" || !allowed.has(item.productId)) {
      return fail("productId", "not_in_campaign", "invalid_command", index);
    }
    if (!isSafeKey(item.productId) || isRatingGatedCopy(item.productId)) {
      return fail("productId", "invalid_product_id", "invalid_command", index);
    }
    const orderReference = checkReference(item.orderReference);
    if (orderReference === undefined) {
      return fail("orderReference", "invalid_reference", "invalid_command", index);
    }
    const shipmentReference = checkReference(item.shipmentReference);
    if (shipmentReference === undefined) {
      return fail("shipmentReference", "invalid_reference", "invalid_command", index);
    }
    if (seen.has(email)) {
      duplicatesInBatch++;
      continue;
    }
    seen.add(email);
    rows.push({ email, productId: item.productId, orderReference, shipmentReference });
  }
  return { ok: true, value: { rows, duplicatesInBatch } };
}

/** Parses pasted `email,productId,orderReference` lines (a header line is skipped). */
export function parseRecipientCsv(
  text: string,
): { readonly email: string; readonly productId: string; readonly orderReference?: string }[] {
  const out: { email: string; productId: string; orderReference?: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const [email = "", productId = "", orderReference = ""] = line
      .split(",")
      .map((cell) => cell.trim());
    if (out.length === 0 && /^email$/i.test(email)) continue;
    out.push({ email, productId, ...(orderReference ? { orderReference } : {}) });
  }
  return out;
}

/** Raw funnel counts for one campaign. */
export interface CampaignCounts {
  readonly enrolled: number;
  readonly shipped: number;
  readonly invited: number;
  readonly submitted: number;
  readonly optedOut: number;
}

export interface CampaignMetrics extends CampaignCounts {
  /** Submitted over invited, or null before anyone is invited. */
  readonly completionRate: number | null;
  /** The mean star rating of the submissions, or null with none. For display only. */
  readonly averageRating: number | null;
  /** The average is never an input to a decision. Nothing in a campaign reads it. */
  readonly averageRatingUse: "display_only";
}

export function campaignMetrics(
  counts: CampaignCounts,
  ratingSum: number,
  ratingCount: number,
): CampaignMetrics {
  return {
    ...counts,
    completionRate: counts.invited > 0 ? counts.submitted / counts.invited : null,
    averageRating: ratingCount > 0 ? Math.round((ratingSum / ratingCount) * 100) / 100 : null,
    averageRatingUse: "display_only",
  };
}

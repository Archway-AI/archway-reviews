// FTC 16 CFR 465.7(a) merchant reply lint (DESIGN-reviews.md §5.1, §5.3).
// Applies equally to public and private replies. A hit requires explicit lead override.
import { foldForChecks } from "./text-fold.ts";

export type ReplyLintRule = "legal_threat" | "public_accusation" | "conditional_incentive";

export interface ReplyLintHit {
  readonly rule: ReplyLintRule;
  readonly match: string;
}

export interface ReplyLintResult {
  readonly clean: boolean;
  readonly hits: readonly ReplyLintHit[];
}

const MODIFY = String.raw`(?:remove|delete|change|update|edit|take\s+down|retract)`;
const STAR = String.raw`[\u2605\u2606\u2b50]`;
const RATING_SCALE = String.raw`\s?(?:\/|out\sof)\s?(?:5|five)`;
const RATING_STARS = String.raw`\s?(?:[-\u2012-\u2014\u2212]\s?)?stars?|\s?${STAR}`;
const RATING = String.raw`(?:(?:[1-5](?:\.[0-9]+)?|one|two|three|four|five)(?:${RATING_SCALE}(?:${RATING_STARS})?|${RATING_STARS})|${STAR}{1,5})`;
const FILLER = String.raw`(?:(?:${RATING}|[a-z0-9](?:[a-z0-9'-]*[a-z0-9])?)\s+){0,2}?`;

const RULES: readonly { readonly rule: ReplyLintRule; readonly re: RegExp }[] = [
  {
    rule: "legal_threat",
    re: /\b(lawsuit\w*|su(?:e|ing)\s+you|legal\s+action|attorney\w*|lawyer\w*|cease\s+and\s+desist|defamation|court\s+action|take\s+legal)/i,
  },
  {
    rule: "public_accusation",
    re: /\b(you\s+are\s+lying|this\s+is\s+a\s+lie|you'?re\s+a\s+liar|you\s+lied|liar\w*|fraudster\w*|scammer\w*|fake\s+review\w*|fabricat\w*\s+review\w*)/i,
  },
  {
    rule: "conditional_incentive",
    re: new RegExp(
      String.raw`\b(${MODIFY}\s+(?:your|the|this|that)\s+(?:review|rating)|(?:if|once|when|after)\s+you\s+${MODIFY}\s+(?:your|the|this|that|an?)\s+${FILLER}(?:reviews?|ratings?|stars?|feedback|scores?)|in\s+exchange\s+for\s+(?:a\s+)?(?:refund|coupon|discount|gift|credit|replacement))\b`,
      "i",
    ),
  },
];

const REVIEW_CHANGE = new RegExp(
  String.raw`\b${MODIFY}\w*\s+(?:to\s+)?(?:your|their|the|this|that|an?)\s+${FILLER}(?:review|rating)s?\b`,
  "i",
);
const REMEDY = /\b(?:refund|coupon|discount|gift|credit|replacement|voucher|cashback)s?\b/i;
const SEPARATOR_BETWEEN_LETTERS = /(?<=\p{L})[-._/\\]+(?=\p{L})/gu;
const SPACE_RUN = /\s+/g;

function readings(body: string): readonly string[] {
  const folded = foldForChecks(body).replace(SPACE_RUN, " ");
  return [
    folded.replace(SEPARATOR_BETWEEN_LETTERS, " "),
    folded.replace(SEPARATOR_BETWEEN_LETTERS, ""),
  ];
}

export function lintMerchantReply(body: string): ReplyLintResult {
  const hits: ReplyLintHit[] = [];
  const texts = readings(body);
  for (const { rule, re } of RULES) {
    const match = texts.map((text) => re.exec(text)?.[0]).find(Boolean);
    if (match) hits.push({ rule, match });
  }
  if (!hits.some((hit) => hit.rule === "conditional_incentive")) {
    for (const text of texts) {
      const change = REVIEW_CHANGE.exec(text)?.[0];
      const remedy = REMEDY.exec(text)?.[0];
      if (change && remedy) {
        hits.push({ rule: "conditional_incentive", match: `${change} … ${remedy}` });
        break;
      }
    }
  }
  return { clean: hits.length === 0, hits };
}

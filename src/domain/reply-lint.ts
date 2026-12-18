// FTC 16 CFR 465.7(a) merchant reply lint (DESIGN-reviews.md §5.1, §5.3).
// Applies equally to public and private replies. A hit requires explicit lead override.

export type ReplyLintRule = "legal_threat" | "public_accusation" | "conditional_incentive";

export interface ReplyLintHit {
  readonly rule: ReplyLintRule;
  readonly match: string;
}

export interface ReplyLintResult {
  readonly clean: boolean;
  readonly hits: readonly ReplyLintHit[];
}

const RULES: readonly { readonly rule: ReplyLintRule; readonly re: RegExp }[] = [
  {
    rule: "legal_threat",
    re: /\b(lawsuit|sue\s+you|legal\s+action|attorney|lawyer|cease\s+and\s+desist|defamation|court\s+action|take\s+legal)\b/i,
  },
  {
    rule: "public_accusation",
    re: /\b(you\s+are\s+lying|this\s+is\s+a\s+lie|you'?re\s+a\s+liar|liar|fraudster|scammer|fake\s+review|fabricated\s+review)\b/i,
  },
  {
    rule: "conditional_incentive",
    re: /\b((remove|delete|change|update|edit)\s+your\s+(review|rating)|if\s+you\s+(remove|delete|change|update)|in\s+exchange\s+for\s+(a\s+)?(refund|coupon|discount|gift|credit|replacement))\b/i,
  },
];

export function lintMerchantReply(body: string): ReplyLintResult {
  const normalized = body.normalize("NFKC").replace(/\p{Cf}/gu, "");
  const hits: ReplyLintHit[] = [];
  for (const { rule, re } of RULES) {
    const m = re.exec(normalized);
    if (m?.[0]) hits.push({ rule, match: m[0] });
  }
  return { clean: hits.length === 0, hits };
}

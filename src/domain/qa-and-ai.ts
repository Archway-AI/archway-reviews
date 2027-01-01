import { createHash } from "node:crypto";
import { isLead, type Actor } from "./actor.ts";
import { ReviewError } from "./errors.ts";
import { isRecord } from "./policy.ts";
import { lintMerchantReply } from "./reply-lint.ts";
import {
  REVIEW_ATTRIBUTE_LIMITS,
  redactEmailsLinear,
  safeText,
  validateReviewAttributes,
  type ReviewAttribute,
} from "./review-attributes.ts";
import { foldForChecks } from "./text-fold.ts";

export { REVIEW_ATTRIBUTE_LIMITS, safeText, validateReviewAttributes, type ReviewAttribute };

const HTML = /<\s*(?:\/?\s*[a-z]|!|\?)/i;
const BARE_DOMAIN_TLDS =
  "com|net|org|io|co|ai|shop|store|xyz|info|biz|me|us|uk|ca|de|fr|au|gg|ly|link|click|site|online|app|dev|example";
const LINK = new RegExp(
  [
    String.raw`https?:\/\/`,
    String.raw`www\.`,
    String.raw`\[[^\]\n]*\]\([^)\n]*\)`,
    String.raw`^\s*\[[^\]\n]+\]:\s*<?(?:[a-z][a-z0-9+.-]*:|\/|www\.|\S+\.[a-z]{2,}\b)`,
    String.raw`(?:^|[\s("'<])\/\/[a-z0-9]`,
    String.raw`\b(?:javascript|vbscript|mailto|tel|ftp):`,
    String.raw`\bdata:[a-z]+\/`,
    String.raw`\b[a-z0-9-]{2,}\.(?:${BARE_DOMAIN_TLDS})\b`,
  ].join("|"),
  "im",
);
const PHONE = /\p{Nd}(?:[\s().+/\p{Pd}\u2212]*\p{Nd}){6}/u;
const PHONE_GLOBAL = /\+?\p{Nd}(?:[\s().+/\p{Pd}\u2212]*\p{Nd}){6,}/gu;

/** NFKC without format characters or combining marks on non-letters, which split digit runs. */
function normalizeForRedaction(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/(?<![\p{L}\p{M}])\p{M}+/gu, "");
}

function invalid(reason: string): never {
  throw new ReviewError("invalid_content", { reason });
}

/** Strips emails and phone-like digit sequences before sending review text to an external AI model. */
export function redactPiiForAi(text: string): string {
  return redactEmailsLinear(normalizeForRedaction(text)).replace(PHONE_GLOBAL, "[redacted]");
}

export function validateQuestionBody(raw: unknown): string {
  return safeText(raw, 8, 1000);
}

/** `community` is a shopper answer imported from another app, with no verified purchase. */
export type AnswerAuthorKind = "merchant" | "verified_buyer" | "community";

export function validateAnswerBody(
  raw: unknown,
  authorKind: AnswerAuthorKind,
  actor: Actor,
  options?: { readonly leadOverride?: boolean },
): string {
  const body = safeText(raw, 2, 2000, true);
  if (authorKind === "verified_buyer" || authorKind === "community") {
    rejectMarkupLinksAndPhones(body, true);
    return body;
  }
  if (authorKind !== "merchant") invalid("invalid_author_kind");
  const lint = lintMerchantReply(body);
  if (!lint.clean && !(isLead(actor) && options?.leadOverride === true)) {
    throw new ReviewError("invalid_content", { reason: "reply_lint_blocked", hits: lint.hits });
  }
  return body;
}

export const MAX_SUMMARY_REVIEWS = 200;

export interface SummaryReview {
  readonly id: string;
  readonly revision: number;
  readonly rating: number;
  readonly title: string | null;
  readonly body: string | null;
}

/**
 * Identifies the set of published revisions a summary was written from. A revision's text never
 * changes while it is published, so the review ids and revision numbers are enough, and the store
 * can compute the same value without reading a review body (`publishedInputHash`).
 */
export function hashSummaryInputs(
  reviews: readonly Pick<SummaryReview, "id" | "revision">[],
): string {
  const canonical = reviews
    .map(({ id, revision }) => `${id}:${revision}`)
    .toSorted()
    .join(",");
  return createHash("sha256").update(canonical).digest("hex");
}

export interface SummaryOutput {
  readonly summaryText: string;
  readonly positiveThemes: readonly string[];
  readonly criticalThemes: readonly string[];
  readonly modelId: string;
}

/** What a provider returns. `topics` is unchecked model output, parsed by `parseModelTopics`. */
export interface SummaryModelOutput extends SummaryOutput {
  readonly topics?: unknown;
}

/** Model text shown to shoppers: trimmed, bounded, with no markup, links or phone numbers. */
export function aiText(
  raw: unknown,
  min: number,
  max: number,
  kind: "summary" | "draft" | "model" = "summary",
): string {
  const text = safeText(raw, min, max, kind === "draft");
  rejectMarkupLinksAndPhones(text, kind !== "model");
  return text;
}

function aiTextViolation(text: string, checkPhones: boolean): string | null {
  const normalized = foldForChecks(text);
  if (HTML.test(normalized)) return "html_not_allowed";
  if (LINK.test(normalized)) return "url_not_allowed";
  if (checkPhones && PHONE.test(normalized)) return "phone_not_allowed";
  return null;
}

function rejectMarkupLinksAndPhones(text: string, checkPhones: boolean): void {
  const reason = aiTextViolation(text, checkPhones);
  if (reason) invalid(reason);
}

/** A citation must be verbatim. Skip unsafe or obfuscated text rather than publishing an edited quote. */
export function isSafeAiExcerpt(text: string): boolean {
  return (
    !/[@<>\p{Cc}]/u.test(text) &&
    normalizeForRedaction(text) === text &&
    aiTextViolation(text, true) === null
  );
}

function validateThemes(raw: unknown, count: number): string[] {
  if (!Array.isArray(raw) || raw.length > 5) invalid("invalid_themes");
  if (count > 0 && raw.length === 0) invalid("missing_themes");
  return Array.from(raw, (theme: unknown) => aiText(theme, 2, 120));
}

/** Counts must come from the published corpus, never from the provider. */
export function validateBalancedAiSummary(
  output: unknown,
  distribution: {
    readonly sourceReviewCount: number;
    readonly criticalCount: number;
    readonly positiveCount: number;
  },
): SummaryOutput {
  const { sourceReviewCount, criticalCount, positiveCount } = distribution;
  if (
    ![sourceReviewCount, criticalCount, positiveCount].every(Number.isSafeInteger) ||
    sourceReviewCount < 3 ||
    criticalCount < 0 ||
    positiveCount < 0 ||
    criticalCount + positiveCount !== sourceReviewCount
  )
    invalid("invalid_distribution");
  if (!isRecord(output)) invalid("invalid_summary");
  const summary = {
    summaryText: aiText(output.summaryText, 20, 800),
    positiveThemes: validateThemes(output.positiveThemes, positiveCount),
    criticalThemes: validateThemes(output.criticalThemes, criticalCount),
    modelId: aiText(output.modelId, 1, 256, "model"),
  };
  const hits = [summary.summaryText, ...summary.positiveThemes, ...summary.criticalThemes].flatMap(
    (text) => lintMerchantReply(text).hits,
  );
  if (hits.length > 0)
    throw new ReviewError("invalid_content", { reason: "summary_lint_blocked", hits });
  return summary;
}

export function validateAiDraftReply(raw: unknown) {
  const draftBody = aiText(raw, 1, 5000, "draft");
  return { draftBody, lint: lintMerchantReply(draftBody), requiresHumanApproval: true as const };
}

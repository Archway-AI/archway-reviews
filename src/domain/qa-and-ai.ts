import { createHash } from "node:crypto";
import { isLead, type Actor } from "./actor.ts";
import { ReviewError } from "./errors.ts";
import { isRecord } from "./policy.ts";
import { lintMerchantReply } from "./reply-lint.ts";
import { foldForChecks } from "./text-fold.ts";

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

function isEmailToken(token: string): boolean {
  let pos = token.indexOf("@");
  while (pos !== -1) {
    const prevAt = pos > 0 ? token.lastIndexOf("@", pos - 1) : -1;
    const nextAt = token.indexOf("@", pos + 1);
    const localLen = pos - (prevAt + 1);
    const domainEnd = nextAt === -1 ? token.length : nextAt;
    const domain = token.slice(pos + 1, domainEnd);
    const dot = domain.indexOf(".", 1);
    if (localLen > 0 && dot > 0 && dot < domain.length - 1) return true;
    pos = nextAt;
  }
  return false;
}

function containsEmail(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text.charAt(i))) i++;
    const start = i;
    while (i < text.length && !/\s/.test(text.charAt(i))) i++;
    if (i > start && isEmailToken(text.slice(start, i))) return true;
  }
  return false;
}

function redactEmailsLinear(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const wsStart = i;
    while (i < text.length && /\s/.test(text.charAt(i))) i++;
    if (i > wsStart) out += text.slice(wsStart, i);
    const tokStart = i;
    while (i < text.length && !/\s/.test(text.charAt(i))) i++;
    if (i > tokStart) {
      const token = text.slice(tokStart, i);
      if (!isEmailToken(token)) {
        out += token;
      } else {
        const leading = /^[()[\]{}<>.,;:!?"'`]+/.exec(token)?.[0] ?? "";
        const trailing = /[()[\]{}<>.,;:!?"'`]+$/.exec(token.slice(leading.length))?.[0] ?? "";
        const core = token.slice(leading.length, token.length - trailing.length);
        out += isEmailToken(core) ? `${leading}[redacted]${trailing}` : "[redacted]";
      }
    }
  }
  return out;
}

function invalid(reason: string): never {
  throw new ReviewError("invalid_content", { reason });
}

export function safeText(raw: unknown, min: number, max: number, multiline = false): string {
  if (typeof raw !== "string" || /\p{Cc}/u.test(multiline ? raw.replace(/[\r\n]/g, "") : raw))
    invalid("invalid_text");
  const text = raw.trim();
  if (text.length < min || text.length > max) invalid("text_length");
  if (containsEmail(foldForChecks(text))) invalid("email_not_allowed");
  return text;
}

/** Strips emails and phone-like digit sequences before sending review text to an external AI model. */
export function redactPiiForAi(text: string): string {
  return redactEmailsLinear(normalizeForRedaction(text)).replace(PHONE_GLOBAL, "[redacted]");
}

export function validateQuestionBody(raw: unknown): string {
  return safeText(raw, 8, 1000);
}

export function validateAnswerBody(
  raw: unknown,
  authorKind: "merchant" | "verified_buyer",
  actor: Actor,
  options?: { readonly leadOverride?: boolean },
): string {
  const body = safeText(raw, 2, 2000, true);
  if (authorKind === "verified_buyer") {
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

export interface ReviewAttribute {
  readonly attributeKey: string;
  readonly attributeLabel: string;
  readonly valueText: string;
  readonly numericScale?: number;
}

export function validateReviewAttributes(attrs: unknown): ReviewAttribute[] {
  if (!Array.isArray(attrs) || attrs.length > 10) invalid("invalid_attributes");
  const seen = new Set<string>();
  return Array.from(attrs, (attr: unknown) => {
    if (!isRecord(attr)) invalid("invalid_attribute");
    const { attributeKey, numericScale } = attr;
    if (typeof attributeKey !== "string" || !/^[a-z][a-z0-9_]{0,39}$/.test(attributeKey)) {
      invalid("invalid_attribute_key");
    }
    if (seen.has(attributeKey)) invalid("duplicate_attribute_key");
    seen.add(attributeKey);
    if (
      numericScale !== undefined &&
      (typeof numericScale !== "number" ||
        !Number.isInteger(numericScale) ||
        numericScale < 1 ||
        numericScale > 5)
    ) {
      invalid("invalid_numeric_scale");
    }
    return {
      attributeKey,
      attributeLabel: safeText(attr.attributeLabel, 1, 60),
      valueText: safeText(attr.valueText, 1, 80),
      ...(numericScale === undefined ? {} : { numericScale }),
    };
  });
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

function aiText(
  raw: unknown,
  min: number,
  max: number,
  kind: "summary" | "draft" | "model" = "summary",
): string {
  const text = safeText(raw, min, max, kind === "draft");
  rejectMarkupLinksAndPhones(text, kind !== "model");
  return text;
}

function rejectMarkupLinksAndPhones(text: string, checkPhones: boolean): void {
  const normalized = foldForChecks(text);
  if (HTML.test(normalized)) invalid("html_not_allowed");
  if (LINK.test(normalized)) invalid("url_not_allowed");
  if (checkPhones && PHONE.test(normalized)) invalid("phone_not_allowed");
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

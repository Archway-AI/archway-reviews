import { ReviewError } from "./errors.ts";
import { isRecord } from "./policy.ts";
import { foldForChecks } from "./text-fold.ts";

export const REVIEW_ATTRIBUTE_LIMITS = {
  maxCount: 10,
  maxLabelLength: 60,
  maxValueLength: 80,
  keyPattern: /^[a-z][a-z0-9_]{0,39}$/,
} as const;

export function isEmailToken(token: string): boolean {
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

export function containsEmail(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text.charAt(i))) i++;
    const start = i;
    while (i < text.length && !/\s/.test(text.charAt(i))) i++;
    if (i > start && isEmailToken(text.slice(start, i))) return true;
  }
  return false;
}

export function redactEmailsLinear(text: string): string {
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

export interface ReviewAttribute {
  readonly attributeKey: string;
  readonly attributeLabel: string;
  readonly valueText: string;
  readonly numericScale?: number;
}

export function validateReviewAttributes(attrs: unknown): ReviewAttribute[] {
  if (!Array.isArray(attrs) || attrs.length > REVIEW_ATTRIBUTE_LIMITS.maxCount) {
    invalid("invalid_attributes");
  }
  const seen = new Set<string>();
  return Array.from(attrs, (attr: unknown) => {
    if (!isRecord(attr)) invalid("invalid_attribute");
    const { attributeKey, numericScale } = attr;
    if (
      typeof attributeKey !== "string" ||
      !REVIEW_ATTRIBUTE_LIMITS.keyPattern.test(attributeKey)
    ) {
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
      attributeLabel: safeText(attr.attributeLabel, 1, REVIEW_ATTRIBUTE_LIMITS.maxLabelLength),
      valueText: safeText(attr.valueText, 1, REVIEW_ATTRIBUTE_LIMITS.maxValueLength),
      ...(numericScale === undefined ? {} : { numericScale }),
    };
  });
}

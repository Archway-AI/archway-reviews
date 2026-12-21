import { createHash } from "node:crypto";
import { err, ok, type Result } from "./result.ts";

export const MAX_TITLE_CHARS = 200;
export const MAX_BODY_CHARS = 10_000;
export const MAX_AUTHOR_DISPLAY_NAME_CHARS = 100;

/** What a reviewer writes. A revision is this, kept whole. */
export interface ReviewContent {
  readonly title: string | null;
  readonly body: string;
  /** Integer 1 to 5, as submitted. */
  readonly rating: number;
}

export type ContentError =
  | "rating_out_of_range"
  | "body_required"
  | "body_too_long"
  | "title_too_long"
  | "invalid_characters";

export type AuthorDisplayNameError = "author_name_too_long" | "invalid_characters";

/** C0, DEL, C1 and the Unicode line and paragraph separators. Tab, LF and CR pass when `allowText`. */
export function hasControlChars(value: string, allowText = false): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (allowText && (code === 9 || code === 10 || code === 13)) continue;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

export const hasNul = (value: string): boolean => value.includes("\0");

/** Trimmed, 1 to 100 characters, no control characters; null when omitted or blank. */
export function parseAuthorDisplayName(
  input: string | null | undefined,
): Result<string | null, AuthorDisplayNameError> {
  if (input === null || input === undefined) return ok(null);
  if (hasControlChars(input)) return err("invalid_characters");
  const name = input.trim();
  if (name === "") return ok(null);
  if ([...name].length > MAX_AUTHOR_DISPLAY_NAME_CHARS) return err("author_name_too_long");
  return ok(name);
}

export function parseReviewContent(input: {
  title?: string | null | undefined;
  body: string;
  rating: number;
}): Result<ReviewContent, ContentError> {
  if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5) {
    return err("rating_out_of_range");
  }
  if (hasNul(input.body) || (input.title != null && hasNul(input.title))) {
    return err("invalid_characters");
  }
  const body = input.body.trim();
  if (body === "") return err("body_required");
  if (body.length > MAX_BODY_CHARS) return err("body_too_long");
  const title = input.title?.trim() || null;
  if (title !== null && title.length > MAX_TITLE_CHARS) return err("title_too_long");
  return ok({ title, body, rating: input.rating });
}

/** SHA-256 of the body in Unicode NFC, whitespace collapsed and trimmed (§7.2). */
export function bodyHash(body: string): string {
  const normalized = body.normalize("NFC").replace(/\s+/g, " ").trim();
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

/**
 * An id the public API may put in a header: a product or variant id, as hosts write them. A
 * newline ends a header and throws, a space splits a surrogate key in two, and a comma or a
 * semicolon splits other lists. Shopify numbers, GIDs and handles all fit.
 */
const SAFE_KEY = /^[A-Za-z0-9_:./-]{1,128}$/;
export const isSafeKey = (value: string): boolean => SAFE_KEY.test(value);

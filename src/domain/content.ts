import { createHash } from "node:crypto";
import { err, ok, type Result } from "./result.ts";

export const MAX_TITLE_CHARS = 200;
export const MAX_BODY_CHARS = 10_000;

/** What a reviewer writes. A revision is this, kept whole. */
export interface ReviewContent {
  readonly title: string | null;
  readonly body: string;
  /** Integer 1 to 5, as submitted. */
  readonly rating: number;
}

export type ContentError =
  "rating_out_of_range" | "body_required" | "body_too_long" | "title_too_long";

export function parseReviewContent(input: {
  title?: string | null | undefined;
  body: string;
  rating: number;
}): Result<ReviewContent, ContentError> {
  if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5) {
    return err("rating_out_of_range");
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

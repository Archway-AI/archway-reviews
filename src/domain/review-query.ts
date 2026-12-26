import { isSafeKey } from "./safe-key.ts";
import { isUuid } from "./uuid.ts";

/**
 * A shopper's query over published reviews. FTC 16 CFR 465: the default sort is `most_recent`,
 * and every filter here narrows only the list the shopper asked for. A rating summary is never
 * computed from a filtered list.
 */
export const REVIEW_SORTS = [
  "most_recent",
  "most_helpful",
  "highest_rating",
  "lowest_rating",
  "with_media",
] as const;
export type ReviewSort = (typeof REVIEW_SORTS)[number];

export const FEED_SCOPES = ["all", "product", "store"] as const;
export type FeedScope = (typeof FEED_SCOPES)[number];

export type StarRating = 1 | 2 | 3 | 4 | 5;

export interface ReviewFilters {
  readonly rating?: StarRating;
  readonly verifiedOnly: boolean;
  readonly withMedia: boolean;
  readonly variantId?: string;
  readonly attributes?: readonly { readonly key: string; readonly value: string }[];
  readonly attribute?: { readonly key: string; readonly value: string };
  /** Lowercase word prefixes. Every one must occur in the title or body. */
  readonly searchTerms?: readonly string[];
}

/**
 * The page position after the last row shown. `key` is that row's sort key, null for
 * `most_recent`, whose order is `submittedAt` then `id` alone.
 */
export interface ReviewCursor {
  readonly sort: ReviewSort;
  readonly key: number | null;
  readonly submittedAt: Date;
  readonly id: string;
}

/** A parsed query string. The cursor stays opaque here: it can only be read for its sort. */
export interface ReviewQuery {
  readonly sort: ReviewSort;
  readonly filters: ReviewFilters;
  readonly limit: number;
  readonly cursor?: string;
}

export const NO_FILTERS: ReviewFilters = { verifiedOnly: false, withMedia: false };

export const MAX_PAGE = 50;
export const DEFAULT_PAGE = 10;
export const MIN_SEARCH_LENGTH = 2;
export const MAX_SEARCH_LENGTH = 100;
export const MAX_SEARCH_TERMS = 8;
const MAX_ATTRIBUTE_PART = 128;
/** Every sort key is a count or a rating, so it fits PostgreSQL's `int`. */
const MAX_SORT_KEY = 2_147_483_647;

export class BadReviewQuery extends Error {
  readonly field: string;
  constructor(field: string) {
    super(`bad review query: ${field}`);
    this.field = field;
  }
}

export function isDefaultQuery(query: Pick<ReviewQuery, "sort" | "filters">): boolean {
  const { filters } = query;
  return (
    query.sort === "most_recent" &&
    filters.rating === undefined &&
    !filters.verifiedOnly &&
    !filters.withMedia &&
    filters.attribute === undefined &&
    filters.attributes === undefined &&
    filters.variantId === undefined &&
    filters.searchTerms === undefined
  );
}

/**
 * Splits a shopper's search into word prefixes. Only letters and digits survive, so a term can
 * never carry a `tsquery` operator.
 */
export function searchTerms(raw: string): readonly string[] {
  const terms = raw.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(terms)].slice(0, MAX_SEARCH_TERMS);
}

/** `searchTerms` as a `to_tsquery('simple', ...)` argument: every term, each as a prefix. */
export function toPrefixTsquery(terms: readonly string[]): string {
  return terms.map((term) => `${term}:*`).join(" & ");
}

export function encodeReviewCursor(cursor: ReviewCursor): string {
  const body =
    cursor.sort === "most_recent"
      ? { t: cursor.submittedAt.toISOString(), id: cursor.id }
      : { s: cursor.sort, k: cursor.key, t: cursor.submittedAt.toISOString(), id: cursor.id };
  return Buffer.from(JSON.stringify(body)).toString("base64url");
}

/**
 * Reads a cursor made by `encodeReviewCursor` for the same sort. A `most_recent` cursor has no
 * `s` or `k`, the shape every earlier page cursor had, so an old cursor still reads.
 */
export function decodeReviewCursor(raw: string, sort: ReviewSort): ReviewCursor {
  let parsed: { s?: unknown; k?: unknown; t?: unknown; id?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as typeof parsed;
  } catch {
    throw new BadReviewQuery("cursor");
  }
  if (parsed === null || typeof parsed !== "object") throw new BadReviewQuery("cursor");
  const cursorSort = parsed.s === undefined ? "most_recent" : parsed.s;
  if (cursorSort !== sort || typeof parsed.t !== "string" || typeof parsed.id !== "string") {
    throw new BadReviewQuery("cursor");
  }
  if (!isUuid(parsed.id)) throw new BadReviewQuery("cursor");
  const submittedAt = new Date(parsed.t);
  const year = submittedAt.getUTCFullYear();
  if (Number.isNaN(year) || year < 1 || year > 9999) throw new BadReviewQuery("cursor");
  if (sort === "most_recent") {
    if (parsed.k !== undefined) throw new BadReviewQuery("cursor");
    return { sort, key: null, submittedAt, id: parsed.id };
  }
  if (
    !Number.isInteger(parsed.k) ||
    (parsed.k as number) < 0 ||
    (parsed.k as number) > MAX_SORT_KEY
  ) {
    throw new BadReviewQuery("cursor");
  }
  return { sort, key: parsed.k as number, submittedAt, id: parsed.id };
}

function isOneOf<T extends string>(values: readonly T[], value: string): value is T {
  return (values as readonly string[]).includes(value);
}

/** An absent or empty parameter is null, so a widget may send `?rating=` for "any". */
function param(params: URLSearchParams, name: string): string | null {
  const value = params.get(name);
  return value === null || value === "" ? null : value;
}

function flag(params: URLSearchParams, name: string): boolean {
  const value = param(params, name);
  if (value === null || value === "false") return false;
  if (value === "true") return true;
  throw new BadReviewQuery(name);
}

/** Clamps a page size to 1..50. An absent or unreadable size is 10, as on every earlier page. */
export function pageLimit(requested: number | undefined): number {
  return Math.min(Math.max(requested || DEFAULT_PAGE, 1), MAX_PAGE);
}

function attributePart(value: string | null, field: string): string | null {
  if (value === null) return null;
  if (value.length > MAX_ATTRIBUTE_PART || value.includes("\0")) throw new BadReviewQuery(field);
  return value;
}

/** Parses the shopper's query string. Throws `BadReviewQuery` naming the first bad parameter. */
export function parseReviewQuery(params: URLSearchParams): ReviewQuery {
  const rawSort = param(params, "sort") ?? "most_recent";
  if (!isOneOf(REVIEW_SORTS, rawSort)) throw new BadReviewQuery("sort");
  const sort = rawSort;

  const rawRating = param(params, "rating");
  let rating: StarRating | undefined;
  if (rawRating !== null) {
    if (!/^[1-5]$/.test(rawRating)) throw new BadReviewQuery("rating");
    rating = Number(rawRating) as StarRating;
  }

  const variantId = param(params, "variantId");
  if ((variantId !== null && !isSafeKey(variantId)) || params.getAll("variantId").length > 1)
    throw new BadReviewQuery("variantId");
  const key = attributePart(param(params, "attributeKey"), "attributeKey");
  const value = attributePart(param(params, "attributeValue"), "attributeValue");
  if ((key === null) !== (value === null)) {
    throw new BadReviewQuery(key === null ? "attributeKey" : "attributeValue");
  }

  const attributes: { key: string; value: string }[] = [];
  const used = new Set(key ? [key] : []);
  for (const [name, raw] of params) {
    if (!name.startsWith("attribute.")) continue;
    const field = name.slice(10);
    if (
      !field ||
      !raw ||
      used.has(field) ||
      used.size >= 6 ||
      !attributePart(field, "attributeKey") ||
      !attributePart(raw, "attributeValue")
    )
      throw new BadReviewQuery("attribute");
    used.add(field);
    attributes.push({ key: field, value: raw });
  }
  const rawSearch = param(params, "q");
  let terms: readonly string[] | undefined;
  if (rawSearch !== null) {
    const trimmed = rawSearch.trim();
    if (trimmed.length < MIN_SEARCH_LENGTH || trimmed.length > MAX_SEARCH_LENGTH) {
      throw new BadReviewQuery("q");
    }
    terms = searchTerms(trimmed);
    if (terms.length === 0) throw new BadReviewQuery("q");
  }

  const filters: ReviewFilters = {
    ...(rating !== undefined ? { rating } : {}),
    ...(variantId ? { variantId } : {}),
    ...(attributes.length ? { attributes } : {}),
    verifiedOnly: flag(params, "verifiedOnly"),
    withMedia: flag(params, "withMedia"),
    ...(key !== null && value !== null ? { attribute: { key, value } } : {}),
    ...(terms !== undefined ? { searchTerms: terms } : {}),
  };
  const cursor = param(params, "cursor");
  return {
    sort,
    filters,
    limit: pageLimit(Number.parseInt(param(params, "limit") ?? "", 10)),
    ...(cursor !== null ? { cursor } : {}),
  };
}

export function parseFeedScope(params: URLSearchParams): FeedScope {
  const scope = param(params, "scope") ?? "all";
  if (!isOneOf(FEED_SCOPES, scope)) throw new BadReviewQuery("scope");
  return scope;
}

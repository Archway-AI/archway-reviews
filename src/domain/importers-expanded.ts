// CSV importers for the Loox, Junip, Klaviyo Reviews and REVIEWS.io exports. Each vendor maps its
// columns onto the shared `VendorFields` shape; row shaping, status mapping and the rating-blind
// drop rule (only unparseable rows are dropped) come from `import-key.ts`.
// A vendor "verified" flag becomes `vendorVerifiedClaim` only: the import service re-verifies it
// against host orders before any review shows as a verified buyer (EU Annex I 23b).
import {
  csvRecords,
  toNormalizedRow,
  type CsvRecordNormalizer,
  type ImportSource,
  type NormalizedImportRow,
  type VendorFields,
} from "./import-key.ts";

type CsvRecord = Readonly<Record<string, string>>;

interface VendorRow {
  readonly fields: VendorFields;
  readonly isStoreReview: boolean;
}

/** The first non-empty value among `keys` (headers are already trimmed and lower-cased). */
function pick(r: CsvRecord, ...keys: string[]): string {
  for (const key of keys) {
    const value = r[key];
    if (value) return value;
  }
  return "";
}

function urlsFromJson(text: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const urls: string[] = [];
  for (const item of parsed) {
    if (typeof item === "string") urls.push(item.trim());
    else if (item && typeof item === "object") {
      const { url, src } = item as { url?: unknown; src?: unknown };
      if (typeof url === "string") urls.push(url.trim());
      else if (typeof src === "string") urls.push(src.trim());
    }
  }
  return urls.filter((u) => u.length > 0);
}

/**
 * Media URLs from one or more columns. A column holds one URL, a list split by commas, semicolons,
 * pipes or whitespace (including newlines), or a JSON array of URLs or `{ url }` objects.
 */
function mediaUrls(r: CsvRecord, ...keys: string[]): string[] {
  const seen = new Set<string>();
  for (const key of keys) {
    const raw = (r[key] ?? "").trim();
    if (!raw) continue;
    const urls =
      (raw.startsWith("[") ? urlsFromJson(raw) : null) ??
      raw.split(/[\s,;|]+/).filter((u) => u.length > 0);
    for (const url of urls) seen.add(url);
  }
  return [...seen];
}

const STORE_REVIEW_TYPES = new Set(["store", "shop", "site", "company", "merchant"]);

function isStoreType(raw: string): boolean {
  return STORE_REVIEW_TYPES.has(raw.trim().toLowerCase());
}

function looxRow(r: CsvRecord): VendorRow {
  return {
    fields: {
      sourceId: pick(r, "id", "review_id"),
      productId: pick(r, "productid", "product_id"),
      productHandle: pick(r, "handle", "product_handle"),
      sku: pick(r, "sku"),
      rating: pick(r, "rating"),
      title: pick(r, "title"),
      body: pick(r, "review", "body"),
      authorName: pick(r, "nickname", "author", "full_name"),
      authorEmail: pick(r, "email"),
      submittedAt: pick(r, "date", "created_at"),
      verified: pick(r, "verified_purchase", "verified"),
      status: pick(r, "status"),
      replyBody: pick(r, "reply"),
      replyDate: pick(r, "reply_date"),
      mediaUrls: mediaUrls(r, "img", "photo_url", "photo_urls"),
    },
    isStoreReview: false,
  };
}

function junipRow(r: CsvRecord): VendorRow {
  return {
    fields: {
      sourceId: pick(r, "id"),
      productId: pick(r, "product_id"),
      productHandle: pick(r, "product_handle"),
      sku: pick(r, "sku"),
      rating: pick(r, "rating"),
      title: pick(r, "title"),
      body: pick(r, "body"),
      authorName: pick(r, "customer_name", "author_name"),
      authorEmail: pick(r, "customer_email", "author_email"),
      submittedAt: pick(r, "created_at"),
      verified: pick(r, "verified_buyer", "verified"),
      status: pick(r, "state", "status"),
      replyBody: pick(r, "reply", "merchant_reply"),
      replyDate: pick(r, "reply_created_at", "reply_date"),
      mediaUrls: mediaUrls(r, "photo_urls", "media_urls"),
    },
    isStoreReview: isStoreType(pick(r, "review_type", "type")),
  };
}

function klaviyoRow(r: CsvRecord): VendorRow {
  return {
    fields: {
      sourceId: pick(r, "id"),
      productId: pick(r, "product_id"),
      productHandle: pick(r, "product_handle"),
      sku: pick(r, "sku"),
      rating: pick(r, "rating"),
      title: pick(r, "title"),
      body: pick(r, "content", "body"),
      authorName: pick(r, "author"),
      authorEmail: pick(r, "email"),
      submittedAt: pick(r, "created_at"),
      verified: pick(r, "verified"),
      status: pick(r, "state", "status"),
      replyBody: pick(r, "public_reply", "reply"),
      replyDate: pick(r, "replied_at", "public_reply_created_at", "reply_date"),
      mediaUrls: mediaUrls(r, "image_urls", "images", "media_urls"),
    },
    isStoreReview: isStoreType(pick(r, "review_type")),
  };
}

function reviewsIoRow(r: CsvRecord): VendorRow {
  const productReviewId = pick(r, "id", "product_review_id");
  const storeReviewId = pick(r, "store_review_id");
  return {
    fields: {
      sourceId: productReviewId || storeReviewId,
      productId: pick(r, "product_id"),
      productHandle: pick(r, "product_handle"),
      sku: pick(r, "sku"),
      rating: pick(r, "rating"),
      title: pick(r, "title"),
      body: pick(r, "review", "comments", "body"),
      authorName: pick(r, "author", "reviewer_name", "name"),
      authorEmail: pick(r, "email", "reviewer_email"),
      submittedAt: pick(r, "date_created", "created_at", "date"),
      verified: pick(r, "verified_buyer", "verified"),
      status: pick(r, "status"),
      replyBody: pick(r, "reply", "company_reply"),
      replyDate: pick(r, "reply_date"),
      mediaUrls: mediaUrls(r, "images", "photo_urls"),
    },
    // A company-review export carries `store_review_id` and no product review ID.
    isStoreReview: isStoreType(pick(r, "review_type")) || (!productReviewId && !!storeReviewId),
  };
}

function recordNormalizer(
  source: ImportSource,
  toVendorRow: (r: CsvRecord) => VendorRow,
): CsvRecordNormalizer {
  return (record) => {
    const { fields, isStoreReview } = toVendorRow(record);
    return toNormalizedRow(source, fields, isStoreReview);
  };
}

export const normalizeLooxRecord = recordNormalizer("import_loox", looxRow);
export const normalizeJunipRecord = recordNormalizer("import_junip", junipRow);
export const normalizeKlaviyoRecord = recordNormalizer("import_klaviyo", klaviyoRow);
export const normalizeReviewsIoRecord = recordNormalizer("import_reviewsio", reviewsIoRow);

function* streamRows(
  source: ImportSource,
  toVendorRow: (r: CsvRecord) => VendorRow,
  csvText: string,
  chunkSize: number,
): Generator<NormalizedImportRow[]> {
  if (!Number.isInteger(chunkSize) || chunkSize < 1) {
    throw new RangeError(`chunkSize must be a positive integer, got ${chunkSize}`);
  }
  let chunk: NormalizedImportRow[] = [];
  for (const record of csvRecords(csvText)) {
    const { fields, isStoreReview } = toVendorRow(record);
    const row = toNormalizedRow(source, fields, isStoreReview);
    if (!row) continue;
    chunk.push(row);
    if (chunk.length >= chunkSize) {
      yield chunk;
      chunk = [];
    }
  }
  if (chunk.length > 0) yield chunk;
}

function parseRows(
  source: ImportSource,
  toVendorRow: (r: CsvRecord) => VendorRow,
  csvText: string,
): NormalizedImportRow[] {
  return [...streamRows(source, toVendorRow, csvText, Number.MAX_SAFE_INTEGER)].flat();
}

export const DEFAULT_IMPORT_CHUNK_SIZE = 500;

/** Loox export (`id`, `status`, `rating`, `email`, `img`, `nickname`, `review`, `productId`, ...). */
export function parseLooxCsv(csvText: string): NormalizedImportRow[] {
  return parseRows("import_loox", looxRow, csvText);
}

export function streamLooxCsv(
  csvText: string,
  chunkSize = DEFAULT_IMPORT_CHUNK_SIZE,
): Generator<NormalizedImportRow[]> {
  return streamRows("import_loox", looxRow, csvText, chunkSize);
}

/** Junip export (`state`, `customer_name`, `photo_urls`, `merchant_reply`, `review_type`, ...). */
export function parseJunipCsv(csvText: string): NormalizedImportRow[] {
  return parseRows("import_junip", junipRow, csvText);
}

export function streamJunipCsv(
  csvText: string,
  chunkSize = DEFAULT_IMPORT_CHUNK_SIZE,
): Generator<NormalizedImportRow[]> {
  return streamRows("import_junip", junipRow, csvText, chunkSize);
}

/** Klaviyo Reviews export (`content`, `author`, `images`, `public_reply`, `review_type`, ...). */
export function parseKlaviyoCsv(csvText: string): NormalizedImportRow[] {
  return parseRows("import_klaviyo", klaviyoRow, csvText);
}

export function streamKlaviyoCsv(
  csvText: string,
  chunkSize = DEFAULT_IMPORT_CHUNK_SIZE,
): Generator<NormalizedImportRow[]> {
  return streamRows("import_klaviyo", klaviyoRow, csvText, chunkSize);
}

/** REVIEWS.io product and company review exports (`comments`, `reviewer_name`, `company_reply`, ...). */
export function parseReviewsIoCsv(csvText: string): NormalizedImportRow[] {
  return parseRows("import_reviewsio", reviewsIoRow, csvText);
}

export function streamReviewsIoCsv(
  csvText: string,
  chunkSize = DEFAULT_IMPORT_CHUNK_SIZE,
): Generator<NormalizedImportRow[]> {
  return streamRows("import_reviewsio", reviewsIoRow, csvText, chunkSize);
}

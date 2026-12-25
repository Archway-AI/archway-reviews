import { normalizeLanguageTag } from "./locales.ts";
import { createHmac } from "node:crypto";
import { bodyHash } from "./content.ts";
import { ReviewError } from "./errors.ts";
import type { Keyring } from "./keyring.ts";
import { cleanProductName } from "./product-name.ts";

export const IMPORT_SOURCES = [
  "import_judgeme",
  "import_okendo",
  "import_trustpilot",
  "import_powerreviews",
  "import_yotpo",
  "import_loox",
  "import_junip",
  "import_klaviyo",
  "import_reviewsio",
  "shop_app",
] as const;
export type ImportSource = (typeof IMPORT_SOURCES)[number];

export interface NormalizedImportRow {
  readonly source: ImportSource;
  readonly sourceId: string | null;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
  readonly productHandle: string | null;
  readonly sku: string | null;
  /** The product's name, from exports that carry one. */
  readonly productName?: string | null;
  readonly title: string | null;
  readonly body: string;
  readonly rating: number;
  readonly submittedAt: Date;
  readonly authorName: string | null;
  readonly authorEmail: string | null;
  readonly sourceStatus: "published" | "hidden" | "pending" | "archived" | "rejected";
  readonly replyBody: string | null;
  readonly replyDate: Date | null;
  readonly replyIsPublic: boolean;
  readonly imageUrls: readonly string[];
  /** Kept as import claim ONLY — never displayed until host order re-verification (§7.2). */
  readonly vendorVerifiedClaim: boolean;
  /** The host's order id, in the form `customers/redact` names it, so the review can be erased by order. */
  readonly orderId?: string | null;
  /** ISO 639-1 language from the export, when it has one. The importer detects it otherwise. */
  readonly language?: string | null;
}

/** Export columns that carry a review's language or locale, checked in this order. */
const LANGUAGE_COLUMNS = ["language", "review_language", "locale", "lang", "language_code"];

/** Adds the record's language column, normalized, to a row. Any vendor export may carry one. */
export function withRecordLanguage(
  row: NormalizedImportRow | null,
  record: Readonly<Record<string, string>>,
): NormalizedImportRow | null {
  if (!row || row.language) return row;
  for (const column of LANGUAGE_COLUMNS) {
    const language = normalizeLanguageTag(record[column]);
    if (language) return { ...row, language };
  }
  return row;
}

/**
 * Okendo writes a Shopify product ID as `shopify-<digits>`. The shop asks for a product with the
 * digits alone, so that one form is stored without its prefix.
 */
export function okendoProductId(productId: string): string {
  return productId.replace(/^shopify-(?=\d{1,20}$)/, "");
}

/**
 * The product keys a stored `import_key` of this row may hold. Okendo reviews imported before
 * `okendoProductId` built theirs from the prefixed form.
 */
export function productMatchKeys(source: ImportSource, productMatchKey: string): string[] {
  return source === "import_okendo" && /^\d{1,20}$/.test(productMatchKey)
    ? [productMatchKey, `shopify-${productMatchKey}`]
    : [productMatchKey];
}

export type ImportRowChunkStream =
  Iterable<readonly NormalizedImportRow[]> | AsyncIterable<readonly NormalizedImportRow[]>;

export interface ImportKeyInput {
  readonly emailOrName: string;
  readonly productMatchKey: string;
  readonly submittedAt: Date;
  readonly body: string;
}

function utcDayOffset(date: Date, offsetDays: number): string {
  const shifted = new Date(date.getTime() + offsetDays * 86_400_000);
  return shifted.toISOString().slice(0, 10);
}

/**
 * Derived vendor-agnostic `import_key` per DESIGN-reviews.md §7.2:
 * HMAC-SHA256(perTenantImportKey, normalizedEmailOrName | productMatchKey | utcDay | bodySha256).
 */
export function deriveImportKey(
  keyring: Keyring,
  tenantId: string,
  input: ImportKeyInput,
  options: {
    readonly keyId?: string;
    readonly dayOffset?: number;
    readonly bodySha256?: string;
  } = {},
): { readonly importKey: string; readonly keyId: string } {
  const keyId = options.keyId ?? keyring.currentKeyId(tenantId);
  const key = keyring.tenantKey(tenantId, keyId, "import_key");
  const normalizedActor = input.emailOrName.trim().toLowerCase();
  const day = utcDayOffset(input.submittedAt, options.dayOffset ?? 0);
  const hash = options.bodySha256 ?? bodyHash(input.body);
  const payload = `${normalizedActor}\0${input.productMatchKey}\0${day}\0${hash}`;
  const importKey = createHmac("sha256", key).update(payload, "utf8").digest("hex");
  return { importKey, keyId };
}

/**
 * Returns derived import keys across `[day - 1, day, day + 1]` and all retained key IDs so
 * neighbouring UTC day discrepancies between CSV and API match as one review (§7.2).
 */
export function importKeyWindow(
  keyring: Keyring,
  tenantId: string,
  input: ImportKeyInput,
  retainedKeyIds?: readonly string[],
  options: { readonly bodySha256?: string } = {},
): string[] {
  const keyIds =
    retainedKeyIds && retainedKeyIds.length > 0
      ? [...new Set(retainedKeyIds)]
      : [keyring.currentKeyId(tenantId)];
  const normalizedActor = input.emailOrName.trim().toLowerCase();
  const hash = options.bodySha256 ?? bodyHash(input.body);
  const days = [
    utcDayOffset(input.submittedAt, -1),
    utcDayOffset(input.submittedAt, 0),
    utcDayOffset(input.submittedAt, 1),
  ];
  const out: string[] = [];
  for (const keyId of keyIds) {
    const key = keyring.tenantKey(tenantId, keyId, "import_key");
    for (const day of days) {
      const payload = `${normalizedActor}\0${input.productMatchKey}\0${day}\0${hash}`;
      out.push(createHmac("sha256", key).update(payload, "utf8").digest("hex"));
    }
  }
  return out;
}

const MAX_CSV_COLUMNS = 256;
const MAX_CSV_FIELD_CHARS = 128 * 1024;
const MAX_CSV_ROW_BYTES = 1_048_576;
const DEFAULT_CSV_TOTAL_BYTES = 16 * 1024 * 1024;

/** `Review Status` and `review_status` name the same column. */
export function csvColumn(header: string): string {
  return header.trim().toLowerCase().replaceAll(" ", "_");
}

/**
 * Minimal RFC 4180 CSV reader handling quoted fields, embedded commas and newlines, escaped `""`
 * and a UTF-8 BOM. Yields one record per data row, keyed by trimmed, lower-cased header, so
 * callers can shape and chunk rows without holding every parsed record at once.
 */
export function* csvRecords(
  csvText: string,
  options: { readonly maxTotalBytes?: number } = {},
): Generator<Record<string, string>> {
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_CSV_TOTAL_BYTES;
  if (Buffer.byteLength(csvText, "utf8") > maxTotalBytes) {
    throw new ReviewError("invalid_content", { reason: "csv_total_too_large" });
  }
  let headers: string[] | null = null;
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let rowBytes = 0;

  function countRowBytes(byteCount: number): void {
    rowBytes += byteCount;
    if (rowBytes > MAX_CSV_ROW_BYTES) {
      throw new ReviewError("invalid_content", { reason: "csv_row_too_large" });
    }
  }

  function* flush(): Generator<Record<string, string>> {
    row.push(field);
    const cells = row;
    row = [];
    field = "";
    rowBytes = 0;
    if (!cells.some((cell) => cell.trim() !== "")) return;
    if (!headers) {
      if (cells.length > MAX_CSV_COLUMNS) {
        throw new ReviewError("invalid_content", { reason: "csv_too_many_columns" });
      }
      headers = cells.map(csvColumn);
      return;
    }
    const rec: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      rec[headers[c]!] = (cells[c] ?? "").trim();
    }
    yield rec;
  }

  for (let i = csvText.charCodeAt(0) === 0xfeff ? 1 : 0; i < csvText.length; i++) {
    const ch = csvText[i]!;
    const code = csvText.charCodeAt(i);
    const rowEnd = !inQuotes && (ch === "\r" || ch === "\n");
    if (!rowEnd) {
      countRowBytes(code < 0x80 ? 1 : code < 0x800 || (code >= 0xd800 && code <= 0xdfff) ? 2 : 3);
    }
    if (inQuotes) {
      if (ch === '"') {
        if (csvText[i + 1] === '"') {
          field += '"';
          countRowBytes(1);
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      if (field.length > MAX_CSV_FIELD_CHARS) {
        throw new ReviewError("invalid_content", { reason: "csv_field_too_large" });
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      if (row.length >= MAX_CSV_COLUMNS) {
        throw new ReviewError("invalid_content", { reason: "csv_too_many_columns" });
      }
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && csvText[i + 1] === "\n") i++;
      yield* flush();
    } else {
      field += ch;
      if (field.length > MAX_CSV_FIELD_CHARS) {
        throw new ReviewError("invalid_content", { reason: "csv_field_too_large" });
      }
    }
  }
  yield* flush();
}

/** Every data row of a CSV export, keyed by `csvColumn`. */
export function parseCsv(csvText: string): Record<string, string>[] {
  return [...csvRecords(csvText)];
}

function parseDateSafe(raw: string | undefined): Date {
  if (!raw) return new Date(0);
  const parsed = new Date(raw.replace(" UTC", "Z"));
  return Number.isNaN(parsed.getTime()) ? new Date(0) : parsed;
}

function parseUrls(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,;]+/)
    .map((u) => u.trim())
    .filter((u) => u.length > 0);
}

/** The first of these columns with a value; undefined when the export has none of them. */
export function columnValue(
  record: Readonly<Record<string, string | undefined>>,
  ...columns: readonly string[]
): string | undefined {
  const present = columns.filter((column) => Object.hasOwn(record, column));
  return present.length === 0 ? undefined : (present.map((c) => record[c]).find(Boolean) ?? "");
}

/** The status of a row. If an export has two status columns, the one that holds it back counts. */
export function statusValue(
  record: Readonly<Record<string, string | undefined>>,
  ...columns: readonly string[]
): string | undefined {
  const heldBack = columns.find(
    (column) => record[column] && normalizeStatus(record[column]) !== "published",
  );
  return heldBack ? record[heldBack] : columnValue(record, ...columns);
}

const HIDDEN_STATUSES = new Set(["hidden", "spam", "flagged", "unpublished", "deleted", "removed"]);

/**
 * An export without a status column holds published reviews. An empty status or one we do not know
 * waits for moderation, because a published row goes live without it.
 */
function normalizeStatus(raw: string | undefined): NormalizedImportRow["sourceStatus"] {
  if (raw === undefined) return "published";
  const s = raw.trim().toLowerCase();
  if (["published", "featured", "ok", "approved", "active"].includes(s)) return "published";
  if (s === "archived") return "archived";
  if (s === "rejected" || s === "declined") return "rejected";
  if (HIDDEN_STATUSES.has(s)) return "hidden";
  return "pending";
}

function clampRating(raw: string | undefined): number {
  const n = Number.parseInt(raw ?? "0", 10);
  return Number.isInteger(n) && n >= 1 && n <= 5 ? n : 0;
}

/** One CSV record, keyed by `csvColumn`, to a row; null drops the record. */
export type CsvRecordNormalizer = (
  record: Readonly<Record<string, string>>,
) => NormalizedImportRow | null;

export const normalizeJudgemeRecord: CsvRecordNormalizer = (r) => {
  const body = r.body ?? "";
  const rating = clampRating(r.rating);
  if (!body || rating === 0) return null;
  const productId = r.product_id || null;
  const productHandle = r.product_handle || null;
  const isStore = !productId && !productHandle;
  return {
    source: "import_judgeme",
    sourceId: r.id || null,
    subjectKind: isStore ? "store" : "product",
    productId,
    productHandle,
    sku: null,
    title: r.title || null,
    body,
    rating,
    submittedAt: parseDateSafe(r.review_date || r.date),
    authorName: r.reviewer_name || r.name || null,
    authorEmail: r.reviewer_email || r.email || null,
    sourceStatus: normalizeStatus(statusValue(r, "status", "curated")),
    replyBody: r.reply || null,
    replyDate: r.reply_date ? parseDateSafe(r.reply_date) : null,
    replyIsPublic: true,
    imageUrls: parseUrls(r.picture_urls || r.images),
    vendorVerifiedClaim: (r.verified ?? "").toLowerCase() === "verified-buyer",
  };
};

export function parseJudgemeCsv(csvText: string): NormalizedImportRow[] {
  return parseCsv(csvText).map(normalizeJudgemeRecord).filter(isRow);
}

export const normalizeOkendoRecord: CsvRecordNormalizer = (r) => {
  const body = r.body ?? "";
  const rating = clampRating(r.rating);
  if (!body || rating === 0) return null;
  const handle = r.handle || null;
  const productId = okendoProductId(r.productid || r.product_id || "") || null;
  const sku = r.sku || null;
  const isStore = handle?.toLowerCase() === "site_review" || (!handle && !productId && !sku);
  return {
    source: "import_okendo",
    sourceId: r.reviewid || r.id || null,
    subjectKind: isStore ? "store" : "product",
    productId: isStore ? null : productId,
    productHandle: isStore ? null : handle,
    sku: isStore ? null : sku,
    productName: isStore ? null : cleanProductName(r.productname || r.product_name),
    title: r.title || null,
    body,
    rating,
    submittedAt: parseDateSafe(r.datecreated || r.date_created),
    authorName: r.name || null,
    authorEmail: r.email || null,
    sourceStatus: normalizeStatus(columnValue(r, "status")),
    replyBody: r.reply || null,
    replyDate:
      r.replydatecreated || r.replydate ? parseDateSafe(r.replydatecreated || r.replydate) : null,
    replyIsPublic: isPublicReply(columnValue(r, "replyispublic", "reply_is_public")),
    imageUrls: parseUrls(r.imageurls || r.image_urls),
    vendorVerifiedClaim: (r.isverifiedbuyer ?? "").toLowerCase() === "true",
  };
};

export function parseOkendoCsv(csvText: string): NormalizedImportRow[] {
  return parseCsv(csvText).map(normalizeOkendoRecord).filter(isRow);
}

export const normalizeTrustpilotRecord: CsvRecordNormalizer = (r) => {
  const body = r.body || r.text || "";
  const rating = clampRating(r.rating || r.stars);
  if (!body || rating === 0) return null;
  const sku = r.sku || null;
  const productHandle = r.product_handle || r.handle || null;
  const productId = r.product_id || null;
  const isStore = !sku && !productHandle && !productId;
  return {
    source: "import_trustpilot",
    sourceId: r.review_id || r.id || null,
    subjectKind: isStore ? "store" : "product",
    productId,
    productHandle,
    sku,
    title: r.title || null,
    body,
    rating,
    submittedAt: parseDateSafe(r.created_at || r.date),
    authorName: r.consumer_name || r.name || null,
    authorEmail: r.consumer_email || r.email || null,
    sourceStatus: normalizeStatus(columnValue(r, "status")),
    replyBody: r.reply || r.company_reply || null,
    replyDate: r.reply_date ? parseDateSafe(r.reply_date) : null,
    replyIsPublic: true,
    imageUrls: parseUrls(r.image_urls),
    vendorVerifiedClaim: (r.is_verified ?? "").toLowerCase() === "true",
  };
};

export function parseTrustpilotCsv(csvText: string): NormalizedImportRow[] {
  return parseCsv(csvText).map(normalizeTrustpilotRecord).filter(isRow);
}

function isTruthy(raw: string | undefined): boolean {
  const s = (raw ?? "").trim().toLowerCase();
  return ["true", "t", "yes", "y", "1", "verified"].includes(s);
}

/** Without such a column every reply was public. An unclear value keeps the reply off the site. */
function isPublicReply(raw: string | undefined): boolean {
  return raw === undefined || isTruthy(raw) || raw.trim().toLowerCase() === "public";
}

export interface VendorFields {
  readonly sourceId: string;
  readonly productId: string;
  readonly productHandle: string;
  readonly sku: string;
  readonly rating: string;
  readonly title: string;
  readonly body: string;
  readonly authorName: string;
  readonly authorEmail: string;
  readonly submittedAt: string;
  readonly verified: string;
  /** Undefined when the export has no status column. */
  readonly status: string | undefined;
  readonly replyBody: string;
  readonly replyDate: string;
  readonly mediaUrls: readonly string[];
}

/** Shared shaping for vendor rows. Low-star rows are kept: only unparseable rows are dropped. */
export function toNormalizedRow(
  source: ImportSource,
  f: VendorFields,
  isStoreReview: boolean,
): NormalizedImportRow | null {
  const rating = clampRating(f.rating);
  if (!f.body || rating === 0) return null;
  const isStore = isStoreReview || (!f.productId && !f.productHandle && !f.sku);
  return {
    source,
    sourceId: f.sourceId || null,
    subjectKind: isStore ? "store" : "product",
    productId: isStore ? null : f.productId || null,
    productHandle: isStore ? null : f.productHandle || null,
    sku: isStore ? null : f.sku || null,
    title: f.title || null,
    body: f.body,
    rating,
    submittedAt: parseDateSafe(f.submittedAt),
    authorName: f.authorName || null,
    authorEmail: f.authorEmail || null,
    sourceStatus: normalizeStatus(f.status),
    replyBody: f.replyBody || null,
    replyDate: f.replyDate ? parseDateSafe(f.replyDate) : null,
    replyIsPublic: true,
    imageUrls: f.mediaUrls,
    vendorVerifiedClaim: isTruthy(f.verified),
  };
}

function isRow(row: NormalizedImportRow | null): row is NormalizedImportRow {
  return row !== null;
}

/** PowerReviews CSV export (`review_id`, `page_id`, `headline`, `comments`, `nickname`, ...). */
export const normalizePowerReviewsRecord: CsvRecordNormalizer = (r) =>
  toNormalizedRow(
    "import_powerreviews",
    {
      sourceId: r.review_id || r.pr_review_id || "",
      productId: r.page_id || r.merchant_product_id || r.product_id || "",
      productHandle: r.product_handle || "",
      sku: r.sku || r.upc || "",
      rating: r.rating ?? "",
      title: r.headline || r.title || "",
      body: r.comments || r.body || "",
      authorName: r.nickname || r.author_name || "",
      authorEmail: r.email || "",
      submittedAt: r.created_date || r.created_at || "",
      verified: r.is_verified_buyer || r.verified_buyer || "",
      status: columnValue(r, "status"),
      replyBody: r.merchant_response || "",
      replyDate: r.merchant_response_date || "",
      mediaUrls: parseUrls(r.media_urls),
    },
    false,
  );

export function parsePowerReviewsCsv(csvText: string): NormalizedImportRow[] {
  return parseCsv(csvText).map(normalizePowerReviewsRecord).filter(isRow);
}

/** Yotpo marks site (store) reviews with this product ID in its exports. */
const YOTPO_SITE_REVIEWS_PRODUCT_ID = "yotpo_site_reviews";

/**
 * Yotpo CSV export. Yotpo documents headers such as `Review Score` and `Reviewer Display Name`;
 * older exports have `review_score` and `display_name`.
 */
export const normalizeYotpoRecord: CsvRecordNormalizer = (r) => {
  const productId = r.product_id || "";
  const published = columnValue(r, "published");
  const reviewStatus = statusValue(r, "review_status", "status");
  const statusDecides =
    !published || (!!reviewStatus && normalizeStatus(reviewStatus) !== "published");
  const status = statusDecides
    ? (reviewStatus ?? published)
    : isTruthy(published)
      ? "published"
      : "hidden";
  const row = toNormalizedRow(
    "import_yotpo",
    {
      sourceId: r.review_id || "",
      productId,
      productHandle: r.product_handle || "",
      sku: r.product_sku || r.sku || "",
      rating: r.review_score || r.rating || "",
      title: r.review_title || r.title || "",
      body: r.review_content || r.body || "",
      authorName: r.reviewer_display_name || r.display_name || r.author_name || "",
      authorEmail: r.reviewer_email || r.email || "",
      submittedAt: r.review_creation_date || r.date || r.created_at || "",
      verified: r.verified_buyer || String(/^verified[ _]buyer$/i.test(r.reviewer_type ?? "")),
      status,
      replyBody: r.comment_content || "",
      replyDate: r.comment_date || r.comment_created_at || "",
      mediaUrls: parseUrls(r.published_image_url || r.published_image_urls),
    },
    productId.toLowerCase() === YOTPO_SITE_REVIEWS_PRODUCT_ID ||
      /^site[ _]review$/i.test(r.review_type ?? ""),
  );
  return row && { ...row, replyIsPublic: isPublicReply(columnValue(r, "comment_public")) };
};

export function parseYotpoCsv(csvText: string): NormalizedImportRow[] {
  return parseCsv(csvText).map(normalizeYotpoRecord).filter(isRow);
}

interface XmlElement {
  readonly name: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: XmlElement[];
  text: string;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function xmlInvalid(reason: string): ReviewError {
  return new ReviewError("invalid_content", { reason });
}

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&([^;&\s]{1,32});/g, (whole, ref: string) => {
    if (ref.startsWith("#")) {
      const hex = ref[1] === "x" || ref[1] === "X";
      const digits = ref.slice(hex ? 2 : 1);
      if (!(hex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/).test(digits)) {
        throw xmlInvalid("xml_bad_char_ref");
      }
      const code = Number.parseInt(digits, hex ? 16 : 10);
      const allowed =
        code === 0x9 ||
        code === 0xa ||
        code === 0xd ||
        (code >= 0x20 && code <= 0xd7ff) ||
        (code >= 0xe000 && code <= 0xfffd) ||
        (code >= 0x10000 && code <= 0x10ffff);
      if (!allowed) throw xmlInvalid("xml_bad_char_ref");
      return String.fromCodePoint(code);
    }
    const named = Object.hasOwn(NAMED_ENTITIES, ref) ? NAMED_ENTITIES[ref] : undefined;
    if (typeof named !== "string") throw xmlInvalid(`xml_unknown_entity:${whole}`);
    return named;
  });
}

const MAX_XML_CHARS = 12 * 1024 * 1024;
const MAX_XML_DEPTH = 32;
const MAX_XML_ELEMENTS = 100_000;
const MAX_XML_ATTRS_PER_TAG = 32;
const MAX_XML_TEXT_CHARS = 64 * 1024;

function isXmlNameStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isXmlNameChar(code: number): boolean {
  return (
    isXmlNameStart(code) || (code >= 48 && code <= 57) || code === 45 || code === 46 || code === 58
  );
}

function parseXmlAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = Object.create(null);
  let i = 0;
  let count = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && raw.charCodeAt(i) <= 32) i++;
    if (i >= len) break;
    if (!isXmlNameStart(raw.charCodeAt(i))) {
      while (i < len && raw.charCodeAt(i) > 32) i++;
      continue;
    }
    const nameStart = i;
    i++;
    while (i < len && isXmlNameChar(raw.charCodeAt(i))) i++;
    const name = raw.slice(nameStart, i).toLowerCase();
    while (i < len && raw.charCodeAt(i) <= 32) i++;
    if (i >= len || raw[i] !== "=") continue;
    i++;
    while (i < len && raw.charCodeAt(i) <= 32) i++;
    if (i >= len) break;
    const quote = raw[i];
    if (quote !== '"' && quote !== "'") continue;
    i++;
    const valStart = i;
    const valEnd = raw.indexOf(quote, valStart);
    if (valEnd === -1) throw xmlInvalid("xml_unterminated_attr");
    if (++count > MAX_XML_ATTRS_PER_TAG) throw xmlInvalid("xml_too_many_attrs");
    attrs[name] = decodeXmlEntities(raw.slice(valStart, valEnd));
    i = valEnd + 1;
  }
  return attrs;
}

function findTagEnd(xmlText: string, lt: number): number {
  let quote: string | null = null;
  for (let j = lt + 1; j < xmlText.length; j++) {
    const ch = xmlText[j];
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return j;
    }
  }
  return -1;
}

function appendBoundedText(el: XmlElement, chunk: string): void {
  if (!chunk) return;
  if (el.text.length + chunk.length > MAX_XML_TEXT_CHARS) {
    throw xmlInvalid("xml_text_too_large");
  }
  el.text += chunk;
}

const XML_CONTAINER_TAGS = new Set(["#document", "reviews", "review", "media"]);

function appendXmlText(stack: readonly XmlElement[], top: XmlElement, chunk: string): void {
  appendBoundedText(top, chunk);
  const container = stack.findLastIndex((el) => XML_CONTAINER_TAGS.has(el.name));
  const field = stack[container + 1];
  if (field && field !== top) appendBoundedText(field, chunk);
}

function parseXmlDocument(xmlText: string): XmlElement {
  if (xmlText.length > MAX_XML_CHARS) {
    throw xmlInvalid("xml_too_large");
  }
  if (/<!DOCTYPE/i.test(xmlText) || /<!ENTITY/i.test(xmlText)) {
    throw xmlInvalid("xml_dtd_forbidden");
  }
  const root: XmlElement = { name: "#document", attrs: {}, children: [], text: "" };
  const stack: XmlElement[] = [root];
  let elementCount = 0;
  let i = 0;
  while (i < xmlText.length) {
    const lt = xmlText.indexOf("<", i);
    const top = stack[stack.length - 1]!;
    if (lt === -1) {
      if (!XML_CONTAINER_TAGS.has(top.name)) {
        appendXmlText(stack, top, decodeXmlEntities(xmlText.slice(i)));
      }
      break;
    }
    if (lt > i && !XML_CONTAINER_TAGS.has(top.name)) {
      appendXmlText(stack, top, decodeXmlEntities(xmlText.slice(i, lt)));
    }

    if (xmlText.startsWith("<![CDATA[", lt)) {
      const end = xmlText.indexOf("]]>", lt + 9);
      if (end === -1) throw xmlInvalid("xml_unterminated_cdata");
      if (!XML_CONTAINER_TAGS.has(top.name)) {
        appendXmlText(stack, top, xmlText.slice(lt + 9, end));
      }
      i = end + 3;
    } else if (xmlText.startsWith("<!--", lt)) {
      const end = xmlText.indexOf("-->", lt + 4);
      if (end === -1) throw xmlInvalid("xml_unterminated_comment");
      i = end + 3;
    } else if (xmlText.startsWith("<?", lt)) {
      const end = xmlText.indexOf("?>", lt + 2);
      if (end === -1) throw xmlInvalid("xml_unterminated_pi");
      i = end + 2;
    } else if (xmlText.startsWith("<!", lt)) {
      throw xmlInvalid("xml_declaration_forbidden");
    } else {
      const gt = findTagEnd(xmlText, lt);
      if (gt === -1) throw xmlInvalid("xml_unterminated_tag");
      const inner = xmlText.slice(lt + 1, gt);
      if (inner.startsWith("/")) {
        const name = inner.slice(1).trim().toLowerCase();
        if (stack.length < 2 || top.name !== name) throw xmlInvalid("xml_mismatched_tag");
        stack.pop();
      } else {
        const selfClosing = inner.endsWith("/");
        const body = selfClosing ? inner.slice(0, -1) : inner;
        const nameMatch = /^([A-Za-z_][\w.:-]*)/.exec(body);
        if (!nameMatch) throw xmlInvalid("xml_bad_tag");
        if (++elementCount > MAX_XML_ELEMENTS) throw xmlInvalid("xml_too_many_elements");
        const el: XmlElement = {
          name: nameMatch[1]!.toLowerCase(),
          attrs: parseXmlAttrs(body.slice(nameMatch[1]!.length)),
          children: [],
          text: "",
        };
        top.children.push(el);
        if (!selfClosing) {
          if (stack.length > MAX_XML_DEPTH) throw xmlInvalid("xml_depth_exceeded");
          stack.push(el);
        }
      }
      i = gt + 1;
    }
  }
  if (stack.length !== 1) throw xmlInvalid("xml_unclosed_tag");
  return root;
}

function* xmlDescendants(root: XmlElement, name: string): Generator<XmlElement> {
  const stack: XmlElement[] = [];
  for (let i = root.children.length - 1; i >= 0; i--) {
    stack.push(root.children[i]!);
  }
  while (stack.length > 0) {
    const el = stack.pop()!;
    if (el.name === name) yield el;
    for (let i = el.children.length - 1; i >= 0; i--) {
      stack.push(el.children[i]!);
    }
  }
}

function xmlChildText(el: XmlElement, ...names: string[]): string {
  for (const name of names) {
    const child = el.children.find((c) => c.name === name);
    const text = child?.text.trim();
    if (text) return text;
  }
  return "";
}

/**
 * PowerReviews XML export: `<reviews><review>...</review></reviews>`. Rejects any DTD (XXE),
 * decodes predefined/numeric entities and CDATA, and reads `<media><url>` image URLs.
 */
export function parsePowerReviewsXml(xmlText: string): NormalizedImportRow[] {
  const doc = parseXmlDocument(xmlText);
  const rows: NormalizedImportRow[] = [];
  for (const review of xmlDescendants(doc, "review")) {
    const mediaUrls: string[] = [];
    for (const media of review.children.filter((c) => c.name === "media")) {
      for (const url of xmlDescendants(media, "url")) {
        const u = url.text.trim();
        if (u) mediaUrls.push(u);
      }
    }
    const row = toNormalizedRow(
      "import_powerreviews",
      {
        sourceId:
          xmlChildText(review, "review_id", "pr_review_id", "id") || (review.attrs.id ?? ""),
        productId: xmlChildText(review, "page_id", "merchant_product_id", "product_id"),
        productHandle: xmlChildText(review, "product_handle"),
        sku: xmlChildText(review, "sku", "upc"),
        rating: xmlChildText(review, "rating", "overall_rating"),
        title: xmlChildText(review, "headline", "title"),
        body: xmlChildText(review, "comments", "body"),
        authorName: xmlChildText(review, "nickname", "author_name"),
        authorEmail: xmlChildText(review, "email"),
        submittedAt: xmlChildText(review, "created_date", "created_at"),
        verified: xmlChildText(review, "is_verified_buyer", "verified_buyer"),
        status: review.children.some((c) => c.name === "status")
          ? xmlChildText(review, "status")
          : undefined,
        replyBody: xmlChildText(review, "merchant_response"),
        replyDate: xmlChildText(review, "merchant_response_date"),
        mediaUrls,
      },
      false,
    );
    const language = normalizeLanguageTag(xmlChildText(review, "locale", "language"));
    if (row) rows.push(language ? { ...row, language } : row);
  }
  return rows;
}

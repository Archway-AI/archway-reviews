// Browser-safe mappings shared by Studio file checks and the import service.
import { isSafeKey } from "./safe-key.ts";
import { cleanProductName } from "./product-name.ts";
import { parseCsvTimestamp } from "./strict-iso-timestamp.ts";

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
  readonly affiliation?: "employee" | "affiliated";
  readonly incentiveKind?: "coupon" | "points" | "product" | "free_product";
  readonly variantId?: string;
  readonly variantConflict?: boolean;
  readonly ratingOnly?: boolean;
  readonly visibilityUnconfirmed?: boolean;
  readonly productConflict?: boolean;
  readonly scoreConflict?: boolean;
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
  /** Import visibility evidence only. It never records or requests delivery. */
  readonly replyEmailOnly?: "declared" | "conflict";
  readonly imageUrls: readonly string[];
  /** Kept as import claim ONLY — never displayed until host order re-verification (§7.2). */
  readonly vendorVerifiedClaim: boolean;
  /** The host's order id, in the form `customers/redact` names it, so the review can be erased by order. */
  readonly orderId?: string | null;
  /** ISO 639-1 language from the export, when it has one. The importer detects it otherwise. */
  readonly language?: string | null;
}

/**
 * Okendo writes a Shopify product ID as `shopify-<digits>`. The shop asks for a product with the
 * digits alone, so that one form is stored without its prefix.
 */
export function okendoProductId(productId: string): string {
  return productId.replace(/^shopify-(?=\d{1,20}$)/, "");
}

/** `Review Status` and `review_status` name the same column. */
export function csvColumn(header: string): string {
  return header.trim().toLowerCase().replaceAll(" ", "_");
}

function parseLegacyDate(raw: string | undefined): Date {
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
  // A timed pending state must never outrank a stronger hold in another column.
  let pending: string | undefined;
  let unknown: string | undefined;
  for (const column of columns) {
    const value = record[column];
    if (!value) continue;
    const status = normalizeStatus(value);
    if (status === "published") continue;
    if (status !== "pending") return value;
    if (EXPLICIT_PENDING.test(value)) pending ??= value;
    else unknown ??= value;
  }
  return unknown ?? pending ?? columnValue(record, ...columns);
}

const EXPLICIT_PENDING = /^(?:pending|not-yet|in_review)$/i;
const HIDDEN_STATUSES = new Set(["hidden", "spam", "flagged", "unpublished", "deleted", "removed"]);

/**
 * Legacy formats retain their original default. The guarded migration formats below
 * require an explicit status and put ambiguous rows on an indefinite hold.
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

/** Only the vendor's status label, before importer holds and legacy defaults. */
export function explicitImportStatus(
  raw: string | undefined,
): NormalizedImportRow["sourceStatus"] | undefined {
  if (!raw) return undefined;
  const state = normalizeStatus(raw);
  return state === "pending" && !EXPLICIT_PENDING.test(raw) ? undefined : state;
}

function clampRating(raw: string | undefined): number {
  const n = Number.parseInt(raw ?? "0", 10);
  return Number.isInteger(n) && n >= 1 && n <= 5 ? n : 0;
}

/** One CSV record, keyed by `csvColumn`, to a row; null drops the record. */
export type CsvRecordNormalizer = (
  record: Readonly<Record<string, string>>,
) => NormalizedImportRow | null;

export const normalizeJudgemeRecord: CsvRecordNormalizer = guarded((r) => {
  const body = r.body ?? "";
  const rating = clampRating(r.rating);
  if (rating === 0) return null;
  const productId = r.product_id || null;
  const productHandle = r.product_handle || null;
  const isStore = explicitStoreReview("import_judgeme", r) || (!productId && !productHandle);
  return {
    source: "import_judgeme",
    sourceId: r.id || null,
    subjectKind: isStore ? "store" : "product",
    productId: isStore ? null : productId,
    productHandle: isStore ? null : productHandle,
    sku: null,
    title: r.title || null,
    body,
    rating,
    submittedAt: parseCsvTimestamp(r.review_date || r.date) ?? new Date(0),
    authorName: r.reviewer_name || r.name || null,
    authorEmail: r.reviewer_email || r.email || null,
    sourceStatus: normalizeStatus(statusValue(r, "status", "curated")),
    replyBody: r.reply || null,
    replyDate: parseCsvTimestamp(r.reply_date),
    ...replyVisibility("judgeme", r),
    imageUrls: parseUrls(r.picture_urls || r.images),
    vendorVerifiedClaim: (r.verified ?? "").toLowerCase() === "verified-buyer",
  };
});

export const normalizeOkendoRecord: CsvRecordNormalizer = guarded((r) => {
  const body = r.body ?? "";
  const rating = clampRating(r.rating);
  if (rating === 0) return null;
  const handle = r.handle || null;
  const productId = okendoProductId(r.productid || r.product_id || "") || null;
  const sku = r.sku || null;
  const isStore = explicitStoreReview("import_okendo", r) || (!handle && !productId && !sku);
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
    submittedAt: parseCsvTimestamp(r.datecreated || r.date_created) ?? new Date(0),
    authorName: r.name || null,
    authorEmail: r.email || null,
    sourceStatus: normalizeStatus(columnValue(r, "status")),
    replyBody: r.reply || null,
    replyDate: parseCsvTimestamp(r.replydatecreated || r.replydate),
    ...replyVisibility("okendo", r),
    imageUrls: parseUrls(r.imageurls || r.image_urls),
    vendorVerifiedClaim: (r.isverifiedbuyer ?? "").toLowerCase() === "true",
  };
});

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
    submittedAt: parseLegacyDate(r.created_at || r.date),
    authorName: r.consumer_name || r.name || null,
    authorEmail: r.consumer_email || r.email || null,
    sourceStatus: normalizeStatus(columnValue(r, "status")),
    replyBody: r.reply || r.company_reply || null,
    replyDate: r.reply_date ? parseLegacyDate(r.reply_date) : null,
    replyIsPublic: true,
    imageUrls: parseUrls(r.image_urls),
    vendorVerifiedClaim: (r.is_verified ?? "").toLowerCase() === "true",
  };
};

function isTruthy(raw: string | undefined): boolean {
  const s = (raw ?? "").trim().toLowerCase();
  return ["true", "t", "yes", "y", "1", "verified"].includes(s);
}

const replyPermissionColumns = {
  judgeme: ["reply_is_public", "reply_public", "replyispublic"],
  okendo: ["replyispublic", "reply_is_public"],
  yotpo: ["comment_public", "comment_is_public"],
} as const;

const allReplyPermissions = [...new Set(Object.values(replyPermissionColumns).flat())];

// Archway migration annotations can restrict publication. They cannot grant it.
const emailOnlyColumns = [
  "reply_email_only",
  "replyemailonly",
  "comment_email_only",
  "commentemailonly",
];
const emailOnly = /^email[ _-]?only$/i;
const restricted = /^(?:false|f|no|n|0|private)$/i;

export function replyPermission(
  vendor: keyof typeof replyPermissionColumns,
  record: Readonly<Record<string, string>>,
): "public" | "private" | "unconfirmed" | "email_only" | "email_conflict" {
  let declared = false;
  let denied = false;
  for (const name of emailOnlyColumns) {
    if (!Object.hasOwn(record, name)) continue;
    const value = record[name]?.trim() ?? "";
    if (/^(?:true|t|yes|y|1)$/i.test(value) || emailOnly.test(value)) declared = true;
    else if (/^(?:false|f|no|n|0)$/i.test(value)) denied = true;
    else return "email_conflict";
  }
  const fields = allReplyPermissions.filter((name) => Object.hasOwn(record, name));
  if (declared || fields.some((name) => emailOnly.test(record[name]?.trim() ?? ""))) {
    const consistent = fields.every((name) => {
      const value = record[name]?.trim() ?? "";
      return restricted.test(value) || emailOnly.test(value);
    });
    return !denied && consistent ? "email_only" : "email_conflict";
  }
  // An unexpected alias may contradict consent but cannot grant it by itself.
  if (!replyPermissionColumns[vendor].some((name) => Object.hasOwn(record, name)))
    return "unconfirmed";
  if (fields.every((name) => /^(?:true|t|yes|y|1|public)$/i.test(record[name]?.trim() ?? "")))
    return "public";
  if (fields.every((name) => restricted.test(record[name]?.trim() ?? ""))) return "private";
  return "unconfirmed";
}

function replyVisibility(
  vendor: keyof typeof replyPermissionColumns,
  record: Readonly<Record<string, string>>,
): Pick<NormalizedImportRow, "replyIsPublic" | "replyEmailOnly"> {
  const permission = replyPermission(vendor, record);
  if (permission === "email_only") return { replyIsPublic: false, replyEmailOnly: "declared" };
  if (permission === "email_conflict") return { replyIsPublic: false, replyEmailOnly: "conflict" };
  return { replyIsPublic: permission === "public" };
}

export function hasImportDisclosure(record: Readonly<Record<string, string>>): boolean {
  return Object.entries(record).some(
    ([key, value]) =>
      /incentiv|gifted|reward|disclosure|sponsored|affiliat|employee/.test(key) &&
      !!value &&
      !/^(?:0|false|no|none)$/i.test(value),
  );
}

export function importRowConflict(row: NormalizedImportRow) {
  if (row.scoreConflict) return "score_conflict";
  if (row.productConflict) return "product_conflict";
  if (row.variantConflict) return "variant_conflict";
  return null;
}

const YOTPO_SITE_REVIEWS_PRODUCT_ID = "yotpo_site_reviews";
const OKENDO_SITE_REVIEW_HANDLE = "site_review";

export function explicitStoreReview(
  source: ImportSource,
  record: Readonly<Record<string, string>>,
) {
  // An Archway annotation on a Judge.me migration copy, not a native export guarantee.
  if (source === "import_judgeme") return record.review_type?.toLowerCase() === "store_review";
  if (source === "import_yotpo")
    return (
      record.product_id?.toLowerCase() === YOTPO_SITE_REVIEWS_PRODUCT_ID ||
      /^site[ _]review$/i.test(record.review_type ?? "")
    );
  return source === "import_okendo" && record.handle?.toLowerCase() === OKENDO_SITE_REVIEW_HANDLE;
}

// A store marker must not silently discard a product reference. Check the raw
// fields because a normalized store row has already cleared its product keys.
function storeMappingConflict(source: ImportSource, record: Readonly<Record<string, string>>) {
  const siteId =
    source === "import_yotpo" && record.product_id?.toLowerCase() === YOTPO_SITE_REVIEWS_PRODUCT_ID;
  const siteHandle =
    source === "import_okendo" && record.handle?.toLowerCase() === OKENDO_SITE_REVIEW_HANDLE;
  return (
    (!!record.product_id && !siteId) ||
    (!!record.handle && !siteHandle) ||
    !!record.productid ||
    !!record.product_handle ||
    !!record.producthandle ||
    !!record.sku ||
    !!record.product_sku ||
    !!record.productsku ||
    /^product[ _]review$/i.test(record.review_type ?? "") ||
    (source === "import_judgeme" && !!record.review_type && !explicitStoreReview(source, record))
  );
}

/** Scoreless removal rows can still carry contradictory catalog identifiers. */
export function importMapping(
  source: ImportSource,
  record: Readonly<Record<string, string>>,
  subjectKind?: NormalizedImportRow["subjectKind"],
) {
  const store = subjectKind ? subjectKind === "store" : explicitStoreReview(source, record);
  const productConflict =
    (store && storeMappingConflict(source, record)) ||
    (source === "import_okendo" &&
      !!record.productid &&
      !!record.product_id &&
      okendoProductId(record.productid) !== okendoProductId(record.product_id));
  const variants = [
    ...new Set(
      [record.variantid, record.variant_id, record.product_variant_id, record.productvariantid]
        .filter((value): value is string => !!value)
        .map((value) => (source === "import_okendo" ? okendoProductId(value) : value)),
    ),
  ];
  const variant = variants[0];
  const variantConflict = !!variant && (variants.length !== 1 || !isSafeKey(variant) || store);
  return { productConflict, variant, variantConflict };
}

function guarded(normalize: CsvRecordNormalizer): CsvRecordNormalizer {
  return (record) => {
    const row = normalize(record);
    if (!row) return null;
    // Never truncate a malformed or fractional star value into a valid score.
    const rawScore = (row.source === "import_yotpo" && record.review_score) || record.rating;
    if (!/^[1-5](?:\.0+)?$/.test(rawScore ?? "")) return null;
    const scoreConflict =
      row.source === "import_yotpo" &&
      !!record.review_score &&
      !!record.rating &&
      (!/^[1-5](?:\.0+)?$/.test(record.rating) || Number(record.rating) !== row.rating);
    const ratingOnly = !row.body;
    if (ratingOnly) {
      // A missing text column may be the wrong export. Only accept an explicitly empty
      // field, a stable vendor ID, a date and an unambiguous subject.
      const hasBody =
        Object.hasOwn(record, "body") ||
        (row.source === "import_yotpo" && Object.hasOwn(record, "review_content"));
      const explicitStore = explicitStoreReview(row.source, record);
      if (
        !hasBody ||
        !row.sourceId ||
        !isSafeKey(row.sourceId) ||
        row.submittedAt.getTime() <= 0 ||
        (!row.productId && !explicitStore)
      )
        return null;
    }
    const status =
      row.source === "import_yotpo"
        ? statusValue(record, "review_status", "status")
        : row.source === "import_judgeme"
          ? statusValue(record, "status", "curated")
          : columnValue(record, "status");
    const hasPublishedFlag = row.source === "import_yotpo" && !!record.published;
    const visibilityUnconfirmed =
      (!status && !hasPublishedFlag) ||
      (row.sourceStatus === "pending" && !EXPLICIT_PENDING.test(status ?? ""));
    const { productConflict, variant, variantConflict } = importMapping(
      row.source,
      record,
      row.subjectKind,
    );
    // Keep typed evidence for a held review. Unrecognized text can veto
    // publication but must never become a label or an incentive grant.
    const affiliation = record.affiliation?.trim().toLowerCase();
    const incentiveKind = record.incentive_kind?.trim().toLowerCase();
    return {
      ...row,
      ...(affiliation === "employee" || affiliation === "affiliated" ? { affiliation } : {}),
      ...(incentiveKind === "points" ||
      incentiveKind === "coupon" ||
      incentiveKind === "product" ||
      incentiveKind === "free_product"
        ? { incentiveKind }
        : {}),
      ...(ratingOnly ? { ratingOnly: true } : {}),
      ...(variantConflict ? { variantConflict: true } : variant ? { variantId: variant } : {}),
      ...(productConflict ? { productConflict: true } : {}),
      ...(scoreConflict ? { scoreConflict: true } : {}),
      ...(visibilityUnconfirmed ? { visibilityUnconfirmed: true } : {}),
      ...((row.sourceStatus === "published" || row.sourceStatus === "pending") &&
      (visibilityUnconfirmed || hasImportDisclosure(record))
        ? { sourceStatus: "hidden" as const }
        : {}),
    };
  };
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
  if ((!f.body && source !== "import_yotpo") || rating === 0) return null;
  const parseDate = source === "import_yotpo" ? parseCsvTimestamp : parseLegacyDate;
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
    submittedAt: parseDate(f.submittedAt) ?? new Date(0),
    authorName: f.authorName || null,
    authorEmail: f.authorEmail || null,
    sourceStatus: normalizeStatus(f.status),
    replyBody: f.replyBody || null,
    replyDate: f.replyDate ? parseDate(f.replyDate) : null,
    replyIsPublic: true,
    imageUrls: f.mediaUrls,
    vendorVerifiedClaim: isTruthy(f.verified),
  };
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

/**
 * Yotpo CSV export. Yotpo documents headers such as `Review Score` and `Reviewer Display Name`;
 * older exports have `review_score` and `display_name`.
 */
export const normalizeYotpoRecord: CsvRecordNormalizer = guarded((r) => {
  const productId = r.product_id || "";
  const published = columnValue(r, "published");
  const reviewStatus = statusValue(r, "review_status", "status");
  let status = reviewStatus ?? published;
  if (published) {
    // A pending review can publish at the deadline. A negative or unclear flag cannot.
    if (/^(?:true|t|yes|y|1)$/i.test(published)) status = reviewStatus || "published";
    else if (!reviewStatus || ["pending", "published"].includes(normalizeStatus(reviewStatus)))
      status = "hidden";
  }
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
    explicitStoreReview("import_yotpo", r),
  );
  return row && { ...row, ...replyVisibility("yotpo", r) };
});

// One reading of a vendor CSV export for every preview: the CLI, Studio's browser file check and
// the server. It imports only browser-safe domain modules, so Node and the Studio bundle both load
// it. Every surface gets the same strict column check, the same skip reasons and the same counts.
import { hasControlChars, parseAuthorDisplayName, parseImportedContent } from "./content-rules.ts";
import { importColumns } from "./csv-headings.ts";
import {
  confirmPublicReply,
  importReplyPermission,
  importedReplyShown,
  importRowConflict,
  normalizeJudgemeRecord,
  normalizeJunipRecord,
  normalizeKlaviyoRecord,
  normalizeLooxRecord,
  normalizeOkendoRecord,
  normalizePowerReviewsRecord,
  normalizeReviewsIoRecord,
  normalizeTrustpilotRecord,
  normalizeYotpoRecord,
  type CsvRecordNormalizer,
  type ImportSource,
  type NormalizedImportRow,
} from "./csv-vendors.ts";
import { importOutcome } from "./import-status.ts";
import { lintMerchantReply } from "./reply-lint.ts";
import { streamCsvRecords } from "./streaming-import.ts";

type Headers = ReadonlySet<string>;

interface CsvPreviewFormatSpec {
  readonly label: string;
  readonly source: ImportSource;
  readonly normalize: CsvRecordNormalizer;
  /** The score columns the normalizer reads, first non-empty wins. */
  readonly ratingColumns: readonly string[];
  /** The columns that carry a publication status. */
  readonly statusColumns: readonly string[];
  /** True when the header row can only come from this app's export. */
  readonly matches: (headers: Headers) => boolean;
}

const has = (headers: Headers, ...names: string[]) => names.some((name) => headers.has(name));
const hasAll = (headers: Headers, ...names: string[]) => names.every((name) => headers.has(name));

/** The CSV formats `POST /v1/admin/imports` accepts, keyed by its `format` name. */
export const CSV_PREVIEW_FORMATS = {
  judgeme: {
    label: "Judge.me",
    source: "import_judgeme",
    normalize: normalizeJudgemeRecord,
    ratingColumns: ["rating"],
    statusColumns: ["status", "curated"],
    matches: (h) => has(h, "picture_urls", "curated") || hasAll(h, "review_date", "reviewer_name"),
  },
  okendo: {
    label: "Okendo",
    source: "import_okendo",
    normalize: normalizeOkendoRecord,
    ratingColumns: ["rating"],
    statusColumns: ["status"],
    matches: (h) => has(h, "datecreated", "isverifiedbuyer", "reviewid"),
  },
  yotpo: {
    label: "Yotpo",
    source: "import_yotpo",
    normalize: normalizeYotpoRecord,
    ratingColumns: ["review_score", "rating"],
    statusColumns: ["review_status", "published", "status"],
    matches: (h) =>
      has(h, "review_score", "review_content", "comment_content", "published_image_url"),
  },
  loox: {
    label: "Loox",
    source: "import_loox",
    normalize: normalizeLooxRecord,
    ratingColumns: ["rating"],
    statusColumns: ["status"],
    matches: (h) => h.has("nickname") && has(h, "img", "verified_purchase"),
  },
  junip: {
    label: "Junip",
    source: "import_junip",
    normalize: normalizeJunipRecord,
    ratingColumns: ["rating"],
    statusColumns: ["state", "status"],
    matches: (h) => h.has("merchant_reply") || hasAll(h, "customer_name", "customer_email"),
  },
  klaviyo: {
    label: "Klaviyo Reviews",
    source: "import_klaviyo",
    normalize: normalizeKlaviyoRecord,
    ratingColumns: ["rating"],
    statusColumns: ["state", "status"],
    matches: (h) => has(h, "public_reply", "replied_at", "public_reply_created_at"),
  },
  reviewsio: {
    label: "REVIEWS.io",
    source: "import_reviewsio",
    normalize: normalizeReviewsIoRecord,
    ratingColumns: ["rating"],
    statusColumns: ["status"],
    matches: (h) =>
      has(h, "store_review_id", "product_review_id", "company_reply") ||
      hasAll(h, "branch", "rating", "review"),
  },
  trustpilot: {
    label: "Trustpilot",
    source: "import_trustpilot",
    normalize: normalizeTrustpilotRecord,
    ratingColumns: ["rating", "stars"],
    statusColumns: ["status"],
    matches: (h) => has(h, "consumer_name", "consumer_email"),
  },
  powerreviews_csv: {
    label: "PowerReviews CSV",
    source: "import_powerreviews",
    normalize: normalizePowerReviewsRecord,
    ratingColumns: ["rating"],
    statusColumns: ["status"],
    matches: (h) => has(h, "page_id", "merchant_response") || hasAll(h, "headline", "comments"),
  },
} as const satisfies Record<string, CsvPreviewFormatSpec>;

export type CsvPreviewFormat = keyof typeof CSV_PREVIEW_FORMATS;
export const CSV_PREVIEW_FORMAT_NAMES = Object.keys(CSV_PREVIEW_FORMATS) as CsvPreviewFormat[];

export function isCsvPreviewFormat(value: string): value is CsvPreviewFormat {
  return Object.hasOwn(CSV_PREVIEW_FORMATS, value);
}

/** The header as a vendor's reader sees it: Spanish Yotpo, Judge.me and Okendo templates translated. */
function vendorHeaders(headers: readonly string[], source: ImportSource): Headers {
  try {
    return new Set(importColumns(headers, source).columns);
  } catch {
    return new Set(headers);
  }
}

/** Every format whose header signature the file matches. Exactly one is a detection. */
export function matchCsvPreviewFormats(headers: readonly string[]): CsvPreviewFormat[] {
  return CSV_PREVIEW_FORMAT_NAMES.filter((name) => {
    const spec: CsvPreviewFormatSpec = CSV_PREVIEW_FORMATS[name];
    return spec.matches(vendorHeaders(headers, spec.source));
  });
}

/**
 * Why a row would not import. The names the server's import report and preview use. A row with
 * more or fewer cells than the header is not here: the server refuses the whole file with
 * `csv_column_count`, so every preview does too.
 */
export const CSV_SKIP_REASONS = [
  "invalid_rating",
  "incomplete_review",
  "invalid_content",
  "invalid_date",
  "score_conflict",
  "product_conflict",
  "variant_conflict",
] as const;
export type CsvSkipReason = (typeof CSV_SKIP_REASONS)[number];

const RATING_COLUMNS: Readonly<Partial<Record<ImportSource, readonly string[]>>> =
  Object.fromEntries(
    Object.values(CSV_PREVIEW_FORMATS).map((spec) => [spec.source, spec.ratingColumns]),
  );

/** Why a record that the vendor reader dropped is skipped: its score, or everything else. */
export function unreadRecordReason(
  source: ImportSource,
  record: Readonly<Record<string, string>>,
): Extract<CsvSkipReason, "invalid_rating" | "incomplete_review"> {
  const score = (RATING_COLUMNS[source] ?? ["rating"]).map((c) => record[c]).find(Boolean) ?? "";
  return /^[1-5](?:\.0+)?$/.test(score) ? "incomplete_review" : "invalid_rating";
}

export type CsvRowOutcome =
  | {
      readonly kind: "skipped";
      readonly reason: CsvSkipReason;
      /** The row as the vendor reader read it, when it read one. */
      readonly row: NormalizedImportRow | null;
    }
  | { readonly kind: "ready"; readonly row: NormalizedImportRow };

export interface CsvPreviewOptions {
  /** A person confirmed that the old app showed its replies. See `confirmPublicReply`. */
  readonly confirmPublicReplies?: boolean;
}

/** One record as the import reads it: skipped with the server's reason, or ready to import. */
export function classifyCsvRecord(
  format: CsvPreviewFormat,
  record: Readonly<Record<string, string>>,
  options: CsvPreviewOptions = {},
): CsvRowOutcome {
  const spec: CsvPreviewFormatSpec = CSV_PREVIEW_FORMATS[format];
  const read = spec.normalize(record);
  const row = options.confirmPublicReplies ? confirmPublicReply(read, record) : read;
  if (!row) return { kind: "skipped", reason: unreadRecordReason(spec.source, record), row: null };
  const conflict = importRowConflict(row);
  if (conflict) return { kind: "skipped", reason: conflict, row };
  if (!parseImportedContent(row).ok || !parseAuthorDisplayName(row.authorName).ok)
    return { kind: "skipped", reason: "invalid_content", row };
  return { kind: "ready", row };
}

export const MAX_IMPORTED_REPLY_CHARS = 5000;

/** Why an old reply is left behind. Its review still imports. */
export type ReplyDiscardReason = "reply_too_long" | "reply_invalid_characters" | "reply_lint";

/**
 * The old app's reply as the import stores it, or why today's rules refuse it. Preview and import
 * both call this, so they drop the same replies.
 */
export function importableReply(
  raw: string | null | undefined,
):
  | { readonly kind: "none" }
  | { readonly kind: "ready"; readonly body: string }
  | { readonly kind: "discarded"; readonly reason: ReplyDiscardReason } {
  const body = raw?.trim();
  if (!body) return { kind: "none" };
  if (body.length > MAX_IMPORTED_REPLY_CHARS)
    return { kind: "discarded", reason: "reply_too_long" };
  if (hasControlChars(body, true)) return { kind: "discarded", reason: "reply_invalid_characters" };
  if (!lintMerchantReply(body).clean) return { kind: "discarded", reason: "reply_lint" };
  return { kind: "ready", body };
}

type Stars = [number, number, number, number, number];

export interface CsvPreviewSummary {
  readonly format: CsvPreviewFormat;
  /** Data rows below the header. */
  readonly totalRows: number;
  readonly readyReviews: number;
  /** Ready reviews the old app marked published. */
  readonly publishedReviews: number;
  /** Ready reviews that wait in timed moderation and publish at the deadline unless a person decides. */
  readonly pendingReviews: number;
  /** Ready reviews held offline until a person publishes them. */
  readonly heldReviews: number;
  /** `pendingReviews + heldReviews`: every ready review that does not go live on import. */
  readonly heldBackReviews: number;
  readonly productReviews: number;
  readonly storeReviews: number;
  readonly skippedRows: number;
  readonly skippedByReason: Readonly<Partial<Record<CsvSkipReason, number>>>;
  /** The first five skipped rows. `rowIndex` is zero-based among the data rows. */
  readonly skippedExamples: readonly {
    readonly rowIndex: number;
    readonly reason: CsvSkipReason;
  }[];
  /** Ready reviews by star rating: index 0 is one star. */
  readonly stars: Readonly<Stars>;
  readonly publishedStars: { readonly product: Readonly<Stars>; readonly store: Readonly<Stars> };
  /** The old app's verified-buyer mark on ready reviews. Kept as a claim until an order confirms it. */
  readonly verifiedBuyerClaims: number;
  readonly photos: number;
  readonly videos: number;
  /** Replies that import, by whether the storefront shows them. */
  readonly replies: {
    readonly total: number;
    readonly public: number;
    readonly restricted: number;
  };
  /** Old replies today's rules refuse. Their reviews still import. `rows` holds the first 500. */
  readonly repliesDiscarded: {
    readonly total: number;
    readonly rows: readonly { readonly rowIndex: number; readonly reason: ReplyDiscardReason }[];
  };
  /** Buyer answers such as Okendo attributes and Yotpo custom fields, most common first. */
  readonly customAttributes: readonly {
    readonly key: string;
    readonly label: string;
    readonly reviews: number;
  }[];
  /** Ready reviews that keep at least one buyer answer. */
  readonly reviewsWithAttributes: number;
  /** The header has a column that carries publication status. */
  readonly hasStatus: boolean;
}

export interface CsvPreviewVisit {
  readonly record: Readonly<Record<string, string>>;
  readonly rowIndex: number;
  readonly headers: readonly string[];
  readonly outcome: CsvRowOutcome;
}

const MAX_SKIPPED_EXAMPLES = 5;
const MAX_DISCARDED_REPLY_ROWS = 500;
const ROWS_PER_TICK = 1000;

/**
 * Reads a vendor CSV export the way the import does and counts what it would bring in. Columns
 * are strict, as on the server: a row with more or fewer cells than the header refuses the file
 * with `csv_column_count`. `visit` sees each record and its outcome, for surface-specific notes.
 */
export async function previewCsvExport(
  format: CsvPreviewFormat,
  csvText: string,
  options: CsvPreviewOptions & {
    readonly maxTotalBytes?: number;
    readonly signal?: AbortSignal;
    readonly visit?: (visit: CsvPreviewVisit) => void;
  } = {},
): Promise<CsvPreviewSummary> {
  const spec: CsvPreviewFormatSpec = CSV_PREVIEW_FORMATS[format];
  const stars: Stars = [0, 0, 0, 0, 0];
  const publishedStars = { product: [0, 0, 0, 0, 0] as Stars, store: [0, 0, 0, 0, 0] as Stars };
  const skippedByReason: Partial<Record<CsvSkipReason, number>> = {};
  const skippedExamples: { rowIndex: number; reason: CsvSkipReason }[] = [];
  const attributes = new Map<string, { label: string; reviews: number }>();
  const replies = { total: 0, public: 0, restricted: 0 };
  const repliesDiscarded = {
    total: 0,
    rows: [] as { rowIndex: number; reason: ReplyDiscardReason }[],
  };
  const outcomes = { published: 0, pending: 0, held: 0 };
  let totalRows = 0;
  let readyReviews = 0;
  let productReviews = 0;
  let verifiedBuyerClaims = 0;
  let photos = 0;
  let videos = 0;
  let reviewsWithAttributes = 0;
  let hasStatus = false;

  for await (const { record, rowIndex, headers } of streamCsvRecords([csvText], {
    source: spec.source,
    strictColumns: true,
    ...(options.maxTotalBytes === undefined ? {} : { maxTotalBytes: options.maxTotalBytes }),
  })) {
    if (rowIndex === 0) {
      const columns = new Set(Object.keys(record));
      hasStatus = spec.statusColumns.some((column) => columns.has(column));
    }
    if (rowIndex > 0 && rowIndex % ROWS_PER_TICK === 0)
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    options.signal?.throwIfAborted();
    totalRows++;
    const outcome = classifyCsvRecord(format, record, options);
    options.visit?.({ record, rowIndex, headers, outcome });
    if (outcome.kind === "skipped") {
      skippedByReason[outcome.reason] = (skippedByReason[outcome.reason] ?? 0) + 1;
      if (skippedExamples.length < MAX_SKIPPED_EXAMPLES)
        skippedExamples.push({ rowIndex, reason: outcome.reason });
      continue;
    }
    const { row } = outcome;
    readyReviews++;
    stars[row.rating - 1]!++;
    const lands = importOutcome(row.sourceStatus);
    outcomes[lands]++;
    if (lands === "published") publishedStars[row.subjectKind][row.rating - 1]!++;
    if (row.subjectKind === "product") productReviews++;
    if (row.vendorVerifiedClaim) verifiedBuyerClaims++;
    photos += row.imageUrls.length;
    videos += row.videoUrls?.length ?? 0;
    const reply = importableReply(row.replyBody);
    if (reply.kind === "ready") {
      replies.total++;
      const shown = importedReplyShown({
        permission: importReplyPermission(row),
        held: false,
        restricted: false,
      });
      replies[shown ? "public" : "restricted"]++;
    } else if (reply.kind === "discarded") {
      repliesDiscarded.total++;
      if (repliesDiscarded.rows.length < MAX_DISCARDED_REPLY_ROWS)
        repliesDiscarded.rows.push({ rowIndex, reason: reply.reason });
    }
    if (row.customAttributes?.length) reviewsWithAttributes++;
    for (const { attributeKey, attributeLabel } of row.customAttributes ?? []) {
      const seen = attributes.get(attributeKey) ?? { label: attributeLabel, reviews: 0 };
      seen.reviews++;
      attributes.set(attributeKey, seen);
    }
  }

  return {
    format,
    totalRows,
    readyReviews,
    publishedReviews: outcomes.published,
    pendingReviews: outcomes.pending,
    heldReviews: outcomes.held,
    heldBackReviews: outcomes.pending + outcomes.held,
    productReviews,
    storeReviews: readyReviews - productReviews,
    skippedRows: totalRows - readyReviews,
    skippedByReason,
    skippedExamples,
    stars,
    publishedStars,
    verifiedBuyerClaims,
    photos,
    videos,
    replies,
    repliesDiscarded,
    customAttributes: [...attributes]
      .map(([key, { label, reviews }]) => ({ key, label, reviews }))
      .toSorted((a, b) => b.reviews - a.reviews || a.key.localeCompare(b.key)),
    reviewsWithAttributes,
    hasStatus,
  };
}

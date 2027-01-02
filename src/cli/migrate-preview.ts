// `archway-reviews migrate preview`: what a vendor CSV export would import, read offline. It runs
// the shared preview engine (`src/domain/csv-preview-shared.ts`) that Studio's file check and the
// server preview use, with no database or API.
import {
  CSV_PREVIEW_FORMATS,
  CSV_PREVIEW_FORMAT_NAMES,
  isCsvPreviewFormat,
  matchCsvPreviewFormats,
  previewCsvExport,
  type CsvPreviewFormat,
  type CsvSkipReason,
  type ReplyDiscardReason,
} from "../domain/csv-preview-shared.ts";
import { streamCsvRecords } from "../domain/streaming-import.ts";

/** The CSV formats `POST /v1/admin/imports` accepts, keyed by the CLI's `--format` name. */
export const PREVIEW_FORMATS = CSV_PREVIEW_FORMATS;
export type PreviewFormat = CsvPreviewFormat;
export const PREVIEW_FORMAT_NAMES = CSV_PREVIEW_FORMAT_NAMES;
export const isPreviewFormat = isCsvPreviewFormat;

/** Why a row would not import. The same names the server's import report and preview use. */
export type SkipReason = CsvSkipReason;

export interface MigrationPreview {
  readonly file: string;
  readonly format: PreviewFormat;
  readonly formatLabel: string;
  readonly formatDetected: boolean;
  /** Data rows below the header. */
  readonly totalRows: number;
  readonly readyReviews: number;
  /** Ready reviews the old app marked published. The rest import held back until a person publishes them. */
  readonly publishedReviews: number;
  readonly heldBackReviews: number;
  readonly productReviews: number;
  readonly storeReviews: number;
  readonly skippedRows: number;
  readonly skippedByReason: Readonly<Partial<Record<SkipReason, number>>>;
  /** The first five skipped rows. `row` is the spreadsheet row: the header is row 1. */
  readonly skippedExamples: readonly { readonly row: number; readonly reason: SkipReason }[];
  readonly invalidDates: number;
  /** Ready reviews by star rating. */
  readonly stars: {
    readonly 5: number;
    readonly 4: number;
    readonly 3: number;
    readonly 2: number;
    readonly 1: number;
  };
  /** The old app's verified-buyer mark. The import keeps it as a claim until an order confirms it. */
  readonly verifiedBuyerClaims: number;
  readonly photos: number;
  readonly videos: number;
  /** Replies that import, by whether the storefront shows them. */
  readonly replies: {
    readonly total: number;
    readonly public: number;
    readonly restricted: number;
  };
  /** Buyer answers such as Okendo attributes and Yotpo custom fields, most common first. */
  readonly customAttributes: readonly {
    readonly key: string;
    readonly label: string;
    readonly reviews: number;
  }[];
  readonly next: string;
  /**
   * The split the terminal prints. It is not enumerable, so `--json` output keeps the
   * schema_version 1 shape that scripts read.
   */
  readonly breakdown: PreviewBreakdown;
}

export interface PreviewBreakdown {
  /** Ready reviews that wait in timed moderation and publish at the deadline unless a person decides. */
  readonly pendingReviews: number;
  /** Ready reviews held offline until a person publishes them. */
  readonly heldReviews: number;
  /** Old replies today's rules refuse. `row` is the spreadsheet row: the header is row 1. */
  readonly repliesDiscarded: {
    readonly total: number;
    readonly rows: readonly { readonly row: number; readonly reason: ReplyDiscardReason }[];
  };
}

export const NEXT_STEP =
  "Import into your running instance via Studio -> Import or POST /v1/admin/imports";

export type MigrationPreviewErrorCode =
  "UNKNOWN_FORMAT" | "AMBIGUOUS_FORMAT" | "EMPTY_FILE" | "INVALID_CSV";

/** A file the preview cannot read, or whose format it cannot name. `code` is the CLI error code. */
export class MigrationPreviewError extends Error {
  override readonly name = "MigrationPreviewError";
  readonly code: MigrationPreviewErrorCode;
  constructor(code: MigrationPreviewErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const formatList = () => PREVIEW_FORMAT_NAMES.join(", ");

async function headerRow(csvText: string): Promise<readonly string[]> {
  for await (const { headers } of streamCsvRecords([csvText], {
    maxTotalBytes: Number.MAX_SAFE_INTEGER,
  })) {
    return headers;
  }
  throw new MigrationPreviewError("EMPTY_FILE", "The file has no review rows below its header.");
}

/** The one format whose header signature the file matches. */
export function detectPreviewFormat(headers: readonly string[]): PreviewFormat {
  const matched = matchCsvPreviewFormats(headers);
  if (matched.length === 1) return matched[0]!;
  if (matched.length === 0) {
    throw new MigrationPreviewError(
      "UNKNOWN_FORMAT",
      `Could not tell which app exported this file from its header. Pass --format with one of: ${formatList()}.`,
    );
  }
  throw new MigrationPreviewError(
    "AMBIGUOUS_FORMAT",
    `The header matches more than one app (${matched.join(", ")}). Pass --format with one of: ${formatList()}.`,
  );
}

function csvErrorMessage(error: unknown): string {
  const reason =
    typeof error === "object" && error !== null && "detail" in error
      ? (error.detail as { reason?: unknown } | undefined)?.reason
      : undefined;
  return typeof reason === "string"
    ? `The file is not a CSV this import can read (${reason}).`
    : "The file is not a CSV this import can read.";
}

/** Reads a vendor CSV export the way the import does, and counts what it would bring in. */
export async function previewMigration(
  csvText: string,
  options: { readonly file: string; readonly format?: PreviewFormat },
): Promise<MigrationPreview> {
  let format = options.format;
  try {
    format ??= detectPreviewFormat(await headerRow(csvText));
  } catch (error) {
    if (error instanceof MigrationPreviewError) throw error;
    throw new MigrationPreviewError("INVALID_CSV", csvErrorMessage(error));
  }
  let summary;
  try {
    summary = await previewCsvExport(format, csvText, { maxTotalBytes: Number.MAX_SAFE_INTEGER });
  } catch (error) {
    throw new MigrationPreviewError("INVALID_CSV", csvErrorMessage(error));
  }
  if (summary.totalRows === 0) {
    throw new MigrationPreviewError("EMPTY_FILE", "The file has no review rows below its header.");
  }
  const [one, two, three, four, five] = summary.stars;
  const preview: Omit<MigrationPreview, "breakdown"> = {
    file: options.file,
    format,
    formatLabel: PREVIEW_FORMATS[format].label,
    formatDetected: options.format === undefined,
    totalRows: summary.totalRows,
    readyReviews: summary.readyReviews,
    publishedReviews: summary.publishedReviews,
    heldBackReviews: summary.heldBackReviews,
    productReviews: summary.productReviews,
    storeReviews: summary.storeReviews,
    skippedRows: summary.skippedRows,
    skippedByReason: summary.skippedByReason,
    // The spreadsheet row: the header is row 1.
    skippedExamples: summary.skippedExamples.map(({ rowIndex, reason }) => ({
      row: rowIndex + 2,
      reason,
    })),
    invalidDates: summary.skippedByReason.invalid_date ?? 0,
    stars: { 5: five, 4: four, 3: three, 2: two, 1: one },
    verifiedBuyerClaims: summary.verifiedBuyerClaims,
    photos: summary.photos,
    videos: summary.videos,
    replies: summary.replies,
    customAttributes: summary.customAttributes,
    next: NEXT_STEP,
  };
  const breakdown: PreviewBreakdown = {
    pendingReviews: summary.pendingReviews,
    heldReviews: summary.heldReviews,
    repliesDiscarded: {
      total: summary.repliesDiscarded.total,
      rows: summary.repliesDiscarded.rows.map(({ rowIndex, reason }) => ({
        row: rowIndex + 2,
        reason,
      })),
    },
  };
  return Object.defineProperty(preview, "breakdown", {
    value: breakdown,
    enumerable: false,
  }) as MigrationPreview;
}

const BAR_WIDTH = 30;
const MAX_LISTED_ATTRIBUTES = 8;
const MAX_LISTED_DISCARDED_REPLIES = 20;

function bar(count: number, max: number): string {
  const width = max === 0 ? 0 : Math.round((count / max) * BAR_WIDTH);
  return "#".repeat(count > 0 ? Math.max(1, width) : 0).padEnd(BAR_WIDTH, ".");
}

// Always one space between label and value, so a 24-character label still reads.
const line = (label: string, value: string | number) => `  ${label.padEnd(23)} ${value}`;

/** The preview for a terminal. */
export function formatMigrationPreview(p: MigrationPreview): string {
  const max = Math.max(...Object.values(p.stars));
  const starLines = ([5, 4, 3, 2, 1] as const).map(
    (n) => `  ${n}★  ${bar(p.stars[n], max)}  ${p.stars[n]}`,
  );
  const skipped = p.skippedExamples.map(({ row, reason }) => `    row ${row}: ${reason}`);
  if (p.skippedRows > p.skippedExamples.length)
    skipped.push(`    and ${p.skippedRows - p.skippedExamples.length} more`);
  const attributes = p.customAttributes
    .slice(0, MAX_LISTED_ATTRIBUTES)
    .map(({ label, reviews }) => `${label} (${reviews})`);
  if (p.customAttributes.length > MAX_LISTED_ATTRIBUTES)
    attributes.push(`and ${p.customAttributes.length - MAX_LISTED_ATTRIBUTES} more`);
  const { breakdown } = p;
  const discarded = breakdown.repliesDiscarded.rows
    .slice(0, MAX_LISTED_DISCARDED_REPLIES)
    .map(({ row, reason }) => `    row ${row}: ${reason}`);
  if (breakdown.repliesDiscarded.total > discarded.length)
    discarded.push(`    and ${breakdown.repliesDiscarded.total - discarded.length} more`);
  return (
    [
      "Archway Reviews migration preview (offline, nothing was written)",
      "",
      line("File", p.file),
      line(
        "Format",
        `${p.formatLabel} (${p.format}, ${p.formatDetected ? "detected from the header" : "set by --format"})`,
      ),
      "",
      line("CSV rows", p.totalRows),
      line(
        "Ready to import",
        `${p.readyReviews} (${p.publishedReviews} marked published, ${p.heldBackReviews} held back)`,
      ),
      line("Published", p.publishedReviews),
      line("Pending (timed deadline)", breakdown.pendingReviews),
      line("Held (manual review)", breakdown.heldReviews),
      line("Skipped", p.skippedRows),
      ...skipped,
      line("Invalid dates", p.invalidDates),
      "",
      "  Stars",
      ...starLines,
      "",
      line("Verified buyer claims", p.verifiedBuyerClaims),
      line("Photos found", p.photos),
      line("Videos found", p.videos),
      line(
        "Merchant replies",
        `${p.replies.total} (${p.replies.public} public, ${p.replies.restricted} held back)`,
      ),
      line("Replies ready", `${p.replies.public} public / ${p.replies.restricted} private`),
      line("Replies discarded", breakdown.repliesDiscarded.total),
      ...discarded,
      line("Custom attributes", attributes.length > 0 ? attributes.join(", ") : "none"),
      "",
      `Next: ${p.next}`,
    ].join("\n") + "\n"
  );
}

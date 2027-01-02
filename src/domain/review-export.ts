import { DECIDED_STATES, type DecidedState } from "./publication.ts";
import { isSafeKey } from "./safe-key.ts";
import { isUuid } from "./uuid.ts";

// Review identifiers for reconciliation, without customer content or private team fields.
export const MAX_DECIDED_RESPONSE_BYTES = 1536 * 1024;
export const REVIEW_EXPORT_LIMIT = 5000;
/** Rows per page of the uncapped CSV export. */
export const REVIEW_EXPORT_PAGE_ROWS = 500;
export interface ReviewExportRow {
  id: string;
  subjectKind: "product" | "store";
  productId: string | null;
  state: DecidedState;
  revisionN: number;
  rating: number;
  submittedAt: Date;
}

export function isReviewExport(rows: unknown): rows is ReviewExportRow[] {
  if (!Array.isArray(rows) || rows.length > REVIEW_EXPORT_LIMIT) return false;
  const ids = new Set<string>();
  for (const row of rows as ReviewExportRow[]) {
    if (
      !row ||
      typeof row !== "object" ||
      Object.keys(row).length !== 7 ||
      typeof row.id !== "string" ||
      !isUuid(row.id) ||
      ids.has(row.id.toLowerCase()) ||
      !(row.subjectKind === "store"
        ? row.productId === null
        : row.subjectKind === "product" &&
          typeof row.productId === "string" &&
          isSafeKey(row.productId)) ||
      !DECIDED_STATES.includes(row.state) ||
      !Number.isSafeInteger(row.revisionN) ||
      row.revisionN < 1 ||
      !Number.isInteger(row.rating) ||
      row.rating < 1 ||
      row.rating > 5 ||
      !(row.submittedAt instanceof Date) ||
      !Number.isFinite(row.submittedAt.getTime())
    )
      return false;
    ids.add(row.id.toLowerCase());
  }
  return true;
}

/**
 * One review in the merchant's CSV export. Never a buyer email, a private reply or a team field.
 * `replyBody` is the newest reply shown on the site. `mediaUrls` are public URLs of published media.
 */
export interface ReviewCsvRecord {
  readonly reviewId: string;
  readonly productId: string | null;
  readonly productTitle: string | null;
  readonly state: DecidedState;
  readonly rating: number;
  readonly verifiedBuyer: boolean;
  readonly authorDisplayName: string | null;
  readonly title: string | null;
  readonly body: string;
  readonly submittedAt: Date;
  readonly publishedAt: Date | null;
  readonly replyBody: string | null;
  readonly replyPostedAt: Date | null;
  readonly helpfulYes: number;
  readonly helpfulNo: number;
  readonly mediaUrls: readonly string[];
}

type CsvCell = string | number | boolean | Date | null;

const REVIEW_CSV_COLUMNS: readonly (readonly [string, (record: ReviewCsvRecord) => CsvCell])[] = [
  ["review_id", (r) => r.reviewId],
  ["product_id", (r) => r.productId],
  ["product_title", (r) => r.productTitle],
  ["state", (r) => r.state],
  ["rating", (r) => r.rating],
  ["verified_buyer", (r) => r.verifiedBuyer],
  ["author_display_name", (r) => r.authorDisplayName],
  ["title", (r) => r.title],
  ["body", (r) => r.body],
  ["submitted_at", (r) => r.submittedAt],
  ["published_at", (r) => r.publishedAt],
  ["reply_body", (r) => r.replyBody],
  ["reply_posted_at", (r) => r.replyPostedAt],
  ["helpful_yes", (r) => r.helpfulYes],
  ["helpful_no", (r) => r.helpfulNo],
  ["media_urls", (r) => r.mediaUrls.join(" ")],
];

/** A spreadsheet runs a cell that starts with one of these as a formula. */
const FORMULA_START = /^[=+\-@\t\r]/;

/** RFC 4180 field. Every text cell that a spreadsheet would run as a formula gets a leading `'`. */
function csvField(cell: CsvCell): string {
  if (cell === null) return "";
  if (cell instanceof Date) return cell.toISOString();
  if (typeof cell !== "string") return String(cell);
  const text = FORMULA_START.test(cell) ? `'${cell}` : cell;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export const REVIEW_CSV_HEADER = `${REVIEW_CSV_COLUMNS.map(([name]) => name).join(",")}\r\n`;

/** One CRLF-terminated CSV record, columns in `REVIEW_CSV_HEADER` order. */
export function reviewCsvLine(record: ReviewCsvRecord): string {
  return `${REVIEW_CSV_COLUMNS.map(([, cell]) => csvField(cell(record))).join(",")}\r\n`;
}

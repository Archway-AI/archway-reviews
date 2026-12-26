import { DECIDED_STATES, type DecidedState } from "./publication.ts";
import { isSafeKey } from "./safe-key.ts";
import { isUuid } from "./uuid.ts";

// Review identifiers for reconciliation, without customer content or private team fields.
export const MAX_DECIDED_RESPONSE_BYTES = 1536 * 1024;
export const REVIEW_EXPORT_LIMIT = 5000;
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

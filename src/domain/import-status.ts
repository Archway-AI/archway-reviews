// Single source of truth for vendor review moderation/visibility status classification across
// CSV importers (`csv-vendors.ts`) and canonical NDJSON imports (`canonical-migration.ts`).
//
// Historical regressions (#63, #91, #103) came from hand-synced status tables drifting across
// import pipelines: unknown/empty statuses leaking live as published, or spam+deleted records
// dropping their `heldBackAs` mark. Keeping one exhaustive classifier here prevents divergence.
import type { HeldBackAs } from "./publication.ts";

export type CsvImportSourceStatus = "published" | "hidden" | "pending" | "archived" | "rejected";
export type CanonicalTargetState = "pending" | "published" | "unpublished";

/** Explicitly approved vendor statuses across all import pipelines. */
export const PUBLISHED_IMPORT_STATUSES = ["published", "approved", "ok", "active"] as const;

/** Additional vendor-curated approval labels recognized in CSV exports (e.g. Judge.me `curated`). */
export const CSV_FEATURED_PUBLISHED_STATUSES = ["featured"] as const;

/** Explicit in-review statuses that enter the timed moderation queue (`heldBackAs = null`). */
export const EXPLICIT_PENDING_IMPORT_STATUSES = ["pending", "not-yet", "in_review"] as const;

/** Vendor moderation labels held indefinitely as `rejected` until a person publishes here. */
export const REJECTED_IMPORT_STATUSES = ["rejected", "declined"] as const;

/** Vendor moderation labels held indefinitely as `archived` until a person publishes here. */
export const ARCHIVED_IMPORT_STATUSES = ["archived"] as const;

/** Vendor moderation labels held indefinitely as `hidden` until a person publishes here. */
export const HIDDEN_IMPORT_STATUSES = ["hidden", "spam", "flagged", "unpublished"] as const;

/** Deletion/tombstone status labels. */
export const DELETED_IMPORT_STATUSES = ["deleted", "removed"] as const;

const PUBLISHED_SET = new Set<string>(PUBLISHED_IMPORT_STATUSES);
const CSV_FEATURED_SET = new Set<string>(CSV_FEATURED_PUBLISHED_STATUSES);
const EXPLICIT_PENDING_SET = new Set<string>(EXPLICIT_PENDING_IMPORT_STATUSES);
const REJECTED_SET = new Set<string>(REJECTED_IMPORT_STATUSES);
const ARCHIVED_SET = new Set<string>(ARCHIVED_IMPORT_STATUSES);
const HIDDEN_SET = new Set<string>(HIDDEN_IMPORT_STATUSES);
const DELETED_SET = new Set<string>(DELETED_IMPORT_STATUSES);

export type ImportStatusClassification =
  | { readonly kind: "missing" }
  | { readonly kind: "published" }
  | { readonly kind: "pending" }
  | { readonly kind: "held_back"; readonly heldBackAs: HeldBackAs }
  | { readonly kind: "deleted" }
  | { readonly kind: "unknown" };

export function classifyImportStatus(
  raw: string | null | undefined,
  options: { readonly allowFeaturedAsPublished?: boolean } = {},
): ImportStatusClassification {
  if (raw === undefined || raw === null) return { kind: "missing" };
  const s = raw.trim().toLowerCase();
  if (s === "") return { kind: "missing" };
  if (
    PUBLISHED_SET.has(s) ||
    (options.allowFeaturedAsPublished === true && CSV_FEATURED_SET.has(s))
  )
    return { kind: "published" };
  if (EXPLICIT_PENDING_SET.has(s)) return { kind: "pending" };
  if (REJECTED_SET.has(s)) return { kind: "held_back", heldBackAs: "rejected" };
  if (ARCHIVED_SET.has(s)) return { kind: "held_back", heldBackAs: "archived" };
  if (HIDDEN_SET.has(s)) return { kind: "held_back", heldBackAs: "hidden" };
  if (DELETED_SET.has(s)) return { kind: "deleted" };
  return { kind: "unknown" };
}

/**
 * Where a ready row lands: published, waiting in timed moderation with an automatic deadline, or
 * held offline until a person publishes it. Preview, import report and re-moderation share it.
 */
export type ImportOutcome = "published" | "pending" | "held";

export function importOutcome(sourceStatus: CsvImportSourceStatus | string): ImportOutcome {
  if (sourceStatus === "published") return "published";
  return sourceStatus === "pending" ? "pending" : "held";
}

export function isExplicitPendingImportStatus(raw: string | null | undefined): boolean {
  return classifyImportStatus(raw).kind === "pending";
}

/**
 * The status of a row in any of the CSV formats. Only an explicit approval label publishes. A
 * missing status column, a blank cell and a label no vendor documents all hold the review as
 * `hidden`, offline until a person publishes it, so the deadline sweep never publishes it.
 * Explicit pending labels wait in the timed queue.
 */
export function normalizeCsvImportStatus(raw: string | undefined): CsvImportSourceStatus {
  const classified = classifyImportStatus(raw, { allowFeaturedAsPublished: true });
  switch (classified.kind) {
    case "published":
      return "published";
    case "pending":
      return "pending";
    case "held_back":
      return classified.heldBackAs;
    case "deleted":
    case "missing":
    case "unknown":
      return "hidden";
  }
}

/** The label confirms nothing: no status column, a blank cell, or a label no vendor documents. */
export function isUnconfirmedCsvImportStatus(raw: string | undefined): boolean {
  const { kind } = classifyImportStatus(raw, { allowFeaturedAsPublished: true });
  return kind === "missing" || kind === "unknown";
}

/** Yes/no columns that keep a review offline whatever its status column says. */
const RESTRICTIVE_FLAG_COLUMNS: Readonly<Record<string, HeldBackAs>> = {
  deleted: "hidden",
  is_deleted: "hidden",
  isdeleted: "hidden",
  removed: "hidden",
  is_removed: "hidden",
  spam: "hidden",
  is_spam: "hidden",
  hidden: "hidden",
  is_hidden: "hidden",
  ishidden: "hidden",
  archived: "archived",
  is_archived: "archived",
  isarchived: "archived",
  rejected: "rejected",
  is_rejected: "rejected",
};

const NOT_SET = /^(?:false|f|no|n|0|none)$/i;

/**
 * The hold a restrictive yes/no column asks for. It outranks a published or curated status. A
 * value that is neither clearly yes nor clearly no holds the review too.
 */
export function restrictiveFlagHold(
  record: Readonly<Record<string, string | undefined>>,
): HeldBackAs | null {
  for (const [column, mark] of Object.entries(RESTRICTIVE_FLAG_COLUMNS)) {
    const value = record[column]?.trim();
    if (value && !NOT_SET.test(value)) return mark;
  }
  return null;
}

/** Only the vendor's explicit status label, before importer holds and legacy defaults. */
export function explicitCsvImportStatus(
  raw: string | undefined,
): CsvImportSourceStatus | undefined {
  if (!raw) return undefined;
  const classified = classifyImportStatus(raw, { allowFeaturedAsPublished: true });
  switch (classified.kind) {
    case "published":
      return "published";
    case "pending":
      return "pending";
    case "held_back":
      return classified.heldBackAs;
    case "deleted":
      return "hidden";
    case "missing":
    case "unknown":
      return undefined;
  }
}

export interface CanonicalImportStatusResolution {
  readonly isDeleted: boolean;
  readonly targetState: CanonicalTargetState;
  readonly heldBackAs: HeldBackAs | null;
}

/**
 * Maps a canonical migration record's `(status, is_deleted)` pair using the shared status
 * classifier:
 * - Only explicit approval labels become `published`.
 * - Missing or unknown statuses fail closed to `pending` with `heldBackAs: "hidden"`.
 * - Explicit pending labels wait in the timed queue (`heldBackAs: null`).
 * - A tombstone status alone (`deleted`/`removed`) sets `unpublished` with `heldBackAs: null` so
 *   it neither invents nor clears a prior hold.
 * - Any record that is BOTH deleted and held-back (e.g. `status: "spam", is_deleted: true`) keeps
 *   its `heldBackAs` mark while moving to `unpublished`, so a later approval never auto-publishes.
 */
export function resolveCanonicalImportStatus(
  rawStatus: string | null | undefined,
  isDeletedFlag: boolean,
): CanonicalImportStatusResolution {
  const classified = classifyImportStatus(rawStatus);
  const isDeleted = isDeletedFlag || classified.kind === "deleted";

  if (classified.kind === "deleted") {
    return { isDeleted: true, targetState: "unpublished", heldBackAs: null };
  }

  let base: { readonly targetState: CanonicalTargetState; readonly heldBackAs: HeldBackAs | null };
  switch (classified.kind) {
    case "published":
      base = { targetState: "published", heldBackAs: null };
      break;
    case "pending":
      base = { targetState: "pending", heldBackAs: null };
      break;
    case "held_back":
      base = { targetState: "pending", heldBackAs: classified.heldBackAs };
      break;
    case "missing":
    case "unknown":
      base = { targetState: "pending", heldBackAs: "hidden" };
      break;
  }

  return isDeleted
    ? { isDeleted: true, targetState: "unpublished", heldBackAs: base.heldBackAs }
    : { isDeleted: false, ...base };
}

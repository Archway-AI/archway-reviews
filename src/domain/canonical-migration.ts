import {
  bodyHash,
  hasNul,
  parseAuthorDisplayName,
  parseReviewContent,
  type ReviewContent,
} from "./content.ts";
import { okendoProductId } from "./import-key.ts";
import { assertSafeJsonStructure } from "./json-structure.ts";
import { isRecord } from "./policy.ts";
import { cleanProductName } from "./product-name.ts";
import type { HeldBackAs, PublicationState } from "./publication.ts";
import { err, ok, type Result } from "./result.ts";

export const CANONICAL_MIGRATION_CONTRACT_VERSION = "archway.migration.v1" as const;

export const CANONICAL_MIGRATION_ENTITY_TYPES = [
  "order",
  "customer",
  "event",
  "subscription",
  "ticket",
  "review",
] as const;
export type CanonicalMigrationEntityType = (typeof CANONICAL_MIGRATION_ENTITY_TYPES)[number];

/** Matches `$defs.nullableTimestamp` in `archway-migration-v1.schema.json` verbatim. */
export const CANONICAL_MIGRATION_TIMESTAMP_RE =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}(:?[0-9]{2})?)?$/;

const TIMESTAMP_PARTS_RE =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]+))?(?:(Z)|([+-])([0-9]{2})(?::?([0-9]{2}))?)?$/;

const DECIMAL_STRING_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

export const MAX_CANONICAL_NDJSON_BYTES = 12 * 1024 * 1024;
export const MAX_CANONICAL_LINE_BYTES = 256 * 1024;
export const MAX_CANONICAL_RECORDS_PER_BATCH = 5000;
export const MAX_CANONICAL_ERRORS = 500;

export type NullableString = string | null;
export type NullableInteger = number | null;
export type NullableNumber = number | string | null;
export type NullableBoolean = boolean | null;
export type NullableTimestamp = string | null;
export type NullableJsonObject = string | Readonly<Record<string, unknown>> | null;
export type NullableJsonArray = string | readonly unknown[] | null;

export interface CanonicalMigrationEnvelope {
  readonly contract_version: typeof CANONICAL_MIGRATION_CONTRACT_VERSION;
  readonly external_id: string;
  readonly source_updated_at: NullableTimestamp;
  readonly source_created_at: NullableTimestamp;
  readonly is_deleted: boolean;
}

export interface CanonicalOrderRecord extends CanonicalMigrationEnvelope {
  readonly entity_type: "order";
  readonly source_system: "shopify";
  readonly order_number: NullableInteger;
  readonly order_name: NullableString;
  readonly customer_external_id: NullableString;
  readonly email: NullableString;
  readonly currency: NullableString;
  readonly subtotal_minor: NullableInteger;
  readonly tax_minor: NullableInteger;
  readonly shipping_minor: NullableInteger;
  readonly discount_minor: NullableInteger;
  readonly total_minor: NullableInteger;
  readonly financial_status: NullableString;
  readonly fulfillment_status: NullableString;
  readonly cancelled_at: NullableTimestamp;
  readonly closed_at: NullableTimestamp;
  readonly tags: NullableString;
  readonly note: NullableString;
  readonly payload_json: NullableJsonObject;
}

export interface CanonicalCustomerRecord extends CanonicalMigrationEnvelope {
  readonly entity_type: "customer";
  readonly source_system: "shopify" | "klaviyo";
  readonly email: NullableString;
  readonly phone: NullableString;
  readonly first_name: NullableString;
  readonly last_name: NullableString;
  readonly accepts_email_marketing: NullableBoolean;
  readonly accepts_sms_marketing: NullableBoolean;
  readonly orders_count: NullableInteger;
  readonly total_spent_minor: NullableInteger;
  readonly currency: NullableString;
  readonly tags: NullableString;
  readonly default_address_json: NullableJsonObject;
  readonly payload_json: NullableJsonObject;
}

export interface CanonicalEventRecord extends CanonicalMigrationEnvelope {
  readonly entity_type: "event";
  readonly source_system: "klaviyo";
  readonly event_name: NullableString;
  readonly metric_external_id: NullableString;
  readonly person_external_id: NullableString;
  readonly campaign_external_id: NullableString;
  readonly flow_external_id: NullableString;
  readonly flow_message_external_id: NullableString;
  readonly occurred_at: NullableTimestamp;
  readonly value_amount: NullableNumber;
  readonly properties_json: NullableJsonObject;
}

export interface CanonicalSubscriptionRecord extends CanonicalMigrationEnvelope {
  readonly entity_type: "subscription";
  readonly source_system: "recharge";
  readonly customer_external_id: NullableString;
  readonly address_external_id: NullableString;
  readonly email: NullableString;
  readonly status: NullableString;
  readonly sku: NullableString;
  readonly product_title: NullableString;
  readonly variant_title: NullableString;
  readonly quantity: NullableInteger;
  readonly price_minor: NullableInteger;
  readonly currency: NullableString;
  readonly charge_interval_frequency: NullableInteger;
  readonly order_interval_unit: NullableString;
  readonly next_charge_scheduled_at: NullableTimestamp;
  readonly cancelled_at: NullableTimestamp;
  readonly cancellation_reason: NullableString;
  readonly payload_json: NullableJsonObject;
}

export interface CanonicalTicketRecord extends CanonicalMigrationEnvelope {
  readonly entity_type: "ticket";
  readonly source_system: "gorgias";
  readonly customer_external_id: NullableString;
  readonly customer_email: NullableString;
  readonly subject: NullableString;
  readonly channel: NullableString;
  readonly status: NullableString;
  readonly priority: NullableString;
  readonly assignee_email: NullableString;
  readonly tags_json: NullableJsonArray;
  readonly closed_at: NullableTimestamp;
  readonly last_message_at: NullableTimestamp;
  readonly payload_json: NullableJsonObject;
}

export interface CanonicalReviewRecord extends CanonicalMigrationEnvelope {
  readonly entity_type: "review";
  readonly source_system: "okendo";
  readonly product_external_id: NullableString;
  readonly product_name: NullableString;
  readonly reviewer_display_name: NullableString;
  readonly reviewer_email: NullableString;
  readonly rating: NullableInteger;
  readonly title: NullableString;
  readonly body: NullableString;
  readonly status: NullableString;
  readonly sentiment: NullableString;
  readonly verified_buyer: NullableBoolean;
  readonly tags_json: NullableJsonArray;
  readonly payload_json: NullableJsonObject;
}

export type CanonicalMigrationRecord =
  | CanonicalOrderRecord
  | CanonicalCustomerRecord
  | CanonicalEventRecord
  | CanonicalSubscriptionRecord
  | CanonicalTicketRecord
  | CanonicalReviewRecord;

export interface ParsedCanonicalTimestamp {
  readonly date: Date;
  readonly isoMicros: string;
  readonly epochMicros: bigint;
}

export type CanonicalImportErrorCode =
  | "malformed_json"
  | "line_too_large"
  | "schema_validation_failed"
  | "unsupported_entity_type"
  | "invalid_review_content"
  | "shared_source_review";

/** Strictly PII-free error record returned in `errors`. Never echoes raw record values. */
export interface CanonicalImportError {
  readonly index: number;
  readonly line?: number;
  readonly code: CanonicalImportErrorCode;
  readonly field?: string;
  readonly message: string;
}

export interface CanonicalImportSummary {
  readonly accepted: number;
  readonly created: number;
  readonly updated: number;
  readonly skippedStale: number;
  /** Records for a review that a person rejected or took offline here. Their decision stands. */
  readonly skippedDecided: number;
  readonly rejected: number;
  readonly errors: readonly CanonicalImportError[];
}

export interface CanonicalValidationFailure {
  readonly field: string;
  readonly message: string;
}

/**
 * Parses a UTC ISO-8601 / RFC 3339 or SQL timestamp exported by BigQuery, PostgreSQL, or DuckDB
 * (for example `2026-10-01T12:34:56Z` or `2026-10-01 12:34:56+00`). Rejects calendar rollovers
 * and out-of-range offsets. Bare timestamps without a timezone suffix are interpreted as UTC.
 */
export function parseCanonicalTimestamp(raw: string): ParsedCanonicalTimestamp | null {
  if (!CANONICAL_MIGRATION_TIMESTAMP_RE.test(raw)) return null;
  const m = TIMESTAMP_PARTS_RE.exec(raw);
  if (m === null) return null;

  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const fracRaw = m[7] ?? "";
  const tzSign = m[9];
  const offsetHour = m[10] !== undefined ? Number(m[10]) : 0;
  const offsetMinute = m[11] !== undefined ? Number(m[11]) : 0;

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    return null;
  }

  const localSec = new Date(0);
  localSec.setUTCFullYear(year, month - 1, day);
  localSec.setUTCHours(hour, minute, second, 0);
  if (
    localSec.getUTCFullYear() !== year ||
    localSec.getUTCMonth() !== month - 1 ||
    localSec.getUTCDate() !== day
  ) {
    return null;
  }

  const offsetMs =
    tzSign === undefined
      ? 0
      : (offsetHour * 60 + offsetMinute) * 60_000 * (tzSign === "-" ? -1 : 1);
  const utcSecondMs = localSec.getTime() - offsetMs;
  if (!Number.isFinite(utcSecondMs)) return null;

  const subMicros = fracRaw === "" ? 0 : Number(fracRaw.slice(0, 6).padEnd(6, "0"));
  const subMs = Math.floor(subMicros / 1000);
  const date = new Date(utcSecondMs + subMs);
  if (!Number.isFinite(date.getTime())) return null;

  const isoPrefix = new Date(utcSecondMs).toISOString().slice(0, 19);
  const isoMicros = `${isoPrefix}.${String(subMicros).padStart(6, "0")}Z`;
  const epochMicros = BigInt(utcSecondMs) * 1000n + BigInt(subMicros);

  return { date, isoMicros, epochMicros };
}

type FieldKind =
  | "nullableString"
  | "nullableInteger"
  | "nullableNumber"
  | "nullableBoolean"
  | "nullableTimestamp"
  | "nullableJsonObject"
  | "nullableJsonArray";

interface EntitySpec {
  readonly sourceSystems: readonly string[];
  readonly fields: Readonly<Record<string, FieldKind>>;
  readonly allowedKeys: ReadonlySet<string>;
}

const ENVELOPE_KEYS = [
  "contract_version",
  "entity_type",
  "source_system",
  "external_id",
  "source_updated_at",
  "source_created_at",
  "is_deleted",
] as const;

function buildSpec(
  sourceSystems: readonly string[],
  fields: Readonly<Record<string, FieldKind>>,
): EntitySpec {
  return {
    sourceSystems,
    fields,
    allowedKeys: new Set([...ENVELOPE_KEYS, ...Object.keys(fields)]),
  };
}

const ENTITY_SPECS: Readonly<Record<CanonicalMigrationEntityType, EntitySpec>> = {
  order: buildSpec(["shopify"], {
    order_number: "nullableInteger",
    order_name: "nullableString",
    customer_external_id: "nullableString",
    email: "nullableString",
    currency: "nullableString",
    subtotal_minor: "nullableInteger",
    tax_minor: "nullableInteger",
    shipping_minor: "nullableInteger",
    discount_minor: "nullableInteger",
    total_minor: "nullableInteger",
    financial_status: "nullableString",
    fulfillment_status: "nullableString",
    cancelled_at: "nullableTimestamp",
    closed_at: "nullableTimestamp",
    tags: "nullableString",
    note: "nullableString",
    payload_json: "nullableJsonObject",
  }),
  customer: buildSpec(["shopify", "klaviyo"], {
    email: "nullableString",
    phone: "nullableString",
    first_name: "nullableString",
    last_name: "nullableString",
    accepts_email_marketing: "nullableBoolean",
    accepts_sms_marketing: "nullableBoolean",
    orders_count: "nullableInteger",
    total_spent_minor: "nullableInteger",
    currency: "nullableString",
    tags: "nullableString",
    default_address_json: "nullableJsonObject",
    payload_json: "nullableJsonObject",
  }),
  event: buildSpec(["klaviyo"], {
    event_name: "nullableString",
    metric_external_id: "nullableString",
    person_external_id: "nullableString",
    campaign_external_id: "nullableString",
    flow_external_id: "nullableString",
    flow_message_external_id: "nullableString",
    occurred_at: "nullableTimestamp",
    value_amount: "nullableNumber",
    properties_json: "nullableJsonObject",
  }),
  subscription: buildSpec(["recharge"], {
    customer_external_id: "nullableString",
    address_external_id: "nullableString",
    email: "nullableString",
    status: "nullableString",
    sku: "nullableString",
    product_title: "nullableString",
    variant_title: "nullableString",
    quantity: "nullableInteger",
    price_minor: "nullableInteger",
    currency: "nullableString",
    charge_interval_frequency: "nullableInteger",
    order_interval_unit: "nullableString",
    next_charge_scheduled_at: "nullableTimestamp",
    cancelled_at: "nullableTimestamp",
    cancellation_reason: "nullableString",
    payload_json: "nullableJsonObject",
  }),
  ticket: buildSpec(["gorgias"], {
    customer_external_id: "nullableString",
    customer_email: "nullableString",
    subject: "nullableString",
    channel: "nullableString",
    status: "nullableString",
    priority: "nullableString",
    assignee_email: "nullableString",
    tags_json: "nullableJsonArray",
    closed_at: "nullableTimestamp",
    last_message_at: "nullableTimestamp",
    payload_json: "nullableJsonObject",
  }),
  review: buildSpec(["okendo"], {
    product_external_id: "nullableString",
    product_name: "nullableString",
    reviewer_display_name: "nullableString",
    reviewer_email: "nullableString",
    rating: "nullableInteger",
    title: "nullableString",
    body: "nullableString",
    status: "nullableString",
    sentiment: "nullableString",
    verified_buyer: "nullableBoolean",
    tags_json: "nullableJsonArray",
    payload_json: "nullableJsonObject",
  }),
};

function validateField(
  field: string,
  value: unknown,
  kind: FieldKind,
): CanonicalValidationFailure | null {
  switch (kind) {
    case "nullableString":
      if (value === null || typeof value === "string") return null;
      return { field, message: "Expected string or null" };
    case "nullableInteger":
      if (value === null || (typeof value === "number" && Number.isSafeInteger(value))) return null;
      return { field, message: "Expected integer or null" };
    case "nullableNumber":
      if (
        value === null ||
        (typeof value === "number" && Number.isFinite(value)) ||
        (typeof value === "string" && DECIMAL_STRING_RE.test(value.trim()))
      ) {
        return null;
      }
      return { field, message: "Expected finite number, decimal string, or null" };
    case "nullableBoolean":
      if (value === null || typeof value === "boolean") return null;
      return { field, message: "Expected boolean or null" };
    case "nullableTimestamp":
      if (value === null) return null;
      if (typeof value !== "string" || parseCanonicalTimestamp(value) === null) {
        return { field, message: "Expected canonical UTC timestamp string or null" };
      }
      return null;
    case "nullableJsonObject":
      if (value === null) return null;
      if (typeof value === "object") {
        if (!Array.isArray(value)) return null;
        return { field, message: "Expected JSON object, JSON object string, or null" };
      }
      if (typeof value === "string") {
        try {
          const parsed: unknown = JSON.parse(value);
          if (isRecord(parsed) && assertSafeJsonStructure(parsed).ok) return null;
        } catch {
          // fall through
        }
      }
      return { field, message: "Expected JSON object, JSON object string, or null" };
    case "nullableJsonArray":
      if (value === null || Array.isArray(value)) return null;
      if (typeof value === "string") {
        try {
          const parsed: unknown = JSON.parse(value);
          if (Array.isArray(parsed) && assertSafeJsonStructure(parsed).ok) return null;
        } catch {
          // fall through
        }
      }
      return { field, message: "Expected JSON array, JSON array string, or null" };
  }
}

/**
 * Validates an unknown JSON value against the `archway.migration.v1` Draft 2020-12 JSON Schema
 * across all six entity types, enforcing `additionalProperties: false`, required fields, exact
 * `(entity_type, source_system)` pairings, and strict scalar/timestamp/JSON types.
 */
export function validateCanonicalMigrationRecord(
  input: unknown,
): Result<CanonicalMigrationRecord, CanonicalValidationFailure> {
  if (!isRecord(input)) {
    return err({ field: "$", message: "Record must be a JSON object" });
  }
  const safe = assertSafeJsonStructure(input);
  if (!safe.ok) {
    return err({ field: "$", message: "Record exceeds JSON nesting or node limits" });
  }

  if (input.contract_version !== CANONICAL_MIGRATION_CONTRACT_VERSION) {
    return err({
      field: "contract_version",
      message: `contract_version must be "${CANONICAL_MIGRATION_CONTRACT_VERSION}"`,
    });
  }

  const entityType = input.entity_type;
  if (
    typeof entityType !== "string" ||
    !(CANONICAL_MIGRATION_ENTITY_TYPES as readonly string[]).includes(entityType)
  ) {
    return err({
      field: "entity_type",
      message: "entity_type must be a valid archway.migration.v1 entity",
    });
  }
  const spec = ENTITY_SPECS[entityType as CanonicalMigrationEntityType];

  if (
    typeof input.source_system !== "string" ||
    !spec.sourceSystems.includes(input.source_system)
  ) {
    return err({
      field: "source_system",
      message: `source_system is invalid for entity_type "${entityType}"`,
    });
  }

  if (typeof input.external_id !== "string" || input.external_id.length < 1) {
    return err({ field: "external_id", message: "external_id must be a non-empty string" });
  }
  if (hasNul(input.external_id)) {
    return err({ field: "external_id", message: "external_id contains invalid control bytes" });
  }

  if (typeof input.is_deleted !== "boolean") {
    return err({ field: "is_deleted", message: "is_deleted must be a boolean" });
  }

  if (!Object.hasOwn(input, "source_updated_at")) {
    return err({ field: "source_updated_at", message: "Missing required property" });
  }
  const updatedErr = validateField(
    "source_updated_at",
    input.source_updated_at,
    "nullableTimestamp",
  );
  if (updatedErr) return err(updatedErr);

  if (!Object.hasOwn(input, "source_created_at")) {
    return err({ field: "source_created_at", message: "Missing required property" });
  }
  const createdErr = validateField(
    "source_created_at",
    input.source_created_at,
    "nullableTimestamp",
  );
  if (createdErr) return err(createdErr);

  // Enforce `additionalProperties: false` without echoing arbitrary keys that could hold PII.
  for (const key of Object.keys(input)) {
    if (!spec.allowedKeys.has(key)) {
      return err({
        field: "$additional",
        message: "Unexpected additional property is not allowed",
      });
    }
  }

  for (const [field, kind] of Object.entries(spec.fields)) {
    if (!Object.hasOwn(input, field)) {
      return err({ field, message: "Missing required property" });
    }
    const fieldErr = validateField(field, input[field], kind);
    if (fieldErr) return err(fieldErr);
  }

  return ok(input as unknown as CanonicalMigrationRecord);
}

export interface NormalizedCanonicalReview {
  readonly importKey: string;
  readonly sourceSystem: "okendo";
  readonly reviewSource: "import_okendo";
  readonly externalId: string;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
  readonly productName: string | null;
  readonly authorDisplayName: string | null;
  readonly authorEmail: string | null;
  readonly verifiedBuyer: boolean;
  /** The record's flag, or a status that says the same. */
  readonly isDeleted: boolean;
  readonly targetState: CanonicalTargetState;
  /** Set when the source kept the review off its pages. It then waits for a person. */
  readonly heldBackAs: HeldBackAs | null;
  readonly content: ReviewContent | null;
  readonly bodySha256: string | null;
  readonly sourceCreatedAt: ParsedCanonicalTimestamp | null;
  readonly sourceUpdatedAt: ParsedCanonicalTimestamp | null;
}

type CanonicalTargetState = "pending" | "published" | "unpublished";

function mapCanonicalReviewStatus(
  status: string,
  isDeleted: boolean,
): { readonly targetState: CanonicalTargetState; readonly heldBackAs: HeldBackAs | null } {
  const waits = (heldBackAs: HeldBackAs | null) => ({
    targetState: "pending" as const,
    heldBackAs,
  });
  // A tombstone alone conveys no moderation decision. It cannot clear an existing hold.
  if (isDeleted && (status === "deleted" || status === "removed"))
    return { targetState: "unpublished", heldBackAs: null };
  // A deletion can be reversed. Preserve any restriction for a later reimport.
  if (isDeleted) return { ...mapCanonicalReviewStatus(status, false), targetState: "unpublished" };
  if (status === "") return waits("hidden");
  if (status === "published" || status === "approved" || status === "ok" || status === "active") {
    return { targetState: "published", heldBackAs: null };
  }
  if (status === "rejected" || status === "declined") return waits("rejected");
  if (status === "archived") return waits("archived");
  if (
    status === "unpublished" ||
    status === "hidden" ||
    status === "flagged" ||
    status === "spam"
  ) {
    return waits("hidden");
  }
  return waits(["pending", "not-yet", "in_review"].includes(status) ? null : "hidden");
}

/**
 * Normalizes a schema-valid `CanonicalReviewRecord` into Archway Reviews domain fields.
 * Preserves `verified_buyer` and original `source_created_at` timestamps (FTC 16 CFR 465),
 * keys idempotently on `import_key = "<source_system>:<external_id>"`, and allows sparse
 * `is_deleted: true` tombstones when upstream content has been cleared.
 */
export function parseCanonicalReviewInput(
  record: CanonicalReviewRecord,
): Result<NormalizedCanonicalReview, CanonicalValidationFailure> {
  if (record.external_id.trim().length === 0) {
    return err({ field: "external_id", message: "external_id must not be blank" });
  }
  if (record.product_external_id !== null && hasNul(record.product_external_id)) {
    return err({
      field: "product_external_id",
      message: "product_external_id contains invalid control bytes",
    });
  }
  if (record.reviewer_email !== null && hasNul(record.reviewer_email)) {
    return err({
      field: "reviewer_email",
      message: "reviewer_email contains invalid control bytes",
    });
  }

  const status = record.status?.trim().toLowerCase() ?? "";
  const isDeleted = record.is_deleted || status === "deleted" || status === "removed";

  const trimmedProductId = okendoProductId(record.product_external_id?.trim() ?? "") || null;
  const subjectKind: "product" | "store" = trimmedProductId !== null ? "product" : "store";

  const parsedName = parseAuthorDisplayName(record.reviewer_display_name);
  if (!parsedName.ok) {
    return err({
      field: "reviewer_display_name",
      message: "reviewer_display_name is invalid or exceeds 100 characters",
    });
  }

  const sourceCreatedAt =
    record.source_created_at !== null ? parseCanonicalTimestamp(record.source_created_at) : null;
  const sourceUpdatedAt =
    record.source_updated_at !== null ? parseCanonicalTimestamp(record.source_updated_at) : null;

  let content: ReviewContent | null = null;
  let bodySha256: string | null = null;
  const hasSparseDeletedContent =
    isDeleted && (record.rating === null || record.body === null || record.body.trim() === "");

  if (hasSparseDeletedContent) {
    if (
      (record.body !== null && hasNul(record.body)) ||
      (record.title !== null && hasNul(record.title))
    ) {
      return err({ field: "body", message: "Review content contains invalid control bytes" });
    }
    if (record.rating !== null && (record.rating < 1 || record.rating > 5)) {
      return err({ field: "rating", message: "rating must be an integer between 1 and 5" });
    }
  } else {
    if (record.rating === null || record.rating < 1 || record.rating > 5) {
      return err({ field: "rating", message: "rating must be an integer between 1 and 5" });
    }
    if (record.body === null) {
      return err({ field: "body", message: "body is required for non-deleted reviews" });
    }
    const parsedContent = parseReviewContent({
      title: record.title,
      body: record.body,
      rating: record.rating,
    });
    if (!parsedContent.ok) {
      const field =
        parsedContent.error === "rating_out_of_range"
          ? "rating"
          : parsedContent.error === "title_too_long"
            ? "title"
            : "body";
      return err({ field, message: `Invalid review content (${parsedContent.error})` });
    }
    content = parsedContent.value;
    bodySha256 = bodyHash(content.body);
  }

  return ok({
    importKey: `${record.source_system}:${record.external_id}`,
    sourceSystem: record.source_system,
    reviewSource: "import_okendo",
    externalId: record.external_id,
    subjectKind,
    productId: trimmedProductId,
    productName: cleanProductName(record.product_name),
    authorDisplayName: parsedName.value,
    authorEmail: record.reviewer_email?.trim() || null,
    verifiedBuyer: record.verified_buyer === true,
    isDeleted,
    ...mapCanonicalReviewStatus(status, isDeleted),
    content,
    bodySha256,
    sourceCreatedAt,
    sourceUpdatedAt,
  });
}

export interface ExistingCanonicalWatermark {
  readonly state: PublicationState;
  readonly sourceUpdatedAtMicros: bigint | null;
  readonly updatedAtMicros: bigint;
}

/**
 * Monotonic watermark guard for canonical backfill upserts:
 * - Never resurrects an `erased` review.
 * - Never overwrites an existing review when incoming `source_updated_at` is null.
 * - Compares incoming `source_updated_at` against `max(existing.source_updated_at, existing.updated_at)`
 *   so equal/older historical backfills never overwrite newer historical OR locally moderated reviews.
 */
export function shouldApplyCanonicalUpdate(
  existing: ExistingCanonicalWatermark,
  incomingSourceUpdatedAtMicros: bigint | null,
): boolean {
  if (existing.state === "erased") return false;
  if (incomingSourceUpdatedAtMicros === null) return false;
  const watermark =
    existing.sourceUpdatedAtMicros !== null &&
    existing.sourceUpdatedAtMicros > existing.updatedAtMicros
      ? existing.sourceUpdatedAtMicros
      : existing.updatedAtMicros;
  return incomingSourceUpdatedAtMicros > watermark;
}

export type CanonicalRawInputItem =
  | { readonly index: number; readonly line?: number; readonly ok: true; readonly value: unknown }
  | {
      readonly index: number;
      readonly line?: number;
      readonly ok: false;
      readonly error: CanonicalImportError;
    };

export type ParseNdjsonResult =
  | { readonly ok: true; readonly items: readonly CanonicalRawInputItem[] }
  | { readonly ok: false; readonly code: "batch_limit_exceeded"; readonly maxRecords: number };

const utf8Encoder = new TextEncoder();

/**
 * Splits and parses an NDJSON text payload into bounded raw input items, isolating malformed
 * JSON lines and oversized lines without aborting valid records. Blank lines are ignored.
 */
export function parseCanonicalNdjson(
  text: string,
  options: { readonly maxRecords?: number; readonly maxLineBytes?: number } = {},
): ParseNdjsonResult {
  const maxRecords = options.maxRecords ?? MAX_CANONICAL_RECORDS_PER_BATCH;
  const maxLineBytes = options.maxLineBytes ?? MAX_CANONICAL_LINE_BYTES;
  const cleanText = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rawLines = cleanText.split("\n");
  const items: CanonicalRawInputItem[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i] ?? "";
    const trimmed = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (trimmed.trim().length === 0) continue;

    if (items.length >= maxRecords) {
      return { ok: false, code: "batch_limit_exceeded", maxRecords };
    }
    const index = items.length;
    const line = i + 1;

    if (utf8Encoder.encode(trimmed).byteLength > maxLineBytes) {
      items.push({
        index,
        line,
        ok: false,
        error: {
          index,
          line,
          code: "line_too_large",
          message: `NDJSON line exceeds ${maxLineBytes} byte limit`,
        },
      });
      continue;
    }

    try {
      const parsed: unknown = JSON.parse(trimmed);
      items.push({ index, line, ok: true, value: parsed });
    } catch {
      items.push({
        index,
        line,
        ok: false,
        error: {
          index,
          line,
          code: "malformed_json",
          message: "Line is not valid JSON",
        },
      });
    }
  }

  return { ok: true, items };
}

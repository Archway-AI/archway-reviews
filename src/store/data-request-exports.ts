import { randomUUID } from "node:crypto";
import type pg from "pg";
import { ReviewError } from "../domain/errors.ts";
import { isUuid } from "../domain/uuid.ts";
import { requiredRow, withTenantTransaction, type Db } from "./db.ts";

/** An assembled `customers/data_request` export, held for the merchant until `expiresAt`. */
export interface DataRequestExportSummary {
  readonly id: string;
  readonly tenantId: string;
  readonly shopifyDataRequestId: string | null;
  readonly reviewCount: number;
  readonly questionCount: number;
  readonly samplingCount: number;
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

export interface DataRequestExport extends DataRequestExportSummary {
  /** The export as JSON, read back parsed. */
  readonly payload: unknown;
}

export interface NewDataRequestExport extends Omit<DataRequestExport, "id"> {
  /** The customer the export describes. `customers/redact` deletes the export by it. */
  readonly customerId?: string | null;
  /** Hex HMAC of the request's email. `customers/redact` also deletes the export by it. */
  readonly emailHmac?: string | null;
}

export interface DataRequestExportPage {
  readonly exports: readonly DataRequestExportSummary[];
  /** Pass back as `cursor` for the next page. Null on the last page. */
  readonly nextCursor: string | null;
}

const SUMMARY_COLUMNS = `
  id, tenant_id as "tenantId", shopify_data_request_id as "shopifyDataRequestId",
  review_count as "reviewCount", question_count as "questionCount",
  sampling_count as "samplingCount", created_at as "createdAt", expires_at as "expiresAt"`;

export async function saveDataRequestExport(
  pool: pg.Pool,
  input: NewDataRequestExport,
): Promise<DataRequestExport> {
  return withTenantTransaction(pool, input.tenantId, async (db) => {
    const { rows } = await db.query<DataRequestExport>(
      `insert into customer_data_request_export
         (id, tenant_id, shopify_data_request_id, payload_json, review_count, question_count,
          sampling_count, created_at, expires_at, customer_id, email_hmac)
       values ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, decode($11, 'hex'))
       returning ${SUMMARY_COLUMNS}, payload_json as payload`,
      [
        randomUUID(),
        input.tenantId,
        input.shopifyDataRequestId,
        JSON.stringify(input.payload),
        input.reviewCount,
        input.questionCount,
        input.samplingCount,
        input.createdAt,
        input.expiresAt,
        input.customerId ?? null,
        input.emailHmac ?? null,
      ],
    );
    return requiredRow(rows);
  });
}

function encodeCursor(row: DataRequestExportSummary): string {
  return Buffer.from(JSON.stringify([row.createdAt.toISOString(), row.id])).toString("base64url");
}

function decodeCursor(cursor: string): { readonly createdAt: Date; readonly id: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    parsed = null;
  }
  if (Array.isArray(parsed) && parsed.length === 2) {
    const [at, id] = parsed as unknown[];
    const createdAt = typeof at === "string" ? new Date(at) : null;
    if (createdAt && createdAt.toISOString() === at && typeof id === "string" && isUuid(id)) {
      return { createdAt, id };
    }
  }
  throw new ReviewError("invalid_command", { field: "cursor" });
}

/** One page of the tenant's unexpired exports, newest first, without their payloads. */
export async function listDataRequestExports(
  pool: pg.Pool,
  tenantId: string,
  now: Date,
  options: { readonly limit?: number; readonly cursor?: string | null } = {},
): Promise<DataRequestExportPage> {
  const limit = options.limit ?? 50;
  const after = options.cursor ? decodeCursor(options.cursor) : null;
  return withTenantTransaction(pool, tenantId, async (db) => {
    const { rows } = await db.query<DataRequestExportSummary>(
      `select ${SUMMARY_COLUMNS}
       from customer_data_request_export
       where tenant_id = $1 and expires_at > $2
         and ($4::timestamptz is null or created_at < $4 or (created_at = $4 and id > $5::uuid))
       order by created_at desc, id
       limit $3`,
      [tenantId, now, limit + 1, after?.createdAt ?? null, after?.id ?? null],
    );
    const exports = rows.slice(0, limit);
    const last = exports.at(-1);
    return { exports, nextCursor: rows.length > limit && last ? encodeCursor(last) : null };
  });
}

/** One unexpired export of the tenant, or null. */
export async function getDataRequestExport(
  pool: pg.Pool,
  tenantId: string,
  id: string,
  now: Date,
): Promise<DataRequestExport | null> {
  if (!isUuid(id)) return null;
  return withTenantTransaction(pool, tenantId, async (db) => {
    const { rows } = await db.query<DataRequestExport>(
      `select ${SUMMARY_COLUMNS}, payload_json as payload
       from customer_data_request_export
       where tenant_id = $1 and id = $2 and expires_at > $3`,
      [tenantId, id, now],
    );
    return rows[0] ?? null;
  });
}

/**
 * Deletes up to `limit` of the tenant's exports that expired by `now` and returns the count.
 * Forced row level security admits one tenant per transaction, so a sweep calls this per tenant.
 */
export async function pruneExpiredDataRequestExports(
  pool: pg.Pool,
  tenantId: string,
  now: Date,
  limit = 500,
): Promise<number> {
  return withTenantTransaction(pool, tenantId, async (db) => {
    const { rowCount } = await db.query(
      `delete from customer_data_request_export
       where ctid in (
         select ctid from customer_data_request_export
         where tenant_id = $1 and expires_at <= $2
         limit $3
       )`,
      [tenantId, now, limit],
    );
    return rowCount ?? 0;
  });
}

/**
 * Deletes every export held for a redacted customer, matched by customer id or by any of the
 * customer's hex email HMACs. Exports saved before migration 0073 carry the id only in the payload.
 */
export async function deleteDataRequestExportsForCustomer(
  db: Db,
  tenantId: string,
  customerId: string,
  emailHmacs: readonly string[],
): Promise<number> {
  const { rowCount } = await db.query(
    `delete from customer_data_request_export
     where tenant_id = $1
       and (customer_id = $2
            or email_hmac = any($3::bytea[])
            or (customer_id is null and payload_json->>'customerId' = $2))`,
    [
      tenantId,
      customerId,
      emailHmacs
        .filter((hmac) => /^[0-9a-f]{64}$/.test(hmac))
        .map((hmac) => Buffer.from(hmac, "hex")),
    ],
  );
  return rowCount ?? 0;
}

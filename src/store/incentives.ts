import type {
  IncentiveIssuance,
  IncentiveProgram,
  IncentiveProgramInput,
} from "../domain/incentives.ts";
import type { Db } from "./db.ts";

const PROGRAM_COLUMNS = `
  tenant_id as "tenantId", enabled, reward_type as "rewardType", reward_value as "rewardValue",
  currency_code as "currencyCode", min_order_cents as "minOrderCents", code_prefix as "codePrefix",
  expires_in_days as "expiresInDays", require_media as "requireMedia",
  disclosure_text as "disclosureText", updated_at as "updatedAt"`;

const ISSUANCE_COLUMNS = `
  id, tenant_id as "tenantId", review_id as "reviewId", reward_type as "rewardType",
  reward_value as "rewardValue", currency_code as "currencyCode", coupon_code as "couponCode",
  external_discount_id as "externalDiscountId", provider, state, issued_at as "issuedAt",
  expires_at as "expiresAt", revoked_at as "revokedAt", erased_at as "erasedAt"`;

export async function getProgram(db: Db, tenantId: string): Promise<IncentiveProgram | null> {
  const { rows } = await db.query<IncentiveProgram>(
    `select ${PROGRAM_COLUMNS} from incentive_program where tenant_id = $1`,
    [tenantId],
  );
  return rows[0] ?? null;
}

export async function upsertProgram(
  db: Db,
  tenantId: string,
  input: IncentiveProgramInput,
  now: Date,
): Promise<IncentiveProgram> {
  const { rows } = await db.query<IncentiveProgram>(
    `insert into incentive_program
       (tenant_id, enabled, reward_type, reward_value, currency_code, min_order_cents,
        code_prefix, expires_in_days, require_media, disclosure_text, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     on conflict (tenant_id) do update set
       enabled = excluded.enabled, reward_type = excluded.reward_type,
       reward_value = excluded.reward_value, currency_code = excluded.currency_code,
       min_order_cents = excluded.min_order_cents, code_prefix = excluded.code_prefix,
       expires_in_days = excluded.expires_in_days, require_media = excluded.require_media,
       disclosure_text = excluded.disclosure_text, updated_at = excluded.updated_at
     returning ${PROGRAM_COLUMNS}`,
    [
      tenantId,
      input.enabled,
      input.rewardType,
      input.rewardValue,
      input.currencyCode,
      input.minOrderCents,
      input.codePrefix,
      input.expiresInDays,
      input.requireMedia,
      input.disclosureText,
      now,
    ],
  );
  return rows[0]!;
}

export async function listIssuances(
  db: Db,
  tenantId: string,
  limit: number,
  offset: number,
): Promise<IncentiveIssuance[]> {
  const { rows } = await db.query<IncentiveIssuance>(
    `select ${ISSUANCE_COLUMNS} from incentive_issuance where tenant_id = $1
     order by issued_at desc, id desc limit $2 offset $3`,
    [tenantId, limit, offset],
  );
  return rows;
}

export async function lockReview(
  db: Db,
  tenantId: string,
  reviewId: string,
): Promise<{ state: string } | null> {
  const ids = [tenantId, reviewId];
  await db.query(
    `select pg_advisory_xact_lock(hashtextextended($1::uuid::text || ':' || $2::uuid::text, 0))`,
    ids,
  );
  const { rows } = await db.query<{ state: string }>(
    `select id, state, app_verification_status from review
     where tenant_id = $1 and id = $2 for update`,
    ids,
  );
  return rows[0] ?? null;
}

export async function getIssuance(
  db: Db,
  tenantId: string,
  reviewId: string,
): Promise<IncentiveIssuance | null> {
  const { rows } = await db.query<IncentiveIssuance>(
    `select ${ISSUANCE_COLUMNS} from incentive_issuance where tenant_id = $1 and review_id = $2`,
    [tenantId, reviewId],
  );
  return rows[0] ?? null;
}

export async function hasMedia(db: Db, tenantId: string, reviewId: string): Promise<boolean> {
  const { rows } = await db.query<{ present: boolean }>(
    `select exists (select 1 from review_media where tenant_id = $1 and review_id = $2) as present`,
    [tenantId, reviewId],
  );
  return rows[0]!.present;
}

export async function insertIssuance(
  db: Db,
  tenantId: string,
  input: Omit<IncentiveIssuance, "id" | "tenantId" | "state" | "revokedAt" | "erasedAt">,
): Promise<IncentiveIssuance> {
  const { rows } = await db.query<IncentiveIssuance>(
    `with disclosed as (
       update review set incentive = '{"kind":"coupon","disclosed":true}'::jsonb, updated_at = $9
       where tenant_id = $1 and id = $2 and state <> 'erased'
       returning tenant_id, id
     )
     insert into incentive_issuance
       (tenant_id, review_id, reward_type, reward_value, currency_code, coupon_code,
        external_discount_id, provider, state, issued_at, expires_at)
     select tenant_id, id, $3, $4, $5, $6, $7, $8, 'issued', $9, $10 from disclosed
     returning ${ISSUANCE_COLUMNS}`,
    [
      tenantId,
      input.reviewId,
      input.rewardType,
      input.rewardValue,
      input.currencyCode,
      input.couponCode,
      input.externalDiscountId,
      input.provider,
      input.issuedAt,
      input.expiresAt,
    ],
  );
  if (!rows[0]) throw new Error("Failed to disclose incentive on locked review");
  return rows[0];
}

export async function eraseIssuance(
  db: Db,
  tenantId: string,
  reviewId: string,
  now: Date,
): Promise<IncentiveIssuance | null> {
  const { rows } = await db.query<IncentiveIssuance>(
    `update incentive_issuance set state = 'erased', coupon_code = null, erased_at = $3
     where tenant_id = $1 and review_id = $2 and state <> 'erased'
     returning ${ISSUANCE_COLUMNS}`,
    [tenantId, reviewId, now],
  );
  return rows[0] ?? null;
}

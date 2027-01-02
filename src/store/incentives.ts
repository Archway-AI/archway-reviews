import { createHmac } from "node:crypto";
import {
  isRatingGatedCopy,
  normalizeIncentiveDisclosureForReward,
} from "../domain/incentive-disclosure.ts";
import {
  needsAmountReconciliation,
  presentationDisclosureFacts,
  withinRewardCap,
  type AmountUnitScale,
} from "../domain/incentive-program.ts";
import type { Keyring } from "../domain/keyring.ts";
import {
  LEGACY_OFFER_DISCLOSURE,
  type IncentiveDisclosureKind,
  type IncentiveIssuance,
  type IncentiveProgram,
  type IncentiveProgramInput,
} from "../domain/incentives.ts";
import type { Db } from "./db.ts";
import { enqueue } from "./outbox.ts";

const PROGRAM_COLUMNS = `
  tenant_id as "tenantId", enabled, reward_type as "rewardType", reward_value as "rewardValue",
  currency_code as "currencyCode", min_order_cents as "minOrderCents", code_prefix as "codePrefix",
  expires_in_days as "expiresInDays", require_media as "requireMedia",
  disclosure_text as "disclosureText", updated_at as "updatedAt",
  amount_unit_scale as "amountUnitScale"`;

const ISSUANCE_COLUMNS = `
  id, tenant_id as "tenantId", review_id as "reviewId", reward_type as "rewardType",
  reward_value as "rewardValue", currency_code as "currencyCode",
  amount_unit_scale as "amountUnitScale", min_order_cents as "minOrderCents",
  min_order_snapshotted as "minOrderSnapshotted", coupon_code as "couponCode",
  external_discount_id as "externalDiscountId", provider, state, issued_at as "issuedAt",
  expires_at as "expiresAt", revoked_at as "revokedAt", erased_at as "erasedAt",
  revocation_pending as "revocationPending"`;

/**
 * The program a stored row offers: its disclosure normalized for its reward, and a reward saved
 * under an older, higher cap (100% off, an amount off over 100000) read at today's cap. Every
 * reader that advertises, exports or issues gets these terms, so they all state the same reward.
 * A legacy_hundredths row that needs reconciliation keeps its raw amounts: it issues nothing, and
 * capping hundredths as if they were minor units would change what the merchant must confirm. Its
 * disclosure states those amounts in minor units. A rating-neutral disclosure replaced here stays
 * on the program as `LEGACY_OFFER_DISCLOSURE`, so the links signed with it still match.
 */
function effectiveProgram<P extends IncentiveProgram>(row: P): P {
  const disclosureText = normalizeIncentiveDisclosureForReward(
    row.disclosureText,
    presentationDisclosureFacts(row),
  );
  const repaired = disclosureText !== row.disclosureText;
  const normalized = repaired ? { ...row, disclosureText } : row;
  const program = needsAmountReconciliation(row.amountUnitScale, row.currencyCode)
    ? normalized
    : withinRewardCap(normalized);
  // A repaired program is always a copy, so the stored row is never changed.
  if (repaired && row.disclosureText.trim() !== "" && !isRatingGatedCopy(row.disclosureText)) {
    Object.defineProperty(program, LEGACY_OFFER_DISCLOSURE, {
      value: row.disclosureText,
      enumerable: false,
    });
  }
  return program;
}

export async function getProgramWithRepairStatus(
  db: Db,
  tenantId: string,
  lock?: "share",
): Promise<{
  readonly program: IncentiveProgram;
  readonly disclosureRepaired: boolean;
  /**
   * The row as stored. Its text lets a merchant fragment that combined with it be repaired too,
   * and its amounts and scale let a save keep what is stored.
   */
  readonly stored: IncentiveProgram;
} | null> {
  const stored = await getRawProgram(db, tenantId, lock);
  if (!stored) return null;
  const program = effectiveProgram(stored);
  return { program, disclosureRepaired: program.disclosureText !== stored.disclosureText, stored };
}

/**
 * The row exactly as stored, with no normalization or cap. Only a save that must keep what is
 * stored reads it: turning off a program saved under an older cap, and keeping a legacy amount.
 */
export async function getRawProgram(
  db: Db,
  tenantId: string,
  lock?: "share",
): Promise<IncentiveProgram | null> {
  const { rows } = await db.query<IncentiveProgram>(
    `select ${PROGRAM_COLUMNS} from incentive_program where tenant_id = $1${lock === "share" ? " for share" : ""}`,
    [tenantId],
  );
  return rows[0] ?? null;
}

export async function getProgram(
  db: Db,
  tenantId: string,
  lock?: "share",
): Promise<IncentiveProgram | null> {
  const found = await getProgramWithRepairStatus(db, tenantId, lock);
  return found?.program ?? null;
}

export async function upsertProgram(
  db: Db,
  tenantId: string,
  input: IncentiveProgramInput,
  now: Date,
  options: { readonly amountUnitScale?: AmountUnitScale } = {},
): Promise<IncentiveProgram> {
  const { rows } = await db.query<IncentiveProgram>(
    `insert into incentive_program
       (tenant_id, enabled, reward_type, reward_value, currency_code, min_order_cents,
        code_prefix, expires_in_days, require_media, disclosure_text, updated_at,
        amount_unit_scale)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     on conflict (tenant_id) do update set
       enabled = excluded.enabled, reward_type = excluded.reward_type,
       reward_value = excluded.reward_value, currency_code = excluded.currency_code,
       min_order_cents = excluded.min_order_cents, code_prefix = excluded.code_prefix,
       expires_in_days = excluded.expires_in_days, require_media = excluded.require_media,
       disclosure_text = excluded.disclosure_text, updated_at = excluded.updated_at,
       amount_unit_scale = excluded.amount_unit_scale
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
      options.amountUnitScale ?? "iso4217_minor",
    ],
  );
  return rows[0]!;
}

export async function pendingReservations(
  db: Db,
  tenantId: string,
  after: string | null,
  limit: number,
  now: Date,
) {
  const { rows } = await db.query<{
    reviewId: string;
    reservedAt: Date;
    expiresAt: Date;
    expired: boolean;
  }>(
    `select i.review_id as "reviewId", i.issued_at as "reservedAt", i.expires_at as "expiresAt",
            i.expires_at <= $4 as expired
       from incentive_issuance i
       join review r on r.tenant_id=i.tenant_id and r.id=i.review_id
      where i.tenant_id=$1 and i.state='pending' and i.erased_at is null and r.state <> 'erased'
        and ($2::uuid is null or i.review_id > $2)
      order by i.review_id limit $3`,
    [tenantId, after, limit + 1, now],
  );
  return {
    reservations: rows.slice(0, limit),
    next: rows.length > limit ? rows[limit - 1]!.reviewId : null,
  };
}

export async function listIssuances(
  db: Db,
  tenantId: string,
  limit: number,
  offset: number,
): Promise<IncentiveIssuance[]> {
  const { rows } = await db.query<IncentiveIssuance>(
    `select ${ISSUANCE_COLUMNS} from incentive_issuance
     where tenant_id = $1 and state <> 'pending'
     order by issued_at desc, id desc limit $2 offset $3`,
    [tenantId, limit, offset],
  );
  return rows;
}

const ORDER_ACTIVE = `not (r.incentive ? 'offerRef') or exists (
         select 1 from review_request_order o
          where o.tenant_id=r.tenant_id and o.order_id=r.order_id
            and o.cancelled_at is null and o.revoked_at is null and not o.is_test_order
            and o.customer_id is not distinct from r.author_customer_id
       )`;

const PASSED_CHECKS = `r.published_at is not null or exists (
  select 1 from screening_result s
  where s.tenant_id=r.tenant_id and s.review_id=r.id and s.revision_n=r.current_revision
    and s.state='clean'
)`;

interface LockedReview {
  orderId: string | null;
  passedChecks: boolean;
  state: string;
  productId: string | null;
  incentiveKind: string | null;
  offerRef: string | null;
  awardBlocked: boolean;
  orderActive: boolean;
}

export async function lockReview(
  db: Db,
  tenantId: string,
  reviewId: string,
): Promise<LockedReview | null> {
  const ids = [tenantId, reviewId];
  await db.query(
    `select pg_advisory_xact_lock(hashtextextended($1::uuid::text || ':' || $2::uuid::text, 0))`,
    ids,
  );
  const { rows } = await db.query<LockedReview>(
    `select state, product_id as "productId", order_id as "orderId",
       ${PASSED_CHECKS} as "passedChecks", incentive ->> 'kind' as "incentiveKind",
       incentive ->> 'offerRef' as "offerRef", incentive ? 'awardBlocked' as "awardBlocked",
       ${ORDER_ACTIVE} as "orderActive"
     from review r where tenant_id = $1 and id = $2 for update`,
    ids,
  );
  return rows[0] ?? null;
}

/** One snapshot after resolving billing. No database locks span a provider call. */
export async function pendingCouponForDispatch(
  db: Db,
  tenantId: string,
  reviewId: string,
  couponCode: string,
) {
  const { rows } = await db.query<
    IncentiveProgram & {
      orderActive: boolean;
      passedChecks: boolean;
      offerRef: string | null;
      active: boolean;
    }
  >(
    `select p.*, ${ORDER_ACTIVE} as "orderActive", ${PASSED_CHECKS} as "passedChecks", r.incentive ->> 'offerRef' as "offerRef",
       (t.uninstalled_at is null and t.redact_requested_at is null and t.redacted_at is null) as active
     from incentive_issuance i
     join tenant t on t.id = i.tenant_id
     join review r on r.tenant_id = i.tenant_id and r.id = i.review_id
     join (select ${PROGRAM_COLUMNS} from incentive_program) p on p."tenantId" = i.tenant_id
     where i.tenant_id = $1 and i.review_id = $2 and i.state = 'pending' and i.coupon_code = $3
       and i.external_discount_id is null
       and r.state <> 'erased' and not (r.incentive ? 'awardBlocked')
       and r.incentive ->> 'kind' is distinct from 'free_product'`,
    [tenantId, reviewId, couponCode],
  );
  return rows[0] && effectiveProgram(rows[0]);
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

export async function beginCouponCreation(
  db: Db,
  tenantId: string,
  reviewId: string,
  couponCode: string,
  provider: string,
) {
  const { rows } = await db.query<{ id: string }>(
    `update incentive_issuance set unresolved_creates = unresolved_creates + 1
       where tenant_id=$1 and review_id=$2 and coupon_code=$3 and provider=$4
         and state='pending' and external_discount_id is null
       returning id`,
    [tenantId, reviewId, couponCode, provider],
  );
  return rows[0] ?? null;
}

/** Lock the same reservation and settle one response. The receipt is saved in this transaction. */
export async function settleCouponCreation(
  db: Db,
  tenantId: string,
  reviewId: string,
  issuanceId: string,
) {
  const { rows } = await db.query<IncentiveIssuance & { retryScheduled: boolean }>(
    `update incentive_issuance set unresolved_creates = unresolved_creates - 1
       where tenant_id=$1 and review_id=$2 and id=$3 and unresolved_creates > 0
       returning ${ISSUANCE_COLUMNS}, revocation_next_attempt_at is not null as "retryScheduled"`,
    [tenantId, reviewId, issuanceId],
  );
  if (!rows[0]) return { current: null, retryScheduled: false };
  const { retryScheduled, ...current } = rows[0];
  return { current, retryScheduled };
}

export type RevocationReceipt = Pick<
  IncentiveIssuance,
  "id" | "tenantId" | "reviewId" | "provider" | "externalDiscountId" | "revocationPending"
> & { readonly additional?: boolean };

/** The caller holds the issuance row lock. A duplicate acknowledgement must never
 * replace an outstanding receipt or grant a fresh retry budget to an old one. */
export async function recordCouponReceipt(
  db: Db,
  row: IncentiveIssuance,
  externalDiscountId: string | null,
): Promise<IncentiveIssuance & { readonly additional?: boolean }> {
  if (!externalDiscountId || row.externalDiscountId === externalDiscountId) return row;
  const ids = [row.tenantId, row.reviewId, externalDiscountId];
  if (row.externalDiscountId !== null) {
    // Keep the latest unresolved ID visible on the issuance after a successful
    // revocation. Remember its predecessor so a replay cannot reopen it.
    if (row.revokedAt !== null) {
      const previous = await db.query(
        `insert into incentive_additional_receipt
           (tenant_id, review_id, external_discount_id, revoked_at, revocation_pending, revocation_attempts)
         select tenant_id, review_id, external_discount_id, revoked_at, false, revocation_attempts
         from incentive_issuance
         where tenant_id=$1 and review_id=$2 and not exists (
           select 1 from incentive_additional_receipt
           where tenant_id=$1 and review_id=$2 and external_discount_id=$3
         )`,
        ids,
      );
      if (!previous.rowCount) return row;
    } else {
      const extra = await db.query(
        `insert into incentive_additional_receipt (tenant_id, review_id, external_discount_id)
         values ($1, $2, $3) on conflict do nothing`,
        ids,
      );
      if (row.state !== "erased") return row;
      // An existing ID keeps its own retry schedule. Never substitute the primary ID.
      return {
        ...row,
        externalDiscountId,
        revocationPending: extra.rowCount === 1,
        additional: true,
      };
    }
  }
  const { rows } = await db.query<IncentiveIssuance>(
    `update incentive_issuance set external_discount_id=$3, revoked_at=null,
       revocation_pending=(state='erased'), revocation_attempts=0, revocation_next_attempt_at=null
     where tenant_id=$1 and review_id=$2 returning ${ISSUANCE_COLUMNS}`,
    ids,
  );
  return rows[0]!;
}

function orderHmac(keyring: Keyring, tenantId: string, keyId: string, orderId: string): Buffer {
  return createHmac("sha256", keyring.tenantKey(tenantId, keyId, "incentive_order"))
    .update(orderId)
    .digest();
}

/** Transfer the claim in the same transaction that removes the review's order ID. */
export async function preserveErasedOrderReward(
  db: Db,
  tenantId: string,
  reviewId: string,
  keyring: Keyring,
): Promise<void> {
  const { rows } = await db.query<{ orderId: string }>(
    `with claimed as (
       select r.tenant_id, r.order_id from review r
       join incentive_issuance i on i.tenant_id = r.tenant_id and i.review_id = r.id
       where r.tenant_id = $1 and r.id = $2 and r.state = 'erased' and r.order_id is not null
     ), marked as (
       update review_request_order o set review_reward_consumed = true
       from claimed c where o.tenant_id = c.tenant_id and o.order_id = c.order_id
       returning o.order_id
     )
     select order_id as "orderId" from claimed where not exists (select 1 from marked)`,
    [tenantId, reviewId],
  );
  const orphan = rows[0];
  if (!orphan) return;
  // A host order may arrive later. Keep a tenant-keyed marker even if there is
  // no order row today. Its key ID lets us detect an incomplete keyring.
  const keyId = keyring.currentKeyId(tenantId);
  await db.query(
    `with remember_key as (
       insert into review_erased_order_key (tenant_id, key_id)
       values ($1, $2) on conflict do nothing
     )
     insert into review_erased_order_reward (tenant_id, key_id, order_hmac)
     values ($1, $2, $3) on conflict do nothing`,
    [tenantId, keyId, orderHmac(keyring, tenantId, keyId, orphan.orderId)],
  );
}

/**
 * Whether another review of this order already holds a reward: issued, revoked or still being made.
 * An earlier release could leave an order with several unfinished ones, and the oldest counts.
 * The lock makes two reviews of one order take turns. The caller already holds its review's lock
 * and takes no other review's lock after this one, so two callers cannot wait on each other.
 */
export async function orderRewardStatus(
  db: Db,
  tenantId: string,
  orderId: string,
  reviewId: string,
  keyring: Keyring | undefined,
): Promise<"available" | "consumed" | "unknown"> {
  const keys = keyring?.keyIds() ?? [];
  const markers = keyring ? keys.map((keyId) => orderHmac(keyring, tenantId, keyId, orderId)) : [];
  await db.query(
    `select pg_advisory_xact_lock(
       hashtextextended('reviews.order_reward:' || $1::uuid::text || ':' || $2::text, 0))`,
    [tenantId, orderId],
  );
  const { rows } = await db.query<{ rewarded: boolean; missingKey: boolean }>(
    `select exists (
       select 1 from review_erased_order_key
       where tenant_id = $1 and key_id <> all($4::text[])
     ) as "missingKey", exists (
       select 1 from review_erased_order_reward
       where tenant_id = $1 and order_hmac = any($5::bytea[])
     ) or exists (
       select 1 from review_request_order
       where tenant_id = $1 and order_id = $2 and review_reward_consumed
     ) or exists (
       select 1 from incentive_issuance i
       join review r on r.tenant_id = i.tenant_id and r.id = i.review_id
       left join incentive_issuance own on own.tenant_id = i.tenant_id and own.review_id = $3
       where i.tenant_id = $1 and r.order_id = $2 and i.review_id <> $3
         and (own.id is null or i.state <> 'pending'
           or (i.issued_at, i.id) < (own.issued_at, own.id))
     ) as rewarded`,
    [tenantId, orderId, reviewId, keys, markers],
  );
  if (rows[0]!.rewarded) return "consumed";
  return rows[0]!.missingKey ? "unknown" : "available";
}

/** The review whose reward this review's order still waits for, if there is one. */
export async function unfinishedOrderReward(
  db: Db,
  tenantId: string,
  reviewId: string,
  runAt: Date,
): Promise<string | null> {
  const { rows } = await db.query<{ reviewId: string }>(
    `select i.review_id as "reviewId"
     from review asked
     join review r on r.tenant_id = asked.tenant_id and r.order_id = asked.order_id
     join incentive_issuance i on i.tenant_id = r.tenant_id and i.review_id = r.id
     where asked.tenant_id = $1 and asked.id = $2 and i.review_id <> $2 and i.state = 'pending'
       and r.incentive ->> 'offerRef' is not null and not (r.incentive ? 'awardBlocked')
       and i.external_discount_id is null and i.expires_at > $3
     order by i.issued_at, i.id limit 1`,
    [tenantId, reviewId, runAt],
  );
  return rows[0]?.reviewId ?? null;
}

/**
 * How a review the checks held back has passed since: published for the first time with its text
 * still flagged, or edited to a clean text. Null otherwise, so publishing an old review again finds
 * nothing, and neither does an imported review.
 */
export async function latePass(
  db: Db,
  tenantId: string,
  reviewId: string,
  now: Date,
): Promise<"published" | `revised:${number}` | null> {
  const { rows } = await db.query<{
    n: number;
    screening: string;
    firstPublication: boolean;
    wasFlagged: boolean;
  }>(
    `select r.current_revision as n, s.state as screening,
       coalesce(r.published_revision = r.current_revision, false) and (
         select count(*) from decision d
         where d.tenant_id = r.tenant_id and d.review_id = r.id and d.action = 'publish'
       ) = 1 as "firstPublication",
       exists (
         select 1 from screening_result p
         where p.tenant_id = r.tenant_id and p.review_id = r.id
           and p.revision_n < r.current_revision and p.state = 'flagged'
       ) as "wasFlagged"
     from review r
     join screening_result s
       on s.tenant_id = r.tenant_id and s.review_id = r.id and s.revision_n = r.current_revision
     where r.tenant_id = $1 and r.id = $2 and r.import_key is null
       and r.app_verification_status='verified_buyer' and not (r.incentive ? 'awardBlocked')
       and r.incentive ->> 'offerRef' is not null
       and not exists (
         select 1 from incentive_issuance i
         where i.tenant_id=r.tenant_id and i.review_id=r.id
           and (i.state <> 'pending' or i.external_discount_id is not null
             or i.unresolved_creates > 0 or i.expires_at <= $3)
       )`,
    [tenantId, reviewId, now],
  );
  const review = rows[0];
  if (review?.screening === "flagged" && review.firstPublication) return "published";
  if (review?.screening === "clean" && review.wasFlagged) return `revised:${review.n}`;
  return null;
}

export async function hasMedia(db: Db, tenantId: string, reviewId: string): Promise<boolean> {
  const { rows } = await db.query<{ present: boolean }>(
    `select exists (select 1 from review_media where tenant_id = $1 and review_id = $2) as present`,
    [tenantId, reviewId],
  );
  return rows[0]!.present;
}

/**
 * Persists a durable `pending` issuance reservation BEFORE calling the remote coupon provider so
 * retries reuse the exact same coupon code and never create untracked duplicate remote discounts.
 */
export async function reserveIssuance(
  db: Db,
  tenantId: string,
  input: Omit<
    IncentiveIssuance,
    | "id"
    | "tenantId"
    | "state"
    | "externalDiscountId"
    | "revokedAt"
    | "erasedAt"
    | "revocationPending"
    | "minOrderSnapshotted"
  >,
): Promise<IncentiveIssuance> {
  const { rows } = await db.query<IncentiveIssuance>(
    `insert into incentive_issuance
       (tenant_id, review_id, reward_type, reward_value, currency_code, coupon_code,
        external_discount_id, provider, state, issued_at, expires_at, revocation_pending,
        amount_unit_scale, min_order_cents, min_order_snapshotted)
     values ($1, $2, $3, $4, $5, $6, null, $7, 'pending', $8, $9, false, $10, $11, true)
     on conflict (tenant_id, review_id) do update set review_id = incentive_issuance.review_id
     returning ${ISSUANCE_COLUMNS}`,
    [
      tenantId,
      input.reviewId,
      input.rewardType,
      input.rewardValue,
      input.currencyCode,
      input.couponCode,
      input.provider,
      input.issuedAt,
      input.expiresAt,
      input.amountUnitScale ?? "iso4217_minor",
      input.minOrderCents ?? null,
    ],
  );
  if (!rows[0]) throw new Error("Failed to reserve incentive issuance");
  return rows[0];
}

/**
 * 16 CFR 465: a free-product or product review keeps its own kind. Points or a coupon never
 * overwrite it, and the review stays disclosed either way.
 */
const DISCLOSED_INCENTIVE = (kind: string) => `case
    when incentive ? 'offerRef' or incentive ->> 'kind' in ('product', 'free_product')
      then incentive || jsonb_build_object('disclosed', true)
    else jsonb_build_object('kind', ${kind}::text, 'disclosed', true)
  end`;

/**
 * Discloses the offer on a review that gets no reward of its own, because its order already has
 * one. The buyer wrote it under the same offer. A review that is disclosed already stays as it is.
 */
export async function discloseOffer(
  db: Db,
  tenantId: string,
  input: {
    readonly reviewId: string;
    readonly productId: string | null;
    readonly reviewState: string;
    readonly disclosureKind: IncentiveDisclosureKind;
    readonly now: Date;
  },
): Promise<void> {
  const { rowCount } = await db.query(
    `update review set incentive = ${DISCLOSED_INCENTIVE("$3")}, updated_at = $4
     where tenant_id = $1 and id = $2 and state <> 'erased'
       and coalesce((incentive ->> 'disclosed')::boolean, false) = false`,
    [tenantId, input.reviewId, input.disclosureKind, input.now],
  );
  if (rowCount && input.reviewState === "published") {
    await enqueue(db, {
      tenantId,
      reviewId: input.reviewId,
      productId: input.productId,
      cause: "publish_revision",
      decisionId: null,
      now: input.now,
    });
  }
}

/**
 * Finalizes a reserved issuance once the remote provider confirms creation (or in the reserving
 * transaction for loyalty points, which have no remote coupon), stamps automatic FTC
 * 16 CFR 465 material-connection disclosure on the review, and enqueues storefront/CDN propagation
 * jobs in the same transaction when the review is already published.
 */
export async function finalizeIssuance(
  db: Db,
  tenantId: string,
  input: {
    readonly reviewId: string;
    readonly productId: string | null;
    readonly reviewState: string;
    readonly externalDiscountId: string | null;
    readonly disclosureKind: IncentiveDisclosureKind;
    readonly now: Date;
  },
): Promise<IncentiveIssuance> {
  const { rows } = await db.query<IncentiveIssuance>(
    `with disclosed as (
       update review set incentive = ${DISCLOSED_INCENTIVE("$5")}, updated_at = $4
       where tenant_id = $1 and id = $2 and state <> 'erased'
       returning tenant_id as r_tenant_id, id as r_id
     )
     update incentive_issuance i
     set state = 'issued',
         external_discount_id = coalesce($3, i.external_discount_id)
     from disclosed d
     where i.tenant_id = d.r_tenant_id and i.review_id = d.r_id and i.state = 'pending'
     returning i.id, i.tenant_id as "tenantId", i.review_id as "reviewId",
       i.reward_type as "rewardType", i.reward_value as "rewardValue",
       i.currency_code as "currencyCode", i.amount_unit_scale as "amountUnitScale",
       i.min_order_cents as "minOrderCents", i.min_order_snapshotted as "minOrderSnapshotted",
       i.coupon_code as "couponCode", i.external_discount_id as "externalDiscountId",
       i.provider, i.state,
       i.issued_at as "issuedAt", i.expires_at as "expiresAt",
       i.revoked_at as "revokedAt", i.erased_at as "erasedAt",
       i.revocation_pending as "revocationPending"`,
    [tenantId, input.reviewId, input.externalDiscountId, input.now, input.disclosureKind],
  );
  if (!rows[0]) throw new Error("Failed to disclose incentive on locked review");
  if (input.reviewState === "published") {
    await enqueue(db, {
      tenantId,
      reviewId: input.reviewId,
      productId: input.productId,
      cause: "publish_revision",
      decisionId: null,
      now: input.now,
    });
  }
  return rows[0];
}

export async function eraseIssuance(
  db: Db,
  tenantId: string,
  reviewId: string,
  now: Date,
): Promise<IncentiveIssuance | null> {
  const { rows } = await db.query<IncentiveIssuance>(
    `update incentive_issuance
     set state = 'erased',
         coupon_code = null, emailed_at = null,
         erased_at = coalesce(erased_at, $3),
         revocation_pending = (external_discount_id is not null and revoked_at is null)
     where tenant_id = $1 and review_id = $2
       and (state <> 'erased' or (revocation_pending and revocation_next_attempt_at is null))
     returning ${ISSUANCE_COLUMNS}`,
    [tenantId, reviewId, now],
  );
  return rows[0] ?? null;
}

// Keep the same compare-and-set checks for the primary and all additional IDs.
function revocationTarget(row: RevocationReceipt) {
  if (row.additional)
    return {
      table: "incentive_additional_receipt",
      matches: `exists (select 1 from incentive_issuance
      where tenant_id=$1 and review_id=$2 and id=$3 and provider=$4 and state='erased')`,
    };
  return { table: "incentive_issuance", matches: "id=$3 and provider=$4" };
}

export async function markRevocationConfirmed(
  db: Db,
  row: RevocationReceipt,
  now: Date,
): Promise<boolean> {
  const target = revocationTarget(row);
  const result = await db.query(
    `update ${target.table}
     set revocation_pending = false, revoked_at = $6, revocation_next_attempt_at = null
     where tenant_id = $1 and review_id = $2 and ${target.matches}
       and external_discount_id = $5 and revocation_pending and revoked_at is null`,
    [row.tenantId, row.reviewId, row.id, row.provider, row.externalDiscountId, now],
  );
  return result.rowCount === 1;
}

export async function markRevocationFailed(
  db: Db,
  row: RevocationReceipt & { readonly revocationAttempts: number },
  nextAttemptAt: Date | null,
): Promise<void> {
  const target = revocationTarget(row);
  await db.query(
    `update ${target.table}
     set revocation_attempts = revocation_attempts + 1,
         revocation_next_attempt_at = $7, revocation_pending = $7::timestamptz is not null
     where tenant_id = $1 and review_id = $2 and ${target.matches}
       and external_discount_id = $5 and revocation_attempts = $6
       and revocation_pending and revoked_at is null`,
    [
      row.tenantId,
      row.reviewId,
      row.id,
      row.provider,
      row.externalDiscountId,
      row.revocationAttempts,
      nextAttemptAt,
    ],
  );
}

export async function listPendingRevocations(
  db: Db,
  tenantId: string,
  now: Date,
  provider: string,
  limit = 50,
) {
  const { rows } = await db.query<RevocationReceipt & { readonly revocationAttempts: number }>(
    `select id, tenant_id as "tenantId", review_id as "reviewId", provider,
            external_discount_id as "externalDiscountId", revocation_attempts as "revocationAttempts",
            true as "revocationPending", additional
     from (
       select id, tenant_id, review_id, provider, external_discount_id, revocation_attempts,
              revocation_next_attempt_at, erased_at, false as additional
         from incentive_issuance
        where tenant_id=$1 and provider=$4 and revocation_pending and revoked_at is null
          and external_discount_id is not null
          and (revocation_next_attempt_at is null or revocation_next_attempt_at <= $2)
       union all
       select i.id, i.tenant_id, i.review_id, i.provider, a.external_discount_id,
              a.revocation_attempts, a.revocation_next_attempt_at, i.erased_at, true
         from incentive_additional_receipt a
         join incentive_issuance i using (tenant_id, review_id)
        where a.tenant_id=$1 and i.provider=$4 and i.state='erased' and a.revocation_pending
          and (a.revocation_next_attempt_at is null or a.revocation_next_attempt_at <= $2)
     ) receipts
     order by coalesce(revocation_next_attempt_at, erased_at),
              id, additional, external_discount_id
     limit $3`,
    [tenantId, now, limit, provider],
  );
  return rows;
}

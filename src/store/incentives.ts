import type {
  IncentiveDisclosureKind,
  IncentiveIssuance,
  IncentiveProgram,
  IncentiveProgramInput,
} from "../domain/incentives.ts";
import type { Db } from "./db.ts";
import { enqueue } from "./outbox.ts";

const PROGRAM_COLUMNS = `
  tenant_id as "tenantId", enabled, reward_type as "rewardType", reward_value as "rewardValue",
  currency_code as "currencyCode", min_order_cents as "minOrderCents", code_prefix as "codePrefix",
  expires_in_days as "expiresInDays", require_media as "requireMedia",
  disclosure_text as "disclosureText", updated_at as "updatedAt"`;

const ISSUANCE_COLUMNS = `
  id, tenant_id as "tenantId", review_id as "reviewId", reward_type as "rewardType",
  reward_value as "rewardValue", currency_code as "currencyCode", coupon_code as "couponCode",
  external_discount_id as "externalDiscountId", provider, state, issued_at as "issuedAt",
  expires_at as "expiresAt", revoked_at as "revokedAt", erased_at as "erasedAt",
  revocation_pending as "revocationPending"`;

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
    `select ${ISSUANCE_COLUMNS} from incentive_issuance
     where tenant_id = $1 and state <> 'pending'
     order by issued_at desc, id desc limit $2 offset $3`,
    [tenantId, limit, offset],
  );
  return rows;
}

export async function lockReview(
  db: Db,
  tenantId: string,
  reviewId: string,
): Promise<{
  state: string;
  productId: string | null;
  orderId: string | null;
  incentiveKind: string | null;
} | null> {
  const ids = [tenantId, reviewId];
  await db.query(
    `select pg_advisory_xact_lock(hashtextextended($1::uuid::text || ':' || $2::uuid::text, 0))`,
    ids,
  );
  const { rows } = await db.query<{
    state: string;
    productId: string | null;
    orderId: string | null;
    incentiveKind: string | null;
  }>(
    `select id, state, product_id as "productId", order_id as "orderId", app_verification_status,
       incentive ->> 'kind' as "incentiveKind" from review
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

/**
 * Whether the review passed the automatic checks: its current text screened clean, or it was
 * published. A later rejection or hiding changes neither, and the rating and text are not read.
 */
export async function passedChecks(db: Db, tenantId: string, reviewId: string): Promise<boolean> {
  const { rows } = await db.query<{ passed: boolean }>(
    `select r.published_at is not null or coalesce(s.state = 'clean', false) as passed
     from review r
     left join screening_result s
       on s.tenant_id = r.tenant_id and s.review_id = r.id and s.revision_n = r.current_revision
     where r.tenant_id = $1 and r.id = $2`,
    [tenantId, reviewId],
  );
  return rows[0]?.passed ?? false;
}

/**
 * Whether another review of this order already holds a reward: issued, revoked or still being made.
 * An earlier release could leave an order with several unfinished ones, and the oldest counts.
 * The lock makes two reviews of one order take turns. The caller already holds its review's lock
 * and takes no other review's lock after this one, so two callers cannot wait on each other.
 */
export async function orderHasReward(
  db: Db,
  tenantId: string,
  orderId: string,
  reviewId: string,
): Promise<boolean> {
  await db.query(
    `select pg_advisory_xact_lock(
       hashtextextended('reviews.order_reward:' || $1::uuid::text || ':' || $2::text, 0))`,
    [tenantId, orderId],
  );
  const { rows } = await db.query<{ rewarded: boolean }>(
    `select exists (
       select 1 from incentive_issuance i
       join review r on r.tenant_id = i.tenant_id and r.id = i.review_id
       left join incentive_issuance own on own.tenant_id = i.tenant_id and own.review_id = $3
       where i.tenant_id = $1 and r.order_id = $2 and i.review_id <> $3
         and (own.id is null or i.state <> 'pending'
           or (i.issued_at, i.id) < (own.issued_at, own.id))
     ) as rewarded`,
    [tenantId, orderId, reviewId],
  );
  return rows[0]!.rewarded;
}

/** The review whose reward this review's order still waits for, if there is one. */
export async function unfinishedOrderReward(
  db: Db,
  tenantId: string,
  reviewId: string,
): Promise<string | null> {
  const { rows } = await db.query<{ reviewId: string }>(
    `select i.review_id as "reviewId"
     from review asked
     join review r on r.tenant_id = asked.tenant_id and r.order_id = asked.order_id
     join incentive_issuance i on i.tenant_id = r.tenant_id and i.review_id = r.id
     where asked.tenant_id = $1 and asked.id = $2 and i.review_id <> $2 and i.state = 'pending'
     order by i.issued_at, i.id limit 1`,
    [tenantId, reviewId],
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
     where r.tenant_id = $1 and r.id = $2 and r.import_key is null`,
    [tenantId, reviewId],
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
  >,
): Promise<IncentiveIssuance> {
  const { rows } = await db.query<IncentiveIssuance>(
    `insert into incentive_issuance
       (tenant_id, review_id, reward_type, reward_value, currency_code, coupon_code,
        external_discount_id, provider, state, issued_at, expires_at, revocation_pending)
     values ($1, $2, $3, $4, $5, $6, null, $7, 'pending', $8, $9, false)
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
    when incentive ->> 'kind' in ('product', 'free_product')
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
    /** The coupon that was really made. After a retry it can differ from the reserved one. */
    readonly made?: {
      readonly couponCode: string;
      readonly startsAt: Date;
      readonly expiresAt: Date;
    };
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
         external_discount_id = coalesce($3, i.external_discount_id),
         coupon_code = coalesce($6, i.coupon_code),
         issued_at = coalesce($7, i.issued_at),
         expires_at = coalesce($8, i.expires_at)
     from disclosed d
     where i.tenant_id = d.r_tenant_id and i.review_id = d.r_id and i.state = 'pending'
     returning i.id, i.tenant_id as "tenantId", i.review_id as "reviewId",
       i.reward_type as "rewardType", i.reward_value as "rewardValue",
       i.currency_code as "currencyCode", i.coupon_code as "couponCode",
       i.external_discount_id as "externalDiscountId", i.provider, i.state,
       i.issued_at as "issuedAt", i.expires_at as "expiresAt",
       i.revoked_at as "revokedAt", i.erased_at as "erasedAt",
       i.revocation_pending as "revocationPending"`,
    [
      tenantId,
      input.reviewId,
      input.externalDiscountId,
      input.now,
      input.disclosureKind,
      input.made?.couponCode ?? null,
      input.made?.startsAt ?? null,
      input.made?.expiresAt ?? null,
    ],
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

export async function markErasedWithPendingRevocation(
  db: Db,
  tenantId: string,
  reviewId: string,
  externalDiscountId: string | null,
  now: Date,
): Promise<IncentiveIssuance | null> {
  const { rows } = await db.query<IncentiveIssuance>(
    `update incentive_issuance
     set state = 'erased',
         coupon_code = null,
         external_discount_id = coalesce($3, external_discount_id),
         erased_at = coalesce(erased_at, $4),
         revocation_pending = (coalesce($3, external_discount_id) is not null and revoked_at is null)
     where tenant_id = $1 and review_id = $2
     returning ${ISSUANCE_COLUMNS}`,
    [tenantId, reviewId, externalDiscountId, now],
  );
  return rows[0] ?? null;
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
         coupon_code = null,
         erased_at = coalesce(erased_at, $3),
         revocation_pending = (external_discount_id is not null and revoked_at is null)
     where tenant_id = $1 and review_id = $2 and (state <> 'erased' or revocation_pending = true)
     returning ${ISSUANCE_COLUMNS}`,
    [tenantId, reviewId, now],
  );
  return rows[0] ?? null;
}

export async function markRevocationConfirmed(
  db: Db,
  tenantId: string,
  reviewId: string,
  now: Date,
): Promise<void> {
  await db.query(
    `update incentive_issuance
     set revocation_pending = false,
         revoked_at = coalesce(revoked_at, $3),
         revocation_next_attempt_at = null
     where tenant_id = $1 and review_id = $2`,
    [tenantId, reviewId, now],
  );
}

export async function markRevocationFailed(
  db: Db,
  tenantId: string,
  reviewId: string,
  nextAttemptAt: Date | null,
): Promise<void> {
  await db.query(
    `update incentive_issuance
     set revocation_attempts = revocation_attempts + 1,
         revocation_next_attempt_at = $3,
         revocation_pending = case when $3::timestamptz is null then false else revocation_pending end
     where tenant_id = $1 and review_id = $2 and revocation_pending = true`,
    [tenantId, reviewId, nextAttemptAt],
  );
}

export async function listPendingRevocations(
  db: Db,
  tenantId: string,
  now: Date,
  limit = 50,
): Promise<(IncentiveIssuance & { readonly revocationAttempts: number })[]> {
  const { rows } = await db.query<IncentiveIssuance & { readonly revocationAttempts: number }>(
    `select ${ISSUANCE_COLUMNS}, revocation_attempts as "revocationAttempts"
     from incentive_issuance
     where tenant_id = $1
       and revocation_pending = true
       and external_discount_id is not null
       and (revocation_next_attempt_at is null or revocation_next_attempt_at <= $2)
     order by revocation_next_attempt_at asc nulls first, erased_at asc nulls last, id asc
     limit $3`,
    [tenantId, now, limit],
  );
  return rows;
}

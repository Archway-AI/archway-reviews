import type { ReviewContent } from "../domain/content.ts";
import type { FeedState } from "../domain/feed.ts";
import type { HeldBackAs, PublicationState } from "../domain/publication.ts";
import type { FlagCheck, FlagStatus, ScreeningState } from "../domain/screening.ts";
import type { FlagView } from "../domain/views.ts";
import type { Db } from "./db.ts";
import { TEXT_AWAITING } from "./reads.ts";

export interface ReviewRow {
  readonly id: string;
  readonly tenantId: string;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
  readonly state: PublicationState;
  readonly currentRevision: number;
  readonly publishedRevision: number | null;
  readonly publishedRating?: number | null;
  readonly heldBackAs?: HeldBackAs | null;
  readonly submittedAt: Date;
  readonly verified?: boolean;
}

const REVIEW_COLUMNS = `id, tenant_id as "tenantId", subject_kind as "subjectKind",
  product_id as "productId", state, current_revision as "currentRevision",
  published_revision as "publishedRevision", published_rating as "publishedRating",
  held_back_as as "heldBackAs",
  submitted_at as "submittedAt",
  (app_verification_status = 'verified_buyer') as verified`;

export interface NewReview {
  readonly tenantId: string;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
  readonly variantId: string | null;
  readonly authorCustomerId: string | null;
  readonly authorDisplayName: string | null;
  readonly authorEmailHmac: string | null;
  readonly authorEmailKeyId: string | null;
  readonly orderId: string | null;
  readonly lineItemId: string | null;
  readonly language: string | null;
  readonly source: string;
  readonly collectionMethod: string;
  readonly verificationStatus: string;
  readonly verificationMethod: string;
  readonly verifiedAt: Date | null;
  readonly incentive: unknown;
  readonly affiliation: string;
  readonly state: PublicationState;
  readonly now: Date;
}

export async function insertReview(db: Db, r: NewReview): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into review (
       tenant_id, subject_kind, product_id, variant_id, author_customer_id, author_display_name,
       author_email_hmac, author_email_key_id, order_id, line_item_id, language, source,
       collection_method, app_verification_status, verification_method, verified_at, incentive,
       affiliation, state, current_revision, submitted_at, created_at, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,1,$20,$20,$20)
     returning id`,
    [
      r.tenantId,
      r.subjectKind,
      r.productId,
      r.variantId,
      r.authorCustomerId,
      r.authorDisplayName,
      r.authorEmailHmac,
      r.authorEmailKeyId,
      r.orderId,
      r.lineItemId,
      r.language,
      r.source,
      r.collectionMethod,
      r.verificationStatus,
      r.verificationMethod,
      r.verifiedAt,
      JSON.stringify(r.incentive),
      r.affiliation,
      r.state,
      r.now,
    ],
  );
  return (rows[0] as { id: string }).id;
}

/** Row lock, scoped to the tenant: another tenant's review id finds nothing. */
export async function lockReview(
  db: Db,
  tenantId: string,
  reviewId: string,
): Promise<ReviewRow | undefined> {
  const { rows } = await db.query<ReviewRow>(
    `select ${REVIEW_COLUMNS} from review where tenant_id = $1 and id = $2 for update`,
    [tenantId, reviewId],
  );
  return rows[0];
}

/** Marks a review that is not on the store, so that only a person's decision puts it there. */
export async function holdBack(
  db: Db,
  tenantId: string,
  reviewId: string,
  as: HeldBackAs,
): Promise<void> {
  await db.query(
    `update review set held_back_as = $3
     where tenant_id = $1 and id = $2 and held_back_as is null
       and state in ('pending', 'rejected', 'unpublished')`,
    [tenantId, reviewId, as],
  );
}

/** Batch version of `holdBack`: keeps the first mark per review and updates in lock order. */
export async function holdBackMany(
  db: Db,
  tenantId: string,
  marks: readonly { readonly reviewId: string; readonly as: HeldBackAs }[],
  options?: { readonly includeWaitingEdits: boolean },
): Promise<void> {
  if (marks.length === 0) return;
  const byId = new Map<string, HeldBackAs>();
  for (const entry of marks) {
    if (!byId.has(entry.reviewId)) byId.set(entry.reviewId, entry.as);
  }
  const sorted = [...byId.entries()].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  await db.query(
    `update review r
     set held_back_as = u.mark
     from unnest($2::uuid[], $3::text[]) as u(id, mark)
     where r.tenant_id = $1 and r.id = u.id and r.held_back_as is null
       and (r.state in ('pending', 'rejected', 'unpublished')
            ${options?.includeWaitingEdits ? `or ${TEXT_AWAITING}` : ""})`,
    [tenantId, sorted.map(([id]) => id), sorted.map(([, mark]) => mark)],
  );
}

/** A rejected edit was decided, so the next edit starts without the old app's mark. */
export async function clearHeldBack(db: Db, tenantId: string, reviewId: string): Promise<void> {
  await db.query(
    `update review set held_back_as = null
     where tenant_id = $1 and id = $2 and held_back_as is not null`,
    [tenantId, reviewId],
  );
}

export async function setReviewState(
  db: Db,
  input: {
    review: ReviewRow;
    state: PublicationState;
    publishedRevision: number | null;
    publishedAt: boolean;
    now: Date;
  },
): Promise<number | null> {
  // Conditional on the state and revision the caller read under the lock: a stale caller changes nothing.
  // `published_rating` is populated ONLY when `state = 'published'` and cleared to NULL otherwise,
  // preserving FTC 16 CFR 465 blind moderation while enabling index-only storefront/CRO queries.
  const { rows, rowCount } = await db.query<{ publishedRating: number | null }>(
    `update review set state = $3::publication_state, published_revision = $4::int,
       published_rating = case when $3::publication_state = 'published'
         then (select v.rating from review_revision v where v.review_id = review.id and v.n = $4::int)
         else null end,
       held_back_as = case when $3::publication_state = 'published' and $4::int = current_revision
         then null else held_back_as end,
       updated_at = $5::timestamptz,
       published_at = case when $6::boolean then coalesce(published_at, $5::timestamptz) else published_at end,
       erased_at = case when $3::publication_state = 'erased' then $5::timestamptz else erased_at end
     where id = $1 and state = $2::publication_state and current_revision = $7::int
     returning published_rating as "publishedRating"`,
    [
      input.review.id,
      input.review.state,
      input.state,
      input.publishedRevision,
      input.now,
      input.publishedAt,
      input.review.currentRevision,
    ],
  );
  if (rowCount !== 1) throw new Error(`review ${input.review.id} changed under its lock`);
  return rows[0]?.publishedRating ?? null;
}

export async function insertRevision(
  db: Db,
  input: {
    tenantId: string;
    reviewId: string;
    n: number;
    content: ReviewContent;
    hash: string;
    now: Date;
  },
): Promise<void> {
  await db.query(
    `insert into review_revision (tenant_id, review_id, n, title, body, rating, body_hash, submitted_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      input.tenantId,
      input.reviewId,
      input.n,
      input.content.title,
      input.content.body,
      input.content.rating,
      input.hash,
      input.now,
    ],
  );
  await db.query(
    `update review set current_revision = $2, edited_at = case when $2 > 1 then $3 else edited_at end,
       updated_at = $3 where id = $1`,
    [input.reviewId, input.n, input.now],
  );
}

/** The text of a revision. It does not select the rating, so a caller that only needs text cannot leak it. */
export async function revisionText(
  db: Db,
  reviewId: string,
  n: number,
): Promise<{ title: string | null; body: string } | undefined> {
  const { rows } = await db.query<{ title: string | null; body: string }>(
    "select title, body from review_revision where review_id = $1 and n = $2",
    [reviewId, n],
  );
  return rows[0];
}

export async function insertScreening(
  db: Db,
  input: {
    tenantId: string;
    reviewId: string;
    n: number;
    state: Exclude<ScreeningState, "not_run">;
    findings: readonly { check: FlagCheck; span: string | null }[];
    now: Date;
  },
): Promise<void> {
  await db.query(
    `insert into screening_result (tenant_id, review_id, revision_n, state, at) values ($1,$2,$3,$4,$5)`,
    [input.tenantId, input.reviewId, input.n, input.state, input.now],
  );
  if (input.findings.length === 0) return;
  await db.query(
    `insert into screening_flag (tenant_id, review_id, revision_n, check_kind, span, created_at)
     select $1, $2, $3, f.check_kind::flag_check, f.span, $6
       from unnest($4::text[], $5::text[]) with ordinality as f(check_kind, span, ord)
      order by f.ord`,
    [
      input.tenantId,
      input.reviewId,
      input.n,
      input.findings.map((finding) => finding.check),
      input.findings.map((finding) => finding.span),
      input.now,
    ],
  );
}

export async function flagsFor(db: Db, reviewId: string, n: number): Promise<FlagView[]> {
  const { rows } = await db.query<FlagView>(
    `select id, check_kind as "check", span, status from screening_flag
     where review_id = $1 and revision_n = $2 order by created_at, id`,
    [reviewId, n],
  );
  return rows;
}

export async function duplicateExists(
  db: Db,
  input: { tenantId: string; productId: string | null; hash: string; excludeReviewId?: string },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `select 1 from review_revision v join review r on r.id = v.review_id
     where r.tenant_id = $1 and v.body_hash = $2 and r.state <> 'erased'
       and r.product_id is not distinct from $3 and ($4::uuid is null or r.id <> $4::uuid) limit 1`,
    [input.tenantId, input.hash, input.productId, input.excludeReviewId ?? null],
  );
  return (rowCount ?? 0) > 0;
}

export interface FlagRow {
  readonly id: string;
  readonly reviewId: string;
  readonly status: FlagStatus;
}

/** The review a flag belongs to, without a lock, so the caller can lock the review first. */
export async function flagOwner(
  db: Pick<Db, "query">,
  tenantId: string,
  flagId: string,
): Promise<string | undefined> {
  const { rows } = await db.query<{ reviewId: string }>(
    `select review_id as "reviewId" from screening_flag where tenant_id = $1 and id = $2`,
    [tenantId, flagId],
  );
  return rows[0]?.reviewId;
}

/** True when a decision of this review that was not undone cites the flag as its evidence. */
export async function flagIsCited(
  db: Pick<Db, "query">,
  reviewId: string,
  flagId: string,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `select 1 from decision d where d.review_id = $1 and d.evidence->>'kind' = 'flag'
       and d.evidence->>'flagId' = $2
       and not exists (select 1 from decision r where r.tenant_id = d.tenant_id
         and r.review_id = d.review_id and r.reverts_decision_id = d.id)`,
    [reviewId, flagId],
  );
  return (rowCount ?? 0) > 0;
}

export async function lockFlag(
  db: Db,
  tenantId: string,
  flagId: string,
): Promise<FlagRow | undefined> {
  const { rows } = await db.query<FlagRow>(
    `select id, review_id as "reviewId", status from screening_flag
     where tenant_id = $1 and id = $2 for update`,
    [tenantId, flagId],
  );
  return rows[0];
}

export async function setFlagStatus(
  db: Db,
  input: { flagId: string; status: FlagStatus; actorId: string; now: Date },
): Promise<void> {
  await db.query(
    "update screening_flag set status = $2, resolved_by = $3, resolved_at = $4 where id = $1",
    [input.flagId, input.status, input.actorId, input.now],
  );
}

export async function insertFeedEntry(
  db: Db,
  input: { tenantId: string; reviewId: string; now: Date },
): Promise<void> {
  await db.query("insert into feed_entry (review_id, tenant_id, updated_at) values ($1, $2, $3)", [
    input.reviewId,
    input.tenantId,
    input.now,
  ]);
}

export async function feedState(db: Db, reviewId: string): Promise<FeedState | undefined> {
  const { rows } = await db.query<{ state: FeedState }>(
    "select state from feed_entry where review_id = $1",
    [reviewId],
  );
  return rows[0]?.state;
}

export async function setFeedState(
  db: Db,
  input: { reviewId: string; state: FeedState; now: Date },
): Promise<void> {
  await db.query("update feed_entry set state = $2, updated_at = $3 where review_id = $1", [
    input.reviewId,
    input.state,
    input.now,
  ]);
}

/** Batch transition of newly exported product reviews from `not_sent` to `sent` in one statement. */
export async function markFeedEntriesSent(
  db: Db,
  input: { tenantId: string; reviewIds: readonly string[]; now: Date },
): Promise<void> {
  if (input.reviewIds.length === 0) return;
  await db.query(
    `update feed_entry set state = 'sent', updated_at = $3
     where tenant_id = $1 and review_id = any($2::uuid[]) and state = 'not_sent'`,
    [input.tenantId, input.reviewIds, input.now],
  );
}

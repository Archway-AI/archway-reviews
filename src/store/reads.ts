import type { IntegrityRow } from "../domain/integrity.ts";
import type { PublicationState } from "../domain/publication.ts";
import type { ScreeningState } from "../domain/screening.ts";
import type { FlagView, MediaStatus, ModerationMediaView } from "../domain/views.ts";
import type { Db } from "./db.ts";

/** One pending item for the moderation queue. The query never selects the pending rating. */
export interface QueueRow {
  readonly id: string;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
  readonly authorDisplayName: string | null;
  readonly state: PublicationState;
  readonly submittedAt: Date;
  readonly revisionN: number;
  readonly title: string | null;
  readonly body: string;
  readonly revisionSubmittedAt: Date;
  readonly screening: ScreeningState;
  readonly flags: readonly FlagView[];
  readonly media: readonly ModerationMediaView[];
  readonly pubN: number | null;
  readonly pubTitle: string | null;
  readonly pubBody: string | null;
  // No published rating: the decision screen for an edit shows the old text for context only (J5).
}

const QUEUE_SELECT = `
  select r.id, r.subject_kind as "subjectKind", r.product_id as "productId",
    r.author_display_name as "authorDisplayName", r.state, r.submitted_at as "submittedAt",
    cur.n as "revisionN", cur.title, cur.body, cur.submitted_at as "revisionSubmittedAt",
    coalesce(sr.state, 'not_run') as screening,
    coalesce(fl.flags, '[]'::jsonb) as flags,
    coalesce(md.media, '[]'::jsonb) as media,
    pub.n as "pubN", pub.title as "pubTitle", pub.body as "pubBody"
  from review r
  join review_revision cur on cur.review_id = r.id and cur.n = r.current_revision
  left join screening_result sr on sr.review_id = r.id and sr.revision_n = r.current_revision
  left join lateral (
    select jsonb_agg(
      jsonb_build_object('id', f.id, 'check', f.check_kind, 'span', f.span, 'status', f.status)
      order by f.created_at, f.id
    ) as flags
    from screening_flag f
    where f.review_id = r.id and f.revision_n = r.current_revision
  ) fl on true
  left join lateral (
    select jsonb_agg(
      jsonb_build_object('id', m.id, 'kind', m.kind, 'status', m.status, 'width', m.width, 'height', m.height)
      order by m.id
    ) as media
    from review_media m
    where m.tenant_id = r.tenant_id and m.review_id = r.id
  ) md on true
  left join review_revision pub on pub.review_id = r.id and pub.n = r.published_revision`;

// Waiting for a decision: a pending review, or a published review with an edit nobody has rejected.
const AWAITING = `(r.state = 'pending' or (r.state = 'published'
    and r.current_revision > r.published_revision
    and not exists (select 1 from decision d where d.review_id = r.id
      and d.revision_n = r.current_revision and d.scope = 'revision' and d.action = 'reject')))`;

export async function queueRows(db: Pick<Db, "query">, tenantId: string): Promise<QueueRow[]> {
  const { rows } = await db.query<QueueRow>(
    `${QUEUE_SELECT} where r.tenant_id = $1 and ${AWAITING} order by cur.submitted_at, r.id`,
    [tenantId],
  );
  return rows;
}

export async function queueRow(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
): Promise<QueueRow | undefined> {
  const { rows } = await db.query<QueueRow>(
    `${QUEUE_SELECT} where r.tenant_id = $1 and r.id = $2 and ${AWAITING}`,
    [tenantId, reviewId],
  );
  return rows[0];
}

export interface AdminMediaBlobRef {
  readonly id: string;
  readonly reviewId: string;
  readonly kind: "image" | "video";
  readonly status: MediaStatus;
  readonly storageKey: string;
  readonly mimeType: string | null;
}

/**
 * Resolves a single review media item for authenticated admin preview within `tenantId`.
 * Returns `undefined` for erased reviews, mismatched review/media pairs, or other tenants.
 */
export async function adminMediaBlobRef(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
  mediaId: string,
): Promise<AdminMediaBlobRef | undefined> {
  const { rows } = await db.query<AdminMediaBlobRef>(
    `select m.id, m.review_id as "reviewId", m.kind, m.status, m.storage_key as "storageKey", b.mime_type as "mimeType"
     from review_media m
     join review r on r.tenant_id = m.tenant_id and r.id = m.review_id
     left join review_media_blob b on b.tenant_id = m.tenant_id and b.media_id = m.id
     where m.tenant_id = $1 and m.review_id = $2 and m.id = $3 and r.state <> 'erased'`,
    [tenantId, reviewId, mediaId],
  );
  return rows[0];
}

/**
 * Reviews a deadline sweep must look at: pending reviews and unrejected edits whose waiting
 * revision was submitted at or before the cutoff. The same clock as `deadlineSince` in
 * src/domain/deadline.ts (DEADLINE_CLOCK).
 */
export async function overdueCandidates(
  db: Pick<Db, "query">,
  tenantId: string,
  cutoff: Date,
): Promise<{ id: string }[]> {
  const { rows } = await db.query<{ id: string }>(
    `select r.id from review r
     join review_revision cur on cur.review_id = r.id and cur.n = r.current_revision
     where r.tenant_id = $1 and ${AWAITING}
       and cur.submitted_at <= $2
     order by r.id`,
    [tenantId, cutoff],
  );
  return rows;
}

export interface DecidedRow {
  readonly id: string;
  readonly state: PublicationState;
  readonly publishedRevision: number | null;
  readonly currentRevision: number;
  readonly productId: string | null;
}

export async function revisionWithRating(
  db: Pick<Db, "query">,
  reviewId: string,
  n: number,
): Promise<{ n: number; title: string | null; body: string; rating: number } | undefined> {
  const { rows } = await db.query<{
    n: number;
    title: string | null;
    body: string;
    rating: number;
  }>("select n, title, body, rating from review_revision where review_id = $1 and n = $2", [
    reviewId,
    n,
  ]);
  return rows[0];
}

export async function reviewForDecidedView(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
): Promise<DecidedRow | undefined> {
  const { rows } = await db.query<DecidedRow>(
    `select id, state, published_revision as "publishedRevision", current_revision as "currentRevision",
       product_id as "productId" from review where tenant_id = $1 and id = $2`,
    [tenantId, reviewId],
  );
  return rows[0];
}

export interface TimelineRevision {
  readonly n: number;
  readonly submittedAt: Date;
  readonly screening: ScreeningState;
}

export async function timelineRevisions(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
): Promise<TimelineRevision[]> {
  const { rows } = await db.query<TimelineRevision>(
    `select v.n, v.submitted_at as "submittedAt", coalesce(sr.state, 'not_run') as screening
     from review_revision v
     left join screening_result sr on sr.review_id = v.review_id and sr.revision_n = v.n
     where v.tenant_id = $1 and v.review_id = $2 order by v.n`,
    [tenantId, reviewId],
  );
  return rows;
}

export async function erasedAt(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
): Promise<Date | null> {
  const { rows } = await db.query<{ erasedAt: Date | null }>(
    `select erased_at as "erasedAt" from review where tenant_id = $1 and id = $2`,
    [tenantId, reviewId],
  );
  return rows[0]?.erasedAt ?? null;
}

/**
 * Rating, first moderation decision and timing for the integrity check, one row per revision that
 * has a decision or is still waiting (review finding S3). A revision replaced before anyone decided
 * it is not a unit: it never had a moderation outcome. The rating is that revision's own, so a
 * merchant who rejects edits that lower a rating shows up in the low group. Imports are not
 * moderation, so a revision whose first decision is an import's has none.
 */
export async function integrityRows(
  db: Pick<Db, "query">,
  tenantId: string,
  window: { from: Date; to: Date },
): Promise<IntegrityRow[]> {
  const { rows } = await db.query<{
    reviewId: string;
    rating: number | null;
    submittedAt: Date;
    erased: boolean;
    action: "publish" | "reject" | null;
    by: "person" | "rule" | null;
    at: Date | null;
  }>(
    `select r.id as "reviewId", v.rating, v.submitted_at as "submittedAt", (r.state = 'erased') as erased,
       d.action, d.actor_kind as by, d.at
     from review r
     join review_revision v on v.review_id = r.id
     left join lateral (
       select action, actor_kind, at from decision
       where review_id = r.id and revision_n = v.n and action in ('publish', 'reject')
         and actor_kind in ('person', 'rule')
       order by seq limit 1
     ) d on true
     where r.tenant_id = $1 and v.submitted_at >= $2 and v.submitted_at < $3 and r.state <> 'received'
       and (d.at is not null or v.n = r.current_revision)`,
    [tenantId, window.from, window.to],
  );
  return rows.map((row) => ({
    reviewId: row.reviewId,
    rating: row.rating ?? 0,
    submittedAt: row.submittedAt,
    erased: row.erased,
    firstDecision:
      row.action && row.by && row.at ? { action: row.action, by: row.by, at: row.at } : null,
  }));
}

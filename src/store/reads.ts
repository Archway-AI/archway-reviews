import type { IntegrityRow } from "../domain/integrity.ts";
import type { PublicationState } from "../domain/publication.ts";
import type { ScreeningState } from "../domain/screening.ts";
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
  readonly pubN: number | null;
  readonly pubTitle: string | null;
  readonly pubBody: string | null;
  /** The rating of the revision the public already sees, which a decision has covered. */
  readonly pubRating: number | null;
}

const QUEUE_SELECT = `
  select r.id, r.subject_kind as "subjectKind", r.product_id as "productId",
    r.author_display_name as "authorDisplayName", r.state, r.submitted_at as "submittedAt",
    cur.n as "revisionN", cur.title, cur.body, cur.submitted_at as "revisionSubmittedAt",
    coalesce(sr.state, 'not_run') as screening,
    pub.n as "pubN", pub.title as "pubTitle", pub.body as "pubBody", pub.rating as "pubRating"
  from review r
  join review_revision cur on cur.review_id = r.id and cur.n = r.current_revision
  left join screening_result sr on sr.review_id = r.id and sr.revision_n = r.current_revision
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

/** Reviews a deadline sweep must look at: overdue pending reviews and overdue unrejected edits. */
export async function overdueCandidates(
  db: Pick<Db, "query">,
  tenantId: string,
  cutoff: Date,
): Promise<{ id: string }[]> {
  const { rows } = await db.query<{ id: string }>(
    `select r.id from review r
     join review_revision cur on cur.review_id = r.id and cur.n = r.current_revision
     where r.tenant_id = $1 and ${AWAITING}
       and case when r.state = 'pending' then r.submitted_at else cur.submitted_at end <= $2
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
 * Rating, first moderation decision and timing for the integrity check. Imports are not
 * moderation, so a review whose first decision is an import's has none. The rating is the one
 * the reviewer submitted first.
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
    `select r.id as "reviewId", v.rating, r.submitted_at as "submittedAt", (r.state = 'erased') as erased,
       d.action, d.actor_kind as by, d.at
     from review r
     join review_revision v on v.review_id = r.id and v.n = 1
     left join lateral (
       select action, actor_kind, at from decision
       where review_id = r.id and scope = 'review' and action in ('publish', 'reject')
         and actor_kind in ('person', 'rule')
       order by seq limit 1
     ) d on true
     where r.tenant_id = $1 and r.submitted_at >= $2 and r.submitted_at < $3 and r.state <> 'received'`,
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

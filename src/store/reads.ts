import {
  groupStats,
  type GroupCounts,
  type GroupStats,
  type IntegrityRow,
} from "../domain/integrity.ts";
import type { HeldBackAs, PublicationState } from "../domain/publication.ts";
import type { ScreeningState } from "../domain/screening.ts";
import type { FlagView, MediaStatus, ModerationMediaView } from "../domain/views.ts";
import type { Db } from "./db.ts";

/** One pending item for the moderation queue. The query never selects the pending rating. */
export interface QueueRow {
  readonly escalation?: { version: number; escalated: boolean } | null;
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
  readonly heldBackAs: HeldBackAs | null;
  readonly screening: ScreeningState;
  readonly flags: readonly FlagView[];
  readonly media: readonly ModerationMediaView[];
  readonly pubN: number | null;
  readonly pubTitle: string | null;
  readonly pubBody: string | null;
  // No published rating: the decision screen for an edit shows the old text for context only (J5).
}

// Text waiting for a decision: a pending review, or a published review with an edit nobody has
// rejected. Only this text can be published at the deadline.
export const TEXT_AWAITING = `(r.state = 'pending' or (r.state = 'published'
    and r.current_revision > r.published_revision
    and not exists (select 1 from decision d where d.review_id = r.id
      and d.revision_n = r.current_revision and d.scope = 'revision' and d.action = 'reject')))`;

// Waiting for a decision: text waiting, or a published review with media nobody has moderated yet.
export const AWAITING = `(${TEXT_AWAITING} or (r.state = 'published' and exists (
    select 1 from review_media pm
    where pm.tenant_id = r.tenant_id and pm.review_id = r.id and pm.status = 'pending')))`;

// The earliest upload of a review's media nobody has moderated yet, or null.
const PENDING_MEDIA_SINCE = `(select min(pb.created_at) from review_media pm
    join review_media_blob pb on pb.tenant_id = pm.tenant_id and pb.media_id = pm.id
    where pm.tenant_id = r.tenant_id and pm.review_id = r.id and pm.status = 'pending')`;

/**
 * When the wait of an `AWAITING` review began: the waiting revision's submission, or for a
 * published review that waits only on media, the earliest upload of that media.
 */
export const AWAITING_SINCE = `(case when ${TEXT_AWAITING} then cur.submitted_at
  else coalesce(${PENDING_MEDIA_SINCE}, cur.submitted_at) end)`;

/**
 * Whether moderation alert `a` belongs to the current wait of its review `r`: the same revision
 * still waits (not held back by the old app), or, for a wait on media only, the alert was timed
 * from that wait (every delay is positive, so its due time is after the upload). An alert that
 * fired while the text waited stays inactive after the text is decided and a photo arrives.
 */
export const ALERT_ACTIVE = `(a.revision_n = r.current_revision and r.held_back_as is null and (${TEXT_AWAITING}
  or (${AWAITING} and a.due_at > coalesce(${PENDING_MEDIA_SINCE}, '-infinity'::timestamptz))))`;

/** Waits for a decision that falls due. What another app held back waits for a person instead. */
export const ON_THE_CLOCK = `(${AWAITING} and r.held_back_as is null)`;

/** Text waiting on the deadline clock. Pending media alone and held-back reviews never fall due. */
export const TEXT_ON_THE_CLOCK = `(${TEXT_AWAITING} and r.held_back_as is null)`;

// The revision a moderator decides: the current one while text waits, else the published one,
// so a wait on media alone shows the live text and never a rejected edit.
const queueSelect = (team: boolean) => `
  select r.id, r.subject_kind as "subjectKind", r.product_id as "productId",
    r.author_display_name as "authorDisplayName", r.state, r.submitted_at as "submittedAt",
    r.held_back_as as "heldBackAs", cur.n as "revisionN", cur.title, cur.body, cur.submitted_at as "revisionSubmittedAt",
    coalesce(sr.state, 'not_run') as screening,
    coalesce(fl.flags, '[]'::jsonb) as flags,
    coalesce(md.media, '[]'::jsonb) as media,
    ${
      team
        ? `case when r.state = 'pending' then coalesce((
      select jsonb_build_object('version', f.version, 'escalated', f.escalated)
      from review_follow_up f where f.tenant_id = r.tenant_id and f.review_id = r.id
    ), '{"version":0,"escalated":false}'::jsonb) end as escalation,`
        : ""
    }
    pub.n as "pubN", pub.title as "pubTitle", pub.body as "pubBody"
  from review r
  join review_revision cur on cur.review_id = r.id and cur.n =
    (case when ${TEXT_AWAITING} then r.current_revision
      else coalesce(r.published_revision, r.current_revision) end)
  left join screening_result sr on sr.review_id = r.id and sr.revision_n = cur.n
  left join lateral (
    select jsonb_agg(
      jsonb_build_object('id', f.id, 'check', f.check_kind, 'span', f.span, 'status', f.status)
      order by f.created_at, f.id
    ) as flags
    from screening_flag f
    where f.review_id = r.id and f.revision_n = cur.n
  ) fl on true
  left join lateral (
    select jsonb_agg(
      jsonb_build_object('id', m.id, 'kind', m.kind, 'status', m.status, 'width', m.width, 'height', m.height)
      order by m.id
    ) as media
    from review_media m
    where m.tenant_id = r.tenant_id and m.review_id = r.id
  ) md on true
  left join review_revision pub on pub.review_id = r.id and pub.n = r.published_revision
    and r.state = 'published'`;

export async function queueRows(
  db: Pick<Db, "query">,
  tenantId: string,
  limit = 200,
  team = false,
): Promise<QueueRow[]> {
  const pageSize = Number.isSafeInteger(limit) ? Math.min(500, Math.max(1, limit)) : 200;
  // Start with text, then alternate while both kinds of work remain. Keep
  // each prefix stable for smaller limits and the response byte budget.
  // Bound the ranking to two pages and load bodies, flags and media only
  // for the final page. An edit with attachments belongs to text alone.
  // Finding those candidates still groups all pending uploads. Fall back
  // to the review date only if none of its pending uploads has a blob date.
  // Use the unique blob key and single-row review lookups. Before ANALYZE
  // a nested loop can otherwise scan the import again for every attachment.
  const { rows } = await db.query<QueueRow>(
    `with candidates as (
       (select r.id, false as media_only, r.held_back_as is not null as held,
               cur.submitted_at as waiting_since
        from review r
        join review_revision cur on cur.review_id = r.id and cur.n = r.current_revision
        where r.tenant_id = $1 and ${TEXT_AWAITING}
        order by held, waiting_since, r.id limit $2)
       union all
       (select r.id, true, false, coalesce(uploads.since, r.submitted_at) as waiting_since
        from (
          select pm.review_id, min(pb.created_at) as since
          from review_media pm
          left join review_media_blob pb on pb.storage_key = pm.storage_key
            and pb.tenant_id = pm.tenant_id and pb.media_id = pm.id
          where pm.tenant_id = $1 and pm.status = 'pending'
          group by pm.review_id
        ) uploads
        cross join lateral (
          select id, state, submitted_at, current_revision, published_revision
          from review where tenant_id = $1 and id = uploads.review_id limit 1
        ) r
        where r.state = 'published' and not ${TEXT_AWAITING}
        order by waiting_since, r.id limit $2)
     ), page as materialized (
       select id, media_only,
              row_number() over (partition by media_only order by held, waiting_since, id) as position
       from candidates order by position, media_only limit $2
     )
     select item.* from page cross join lateral (
       ${queueSelect(team)} where r.tenant_id = $1 and r.id = page.id limit 1
     ) item
     order by page.position, page.media_only`,
    [tenantId, pageSize],
  );
  return rows;
}

/** Serialized UTF-8 budget for one moderation queue response (the Studio BFF caps it at 8 MiB). */
export const MAX_QUEUE_RESPONSE_BYTES = 6 * 1024 * 1024;
export const MAX_QUEUE_ITEMS = 200;

/**
 * Takes items in order while the serialized JSON array stays within `maxBytes`
 * ("[" + items + "," separators + "]"). Always keeps the first item so a decision is never blocked.
 */
export function takeWithinByteBudget<T>(
  items: readonly T[],
  maxBytes = MAX_QUEUE_RESPONSE_BYTES,
  limit = MAX_QUEUE_ITEMS,
): T[] {
  const out: T[] = [];
  let total = 2;
  for (const item of items) {
    if (out.length >= limit) break;
    const size = Buffer.byteLength(JSON.stringify(item)) + (out.length > 0 ? 1 : 0);
    if (out.length > 0 && total + size > maxBytes) break;
    out.push(item);
    total += size;
  }
  return out;
}

/** `textOnly` skips a review that waits only on media, for a caller that decides text. */
export async function queueRow(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
  options: { readonly textOnly?: boolean; readonly team?: boolean } = {},
): Promise<QueueRow | undefined> {
  const { rows } = await db.query<QueueRow>(
    `${queueSelect(options.team === true)} where r.tenant_id = $1 and r.id = $2
       and ${options.textOnly ? TEXT_AWAITING : AWAITING}`,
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
  readonly awaitingDecision: boolean;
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
    `select m.id, m.review_id as "reviewId", m.kind, m.status, m.storage_key as "storageKey", b.mime_type as "mimeType",
       ${AWAITING} as "awaitingDecision"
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
 * src/domain/deadline.ts (DEADLINE_CLOCK). Pending media alone never qualifies: a moderator
 * decides it, and the deadline never publishes it.
 */
export async function overdueCandidates(
  db: Pick<Db, "query">,
  tenantId: string,
  cutoff: Date,
): Promise<{ id: string }[]> {
  const { rows } = await db.query<{ id: string }>(
    `select r.id from review r
     join review_revision cur on cur.review_id = r.id and cur.n = r.current_revision
     where r.tenant_id = $1 and ${TEXT_ON_THE_CLOCK}
       and cur.submitted_at <= $2
     order by cur.submitted_at, r.id limit 200`,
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
  readonly heldBackAs: HeldBackAs | null;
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

/** Locks the review row so a concurrent decision commits before the caller reads decisions. */
export async function reviewForDecidedView(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
): Promise<DecidedRow | undefined> {
  const { rows } = await db.query<DecidedRow>(
    `select id, state, published_revision as "publishedRevision", current_revision as "currentRevision",
       product_id as "productId", held_back_as as "heldBackAs" from review where tenant_id = $1 and id = $2 for share`,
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

const INTEGRITY_INCLUDED = `with moderation as not materialized (
       select review_id, revision_n, action, actor_kind, at, seq
       from decision
       where tenant_id = $1 and actor_kind in ('person', 'rule')
         and (action in ('publish', 'reject', 'unpublish') or (action = 'revert' and state_after = 'published'))
     ), included as (
       select review_id, n from review_revision
       where tenant_id = $1 and submitted_at >= $2 and submitted_at < $3
       union
       select review_id, revision_n from moderation where at >= $2 and at < $3
     )`;

const INTEGRITY_FROM = `from included i
     join review r on r.id = i.review_id
     join review_revision v on v.review_id = i.review_id and v.n = i.n
     left join lateral (
       select action, actor_kind, min(at) over () as first_at
       from moderation
       where review_id = i.review_id and revision_n = i.n
       order by (action = 'publish') desc, seq desc limit 1
     ) d on true
     where r.tenant_id = $1 and r.state <> 'received'
       and (d.first_at is not null or v.n = r.current_revision)`;

const PUBLISHED_BY = `case when d.action in ('publish', 'revert') and not (r.state = 'unpublished' and v.n = r.published_revision)
  then d.actor_kind end`;

export async function integrityRows(
  db: Pick<Db, "query">,
  tenantId: string,
  window: { from: Date; to: Date },
): Promise<IntegrityRow[]> {
  const { rows } = await db.query<IntegrityRow>(
    `${INTEGRITY_INCLUDED}
     select r.id as "reviewId", coalesce(v.rating, 0) as rating, v.submitted_at as "submittedAt", (r.state = 'erased') as erased,
       d.first_at as "firstDecisionAt", ${PUBLISHED_BY} as "publishedBy"
     ${INTEGRITY_FROM}`,
    [tenantId, window.from, window.to],
  );
  return rows;
}

export async function integrityGroupStats(
  db: Pick<Db, "query">,
  tenantId: string,
  window: { from: Date; to: Date },
): Promise<{ low: GroupStats; high: GroupStats }> {
  const { rows } = await db.query<GroupCounts & { high: boolean }>(
    `${INTEGRITY_INCLUDED}
     select coalesce(v.rating, 0) >= 4 as high,
       count(*)::int as total,
       count(d.first_at)::int as decided,
       count(${PUBLISHED_BY})::int as published,
       (count(*) filter (where ${PUBLISHED_BY} = 'rule'))::int as "byRule",
       percentile_cont(0.5) within group (order by (
         floor(extract(epoch from d.first_at) * 1000) - floor(extract(epoch from v.submitted_at) * 1000)
       )::float8) as "medianDecisionMs"
     ${INTEGRITY_FROM} and r.state <> 'erased' and d.first_at is not null
     group by 1`,
    [tenantId, window.from, window.to],
  );
  const group = (high: boolean) =>
    groupStats(
      rows.find((row) => row.high === high) ?? {
        total: 0,
        decided: 0,
        published: 0,
        byRule: 0,
        medianDecisionMs: null,
      },
    );
  return { low: group(false), high: group(true) };
}

import {
  MAX_DECIDED_RESPONSE_BYTES,
  REVIEW_EXPORT_LIMIT,
  type ReviewExportRow,
} from "../domain/review-export.ts";
import { FOLLOW_UP_LIMIT, type TeamRow } from "../domain/bulk-follow-up.ts";
import type { RatingSnapshot } from "../domain/migration-reconciliation.ts";
import type { ExtraReviewFilters, ReplyFilter } from "../domain/review-views.ts";
import type { DecisionAction } from "../domain/decision.ts";
import type { DecidedState, HeldBackAs } from "../domain/publication.ts";
import type { RejectionReason } from "../domain/reasons.ts";
import type { FlagView } from "../domain/views.ts";
import type { Db } from "./db.ts";
import { storedProductNames } from "./product-names.ts";
import { takeWithinByteBudget } from "./reads.ts";

/** Serialized UTF-8 budget for a decided list page or a reply page (the Studio BFF caps both at 2 MiB). */
export { MAX_DECIDED_RESPONSE_BYTES };
const PAGE_ENVELOPE_BYTES = 256;
const REPLY_PREVIEW_CHARS = 2_000;

export interface DecidedReviewFilter extends ExtraReviewFilters {
  /** From the signed actor only. Never deserialize this value from query parameters. */
  readonly operatorId?: string;
  readonly state?: DecidedState;
  readonly productId?: string;
  readonly rating?: 1 | 2 | 3 | 4 | 5;
  readonly subject?: "product" | "store";
  readonly replied?: ReplyFilter;
  readonly search?: string;
  readonly limit: number;
  readonly offset: number;
}

export interface DecidedReviewReply {
  readonly id: string;
  readonly body: string;
  readonly shownOnSite: boolean;
  readonly emailed: boolean;
  readonly emailStatus?: "unconfirmed" | "queued" | "accepted";
  /** The mail service may or may not have the email. */
  readonly emailUnconfirmed?: true;
  readonly createdAt: Date;
}

export interface DecidedReviewAttribute {
  readonly attributeKey: string;
  readonly attributeLabel: string;
  readonly valueText: string;
  readonly numericScale: number | null;
}

export interface DecidedReviewListItem {
  readonly id: string;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
  readonly productName: string | null;
  readonly authorDisplayName: string | null;
  readonly state: DecidedState;
  readonly heldBackAs?: HeldBackAs | null;
  readonly verifiedBuyer: boolean;
  readonly affiliation: "none" | "employee" | "affiliated";
  readonly incentiveDisclosed: boolean;
  readonly submittedAt: Date;
  readonly revisionN: number;
  readonly rating: number;
  readonly title: string | null;
  readonly body: string;
  readonly decision: {
    readonly id: string;
    readonly kind: DecisionAction;
    readonly reason: RejectionReason | null;
    readonly at: Date;
    readonly actorRole: string | null;
  };
  readonly replyCount: number;
  readonly unconfirmedEmail?: boolean | undefined;
  /** The start of the newest reply. Absent from an API older than the Studio. */
  readonly latestReply?: Pick<DecidedReviewReply, "body" | "shownOnSite" | "createdAt"> | null;
  /** Where the review came from, as in `review_source`. Absent from an API older than the Studio. */
  readonly source?: string;
  readonly followUp?: { tags: readonly string[]; assigned: boolean; escalated: boolean } | null;
  readonly mediaCount: number;
  readonly attributes: readonly DecidedReviewAttribute[];
  /** Screening flags of the decided revision only, never of a pending edit. */
  readonly flags: readonly FlagView[];
}

export interface DecidedReviewPage {
  readonly items: readonly DecidedReviewListItem[];
  readonly total: number;
  /** The requested limit, or the number of items returned when the byte budget cut the page short. */
  readonly limit: number;
  readonly offset: number;
}

export interface DecidedReviewReplyPage {
  readonly items: readonly DecidedReviewReply[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
}

type ItemRow = Omit<DecidedReviewListItem, "decision" | "latestReply" | "productName"> & {
  readonly replyBody: string | null;
  readonly replyOnSite: boolean | null;
  readonly replyAt: Date | null;
  readonly decisionId: string;
  readonly decisionKind: DecisionAction;
  readonly decisionReason: RejectionReason | null;
  readonly decisionAt: Date;
  readonly decisionActorRole: string | null;
};

export const escapeLike = (value: string): string => value.replace(/[\\%_]/g, (c) => `\\${c}`);

const DECIDED_REVIEW = `r.tenant_id = $1 and r.state in ('published', 'rejected', 'unpublished')`;

/** A decision `d` that can be effective: review scope, not a revert, and not undone by one. */
const REVIEW_DECISION = `d.scope = 'review' and d.action <> 'revert'`;
const CANDIDATE_DECISION = `${REVIEW_DECISION}
  and not exists (select 1 from decision x where x.tenant_id = d.tenant_id
    and x.review_id = d.review_id and x.reverts_decision_id = d.id)`;

/**
 * Only the decided revision (16 CFR 465): the published revision for published and unpublished
 * reviews, the rejected one for rejected reviews. A pending edit is never selected, matched or
 * filtered on.
 *
 * Probe the (review_id, n) primary key once. Joining on tenant inside the probe can
 * build a tenant-wide bitmap per review before statistics refresh. LIMIT keeps the
 * unique lookup separate. Both the tenant join and row security still apply.
 */
const DECIDED_REVISION = `join lateral (
    select tenant_id, n, rating, title, body from review_revision
    where review_id = r.id
      and n = case when r.state = 'rejected' then eff.revision_n
                   else coalesce(r.published_revision, eff.revision_n) end
    limit 1
  ) v on v.tenant_id = r.tenant_id`;

const EFFECTIVE_DECISION = `join lateral (
    select d.id, d.action, d.reason_code, d.at, d.actor_role, d.revision_n
    from decision d
    where d.tenant_id = r.tenant_id and d.review_id = r.id and ${CANDIDATE_DECISION}
    order by d.seq desc limit 1
  ) eff on true`;

/** Every decided review with its effective decision `eff` and decided revision `v`. */
const DECIDED_FROM_REVISIONS = `from review r
  join (
    select distinct on (d.review_id) d.review_id, d.revision_n
    from decision d
    where d.tenant_id = $1 and ${CANDIDATE_DECISION}
    order by d.review_id, d.seq desc
  ) eff on eff.review_id = r.id
  ${DECIDED_REVISION}
  where ${DECIDED_REVIEW}`;

/**
 * Every decided review, reading only `review` and an index probe of `decision`. Revisions are
 * append-only and every decision and published_revision names one that exists, so a decided
 * review has a decided revision exactly when it has an effective decision. The probe is a lateral
 * `limit 1`: an `exists` becomes a semi-join, which the planner may hash over a full scan of
 * `decision`.
 */
const HAS_DECISION = `join lateral (select 1 from decision d
    where d.tenant_id = r.tenant_id and d.review_id = r.id and ${CANDIDATE_DECISION}
    limit 1) decided on true`;
const DECIDED_FROM_REVIEWS = `from review r ${HAS_DECISION}
  where ${DECIDED_REVIEW}`;

/**
 * A published review identifies its revision without a decision walk.
 * Start with this tenant's matching ratings. Check the actual publication
 * pointer before probing for a surviving decision, even if a cached rating
 * has drifted. LIMIT keeps the review lookup on its unique key.
 */
const PUBLISHED_BY_RATING = `from review_revision v
  join lateral (
    select id, tenant_id, published_revision, submitted_at, state, product_id,
           subject_kind, source, app_verification_status
    from review where id = v.review_id limit 1
  ) r on r.tenant_id = v.tenant_id and r.published_revision = v.n
  ${HAS_DECISION}
  where v.tenant_id = $1 and ${DECIDED_REVIEW}`;

/**
 * Start the partial decision index at this tenant's lowest review ID.
 * Filtering the lower bound by state can scan a pending-only store.
 * EXCEPT removes exact reversal targets. INTERSECT counts each decided
 * review with a surviving decision once.
 */
const COUNT_INBOX = `select count(*)::int as total from (
  select r.id from review r where ${DECIDED_REVIEW}
  intersect
  select review_id from (
    select d.review_id, d.id from decision d
    where d.tenant_id = $1 and ${REVIEW_DECISION}
      and d.review_id >= (select id from review where tenant_id = $1 order by id limit 1)
    except
    select review_id, reverts_decision_id from decision
    where tenant_id = $1 and reverts_decision_id is not null
  ) effective
) decided`;

/** Match rating and text against the same decided revision the operator sees. */
function filterSql(filter: DecidedReviewFilter, params: unknown[]) {
  const clauses: string[] = [];
  let readsRevision = false;
  const param = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  if (filter.assignment || filter.escalation || filter.tag) {
    const follow =
      "select 1 from review_follow_up f where f.tenant_id=r.tenant_id and f.review_id=r.id";
    const present: string[] = [];
    if (filter.tag) present.push(`f.tags @> array[${param(filter.tag)}]::text[]`);
    if (filter.assignment === "mine") present.push(`f.owner_id=${param(filter.operatorId)}`);
    if (filter.assignment === "assigned") present.push("f.owner_id is not null");
    if (filter.escalation === "open") present.push("f.escalated");
    if (present.length) clauses.push(`exists(${follow} and ${present.join(" and ")})`);
    // Untouched reviews have no follow-up row and are unassigned with no escalation.
    if (filter.assignment === "unassigned")
      clauses.push(`not exists(${follow} and f.owner_id is not null)`);
    if (filter.escalation === "none") clauses.push(`not exists(${follow} and f.escalated)`);
  }
  if (filter.source) clauses.push(`r.source = ${param(filter.source)}::review_source`);
  if (filter.products)
    clauses.push(`r.product_id = any(${param(filter.products.split(","))}::text[])`);
  if (filter.from)
    clauses.push(`r.submitted_at >= ${param(filter.from + "T00:00:00Z")}::timestamptz`);
  if (filter.through)
    clauses.push(
      `r.submitted_at < (${param(filter.through + "T00:00:00Z")}::timestamptz + interval '24 hours')`,
    );
  if (filter.buyer)
    clauses.push(
      `r.app_verification_status ${filter.buyer === "verified" ? "=" : "<>"} 'verified_buyer'`,
    );
  if (filter.media) {
    const kind =
      filter.media === "image" || filter.media === "video"
        ? ` and m.kind=${param(filter.media)}::media_kind`
        : "";
    clauses.push(
      `${filter.media === "without" ? "not " : ""}exists(select 1 from review_media m where m.tenant_id=r.tenant_id and m.review_id=r.id${kind})`,
    );
  }
  if (filter.state !== undefined)
    clauses.push(`r.state = ${param(filter.state)}::publication_state`);
  if (filter.productId !== undefined) clauses.push(`r.product_id = ${param(filter.productId)}`);
  if (filter.rating !== undefined) {
    clauses.push(`v.rating = ${param(filter.rating)}`);
    readsRevision = true;
  }
  if (filter.subject !== undefined)
    clauses.push(`r.subject_kind = ${param(filter.subject)}::subject_kind`);
  if (filter.replied !== undefined) {
    const replies = "select 1 from reply p where p.tenant_id = r.tenant_id and p.review_id = r.id";
    if (filter.replied !== "site")
      clauses.push(`${filter.replied ? "" : "not "}exists (${replies})`);
    if (filter.replied === "site" || filter.replied === "private")
      clauses.push(
        `${filter.replied === "site" ? "" : "not "}exists (${replies} and p.shown_on_site)`,
      );
  }
  if (filter.search !== undefined) {
    const p = param(`%${escapeLike(filter.search)}%`);
    clauses.push(
      `(v.title ilike ${p} escape '\\' or v.body ilike ${p} escape '\\' or r.author_display_name ilike ${p} escape '\\')`,
    );
    readsRevision = true;
  }
  return { sql: clauses.map((clause) => ` and ${clause}`).join(""), readsRevision };
}

const DECIDED_FROM_EFFECTIVE_REVISION = `from review r ${EFFECTIVE_DECISION} ${DECIDED_REVISION}
  where ${DECIDED_REVIEW}`;

/** Aggregate the whole selection in one snapshot. No review text, replies or buyer fields.
 * Never return a truncated file that would look like a complete reconciliation. */
export async function decidedRatingSnapshot(
  db: Pick<Db, "query">,
  tenantId: string,
  filter: DecidedReviewFilter,
): Promise<RatingSnapshot[] | null> {
  const params: unknown[] = [tenantId];
  const filters = filterSql(filter, params);
  const { rows } = await db.query<RatingSnapshot>(
    `select r.subject_kind::text as scope, coalesce(r.product_id,'site') as id,
      array[count(*) filter(where v.rating=1), count(*) filter(where v.rating=2),
            count(*) filter(where v.rating=3), count(*) filter(where v.rating=4),
            count(*) filter(where v.rating=5)]::int[] as stars
     ${DECIDED_FROM_EFFECTIVE_REVISION}${filters.sql}
     group by r.subject_kind,r.product_id
     order by r.subject_kind,r.product_id
     limit 10001`,
    params,
  );
  if (rows.length > 10000 || Buffer.byteLength(JSON.stringify(rows)) > MAX_DECIDED_RESPONSE_BYTES)
    return null;
  return rows;
}

/** One database snapshot. Refuse overflow rather than return a plausible partial file.
 * Use the page's ordering and effective revision, including when a newer edit is pending. */
export async function decidedReviewExport(
  db: Pick<Db, "query">,
  tenantId: string,
  filter: DecidedReviewFilter,
): Promise<ReviewExportRow[] | null> {
  const rows = await decidedReviewExportPage(db, tenantId, filter, null, REVIEW_EXPORT_LIMIT + 1);
  return rows.length > REVIEW_EXPORT_LIMIT ||
    Buffer.byteLength(JSON.stringify(rows)) > MAX_DECIDED_RESPONSE_BYTES
    ? null
    : rows;
}

/**
 * Up to `limit` export rows in the export's order (newest first), after review `after`, the last
 * row of the previous page. Pages continue by key, so no row repeats or goes missing when
 * reviews arrive between pages.
 */
export async function decidedReviewExportPage(
  db: Pick<Db, "query">,
  tenantId: string,
  filter: DecidedReviewFilter,
  after: string | null,
  limit: number,
): Promise<ReviewExportRow[]> {
  const params: unknown[] = [tenantId];
  const filters = filterSql(filter, params);
  if (after !== null) params.push(after);
  const keyset =
    after === null
      ? ""
      : ` and (r.submitted_at, r.id) < (select a.submitted_at, a.id from review a
            where a.tenant_id = $1 and a.id = $${params.length}::uuid)`;
  params.push(limit);
  const { rows } = await db.query<ReviewExportRow>(
    `select r.id, r.subject_kind as "subjectKind", r.product_id as "productId", r.state,
      v.n as "revisionN", v.rating, r.submitted_at as "submittedAt"
     ${DECIDED_FROM_EFFECTIVE_REVISION}${filters.sql}${keyset}
     order by r.submitted_at desc,r.id desc limit $${params.length}::int`,
    params,
  );
  return rows;
}

/** Read just identities and team flags. No reviewer or private note content enters a bulk plan. */
export async function followUpSelection(
  db: Pick<Db, "query">,
  tenantId: string,
  filter: DecidedReviewFilter,
) {
  const params: unknown[] = [tenantId];
  const filters = filterSql(filter, params);
  const { rows } = await db.query<TeamRow & { revision: number; state: string }>(
    `select chosen.*,coalesce(f.version,0) as version,coalesce(f.tags,'{}'::text[]) as tags,coalesce(f.escalated,false) as escalated
   from (select r.id,r.state,v.n as revision
     ${DECIDED_FROM_EFFECTIVE_REVISION}${filters.sql}
     order by r.id limit ${FOLLOW_UP_LIMIT + 1}) chosen
   left join review_follow_up f on f.tenant_id=$1 and f.review_id=chosen.id order by chosen.id`,
    params,
  );
  return rows;
}

/** Keep ID selection, hydration and flags in the same repeatable-read tenant transaction. */
export async function decidedReviewPage(
  db: Pick<Db, "query">,
  tenantId: string,
  filter: DecidedReviewFilter,
): Promise<DecidedReviewPage> {
  const params: unknown[] = [tenantId];
  const filters = filterSql(filter, params);
  const publishedRating =
    filter.state === "published" && filter.rating !== undefined && filter.search === undefined;
  const revisionSource = publishedRating ? PUBLISHED_BY_RATING : DECIDED_FROM_REVISIONS;
  const matched = (filters.readsRevision ? revisionSource : DECIDED_FROM_REVIEWS) + filters.sql;
  const pageOrder = `order by r.submitted_at desc, r.id desc
    limit $${params.length + 1} offset $${params.length + 2}`;
  const pageParams = [...params, filter.limit, filter.offset];
  // Search and rating already read every matching revision to count the result.
  // Retain only IDs and timestamps in PostgreSQL, then hydrate the selected IDs.
  const count = filters.sql ? `select count(*)::int as total ${matched}` : COUNT_INBOX;
  const { rows: counted } = await db.query<{ total: number; ids?: string[] }>(
    filters.readsRevision
      ? `with matches as materialized (select r.id, r.submitted_at ${matched})
          select count(*)::int as total, array(select r.id from matches r ${pageOrder}) as ids
          from matches`
      : count,
    filters.readsRevision ? pageParams : params,
  );
  // The count and page share a snapshot. Avoid walking the skipped decisions
  // for a deep unfiltered window the count already proves empty.
  const total = counted[0]?.total ?? 0;
  if (!filters.sql && filter.offset >= 1_000 && filter.offset >= total)
    return { items: [], total, limit: filter.limit, offset: filter.offset };
  const ids = counted[0]?.ids;
  const selection = ids
    ? "unnest($2::uuid[]) page(id)"
    : `(select r.id ${matched} ${pageOrder}) page`;
  const { rows } = await db.query<ItemRow>(
    `select r.id, r.subject_kind as "subjectKind", r.product_id as "productId",
       r.author_display_name as "authorDisplayName", r.state, r.held_back_as as "heldBackAs", r.source::text as source,
       (r.app_verification_status = 'verified_buyer') as "verifiedBuyer",
       case when f.review_id is not null then jsonb_build_object('tags',f.tags,'assigned',f.owner_id is not null,'escalated',f.escalated) end as "followUp",
       r.affiliation::text as affiliation,
       (coalesce(r.incentive ->> 'kind' = 'free_product', false)
         or coalesce((r.incentive ->> 'disclosed')::boolean, false)) as "incentiveDisclosed",
       r.submitted_at as "submittedAt",
       v.n as "revisionN", v.rating, v.title, v.body,
       eff.id as "decisionId", eff.action as "decisionKind", eff.reason_code as "decisionReason",
       eff.at as "decisionAt", eff.actor_role as "decisionActorRole",
       latest.body as "replyBody", latest.shown_on_site as "replyOnSite", latest.posted_at as "replyAt",
       coalesce((select json_agg(json_build_object('id',sf.id,'check',sf.check_kind,'span',sf.span,'status',sf.status)
                       order by sf.created_at,sf.id)
          from screening_flag sf where sf.tenant_id=r.tenant_id and sf.review_id=r.id
          and sf.revision_n=v.n), '[]'::json) as flags,
       coalesce((select json_agg(json_build_object('attributeKey',a.attribute_key,'attributeLabel',a.attribute_label,
                                   'valueText',a.value_text,'numericScale',a.numeric_scale) order by a.attribute_key)
          from review_attribute a where a.tenant_id=r.tenant_id and a.review_id=r.id), '[]'::json) as attributes,
       exists (select 1 from reply_command c
               where c.tenant_id=r.tenant_id and c.review_id=r.id and c.email_status='unconfirmed') as "unconfirmedEmail",
       (select count(*)::int from reply p
         where p.tenant_id = r.tenant_id and p.review_id = r.id) as "replyCount",
       (select count(*)::int from review_media m
         where m.tenant_id = r.tenant_id and m.review_id = r.id) as "mediaCount"
     from ${selection}
     join review r on r.tenant_id = $1 and r.id = page.id
     left join review_follow_up f on f.tenant_id=r.tenant_id and f.review_id=r.id
     ${EFFECTIVE_DECISION}
     ${DECIDED_REVISION}
     left join lateral (
       select left(p.body, ${REPLY_PREVIEW_CHARS}) as body, p.shown_on_site, p.posted_at
       from reply p where p.tenant_id=r.tenant_id and p.review_id=r.id
       order by p.posted_at desc,p.id desc limit 1
     ) latest on true
     order by r.submitted_at desc, r.id desc`,
    ids ? [tenantId, ids] : pageParams,
  );
  // A repeatable-read page can be short if a chosen revision is missing.
  // Reject it before byte budgeting. Refilling from later IDs would duplicate
  // items when the caller advances its offset on the original result set.
  if (rows.length !== Math.max(0, Math.min(filter.limit, total - filter.offset))) {
    throw new Error("Decided review page does not match the selected window");
  }
  // One lookup for the page: in the select list it would also run for every row `offset` skips.
  const names = await storedProductNames(
    db,
    tenantId,
    rows.map((row) => row.productId),
  );
  const items = takeWithinByteBudget(
    rows.map(
      ({
        decisionId,
        decisionKind,
        decisionReason,
        decisionAt,
        decisionActorRole,
        replyBody,
        replyOnSite,
        replyAt,
        unconfirmedEmail,
        heldBackAs,
        ...row
      }) => ({
        ...row,
        ...(heldBackAs ? { heldBackAs } : {}),
        ...(unconfirmedEmail ? { unconfirmedEmail } : {}),
        productName: names.get(row.productId ?? "") ?? null,
        decision: {
          id: decisionId,
          kind: decisionKind,
          reason: decisionReason,
          at: decisionAt,
          actorRole: decisionActorRole,
        },
        latestReply:
          replyAt && replyBody !== null && replyOnSite !== null
            ? { body: replyBody, shownOnSite: replyOnSite, createdAt: replyAt }
            : null,
      }),
    ),
    MAX_DECIDED_RESPONSE_BYTES - PAGE_ENVELOPE_BYTES,
    filter.limit,
  );
  return {
    items,
    total,
    limit: items.length < rows.length ? items.length : filter.limit,
    offset: filter.offset,
  };
}

export async function decidedReviewReplyStats(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
) {
  const { rows } = await db.query<{ total: number; unconfirmedEmail: boolean }>(
    `select count(*)::int as total,
       exists(select 1 from reply_command where tenant_id=$1 and review_id=$2 and email_status='unconfirmed') as "unconfirmedEmail"
     from reply where tenant_id = $1 and review_id = $2`,
    [tenantId, reviewId],
  );
  return rows[0]!;
}

export async function decidedReviewReplyPage(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
  page: { readonly limit: number; readonly offset: number },
): Promise<DecidedReviewReplyPage> {
  const { total } = await decidedReviewReplyStats(db, tenantId, reviewId);
  const { rows } = await db.query<
    Omit<DecidedReviewReply, "emailStatus"> & {
      emailStatus: NonNullable<DecidedReviewReply["emailStatus"]> | null;
    }
  >(
    `select r.id, r.body, r.shown_on_site as "shownOnSite", r.emailed, r.posted_at as "createdAt",
       case when c.email_status='refused' then 'unconfirmed' else c.email_status end as "emailStatus"
     from reply r left join reply_command c on c.tenant_id=r.tenant_id and c.review_id=r.review_id
       and c.reply_id=r.id and c.email_status is not null
     where r.tenant_id = $1 and r.review_id = $2
     order by r.posted_at, r.id
     limit $3 offset $4`,
    [tenantId, reviewId, page.limit, page.offset],
  );
  const items = takeWithinByteBudget(
    rows.map(({ emailStatus, ...reply }) => ({
      ...reply,
      ...(emailStatus ? { emailStatus } : {}),
      ...(emailStatus === "unconfirmed" ? { emailUnconfirmed: true as const } : {}),
    })),
    MAX_DECIDED_RESPONSE_BYTES - PAGE_ENVELOPE_BYTES,
    page.limit,
  );
  return {
    items,
    total,
    limit: items.length < rows.length ? items.length : page.limit,
    offset: page.offset,
  };
}

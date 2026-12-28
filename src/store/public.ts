import type { FeedScope, ReviewCursor, ReviewFilters, ReviewSort } from "../domain/review-query.ts";
import { NO_FILTERS, toPrefixTsquery } from "../domain/review-query.ts";
import type { Db } from "./db.ts";

export interface PublicRow {
  readonly id: string;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
  readonly rating: number;
  readonly title: string | null;
  readonly body: string;
  readonly authorName: string | null;
  readonly verified: boolean;
  readonly affiliation: "none" | "employee" | "affiliated";
  readonly incentive: { kind?: string; disclosed?: boolean };
  readonly language: string | null;
  /** The published revision; a cached translation is keyed by it. */
  readonly revision: number;
  readonly submittedAt: Date;
}

export interface PublicReviewAttribute {
  readonly key: string;
  readonly label: string;
  readonly valueText: string;
  readonly numericScale: number | null;
}

export interface PublicRowWithExtras extends PublicRow {
  readonly replies: readonly { readonly body: string; readonly postedAt: string }[];
  readonly media: readonly {
    readonly id: string;
    readonly kind: string;
    readonly width: number | null;
    readonly height: number | null;
    /** Present only on a published video whose provider asset is `ready`. */
    readonly playbackUrl?: string;
    readonly posterUrl?: string;
    readonly durationMs?: number;
  }[];
  readonly helpfulYesCount: number;
  readonly helpfulNoCount: number;
  readonly attributes: readonly PublicReviewAttribute[];
}

/** The columns of a published review `r` that do not need its revision. */
const REVIEW_COLUMNS = `r.id, r.subject_kind as "subjectKind", r.product_id as "productId",
  r.author_display_name as "authorName",
  (r.app_verification_status = 'verified_buyer') as verified, r.affiliation, r.incentive, r.language,
  r.published_revision as revision, r.submitted_at as "submittedAt"`;

/** Joins the published revision `v` of `r`, a row with the review's `id` and `published_revision`. */
const JOIN_REVISION = "join review_revision v on v.review_id = r.id and v.n = r.published_revision";

/** `r` is a published review joined to its published revision `v`. */
const ROW_COLUMNS = `${REVIEW_COLUMNS}, v.rating, v.title, v.body`;

const EXTRAS_COLUMNS = `rpl.replies, med.media, coalesce(hs.yes_count, 0) as "helpfulYesCount",
  coalesce(hs.no_count, 0) as "helpfulNoCount", attr.attributes`;

/** Joins `EXTRAS_COLUMNS` onto `r`, a row with the review's `id` and `tenant_id`. */
const LATERAL_EXTRAS = `
  left join lateral (
    select coalesce(
      jsonb_agg(
        jsonb_build_object('body', rp.body, 'postedAt', to_char(rp.posted_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        order by rp.posted_at, rp.id
      ),
      '[]'::jsonb
    ) as replies
    from reply rp
    where rp.review_id = r.id and rp.shown_on_site
  ) rpl on true
  left join lateral (
    select coalesce(
      jsonb_agg(
        jsonb_build_object('id', m.id, 'kind', m.kind, 'width', m.width, 'height', m.height)
        || case when va.media_id is null then '{}'::jsonb else jsonb_strip_nulls(jsonb_build_object(
          'playbackUrl', va.playback_url, 'posterUrl', va.poster_url, 'durationMs', va.duration_ms
        )) end
        order by m.id
      ),
      '[]'::jsonb
    ) as media
    from review_media m
    left join review_media_video_asset va
      on va.tenant_id = m.tenant_id and va.media_id = m.id
      and m.kind = 'video' and va.status = 'ready'
    where m.review_id = r.id and m.status = 'published'
  ) med on true
  left join review_helpfulness_summary hs on hs.tenant_id = r.tenant_id and hs.review_id = r.id
  left join lateral (
    select coalesce(
      jsonb_agg(
        jsonb_build_object('key', a.attribute_key, 'label', a.attribute_label,
          'valueText', a.value_text, 'numericScale', a.numeric_scale)
        order by a.attribute_key
      ),
      '[]'::jsonb
    ) as attributes
    from review_card_attribute a
    where a.tenant_id = r.tenant_id and a.review_id = r.id
  ) attr on true`;

export async function publishedReviewWithExtras(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
): Promise<PublicRowWithExtras | undefined> {
  const { rows } = await db.query<PublicRowWithExtras>(
    `select ${ROW_COLUMNS}, ${EXTRAS_COLUMNS}
     from review r
     ${JOIN_REVISION}
     ${LATERAL_EXTRAS}
     where r.tenant_id = $1 and r.state = 'published' and r.id = $2 and ${activeTenant("$1")}`,
    [tenantId, reviewId],
  );
  return rows[0];
}

/**
 * A stale cached key must not serve a selection. The left join distinguishes a live store
 * with no picks (one null id) from a missing, rotated or inactive key (no rows).
 */
export async function featuredReviews(
  db: Pick<Db, "query">,
  tenantId: string,
  publicKey: string,
): Promise<PublicRowWithExtras[] | null> {
  const { rows } = await db.query<PublicRowWithExtras | { id: null }>(
    `select picked.*
     from tenant t
     left join lateral (
       select r.*, v.rating, v.title, v.body, ${EXTRAS_COLUMNS}
       from (
         select r.tenant_id, r.published_revision, ${REVIEW_COLUMNS}
         from review r
         where r.tenant_id = t.id and r.state = 'published'
           and r.featured_revision is not null and r.featured_revision = r.published_revision
           and r.featured_generation = t.lifecycle_generation
         order by r.submitted_at desc, r.id desc
         limit 12
       ) r
       ${JOIN_REVISION} and v.tenant_id = r.tenant_id and v.erased_at is null
       ${LATERAL_EXTRAS}
     ) picked on true
     where t.id = $1 and t.public_key = $2
       and t.uninstalled_at is null and t.redact_requested_at is null and t.redacted_at is null
       and not exists (
         select 1 from host_install hi
         where hi.tenant_id = t.id and (hi.install_state <> 'installed' or hi.uninstalled_at is not null)
       )
     order by picked."submittedAt" desc, picked.id desc`,
    [tenantId, publicKey],
  );
  if (rows.length === 0) return null;
  return rows.filter((row): row is PublicRowWithExtras => row.id !== null);
}

/** Which published reviews a query reads: one product's, or the tenant's feed. */
export type ReviewSubject =
  | { readonly kind: "product"; readonly productId: string }
  | { readonly kind: "feed"; readonly scope: FeedScope };

const HAS_PUBLISHED_MEDIA = `exists (select 1 from review_media m
  where m.review_id = r.id and m.status = 'published')`;

/**
 * Each sort orders by its key, then newest first. `null` is `most_recent`, which has no key. A
 * key is a whole number, so a cursor carries it exactly.
 */
const SORT_KEYS: Record<
  ReviewSort,
  { readonly sql: string; readonly direction: "asc" | "desc" } | null
> = {
  most_recent: null,
  most_helpful: {
    sql: `coalesce((select hs.yes_count from review_helpfulness_summary hs
        where hs.tenant_id = r.tenant_id and hs.review_id = r.id), 0)`,
    direction: "desc",
  },
  highest_rating: { sql: "r.published_rating", direction: "desc" },
  lowest_rating: { sql: "r.published_rating", direction: "asc" },
  with_media: { sql: `(${HAS_PUBLISHED_MEDIA})::int`, direction: "desc" },
};

/** The same expression `review_revision_search` indexes, so the planner can use it. */
const SEARCH_DOCUMENT = `to_tsvector('simple'::regconfig, coalesce(v.title, '') || ' ' || coalesce(v.body, ''))`;

class Params {
  readonly values: unknown[] = [];
  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

/** Narrowing a public read adds beyond the shopper filters. */
export interface PublishedScope {
  /** Only reviews written in this ISO 639-1 language. */
  readonly language?: string | undefined;
  /** Only reviews whose title or body matches this `topicPattern` (a case-insensitive regex). */
  readonly topicPattern?: string | undefined;
}

/** True when the predicates read the published revision `v`, so the query must join it. */
function readsRevision(filters: ReviewFilters, scope: PublishedScope): boolean {
  return filters.searchTerms !== undefined || scope.topicPattern !== undefined;
}

/**
 * True only while the tenant at placeholder `ref` is installed and not being redacted. A public
 * read checks it in the same statement, so a caller that resolved the tenant's key before an
 * uninstall or a shop/redact still sees nothing.
 */
function activeTenant(ref: string): string {
  return `exists (select 1 from tenant t where t.id = ${ref} and t.uninstalled_at is null
    and t.redact_requested_at is null and t.redacted_at is null)`;
}

/**
 * The predicates on `r`, and on `v` for a search or a topic, that pick the subject's rows the
 * filters keep. A tenant that is uninstalled or being redacted shows nothing, even to a caller that
 * resolved its key before the change.
 */
function wherePublished(
  params: Params,
  tenantId: string,
  subject: ReviewSubject,
  filters: ReviewFilters,
  scope: PublishedScope = {},
): string {
  const tenant = params.add(tenantId);
  const where = [`r.tenant_id = ${tenant}`, "r.state = 'published'", activeTenant(tenant)];
  if (scope.language !== undefined) where.push(`r.language = ${params.add(scope.language)}`);
  if (scope.topicPattern !== undefined) {
    where.push(
      `(coalesce(v.title, '') || ' ' || coalesce(v.body, '')) ~* ${params.add(scope.topicPattern)}`,
    );
  }
  if (subject.kind === "product") {
    where.push("r.subject_kind = 'product'", `r.product_id = ${params.add(subject.productId)}`);
  } else if (subject.scope !== "all") {
    where.push(`r.subject_kind = ${params.add(subject.scope)}::subject_kind`);
  }
  if (filters.rating !== undefined)
    where.push(`r.published_rating = ${params.add(filters.rating)}`);
  if (filters.verifiedOnly) where.push("r.app_verification_status = 'verified_buyer'");
  if (filters.withMedia) where.push(HAS_PUBLISHED_MEDIA);
  if (filters.searchTerms) {
    where.push(
      `${SEARCH_DOCUMENT} @@ to_tsquery('simple'::regconfig, ${params.add(toPrefixTsquery(filters.searchTerms))})`,
    );
  }
  if (filters.variantId) where.push(`r.variant_id = ${params.add(filters.variantId)}`);
  for (const attribute of [
    ...(filters.attribute ? [filters.attribute] : []),
    ...(filters.attributes ?? []),
  ]) {
    where.push(`exists (select 1 from review_card_attribute a
      where a.tenant_id = r.tenant_id and a.review_id = r.id
        and a.attribute_key = ${params.add(attribute.key)}
        and a.value_text = ${params.add(attribute.value)})`);
  }
  return where.join(" and ");
}

export interface QueriedRow extends PublicRowWithExtras {
  /** The row's sort key, null for `most_recent`. A cursor after this row carries it. */
  readonly sortKey: number | null;
}

/**
 * One page of the subject's published reviews that the filters keep, in the query's sort, after
 * its cursor. The page is chosen first, then only its rows get their revision's text, replies,
 * media and attributes. Only a search reads the revision to choose the page.
 */
export async function queryPublishedReviews(
  db: Pick<Db, "query">,
  tenantId: string,
  subject: ReviewSubject,
  query: {
    readonly sort: ReviewSort;
    readonly filters: ReviewFilters;
    readonly limit: number;
    readonly after?: ReviewCursor | undefined;
    readonly scope?: PublishedScope;
  },
): Promise<QueriedRow[]> {
  const params = new Params();
  const scope = query.scope ?? {};
  const where = [wherePublished(params, tenantId, subject, query.filters, scope)];
  const key = SORT_KEYS[query.sort];
  const after = query.after;
  if (after) {
    const newer = `(r.submitted_at, r.id) < (${params.add(after.submittedAt)}::timestamptz, ${params.add(after.id)}::uuid)`;
    if (key === null || after.key === null) {
      where.push(newer);
    } else {
      const at = `${params.add(after.key)}::int`;
      where.push(
        `(${key.sql} ${key.direction === "desc" ? "<" : ">"} ${at} or (${key.sql} = ${at} and ${newer}))`,
      );
    }
  }
  const order = (keyRef: string, prefix: string) =>
    `${key ? `${keyRef} ${key.direction}, ` : ""}${prefix}submitted_at desc, ${prefix}id desc`;
  const limit = params.add(query.limit);
  const { rows } = await db.query<QueriedRow>(
    `with page as (
       select r.tenant_id, r.submitted_at, r.published_revision, ${REVIEW_COLUMNS},
         ${key ? key.sql : "null::int"} as "sortKey"
       from review r
       ${readsRevision(query.filters, scope) ? JOIN_REVISION : ""}
       where ${where.join(" and ")}
       order by ${order(key?.sql ?? "", "r.")}
       limit ${limit}
     )
     select r.id, r."subjectKind", r."productId", v.rating, v.title, v.body, r."authorName",
       r.verified, r.affiliation, r.incentive, r.language, r.revision, r."submittedAt", r."sortKey",
       ${EXTRAS_COLUMNS}
     from page r
     ${JOIN_REVISION}
     ${LATERAL_EXTRAS}
     order by ${order('r."sortKey"', "r.")}`,
    params.values,
  );
  return rows;
}

/** How many of the subject's published reviews the filters keep. */
export async function countPublishedReviews(
  db: Pick<Db, "query">,
  tenantId: string,
  subject: ReviewSubject,
  filters: ReviewFilters,
  scope: PublishedScope = {},
): Promise<number> {
  const params = new Params();
  const where = wherePublished(params, tenantId, subject, filters, scope);
  const { rows } = await db.query<{ count: number }>(
    `select count(*)::int as count
     from review r
     ${readsRevision(filters, scope) ? JOIN_REVISION : ""}
     where ${where}`,
    params.values,
  );
  return rows[0]?.count ?? 0;
}

export interface ProductRating {
  readonly average: number;
  readonly count: number;
  readonly verifiedCount: number;
}

/**
 * The live rating of each listed product from its `product_rating_summary` row, in one statement.
 * A product with no published review is absent from the map.
 */
export async function productRatings(
  db: Pick<Db, "query">,
  tenantId: string,
  productIds: readonly string[],
): Promise<Map<string, ProductRating>> {
  const { rows } = await db.query<{
    productId: string;
    count: number;
    verifiedCount: number;
    ratingSum: number;
  }>(
    `select product_id as "productId", published_count as count,
       verified_count as "verifiedCount", rating_sum as "ratingSum"
     from product_rating_summary
     where tenant_id = $1 and product_id = any($2::text[]) and published_count > 0
       and ${activeTenant("$1")}`,
    [tenantId, productIds],
  );
  return new Map(
    rows.map((row) => [
      row.productId,
      {
        average: Math.round((row.ratingSum / row.count) * 100) / 100,
        count: row.count,
        verifiedCount: row.verifiedCount,
      },
    ]),
  );
}

function summaryFromHistogram(histogram: readonly number[] | undefined): RatingSummary {
  const [h1 = 0, h2 = 0, h3 = 0, h4 = 0, h5 = 0] = histogram ?? [];
  const count = h1 + h2 + h3 + h4 + h5;
  const total = h1 + h2 * 2 + h3 * 3 + h4 * 4 + h5 * 5;
  return {
    count,
    average: count === 0 ? null : Math.round((total / count) * 100) / 100,
    histogram: { "1": h1, "2": h2, "3": h3, "4": h4, "5": h5 },
  };
}

/**
 * One statement. `public.fetch_product_page_bundle` sets `app.tenant_id` for itself, so this runs
 * on a pool without a transaction, or inside a transaction already scoped to `tenantId`.
 */
export async function productPageBundle(
  db: Pick<Db, "query">,
  tenantId: string,
  productId: string,
  page: {
    limit: number;
    after?: { submittedAt: Date; id: string } | undefined;
    /** Only reviews written in this ISO 639-1 language. */
    language?: string | null | undefined;
  },
): Promise<{ readonly rows: PublicRowWithExtras[]; readonly summary: RatingSummary }> {
  const { rows } = await db.query<{
    reviews: (Omit<PublicRowWithExtras, "submittedAt"> & { submittedAt: string })[];
    histogram: number[];
  }>("select reviews, histogram from public.fetch_product_page_bundle($1, $2, $3, $4, $5, $6)", [
    tenantId,
    productId,
    page.after?.submittedAt ?? null,
    page.after?.id ?? null,
    page.limit,
    page.language ?? null,
  ]);
  const res = rows[0];
  return {
    rows: (res?.reviews ?? []).map((row) => ({
      ...row,
      submittedAt: new Date(row.submittedAt),
    })),
    summary: summaryFromHistogram(res?.histogram),
  };
}

/** Every published review of the subject, whatever a shopper filters. One statement. */
export async function publishedSummary(
  db: Pick<Db, "query">,
  tenantId: string,
  subject: ReviewSubject,
): Promise<RatingSummary> {
  const params = new Params();
  const where = wherePublished(params, tenantId, subject, NO_FILTERS);
  const { rows } = await db.query<{ histogram: number[] }>(
    `select array[
         count(*) filter (where r.published_rating = 1)::int,
         count(*) filter (where r.published_rating = 2)::int,
         count(*) filter (where r.published_rating = 3)::int,
         count(*) filter (where r.published_rating = 4)::int,
         count(*) filter (where r.published_rating = 5)::int
       ] as histogram
     from review r
     where ${where}`,
    params.values,
  );
  return summaryFromHistogram(rows[0]?.histogram);
}

export interface StoreRatingSummary extends RatingSummary {
  readonly verifiedCount: number;
}

/**
 * Published store reviews only. `store_rating_summary` counts every published review, product
 * ones included, so the store's own rating is counted here.
 */
export async function storeSummary(
  db: Pick<Db, "query">,
  tenantId: string,
): Promise<StoreRatingSummary> {
  const { rows } = await db.query<{ histogram: number[]; verified: number }>(
    `select array[
         count(*) filter (where published_rating = 1)::int,
         count(*) filter (where published_rating = 2)::int,
         count(*) filter (where published_rating = 3)::int,
         count(*) filter (where published_rating = 4)::int,
         count(*) filter (where published_rating = 5)::int
       ] as histogram,
       count(*) filter (where app_verification_status = 'verified_buyer')::int as verified
     from review
     where tenant_id = $1 and state = 'published' and subject_kind = 'store'
       and ${activeTenant("$1")}`,
    [tenantId],
  );
  return { ...summaryFromHistogram(rows[0]?.histogram), verifiedCount: rows[0]?.verified ?? 0 };
}

export interface RatingSummary {
  readonly count: number;
  readonly average: number | null;
  readonly histogram: Record<"1" | "2" | "3" | "4" | "5", number>;
}

/**
 * Published product reviews only. A store review never counts in a product's rating (J11). Reads
 * the product's live `product_rating_summary` row.
 */
export async function productSummary(
  db: Pick<Db, "query">,
  tenantId: string,
  productId: string,
): Promise<RatingSummary> {
  const { rows } = await db.query<{ histogram: number[] }>(
    `select histogram from product_rating_summary
     where tenant_id = $1 and product_id = $2 and ${activeTenant("$1")}`,
    [tenantId, productId],
  );
  return summaryFromHistogram(rows[0]?.histogram);
}

export interface PublishedMediaBlobRef {
  readonly id: string;
  readonly reviewId: string;
  readonly kind: "image" | "video";
  readonly storageKey: string;
  readonly mimeType: string | null;
}

/**
 * Resolves a single published media item belonging to a published review of `tenantId`.
 * Returns `undefined` for pending, rejected, erased, missing, or cross-tenant media, and for a
 * tenant that is uninstalled or being redacted.
 */
export async function publishedMediaItem(
  db: Pick<Db, "query">,
  tenantId: string,
  mediaId: string,
): Promise<PublishedMediaBlobRef | undefined> {
  const { rows } = await db.query<PublishedMediaBlobRef>(
    `select m.id, m.review_id as "reviewId", m.kind, m.storage_key as "storageKey", b.mime_type as "mimeType"
     from review_media m
     join review r on r.tenant_id = m.tenant_id and r.id = m.review_id
     left join review_media_blob b on b.tenant_id = m.tenant_id and b.media_id = m.id
     where m.tenant_id = $1 and m.id = $2 and m.status = 'published' and r.state = 'published'
       and ${activeTenant("$1")}`,
    [tenantId, mediaId],
  );
  return rows[0];
}

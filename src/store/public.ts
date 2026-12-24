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
  readonly incentive: { disclosed?: boolean };
  readonly language: string | null;
  readonly submittedAt: Date;
}

const SELECT = `
  select r.id, r.subject_kind as "subjectKind", r.product_id as "productId", v.rating, v.title, v.body,
    r.author_display_name as "authorName", (r.app_verification_status = 'verified_buyer') as verified,
    r.affiliation, r.incentive, r.language, r.submitted_at as "submittedAt"
  from review r join review_revision v on v.review_id = r.id and v.n = r.published_revision
  where r.tenant_id = $1 and r.state = 'published'`;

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
}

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
  ) med on true`;

export async function publishedReviewWithExtras(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
): Promise<PublicRowWithExtras | undefined> {
  const { rows } = await db.query<PublicRowWithExtras>(
    `select r.id, r.subject_kind as "subjectKind", r.product_id as "productId", v.rating, v.title, v.body,
       r.author_display_name as "authorName", (r.app_verification_status = 'verified_buyer') as verified,
       r.affiliation, r.incentive, r.language, r.submitted_at as "submittedAt",
       rpl.replies, med.media
     from review r
     join review_revision v on v.review_id = r.id and v.n = r.published_revision
     ${LATERAL_EXTRAS}
     where r.tenant_id = $1 and r.state = 'published' and r.id = $2`,
    [tenantId, reviewId],
  );
  return rows[0];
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
  page: { limit: number; after?: { submittedAt: Date; id: string } | undefined },
): Promise<{ readonly rows: PublicRowWithExtras[]; readonly summary: RatingSummary }> {
  const { rows } = await db.query<{
    reviews: (Omit<PublicRowWithExtras, "submittedAt"> & { submittedAt: string })[];
    histogram: number[];
  }>("select reviews, histogram from public.fetch_product_page_bundle($1, $2, $3, $4, $5)", [
    tenantId,
    productId,
    page.after?.submittedAt ?? null,
    page.after?.id ?? null,
    page.limit,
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

/**
 * One page of the product's published reviews whose title or body matches `pattern` (a
 * `topicPattern`), newest first, with the product's full rating summary. Runs in a tenant
 * transaction. The tenant is known active: the caller resolved it from an active public key.
 */
export async function productTopicPage(
  db: Pick<Db, "query">,
  tenantId: string,
  productId: string,
  pattern: string,
  page: { limit: number; after?: { submittedAt: Date; id: string } | undefined },
): Promise<{ readonly rows: PublicRowWithExtras[]; readonly summary: RatingSummary }> {
  const { rows } = await db.query<PublicRowWithExtras>(
    `select r.id, r.subject_kind as "subjectKind", r.product_id as "productId", v.rating, v.title, v.body,
       r.author_display_name as "authorName", (r.app_verification_status = 'verified_buyer') as verified,
       r.affiliation, r.incentive, r.language, r.submitted_at as "submittedAt",
       rpl.replies, med.media
     from review r
     join review_revision v on v.review_id = r.id and v.n = r.published_revision
     ${LATERAL_EXTRAS}
     where r.tenant_id = $1 and r.state = 'published' and r.subject_kind = 'product'
       and r.product_id = $2
       and (coalesce(v.title, '') || ' ' || coalesce(v.body, '')) ~* $3
       and ($4::timestamptz is null or (r.submitted_at, r.id) < ($4::timestamptz, $5::uuid))
     order by r.submitted_at desc, r.id desc limit $6`,
    [
      tenantId,
      productId,
      pattern,
      page.after?.submittedAt ?? null,
      page.after?.id ?? null,
      page.limit,
    ],
  );
  const histogram = await db.query<{ histogram: number[] }>(
    "select histogram from product_rating_summary where tenant_id = $1 and product_id = $2",
    [tenantId, productId],
  );
  return { rows, summary: summaryFromHistogram(histogram.rows[0]?.histogram) };
}

export interface StoreRatingSummary extends RatingSummary {
  readonly verifiedCount: number;
}

/** Published store reviews, newest first. Product reviews never appear. */
export async function publishedStoreReviews(
  db: Pick<Db, "query">,
  tenantId: string,
  page: { limit: number; after?: { submittedAt: Date; id: string } | undefined },
): Promise<PublicRowWithExtras[]> {
  const { rows } = await db.query<PublicRowWithExtras>(
    `select r.id, r.subject_kind as "subjectKind", r.product_id as "productId", v.rating, v.title, v.body,
       r.author_display_name as "authorName", (r.app_verification_status = 'verified_buyer') as verified,
       r.affiliation, r.incentive, r.language, r.submitted_at as "submittedAt",
       rpl.replies, med.media
     from review r
     join review_revision v on v.review_id = r.id and v.n = r.published_revision
     ${LATERAL_EXTRAS}
     where r.tenant_id = $1 and r.state = 'published' and r.subject_kind = 'store'
       and ($2::timestamptz is null or (r.submitted_at, r.id) < ($2::timestamptz, $3::uuid))
     order by r.submitted_at desc, r.id desc limit $4`,
    [tenantId, page.after?.submittedAt ?? null, page.after?.id ?? null, page.limit],
  );
  return rows;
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
     where tenant_id = $1 and state = 'published' and subject_kind = 'store'`,
    [tenantId],
  );
  return { ...summaryFromHistogram(rows[0]?.histogram), verifiedCount: rows[0]?.verified ?? 0 };
}

export async function publishedReview(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
): Promise<PublicRow | undefined> {
  const { rows } = await db.query<PublicRow>(`${SELECT} and r.id = $2`, [tenantId, reviewId]);
  return rows[0];
}

export async function publishedForProduct(
  db: Pick<Db, "query">,
  tenantId: string,
  productId: string,
  page: { limit: number; after?: { submittedAt: Date; id: string } | undefined },
): Promise<PublicRow[]> {
  const { rows } = await db.query<PublicRow>(
    `${SELECT} and r.subject_kind = 'product' and r.product_id = $2
       and ($3::timestamptz is null or (r.submitted_at, r.id) < ($3::timestamptz, $4::uuid))
     order by r.submitted_at desc, r.id desc limit $5`,
    [tenantId, productId, page.after?.submittedAt ?? null, page.after?.id ?? null, page.limit],
  );
  return rows;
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
    "select histogram from product_rating_summary where tenant_id = $1 and product_id = $2",
    [tenantId, productId],
  );
  return summaryFromHistogram(rows[0]?.histogram);
}

export async function shownReplies(
  db: Pick<Db, "query">,
  reviewIds: readonly string[],
): Promise<Map<string, { body: string; postedAt: Date }[]>> {
  const byReview = new Map<string, { body: string; postedAt: Date }[]>();
  if (reviewIds.length === 0) return byReview;
  const { rows } = await db.query<{ reviewId: string; body: string; postedAt: Date }>(
    `select review_id as "reviewId", body, posted_at as "postedAt" from reply
     where review_id = any($1::uuid[]) and shown_on_site order by posted_at, id`,
    [reviewIds],
  );
  for (const row of rows) {
    let list = byReview.get(row.reviewId);
    if (!list) {
      list = [];
      byReview.set(row.reviewId, list);
    }
    list.push({ body: row.body, postedAt: row.postedAt });
  }
  return byReview;
}

export async function publishedMedia(
  db: Pick<Db, "query">,
  reviewIds: readonly string[],
): Promise<
  Map<string, { id: string; kind: string; width: number | null; height: number | null }[]>
> {
  const byReview = new Map<
    string,
    { id: string; kind: string; width: number | null; height: number | null }[]
  >();
  if (reviewIds.length === 0) return byReview;
  const { rows } = await db.query<{
    reviewId: string;
    id: string;
    kind: string;
    width: number | null;
    height: number | null;
  }>(
    `select review_id as "reviewId", id, kind, width, height from review_media
     where review_id = any($1::uuid[]) and status = 'published' order by id`,
    [reviewIds],
  );
  for (const row of rows) {
    let list = byReview.get(row.reviewId);
    if (!list) {
      list = [];
      byReview.set(row.reviewId, list);
    }
    list.push({ id: row.id, kind: row.kind, width: row.width, height: row.height });
  }
  return byReview;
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
 * Returns `undefined` for pending, rejected, erased, missing, or cross-tenant media.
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
     where m.tenant_id = $1 and m.id = $2 and m.status = 'published' and r.state = 'published'`,
    [tenantId, mediaId],
  );
  return rows[0];
}

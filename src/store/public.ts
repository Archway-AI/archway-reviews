import type { Db } from "./db.ts";

/**
 * The only queries the public API runs. Each one joins on `state = 'published'` and reads the
 * `published_revision`, so a pending edit and a rating nobody has decided on cannot appear. The
 * column list is the allowlist: nothing here selects an email key, an order id or a customer id.
 */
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

/** Published product reviews only. A store review never counts in a product's rating (J11). */
export async function productSummary(
  db: Pick<Db, "query">,
  tenantId: string,
  productId: string,
): Promise<RatingSummary> {
  const { rows } = await db.query<{ rating: number; n: string }>(
    `select v.rating, count(*) as n
     from review r join review_revision v on v.review_id = r.id and v.n = r.published_revision
     where r.tenant_id = $1 and r.state = 'published' and r.subject_kind = 'product' and r.product_id = $2
     group by v.rating`,
    [tenantId, productId],
  );
  const histogram = { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 };
  let count = 0;
  let total = 0;
  for (const row of rows) {
    const n = Number(row.n);
    histogram[String(row.rating) as keyof typeof histogram] = n;
    count += n;
    total += n * row.rating;
  }
  return {
    count,
    average: count === 0 ? null : Math.round((total / count) * 100) / 100,
    histogram,
  };
}

export async function shownReplies(
  db: Pick<Db, "query">,
  reviewIds: readonly string[],
): Promise<Map<string, { body: string; postedAt: Date }[]>> {
  const { rows } = await db.query<{ reviewId: string; body: string; postedAt: Date }>(
    `select review_id as "reviewId", body, posted_at as "postedAt" from reply
     where review_id = any($1::uuid[]) and shown_on_site order by posted_at, id`,
    [reviewIds],
  );
  const byReview = new Map<string, { body: string; postedAt: Date }[]>();
  for (const row of rows) {
    byReview.set(row.reviewId, [
      ...(byReview.get(row.reviewId) ?? []),
      { body: row.body, postedAt: row.postedAt },
    ]);
  }
  return byReview;
}

export async function publishedMedia(
  db: Pick<Db, "query">,
  reviewIds: readonly string[],
): Promise<
  Map<string, { id: string; kind: string; width: number | null; height: number | null }[]>
> {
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
  const byReview = new Map<
    string,
    { id: string; kind: string; width: number | null; height: number | null }[]
  >();
  for (const row of rows) {
    byReview.set(row.reviewId, [
      ...(byReview.get(row.reviewId) ?? []),
      { id: row.id, kind: row.kind, width: row.width, height: row.height },
    ]);
  }
  return byReview;
}

export interface PublishedMediaBlobRef {
  readonly id: string;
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
    `select m.id, m.kind, m.storage_key as "storageKey", b.mime_type as "mimeType"
     from review_media m
     join review r on r.tenant_id = m.tenant_id and r.id = m.review_id
     left join review_media_blob b on b.tenant_id = m.tenant_id and b.media_id = m.id
     where m.tenant_id = $1 and m.id = $2 and m.status = 'published' and r.state = 'published'`,
    [tenantId, mediaId],
  );
  return rows[0];
}

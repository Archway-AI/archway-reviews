import { PRODUCT_GROUP_CACHE_TAG_PREFIX } from "../domain/product-groups.ts";
import type { Db } from "./db.ts";

export const OUTBOX_KINDS = [
  "rewrite_widget_metafield",
  "sync_rating",
  "purge_cdn",
  "revalidate_storefront",
] as const;
export type OutboxKind = (typeof OUTBOX_KINDS)[number];

export type OutboxCause =
  "publish" | "publish_revision" | "unpublish" | "revert" | "erase" | "widget_theme";

export interface OutboxJob {
  readonly id: string;
  readonly reviewId: string;
  readonly kind: OutboxKind;
  readonly productId: string | null;
  readonly cause: OutboxCause;
  readonly payload: Record<string, unknown>;
  readonly createdAt: Date;
  readonly doneAt: Date | null;
}

/** The cache tag of one tenant's store reviews. A bare "store" tag would purge every tenant's. */
export function storeCacheTag(tenantId: string): string {
  return `store:${tenantId}`;
}

export function jobsFor(
  input: Omit<EnqueueOutboxInput, "now">,
): { kind: OutboxKind; payload: Record<string, unknown> }[] {
  const base = { reviewId: input.reviewId, productId: input.productId, cause: input.cause };
  const decision = { ...base, decisionId: input.decisionId };
  const surrogateKeys = [
    `review:${input.reviewId}`,
    input.productId === null ? storeCacheTag(input.tenantId) : `product:${input.productId}`,
    ...(input.mediaId ? [`media:${input.mediaId}`] : []),
  ];
  const purge = { kind: "purge_cdn" as const, payload: { ...decision, surrogateKeys } };
  if (input.productId === null) return [purge];
  return [
    { kind: "rewrite_widget_metafield", payload: decision },
    { kind: "sync_rating", payload: decision },
    purge,
    { kind: "revalidate_storefront", payload: decision },
  ];
}

export interface EnqueueOutboxInput {
  readonly tenantId: string;
  readonly mediaId?: string;
  readonly reviewId: string;
  readonly productId: string | null;
  readonly cause: OutboxCause;
  readonly decisionId: string | null;
  readonly now: Date;
}

/**
 * Whether the active profile of `tenantColumn` leaves metafield sync on. A tenant with no profile
 * counts as on. While it is off no `sync_rating` job is queued, so a store rehearsing a migration
 * never writes the host's rating metafields; turning it on queues every reviewed product.
 */
const METAFIELD_SYNC_ON_SQL = (tenantColumn: string) => `(
  select p.profile->'widgets'->>'metafieldSyncEnabled'
  from tenant_profile_revision p
  where p.tenant_id = ${tenantColumn}
  order by p.version desc
  limit 1
) is distinct from 'false'`;

/**
 * Queues one `sync_rating` job for every product that has no open one and either has a published
 * review or holds a rating written earlier (its last review may have been erased while sync was
 * off). The job hangs off the product's newest published review, else its newest review. Returns
 * the number of products queued.
 */
export async function enqueueRatingSyncForRatedProducts(
  db: Pick<Db, "query">,
  tenantId: string,
  now: Date,
): Promise<number> {
  const result = await db.query(
    `insert into outbox (tenant_id, review_id, kind, product_id, cause, payload, created_at)
     select $1, p.review_id, 'sync_rating', p.product_id, 'publish',
       jsonb_build_object('reviewId', p.review_id, 'productId', p.product_id,
         'cause', 'publish', 'decisionId', null),
       $2
     from (
       select distinct on (r.product_id) r.id as review_id, r.product_id
       from review r
       where r.tenant_id = $1 and r.state = 'published' and r.subject_kind = 'product'
         and r.product_id is not null
       order by r.product_id, r.submitted_at desc, r.id desc
     ) p
     where not exists (
       select 1 from outbox o
       where o.tenant_id = $1 and o.kind = 'sync_rating' and o.done_at is null
         and o.product_id = p.product_id
     )
     order by p.product_id`,
    [tenantId, now],
  );
  return result.rowCount ?? 0;
}

export async function enqueueMany(db: Db, items: readonly EnqueueOutboxInput[]): Promise<void> {
  if (items.length === 0) return;
  const tenantIds: string[] = [];
  const reviewIds: string[] = [];
  const kinds: OutboxKind[] = [];
  const productIds: (string | null)[] = [];
  const causes: OutboxCause[] = [];
  const payloads: string[] = [];
  const createdAts: Date[] = [];

  for (const item of items) {
    for (const job of jobsFor(item)) {
      tenantIds.push(item.tenantId);
      reviewIds.push(item.reviewId);
      kinds.push(job.kind);
      productIds.push(item.productId);
      causes.push(item.cause);
      payloads.push(JSON.stringify(job.payload));
      createdAts.push(item.now);
    }
  }
  if (tenantIds.length === 0) return;
  await db.query(
    `with jobs as (
       select * from unnest(
         $1::uuid[], $2::uuid[], $3::outbox_kind[], $4::text[], $5::text[], $6::jsonb[], $7::timestamptz[]
       ) with ordinality as j(tenant_id, review_id, kind, product_id, cause, payload, created_at, job_order)
     ), purge_products as (
       select distinct tenant_id, product_id from jobs
       where kind = 'purge_cdn' and product_id is not null
     ), group_tags as (
       select p.tenant_id, p.product_id,
         jsonb_agg($8::text || m.group_id::text order by m.group_id) as tags
       from purge_products p
       join product_review_group_member m on m.tenant_id = p.tenant_id and m.product_id = p.product_id
       group by p.tenant_id, p.product_id
     )
     insert into outbox (tenant_id, review_id, kind, product_id, cause, payload, created_at)
     select j.tenant_id, j.review_id, j.kind, j.product_id, j.cause,
       case when g.tags is null then j.payload
         else jsonb_set(j.payload, '{surrogateKeys}', (j.payload -> 'surrogateKeys') || g.tags)
       end,
       j.created_at
     from jobs j
     left join group_tags g
       on j.kind = 'purge_cdn' and g.tenant_id = j.tenant_id and g.product_id = j.product_id
     where j.kind <> 'sync_rating' or ${METAFIELD_SYNC_ON_SQL("j.tenant_id")}
     order by j.job_order`,
    [
      tenantIds,
      reviewIds,
      kinds,
      productIds,
      causes,
      payloads,
      createdAts,
      PRODUCT_GROUP_CACHE_TAG_PREFIX,
    ],
  );
}

export async function enqueue(db: Db, input: EnqueueOutboxInput): Promise<void> {
  await enqueueMany(db, [input]);
}

/**
 * After the widget theme changes: rewrite the widget metafield of every product with a published
 * review, and refresh that product's cached public pages. An outbox row needs a review, so each
 * product's jobs hang off its newest published review. The worker reads the active theme when it
 * drains, so a product that still has an open `widget_theme` job of a kind gets no second one:
 * repeat saves do not pile up rows. The `outbox_open` partial index narrows that check to the
 * tenant's open jobs. Returns the number of products that got at least one new job.
 */
export async function enqueueWidgetThemeRefresh(
  db: Pick<Db, "query">,
  tenantId: string,
  now: Date,
): Promise<number> {
  const { rows } = await db.query<{ products: string }>(
    `with products as (
       select distinct on (r.product_id) r.id as review_id, r.product_id
       from review r
       where r.tenant_id = $1 and r.state = 'published' and r.subject_kind = 'product'
         and r.product_id is not null
       order by r.product_id, r.submitted_at desc, r.id desc
     ), inserted as (
       insert into outbox (tenant_id, review_id, kind, product_id, cause, payload, created_at)
       select $1, p.review_id, k.kind, p.product_id, 'widget_theme',
         jsonb_build_object('reviewId', p.review_id, 'productId', p.product_id,
           'cause', 'widget_theme', 'decisionId', null)
         || case when k.kind = 'purge_cdn'
              then jsonb_build_object('surrogateKeys', jsonb_build_array('product:' || p.product_id))
              else '{}'::jsonb end,
         $2
       from products p
       cross join unnest($3::outbox_kind[]) with ordinality as k(kind, job_order)
       where not exists (
         select 1 from outbox o
         where o.tenant_id = $1 and o.done_at is null and o.cause = 'widget_theme'
           and o.product_id = p.product_id and o.kind = k.kind
       )
       order by p.product_id, k.job_order
       returning product_id
     )
     select count(distinct product_id)::text as products from inserted`,
    [tenantId, now, ["rewrite_widget_metafield", "purge_cdn", "revalidate_storefront"]],
  );
  return Number(rows[0]?.products ?? 0);
}

/** The page size of `listOutbox`. A reader pages with `afterId` to see more. */
export const DEFAULT_OUTBOX_LIST_LIMIT = 500;

export async function listOutbox(
  db: Pick<Db, "query">,
  tenantId: string,
  options: { open?: boolean; limit?: number; afterId?: string; throughId?: string } = {},
): Promise<OutboxJob[]> {
  const { rows } = await db.query<OutboxJob>(
    `select id::text, review_id as "reviewId", kind, product_id as "productId", cause, payload,
       created_at as "createdAt", done_at as "doneAt"
     from outbox where tenant_id = $1 ${options.open ? "and done_at is null" : ""}
       and ($3::bigint is null or outbox.id > $3::bigint)
       and ($4::bigint is null or outbox.id <= $4::bigint)
     order by outbox.id
     limit $2`,
    [
      tenantId,
      options.limit ?? DEFAULT_OUTBOX_LIST_LIMIT,
      options.afterId ?? null,
      options.throughId ?? null,
    ],
  );
  return rows;
}

/** The newest open job's id, or "0" when none is open. A drain pages no further than this. */
export async function maxOpenOutboxId(db: Pick<Db, "query">, tenantId: string): Promise<string> {
  const { rows } = await db.query<{ maxId: string }>(
    `select coalesce(max(id), 0)::text as "maxId" from outbox
     where tenant_id = $1 and done_at is null`,
    [tenantId],
  );
  return rows[0]!.maxId;
}

/**
 * Whether outbox work of the installation at `expectedGeneration` is still wanted: the tenant is
 * active at that `lifecycle_generation` and, with `openJobIds`, one of those jobs is still open.
 * A redaction closes a tenant's jobs. Both facts come from one statement, so no uninstall and
 * reinstall can pass between them.
 */
export async function isInstallationOutboxWorkWanted(
  db: Pick<Db, "query">,
  tenantId: string,
  expectedGeneration: string,
  openJobIds: readonly string[] | null,
): Promise<boolean> {
  const { rows } = await db.query<{ wanted: boolean }>(
    `select exists (
       select 1
       from tenant t
       where t.id = $1
         and t.uninstalled_at is null
         and t.redact_requested_at is null
         and t.redacted_at is null
         and t.lifecycle_generation = $2
         and ($3::bigint[] is null or exists (
           select 1
           from outbox o
           where o.tenant_id = t.id
             and o.id = any($3::bigint[])
             and o.done_at is null
         ))
     ) as wanted`,
    [tenantId, expectedGeneration, openJobIds],
  );
  return rows[0]?.wanted === true;
}

export async function markDone(
  db: Pick<Db, "query">,
  tenantId: string,
  ids: readonly string[],
  now: Date,
): Promise<void> {
  await db.query(
    "update outbox set done_at = $3 where tenant_id = $1 and id = any($2::bigint[]) and done_at is null",
    [tenantId, ids, now],
  );
}

/**
 * Open outbox job `o` that blocks erasure finalization. Bind `$3` to the `OutboxKind[]` this
 * server has nothing to deliver with: such a job would block forever, so it does not block. While
 * the active profile turns metafield sync off, `sync_rating` jobs stay open and carry only the
 * product aggregate, so they do not block either. The profile read sits in the same statement so
 * both tables come from one snapshot.
 */
export const ERASURE_BLOCKING_JOB_SQL = `o.done_at is null
and o.kind <> all($3::outbox_kind[])
and (o.kind <> 'sync_rating' or ${METAFIELD_SYNC_ON_SQL("o.tenant_id")})`;

export async function openJobsForReview(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
  uncarriedKinds: readonly OutboxKind[] = [],
): Promise<number> {
  const { rows } = await db.query<{ n: string }>(
    `select count(*) as n from outbox o
     where o.tenant_id = $1 and o.review_id = $2 and ${ERASURE_BLOCKING_JOB_SQL}`,
    [tenantId, reviewId, uncarriedKinds],
  );
  return Number((rows[0] as { n: string }).n);
}

/** Records one failed attempt, which setup status reports as a failed product. The table has no error column. */
export async function recordOutboxFailure(
  db: Pick<Db, "query">,
  tenantId: string,
  ids: readonly string[],
): Promise<void> {
  await db.query(
    "update outbox set attempts = attempts + 1 where tenant_id = $1 and id = any($2::bigint[]) and done_at is null",
    [tenantId, ids],
  );
}

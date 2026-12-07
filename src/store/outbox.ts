import type { Db } from "./db.ts";

export const OUTBOX_KINDS = [
  "rewrite_widget_metafield",
  "sync_rating",
  "purge_cdn",
  "revalidate_storefront",
] as const;
export type OutboxKind = (typeof OUTBOX_KINDS)[number];

export type OutboxCause = "publish" | "publish_revision" | "unpublish" | "revert" | "erase";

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

/**
 * The jobs a removal or a change to the public view needs (§2.5). Written in the same transaction
 * as the change. R6 consumes them; R1 only records them.
 */
export function jobsFor(input: {
  reviewId: string;
  productId: string | null;
  cause: OutboxCause;
  decisionId: string | null;
}): { kind: OutboxKind; payload: Record<string, unknown> }[] {
  const base = { reviewId: input.reviewId, productId: input.productId, cause: input.cause };
  const decision = { ...base, decisionId: input.decisionId };
  const surrogateKeys = [
    `review:${input.reviewId}`,
    input.productId === null ? "store" : `product:${input.productId}`,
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

export async function enqueue(
  db: Db,
  input: {
    tenantId: string;
    reviewId: string;
    productId: string | null;
    cause: OutboxCause;
    decisionId: string | null;
    now: Date;
  },
): Promise<void> {
  for (const job of jobsFor(input)) {
    await db.query(
      `insert into outbox (tenant_id, review_id, kind, product_id, cause, payload, created_at)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [
        input.tenantId,
        input.reviewId,
        job.kind,
        input.productId,
        input.cause,
        JSON.stringify(job.payload),
        input.now,
      ],
    );
  }
}

export async function listOutbox(
  db: Pick<Db, "query">,
  tenantId: string,
  options: { open?: boolean } = {},
): Promise<OutboxJob[]> {
  const { rows } = await db.query<OutboxJob>(
    `select id::text, review_id as "reviewId", kind, product_id as "productId", cause, payload,
       created_at as "createdAt", done_at as "doneAt"
     from outbox where tenant_id = $1 ${options.open ? "and done_at is null" : ""} order by id`,
    [tenantId],
  );
  return rows;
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

export async function openJobsForReview(db: Db, reviewId: string): Promise<number> {
  const { rows } = await db.query<{ n: string }>(
    "select count(*) as n from outbox where review_id = $1 and done_at is null",
    [reviewId],
  );
  return Number((rows[0] as { n: string }).n);
}

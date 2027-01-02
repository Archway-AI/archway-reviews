import { canonicalUuid, isUuid } from "../domain/uuid.ts";
import type { Db } from "./db.ts";

/** Mirrors the `shopify_flow_delivery.status` CHECK. */
const FLOW_DELIVERY_STATUSES = [
  "pending",
  "delivered",
  "skipped_missing_fields",
  "failed",
  "dead_letter",
] as const;
export type FlowDeliveryStatus = (typeof FLOW_DELIVERY_STATUSES)[number];

export function isFlowDeliveryStatus(value: string): value is FlowDeliveryStatus {
  return (FLOW_DELIVERY_STATUSES as readonly string[]).includes(value);
}

/**
 * The wait before the next attempt, by attempts made so far. An attempt after the last entry
 * moves the delivery to `dead_letter`, so a delivery gets `FLOW_DELIVERY_MAX_ATTEMPTS` sends.
 */
export const FLOW_DELIVERY_BACKOFF_MS = [
  60_000, // 1 minute after the first failure
  5 * 60_000,
  30 * 60_000,
  2 * 60 * 60_000,
] as const;
export const FLOW_DELIVERY_MAX_ATTEMPTS = FLOW_DELIVERY_BACKOFF_MS.length + 1;

/**
 * How long a claim owns its rows. The claimer sends and marks them well inside it; a claimer
 * that crashed leaves them due again once it lapses.
 */
export const FLOW_DELIVERY_LEASE_MS = 5 * 60_000;

export interface FlowDelivery {
  readonly id: string;
  readonly eventId: string;
  readonly handle: string;
  readonly payload: Record<string, unknown>;
  readonly status: FlowDeliveryStatus;
  readonly attempts: number;
  readonly nextAttemptAt: Date;
  readonly lastError: string | null;
  readonly createdAt: Date;
  readonly deliveredAt: Date | null;
  /** The review the trigger names, also when the payload is empty. */
  readonly reviewId: string | null;
}

/**
 * Who a delivery is about, kept on the row whatever the payload holds, so erasure finds it. The
 * Shopify ids are in legacy numeric form (`123`, not `gid://shopify/Customer/123`) when they parse.
 */
export interface FlowDeliverySubject {
  readonly reviewId: string | null;
  readonly shopifyCustomerId: string | null;
  readonly shopifyOrderId: string | null;
}

/** A delivery as a sender holds it. Only the holder of `leaseToken` may record its outcome. */
export interface LeasedFlowDelivery extends FlowDelivery, FlowDeliverySubject {
  readonly leaseToken: string | null;
}

/** The legacy numeric form of a Shopify id, from `123` or `gid://shopify/<resource>/123`. */
export function shopifyLegacyId(
  resource: "Product" | "Customer" | "Order",
  raw: string | null,
): string | null {
  if (raw === null) return null;
  const id = new RegExp(`^(?:gid://shopify/${resource}/)?([1-9]\\d{0,15})$`).exec(raw.trim())?.[1];
  return id !== undefined && Number.isSafeInteger(Number(id)) ? id : null;
}

/** The forms a Shopify id can be stored in: as given, legacy numeric, and global id. */
function shopifyIdForms(resource: "Customer" | "Order", ids: readonly string[]): string[] {
  const forms = new Set<string>();
  for (const raw of ids) {
    const trimmed = raw.trim();
    if (trimmed === "") continue;
    forms.add(trimmed);
    const legacy = shopifyLegacyId(resource, trimmed);
    if (legacy !== null) {
      forms.add(legacy);
      forms.add(`gid://shopify/${resource}/${legacy}`);
    }
  }
  return [...forms];
}

const COLUMNS = `id::text, event_id as "eventId", handle, payload_json as payload, status, attempts,
  next_attempt_at as "nextAttemptAt", last_error as "lastError", created_at as "createdAt",
  delivered_at as "deliveredAt", review_id::text as "reviewId"`;
const LEASED_COLUMNS = `${COLUMNS}, shopify_customer_id as "shopifyCustomerId",
  shopify_order_id as "shopifyOrderId", lease_token::text as "leaseToken"`;

/**
 * Records one Flow trigger event with the review, customer and order it names. A `pending` row
 * is leased to the caller for its immediate send, so a worker drain does not send it at the same
 * time. A repeat of `eventId` records nothing and returns null.
 */
export async function enqueueFlowDelivery(
  db: Pick<Db, "query">,
  tenantId: string,
  input: {
    readonly eventId: string;
    readonly handle: string;
    readonly payload: Record<string, unknown>;
    readonly subject: FlowDeliverySubject;
    readonly status: "pending" | "skipped_missing_fields";
    readonly lastError: string | null;
    readonly now: Date;
  },
): Promise<LeasedFlowDelivery | null> {
  const leased = input.status === "pending";
  const leasedUntil = new Date(input.now.getTime() + FLOW_DELIVERY_LEASE_MS);
  const { rows } = await db.query<LeasedFlowDelivery>(
    `insert into shopify_flow_delivery
       (tenant_id, event_id, handle, payload_json, status, last_error, next_attempt_at, created_at,
        review_id, shopify_customer_id, shopify_order_id, lease_token, leased_until)
     values ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9::uuid, $10, $11,
       case when $12 then gen_random_uuid() end, case when $12 then $7::timestamptz end)
     on conflict (tenant_id, event_id) do nothing
     returning ${LEASED_COLUMNS}`,
    [
      tenantId,
      input.eventId,
      input.handle,
      JSON.stringify(input.payload),
      input.status,
      input.lastError,
      leased ? leasedUntil : input.now,
      input.now,
      input.subject.reviewId,
      input.subject.shopifyCustomerId,
      input.subject.shopifyOrderId,
      leased,
    ],
  );
  return rows[0] ?? null;
}

/**
 * Leases up to `limit` pending or failed deliveries that are due and not leased to another sender,
 * oldest due first, skipping rows another transaction holds. Each gets a fresh lease token and is
 * not due again until `leaseMs` passes. Returns them oldest first.
 */
export async function claimDueFlowDeliveries(
  db: Pick<Db, "query">,
  tenantId: string,
  now: Date,
  limit: number,
  leaseMs: number = FLOW_DELIVERY_LEASE_MS,
): Promise<LeasedFlowDelivery[]> {
  const { rows } = await db.query<LeasedFlowDelivery>(
    `with due as (
       select id as due_id from shopify_flow_delivery
       where tenant_id = $1 and status in ('pending', 'failed') and next_attempt_at <= $2
         and (leased_until is null or leased_until <= $2)
       order by next_attempt_at, id
       limit $3
       for update skip locked
     )
     update shopify_flow_delivery d
       set lease_token = gen_random_uuid(), leased_until = $4, next_attempt_at = $4
     from due where d.tenant_id = $1 and d.id = due.due_id
     returning ${LEASED_COLUMNS}`,
    [tenantId, now, limit, new Date(now.getTime() + leaseMs)],
  );
  return rows.toSorted(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
  );
}

/**
 * Locks a leased delivery for its send. Null when the row is gone (erased), settled, or leased to
 * another sender since, so the caller must not send it.
 */
export async function lockLeasedFlowDelivery(
  db: Pick<Db, "query">,
  tenantId: string,
  id: string,
  leaseToken: string,
): Promise<LeasedFlowDelivery | null> {
  const { rows } = await db.query<LeasedFlowDelivery>(
    `select ${LEASED_COLUMNS} from shopify_flow_delivery
     where tenant_id = $1 and id = $2 and lease_token = $3::uuid and status in ('pending', 'failed')
     for update`,
    [tenantId, id, leaseToken],
  );
  return rows[0] ?? null;
}

/** Records a send. False when `leaseToken` no longer holds the row, which then stays as it is. */
export async function markFlowDeliveryDelivered(
  db: Pick<Db, "query">,
  tenantId: string,
  id: string,
  leaseToken: string,
  now: Date,
): Promise<boolean> {
  const result = await db.query(
    `update shopify_flow_delivery set status = 'delivered', attempts = attempts + 1,
       delivered_at = $4, last_error = null, lease_token = null, leased_until = null
     where tenant_id = $1 and id = $2 and lease_token = $3::uuid and status in ('pending', 'failed')`,
    [tenantId, id, leaseToken, now],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Records a failed send. A retryable failure waits by `FLOW_DELIVERY_BACKOFF_MS`; a permanent one,
 * or the last allowed attempt, moves the row to `dead_letter`. Returns the new status, or null when
 * `leaseToken` no longer holds the row.
 */
export async function markFlowDeliveryFailed(
  db: Pick<Db, "query">,
  tenantId: string,
  id: string,
  leaseToken: string,
  failure: { readonly code: string; readonly retryable: boolean },
  now: Date,
): Promise<"failed" | "dead_letter" | null> {
  const { rows } = await db.query<{ status: "failed" | "dead_letter" }>(
    `update shopify_flow_delivery set
       attempts = attempts + 1,
       status = case when $5 and attempts + 1 < $6 then 'failed' else 'dead_letter' end,
       next_attempt_at = $7::timestamptz
         + coalesce(($8::int[])[attempts + 1], 0) * interval '1 millisecond',
       last_error = $4,
       lease_token = null,
       leased_until = null
     where tenant_id = $1 and id = $2 and lease_token = $3::uuid and status in ('pending', 'failed')
     returning status`,
    [
      tenantId,
      id,
      leaseToken,
      failure.code,
      failure.retryable,
      FLOW_DELIVERY_MAX_ATTEMPTS,
      now,
      FLOW_DELIVERY_BACKOFF_MS,
    ],
  );
  return rows[0]?.status ?? null;
}

/** Newest first. */
export async function listFlowDeliveries(
  db: Pick<Db, "query">,
  tenantId: string,
  options: { readonly limit: number; readonly status?: FlowDeliveryStatus },
): Promise<FlowDelivery[]> {
  const { rows } = await db.query<FlowDelivery>(
    `select ${COLUMNS} from shopify_flow_delivery
     where tenant_id = $1 and ($2::text is null or status = $2)
     order by created_at desc, id desc
     limit $3`,
    [tenantId, options.status ?? null, options.limit],
  );
  return rows;
}

/** Locks one delivery, whatever its status. */
export async function lockFlowDelivery(
  db: Pick<Db, "query">,
  tenantId: string,
  id: string,
): Promise<(LeasedFlowDelivery & { readonly leasedUntil: Date | null }) | null> {
  const { rows } = await db.query<LeasedFlowDelivery & { readonly leasedUntil: Date | null }>(
    `select ${LEASED_COLUMNS}, leased_until as "leasedUntil" from shopify_flow_delivery
     where tenant_id = $1 and id = $2
     for update`,
    [tenantId, id],
  );
  return rows[0] ?? null;
}

export type FlowDeliveryReplay = "replayed" | "not_found" | "actively_leased";

/**
 * Makes a failed or dead-lettered delivery due now with a fresh attempt budget. `not_found` for any
 * other row, or none: a delivered or skipped delivery is not replayable, and a pending one is
 * already queued. `actively_leased` while a sender holds an unexpired lease on it, since resetting
 * it then would let a second sender send it again.
 */
export async function replayFlowDelivery(
  db: Pick<Db, "query">,
  tenantId: string,
  id: string,
  now: Date,
): Promise<FlowDeliveryReplay> {
  const { rows } = await db.query<{ replayed: boolean; leased: boolean }>(
    `with target as (
       select id, leased_until is not null and leased_until > $3 as leased
       from shopify_flow_delivery
       where tenant_id = $1 and id = $2 and status in ('failed', 'dead_letter')
       for update
     ), replayed as (
       update shopify_flow_delivery d
         set status = 'pending', attempts = 0, next_attempt_at = $3, lease_token = null,
           leased_until = null
       from target where d.tenant_id = $1 and d.id = target.id and not target.leased
       returning 1
     )
     select exists (select 1 from replayed) as replayed,
       coalesce((select leased from target), false) as leased`,
    [tenantId, id, now],
  );
  const row = rows[0];
  if (row?.replayed) return "replayed";
  return row?.leased ? "actively_leased" : "not_found";
}

/** The customers, orders and reviews an erasure names. */
export interface FlowDeliveryErasureSubjects {
  readonly customerIds: readonly string[];
  readonly orderIds: readonly string[];
  readonly reviewIds: readonly string[];
}

/**
 * The deliveries that name one of the subjects, as a condition on `shopify_flow_delivery` with its
 * parameters from `$2`. It matches the subject columns and, for a row written before they existed,
 * the payload. A Shopify id matches in any of its forms. Null when there is nothing to match.
 */
function erasureMatch(
  subjects: FlowDeliveryErasureSubjects,
): { readonly sql: string; readonly params: readonly unknown[] } | null {
  const customers = shopifyIdForms("Customer", subjects.customerIds);
  const orders = shopifyIdForms("Order", subjects.orderIds);
  const reviews = [...new Set(subjects.reviewIds.filter(isUuid).map(canonicalUuid))];
  if (customers.length + orders.length + reviews.length === 0) return null;
  return {
    sql: `(shopify_customer_id = any($2::text[]) or shopify_order_id = any($3::text[])
       or review_id = any($4::uuid[])
       or payload_json->>'customer_id' = any($2::text[])
       or payload_json->>'order_id' = any($3::text[])
       or lower(payload_json->>'Review ID') = any($4::text[]))`,
    params: [customers, orders, reviews],
  };
}

/** Deletes every delivery of one review, whatever its status. Returns how many. */
export async function deleteFlowDeliveriesForReview(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
): Promise<number> {
  return deleteFlowDeliveriesForCustomerRedaction(db, tenantId, {
    customerIds: [],
    orderIds: [],
    reviewIds: [reviewId],
  });
}

/**
 * Deletes every delivery, whatever its status, that names one of the customers, orders or reviews.
 * A sender's send gate locks its row, so this waits for a gate in progress. Returns how many.
 */
export async function deleteFlowDeliveriesForCustomerRedaction(
  db: Pick<Db, "query">,
  tenantId: string,
  subjects: FlowDeliveryErasureSubjects,
): Promise<number> {
  const match = erasureMatch(subjects);
  if (!match) return 0;
  const result = await db.query(
    `delete from shopify_flow_delivery where tenant_id = $1 and ${match.sql}`,
    [tenantId, ...match.params],
  );
  return result.rowCount ?? 0;
}

/**
 * Whether a sender holds an unexpired lease on a delivery of the review. Such a sender may have
 * passed its send gate before this erasure, so its request may be on its way. Locks those rows
 * first, which waits out a send gate in progress.
 */
export function hasActiveFlowDeliveryForReview(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
  now: Date,
): Promise<boolean> {
  return hasActiveFlowDeliveryForCustomerRedaction(
    db,
    tenantId,
    { customerIds: [], orderIds: [], reviewIds: [reviewId] },
    now,
  );
}

/** `hasActiveFlowDeliveryForReview` for every delivery that names one of the subjects. */
export async function hasActiveFlowDeliveryForCustomerRedaction(
  db: Pick<Db, "query">,
  tenantId: string,
  subjects: FlowDeliveryErasureSubjects,
  now: Date,
): Promise<boolean> {
  const match = erasureMatch(subjects);
  if (!match) return false;
  const { rows } = await db.query<{ active: boolean }>(
    `select lease_token is not null and leased_until > $5 as active
     from shopify_flow_delivery where tenant_id = $1 and ${match.sql}
     order by id
     for update`,
    [tenantId, ...match.params, now],
  );
  return rows.some((row) => row.active);
}

/**
 * Whether a delivery's subject was erased, or is being: its review is gone, erased, scrubbed or
 * tombstoned, an open customer redaction names its customer, order or review, or the whole shop
 * is asked to be or was redacted. Such a delivery must never be sent.
 */
export async function isFlowDeliverySubjectErased(
  db: Pick<Db, "query">,
  tenantId: string,
  subject: FlowDeliverySubject,
): Promise<boolean> {
  const reviewId =
    subject.reviewId !== null && isUuid(subject.reviewId) ? canonicalUuid(subject.reviewId) : null;
  const customers = subject.shopifyCustomerId
    ? shopifyIdForms("Customer", [subject.shopifyCustomerId])
    : [];
  const orders = subject.shopifyOrderId ? shopifyIdForms("Order", [subject.shopifyOrderId]) : [];
  const { rows } = await db.query<{ erased: boolean }>(
    `select (
       ($2::uuid is not null and (
         not exists (
           select 1 from review r
           where r.tenant_id = $1 and r.id = $2 and r.scrubbed_at is null and r.state <> 'erased')
         or exists (select 1 from erasure_tombstone t where t.tenant_id = $1 and t.review_id = $2)))
       or exists (
         select 1 from customer_redaction_job j
         where j.tenant_id = $1 and j.completed_at is null and (
           j.customer_id = any($3::text[]) or j.order_ids && $4::text[]
           or ($2::uuid is not null and $2 = any(j.review_ids))))
       or exists (
         select 1 from tenant t
         where t.id = $1 and (t.redact_requested_at is not null or t.redacted_at is not null))
     ) as erased`,
    [tenantId, reviewId, customers, orders],
  );
  return rows[0]?.erased ?? true;
}

/** A review publish the Flow outbox may have missed, with what its trigger carries. */
export interface PublishDecisionForFlow {
  readonly decisionId: string;
  readonly reviewId: string;
  readonly productId: string | null;
  readonly customerId: string | null;
  readonly verifiedBuyer: boolean;
  readonly incentiveDisclosed: boolean;
  readonly hasMedia: boolean;
}

/**
 * Publish decisions by a person or a rule made in `[since, until]` with no `review-published`
 * delivery, oldest first, for reviews not erased. The decision row commits with the publish, so
 * this finds a trigger a crash after that commit never recorded.
 */
export async function listPublishDecisionsMissingFlowDelivery(
  db: Pick<Db, "query">,
  tenantId: string,
  window: { readonly since: Date; readonly until: Date; readonly limit: number },
): Promise<PublishDecisionForFlow[]> {
  const { rows } = await db.query<PublishDecisionForFlow>(
    `select d.id::text as "decisionId", r.id::text as "reviewId", r.product_id as "productId",
       r.author_customer_id as "customerId",
       (r.app_verification_status = 'verified_buyer') as "verifiedBuyer",
       coalesce((r.incentive->>'disclosed')::boolean, false) as "incentiveDisclosed",
       exists (
         select 1 from review_media m
         where m.tenant_id = r.tenant_id and m.review_id = r.id and m.status = 'published'
       ) as "hasMedia"
     from decision d
     join review r on r.tenant_id = d.tenant_id and r.id = d.review_id
     where d.tenant_id = $1 and d.at >= $2 and d.at <= $3
       and d.action = 'publish' and d.scope = 'review' and d.actor_kind in ('person', 'rule')
       and r.scrubbed_at is null and r.state <> 'erased'
       and not exists (
         select 1 from shopify_flow_delivery f
         where f.tenant_id = d.tenant_id and f.event_id = 'review-published:' || d.id::text)
     order by d.at, d.seq
     limit $4`,
    [tenantId, window.since, window.until, window.limit],
  );
  return rows;
}

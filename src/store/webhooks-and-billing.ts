// SQL for outbound webhook endpoints/deliveries and tenant billing subscriptions. Every statement
// also filters on tenant_id, in addition to the FORCE ROW LEVEL SECURITY policies.
import type { BillingInterval, PlanTier, SubscriptionStatus } from "../domain/billing.ts";
import type { OutboundWebhookTopic } from "../domain/outbound-webhooks.ts";
import { requiredRow, type Db } from "./db.ts";

/** Public projection: never includes the signing secret ciphertext. */
export interface OutboundWebhookEndpoint {
  readonly id: string;
  readonly url: string;
  readonly topics: OutboundWebhookTopic[];
  readonly enabled: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

const endpointFields = `id, url, topics, enabled, created_at as "createdAt", updated_at as "updatedAt"`;

export async function countEndpoints(db: Db, tenantId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    "select count(*)::int as n from outbound_webhook_endpoint where tenant_id = $1",
    [tenantId],
  );
  return rows[0]?.n ?? 0;
}

/** Serializes endpoint creation per tenant so the endpoint cap holds under concurrency. */
export async function lockTenantEndpoints(db: Db, tenantId: string): Promise<void> {
  await db.query("select pg_advisory_xact_lock(hashtextextended('outbound_webhook:' || $1, 0))", [
    tenantId,
  ]);
}

export async function insertEndpoint(
  db: Db,
  tenantId: string,
  input: {
    readonly url: string;
    readonly topics: readonly OutboundWebhookTopic[];
    readonly enabled: boolean;
    readonly secretCiphertext: string;
    readonly secretKeyId: string;
  },
  now: Date,
): Promise<OutboundWebhookEndpoint> {
  const { rows } = await db.query<OutboundWebhookEndpoint>(
    `insert into outbound_webhook_endpoint
     (tenant_id, url, topics, signing_secret_enc, signing_secret_key_id, enabled, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $7) returning ${endpointFields}`,
    [
      tenantId,
      input.url,
      input.topics,
      input.secretCiphertext,
      input.secretKeyId,
      input.enabled,
      now,
    ],
  );
  return requiredRow(rows);
}

export async function listEndpoints(db: Db, tenantId: string): Promise<OutboundWebhookEndpoint[]> {
  const { rows } = await db.query<OutboundWebhookEndpoint>(
    `select ${endpointFields} from outbound_webhook_endpoint where tenant_id = $1
     order by created_at, id`,
    [tenantId],
  );
  return rows;
}

/**
 * Deletes an endpoint and every delivery to it that no dispatcher holds. A held delivery stays,
 * without its endpoint, as `dead_letter` if it was pending: its review and lease still hold an
 * erasure back until the dispatcher lets go, and the dispatcher then deletes it.
 */
export async function deleteEndpoint(
  db: Db,
  tenantId: string,
  id: string,
  now: Date,
): Promise<boolean> {
  await db.query(
    `delete from outbound_webhook_delivery
     where tenant_id = $1 and endpoint_id = $2 and (leased_until is null or leased_until <= $3)`,
    [tenantId, id, now],
  );
  await db.query(
    `update outbound_webhook_delivery
     set status = 'dead_letter', last_error = 'endpoint_deleted'
     where tenant_id = $1 and endpoint_id = $2 and status = 'pending'`,
    [tenantId, id],
  );
  const { rowCount } = await db.query(
    "delete from outbound_webhook_endpoint where tenant_id = $1 and id = $2",
    [tenantId, id],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Locks the review an event is about, `for share`, while it may still have events: it exists in
 * the tenant, is not erased or scrubbed, and has no erasure tombstone. Call it after the tenant
 * lock, so the order is tenant, review, delivery.
 */
export async function lockReviewForEvent(
  db: Db,
  tenantId: string,
  reviewId: string,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `select 1 from review r
     where r.tenant_id = $1 and r.id = $2 and r.state <> 'erased' and r.scrubbed_at is null
       and not exists (select 1 from erasure_tombstone et
         where et.tenant_id = r.tenant_id and et.review_id = r.id)
     for share of r`,
    [tenantId, reviewId],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Batch version of `lockReviewForEvent`: locks every distinct live review in ascending `id` order
 * (`for share of r`) and returns the set of review IDs eligible to receive events.
 */
export async function lockReviewsForEvents(
  db: Db,
  tenantId: string,
  reviewIds: readonly string[],
): Promise<Set<string>> {
  const uniqueSorted = [...new Set(reviewIds)].toSorted();
  if (uniqueSorted.length === 0) return new Set();
  const { rows } = await db.query<{ id: string }>(
    `select r.id from review r
     where r.tenant_id = $1 and r.id = any($2::uuid[])
       and r.state <> 'erased' and r.scrubbed_at is null
       and not exists (select 1 from erasure_tombstone et
         where et.tenant_id = r.tenant_id and et.review_id = r.id)
     order by r.id
     for share of r`,
    [tenantId, uniqueSorted],
  );
  return new Set(rows.map((row) => row.id));
}

/**
 * Fans one event out to every enabled endpoint subscribed to `topic`; repeats are no-ops. Each row
 * records the tenant's lifecycle generation and the review its payload is about, if any.
 */
export async function enqueueDeliveries(
  db: Db,
  tenantId: string,
  event: {
    readonly eventId: string;
    readonly topic: OutboundWebhookTopic;
    readonly payload: Record<string, unknown>;
    readonly reviewId: string | null;
    readonly lifecycleGeneration: string;
  },
  now: Date,
): Promise<number> {
  const { rowCount } = await db.query(
    `insert into outbound_webhook_delivery
     (tenant_id, endpoint_id, event_id, topic, payload_json, status, attempts, next_attempt_at,
      created_at, review_id, lifecycle_generation)
     select e.tenant_id, e.id, $2, $3, $4::jsonb, 'pending', 0, $5, $5, $6::uuid, $7::bigint
     from outbound_webhook_endpoint e
     where e.tenant_id = $1 and e.enabled and $3 = any (e.topics)
     on conflict (tenant_id, endpoint_id, event_id) do nothing`,
    [
      tenantId,
      event.eventId,
      event.topic,
      JSON.stringify(event.payload),
      now,
      event.reviewId,
      event.lifecycleGeneration,
    ],
  );
  return rowCount ?? 0;
}

/**
 * Fans a batch of events out to every enabled endpoint subscribed to each event's topic in one
 * statement, preserving event and endpoint order. Repeats are no-ops.
 */
export async function enqueueDeliveriesBatch(
  db: Db,
  tenantId: string,
  events: readonly {
    readonly eventId: string;
    readonly topic: OutboundWebhookTopic;
    readonly payload: Record<string, unknown>;
    readonly reviewId: string | null;
  }[],
  lifecycleGeneration: string,
  now: Date,
): Promise<number> {
  if (events.length === 0) return 0;
  const { rowCount } = await db.query(
    `insert into outbound_webhook_delivery
     (tenant_id, endpoint_id, event_id, topic, payload_json, status, attempts, next_attempt_at,
      created_at, review_id, lifecycle_generation)
     select e.tenant_id, e.id, u.event_id, u.topic, u.payload_json, 'pending', 0, $6::timestamptz,
       $6::timestamptz, u.review_id, $7::bigint
     from unnest($2::text[], $3::text[], $4::jsonb[], $5::uuid[])
       with ordinality as u(event_id, topic, payload_json, review_id, ord)
     join outbound_webhook_endpoint e
       on e.tenant_id = $1 and e.enabled and u.topic = any(e.topics)
     order by u.ord, e.id
     on conflict (tenant_id, endpoint_id, event_id) do nothing`,
    [
      tenantId,
      events.map((e) => e.eventId),
      events.map((e) => e.topic),
      events.map((e) => JSON.stringify(e.payload)),
      events.map((e) => e.reviewId),
      now,
      lifecycleGeneration,
    ],
  );
  return rowCount ?? 0;
}

export interface DueDelivery {
  readonly id: string;
  readonly endpointId: string;
  readonly eventId: string;
  readonly topic: OutboundWebhookTopic;
  readonly payload: Record<string, unknown>;
  readonly attempts: number;
  readonly createdAt: Date;
  readonly url: string;
  readonly enabled: boolean;
  readonly secretCiphertext: string;
  readonly secretKeyId: string;
  readonly leaseUntil: Date;
  readonly reviewId: string | null;
}

/**
 * A tenant that may send: installed, not asked to redact, and with no host install that is
 * uninstalled. Deleting a host install uninstalls the tenant (migration 0027), so a tenant with no
 * host install was made without a host.
 */
const TENANT_ACTIVE = `t.uninstalled_at is null and t.redact_requested_at is null
  and t.redacted_at is null
  and not exists (select 1 from host_install hi
    where hi.tenant_id = t.id and (hi.install_state <> 'installed' or hi.uninstalled_at is not null))`;

/**
 * Delivery `d` of tenant `t` may still go out: the tenant may send at the generation the row was
 * queued in, the row still has its endpoint, and its review, if any, is neither erased nor
 * scrubbed.
 */
const DELIVERY_LIVE = `${TENANT_ACTIVE}
  and d.lifecycle_generation = t.lifecycle_generation
  and d.endpoint_id is not null
  and (d.review_id is null or exists (select 1 from review r
    where r.tenant_id = d.tenant_id and r.id = d.review_id
      and r.state <> 'erased' and r.scrubbed_at is null))`;

export interface ClaimedDeliveries {
  readonly rows: DueDelivery[];
  /** Due rows from another lifecycle generation, moved to `dead_letter` by this claim. */
  readonly staleDeadLettered: number;
}

/**
 * Claims due pending deliveries (`for update skip locked`) and leases them: `next_attempt_at`
 * moves to `leaseUntil` so concurrent dispatchers never send the same row twice, and
 * `leased_until` tells an erasure that a send may be in flight. No transaction stays open across
 * the HTTP attempt. A crashed dispatcher's lease simply expires and the row is retried
 * (at-least-once; receivers dedupe on the event id).
 *
 * Only a live row is claimed (`DELIVERY_LIVE`). A due row from another generation, or with none,
 * was queued before an uninstall or before migration 0027, so up to `limit` of them go to
 * `dead_letter` and are never sent. A row that lost its endpoint and is no longer held is deleted.
 */
export async function claimDueDeliveries(
  db: Db,
  tenantId: string,
  now: Date,
  limit: number,
  leaseUntil: Date,
): Promise<ClaimedDeliveries> {
  await db.query(
    `delete from outbound_webhook_delivery
     where tenant_id = $1 and endpoint_id is null and (leased_until is null or leased_until <= $2)`,
    [tenantId, now],
  );
  const stale = await db.query(
    `with stale as (
       select d.id from outbound_webhook_delivery d
       join tenant t on t.id = d.tenant_id
       where d.tenant_id = $1 and d.status = 'pending' and d.next_attempt_at <= $2
         and d.lifecycle_generation is distinct from t.lifecycle_generation
       order by d.next_attempt_at, d.id
       limit $3
       for update of d skip locked
     )
     update outbound_webhook_delivery d
     set status = 'dead_letter', last_error = 'tenant_lifecycle_changed', leased_until = null
     from stale where d.tenant_id = $1 and d.id = stale.id`,
    [tenantId, now, limit],
  );
  const { rows } = await db.query<DueDelivery>(
    `with due as (
       select d.id from outbound_webhook_delivery d
       join tenant t on t.id = d.tenant_id
       where d.tenant_id = $1 and d.status = 'pending' and d.next_attempt_at <= $2
         and ${DELIVERY_LIVE}
       order by d.next_attempt_at, d.id
       limit $3
       for update of d skip locked
     ), leased as (
       update outbound_webhook_delivery d set next_attempt_at = $4, leased_until = $4
       from due where d.tenant_id = $1 and d.id = due.id
       returning d.id, d.endpoint_id, d.event_id, d.topic, d.payload_json, d.attempts,
         d.created_at, d.leased_until, d.review_id
     )
     select l.id, l.endpoint_id as "endpointId", l.event_id as "eventId", l.topic,
       l.payload_json as payload, l.attempts, l.created_at as "createdAt",
       e.url, e.enabled, e.signing_secret_enc as "secretCiphertext",
       e.signing_secret_key_id as "secretKeyId", l.leased_until as "leaseUntil",
       l.review_id as "reviewId"
     from leased l
     join outbound_webhook_endpoint e on e.tenant_id = $1 and e.id = l.endpoint_id
     order by l.id`,
    [tenantId, now, limit, leaseUntil],
  );
  return { rows, staleDeadLettered: stale.rowCount ?? 0 };
}

/**
 * The last check before the HTTP leg, in a transaction of its own that commits before the send.
 * The row may go out if it is live (`DELIVERY_LIVE`), it is pending under the unexpired lease
 * `row.leaseUntil`, and its endpoint is still enabled with the URL and signing secret the claim
 * read. The lease then moves to the returned time, `sendWindowMs` past the check, so an erasure
 * waits for the send. A refusal returns null, gives up `row.leaseUntil` and makes a pending row
 * due again at once, so an endpoint whose URL or secret changed in place gets the next attempt.
 *
 * The tenant and then the row are locked before `now()` is read, so time spent waiting for an
 * uninstall, a redaction or a host install change counts against the claim. The review is read
 * without a lock. An erasure locks the review and then this row, so locking them here in the
 * other order could deadlock. The erasure rewrites this row in the transaction that erases the
 * review, and the row lock taken here waits for that.
 */
export async function confirmDeliverySend(
  db: Db,
  tenantId: string,
  row: Pick<DueDelivery, "id" | "leaseUntil" | "url" | "secretCiphertext">,
  now: () => Date,
  sendWindowMs: number,
): Promise<Date | null> {
  await db.query("select 1 from tenant where id = $1 for share", [tenantId]);
  await db.query(
    "select 1 from outbound_webhook_delivery where tenant_id = $1 and id = $2 for update",
    [tenantId, row.id],
  );
  const confirmedAt = now();
  const sendLeaseUntil = new Date(confirmedAt.getTime() + sendWindowMs);
  const { rowCount } = await db.query(
    `update outbound_webhook_delivery d
     set leased_until = $5, next_attempt_at = greatest(d.next_attempt_at, $5)
     from tenant t
     where d.tenant_id = $1 and d.id = $2 and t.id = d.tenant_id
       and d.status = 'pending' and d.leased_until = $3 and d.leased_until > $4
       and ${DELIVERY_LIVE}
       and exists (select 1 from outbound_webhook_endpoint e
         where e.tenant_id = d.tenant_id and e.id = d.endpoint_id and e.enabled
           and e.url = $6 and e.signing_secret_enc = $7)`,
    [tenantId, row.id, row.leaseUntil, confirmedAt, sendLeaseUntil, row.url, row.secretCiphertext],
  );
  if ((rowCount ?? 0) > 0) return sendLeaseUntil;
  await db.query(
    `update outbound_webhook_delivery set next_attempt_at = $4
     where tenant_id = $1 and id = $2 and leased_until = $3 and status = 'pending'`,
    [tenantId, row.id, row.leaseUntil, confirmedAt],
  );
  await clearDeliveryLease(db, tenantId, row.id, row.leaseUntil);
  return null;
}

/**
 * Gives up the lease `expectedLeaseUntil` on a row, whatever its status, and leaves any other
 * lease alone. A row whose endpoint was deleted was kept only for that lease, so it goes.
 */
export async function clearDeliveryLease(
  db: Db,
  tenantId: string,
  deliveryId: string,
  expectedLeaseUntil: Date,
): Promise<void> {
  await db.query(
    `delete from outbound_webhook_delivery
     where tenant_id = $1 and id = $2 and leased_until = $3 and endpoint_id is null`,
    [tenantId, deliveryId, expectedLeaseUntil],
  );
  await db.query(
    `update outbound_webhook_delivery set leased_until = null
     where tenant_id = $1 and id = $2 and leased_until = $3`,
    [tenantId, deliveryId, expectedLeaseUntil],
  );
}

/**
 * Records a 2xx while the row is still live and pending under `activeLeaseUntil`. Otherwise (an
 * erasure, an uninstall or an endpoint deletion during the send, or another dispatcher's lease)
 * it records nothing, gives up `activeLeaseUntil` only, and returns false. The tenant is locked
 * first, in the same order as `confirmDeliverySend`, so an uninstall that is still open is
 * waited for and then seen.
 */
export async function markDelivered(
  db: Db,
  tenantId: string,
  deliveryId: string,
  statusCode: number,
  now: Date,
  activeLeaseUntil: Date,
): Promise<boolean> {
  await db.query("select 1 from tenant where id = $1 for share", [tenantId]);
  const { rowCount } = await db.query(
    `update outbound_webhook_delivery d set status = 'delivered', attempts = d.attempts + 1,
     last_status_code = $3, last_error = null, delivered_at = $4, leased_until = null
     from tenant t
     where d.tenant_id = $1 and d.id = $2 and t.id = d.tenant_id
       and d.status = 'pending' and d.leased_until = $5
       and ${DELIVERY_LIVE}`,
    [tenantId, deliveryId, statusCode, now, activeLeaseUntil],
  );
  if ((rowCount ?? 0) > 0) return true;
  await clearDeliveryLease(db, tenantId, deliveryId, activeLeaseUntil);
  return false;
}

/** Records a failed attempt under the same rule as `markDelivered`. */
export async function markFailed(
  db: Db,
  tenantId: string,
  deliveryId: string,
  outcome: {
    readonly statusCode: number | null;
    readonly error: string;
    /** `null` moves the row to `dead_letter`. */
    readonly nextAttemptAt: Date | null;
    readonly activeLeaseUntil: Date;
  },
): Promise<boolean> {
  await db.query("select 1 from tenant where id = $1 for share", [tenantId]);
  const { rowCount } = await db.query(
    `update outbound_webhook_delivery d set attempts = d.attempts + 1,
     status = case when $5::timestamptz is null then 'dead_letter' else 'pending' end,
     next_attempt_at = coalesce($5::timestamptz, d.next_attempt_at),
     last_status_code = $3, last_error = $4, leased_until = null
     from tenant t
     where d.tenant_id = $1 and d.id = $2 and t.id = d.tenant_id
       and d.status = 'pending' and d.leased_until = $6
       and ${DELIVERY_LIVE}`,
    [
      tenantId,
      deliveryId,
      outcome.statusCode,
      outcome.error.slice(0, 500),
      outcome.nextAttemptAt,
      outcome.activeLeaseUntil,
    ],
  );
  if ((rowCount ?? 0) > 0) return true;
  await clearDeliveryLease(db, tenantId, deliveryId, outcome.activeLeaseUntil);
  return false;
}

const PAYLOAD_REVIEW_ID = `case when d.payload_json->>'reviewId'
    ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  then (d.payload_json->>'reviewId')::uuid end`;

/**
 * Strips every delivery about the given reviews, customer or orders, in any status: the payload
 * and the event id go, and a pending row becomes `dead_letter`, so nothing more is sent and the
 * delivery log no longer names what was erased.
 *
 * A row keeps its `review_id` while a dispatcher holds a lease on it. That is how
 * `hasLeasedDeliveryForReview` knows a send may still be in flight. A later call drops it.
 */
export async function scrubDeliveriesForErasure(
  db: Db,
  tenantId: string,
  match: {
    readonly reviewIds: readonly string[];
    readonly customerId?: string;
    readonly orderIds?: readonly string[];
  },
  now: Date,
): Promise<void> {
  await db.query(
    `update outbound_webhook_delivery d
     set payload_json = '{}'::jsonb,
         event_id = 'erased:' || d.id::text,
         status = case when d.status = 'pending' then 'dead_letter' else d.status end,
         review_id = case when d.leased_until is not null and d.leased_until > $5
           then coalesce(d.review_id, ${PAYLOAD_REVIEW_ID}) end
     where d.tenant_id = $1
       and (
         d.review_id = any($2::text[]::uuid[])
         or d.payload_json->>'reviewId' = any($2::text[])
         or d.payload_json->>'customerId' = $3
         or d.payload_json->>'orderId' = any($4::text[])
         or d.payload_json->>'order_id' = any($4::text[])
       )`,
    [tenantId, [...match.reviewIds], match.customerId ?? null, [...(match.orderIds ?? [])], now],
  );
}

/**
 * Stops a redacting tenant's sends: every endpoint is disabled and every pending delivery that no
 * dispatcher holds goes to `dead_letter`. A held delivery keeps its row until the send settles.
 */
export async function stopTenantDeliveries(db: Db, tenantId: string, now: Date): Promise<void> {
  await db.query(
    "update outbound_webhook_endpoint set enabled = false where tenant_id = $1 and enabled",
    [tenantId],
  );
  await db.query(
    `update outbound_webhook_delivery set status = 'dead_letter', last_error = 'tenant_redacted'
     where tenant_id = $1 and status = 'pending' and (leased_until is null or leased_until <= $2)`,
    [tenantId, now],
  );
}

/** True while a dispatcher holds an unexpired lease on any of the tenant's deliveries. */
export async function hasLeasedDelivery(db: Db, tenantId: string, now: Date): Promise<boolean> {
  const { rowCount } = await db.query(
    `select 1 from outbound_webhook_delivery
     where tenant_id = $1 and leased_until is not null and leased_until > $2
     limit 1`,
    [tenantId, now],
  );
  return (rowCount ?? 0) > 0;
}

/** True while a dispatcher holds an unexpired lease on a delivery about `reviewId`. */
export async function hasLeasedDeliveryForReview(
  db: Db,
  tenantId: string,
  reviewId: string,
  now: Date,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `select 1 from outbound_webhook_delivery
     where tenant_id = $1 and review_id = $2 and leased_until is not null and leased_until > $3
     limit 1`,
    [tenantId, reviewId, now],
  );
  return (rowCount ?? 0) > 0;
}

export interface OutboundWebhookDelivery {
  readonly id: string;
  /** Null only for a delivery a dispatcher still held when its endpoint was deleted. */
  readonly endpointId: string | null;
  readonly eventId: string;
  readonly topic: OutboundWebhookTopic;
  readonly status: "pending" | "delivered" | "dead_letter";
  readonly attempts: number;
  readonly nextAttemptAt: Date;
  readonly lastStatusCode: number | null;
  readonly lastError: string | null;
  readonly createdAt: Date;
  readonly deliveredAt: Date | null;
}

export async function listDeliveries(
  db: Db,
  tenantId: string,
  options: { readonly endpointId: string | null; readonly limit: number },
): Promise<OutboundWebhookDelivery[]> {
  const { rows } = await db.query<OutboundWebhookDelivery>(
    `select id, endpoint_id as "endpointId", event_id as "eventId", topic, status, attempts,
       next_attempt_at as "nextAttemptAt", last_status_code as "lastStatusCode",
       last_error as "lastError", created_at as "createdAt", delivered_at as "deliveredAt"
     from outbound_webhook_delivery
     where tenant_id = $1 and ($2::uuid is null or endpoint_id = $2::uuid)
     order by created_at desc, id desc limit $3`,
    [tenantId, options.endpointId, options.limit],
  );
  return rows;
}

// ---------------------------------------------------------------------------------------------
// Billing
// ---------------------------------------------------------------------------------------------

export interface BillingSubscriptionRow {
  readonly planTier: PlanTier;
  readonly billingInterval: BillingInterval;
  readonly status: SubscriptionStatus;
  readonly externalSubscriptionId: string | null;
  readonly pendingExternalSubscriptionId: string | null;
  readonly monthlyOrderLimit: number | null;
  readonly currentPeriodEnd: Date | null;
  readonly updatedAt: Date;
}

const subscriptionFields = `plan_tier as "planTier", billing_interval as "billingInterval", status,
 external_subscription_id as "externalSubscriptionId",
 pending_external_subscription_id as "pendingExternalSubscriptionId",
 monthly_order_limit as "monthlyOrderLimit",
 current_period_end as "currentPeriodEnd", updated_at as "updatedAt"`;

export async function lockSubscription(
  db: Db,
  tenantId: string,
): Promise<BillingSubscriptionRow | null> {
  const { rows } = await db.query<BillingSubscriptionRow>(
    `select ${subscriptionFields} from tenant_billing_subscription where tenant_id = $1 for update`,
    [tenantId],
  );
  return rows[0] ?? null;
}

export async function getSubscription(
  db: Db,
  tenantId: string,
): Promise<BillingSubscriptionRow | null> {
  const { rows } = await db.query<BillingSubscriptionRow>(
    `select ${subscriptionFields} from tenant_billing_subscription where tenant_id = $1`,
    [tenantId],
  );
  return rows[0] ?? null;
}

/** Upserts the tenant's one subscription row; the host comes from the tenant record. */
export async function upsertSubscription(
  db: Db,
  tenantId: string,
  input: {
    readonly planTier: PlanTier;
    readonly billingInterval: BillingInterval;
    readonly status: SubscriptionStatus;
    readonly externalSubscriptionId: string | null;
    readonly pendingExternalSubscriptionId?: string | null;
    readonly monthlyOrderLimit: number | null;
    readonly currentPeriodEnd: Date | null;
  },
  now: Date,
): Promise<BillingSubscriptionRow | null> {
  const { rows } = await db.query<BillingSubscriptionRow>(
    `insert into tenant_billing_subscription
     (tenant_id, host, plan_tier, billing_interval, status, external_subscription_id,
      pending_external_subscription_id, monthly_order_limit, current_period_end, updated_at)
     select t.id, t.host, $2, $3, $4, $5, $6, $7, $8, $9 from tenant t where t.id = $1
     on conflict (tenant_id) do update set
       plan_tier = excluded.plan_tier, billing_interval = excluded.billing_interval,
       status = excluded.status, external_subscription_id = excluded.external_subscription_id,
       pending_external_subscription_id = excluded.pending_external_subscription_id,
       monthly_order_limit = excluded.monthly_order_limit,
       current_period_end = excluded.current_period_end, updated_at = excluded.updated_at
     returning ${subscriptionFields}`,
    [
      tenantId,
      input.planTier,
      input.billingInterval,
      input.status,
      input.externalSubscriptionId,
      input.pendingExternalSubscriptionId ?? null,
      input.monthlyOrderLimit,
      input.currentPeriodEnd,
      now,
    ],
  );
  return rows[0] ?? null;
}

export async function setPendingCheckoutSubscriptionId(
  db: Db,
  tenantId: string,
  pendingExternalSubscriptionId: string | null,
  now: Date,
): Promise<BillingSubscriptionRow | null> {
  const { rows } = await db.query<BillingSubscriptionRow>(
    `update tenant_billing_subscription
     set pending_external_subscription_id = $2, updated_at = $3
     where tenant_id = $1
     returning ${subscriptionFields}`,
    [tenantId, pendingExternalSubscriptionId, now],
  );
  return rows[0] ?? null;
}

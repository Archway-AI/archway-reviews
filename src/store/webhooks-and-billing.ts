// SQL for outbound webhook endpoints/deliveries and tenant billing subscriptions. Every statement
// also filters on tenant_id, in addition to the FORCE ROW LEVEL SECURITY policies.
import type { BillingInterval, PlanTier, SubscriptionStatus } from "../domain/billing.ts";
import type { OutboundWebhookTopic } from "../domain/outbound-webhooks.ts";
import type { Db } from "./db.ts";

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
  return rows[0]!;
}

export async function listEndpoints(db: Db, tenantId: string): Promise<OutboundWebhookEndpoint[]> {
  const { rows } = await db.query<OutboundWebhookEndpoint>(
    `select ${endpointFields} from outbound_webhook_endpoint where tenant_id = $1
     order by created_at, id`,
    [tenantId],
  );
  return rows;
}

export async function deleteEndpoint(db: Db, tenantId: string, id: string): Promise<boolean> {
  const { rowCount } = await db.query(
    "delete from outbound_webhook_endpoint where tenant_id = $1 and id = $2",
    [tenantId, id],
  );
  return (rowCount ?? 0) > 0;
}

/** Fans one event out to every enabled endpoint subscribed to `topic`; repeats are no-ops. */
export async function enqueueDeliveries(
  db: Db,
  tenantId: string,
  event: {
    readonly eventId: string;
    readonly topic: OutboundWebhookTopic;
    readonly payload: Record<string, unknown>;
  },
  now: Date,
): Promise<number> {
  const { rowCount } = await db.query(
    `insert into outbound_webhook_delivery
     (tenant_id, endpoint_id, event_id, topic, payload_json, status, attempts, next_attempt_at, created_at)
     select e.tenant_id, e.id, $2, $3, $4::jsonb, 'pending', 0, $5, $5
     from outbound_webhook_endpoint e
     where e.tenant_id = $1 and e.enabled and $3 = any (e.topics)
     on conflict (tenant_id, endpoint_id, event_id) do nothing`,
    [tenantId, event.eventId, event.topic, JSON.stringify(event.payload), now],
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
}

/**
 * Claims due pending deliveries (`for update skip locked`) and leases them by pushing
 * `next_attempt_at` to `leaseUntil`, so concurrent dispatchers never send the same row twice and
 * no transaction stays open across the HTTP attempt. A crashed dispatcher's lease simply expires
 * and the row is retried (at-least-once; receivers dedupe on the event id).
 */
export async function claimDueDeliveries(
  db: Db,
  tenantId: string,
  now: Date,
  limit: number,
  leaseUntil: Date,
): Promise<DueDelivery[]> {
  const { rows } = await db.query<DueDelivery>(
    `with due as (
       select d.id from outbound_webhook_delivery d
       where d.tenant_id = $1 and d.status = 'pending' and d.next_attempt_at <= $2
       order by d.next_attempt_at, d.id
       limit $3
       for update skip locked
     ), leased as (
       update outbound_webhook_delivery d set next_attempt_at = $4
       from due where d.tenant_id = $1 and d.id = due.id
       returning d.id, d.endpoint_id, d.event_id, d.topic, d.payload_json, d.attempts, d.created_at
     )
     select l.id, l.endpoint_id as "endpointId", l.event_id as "eventId", l.topic,
       l.payload_json as payload, l.attempts, l.created_at as "createdAt",
       e.url, e.enabled, e.signing_secret_enc as "secretCiphertext",
       e.signing_secret_key_id as "secretKeyId"
     from leased l
     join outbound_webhook_endpoint e on e.tenant_id = $1 and e.id = l.endpoint_id
     order by l.id`,
    [tenantId, now, limit, leaseUntil],
  );
  return rows;
}

export async function markDelivered(
  db: Db,
  tenantId: string,
  id: string,
  statusCode: number,
  now: Date,
  expectedLeaseUntil?: Date,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `update outbound_webhook_delivery set status = 'delivered', attempts = attempts + 1,
     last_status_code = $3, last_error = null, delivered_at = $4
     where tenant_id = $1 and id = $2 and status = 'pending'
       and ($5::timestamptz is null or next_attempt_at = $5::timestamptz)`,
    [tenantId, id, statusCode, now, expectedLeaseUntil ?? null],
  );
  return (rowCount ?? 0) > 0;
}

export async function markFailed(
  db: Db,
  tenantId: string,
  id: string,
  outcome: {
    readonly statusCode: number | null;
    readonly error: string;
    /** `null` moves the row to `dead_letter`. */
    readonly nextAttemptAt: Date | null;
    readonly expectedLeaseUntil?: Date;
  },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `update outbound_webhook_delivery set attempts = attempts + 1,
     status = case when $5::timestamptz is null then 'dead_letter' else 'pending' end,
     next_attempt_at = coalesce($5::timestamptz, next_attempt_at),
     last_status_code = $3, last_error = $4
     where tenant_id = $1 and id = $2 and status = 'pending'
       and ($6::timestamptz is null or next_attempt_at = $6::timestamptz)`,
    [
      tenantId,
      id,
      outcome.statusCode,
      outcome.error.slice(0, 500),
      outcome.nextAttemptAt,
      outcome.expectedLeaseUntil ?? null,
    ],
  );
  return (rowCount ?? 0) > 0;
}

export interface OutboundWebhookDelivery {
  readonly id: string;
  readonly endpointId: string;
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

import type { Db } from "./db.ts";

/** The order topics a host can deliver before the order they describe. */
export const PENDING_ORDER_TOPICS = [
  "orders/fulfilled",
  "orders/cancelled",
  "fulfillments/update",
  "fulfillment_events/create",
] as const;
export type PendingOrderTopic = (typeof PENDING_ORDER_TOPICS)[number];

/**
 * What a buffered event does once its order is known. It holds no buyer data: the order itself
 * comes from `orders/create` or an Admin API read, never from the buffer.
 */
export type PendingOrderAction =
  | { readonly kind: "fulfilled" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "delivered"; readonly quantities: readonly (readonly [string, number])[] };

export interface PendingHostOrderEvent {
  readonly id: string;
  readonly orderId: string;
  readonly topic: PendingOrderTopic;
  readonly action: PendingOrderAction;
  readonly receivedAt: Date;
  readonly attempts: number;
}

/**
 * Background reconciliation gives a buffered event up after this many failed replays or this
 * long. A cancellation stays replayable after that, so a stale `orders/create` never outlives it.
 */
export const PENDING_EVENT_MAX_ATTEMPTS = 10;
export const PENDING_EVENT_MAX_AGE_MS = 72 * 3_600_000;

const YOUNG = `received_at > $2::timestamptz - interval '${PENDING_EVENT_MAX_AGE_MS / 1000} seconds'`;
/** Unreconciled, and a cancellation or young enough that the order's `orders/create` replays it. */
const REPLAY_ELIGIBLE = `reconciled_at is null and (payload_json->>'kind' = 'cancelled' or ${YOUNG})`;
/** Young and with attempts left, so background reconciliation still polls for it. */
const RETRY_ELIGIBLE = `reconciled_at is null and ${YOUNG} and attempts < ${PENDING_EVENT_MAX_ATTEMPTS}`;

/** `false` when the same event is already buffered (a duplicate delivery). */
export async function recordPendingHostOrderEvent(
  db: Pick<Db, "query">,
  event: {
    readonly tenantId: string;
    readonly orderId: string;
    readonly topic: PendingOrderTopic;
    readonly eventKey: string;
    readonly action: PendingOrderAction;
    readonly receivedAt: Date;
  },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `insert into pending_host_order_event
       (tenant_id, order_id, topic, event_key, payload_json, received_at)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (tenant_id, order_id, topic, event_key) do nothing`,
    [
      event.tenantId,
      event.orderId,
      event.topic,
      event.eventKey,
      JSON.stringify(event.action),
      event.receivedAt,
    ],
  );
  return (rowCount ?? 0) > 0;
}

/** The order's replay-eligible buffered events, oldest first, whatever their attempts. */
export async function claimPendingEventsForOrder(
  db: Pick<Db, "query">,
  tenantId: string,
  orderId: string,
  now: Date,
): Promise<PendingHostOrderEvent[]> {
  const { rows } = await db.query<PendingHostOrderEvent>(
    `select id, order_id as "orderId", topic, payload_json as action,
       received_at as "receivedAt", attempts
     from pending_host_order_event
     where tenant_id = $1 and order_id = $3 and ${REPLAY_ELIGIBLE}
     order by received_at asc, id asc`,
    [tenantId, now, orderId],
  );
  return rows;
}

export async function markPendingEventReconciled(
  db: Pick<Db, "query">,
  tenantId: string,
  id: string,
  now: Date,
): Promise<void> {
  await db.query(
    `update pending_host_order_event set reconciled_at = $3, last_error = null
     where tenant_id = $1 and id = $2 and reconciled_at is null`,
    [tenantId, id, now],
  );
}

/** Counts one failed replay of the order's unreconciled events. */
export async function recordPendingEventAttempt(
  db: Pick<Db, "query">,
  tenantId: string,
  orderId: string,
  error: string,
): Promise<void> {
  await db.query(
    `update pending_host_order_event set attempts = attempts + 1, last_error = $3
     where tenant_id = $1 and order_id = $2 and reconciled_at is null`,
    [tenantId, orderId, error],
  );
}

/** Orders with retry-eligible buffered events, oldest event first. */
export async function listOpenPendingOrderIds(
  db: Pick<Db, "query">,
  tenantId: string,
  now: Date,
  limit: number,
): Promise<string[]> {
  const { rows } = await db.query<{ orderId: string }>(
    `select order_id as "orderId" from pending_host_order_event
     where tenant_id = $1 and ${RETRY_ELIGIBLE}
     group by order_id
     order by min(received_at) asc
     limit $3`,
    [tenantId, now, limit],
  );
  return rows.map((row) => row.orderId);
}

/**
 * Events background reconciliation gave up on, by attempts or age, that `orders/create` can still
 * replay. An aged cancellation stays here until its order arrives or an operator acts.
 */
export async function countExhaustedPendingOrderEvents(
  db: Pick<Db, "query">,
  tenantId: string,
  now: Date,
): Promise<number> {
  const { rows } = await db.query<{ exhausted: number }>(
    `select count(*)::int as exhausted from pending_host_order_event
     where tenant_id = $1 and ${REPLAY_ELIGIBLE}
       and (attempts >= ${PENDING_EVENT_MAX_ATTEMPTS} or not (${YOUNG}))`,
    [tenantId, now],
  );
  return rows[0]?.exhausted ?? 0;
}

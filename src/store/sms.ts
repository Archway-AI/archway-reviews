import type { Db } from "./db.ts";

export type SmsSuppressionReason = "stop" | "carrier_opt_out" | "invalid_number" | "manual";
export type SmsSendState = "dispatching" | "sent" | "failed";

type Query = Pick<Db, "query">;

/** Serializes SMS decisions for one phone, so two orders cannot both pass the dedup window. */
export async function lockSmsPhone(db: Query, tenantId: string, phoneHmac: string): Promise<void> {
  await db.query(
    "select pg_advisory_xact_lock(hashtextextended($1::uuid::text || ':sms-phone:' || $2, 0))",
    [tenantId, phoneHmac],
  );
}

/** A STOP outranks every other reason; any other reason never overwrites an existing row. */
export async function upsertSmsSuppression(
  db: Query,
  input: {
    readonly tenantId: string;
    readonly phoneHmac: string;
    readonly reason: SmsSuppressionReason;
    readonly source: string;
    readonly at: Date;
  },
): Promise<void> {
  await lockSmsPhone(db, input.tenantId, input.phoneHmac);
  await db.query(
    `insert into sms_suppression (tenant_id, phone_hmac, reason, source, suppressed_at)
     values ($1, $2, $3, $4, $5)
     on conflict (tenant_id, phone_hmac) do update set
       reason = excluded.reason, source = excluded.source, suppressed_at = excluded.suppressed_at
     where excluded.reason = 'stop' and sms_suppression.reason <> 'stop'`,
    [input.tenantId, input.phoneHmac, input.reason, input.source, input.at],
  );
}

export async function isSmsSuppressed(
  db: Query,
  tenantId: string,
  phoneHmac: string,
): Promise<boolean> {
  const { rowCount } = await db.query(
    "select 1 from sms_suppression where tenant_id = $1 and phone_hmac = $2",
    [tenantId, phoneHmac],
  );
  return (rowCount ?? 0) > 0;
}

/** True when another order's SMS was sent, or is being sent, to this phone since `since`. */
export async function hasRecentSmsToPhone(
  db: Query,
  input: {
    readonly tenantId: string;
    readonly phoneHmac: string;
    readonly since: Date;
    readonly ownKeyPrefix: string;
  },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `select 1 from sms_send_idempotency
     where tenant_id = $1 and phone_hmac = $2 and created_at >= $3
       and state in ('dispatching', 'sent')
       and left(idempotency_key, length($4)) <> $4
     limit 1`,
    [input.tenantId, input.phoneHmac, input.since, input.ownKeyPrefix],
  );
  return (rowCount ?? 0) > 0;
}

export async function readSmsSend(
  db: Query,
  tenantId: string,
  idempotencyKey: string,
): Promise<
  { readonly state: SmsSendState; readonly providerMessageId: string | null } | undefined
> {
  const { rows } = await db.query<{ state: SmsSendState; providerMessageId: string | null }>(
    `select state, provider_message_id as "providerMessageId"
     from sms_send_idempotency where tenant_id = $1 and idempotency_key = $2`,
    [tenantId, idempotencyKey],
  );
  return rows[0];
}

/** Inserts the `dispatching` row. False when a row for this key already exists. */
export async function claimSmsSend(
  db: Query,
  input: {
    readonly tenantId: string;
    readonly idempotencyKey: string;
    readonly phoneHmac: string;
    readonly provider: string;
    readonly at: Date;
  },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `insert into sms_send_idempotency
       (tenant_id, idempotency_key, phone_hmac, state, provider, created_at, updated_at)
     values ($1, $2, $3, 'dispatching', $4, $5, $5)
     on conflict (tenant_id, idempotency_key) do nothing`,
    [input.tenantId, input.idempotencyKey, input.phoneHmac, input.provider, input.at],
  );
  return (rowCount ?? 0) > 0;
}

export async function finishSmsSend(
  db: Query,
  input: {
    readonly tenantId: string;
    readonly idempotencyKey: string;
    readonly state: Exclude<SmsSendState, "dispatching">;
    readonly providerMessageId: string | null;
    readonly at: Date;
  },
): Promise<void> {
  await db.query(
    `update sms_send_idempotency
     set state = $3, provider_message_id = $4, updated_at = $5
     where tenant_id = $1 and idempotency_key = $2`,
    [input.tenantId, input.idempotencyKey, input.state, input.providerMessageId, input.at],
  );
}

/** Take phone locks before writing receipts, in the same order as dispatch. */
export async function recordSmsDeliveryStatus(
  db: Query,
  input: {
    readonly tenantId: string;
    readonly providerMessageId: string;
    readonly deliveryStatus: string;
    readonly unsubscribed: boolean;
    readonly at: Date;
  },
): Promise<void> {
  let recipients: string[] | null = null;
  if (input.unsubscribed) {
    const { rows } = await db.query<{ phoneHmac: string }>(
      `select distinct phone_hmac as "phoneHmac" from sms_send_idempotency
       where tenant_id=$1 and provider_message_id=$2 order by phone_hmac`,
      [input.tenantId, input.providerMessageId],
    );
    recipients = rows.map((row) => row.phoneHmac);
    for (const phoneHmac of recipients) {
      await upsertSmsSuppression(db, {
        tenantId: input.tenantId,
        phoneHmac,
        reason: "carrier_opt_out",
        source: "twilio_status",
        at: input.at,
      });
    }
  }
  await db.query(
    `update sms_send_idempotency
     set delivery_status = $3, updated_at = $4
     where tenant_id = $1 and provider_message_id = $2
       and ($5::text[] is null or phone_hmac = any($5))`,
    [input.tenantId, input.providerMessageId, input.deliveryStatus, input.at, recipients],
  );
}

/** The retention rule: no phone survives the SMS flow, not even encrypted. */
export async function clearOrderPhone(db: Query, tenantId: string, orderId: string): Promise<void> {
  await db.query(
    `update review_request_order
     set recipient_phone_enc = null, recipient_phone_enc_key_id = null
     where tenant_id = $1 and order_id = $2 and recipient_phone_enc is not null`,
    [tenantId, orderId],
  );
}

/** Drops the send records of redacted orders. Opt-out rows stay. */
export async function deleteSmsSendsForOrders(
  db: Query,
  tenantId: string,
  idempotencyKeys: readonly string[],
): Promise<void> {
  if (idempotencyKeys.length === 0) return;
  await db.query(
    "delete from sms_send_idempotency where tenant_id = $1 and idempotency_key = any($2::text[])",
    [tenantId, [...idempotencyKeys]],
  );
}

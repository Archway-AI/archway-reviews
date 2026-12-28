// SQL for ecosystem integration connectors, their durable delivery queue and log, and Shopify
// Flow action runs. Every statement also filters on tenant_id, in addition to FORCE ROW LEVEL
// SECURITY. Credential ciphertext leaves this module only through `getConnectorCredential` and
// the claim, which the delivery engine decrypts in memory for one send.
import {
  INTEGRATION_SNAPSHOT_LIMIT,
  type IntegrationDeliverySnapshotRow,
} from "../domain/delivery-snapshot.ts";
import {
  type IntegrationAction,
  type IntegrationKind,
  type IntegrationSettings,
  type PlannedIntegrationDelivery,
} from "../domain/ecosystem-integrations.ts";
import type { Db } from "./db.ts";
import { lockTenantLifecycle } from "./tenants.ts";

/** Public projection: never includes the credential ciphertext. */
export interface StoredIntegrationConnector {
  readonly id: string;
  readonly kind: IntegrationKind;
  readonly enabled: boolean;
  readonly settings: IntegrationSettings;
  /** The `$secretRef` pointer the credential came from, or null when set by hand in Studio. */
  readonly credentialSecretRef: string | null;
  readonly hasCredential: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface SealedCredential {
  readonly ciphertext: string;
  readonly keyId: string;
}

export type CredentialChange =
  | { readonly action: "keep" }
  | { readonly action: "clear" }
  | {
      readonly action: "replace";
      readonly sealed: SealedCredential;
      readonly secretRef: string | null;
    }
  | { readonly action: "set_ref_only"; readonly secretRef: string | null };

const CONNECTOR_FIELDS = `id, kind, enabled, settings_json as settings,
  credential_secret_ref as "credentialSecretRef",
  (credential_enc is not null) as "hasCredential",
  created_at as "createdAt", updated_at as "updatedAt"`;

export async function listConnectors(
  db: Db,
  tenantId: string,
): Promise<StoredIntegrationConnector[]> {
  const { rows } = await db.query<StoredIntegrationConnector>(
    `select ${CONNECTOR_FIELDS} from integration_connector
     where tenant_id = $1 order by kind`,
    [tenantId],
  );
  return rows;
}

export async function getConnector(
  db: Db,
  tenantId: string,
  kind: IntegrationKind,
): Promise<StoredIntegrationConnector | null> {
  const { rows } = await db.query<StoredIntegrationConnector>(
    `select ${CONNECTOR_FIELDS} from integration_connector where tenant_id = $1 and kind = $2`,
    [tenantId, kind],
  );
  return rows[0] ?? null;
}

export async function getConnectorCredential(
  db: Db,
  tenantId: string,
  kind: IntegrationKind,
): Promise<SealedCredential | null> {
  const { rows } = await db.query<{ ciphertext: string | null; keyId: string | null }>(
    `select credential_enc as ciphertext, credential_key_id as "keyId"
     from integration_connector where tenant_id = $1 and kind = $2`,
    [tenantId, kind],
  );
  const row = rows[0];
  return row?.ciphertext && row.keyId ? { ciphertext: row.ciphertext, keyId: row.keyId } : null;
}

/** Tests can intentionally target a disabled draft. Its state and credential must still match. */
export async function canTestConnector(
  db: Db,
  tenantId: string,
  generation: string,
  connector: StoredIntegrationConnector,
  sealed: SealedCredential,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `select 1 from integration_connector c
     join tenant t on t.id = c.tenant_id
     where c.tenant_id = $1 and c.id = $2 and t.lifecycle_generation = $3
       and t.uninstalled_at is null and t.redact_requested_at is null and t.redacted_at is null
       and c.enabled = $4 and c.settings_json = $5::jsonb
       and c.credential_enc = $6 and c.credential_key_id = $7`,
    [
      tenantId,
      connector.id,
      generation,
      connector.enabled,
      JSON.stringify(connector.settings),
      sealed.ciphertext,
      sealed.keyId,
    ],
  );
  return rowCount === 1;
}

/** Serializes connector writes per tenant, so a Studio save and a config apply never interleave. */
export async function lockTenantConnectors(db: Db, tenantId: string): Promise<void> {
  await db.query(
    "select pg_advisory_xact_lock(hashtextextended('integration_connector:' || $1, 0))",
    [tenantId],
  );
}

export async function upsertConnector(
  db: Db,
  tenantId: string,
  input: {
    readonly kind: IntegrationKind;
    readonly enabled: boolean;
    readonly settings: IntegrationSettings;
    readonly credential: CredentialChange;
  },
  now: Date,
): Promise<StoredIntegrationConnector> {
  const { credential } = input;
  const replace = credential.action === "replace";
  const touchesRef = replace || credential.action === "set_ref_only";
  const secretRef =
    credential.action === "replace" || credential.action === "set_ref_only"
      ? credential.secretRef
      : null;
  const { rows } = await db.query<StoredIntegrationConnector>(
    `insert into integration_connector as c
       (tenant_id, kind, enabled, settings_json, credential_secret_ref, credential_enc,
        credential_key_id, created_at, updated_at)
     values ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $8)
     on conflict (tenant_id, kind) do update set
       enabled = excluded.enabled,
       settings_json = excluded.settings_json,
       credential_secret_ref = case
         when $9 = 'clear' then null
         when $10 then excluded.credential_secret_ref
         else c.credential_secret_ref end,
       credential_enc = case
         when $9 = 'clear' then null
         when $9 = 'replace' then excluded.credential_enc
         else c.credential_enc end,
       credential_key_id = case
         when $9 = 'clear' then null
         when $9 = 'replace' then excluded.credential_key_id
         else c.credential_key_id end,
       updated_at = excluded.updated_at
     returning ${CONNECTOR_FIELDS}`,
    [
      tenantId,
      input.kind,
      input.enabled,
      JSON.stringify(input.settings),
      touchesRef ? secretRef : null,
      replace ? credential.sealed.ciphertext : null,
      replace ? credential.sealed.keyId : null,
      now,
      credential.action,
      touchesRef,
    ],
  );
  const row = rows[0];
  if (!row) throw new Error("integration connector upsert returned no row");
  return row;
}

/** Deletes the connector and, by cascade, its delivery log. */
export async function deleteConnector(
  db: Db,
  tenantId: string,
  kind: IntegrationKind,
): Promise<boolean> {
  const res = await db.query(
    "delete from integration_connector where tenant_id = $1 and kind = $2",
    [tenantId, kind],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * A tenant that may send: installed, not asked to redact, and with no host install that is
 * uninstalled. The same rule as `TENANT_ACTIVE` in ./webhooks-and-billing.ts.
 */
const TENANT_ACTIVE = `t.uninstalled_at is null and t.redact_requested_at is null
  and t.redacted_at is null
  and not exists (select 1 from host_install hi
    where hi.tenant_id = t.id and (hi.install_state <> 'installed' or hi.uninstalled_at is not null))`;

/**
 * Delivery `d` of tenant `t` may still go out: the tenant may send at the generation the row was
 * queued in, and the review or question it is about is neither erased nor scrubbed.
 */
const DELIVERY_LIVE = `${TENANT_ACTIVE}
  and d.lifecycle_generation = t.lifecycle_generation
  and (d.review_id is null or exists (select 1 from review r
    where r.tenant_id = d.tenant_id and r.id = d.review_id
      and r.state <> 'erased' and r.scrubbed_at is null))
  and (d.question_id is null or exists (select 1 from product_question q
    where q.tenant_id = d.tenant_id and q.id = d.question_id and q.state <> 'erased'))`;

/**
 * Locks the question an event is about, `for share`, while it is not erased. Call it after the
 * tenant lock, so the order is tenant, question, delivery, the order a question erasure takes.
 */
export async function lockQuestionForEvent(
  db: Db,
  tenantId: string,
  questionId: string,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `select 1 from product_question
     where tenant_id = $1 and id = $2 and state <> 'erased'
     for share`,
    [tenantId, questionId],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Queues planned deliveries. Idempotent per (connector, event id), so a replayed event never
 * sends twice. Each row records the tenant's lifecycle generation, read in the caller's
 * transaction: lock the tenant `for share` first, so the generation cannot move before commit.
 * Nothing is queued for an uninstalled or redacting tenant. `sealedEmail` is the AES-256-GCM
 * sealed address of a question asker; it is only stored on pending rows and the CHECK
 * constraint clears it from every finished row.
 */
export async function enqueueDeliveries(
  db: Db,
  tenantId: string,
  planned: readonly PlannedIntegrationDelivery[],
  now: Date,
  sealedEmail: SealedCredential | null = null,
): Promise<number> {
  let inserted = 0;
  for (const delivery of planned) {
    const res = await db.query(
      `insert into integration_delivery
         (tenant_id, connector_id, connector_kind, action, event_id, payload_json, review_id,
          question_id, subject_email_enc, subject_email_key_id, status, attempts,
          next_attempt_at, created_at, lifecycle_generation)
       select $1::uuid, $2::uuid, $3::text, $4::text, $5::text, $6::jsonb, $7::uuid, $8::uuid,
         $9::text, $10::text, 'pending', 0, $11::timestamptz, $11::timestamptz,
         t.lifecycle_generation
       from tenant t
       where t.id = $1::uuid and t.uninstalled_at is null and t.redact_requested_at is null
         and t.redacted_at is null
       on conflict (tenant_id, connector_id, event_id) do nothing`,
      [
        tenantId,
        delivery.connectorId,
        delivery.connectorKind,
        delivery.action,
        delivery.eventId,
        JSON.stringify(delivery.payload),
        delivery.reviewId,
        delivery.questionId,
        sealedEmail?.ciphertext ?? null,
        sealedEmail?.keyId ?? null,
        now,
      ],
    );
    inserted += res.rowCount ?? 0;
  }
  return inserted;
}

export interface ClaimedIntegrationDelivery {
  readonly id: string;
  readonly connectorId: string;
  readonly connectorKind: IntegrationKind;
  readonly connectorEnabled: boolean;
  readonly settings: IntegrationSettings;
  readonly credential: SealedCredential | null;
  readonly action: IntegrationAction;
  readonly eventId: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly reviewId: string | null;
  readonly questionId: string | null;
  readonly subjectEmail: SealedCredential | null;
  readonly attempts: number;
  readonly createdAt: Date;
  /** The fencing token: every outcome is recorded only under this exact lease. */
  readonly leaseUntil: Date;
}

/**
 * Claims up to `limit` due rows under a lease. Only a live row is claimed (`DELIVERY_LIVE`): a row
 * of an uninstalled, redacting or redacted tenant, or about an erased review or question, is
 * never claimed. A due row from another lifecycle generation was queued before an uninstall, so
 * up to `limit` of them are skipped and lose their sealed address. `for update skip locked` keeps
 * two workers off the same row.
 */
export async function claimDueDeliveries(
  db: Db,
  tenantId: string,
  now: Date,
  limit: number,
  leaseUntil: Date,
): Promise<ClaimedIntegrationDelivery[]> {
  await db.query(
    `with stale as (
       select d.id from integration_delivery d
       join tenant t on t.id = d.tenant_id
       where d.tenant_id = $1 and d.status = 'pending' and d.next_attempt_at <= $2
         and (d.lease_until is null or d.lease_until <= $2)
         and d.lifecycle_generation <> t.lifecycle_generation
       order by d.next_attempt_at, d.id
       limit $3
       for update of d skip locked
     )
     update integration_delivery d
     set status = 'skipped', last_error = 'tenant_lifecycle_changed', lease_until = null,
         subject_email_enc = null, subject_email_key_id = null
     from stale where d.tenant_id = $1 and d.id = stale.id`,
    [tenantId, now, limit],
  );
  const { rows } = await db.query<
    Omit<ClaimedIntegrationDelivery, "credential" | "subjectEmail"> & {
      readonly credentialEnc: string | null;
      readonly credentialKeyId: string | null;
      readonly subjectEmailEnc: string | null;
      readonly subjectEmailKeyId: string | null;
    }
  >(
    `with due as (
       select d.id from integration_delivery d
       join tenant t on t.id = d.tenant_id
       where d.tenant_id = $1 and d.status = 'pending' and d.next_attempt_at <= $2
         and (d.lease_until is null or d.lease_until <= $2)
         and ${DELIVERY_LIVE}
       order by d.next_attempt_at, d.id
       limit $3
       for update of d skip locked
     ), leased as (
       update integration_delivery d set lease_until = $4, next_attempt_at = $4
       from due where d.tenant_id = $1 and d.id = due.id
       returning d.*
     )
     select l.id, l.connector_id as "connectorId", l.connector_kind as "connectorKind",
       c.enabled as "connectorEnabled", c.settings_json as settings,
       c.credential_enc as "credentialEnc", c.credential_key_id as "credentialKeyId",
       l.action, l.event_id as "eventId", l.payload_json as payload,
       l.review_id as "reviewId", l.question_id as "questionId",
       l.subject_email_enc as "subjectEmailEnc", l.subject_email_key_id as "subjectEmailKeyId",
       l.attempts, l.created_at as "createdAt", l.lease_until as "leaseUntil"
     from leased l
     join integration_connector c on c.tenant_id = $1 and c.id = l.connector_id
     order by l.id`,
    [tenantId, now, limit, leaseUntil],
  );
  return rows.map(
    ({ credentialEnc, credentialKeyId, subjectEmailEnc, subjectEmailKeyId, ...row }) => ({
      ...row,
      credential:
        credentialEnc && credentialKeyId
          ? { ciphertext: credentialEnc, keyId: credentialKeyId }
          : null,
      subjectEmail:
        subjectEmailEnc && subjectEmailKeyId
          ? { ciphertext: subjectEmailEnc, keyId: subjectEmailKeyId }
          : null,
    }),
  );
}

/**
 * The last check before the HTTP leg, in a transaction of its own that commits before the send.
 * The tenant is locked `for share` and then the row `for update`, and the time is read after
 * both locks. The row may go out if it is live (`DELIVERY_LIVE`), still pending under the
 * unexpired claim lease `row.leaseUntil`, and its connector is still enabled with the settings
 * and credential the claim read. The lease then moves to the returned time, `sendWindowMs` past
 * the check, so a redaction or an erasure waits for the send. A refusal returns null and gives
 * the lease up: a row from another lifecycle generation is skipped, any other pending row is due
 * again at once for the next claim to settle.
 *
 * The review or question is read without a lock. An erasure locks it and then this row, so
 * locking them here in the other order could deadlock. The erasure rewrites this row in its own
 * transaction, and the row lock taken here waits for that.
 */
export async function confirmDeliverySend(
  db: Db,
  tenantId: string,
  row: Pick<ClaimedIntegrationDelivery, "id" | "leaseUntil" | "settings" | "credential">,
  now: () => Date,
  sendWindowMs: number,
): Promise<Date | null> {
  await db.query("select 1 from tenant where id = $1 for share", [tenantId]);
  await db.query("select 1 from integration_delivery where tenant_id = $1 and id = $2 for update", [
    tenantId,
    row.id,
  ]);
  const confirmedAt = now();
  const sendLeaseUntil = new Date(confirmedAt.getTime() + sendWindowMs);
  const { rowCount } = await db.query(
    `update integration_delivery d
     set lease_until = $5, next_attempt_at = greatest(d.next_attempt_at, $5)
     from tenant t
     where d.tenant_id = $1 and d.id = $2 and t.id = d.tenant_id
       and d.status = 'pending' and d.lease_until = $3 and d.lease_until > $4
       and ${DELIVERY_LIVE}
       and exists (select 1 from integration_connector c
         where c.tenant_id = d.tenant_id and c.id = d.connector_id and c.enabled
           and c.settings_json = $6::jsonb
           and c.credential_enc is not distinct from $7::text)`,
    [
      tenantId,
      row.id,
      row.leaseUntil,
      confirmedAt,
      sendLeaseUntil,
      JSON.stringify(row.settings),
      row.credential?.ciphertext ?? null,
    ],
  );
  if ((rowCount ?? 0) > 0) return sendLeaseUntil;
  await db.query(
    `update integration_delivery d
     set status = 'skipped', last_error = 'tenant_lifecycle_changed', next_attempt_at = $4,
         subject_email_enc = null, subject_email_key_id = null
     from tenant t
     where d.tenant_id = $1 and d.id = $2 and t.id = d.tenant_id
       and d.status = 'pending' and d.lease_until = $3
       and d.lifecycle_generation <> t.lifecycle_generation`,
    [tenantId, row.id, row.leaseUntil, confirmedAt],
  );
  await db.query(
    `update integration_delivery set next_attempt_at = $4
     where tenant_id = $1 and id = $2 and lease_until = $3 and status = 'pending'`,
    [tenantId, row.id, row.leaseUntil, confirmedAt],
  );
  await clearDeliveryLease(db, tenantId, row.id, row.leaseUntil);
  return null;
}

/** Gives up the lease `expectedLeaseUntil` on a row, whatever its status, and no other lease. */
export async function clearDeliveryLease(
  db: Db,
  tenantId: string,
  deliveryId: string,
  expectedLeaseUntil: Date,
): Promise<void> {
  await db.query(
    `update integration_delivery set lease_until = null
     where tenant_id = $1 and id = $2 and lease_until = $3`,
    [tenantId, deliveryId, expectedLeaseUntil],
  );
}

export type DeliveryOutcome =
  | { readonly status: "delivered"; readonly statusCode: number }
  | { readonly status: "skipped"; readonly reason: string }
  | {
      readonly status: "pending";
      readonly nextAttemptAt: Date;
      readonly statusCode: number | null;
      readonly error: string;
    }
  | { readonly status: "dead_letter"; readonly statusCode: number | null; readonly error: string };

/**
 * Records one attempt's outcome under the lease it ran under. Returns false when the row is no
 * longer pending under that lease (another worker reclaimed it, or an erasure or a redaction
 * stopped it), so nothing is double-counted; the lease is then given up, so an erasure waiting
 * on it can finish. The tenant is locked first, in the same order as `confirmDeliverySend`.
 * Every finished row loses its sealed address and its payload keeps only references.
 */
export async function recordOutcome(
  db: Db,
  tenantId: string,
  id: string,
  leaseUntil: Date,
  outcome: DeliveryOutcome,
  now: Date,
): Promise<boolean> {
  const attempted = outcome.status !== "skipped";
  const statusCode = outcome.status === "skipped" ? null : outcome.statusCode;
  const error =
    outcome.status === "skipped"
      ? outcome.reason
      : outcome.status === "delivered"
        ? null
        : outcome.error;
  const nextAttemptAt = outcome.status === "pending" ? outcome.nextAttemptAt : now;
  await db.query("select 1 from tenant where id = $1 for share", [tenantId]);
  const res = await db.query(
    `update integration_delivery
     set status = $4,
         attempts = attempts + $5::int,
         last_status_code = $6,
         last_error = $7,
         next_attempt_at = $8,
         lease_until = null,
         delivered_at = case when $4 = 'delivered' then $9 else delivered_at end,
         subject_email_enc = case when $4 = 'pending' then subject_email_enc else null end,
         subject_email_key_id = case when $4 = 'pending' then subject_email_key_id else null end
     where tenant_id = $1 and id = $2 and status = 'pending' and lease_until = $3`,
    [
      tenantId,
      id,
      leaseUntil,
      outcome.status,
      attempted ? 1 : 0,
      statusCode,
      error,
      nextAttemptAt,
      now,
    ],
  );
  if ((res.rowCount ?? 0) === 1) return true;
  await clearDeliveryLease(db, tenantId, id, leaseUntil);
  return false;
}

export interface IntegrationDeliveryLogRow extends IntegrationDeliverySnapshotRow {
  readonly id: string;
  readonly eventId: string;
  readonly lastError: string | null;
  readonly reviewId: string | null;
  readonly questionId: string | null;
}

const DELIVERY_FACTS = `d.connector_kind as "connectorKind", d.action, d.status, d.attempts,
  d.last_status_code as "lastStatusCode", d.created_at as "createdAt", d.delivered_at as "deliveredAt",
  case when d.status = 'pending' and d.attempts > 0 and d.lease_until is null
    then d.next_attempt_at end as "retryAt"`;

export async function listDeliveries(
  db: Db,
  tenantId: string,
  options: { readonly kind: IntegrationKind | null; readonly limit: number },
): Promise<IntegrationDeliveryLogRow[]> {
  const { rows } = await db.query<IntegrationDeliveryLogRow>(
    `select id, event_id as "eventId", last_error as "lastError",
       review_id as "reviewId", question_id as "questionId", ${DELIVERY_FACTS}
     from integration_delivery d
     where tenant_id = $1 and ($2::text is null or connector_kind = $2)
     order by created_at desc, id desc
     limit $3`,
    [tenantId, options.kind, options.limit],
  );
  return rows;
}

/** No tenant row means inactive. A null delivery on an active tenant means an empty selection. */
export async function recentDeliveryFacts(
  db: Db,
  tenantId: string,
  kind: IntegrationKind | null,
): Promise<IntegrationDeliverySnapshotRow[] | null> {
  const { rows } = await db.query<IntegrationDeliverySnapshotRow | { status: null }>(
    `select ${DELIVERY_FACTS}
     from tenant t
     left join lateral (
       select id, connector_kind, action, status, attempts, last_status_code, created_at,
              delivered_at, lease_until, next_attempt_at
       from integration_delivery
       where tenant_id = t.id and ($2::text is null or connector_kind = $2)
       order by created_at desc, id desc
       limit $3
     ) d on true
     where t.id = $1 and ${TENANT_ACTIVE}
     order by d.created_at desc, d.id desc`,
    [tenantId, kind, INTEGRATION_SNAPSHOT_LIMIT + 1],
  );
  if (!rows.length) return null;
  return rows.filter((row): row is IntegrationDeliverySnapshotRow => row.status !== null);
}

/**
 * GDPR erasure: every row about an erased review or question keeps only its id and status.
 * A pending row stops (`skipped`, `erased`), its sealed address and payload are wiped, and a
 * finished row loses its payload too. Runs in the erasure's own transaction.
 *
 * An unexpired lease stays: a send may still be in flight, and `finalizeErasure` waits for it
 * (`hasLeasedIntegrationDeliveryForReview`). The dispatcher gives the lease up when it records.
 */
export async function scrubDeliveriesForErasure(
  db: Db,
  tenantId: string,
  subjects: { readonly reviewIds?: readonly string[]; readonly questionIds?: readonly string[] },
  now: Date,
): Promise<number> {
  const reviewIds = subjects.reviewIds ?? [];
  const questionIds = subjects.questionIds ?? [];
  if (reviewIds.length === 0 && questionIds.length === 0) return 0;
  const res = await db.query(
    `update integration_delivery
     set status = case when status = 'pending' then 'skipped' else status end,
         last_error = case when status = 'pending' then 'erased' else last_error end,
         next_attempt_at = case when status = 'pending' then $4 else next_attempt_at end,
         lease_until = case when lease_until > $4 then lease_until end,
         payload_json = '{}'::jsonb,
         subject_email_enc = null,
         subject_email_key_id = null
     where tenant_id = $1
       and (review_id = any($2::uuid[]) or question_id = any($3::uuid[]))`,
    [tenantId, reviewIds, questionIds, now],
  );
  return res.rowCount ?? 0;
}

/**
 * Stops a tenant's queued sends on `app/uninstalled` and `shop/redact`: every pending row that
 * no dispatcher holds is skipped with `reason` and loses its sealed address. A held row is left
 * to its dispatcher, whose last check before the send refuses an inactive tenant.
 */
export async function stopTenantIntegrationDeliveries(
  db: Db,
  tenantId: string,
  now: Date,
  reason: "tenant_uninstalled" | "tenant_redacted",
): Promise<number> {
  const res = await db.query(
    `update integration_delivery
     set status = 'skipped', last_error = $3, next_attempt_at = $2, lease_until = null,
         subject_email_enc = null, subject_email_key_id = null
     where tenant_id = $1 and status = 'pending' and (lease_until is null or lease_until <= $2)`,
    [tenantId, now, reason],
  );
  return res.rowCount ?? 0;
}

/** True while a dispatcher holds an unexpired lease on any of the tenant's deliveries. */
export async function hasLeasedIntegrationDelivery(
  db: Db,
  tenantId: string,
  now: Date,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `select 1 from integration_delivery
     where tenant_id = $1 and lease_until is not null and lease_until > $2
     limit 1`,
    [tenantId, now],
  );
  return (rowCount ?? 0) > 0;
}

/** True while a dispatcher holds an unexpired lease on a delivery about `reviewId`. */
export async function hasLeasedIntegrationDeliveryForReview(
  db: Db,
  tenantId: string,
  reviewId: string,
  now: Date,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `select 1 from integration_delivery
     where tenant_id = $1 and review_id = $2 and lease_until is not null and lease_until > $3
     limit 1`,
    [tenantId, reviewId, now],
  );
  return (rowCount ?? 0) > 0;
}

/** `shop/redact`: drops every connector (cascading its log) and every Flow action run. */
export async function deleteTenantIntegrations(db: Db, tenantId: string): Promise<void> {
  await db.query("delete from integration_delivery where tenant_id = $1", [tenantId]);
  await db.query("delete from integration_connector where tenant_id = $1", [tenantId]);
  await db.query("delete from shopify_flow_action_run where tenant_id = $1", [tenantId]);
}

// ---------------------------------------------------------------------------------------------
// Shopify Flow action runs
// ---------------------------------------------------------------------------------------------

export type FlowActionHandle =
  "send-review-request" | "issue-review-incentive" | "refresh-ai-summary";
export type FlowActionRunStatus = "running" | "completed" | "accepted" | "rejected";
export type FinishedFlowActionRunStatus = Exclude<FlowActionRunStatus, "running">;

/** A `running` claim older than this is treated as a crashed run and may be claimed again. */
export const FLOW_ACTION_RUN_STALE_MS = 5 * 60_000;

export interface FlowActionRun {
  readonly actionRunId: string;
  readonly handle: FlowActionHandle;
  readonly status: FlowActionRunStatus;
  readonly result: Readonly<Record<string, unknown>>;
  readonly createdAt: Date;
}

const RUN_FIELDS = `action_run_id as "actionRunId", handle, status, result_json as result,
  created_at as "createdAt"`;

/**
 * What a claim came to. `claimed`: run the action, then finish or release the run under
 * `claimedAt`. `replay`: the stored run, which may still be `running`. `tenant_inactive`: the
 * tenant is uninstalled or redacting, so nothing runs.
 */
export type FlowActionClaim =
  | { readonly kind: "claimed"; readonly claimedAt: Date }
  | { readonly kind: "replay"; readonly run: FlowActionRun }
  | { readonly kind: "tenant_inactive" };

/**
 * Claims a Flow action run id with the tenant lifecycle locked `for share`. The run is claimed
 * when it is new, or when its `running` claim is older than `FLOW_ACTION_RUN_STALE_MS`; a reclaim
 * moves `created_at` to `now`, so the stale claimer's `claimedAt` no longer matches.
 */
export async function claimFlowActionRun(
  db: Db,
  tenantId: string,
  actionRunId: string,
  handle: FlowActionHandle,
  now: Date,
): Promise<FlowActionClaim> {
  if ((await lockTenantLifecycle(db, tenantId)) !== "active") return { kind: "tenant_inactive" };
  const claimed = { kind: "claimed", claimedAt: now } as const;
  const insert = () =>
    db.query(
      `insert into shopify_flow_action_run (tenant_id, action_run_id, handle, status, created_at)
       values ($1, $2, $3, 'running', $4)
       on conflict (tenant_id, action_run_id) do nothing`,
      [tenantId, actionRunId, handle, now],
    );
  if (((await insert()).rowCount ?? 0) === 1) return claimed;
  // A run that crashed before it finished would otherwise replay as in progress forever.
  const reclaimed = await db.query(
    `update shopify_flow_action_run set created_at = $4
     where tenant_id = $1 and action_run_id = $2 and handle = $3 and status = 'running'
       and created_at < $4::timestamptz - make_interval(secs => $5::double precision / 1000)`,
    [tenantId, actionRunId, handle, now, FLOW_ACTION_RUN_STALE_MS],
  );
  if ((reclaimed.rowCount ?? 0) === 1) return claimed;
  const { rows } = await db.query<FlowActionRun>(
    `select ${RUN_FIELDS} from shopify_flow_action_run
     where tenant_id = $1 and action_run_id = $2`,
    [tenantId, actionRunId],
  );
  const run = rows[0];
  if (run) return { kind: "replay", run };
  // The claim was released between the insert and the read.
  if (((await insert()).rowCount ?? 0) === 1) return claimed;
  throw new Error("Flow action run claim lost twice");
}

/**
 * Stores the result of the claim made at `claimedAt`. A claim that went stale and was reclaimed
 * no longer matches, so it can never overwrite the newer run. Returns false then.
 */
export async function finishFlowActionRun(
  db: Db,
  tenantId: string,
  actionRunId: string,
  claimedAt: Date,
  status: FinishedFlowActionRunStatus,
  result: Readonly<Record<string, unknown>>,
): Promise<boolean> {
  const res = await db.query(
    `update shopify_flow_action_run set status = $4, result_json = $5::jsonb
     where tenant_id = $1 and action_run_id = $2 and status = 'running' and created_at = $3`,
    [tenantId, actionRunId, claimedAt, status, JSON.stringify(result)],
  );
  return (res.rowCount ?? 0) === 1;
}

/**
 * Drops the claim made at `claimedAt` after an unexpected error, so Flow's retry runs the action
 * again. A reclaimed or finished run is left alone. Returns false then.
 */
export async function releaseFlowActionRun(
  db: Db,
  tenantId: string,
  actionRunId: string,
  claimedAt: Date,
): Promise<boolean> {
  const res = await db.query(
    `delete from shopify_flow_action_run
     where tenant_id = $1 and action_run_id = $2 and status = 'running' and created_at = $3`,
    [tenantId, actionRunId, claimedAt],
  );
  return (res.rowCount ?? 0) === 1;
}

export async function listFlowActionRuns(
  db: Db,
  tenantId: string,
  limit: number,
): Promise<FlowActionRun[]> {
  const { rows } = await db.query<FlowActionRun>(
    `select ${RUN_FIELDS} from shopify_flow_action_run
     where tenant_id = $1 order by created_at desc, action_run_id desc limit $2`,
    [tenantId, limit],
  );
  return rows;
}

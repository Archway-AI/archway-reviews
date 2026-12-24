// SQL for ecosystem integration connectors, their durable delivery queue and log, and Shopify
// Flow action runs. Every statement also filters on tenant_id, in addition to FORCE ROW LEVEL
// SECURITY. Credential ciphertext leaves this module only through `getConnectorCredential` and
// the claim, which the delivery engine decrypts in memory for one send.
import type {
  IntegrationAction,
  IntegrationDeliveryStatus,
  IntegrationKind,
  IntegrationSettings,
  PlannedIntegrationDelivery,
} from "../domain/ecosystem-integrations.ts";
import type { Db } from "./db.ts";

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
 * Queues planned deliveries. Idempotent per (connector, event id), so a replayed event never
 * sends twice. `sealedEmail` is the AES-256-GCM sealed address of a question asker; it is only
 * stored on pending rows and the CHECK constraint clears it from every finished row.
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
          next_attempt_at, created_at)
       values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, 'pending', 0, $11, $11)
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
 * Claims up to `limit` due rows under a lease. A row of an uninstalled, redacting or redacted
 * tenant is never claimed. `for update skip locked` keeps two workers off the same row.
 */
export async function claimDueDeliveries(
  db: Db,
  tenantId: string,
  now: Date,
  limit: number,
  leaseUntil: Date,
): Promise<ClaimedIntegrationDelivery[]> {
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
         and t.uninstalled_at is null and t.redact_requested_at is null
         and t.redacted_at is null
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
 * Records one attempt's outcome under the claim's lease. Returns false when the lease was lost
 * (another worker reclaimed the row, or an erasure scrubbed it), so nothing is double-counted.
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
  return (res.rowCount ?? 0) === 1;
}

export interface IntegrationDeliveryLogRow {
  readonly id: string;
  readonly connectorKind: IntegrationKind;
  readonly action: IntegrationAction;
  readonly eventId: string;
  readonly status: IntegrationDeliveryStatus;
  readonly attempts: number;
  readonly lastStatusCode: number | null;
  readonly lastError: string | null;
  readonly reviewId: string | null;
  readonly questionId: string | null;
  readonly createdAt: Date;
  readonly deliveredAt: Date | null;
}

export async function listDeliveries(
  db: Db,
  tenantId: string,
  options: { readonly kind: IntegrationKind | null; readonly limit: number },
): Promise<IntegrationDeliveryLogRow[]> {
  const { rows } = await db.query<IntegrationDeliveryLogRow>(
    `select id, connector_kind as "connectorKind", action, event_id as "eventId", status,
       attempts, last_status_code as "lastStatusCode", last_error as "lastError",
       review_id as "reviewId", question_id as "questionId", created_at as "createdAt",
       delivered_at as "deliveredAt"
     from integration_delivery
     where tenant_id = $1 and ($2::text is null or connector_kind = $2)
     order by created_at desc, id desc
     limit $3`,
    [tenantId, options.kind, options.limit],
  );
  return rows;
}

/**
 * GDPR erasure: every row about an erased review or question keeps only its id and status.
 * A pending row stops (`skipped`, `erased`), its sealed address and payload are wiped, and a
 * finished row loses its payload too. Runs in the erasure's own transaction.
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
         lease_until = null,
         payload_json = '{}'::jsonb,
         subject_email_enc = null,
         subject_email_key_id = null
     where tenant_id = $1
       and (review_id = any($2::uuid[]) or question_id = any($3::uuid[]))`,
    [tenantId, reviewIds, questionIds, now],
  );
  return res.rowCount ?? 0;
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
 * Claims a Flow action run id. Returns null when the run is new, or when a `running` claim is older
 * than `FLOW_ACTION_RUN_STALE_MS`; the caller then runs the action and calls `finishFlowActionRun`.
 * Otherwise returns the stored run, which may still be `running`.
 */
export async function claimFlowActionRun(
  db: Db,
  tenantId: string,
  actionRunId: string,
  handle: FlowActionHandle,
  now: Date,
): Promise<FlowActionRun | null> {
  const inserted = await db.query(
    `insert into shopify_flow_action_run (tenant_id, action_run_id, handle, status, created_at)
     values ($1, $2, $3, 'running', $4)
     on conflict (tenant_id, action_run_id) do nothing`,
    [tenantId, actionRunId, handle, now],
  );
  if ((inserted.rowCount ?? 0) === 1) return null;
  // A run that crashed before it finished would otherwise replay as in progress forever.
  const reclaimed = await db.query(
    `update shopify_flow_action_run set created_at = $4
     where tenant_id = $1 and action_run_id = $2 and handle = $3 and status = 'running'
       and created_at < $4::timestamptz - make_interval(secs => $5::double precision / 1000)`,
    [tenantId, actionRunId, handle, now, FLOW_ACTION_RUN_STALE_MS],
  );
  if ((reclaimed.rowCount ?? 0) === 1) return null;
  const { rows } = await db.query<FlowActionRun>(
    `select ${RUN_FIELDS} from shopify_flow_action_run
     where tenant_id = $1 and action_run_id = $2`,
    [tenantId, actionRunId],
  );
  return rows[0] ?? null;
}

export async function finishFlowActionRun(
  db: Db,
  tenantId: string,
  actionRunId: string,
  status: FinishedFlowActionRunStatus,
  result: Readonly<Record<string, unknown>>,
): Promise<void> {
  await db.query(
    `update shopify_flow_action_run set status = $3, result_json = $4::jsonb
     where tenant_id = $1 and action_run_id = $2`,
    [tenantId, actionRunId, status, JSON.stringify(result)],
  );
}

/** Drops a claim after an unexpected error, so Flow's retry runs the action again. */
export async function releaseFlowActionRun(
  db: Db,
  tenantId: string,
  actionRunId: string,
): Promise<void> {
  await db.query(
    "delete from shopify_flow_action_run where tenant_id = $1 and action_run_id = $2",
    [tenantId, actionRunId],
  );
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

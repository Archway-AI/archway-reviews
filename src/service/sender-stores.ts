import {
  ActiveDispatchInFlightError,
  type FeedbackDedupeRecord,
  type FeedbackDedupeStore,
  type FeedbackResult,
  type SendEmailResult,
  type SendIdempotencyRecord,
  type SendIdempotencyStore,
} from "@archwayai/sender-port";
import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError, tenantInactiveError } from "../domain/errors.ts";
import { REQUEST_STEPS } from "../domain/request.ts";
import { isUuid } from "../domain/uuid.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { lockTenantRedactionGateShared, lockTenantState } from "../store/tenants.ts";

export class ReplyDispatchRemovedError extends Error {}
export class InvitationDispatchRemovedError extends Error {}

function parseScopedWorkspaceId(scopedKey: string): string {
  const sep = scopedKey.indexOf(":");
  if (sep <= 0) throw new Error("Invalid send idempotency key");
  let workspaceId: string;
  try {
    workspaceId = decodeURIComponent(scopedKey.slice(0, sep));
  } catch {
    throw new Error("Invalid send idempotency key");
  }
  if (!isUuid(workspaceId)) {
    throw new Error("Send idempotency store requires a UUID workspaceId");
  }
  return workspaceId;
}

function parseFeedbackWorkspaceId(dedupeKey: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(dedupeKey);
  } catch {
    throw new Error("Invalid feedback dedupe key");
  }
  if (!Array.isArray(parsed) || typeof parsed[0] !== "string" || !isUuid(parsed[0])) {
    throw new Error("Feedback dedupe store requires a UUID workspaceId");
  }
  return parsed[0];
}

/**
 * Locks the tenant row before any sender row, the order shop/redact uses. False once shop/redact
 * has begun: it erases these rows, so a later write would bring one back. An uninstall keeps them.
 */
async function lockUnredactedTenant(db: Db, tenantId: string): Promise<boolean> {
  const state = await lockTenantState(db, tenantId);
  return state !== undefined && state !== "redacting";
}

// Final erasure locks the review before deleting replies and their dispatch records.
async function lockReplyForSend(db: Db, tenantId: string, scopedKey: string): Promise<boolean> {
  const key = scopedKey.slice(scopedKey.indexOf(":") + 1);
  if (!key.startsWith("reply:")) return true;
  const parts = key.split(":");
  const [, replyId, reviewId] = parts;
  if (parts.length !== 3 || !replyId || !reviewId || !isUuid(replyId) || !isUuid(reviewId)) {
    return false;
  }
  const result = await db.query(
    `select 1 from review
     where tenant_id=$1 and id=$3 and state <> 'erased'
       and id=(select review_id from reply where tenant_id=$1 and id=$2 and emailed)
     for share`,
    [tenantId, replyId, reviewId],
  );
  return result.rowCount === 1;
}

function toUnknownRecord(current: SendIdempotencyRecord): SendIdempotencyRecord {
  const recipientEmailHmac =
    current.recipientEmailHmac ?? current.eventTemplate?.recipientEmailHmac;
  return {
    state: "unknown",
    workspaceId: current.workspaceId,
    deliveryId: current.deliveryId,
    provider: current.provider,
    occurredAtMs: current.occurredAtMs,
    countsForDeliverability: current.countsForDeliverability,
    ...(recipientEmailHmac !== undefined ? { recipientEmailHmac } : {}),
    result: {
      ok: false,
      deliveryId: current.deliveryId,
      provider: current.provider,
      status: "unknown",
    },
    sentRecorded: true,
    eventPublished: true,
    ...(current.eventTemplate !== undefined ? { eventTemplate: current.eventTemplate } : {}),
  };
}

// New claims and preflight refusals both carry recipient data. Take the
// shared redaction gate after the tenant lock, then check the exact request
// in a fresh snapshot. A concurrent scrub must see and remove our insert.
async function insertInvitation(
  db: Db,
  tenantId: string,
  scopedKey: string,
  record: SendIdempotencyRecord,
  now: Date,
): Promise<"inserted" | "conflict" | "removed"> {
  const requestId = scopedKey.split(":")[2];
  if (!requestId || !isUuid(requestId) || record.workspaceId !== tenantId) return "removed";
  await lockTenantRedactionGateShared(db, tenantId);
  const { rows } = await db.query<{ identified: boolean; inserted: boolean }>(
    `with identified as materialized (
       select tenant_id from request
       where tenant_id = $1 and id = $5 and email_hmac is not null and email_key_id is not null
         and tenant_id::text || ':reviews:' || id::text || ':' || step::text = $2
       for share
     ), inserted as (
       insert into mail_send_idempotency (tenant_id, scoped_key, record, updated_at)
       select tenant_id, $2, $3::jsonb, $4 from identified
       on conflict (tenant_id, scoped_key) do nothing returning 1
     )
     select exists(select from identified) as identified, exists(select from inserted) as inserted`,
    [tenantId, scopedKey, JSON.stringify(record), now, requestId],
  );
  if (!rows[0]?.identified) return "removed";
  return rows[0].inserted ? "inserted" : "conflict";
}

/**
 * Durable PostgreSQL 18 FORCE RLS send-idempotency store for `@archwayai/sender-port`.
 * Uses atomic `INSERT ... ON CONFLICT DO NOTHING` before dispatch so concurrent workers across
 * replicas can never invoke a live mail provider twice for the same logical key.
 */
export function createPgSendIdempotencyStore(pool: pg.Pool, clock: Clock): SendIdempotencyStore {
  const inFlight = new Map<string, Promise<SendEmailResult>>();

  async function readRecord(
    tenantId: string,
    scopedKey: string,
  ): Promise<SendIdempotencyRecord | null> {
    return withTenantTransaction(pool, tenantId, async (db) => {
      // Product evidence belongs only to the stored receipt. A retry can
      // resume pending sender work or return the result directly to a caller.
      const { rows } = await db.query<{ record: SendIdempotencyRecord }>(
        `select record #- '{result,invitationProductIds}' as record
         from mail_send_idempotency
         where tenant_id = $1 and scoped_key = $2`,
        [tenantId, scopedKey],
      );
      return rows[0]?.record ?? null;
    });
  }

  return {
    runOnce(scopedKey, run) {
      const active = inFlight.get(scopedKey);
      if (active) return active;

      const op = (async () => {
        const tenantId = parseScopedWorkspaceId(scopedKey);
        const cached = await readRecord(tenantId, scopedKey);
        if (cached) {
          if (cached.state === "completed" && cached.sentRecorded && cached.eventPublished) {
            return cached.result;
          }
          if (cached.state === "unknown") {
            return cached.result;
          }
        }

        const invitation =
          scopedKey.startsWith(`${tenantId}:reviews:`) &&
          REQUEST_STEPS.some((step) => scopedKey.endsWith(`:${step}`));
        let claim: SendIdempotencyRecord | null = null;
        // A pending event can resume in a new worker. Both that worker and
        // the sender must still own the delivery whose flags they advance.
        async function markCompleted(field: "sentRecorded" | "eventPublished") {
          const observed = claim ?? (cached?.state === "completed" ? cached : null);
          let identity = null;
          if (invitation) {
            if (observed?.workspaceId !== tenantId || !observed.deliveryId || !observed.provider)
              return;
            identity = {
              workspaceId: tenantId,
              provider: observed.provider,
              deliveryId: observed.deliveryId,
            };
          }
          const updated =
            field === "sentRecorded"
              ? "jsonb_set(record, '{sentRecorded}', 'true'::jsonb, true)"
              : `(record - 'pendingEvent') || '{"eventPublished":true}'::jsonb`;
          await withTenantTransaction(pool, tenantId, async (db) => {
            if (!(await lockUnredactedTenant(db, tenantId))) return;
            await db.query(
              `update mail_send_idempotency set record = ${updated}, updated_at = $3
               where tenant_id = $1 and scoped_key = $2 and record->>'state' = 'completed'
                 and ($4::jsonb is null or record @> $4::jsonb)`,
              [tenantId, scopedKey, clock.now(), identity],
            );
          });
        }
        return run({
          existing: cached,
          async markDispatchStarted({
            workspaceId,
            deliveryId,
            provider,
            occurredAtMs,
            countsForDeliverability,
            eventTemplate,
          }) {
            const record: SendIdempotencyRecord = {
              state: "dispatching",
              workspaceId,
              deliveryId,
              provider,
              occurredAtMs,
              countsForDeliverability,
              ...(eventTemplate.recipientEmailHmac !== undefined
                ? { recipientEmailHmac: eventTemplate.recipientEmailHmac }
                : {}),
              result: {
                ok: false,
                deliveryId,
                provider,
                status: "unknown",
              },
              sentRecorded: true,
              eventPublished: true,
              eventTemplate,
            };
            const claimed = await withTenantTransaction(pool, tenantId, async (db) => {
              if (!(await lockUnredactedTenant(db, tenantId))) throw tenantInactiveError();
              if (invitation) {
                const outcome = await insertInvitation(
                  db,
                  tenantId,
                  scopedKey,
                  record,
                  clock.now(),
                );
                if (outcome === "removed") throw new InvitationDispatchRemovedError();
                return outcome === "inserted";
              }
              if (!(await lockReplyForSend(db, tenantId, scopedKey)))
                throw new ReviewError("not_found");
              const { rowCount } = await db.query(
                `insert into mail_send_idempotency (tenant_id, scoped_key, record, updated_at)
                 values ($1, $2, $3::jsonb, $4)
                 on conflict (tenant_id, scoped_key) do nothing`,
                [tenantId, scopedKey, JSON.stringify(record), clock.now()],
              );
              return (rowCount ?? 0) > 0;
            });
            if (!claimed) {
              throw new ActiveDispatchInFlightError(scopedKey);
            }
            if (invitation) claim = record;
          },
          async markDispatchUnknown() {
            await withTenantTransaction(pool, tenantId, async (db) => {
              if (!(await lockUnredactedTenant(db, tenantId))) return;
              const { rows } = await db.query<{ record: SendIdempotencyRecord }>(
                `select record
                 from mail_send_idempotency
                 where tenant_id = $1 and scoped_key = $2
                 for update`,
                [tenantId, scopedKey],
              );
              const current = rows[0]?.record;
              if (!current || current.state !== "dispatching") return;
              if (invitation) {
                const observed = claim ?? cached;
                if (
                  observed?.state !== "dispatching" ||
                  observed.workspaceId !== tenantId ||
                  current.workspaceId !== tenantId ||
                  current.deliveryId !== observed.deliveryId ||
                  current.provider !== observed.provider
                )
                  return;
              }
              await db.query(
                `update mail_send_idempotency
                 set record = $3::jsonb, updated_at = $4
                 where tenant_id = $1 and scoped_key = $2`,
                [tenantId, scopedKey, JSON.stringify(toUnknownRecord(current)), clock.now()],
              );
            });
          },
          async recordResult(result, options) {
            await withTenantTransaction(pool, tenantId, async (db) => {
              if (!(await lockUnredactedTenant(db, tenantId))) return;
              let existing = claim ?? undefined;
              if (!invitation) {
                const { rows } = await db.query<{ record: SendIdempotencyRecord }>(
                  `select record
                   from mail_send_idempotency
                   where tenant_id = $1 and scoped_key = $2
                   for update`,
                  [tenantId, scopedKey],
                );
                existing = rows[0]?.record;
              }
              const workspaceId = options?.workspaceId ?? existing?.workspaceId ?? tenantId;
              // An accepted reply always had a dispatch. Customer redaction can
              // remove it before erasing the review itself. Never recreate it.
              if (!existing && result.ok && scopedKey.startsWith(`${tenantId}:reply:`)) {
                throw new ReplyDispatchRemovedError();
              }
              // An existing dispatch is locked through commit. Final erasure must
              // delete that row, so an import holding the review need not block
              // recording acceptance. Only a new row needs the parent lock.
              if (!existing && !(await lockReplyForSend(db, tenantId, scopedKey))) return;
              const occurredAtMs =
                options?.occurredAtMs ?? existing?.occurredAtMs ?? clock.now().getTime();
              const countsForDeliverability =
                options?.countsForDeliverability ?? existing?.countsForDeliverability ?? false;
              const recipientEmailHmac =
                options?.recipientEmailHmac ??
                existing?.recipientEmailHmac ??
                existing?.eventTemplate?.recipientEmailHmac;
              const record: SendIdempotencyRecord = {
                state: "completed",
                workspaceId,
                deliveryId: result.deliveryId,
                provider: result.provider,
                occurredAtMs,
                countsForDeliverability,
                ...(recipientEmailHmac !== undefined ? { recipientEmailHmac } : {}),
                result,
                sentRecorded: options?.sentRecorded ?? true,
                eventPublished: options?.eventPublished ?? true,
                ...(options?.pendingEvent !== undefined
                  ? { pendingEvent: options.pendingEvent }
                  : {}),
              };
              if (invitation) {
                if (!claim) {
                  if (!cached && !result.ok)
                    await insertInvitation(db, tenantId, scopedKey, record, clock.now());
                  return;
                }
                if (
                  workspaceId !== tenantId ||
                  result.deliveryId !== claim.deliveryId ||
                  result.provider !== claim.provider
                )
                  return;
                // A second worker can mark a pending delivery unknown. Only
                // its owner can resolve it. Never recreate an erased receipt.
                await db.query(
                  `update mail_send_idempotency set record = $3::jsonb, updated_at = $4
                   where tenant_id = $1 and scoped_key = $2
                     and record->>'state' in ('dispatching','unknown')
                     and record->'workspaceId' = $3::jsonb->'workspaceId'
                     and record->'deliveryId' = $3::jsonb->'deliveryId'
                     and record->'provider' = $3::jsonb->'provider'`,
                  [tenantId, scopedKey, JSON.stringify(record), clock.now()],
                );
                return;
              }
              await db.query(
                `insert into mail_send_idempotency (tenant_id, scoped_key, record, updated_at)
                 values ($1, $2, $3::jsonb, $4)
                 on conflict (tenant_id, scoped_key) do update set
                   record = excluded.record, updated_at = excluded.updated_at`,
                [tenantId, scopedKey, JSON.stringify(record), clock.now()],
              );
            });
          },
          markSentRecorded: () => markCompleted("sentRecorded"),
          markEventPublished: () => markCompleted("eventPublished"),
        });
      })().finally(() => {
        inFlight.delete(scopedKey);
      });

      inFlight.set(scopedKey, op);
      return op;
    },
  };
}

/**
 * The shared sender also throws when our own record of an accepted email fails to save, and a
 * caller would then send that email again. It gives `recordResult` the accepted result before
 * anything can fail, so `send` answers with it. The result is kept by the error, because calls that
 * wait for the same send all get that error.
 */
export function keepAcceptedSends(inner: SendIdempotencyStore): {
  readonly store: SendIdempotencyStore;
  send(dispatch: () => Promise<SendEmailResult>): Promise<SendEmailResult>;
} {
  const acceptedBefore = new WeakMap<object, SendEmailResult>();
  return {
    store: {
      runOnce: (scopedKey, run) =>
        inner.runOnce(scopedKey, async (ctx) => {
          let accepted = ctx.existing?.result.ok ? ctx.existing.result : undefined;
          try {
            return await run({
              ...ctx,
              recordResult(result, options) {
                if (result.ok) accepted = result;
                return ctx.recordResult(result, options);
              },
            });
          } catch (error) {
            // A deliberately removed receipt cannot authorize publication.
            if (
              accepted &&
              error instanceof Error &&
              !(error instanceof ReplyDispatchRemovedError)
            ) {
              acceptedBefore.set(error, accepted);
            }
            throw error;
          }
        }),
    },
    async send(dispatch) {
      try {
        return await dispatch();
      } catch (error) {
        const accepted = error instanceof Error ? acceptedBefore.get(error) : undefined;
        if (!accepted) throw error;
        console.error(
          "An accepted email could not be recorded",
          (error as { code?: unknown }).code,
        );
        return accepted;
      }
    },
  };
}

const DEFAULT_FEEDBACK_LEASE_MS = 30_000;

type StoredFeedbackRow =
  | {
      readonly state: "processing";
      readonly leaseExpiresAtMs: number;
    }
  | {
      readonly state: "completed";
      readonly result: FeedbackResult;
      readonly eventPublished: boolean;
      readonly publishLeaseExpiresAtMs?: number;
    };

type FeedbackClaimOutcome =
  | { readonly action: "cached"; readonly result: FeedbackResult }
  | { readonly action: "in_flight" }
  | { readonly action: "run"; readonly existing: FeedbackDedupeRecord | null };

/**
 * Durable PostgreSQL 18 FORCE RLS feedback deduplication store for `@archwayai/sender-port`.
 * Acquires a database-backed lease before executing the callback so independent workers across
 * replicas never process the same webhook event or publish its canonical event twice.
 */
export function createPgFeedbackDedupeStore(
  pool: pg.Pool,
  clock: Clock,
  leaseMs = DEFAULT_FEEDBACK_LEASE_MS,
): FeedbackDedupeStore {
  const inFlight = new Map<string, Promise<FeedbackResult>>();

  return {
    runOnce(dedupeKey, run) {
      const active = inFlight.get(dedupeKey);
      if (active) return active;

      const op = (async () => {
        const tenantId = parseFeedbackWorkspaceId(dedupeKey);
        const now = clock.now();
        const nowMs = now.getTime();
        const leaseUntil = nowMs + leaseMs;

        const claim = await withTenantTransaction(
          pool,
          tenantId,
          async (db): Promise<FeedbackClaimOutcome> => {
            if (!(await lockUnredactedTenant(db, tenantId))) throw tenantInactiveError();
            const initial: StoredFeedbackRow = {
              state: "processing",
              leaseExpiresAtMs: leaseUntil,
            };
            const inserted = await db.query(
              `insert into mail_feedback_dedupe (tenant_id, dedupe_key, record, updated_at)
               values ($1, $2, $3::jsonb, $4)
               on conflict (tenant_id, dedupe_key) do nothing`,
              [tenantId, dedupeKey, JSON.stringify(initial), now],
            );
            if ((inserted.rowCount ?? 0) > 0) {
              return { action: "run", existing: null };
            }

            const { rows } = await db.query<{ record: StoredFeedbackRow }>(
              `select record
               from mail_feedback_dedupe
               where tenant_id = $1 and dedupe_key = $2
               for update`,
              [tenantId, dedupeKey],
            );
            const current = rows[0]?.record;
            if (!current) {
              await db.query(
                `insert into mail_feedback_dedupe (tenant_id, dedupe_key, record, updated_at)
                 values ($1, $2, $3::jsonb, $4)`,
                [tenantId, dedupeKey, JSON.stringify(initial), now],
              );
              return { action: "run", existing: null };
            }
            if (current.state === "completed") {
              if (current.eventPublished) {
                return { action: "cached", result: current.result };
              }
              if (
                current.publishLeaseExpiresAtMs !== undefined &&
                current.publishLeaseExpiresAtMs > nowMs
              ) {
                return { action: "in_flight" };
              }
              const leased: StoredFeedbackRow = {
                ...current,
                publishLeaseExpiresAtMs: leaseUntil,
              };
              await db.query(
                `update mail_feedback_dedupe
                 set record = $3::jsonb, updated_at = $4
                 where tenant_id = $1 and dedupe_key = $2`,
                [tenantId, dedupeKey, JSON.stringify(leased), now],
              );
              return {
                action: "run",
                existing: { result: current.result, eventPublished: false },
              };
            }
            if (current.leaseExpiresAtMs > nowMs) {
              return { action: "in_flight" };
            }
            await db.query(
              `update mail_feedback_dedupe
               set record = $3::jsonb, updated_at = $4
               where tenant_id = $1 and dedupe_key = $2`,
              [tenantId, dedupeKey, JSON.stringify(initial), now],
            );
            return { action: "run", existing: null };
          },
        );

        if (claim.action === "cached") return claim.result;
        if (claim.action === "in_flight") throw new ActiveDispatchInFlightError(dedupeKey);

        let recorded = claim.existing !== null;
        try {
          return await run({
            existing: claim.existing,
            async recordResult(result, options) {
              const eventPublished = options?.eventPublished ?? true;
              const record: StoredFeedbackRow = {
                state: "completed",
                result,
                eventPublished,
                ...(!eventPublished ? { publishLeaseExpiresAtMs: leaseUntil } : {}),
              };
              await withTenantTransaction(pool, tenantId, async (db) => {
                if (!(await lockUnredactedTenant(db, tenantId))) return;
                await db.query(
                  `insert into mail_feedback_dedupe (tenant_id, dedupe_key, record, updated_at)
                   values ($1, $2, $3::jsonb, $4)
                   on conflict (tenant_id, dedupe_key) do update set
                     record = excluded.record,
                     updated_at = excluded.updated_at`,
                  [tenantId, dedupeKey, JSON.stringify(record), clock.now()],
                );
              });
              recorded = true;
            },
            async markEventPublished() {
              await withTenantTransaction(pool, tenantId, async (db) => {
                if (!(await lockUnredactedTenant(db, tenantId))) return;
                await db.query(
                  `update mail_feedback_dedupe
                   set record = (record - 'publishLeaseExpiresAtMs') || '{"eventPublished":true}'::jsonb,
                       updated_at = $3
                   where tenant_id = $1 and dedupe_key = $2`,
                  [tenantId, dedupeKey, clock.now()],
                );
              });
            },
          });
        } catch (err) {
          await withTenantTransaction(pool, tenantId, async (db) => {
            if (!(await lockUnredactedTenant(db, tenantId))) return;
            if (!recorded) {
              await db.query(
                `delete from mail_feedback_dedupe
                 where tenant_id = $1 and dedupe_key = $2 and record->>'state' = 'processing'`,
                [tenantId, dedupeKey],
              );
            } else {
              await db.query(
                `update mail_feedback_dedupe
                 set record = record - 'publishLeaseExpiresAtMs', updated_at = $3
                 where tenant_id = $1
                   and dedupe_key = $2
                   and record->>'state' = 'completed'
                   and (record->>'eventPublished')::boolean = false`,
                [tenantId, dedupeKey, clock.now()],
              );
            }
          }).catch(() => {});
          throw err;
        }
      })().finally(() => {
        inFlight.delete(dedupeKey);
      });

      inFlight.set(dedupeKey, op);
      return op;
    },
  };
}

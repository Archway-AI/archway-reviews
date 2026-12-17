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
import { isUuid } from "../domain/uuid.ts";
import { withTenantTransaction } from "../store/db.ts";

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
      const { rows } = await db.query<{ record: SendIdempotencyRecord }>(
        `select record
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
          },
          async markDispatchUnknown() {
            await withTenantTransaction(pool, tenantId, async (db) => {
              const { rows } = await db.query<{ record: SendIdempotencyRecord }>(
                `select record
                 from mail_send_idempotency
                 where tenant_id = $1 and scoped_key = $2
                 for update`,
                [tenantId, scopedKey],
              );
              const current = rows[0]?.record;
              if (!current || current.state !== "dispatching") return;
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
              const { rows } = await db.query<{ record: SendIdempotencyRecord }>(
                `select record
                 from mail_send_idempotency
                 where tenant_id = $1 and scoped_key = $2
                 for update`,
                [tenantId, scopedKey],
              );
              const existing = rows[0]?.record;
              const workspaceId = options?.workspaceId ?? existing?.workspaceId ?? tenantId;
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
              await db.query(
                `insert into mail_send_idempotency (tenant_id, scoped_key, record, updated_at)
                 values ($1, $2, $3::jsonb, $4)
                 on conflict (tenant_id, scoped_key) do update set
                   record = excluded.record,
                   updated_at = excluded.updated_at`,
                [tenantId, scopedKey, JSON.stringify(record), clock.now()],
              );
            });
          },
          async markSentRecorded() {
            await withTenantTransaction(pool, tenantId, async (db) => {
              await db.query(
                `update mail_send_idempotency
                 set record = jsonb_set(record, '{sentRecorded}', 'true'::jsonb, true),
                     updated_at = $3
                 where tenant_id = $1
                   and scoped_key = $2
                   and record->>'state' = 'completed'`,
                [tenantId, scopedKey, clock.now()],
              );
            });
          },
          async markEventPublished() {
            await withTenantTransaction(pool, tenantId, async (db) => {
              await db.query(
                `update mail_send_idempotency
                 set record = (record - 'pendingEvent') || '{"eventPublished":true}'::jsonb,
                     updated_at = $3
                 where tenant_id = $1
                   and scoped_key = $2
                   and record->>'state' = 'completed'`,
                [tenantId, scopedKey, clock.now()],
              );
            });
          },
        });
      })().finally(() => {
        inFlight.delete(scopedKey);
      });

      inFlight.set(scopedKey, op);
      return op;
    },
  };
}

/** Durable PostgreSQL 18 FORCE RLS feedback deduplication store for `@archwayai/sender-port`. */
export function createPgFeedbackDedupeStore(pool: pg.Pool, clock: Clock): FeedbackDedupeStore {
  const inFlight = new Map<string, Promise<FeedbackResult>>();

  return {
    runOnce(dedupeKey, run) {
      const active = inFlight.get(dedupeKey);
      if (active) return active;

      const op = (async () => {
        const tenantId = parseFeedbackWorkspaceId(dedupeKey);
        const cached = await withTenantTransaction(pool, tenantId, async (db) => {
          const { rows } = await db.query<{ record: FeedbackDedupeRecord }>(
            `select record
             from mail_feedback_dedupe
             where tenant_id = $1 and dedupe_key = $2`,
            [tenantId, dedupeKey],
          );
          return rows[0]?.record ?? null;
        });
        if (cached && cached.eventPublished) {
          return cached.result;
        }
        return run({
          existing: cached,
          async recordResult(result, options) {
            const record: FeedbackDedupeRecord = {
              result,
              eventPublished: options?.eventPublished ?? true,
            };
            await withTenantTransaction(pool, tenantId, async (db) => {
              await db.query(
                `insert into mail_feedback_dedupe (tenant_id, dedupe_key, record, updated_at)
                 values ($1, $2, $3::jsonb, $4)
                 on conflict (tenant_id, dedupe_key) do update set
                   record = excluded.record,
                   updated_at = excluded.updated_at`,
                [tenantId, dedupeKey, JSON.stringify(record), clock.now()],
              );
            });
          },
          async markEventPublished() {
            await withTenantTransaction(pool, tenantId, async (db) => {
              await db.query(
                `update mail_feedback_dedupe
                 set record = jsonb_set(record, '{eventPublished}', 'true'::jsonb, true),
                     updated_at = $3
                 where tenant_id = $1 and dedupe_key = $2`,
                [tenantId, dedupeKey, clock.now()],
              );
            });
          },
        });
      })().finally(() => {
        inFlight.delete(dedupeKey);
      });

      inFlight.set(dedupeKey, op);
      return op;
    },
  };
}

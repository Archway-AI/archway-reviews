import {
  tenantKeyToString,
  type BodyClaim,
  type ClaimResult,
  type DeliveryLog,
  type GrantRef,
  type ReplayLedger,
  type SignedBody,
} from "@archwayai/host-kit";
import { createHash } from "node:crypto";
import type pg from "pg";
import { systemClock, type Clock } from "../domain/deadline.ts";
import { withTransaction, type Db } from "./db.ts";

const GUC = "app.webhook_tenant_key";
const DEFAULT_LEASE_MS = 5 * 60_000;
const DEFAULT_DELIVERY_RETENTION_MS = 30 * 86_400_000;
const DEFAULT_REPLAY_RETENTION_MS = 400 * 86_400_000;
const PRUNE_BATCH = 500;
const LIFECYCLE = "lifecycle";

export class WebhookLedgerError extends Error {
  override readonly name = "WebhookLedgerError";
  readonly code: string;
  constructor(code: string) {
    super(`webhook ledger: ${code}`);
    this.code = code;
  }
}

export interface WebhookLedgerDeps {
  readonly pool: pg.Pool;
  readonly clock?: Clock;
  /** A claim older than this can be taken again, so a crashed handler does not block its retry. */
  readonly leaseMs?: number;
  /** Rows older than this are pruned for the tenant key of the delivery being claimed. */
  readonly retentionMs?: number;
}

function checkedTenantKey(tenantKey: string): string {
  if (tenantKey.length === 0 || tenantKey.length > 512 || tenantKey.includes("|")) {
    throw new WebhookLedgerError("invalid_tenant_key");
  }
  return tenantKey;
}

/** The receiver's delivery key starts with the percent-encoded tenant key, then `|`. */
function tenantKeyOfDelivery(key: string): string {
  const head = key.slice(0, Math.max(0, key.indexOf("|")));
  try {
    return checkedTenantKey(decodeURIComponent(head));
  } catch {
    throw new WebhookLedgerError("invalid_delivery_key");
  }
}

function grantKey(grant: GrantRef) {
  return { tenantKey: checkedTenantKey(tenantKeyToString(grant.tenant)), app: grant.app };
}

const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function inTenantKey<T>(pool: pg.Pool, tenantKey: string, fn: (db: Db) => Promise<T>) {
  return withTransaction(pool, async (db) => {
    await db.query("select set_config($1, $2, true)", [GUC, tenantKey]);
    return fn(db);
  });
}

function settings(deps: WebhookLedgerDeps, defaultRetentionMs: number) {
  const leaseMs = deps.leaseMs ?? DEFAULT_LEASE_MS;
  const retentionMs = deps.retentionMs ?? defaultRetentionMs;
  if (!Number.isFinite(leaseMs) || leaseMs < 0) throw new WebhookLedgerError("invalid_lease");
  if (!Number.isFinite(retentionMs) || retentionMs <= leaseMs) {
    throw new WebhookLedgerError("invalid_retention");
  }
  const clock = deps.clock ?? systemClock;
  return {
    now: () => clock.now(),
    leaseStart: (now: Date) => new Date(now.getTime() - leaseMs),
    retentionStart: (now: Date) => new Date(now.getTime() - retentionMs),
  };
}

/**
 * Durable `DeliveryLog`: one row per delivery key, stored as its SHA-256 under the tenant key the
 * key names. A finished delivery stays `processed` until retention prunes it.
 */
export function createPostgresDeliveryLog(deps: WebhookLedgerDeps): DeliveryLog {
  const { pool } = deps;
  const { now, leaseStart, retentionStart } = settings(deps, DEFAULT_DELIVERY_RETENTION_MS);

  return {
    async claim(key): Promise<ClaimResult> {
      const tenantKey = tenantKeyOfDelivery(key);
      const hash = sha256Hex(key);
      const at = now();
      return inTenantKey(pool, tenantKey, async (db) => {
        await db.query(
          `delete from public.host_webhook_delivery
           where (tenant_key, delivery_hash) in (
             select tenant_key, delivery_hash from public.host_webhook_delivery
             where tenant_key = $1 and seen_at < $2 and delivery_hash <> $3
             limit ${PRUNE_BATCH}
           )`,
          [tenantKey, retentionStart(at), hash],
        );
        const claimed = await db.query(
          `insert into public.host_webhook_delivery
             (tenant_key, delivery_hash, state, claimed_at, seen_at)
           values ($1, $2, 'claimed', $3, $3)
           on conflict (tenant_key, delivery_hash) do update
             set claimed_at = excluded.claimed_at, seen_at = excluded.seen_at
             where host_webhook_delivery.state = 'claimed'
               and host_webhook_delivery.claimed_at <= $4
           returning 1`,
          [tenantKey, hash, at, leaseStart(at)],
        );
        if ((claimed.rowCount ?? 0) > 0) return "claimed";
        const held = await db.query<{ state: string }>(
          `select state from public.host_webhook_delivery
           where tenant_key = $1 and delivery_hash = $2`,
          [tenantKey, hash],
        );
        return held.rows[0]?.state === "processed" ? "processed" : "in_flight";
      });
    },

    async complete(key) {
      const tenantKey = tenantKeyOfDelivery(key);
      const at = now();
      await inTenantKey(pool, tenantKey, (db) =>
        db.query(
          `insert into public.host_webhook_delivery
             (tenant_key, delivery_hash, state, claimed_at, seen_at)
           values ($1, $2, 'processed', $3, $3)
           on conflict (tenant_key, delivery_hash) do update
             set state = 'processed', seen_at = excluded.seen_at`,
          [tenantKey, sha256Hex(key), at],
        ),
      );
    },

    async release(key) {
      const tenantKey = tenantKeyOfDelivery(key);
      await inTenantKey(pool, tenantKey, (db) =>
        db.query(
          `delete from public.host_webhook_delivery
           where tenant_key = $1 and delivery_hash = $2 and state = 'claimed'`,
          [tenantKey, sha256Hex(key)],
        ),
      );
    },
  };
}

/**
 * Durable `ReplayLedger`: one row per (grant, topic, body SHA-256) for a claimed customer privacy
 * body, and one per (grant, body SHA-256) under the `lifecycle` topic for when an
 * `app/uninstalled` or `shop/redact` body was first seen. A signed body can be replayed at any
 * time, so retention prunes only abandoned claims; a body acted on and a first-seen time are kept.
 */
export function createPostgresReplayLedger(deps: WebhookLedgerDeps): ReplayLedger {
  const { pool } = deps;
  const { now, leaseStart, retentionStart } = settings(deps, DEFAULT_REPLAY_RETENTION_MS);

  async function prune(db: Db, tenantKey: string, at: Date, keep: string) {
    await db.query(
      `delete from public.host_webhook_replay
       where (tenant_key, app, topic, body_sha256) in (
         select tenant_key, app, topic, body_sha256 from public.host_webhook_replay
         where tenant_key = $1 and state = 'claimed' and seen_at < $2 and body_sha256 <> $3
         limit ${PRUNE_BATCH}
       )`,
      [tenantKey, retentionStart(at), keep],
    );
  }

  return {
    async claimBody(grant, body: SignedBody): Promise<BodyClaim> {
      const { tenantKey, app } = grantKey(grant);
      const at = now();
      return inTenantKey(pool, tenantKey, async (db) => {
        await prune(db, tenantKey, at, body.sha256);
        const claimed = await db.query(
          `insert into public.host_webhook_replay
             (tenant_key, app, topic, body_sha256, state, claimed_at, seen_at)
           values ($1, $2, $3, $4, 'claimed', $5, $5)
           on conflict (tenant_key, app, topic, body_sha256) do update
             set claimed_at = excluded.claimed_at, seen_at = excluded.seen_at
             where host_webhook_replay.state = 'claimed'
               and host_webhook_replay.claimed_at <= $6
           returning 1`,
          [tenantKey, app, body.topic, body.sha256, at, leaseStart(at)],
        );
        if ((claimed.rowCount ?? 0) > 0) return "claimed";
        const held = await db.query<{ state: string }>(
          `select state from public.host_webhook_replay
           where tenant_key = $1 and app = $2 and topic = $3 and body_sha256 = $4`,
          [tenantKey, app, body.topic, body.sha256],
        );
        return held.rows[0]?.state === "done" ? "seen" : "in_flight";
      });
    },

    async settleBody(grant, body: SignedBody, done) {
      const { tenantKey, app } = grantKey(grant);
      const at = now();
      await inTenantKey(pool, tenantKey, (db) =>
        done
          ? db.query(
              `insert into public.host_webhook_replay
                 (tenant_key, app, topic, body_sha256, state, claimed_at, seen_at)
               values ($1, $2, $3, $4, 'done', $5, $5)
               on conflict (tenant_key, app, topic, body_sha256) do update
                 set state = 'done', seen_at = excluded.seen_at`,
              [tenantKey, app, body.topic, body.sha256, at],
            )
          : db.query(
              `delete from public.host_webhook_replay
               where tenant_key = $1 and app = $2 and topic = $3 and body_sha256 = $4
                 and state = 'claimed'`,
              [tenantKey, app, body.topic, body.sha256],
            ),
      );
    },

    async firstSeen(grant, sha256, at) {
      const { tenantKey, app } = grantKey(grant);
      return inTenantKey(pool, tenantKey, async (db) => {
        await prune(db, tenantKey, now(), sha256);
        const { rows } = await db.query<{ claimedAt: Date }>(
          `insert into public.host_webhook_replay
             (tenant_key, app, topic, body_sha256, state, claimed_at, seen_at)
           values ($1, $2, '${LIFECYCLE}', $3, 'first_seen', $4, $4)
           on conflict (tenant_key, app, topic, body_sha256) do update
             set seen_at = greatest(host_webhook_replay.seen_at, excluded.seen_at)
           returning claimed_at as "claimedAt"`,
          [tenantKey, app, sha256, at],
        );
        return rows[0]?.claimedAt ?? at;
      });
    },
  };
}

import { createHash } from "node:crypto";
import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";

/**
 * Decides whether a signed request's nonce, or an OAuth state, is used for the first time.
 * `claim` is true only for the first live claim of `(scope, nonce)`; a claim whose earlier entry
 * expired is a first claim again. Each caller owns one scope.
 */
export interface ReplayNonceStore {
  claim(scope: string, nonce: string, expiresAt: Date): Promise<boolean>;
}

export interface PgReplayNonceStore extends ReplayNonceStore {
  /** Deletes at most `limit` nonces that have expired by now and returns how many went. */
  prune(limit?: number): Promise<number>;
}

/** Replay nonces shared by every process on one database, through migration 0071's helpers. */
export function createPgReplayNonceStore(pool: pg.Pool, clock: Clock): PgReplayNonceStore {
  return {
    async claim(scope, nonce, expiresAt) {
      const { rows } = await pool.query<{ claimed: boolean }>(
        "select public.claim_api_replay_nonce($1, $2, $3, $4) as claimed",
        [scope, createHash("sha256").update(nonce).digest(), expiresAt, clock.now()],
      );
      return rows[0]?.claimed === true;
    },
    async prune(limit = 5000) {
      const { rows } = await pool.query<{ pruned: number }>(
        "select public.prune_api_replay_nonces($1, $2) as pruned",
        [clock.now(), limit],
      );
      return rows[0]?.pruned ?? 0;
    },
  };
}

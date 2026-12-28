import { createHash, randomBytes } from "node:crypto";
import { renderGoogleProductReviewsFeedV24 } from "../domain/google-feed.ts";
import { withTenantTransaction } from "../store/db.ts";
import { assertTenantActive } from "../store/tenants.ts";
import { readFeedSnapshot, type FeedSnapshotDeps } from "./feed-snapshot.ts";
import type { ReviewCore } from "./review-core.ts";

const OLD_TOKEN_GRACE_MS = 7 * 86_400_000;

export interface GoogleFeedServiceDeps extends FeedSnapshotDeps {
  readonly core: Pick<ReviewCore, "exportProfile">;
}

export interface GoogleFeedService {
  rotateToken(tenantId: string): Promise<{ readonly token: string }>;
  generateFeedForToken(token: string): Promise<string | null>;
}

function hashFeedToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function createGoogleFeedService(deps: GoogleFeedServiceDeps): GoogleFeedService {
  const { pool, clock } = deps;

  return {
    async rotateToken(tenantId) {
      const now = clock.now();
      const token = `gfeed_${randomBytes(24).toString("base64url")}`;
      const tokenHash = hashFeedToken(token);
      const graceExpiry = new Date(now.getTime() + OLD_TOKEN_GRACE_MS);

      await withTenantTransaction(pool, tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        // Serialize rotations per (tenant, channel) with the same key SyndicationFeedService uses,
        // so two concurrent rotations can never both leave a token active.
        await db.query(
          `select pg_advisory_xact_lock(hashtextextended($1::text || ':feed_token:' || $2, 0))`,
          [tenantId, "google_v2_4"],
        );
        // Expire previously active Google tokens in 7 days (DESIGN-reviews.md §5.6) without
        // disturbing other syndication channels (Meta, TikTok, retail syndication).
        await db.query(
          `update feed_token
           set expires_at = coalesce(expires_at, $2)
           where tenant_id = $1 and channel = 'google_v2_4' and expires_at is null`,
          [tenantId, graceExpiry],
        );
        await db.query(
          `insert into feed_token (tenant_id, channel, token_hash, created_at, expires_at)
           values ($1, 'google_v2_4', $2, $3, null)`,
          [tenantId, tokenHash, now],
        );
      });

      return { token };
    },

    async generateFeedForToken(token) {
      const now = clock.now();
      const tokenHash = hashFeedToken(token);
      // `feed_token` is under FORCE RLS and no tenant is known yet, so resolve through the narrow
      // SECURITY DEFINER lookup (migration 0009) that NOBYPASSRLS application roles may call.
      const tokenRow = await pool.query<{ tenant_id: string; channel: string }>(
        "select tenant_id, channel from resolve_feed_token($1, $2, $3)",
        [tokenHash, "google_v2_4", now],
      );
      const tenantId = tokenRow.rows[0]?.tenant_id;
      if (!tenantId) return null;
      const snapshot = await readFeedSnapshot(deps, tenantId, "google_v2_4", {
        kind: "pull",
        tokenHash,
        recordExport: false,
      });
      return snapshot ? renderGoogleProductReviewsFeedV24(snapshot) : null;
    },
  };
}

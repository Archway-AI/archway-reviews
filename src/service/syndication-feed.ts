import { createHash, randomBytes } from "node:crypto";
import { ReviewError } from "../domain/errors.ts";
import {
  DEFAULT_SYNDICATION_EXPORTERS,
  SYNDICATION_CHANNELS,
  isSyndicationChannel,
  type SyndicationChannel,
  type SyndicationFeedExporter,
  type SyndicationReviewRecord,
} from "../domain/syndication-feed.ts";
import { withTenantTransaction } from "../store/db.ts";
import { assertTenantActive } from "../store/tenants.ts";
import {
  PRODUCT_REVIEW_SOURCE,
  readFeedSnapshot,
  type DeliveryRead,
  type FeedSnapshotDeps,
} from "./feed-snapshot.ts";

const OLD_TOKEN_GRACE_MS = 7 * 86_400_000;
const DEFAULT_PAGE_SIZE = 500;

export interface SyndicationFeedServiceDeps extends FeedSnapshotDeps {
  /** Replaces the built-in exporters; one exporter per channel. */
  readonly exporters?: readonly SyndicationFeedExporter[];
}

export interface SyndicationFeedService {
  rotateChannelToken(
    tenantId: string,
    channel: SyndicationChannel,
  ): Promise<{ readonly token: string }>;
  generateFeedForToken(
    token: string,
    expectedChannel?: SyndicationChannel,
  ): Promise<{
    readonly channel: SyndicationChannel;
    readonly contentType: string;
    readonly body: string;
  } | null>;
  /** Per-channel token presence and reach. Never returns a token or a token hash. */
  listChannelStatus(
    tenantId: string,
  ): Promise<Record<SyndicationChannel, SyndicationChannelStatus>>;
  /** Internal dispatcher only. A refused snapshot must never look like an empty replacement. */
  readDeliverySnapshot(
    tenantId: string,
    channel: SyndicationChannel,
    request: DeliveryRead,
  ): Promise<readonly SyndicationReviewRecord[] | null>;
  /** Keyset-paged cursor over the channel's reviews, catalog lookups run outside the page transaction. */
  streamPublishedReviews(
    tenantId: string,
    channel: SyndicationChannel,
    pageSize?: number,
  ): AsyncIterable<SyndicationReviewRecord>;
}

export interface SyndicationChannelStatus {
  readonly configured: boolean;
  readonly lastRotatedAt: Date | null;
  readonly publishedReviewCount: number;
}

function hashFeedToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function requireChannel(channel: string): SyndicationChannel {
  if (!isSyndicationChannel(channel)) {
    throw new ReviewError("invalid_command", { reason: "unknown_syndication_channel", channel });
  }
  return channel;
}

export function createSyndicationFeedService(
  deps: SyndicationFeedServiceDeps,
): SyndicationFeedService {
  const { pool, clock } = deps;
  const exporters = new Map<SyndicationChannel, SyndicationFeedExporter>();
  for (const exporter of deps.exporters ?? DEFAULT_SYNDICATION_EXPORTERS) {
    exporters.set(exporter.channel, exporter);
  }

  return {
    async rotateChannelToken(tenantId, channel) {
      requireChannel(channel);
      const now = clock.now();
      const token = `sfeed_${randomBytes(24).toString("base64url")}`;
      const graceExpiry = new Date(now.getTime() + OLD_TOKEN_GRACE_MS);

      await withTenantTransaction(pool, tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        // Serialize rotations per (tenant, channel); GoogleFeedService uses the same key.
        await db.query(
          `select pg_advisory_xact_lock(hashtextextended($1::text || ':feed_token:' || $2, 0))`,
          [tenantId, channel],
        );
        // Prior tokens of this channel only get the 7-day grace (§5.6); other channels keep theirs.
        await db.query(
          `update feed_token set expires_at = $3
           where tenant_id = $1 and channel = $2 and expires_at is null`,
          [tenantId, channel, graceExpiry],
        );
        await db.query(
          `insert into feed_token (tenant_id, token_hash, channel, created_at, expires_at)
           values ($1, $2, $3, $4, null)`,
          [tenantId, hashFeedToken(token), channel, now],
        );
      });
      return { token };
    },

    async generateFeedForToken(token, expectedChannel) {
      if (expectedChannel !== undefined && !isSyndicationChannel(expectedChannel)) return null;
      const now = clock.now();
      // `feed_token` is under FORCE RLS and no tenant is known yet, so resolve through the narrow
      // SECURITY DEFINER lookup (migration 0009) that NOBYPASSRLS application roles may call.
      const tokenHash = hashFeedToken(token);
      const tokenRow = await pool.query<{ tenant_id: string; channel: string }>(
        "select tenant_id, channel from resolve_feed_token($1, $2, $3)",
        [tokenHash, expectedChannel ?? null, now],
      );
      const found = tokenRow.rows[0];
      if (!found || !isSyndicationChannel(found.channel)) return null;
      const { tenant_id: tenantId, channel } = found;
      const exporter = exporters.get(channel);
      if (!exporter) return null;
      const snapshot = await readFeedSnapshot(deps, tenantId, channel, {
        kind: "pull",
        tokenHash,
        recordExport: true,
      });
      if (!snapshot) return null;
      const body = exporter.render({
        publisherName: snapshot.publisherName,
        reviews: snapshot.reviews,
      });
      return { channel, contentType: exporter.contentType, body };
    },

    async listChannelStatus(tenantId) {
      const now = clock.now();
      return withTenantTransaction(pool, tenantId, async (db) => {
        const { rows: tokens } = await db.query<{
          channel: string;
          configured: boolean;
          lastRotatedAt: Date | null;
        }>(
          `select channel, bool_or(expires_at is null or expires_at > $2) as configured,
             max(created_at) as "lastRotatedAt"
           from feed_token where tenant_id = $1 group by channel`,
          [tenantId, now],
        );
        // The same eligibility as loadReviewRows, without Google's sent_as_spam removals.
        const {
          rows: [counts],
        } = await db.query<{ google: number; other: number }>(
          `select count(*) filter (where f.state in ('not_sent', 'sent'))::int as google,
             count(*) filter (where f.state is null or f.state in ('not_sent', 'sent'))::int as other
           ${PRODUCT_REVIEW_SOURCE}
           where r.tenant_id = $1 and r.subject_kind = 'product' and r.product_id is not null
             and r.state = 'published' and v.body <> ''`,
          [tenantId],
        );
        const byChannel = new Map(tokens.map((row) => [row.channel, row]));
        return Object.fromEntries(
          SYNDICATION_CHANNELS.map((channel) => {
            const token = byChannel.get(channel);
            const status: SyndicationChannelStatus = {
              configured: token?.configured ?? false,
              lastRotatedAt: token?.lastRotatedAt ?? null,
              publishedReviewCount:
                (channel === "google_v2_4" ? counts?.google : counts?.other) ?? 0,
            };
            return [channel, status];
          }),
        ) as Record<SyndicationChannel, SyndicationChannelStatus>;
      });
    },

    async readDeliverySnapshot(tenantId, channel, request) {
      requireChannel(channel);
      const snapshot = await readFeedSnapshot(deps, tenantId, channel, request);
      return snapshot?.reviews ?? null;
    },

    async *streamPublishedReviews(tenantId, channel, pageSize = DEFAULT_PAGE_SIZE) {
      requireChannel(channel);
      const limit = Math.max(1, Math.floor(pageSize));
      let afterReviewId: string | null = null;
      let generation: string | undefined;
      while (true) {
        const page = await readFeedSnapshot(deps, tenantId, channel, {
          kind: "stream",
          generation,
          afterReviewId,
          limit,
        });
        if (!page) throw new ReviewError("illegal_transition", { reason: "feed_interrupted" });
        generation = page.generation;
        yield* page.reviews;
        const last = page.reviews.at(-1);
        if (!last || page.reviews.length < limit) return;
        afterReviewId = last.reviewId;
      }
    },
  };
}

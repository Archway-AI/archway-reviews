import type pg from "pg";
import { withTenantTransaction } from "../store/db.ts";
import { findActiveTenantByPublicKey } from "../store/tenants.ts";
import {
  productPageBundle,
  publishedMediaItem,
  publishedReviewWithExtras,
  type PublishedMediaBlobRef,
  type PublicRow,
  type PublicRowWithExtras,
  type RatingSummary,
} from "../store/public.ts";
import { activeProfileRevision } from "../store/profiles.ts";
import {
  DEFAULT_WIDGET_THEME,
  publicWidgetTheme,
  resolveWidgetTheme,
  type PublicWidgetTheme,
} from "../domain/widget-theme.ts";
import { isUuid } from "./review-core.ts";

export interface PublicReview {
  readonly id: string;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
  readonly rating: number;
  readonly title: string | null;
  readonly body: string;
  readonly authorName: string | null;
  readonly verifiedBuyer: boolean;
  /** A clear label next to an employee or affiliate (465.5). Such a review is not rejected for it. */
  readonly insiderLabel: string | null;
  readonly incentiveDisclosed: boolean;
  readonly language: string | null;
  readonly submittedAt: string;
  readonly replies: readonly { body: string; postedAt: string }[];
  readonly media: readonly {
    id: string;
    kind: string;
    width: number | null;
    height: number | null;
    url?: string;
    /** Only on a published video whose provider asset is ready. */
    playbackUrl?: string;
    posterUrl?: string;
    durationMs?: number;
  }[];
}

export interface PublicPage {
  readonly reviews: readonly PublicReview[];
  readonly summary: RatingSummary;
  readonly nextCursor: string | null;
}

const INSIDER_LABEL = {
  employee: "Employee of this brand",
  affiliated: "Affiliated with this brand",
} as const;

export const MAX_PAGE = 50;
export const DEFAULT_PAGE = 10;

export class BadCursor extends Error {}

function encodeCursor(row: PublicRow): string {
  return Buffer.from(JSON.stringify({ t: row.submittedAt.toISOString(), id: row.id })).toString(
    "base64url",
  );
}

function decodeCursor(cursor: string): { submittedAt: Date; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      t?: unknown;
      id?: unknown;
    };
    if (typeof parsed.t === "string" && typeof parsed.id === "string" && isUuid(parsed.id)) {
      const submittedAt = new Date(parsed.t);
      if (!Number.isNaN(submittedAt.getTime())) return { submittedAt, id: parsed.id };
    }
  } catch {}
  throw new BadCursor();
}

export interface PublicReads {
  /** Resolves the shop's public key. Null for any key that is not a shop's. */
  tenantForKey(publicKey: string): Promise<string | null>;
  /** The published review, or null for anything else: pending, rejected, unpublished, erased, missing, another tenant's. */
  review(
    tenantId: string,
    reviewId: string,
    mediaUrlFor?: (mediaId: string) => string,
  ): Promise<PublicReview | null>;
  productPage(
    tenantId: string,
    productId: string,
    options: { limit?: number; cursor?: string; mediaUrlFor?: (mediaId: string) => string },
  ): Promise<PublicPage>;
  publishedMediaBlobRef(tenantId: string, mediaId: string): Promise<PublishedMediaBlobRef | null>;
  /** The storefront widget theme of the active profile, defaults when it sets none. */
  widgetTheme(tenantId: string): Promise<PublicWidgetTheme>;
}

const MAX_CACHED_PUBLIC_KEYS = 4096;
const MAX_CACHED_THEMES = 4096;
const DEFAULT_PUBLIC_THEME = publicWidgetTheme(DEFAULT_WIDGET_THEME);

function formatMedia(
  media: PublicRowWithExtras["media"][number],
  mediaUrlFor: ((mediaId: string) => string) | undefined,
  videoProcessorConfigured: boolean,
): PublicReview["media"] {
  const privateVideo = videoProcessorConfigured && media.kind === "video";
  if (privateVideo && media.playbackUrl === undefined) return [];
  const url = privateVideo ? media.playbackUrl : mediaUrlFor?.(media.id);
  return [
    {
      id: media.id,
      kind: media.kind,
      width: media.width,
      height: media.height,
      ...(url !== undefined ? { url } : {}),
      ...(media.playbackUrl !== undefined && media.posterUrl !== undefined
        ? {
            playbackUrl: media.playbackUrl,
            posterUrl: media.posterUrl,
            ...(media.durationMs !== undefined ? { durationMs: media.durationMs } : {}),
          }
        : {}),
    },
  ];
}

function formatRow(
  row: PublicRowWithExtras,
  mediaUrlFor: ((mediaId: string) => string) | undefined,
  videoProcessorConfigured: boolean,
): PublicReview {
  return {
    id: row.id,
    subjectKind: row.subjectKind,
    productId: row.productId,
    rating: row.rating,
    title: row.title,
    body: row.body,
    authorName: row.authorName,
    verifiedBuyer: row.verified,
    insiderLabel: row.affiliation === "none" ? null : INSIDER_LABEL[row.affiliation],
    incentiveDisclosed: row.incentive.disclosed === true,
    language: row.language,
    submittedAt: row.submittedAt.toISOString(),
    replies: row.replies.map((r) => ({ body: r.body, postedAt: r.postedAt })),
    media: row.media.flatMap((m) => formatMedia(m, mediaUrlFor, videoProcessorConfigured)),
  };
}

export const PUBLIC_KEY_CACHE_TTL_MS = 60_000;
const PUBLIC_KEY_PATTERN = /^pk_[A-Za-z0-9_-]{4,64}$/;

export function createPublicReads(
  pool: pg.Pool,
  config: {
    /** How long a resolved key is served from memory. `0` reads the tenant on every call. */
    readonly cacheTtlMs?: number;
    /** Optional short negative-cache TTL for unknown `pk_*` keys. Defaults to `0` (disabled). */
    readonly negativeCacheTtlMs?: number;
    readonly now?: () => number;
    readonly videoProcessorConfigured?: boolean;
  } = {},
): PublicReads {
  const cacheTtlMs = config.cacheTtlMs ?? PUBLIC_KEY_CACHE_TTL_MS;
  const negativeCacheTtlMs = config.negativeCacheTtlMs ?? 0;
  const now = config.now ?? Date.now;
  const videoProcessorConfigured = config.videoProcessorConfigured ?? false;
  const keyToTenant = new Map<
    string,
    { readonly tenantId: string | null; readonly expiresAt: number }
  >();
  const inFlight = new Map<string, Promise<string | null>>();
  const themes = new Map<
    string,
    { readonly theme: PublicWidgetTheme; readonly expiresAt: number }
  >();
  const themesInFlight = new Map<string, Promise<PublicWidgetTheme>>();

  return {
    async tenantForKey(publicKey) {
      if (!PUBLIC_KEY_PATTERN.test(publicKey)) return null;
      const current = now();
      if (cacheTtlMs > 0 || negativeCacheTtlMs > 0) {
        const cached = keyToTenant.get(publicKey);
        if (cached !== undefined) {
          keyToTenant.delete(publicKey);
          if (current < cached.expiresAt) {
            keyToTenant.set(publicKey, cached);
            return cached.tenantId;
          }
        }
      }
      const existing = inFlight.get(publicKey);
      if (existing) return existing;
      const lookup = (async () => {
        const found = (await findActiveTenantByPublicKey(pool, publicKey))?.id ?? null;
        const ttl = found !== null ? cacheTtlMs : negativeCacheTtlMs;
        if (ttl > 0) {
          if (keyToTenant.size >= MAX_CACHED_PUBLIC_KEYS) {
            const oldest = keyToTenant.keys().next().value;
            if (oldest !== undefined) keyToTenant.delete(oldest);
          }
          keyToTenant.set(publicKey, { tenantId: found, expiresAt: now() + ttl });
        }
        return found;
      })();
      inFlight.set(publicKey, lookup);
      try {
        return await lookup;
      } finally {
        if (inFlight.get(publicKey) === lookup) inFlight.delete(publicKey);
      }
    },

    async review(tenantId, reviewId, mediaUrlFor) {
      if (!isUuid(tenantId) || !isUuid(reviewId)) return null;
      const row = await withTenantTransaction(pool, tenantId, (db) =>
        publishedReviewWithExtras(db, tenantId, reviewId),
      );
      return row ? formatRow(row, mediaUrlFor, videoProcessorConfigured) : null;
    },

    async productPage(tenantId, productId, options) {
      const limit = Math.min(Math.max(options.limit ?? DEFAULT_PAGE, 1), MAX_PAGE);
      const after = options.cursor === undefined ? undefined : decodeCursor(options.cursor);
      const { rows, summary } = await productPageBundle(pool, tenantId, productId, {
        limit: limit + 1,
        after,
      });
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        reviews: page.map((row) => formatRow(row, options.mediaUrlFor, videoProcessorConfigured)),
        summary,
        nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
      };
    },

    async publishedMediaBlobRef(tenantId, mediaId) {
      if (!isUuid(tenantId) || !isUuid(mediaId)) return null;
      return withTenantTransaction(
        pool,
        tenantId,
        async (db) => (await publishedMediaItem(db, tenantId, mediaId)) ?? null,
      );
    },

    async widgetTheme(tenantId) {
      if (!isUuid(tenantId)) return DEFAULT_PUBLIC_THEME;
      if (cacheTtlMs > 0) {
        const cached = themes.get(tenantId);
        if (cached !== undefined) {
          themes.delete(tenantId);
          if (now() < cached.expiresAt) {
            themes.set(tenantId, cached);
            return cached.theme;
          }
        }
      }
      const existing = themesInFlight.get(tenantId);
      if (existing) return existing;
      const lookup = (async () => {
        const active = await withTenantTransaction(pool, tenantId, (db) =>
          activeProfileRevision(db, tenantId),
        );
        const theme = publicWidgetTheme(resolveWidgetTheme(active?.profile.widgets.theme));
        if (cacheTtlMs > 0) {
          if (themes.size >= MAX_CACHED_THEMES) {
            const oldest = themes.keys().next().value;
            if (oldest !== undefined) themes.delete(oldest);
          }
          themes.set(tenantId, { theme, expiresAt: now() + cacheTtlMs });
        }
        return theme;
      })();
      themesInFlight.set(tenantId, lookup);
      try {
        return await lookup;
      } finally {
        if (themesInFlight.get(tenantId) === lookup) themesInFlight.delete(tenantId);
      }
    },
  };
}

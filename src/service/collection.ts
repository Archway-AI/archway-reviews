import { randomUUID } from "node:crypto";
import type pg from "pg";
import { hasCapability, type TenantEntitlements } from "../domain/billing.ts";
import { verifyCollectionLinkToken } from "../domain/collection-link.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { decryptTenantText, type Keyring } from "../domain/keyring.ts";
import {
  MAX_IMAGES_PER_REVIEW,
  MAX_VIDEOS_PER_REVIEW,
  detectMediaKind,
  inspectAndSanitizeImage,
  inspectVideoUpload,
  type AllowedMediaMime,
} from "../domain/media-upload.ts";
import { requestTransition } from "../domain/request.ts";
import { isPgError, withTenantTransaction, type Db } from "../store/db.ts";
import {
  countMediaForReview,
  findRequestById,
  findReviewByOrderAndProduct,
  incrementCollectionSubmitRate,
  insertSanitizedMedia,
  readRequestOrder,
  updateRequestState,
  type OrderLineItemMeta,
  type ReviewRequestOrderRow,
} from "../store/requests.ts";
import { findTenantByPublicKey } from "../store/tenants.ts";
import type { ReviewCore } from "./review-core.ts";
import type { VideoProcessingService } from "./video-processing.ts";

const MAX_SUBMITS_PER_LINK_PRODUCT_DAY = 3;

export interface CollectionFormView {
  readonly orderId: string;
  readonly items: readonly {
    readonly lineItemId: string;
    readonly productId: string;
    readonly title: string;
    readonly imageUrl: string | null;
  }[];
}

export interface CollectionSubmitInput {
  readonly productId: string;
  readonly rating: number;
  readonly title?: string | null;
  readonly body: string;
  readonly authorDisplayName?: string;
}

export interface CollectionServiceDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly keyring: Keyring;
  readonly core: ReviewCore;
  /** Optional external object storage hook receiving sanitized image or validated video bytes. */
  readonly putMediaBlob?: (input: {
    readonly tenantId: string;
    readonly storageKey: string;
    readonly mimeType: AllowedMediaMime;
    readonly bytes: Uint8Array;
  }) => Promise<void>;
  /** Optional billing entitlement resolver gating paid media capabilities (e.g. video reviews). */
  readonly getEntitlements?: (tenantId: string) => Promise<TenantEntitlements>;
  /** Optional provider transcoding (Cloudflare Stream or Mux) for stored buyer videos. */
  readonly videoProcessing?: Pick<VideoProcessingService, "submitMediaForProcessing">;
}

export interface CollectionService {
  /**
   * Verifies a signed collection link (signature, expiry, and post-erasure revocation) without
   * touching any request body, so upload routes can refuse bad links before buffering bytes.
   */
  assertLinkActive(token: string): Promise<void>;
  /**
   * Resolves a verified-buyer identity from a signed collection link + unrevoked, non-cancelled,
   * non-test order so buyer-authenticated endpoints (e.g. Q&A answers) derive `customerId` from
   * trusted order records rather than caller input.
   */
  resolveVerifiedBuyerByToken(token: string): Promise<{
    readonly tenantId: string;
    readonly customerId: string;
    readonly orderId: string;
    readonly authorDisplayName: string | null;
  }>;
  loadFormByToken(token: string): Promise<CollectionFormView>;
  submitByToken(
    token: string,
    input: CollectionSubmitInput,
  ): Promise<{ readonly reviewId: string; readonly revision: number; readonly created: boolean }>;
  uploadMediaByToken(
    token: string,
    reviewId: string,
    bytes: Uint8Array,
  ): Promise<{
    readonly mediaId: string;
    readonly kind: "image" | "video";
    readonly storageKey: string;
    readonly mimeType: AllowedMediaMime;
    readonly width: number | null;
    readonly height: number | null;
    readonly strippedMetadata: boolean;
    /** Set for a video when provider processing is wired. `failed` keeps the stored upload. */
    readonly videoProcessing?: "processing" | "failed";
  }>;
  submitOnsite(
    publicKey: string,
    input: CollectionSubmitInput & { readonly email?: string },
  ): Promise<{ readonly reviewId: string }>;
}

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Reads the order behind a signed link and refuses it once `customers/redact` has revoked the
 * order's links, or if the order was cancelled or marked as a test order.
 */
async function readLiveOrder(
  db: Pick<Db, "query">,
  tenantId: string,
  orderId: string,
): Promise<ReviewRequestOrderRow> {
  const order = await readRequestOrder(db, tenantId, orderId);
  if (!order || order.revokedAt !== null || order.cancelledAt !== null || order.isTestOrder) {
    throw new ReviewError("not_found");
  }
  return order;
}

const SIGNED_LINK_UNIQUE_INDEX = "review_signed_link_order_product_uniq";

function isSignedLinkDuplicate(error: unknown): boolean {
  return (
    isPgError(error, "23505") &&
    (error as { constraint?: unknown }).constraint === SIGNED_LINK_UNIQUE_INDEX
  );
}

export function createCollectionService(deps: CollectionServiceDeps): CollectionService {
  const { pool, clock, keyring, core, putMediaBlob, getEntitlements, videoProcessing } = deps;

  function verifyToken(token: string) {
    const res = verifyCollectionLinkToken(keyring, token, Math.floor(clock.now().getTime() / 1000));
    if (!res.ok) {
      throw new ReviewError(
        res.error === "expired_token" ? "stale_revision" : "actor_not_allowed",
        { reason: res.error },
      );
    }
    return res;
  }

  return {
    async assertLinkActive(token) {
      const claims = verifyToken(token);
      await withTenantTransaction(pool, claims.tenantId, (db) =>
        readLiveOrder(db, claims.tenantId, claims.orderId),
      );
    },

    async resolveVerifiedBuyerByToken(token) {
      const claims = verifyToken(token);
      return withTenantTransaction(pool, claims.tenantId, async (db) => {
        const order = await readLiveOrder(db, claims.tenantId, claims.orderId);
        if (order.cancelledAt !== null || order.isTestOrder || !order.customerId?.trim()) {
          throw new ReviewError("not_found");
        }
        return {
          tenantId: claims.tenantId,
          customerId: order.customerId.trim(),
          orderId: order.orderId,
          authorDisplayName: order.authorDisplayName,
        };
      });
    },

    async loadFormByToken(token) {
      const claims = verifyToken(token);
      return withTenantTransaction(pool, claims.tenantId, async (db) => {
        const order = await readLiveOrder(db, claims.tenantId, claims.orderId);
        // Strictly returns product titles & images only: never address, price, or email (§5.6).
        return {
          orderId: order.orderId,
          items: order.items.map((item: OrderLineItemMeta) => ({
            lineItemId: item.lineItemId,
            productId: item.productId,
            title: item.title,
            imageUrl: item.imageUrl,
          })),
        };
      });
    },

    async submitByToken(token, input) {
      const claims = verifyToken(token);
      const now = clock.now();

      const context = await withTenantTransaction(pool, claims.tenantId, async (db) => {
        // Serialize submissions per (tenant, order, product) so concurrent first submits observe
        // each other's rate-counter increments and existing-review lookups.
        await db.query(
          "select pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2 || ':' || $3, 0))",
          [claims.tenantId, claims.orderId, input.productId],
        );
        const order = await readLiveOrder(db, claims.tenantId, claims.orderId);
        const matchedItem = order.items.find((i) => i.productId === input.productId);
        if (!matchedItem) throw new ReviewError("invalid_subject", { field: "productId" });

        // Enforce 3 submits/day per (link, product) (§5.6).
        const rate = await incrementCollectionSubmitRate(db, {
          tenantId: claims.tenantId,
          requestId: claims.requestId,
          productId: input.productId,
          dayUtc: utcDay(now),
          maxPerDay: MAX_SUBMITS_PER_LINK_PRODUCT_DAY,
        });
        if (!rate.allowed) {
          throw new ReviewError("command_conflict", { reason: "daily_product_submit_limit" });
        }

        const existing = await findReviewByOrderAndProduct(
          db,
          claims.tenantId,
          claims.orderId,
          input.productId,
        );
        const email =
          order.recipientEmailEnc && order.recipientEmailEncKeyId
            ? decryptTenantText(
                keyring,
                claims.tenantId,
                "order_pii",
                order.recipientEmailEncKeyId,
                order.recipientEmailEnc,
              )
            : undefined;
        return { order, matchedItem, existing, email };
      });

      let reviewId: string;
      let revision: number;
      let created: boolean;

      const content = {
        ...(input.title !== undefined ? { title: input.title } : {}),
        body: input.body,
        rating: input.rating,
      };
      const reviseExisting = async (existingId: string) => {
        const rev = await core.submitRevision(claims.tenantId, existingId, content);
        reviewId = existingId;
        revision = rev.revision;
        created = false;
      };

      if (context.existing) {
        await reviseExisting(context.existing.id);
      } else {
        const displayName = input.authorDisplayName ?? context.order.authorDisplayName ?? undefined;
        const sub = await core
          .submitReview(claims.tenantId, {
            subject: { kind: "product", productId: input.productId },
            content: {
              ...(input.title !== undefined ? { title: input.title } : {}),
              body: input.body,
              rating: input.rating,
            },
            author: {
              ...(context.order.customerId ? { customerId: context.order.customerId } : {}),
              ...(displayName !== undefined ? { displayName } : {}),
              ...(context.email ? { email: context.email } : {}),
            },
            order: {
              orderId: context.order.orderId,
              lineItemId: context.matchedItem.lineItemId,
            },
            source: "request_email",
            collectionMethod: "post_fulfillment",
            verification: {
              status: "verified_buyer",
              method: "signed_link",
              verifiedAt: now,
            },
          })
          .catch(async (error: unknown) => {
            // A concurrent first submit won the unique (order, product) index: become a revision.
            if (!isSignedLinkDuplicate(error)) throw error;
            const winner = await withTenantTransaction(pool, claims.tenantId, (db) =>
              findReviewByOrderAndProduct(db, claims.tenantId, claims.orderId, input.productId),
            );
            if (!winner) throw error;
            return { duplicateOf: winner.id };
          });
        if ("duplicateOf" in sub) {
          await reviseExisting(sub.duplicateOf);
        } else {
          reviewId = sub.reviewId;
          revision = 1;
          created = true;
        }
      }

      // Transition the request row from `sent` -> `submitted` (idempotent if already submitted).
      await withTenantTransaction(pool, claims.tenantId, async (db) => {
        const req = await findRequestById(db, claims.tenantId, claims.requestId);
        if (req && req.state === "sent") {
          const next = requestTransition(req.state, "review_submitted");
          if (next.ok) {
            await updateRequestState(db, {
              tenantId: claims.tenantId,
              requestId: req.id,
              state: next.to,
              exitReason: null,
              submittedAt: now,
            });
          }
        }
      });

      return { reviewId: reviewId!, revision: revision!, created: created! };
    },

    async uploadMediaByToken(token, reviewId, bytes) {
      const claims = verifyToken(token);
      const detected = detectMediaKind(bytes);
      let kind: "image" | "video";
      let extension: string;
      let mimeType: AllowedMediaMime;
      let width: number | null = null;
      let height: number | null = null;
      let uploadBytes: Uint8Array;
      let sha256: string;
      let strippedMetadata = false;

      if (detected === "video") {
        if (getEntitlements) {
          const entitlements = await getEntitlements(claims.tenantId);
          if (!hasCapability(entitlements, "videoReviews")) {
            throw new ReviewError("actor_not_allowed", {
              reason: "plan_entitlement_required",
              capability: "videoReviews",
            });
          }
        }
        const checked = inspectVideoUpload(bytes);
        if (!checked.ok) {
          throw new ReviewError("invalid_content", { reason: checked.error });
        }
        kind = "video";
        extension = checked.extension;
        mimeType = checked.mimeType;
        uploadBytes = bytes;
        sha256 = checked.sha256;
      } else {
        const checked = inspectAndSanitizeImage(bytes);
        if (!checked.ok) {
          throw new ReviewError("invalid_content", { reason: checked.error });
        }
        kind = "image";
        extension = checked.extension;
        mimeType = checked.mimeType;
        width = checked.width;
        height = checked.height;
        uploadBytes = checked.sanitizedBytes;
        sha256 = checked.sha256;
        strippedMetadata = checked.strippedMetadata;
      }

      const now = clock.now();
      const storageKey = `media/${claims.tenantId}/${randomUUID()}.${extension}`;

      const saved = await withTenantTransaction(pool, claims.tenantId, async (db) => {
        await readLiveOrder(db, claims.tenantId, claims.orderId);
        // Lock the owning review row so concurrent media uploads serialize against per-review caps.
        // Refuse erased reviews as 404 (no existence leak) and non-pending reviews as 409 so
        // rejected/unpublished/already-published reviews cannot accumulate unmoderated media.
        const owner = await db.query<{ id: string; state: string }>(
          `select id, state from review where tenant_id = $1 and id = $2 and order_id = $3 and state <> 'erased' for update`,
          [claims.tenantId, reviewId, claims.orderId],
        );
        if (!owner.rows[0]) throw new ReviewError("not_found");
        if (owner.rows[0].state !== "pending") {
          throw new ReviewError("illegal_transition");
        }

        if (kind === "video") {
          const existingVideos = await countMediaForReview(db, claims.tenantId, reviewId, "video");
          if (existingVideos >= MAX_VIDEOS_PER_REVIEW) {
            throw new ReviewError("invalid_content", { reason: "max_videos_exceeded" });
          }
        } else {
          const existingImages = await countMediaForReview(db, claims.tenantId, reviewId, "image");
          if (existingImages >= MAX_IMAGES_PER_REVIEW) {
            throw new ReviewError("invalid_content", { reason: "max_images_exceeded" });
          }
        }

        const inserted = await insertSanitizedMedia(db, {
          tenantId: claims.tenantId,
          reviewId,
          kind,
          storageKey,
          mimeType,
          byteLength: uploadBytes.byteLength,
          sha256,
          width,
          height,
          now,
        });

        await putMediaBlob?.({
          tenantId: claims.tenantId,
          storageKey: inserted.storageKey,
          mimeType,
          bytes: uploadBytes,
        });

        return inserted;
      });

      // After commit: the provider service locks the media row, and its failure must not lose
      // the stored upload. A failed submission leaves the video unprocessed, never unsaved.
      let processing: "processing" | "failed" | undefined;
      if (kind === "video" && videoProcessing) {
        processing = await videoProcessing
          .submitMediaForProcessing(claims.tenantId, {
            reviewId,
            mediaId: saved.mediaId,
            bytes: uploadBytes,
            mimeType,
          })
          .then(
            () => "processing" as const,
            () => "failed" as const,
          );
      }

      return {
        mediaId: saved.mediaId,
        kind,
        storageKey: saved.storageKey,
        mimeType,
        width,
        height,
        strippedMetadata,
        ...(processing ? { videoProcessing: processing } : {}),
      };
    },

    async submitOnsite(publicKey, input) {
      const tenant = await findTenantByPublicKey(pool, publicKey);
      if (!tenant) throw new ReviewError("not_found");
      return core.submitReview(tenant.id, {
        subject: { kind: "product", productId: input.productId },
        content: {
          ...(input.title !== undefined ? { title: input.title } : {}),
          body: input.body,
          rating: input.rating,
        },
        author: {
          ...(input.authorDisplayName ? { displayName: input.authorDisplayName } : {}),
          ...(input.email ? { email: input.email } : {}),
        },
        source: "onsite",
        collectionMethod: "unsolicited",
        verification: { status: "unverified", method: "none" },
      });
    },
  };
}

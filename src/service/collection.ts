import { createHash, randomBytes, randomUUID } from "node:crypto";
import { deriveWorkspaceEmailHmac, type SenderPort } from "@archwayai/sender-port";
import type pg from "pg";
import { trimTrailingSlashes } from "../domain/base-url.ts";
import { allowsCapability, requireCapability, type TenantEntitlements } from "../domain/billing.ts";
import {
  verifyCollectionLinkToken,
  type VerifyCollectionLinkResult,
} from "../domain/collection-link.ts";
import {
  questionsForReview,
  parseAnswers,
  toPublicQuestion,
  type PublicQuestion,
} from "../domain/custom-questions.ts";
import type { Clock } from "../domain/deadline.ts";
import { emailHmacsForAllKeys, isSingleEmailAddress } from "../domain/email.ts";
import {
  escapeHtml,
  resolveEmailTemplate,
  safeHttpsUrl,
  type EmailAccentColor,
} from "../domain/email-template.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  isRatingGatedCopy,
  normalizeIncentiveDisclosureForReward,
  safeProductDisplayTitle,
} from "../domain/incentive-disclosure.ts";
import {
  invitationOffer,
  isProgramOfferable,
  matchesInvitationOffer,
  type CanOfferProgram,
  type IncentiveProgram,
  type InvitationOffer,
} from "../domain/incentives.ts";
import { decryptTenantText, type Keyring } from "../domain/keyring.ts";
import { isLocale, type Locale } from "../domain/locales.ts";
import {
  MAX_IMAGES_PER_REVIEW,
  MAX_VIDEOS_PER_REVIEW,
  detectMediaKind,
  inspectAndSanitizeImage,
  inspectVideoUpload,
  type AllowedMediaMime,
} from "../domain/media-upload.ts";
import { requestTransition } from "../domain/request.ts";
import { DEFAULT_REQUEST_POLICY } from "../domain/reviews-profile.ts";
import { mintUploadToken, verifyUploadToken } from "../domain/upload-token.ts";
import { isUuid } from "../domain/uuid.ts";
import {
  reviewAttributeKeys,
  listCustomQuestions,
  replaceQuestionAttributes,
} from "../store/custom-questions.ts";
import { isPgError, withTenantTransaction, type Db } from "../store/db.ts";
import { getProgram } from "../store/incentives.ts";
import { enqueue } from "../store/outbox.ts";
import { activeProfileRevision, activeRequestPolicy } from "../store/profiles.ts";
import {
  countMediaForReview,
  findReviewByOrderAndProduct,
  findReviewsByOrderAndProducts,
  incrementCollectionSubmitRate,
  insertSanitizedMedia,
  isSuppressedInDb,
  markRequestEngagement,
  readAuthorizedOrderForToken,
  type OrderLineItemMeta,
} from "../store/requests.ts";
import { findActiveTenantByPublicKey, lockTenantLifecycle } from "../store/tenants.ts";
import {
  clearMediaUploadIntentInTx,
  discardMediaBlob,
  reserveMediaUploadIntent,
} from "./media-storage.ts";
import { MANUAL_ORDER_PREFIX } from "./historical-order-backfill.ts";
import type { ReviewCore } from "./review-core.ts";
import { UNCONFIGURED_SENDER_DOMAIN } from "./requests.ts";
import { storefrontRoot } from "../domain/qr-link.ts";
import { reviewableOrder } from "./reviewable-order.ts";
import type { VideoProcessingService } from "./video-processing.ts";

const MAX_SUBMITS_PER_LINK_PRODUCT_DAY = 3;

async function offeredProgram(
  program: IncentiveProgram | null,
  entitlements: TenantEntitlements | undefined,
  promised: InvitationOffer | null | undefined,
  canOfferProgram: CanOfferProgram | undefined,
) {
  if (!isProgramOfferable(program) || !allowsCapability(entitlements, "incentiveCoupons"))
    return null;
  if (promised !== undefined && !matchesInvitationOffer(promised?.ref, program)) return null;
  if (canOfferProgram && !(await canOfferProgram(program.tenantId, program))) return null;
  return program;
}

export interface CollectionFormItem {
  readonly lineItemId: string;
  readonly productId: string;
  readonly title: string;
  /** `https:` only; anything else is null. */
  readonly imageUrl: string | null;
  /** A non-erased review already exists for this order and product. Submitting revises it. */
  readonly alreadyReviewed: boolean;
  /** Opaque target for an eligible review when this invitation is reopened. */
  readonly mediaBinding?: string;
  /** A saved review can rule out an otherwise valid incentive for this product. */
  readonly incentiveEligible?: boolean;
}

/** What the hosted form shows. Holds no tenant id, customer data or email. */
export interface CollectionFormView {
  readonly orderId: string;
  /** The request policy's sender name. */
  readonly storeName: string | null;
  readonly shopUrl?: string;
  readonly accentColor: EmailAccentColor;
  readonly logoUrl: string | null;
  /** The enabled incentive program's FTC disclosure, or null when no reward is offered. */
  readonly incentiveDisclosure: string | null;
  /** Optional reward type so any fallback disclosure matches the offered reward accurately. */
  readonly incentiveRewardType?: string | null;
  /** Links without signed terms use this value only to match the displayed offer to the receipt. */
  readonly incentiveVersion?: string;
  /** The reward needs a photo or video. False whenever no reward is offered. */
  readonly incentiveRequiresMedia: boolean;
  readonly allowVideo: boolean;
  /** The tenant's `widgets.defaultLocale`; absent means English. */
  readonly defaultLocale?: Locale;
  readonly items: readonly CollectionFormItem[];
  /** Enabled custom questions in display order, each with the order's products it is asked on. */
  readonly questions: readonly CollectionFormQuestion[];
}

export type CollectionFormQuestion = PublicQuestion & { readonly forProductIds: readonly string[] };

export interface CollectionSubmitInput {
  readonly productId: string;
  readonly rating: number;
  readonly title?: string | null;
  readonly body: string;
  readonly authorDisplayName?: string;
  /** Answers by attribute key. Absent leaves the review's answers alone and skips validation. */
  readonly customAnswers?: Readonly<Record<string, unknown>>;
  /** The review text's language as the client sent it, already normalized (2-letter code). */
  readonly language?: string;
}

type UploadedMedia = {
  readonly reviewId: string;
  readonly mediaId: string;
  readonly kind: "image" | "video";
  readonly storageKey: string;
  readonly mimeType: AllowedMediaMime;
  readonly width: number | null;
  readonly height: number | null;
  readonly strippedMetadata: boolean;
  /** Set for a video when provider processing is wired. `failed` keeps the stored upload. */
  readonly videoProcessing?: "processing" | "failed";
};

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
  /** Removes a blob stored by `putMediaBlob` whose database row never committed. */
  readonly deleteMediaBlob?: (storageKey: string) => Promise<void>;
  /** Resolves paid capabilities for the current offer and video uploads. */
  readonly getEntitlements?: (tenantId: string) => Promise<TenantEntitlements>;
  /** Whether the coupon provider can create the offered coupon. */
  readonly canOfferProgram?: CanOfferProgram;
  readonly videoProcessing?: Pick<VideoProcessingService, "submitMediaForProcessing">;
  /** With `publicBaseUrl`, on-site reviewers who give an email get a link that can verify them. */
  readonly sender?: Pick<SenderPort, "send">;
  /** Absolute origin that serves `GET /v1/verify-review/:token`. */
  readonly publicBaseUrl?: string;
  readonly defaultSenderDomain?: string;
  /** Matches mail opt-outs keyed by the sender's email hash, as the send-time check does. */
  readonly senderHmacSecret?: string;
}

/** `invalid` covers unknown, expired, erased and inactive-shop links alike. */
export type OnsiteVerificationOutcome = "verified_buyer" | "email_confirmed" | "invalid";

type CollectionMediaTarget = string | { readonly productId: string; readonly binding: string };

export interface CollectionService {
  /**
   * Verifies a signed collection link (signature, expiry, and post-erasure revocation) without
   * touching any request body, so upload routes can refuse bad links before buffering bytes.
   */
  assertLinkActive(token: string): Promise<{ readonly tenantId: string }>;
  /**
   * Cheap read-only check for an upload route: link active, review owned by the link's order and
   * pending or published, and room left for `kind`. `any` only refuses when neither images nor videos
   * have room. Holds no connection or lock after it returns.
   */
  preflightMediaUpload(
    token: string,
    target: CollectionMediaTarget,
    kind: "image" | "video" | "any",
  ): Promise<{ readonly tenantId: string }>;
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
  loadFormByToken(token: string, includeMediaBindings?: boolean): Promise<CollectionFormView>;
  /** True only for an attempt accepted under this exact, still-authorized link and product. */
  hasSubmissionReceipt(token: string, productId: string, commandId: string): Promise<boolean>;
  submitByToken(
    token: string,
    input: CollectionSubmitInput,
    commandId?: string,
  ): Promise<{
    readonly reviewId: string;
    readonly revision: number;
    readonly created: boolean;
    /** Only a new review with a live offer can confirm reward terms. */
    readonly incentiveVersion?: string;
    readonly incentiveStatus?: "offered" | "unavailable" | "reviewed";
  }>;
  uploadMediaByToken(
    token: string,
    target: CollectionMediaTarget,
    bytes: Uint8Array,
  ): Promise<UploadedMedia>;
  /** `uploadToken` lets the reviewer attach media to this one review for 30 minutes. */
  submitOnsite(
    publicKey: string,
    input: CollectionSubmitInput & { readonly email?: string },
  ): Promise<{
    readonly reviewId: string;
    readonly state: "pending" | "published";
    readonly uploadToken: string;
  }>;
  /**
   * Spends an emailed on-site verification link once. The review becomes a verified buyer's only
   * when its confirmed email belongs to a fulfilled order of the reviewed product.
   */
  verifyOnsiteReview(token: string): Promise<OnsiteVerificationOutcome>;
  /**
   * `preflightMediaUpload` for an on-site review: the upload token names this review and the
   * public key's active tenant, and the review is still pending or published.
   */
  preflightOnsiteMediaUpload(
    publicKey: string,
    uploadToken: string,
    reviewId: string,
    kind: "image" | "video" | "any",
  ): Promise<{ readonly tenantId: string }>;
  uploadOnsiteMedia(
    publicKey: string,
    uploadToken: string,
    reviewId: string,
    bytes: Uint8Array,
  ): Promise<UploadedMedia>;
}

// A later order edit can replace a line without changing the product ID.
function receiptDigest(token: string, line: OrderLineItemMeta, variantId?: string): Buffer {
  return createHash("sha256")
    .update(JSON.stringify([token, line.productId, line.lineItemId, variantId]))
    .digest();
}

const ONSITE_VERIFICATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ONSITE_VERIFICATION_TOKEN = /^[A-Za-z0-9_-]{43}$/;

function tokenHash(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

const ONSITE_VERIFICATIONS_PER_EMAIL_DAY = 3;
const ONSITE_VERIFICATION_RATE_WINDOW_MS = 24 * 60 * 60 * 1000;

// Concurrent confirmations, and a signed-link review of the same order, serialize on these rows,
// so the upgrade below sees the review that won.
const LOCK_CANDIDATE_ORDERS = `
  select 1
    from review r
    join review_request_order o on o.tenant_id = r.tenant_id
   where r.tenant_id = $1 and r.id = $2
     and (o.email_hmac = any($3::text[]) or o.retained_email_hmacs && $3::text[])
     and o.items @> jsonb_build_array(jsonb_build_object('productId', r.product_id))
   order by o.order_id
     for no key update of o`;

// The order must have shipped before the review was written, as for imported reviews. A
// merchant's one-off request is not an order, and one order verifies one review per product.
const UPGRADE_TO_VERIFIED_BUYER = `
  with matched as (
    select o.order_id
      from review r
      join review_request_order o on o.tenant_id = r.tenant_id
     where r.tenant_id = $1 and r.id = $2
       and (o.email_hmac = any($3::text[]) or o.retained_email_hmacs && $3::text[])
       and o.order_id not like '${MANUAL_ORDER_PREFIX}%'
       and not o.is_test_order and o.cancelled_at is null and o.revoked_at is null
       and least(o.fulfilled_at, o.delivered_at) <= r.submitted_at
       and o.items @> jsonb_build_array(jsonb_build_object('productId', r.product_id))
       and not exists (
         select 1 from review e
          where e.tenant_id = o.tenant_id and e.order_id = o.order_id
            and e.product_id = r.product_id and e.state <> 'erased'
            and (e.app_verification_status = 'verified_buyer'
                 or e.verification_method in ('signed_link', 'email_confirm')))
     order by least(o.fulfilled_at, o.delivered_at), o.order_id
     limit 1)
  update review r
     set app_verification_status = 'verified_buyer', verification_method = 'email_confirm',
         verified_at = $4, order_id = m.order_id
    from matched m
   where r.tenant_id = $1 and r.id = $2
     and r.state <> 'erased' and r.app_verification_status <> 'verified_buyer'
     and r.author_email_hmac = any($3::text[])
  returning r.product_id as "productId", r.state = 'published' as published`;

interface IssuedVerification {
  readonly id: string;
  readonly token: string;
  readonly storeName: string;
  readonly senderDomain: string | null;
}

function verificationEmail(storeName: string, link: string) {
  const subject = `Confirm your review for ${storeName}`;
  const lead = `Thank you for reviewing a product from ${storeName}.`;
  const ask =
    "Confirm your email address. If it matches an order for this product, your review shows that you bought it.";
  const note = "The link works for 7 days. If you did not write this review, ignore this email.";
  return {
    subject,
    text: `${lead}\n\n${ask}\n\n${link}\n\n${note}\n`,
    html: `<p>${escapeHtml(lead)}</p><p>${escapeHtml(ask)}</p><p><a href="${escapeHtml(link)}">Confirm my email</a></p><p>${escapeHtml(note)}</p>`,
  };
}

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * A signed link outlives the shop that issued it. Locks the tenant row first, as every writer
 * does, and answers `not_found` for an uninstalled or redacting shop, as for a revoked order.
 */
async function lockActiveTenant(db: Db, tenantId: string): Promise<void> {
  if ((await lockTenantLifecycle(db, tenantId)) !== "active") throw new ReviewError("not_found");
}

const SIGNED_LINK_UNIQUE_INDEX = "review_signed_link_order_product_uniq";

function isSignedLinkDuplicate(error: unknown): boolean {
  return (
    isPgError(error, "23505") &&
    (error as { constraint?: unknown }).constraint === SIGNED_LINK_UNIQUE_INDEX
  );
}

/** Who may attach media: a collection link's order, or an upload token (no order). */
type MediaScope =
  | { readonly tenantId: string; readonly orderId: null }
  | (Extract<VerifyCollectionLinkResult, { ok: true }> & { readonly token: string });

// One query for the whole reopened form, or just one product during an upload.
// A link is not proof of an earlier submission. Require its committed receipt.
async function laterMediaTargets(
  db: Db,
  token: string,
  { order, variants }: Awaited<ReturnType<typeof reviewableOrder>>,
  lines: readonly OrderLineItemMeta[],
  lock: boolean,
) {
  const targets = new Map<string, { reviewId: string; binding: string }>();
  if (!lines.length) return targets;
  const digests = lines.map((line) => receiptDigest(token, line, variants.get(line.productId)));
  const { rows } = await db.query<{
    id: string;
    product: string;
    revision: number;
    receipt: Buffer;
  }>(
    `select r.id, r.product_id as product, r.current_revision as revision, i.receipt
       from review r
       join unnest($3::text[], $4::text[], $5::text[], $6::bytea[]) i(product,line,variant,receipt)
         on r.product_id=i.product and r.line_item_id=i.line
        and r.variant_id is not distinct from i.variant
      where r.tenant_id=$1 and r.order_id=$2 and r.verification_method='signed_link'
        and r.state in ('pending','published')
        and exists (select 1 from collection_command c
                    where c.tenant_id=r.tenant_id and c.review_id=r.id and c.link_digest=i.receipt)
      ${lock ? "for update of r" : ""}`,
    [
      order.tenantId,
      order.orderId,
      lines.map((line) => line.productId),
      lines.map((line) => line.lineItemId),
      lines.map((line) => variants.get(line.productId) ?? null),
      digests,
    ],
  );
  for (const row of rows) {
    const binding = createHash("sha256")
      .update(row.receipt)
      .update(JSON.stringify([row.id, row.revision]))
      .digest("base64url");
    targets.set(row.product, { reviewId: row.id, binding });
  }
  return targets;
}

async function assertMediaUploadAllowed(
  db: Db,
  claims: MediaScope,
  target: CollectionMediaTarget,
  kind: "image" | "video" | "any",
  lock: boolean,
  sha256?: string,
): Promise<{
  reviewId: string;
  requiresMediaApproval: boolean;
  duplicate?: { mediaId: string; storageKey: string };
}> {
  await lockActiveTenant(db, claims.tenantId);
  let reviewId: string;
  let requiresMediaApproval = true;
  if (typeof target !== "string") {
    if (claims.orderId === null) throw new ReviewError("not_found");
    const current = await reviewableOrder(db, claims, lock ? "share" : undefined);
    const lines = current.order.items.filter((line) => line.productId === target.productId);
    const eligible = await laterMediaTargets(db, claims.token, current, lines, lock);
    const match = eligible.get(target.productId);
    if (!match || target.binding !== match.binding) throw new ReviewError("not_found");
    reviewId = match.reviewId;
  } else {
    reviewId = target;
    if (claims.orderId !== null) {
      await readAuthorizedOrderForToken(db, claims, lock ? "share" : undefined);
    }
    if (!isUuid(reviewId)) throw new ReviewError("not_found");
    const owner = await db.query<{ state: string; receipted: boolean }>(
      `select state, exists (
          select 1 from collection_command where tenant_id=$1 and review_id=$2
        ) as receipted from review where tenant_id = $1 and id = $2 and state <> 'erased'
         and ($3::text is null or order_id = $3)${lock ? " for update" : ""}`,
      [claims.tenantId, reviewId, claims.orderId],
    );
    if (!owner.rows[0]) throw new ReviewError("not_found");
    // Either endpoint may win the review lock for a receipted submission.
    // Use the same approval and retry rules regardless of arrival order.
    const { state, receipted } = owner.rows[0];
    requiresMediaApproval = receipted;
    if (state !== "pending" && state !== "published") throw new ReviewError("illegal_transition");
  }

  if (requiresMediaApproval && sha256) {
    const { rows } = await db.query<{ mediaId: string; storageKey: string; status: string }>(
      `select m.id as "mediaId", m.storage_key as "storageKey", m.status
           from review_media m join review_media_blob b
             on b.tenant_id=m.tenant_id and b.media_id=m.id
          where m.tenant_id=$1 and m.review_id=$2 and m.kind=$3 and b.sha256=$4
          order by m.status='rejected' limit 1`,
      [claims.tenantId, reviewId, kind, sha256],
    );
    const duplicate = rows[0];
    if (duplicate?.status === "rejected") throw new ReviewError("illegal_transition");
    if (duplicate) return { reviewId, requiresMediaApproval, duplicate };
  }

  if (kind === "any") {
    const images = await countMediaForReview(db, claims.tenantId, reviewId, "image");
    if (
      images >= MAX_IMAGES_PER_REVIEW &&
      (await countMediaForReview(db, claims.tenantId, reviewId, "video")) >= MAX_VIDEOS_PER_REVIEW
    )
      throw new ReviewError("invalid_content", { reason: "max_media_exceeded" });
  } else {
    const limit = kind === "image" ? MAX_IMAGES_PER_REVIEW : MAX_VIDEOS_PER_REVIEW;
    if ((await countMediaForReview(db, claims.tenantId, reviewId, kind)) >= limit)
      throw new ReviewError("invalid_content", {
        reason: kind === "image" ? "max_images_exceeded" : "max_videos_exceeded",
      });
  }
  return { reviewId, requiresMediaApproval };
}

export function createCollectionService(deps: CollectionServiceDeps): CollectionService {
  const { pool, clock, keyring, core, putMediaBlob, getEntitlements, videoProcessing } = deps;
  const { sender, publicBaseUrl } = deps;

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

  /**
   * Validates `answers` against the questions asked on `productId` and replaces the review's
   * answers, inside the review's own transaction so a refusal rolls the review back too.
   */
  async function writeCustomAnswers(
    db: Db,
    tenantId: string,
    reviewId: string,
    productId: string,
    answers: Readonly<Record<string, unknown>>,
    variantId?: string,
  ): Promise<void> {
    const { questions, otherRows } = questionsForReview(
      await listCustomQuestions(db, tenantId),
      productId,
      variantId,
      (await reviewAttributeKeys(db, tenantId, [reviewId])).get(reviewId),
    );
    const parsed = parseAnswers(questions, answers, otherRows);
    if (!parsed.ok) {
      throw new ReviewError("invalid_content", {
        reason: "invalid_custom_answers",
        issues: parsed.error,
      });
    }
    await replaceQuestionAttributes(db, tenantId, reviewId, questions, parsed.value, clock.now());
  }

  function answerHooks(tenantId: string, input: CollectionSubmitInput, variantId?: string) {
    const answers = input.customAnswers;
    if (answers === undefined) return {};
    return {
      writeInTx: (db: Db, reviewId: string) =>
        writeCustomAnswers(db, tenantId, reviewId, input.productId, answers, variantId),
    };
  }

  /**
   * Stores only the token's hash, in the review's own transaction. Issues nothing to a suppressed
   * address, or to one that already got its daily share of links, so the form cannot flood an inbox.
   */
  async function issueOnsiteVerification(
    db: Db,
    tenantId: string,
    reviewId: string,
    email: string,
  ): Promise<IssuedVerification | undefined> {
    const hmacs = emailHmacsForAllKeys(keyring, tenantId, email);
    const hexes = hmacs.map((h) => h.hmac);
    const senderHash = deps.senderHmacSecret
      ? deriveWorkspaceEmailHmac(deps.senderHmacSecret, tenantId, email)
      : null;
    if (await isSuppressedInDb(db, tenantId, hexes, null, senderHash)) return undefined;
    const now = clock.now();
    await db.query(
      "select pg_advisory_xact_lock(hashtextextended($1::uuid::text || ':onsite-verification:' || $2, 0))",
      [tenantId, hexes[0]],
    );
    const { rows: recent } = await db.query<{ n: number }>(
      `select count(*)::int as n from review_onsite_verification
        where tenant_id = $1 and created_at > $2
          and email_hmac = any($3::bytea[])`,
      [
        tenantId,
        new Date(now.getTime() - ONSITE_VERIFICATION_RATE_WINDOW_MS),
        hexes.map((h) => Buffer.from(h, "hex")),
      ],
    );
    if ((recent[0]?.n ?? 0) >= ONSITE_VERIFICATIONS_PER_EMAIL_DAY) return undefined;
    const id = randomUUID();
    const token = randomBytes(32).toString("base64url");
    await db.query(
      `insert into review_onsite_verification(id, tenant_id, review_id, token_hash, email_hmac,
         email_hmacs, expires_at, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        id,
        tenantId,
        reviewId,
        tokenHash(token),
        Buffer.from(hmacs[0]!.hmac, "hex"),
        hexes,
        new Date(now.getTime() + ONSITE_VERIFICATION_TTL_MS),
        now,
      ],
    );
    const policy =
      (await activeRequestPolicy(db, tenantId))?.config ??
      (await activeProfileRevision(db, tenantId))?.profile.requestPolicy ??
      DEFAULT_REQUEST_POLICY;
    return {
      id,
      token,
      storeName: policy.senderName ?? "our store",
      senderDomain: policy.senderDomain,
    };
  }

  async function sendOnsiteVerification(
    tenantId: string,
    toEmail: string,
    issued: IssuedVerification,
    language: string | undefined,
  ): Promise<void> {
    if (!sender || !publicBaseUrl) return;
    const lang = language && isLocale(language) ? `?lang=${language}` : "";
    const link = `${trimTrailingSlashes(publicBaseUrl)}/v1/verify-review/${issued.token}${lang}`;
    const email = verificationEmail(issued.storeName, link);
    const result = await sender.send({
      idempotencyKey: `onsite-verification:${issued.id}`,
      workspaceId: tenantId,
      tenantKey: tenantId,
      stream: "transactional",
      toEmail,
      fromName: issued.storeName,
      fromEmail: `reviews@${issued.senderDomain ?? deps.defaultSenderDomain ?? UNCONFIGURED_SENDER_DOMAIN}`,
      ...email,
      metadata: { sourceApp: "reviews" },
    });
    if (!result.ok) console.error(`On-site review verification email not sent: ${result.status}`);
  }

  async function onsiteScope(
    publicKey: string,
    uploadToken: string,
    reviewId: string,
  ): Promise<MediaScope> {
    const nowSec = Math.floor(clock.now().getTime() / 1000);
    const claims = verifyUploadToken(keyring, uploadToken, reviewId, nowSec);
    if (!claims) throw new ReviewError("actor_not_allowed", { reason: "invalid_upload_token" });
    const tenant = await findActiveTenantByPublicKey(pool, publicKey);
    if (!tenant) throw new ReviewError("not_found");
    if (tenant.id !== claims.tenantId) {
      throw new ReviewError("actor_not_allowed", { reason: "invalid_upload_token" });
    }
    return { tenantId: tenant.id, orderId: null };
  }

  async function preflight(
    scope: MediaScope,
    target: CollectionMediaTarget,
    kind: "image" | "video" | "any",
  ): Promise<{ readonly tenantId: string }> {
    await withTenantTransaction(pool, scope.tenantId, (db) =>
      assertMediaUploadAllowed(db, scope, target, kind, false),
    );
    return { tenantId: scope.tenantId };
  }

  async function uploadMedia(
    claims: MediaScope,
    target: CollectionMediaTarget,
    bytes: Uint8Array,
  ): Promise<UploadedMedia> {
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
      requireCapability(await getEntitlements?.(claims.tenantId), "videoReviews");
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

    const { reviewId, duplicate } = await withTenantTransaction(pool, claims.tenantId, (db) =>
      assertMediaUploadAllowed(db, claims, target, kind, false, sha256),
    );
    const attributes = { reviewId, kind, mimeType, width, height, strippedMetadata };
    if (duplicate)
      return { mediaId: duplicate.mediaId, storageKey: duplicate.storageKey, ...attributes };

    let reservedGeneration: string | null = null;
    if (putMediaBlob) {
      const reserved = await reserveMediaUploadIntent(deps, claims.tenantId, storageKey);
      if (!reserved) throw new ReviewError("not_found");
      reservedGeneration = reserved.lifecycleGeneration;
      try {
        await putMediaBlob({ tenantId: claims.tenantId, storageKey, mimeType, bytes: uploadBytes });
      } catch (error) {
        await discardMediaBlob(deps, claims.tenantId, storageKey);
        throw error;
      }
    }

    let saved: { readonly mediaId: string; readonly storageKey: string };
    try {
      saved = await withTenantTransaction(pool, claims.tenantId, async (db) => {
        const final = await assertMediaUploadAllowed(db, claims, target, kind, true, sha256);
        if (claims.orderId !== null) verifyToken(claims.token);
        if (reviewId !== final.reviewId) throw new ReviewError("not_found");
        if (final.duplicate) return final.duplicate;
        if (reservedGeneration !== null) {
          const { rows: genRows } = await db.query<{ generation: string }>(
            `select lifecycle_generation::text as generation from tenant where id = $1`,
            [claims.tenantId],
          );
          if (genRows[0]?.generation !== reservedGeneration) throw new ReviewError("not_found");
          // Claim the live upload intent BEFORE inserting `review_media`: if the intent expired or
          // was reconciled into `media_deletion_outbox`, abort so the review never points to a blob
          // already scheduled for deletion.
          const intentClaimed = await clearMediaUploadIntentInTx(
            db,
            claims.tenantId,
            storageKey,
            clock.now(),
          );
          if (!intentClaimed) {
            throw new ReviewError("illegal_transition", { reason: "upload_intent_expired" });
          }
        }
        const inserted = await insertSanitizedMedia(db, {
          requiresMediaApproval: final.requiresMediaApproval,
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
        return inserted;
      });
    } catch (error) {
      if (putMediaBlob) await discardMediaBlob(deps, claims.tenantId, storageKey);
      throw error;
    }

    if (saved.storageKey !== storageKey) {
      if (putMediaBlob) await discardMediaBlob(deps, claims.tenantId, storageKey);
      return { mediaId: saved.mediaId, storageKey: saved.storageKey, ...attributes };
    }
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
      storageKey: saved.storageKey,
      ...attributes,
      ...(processing ? { videoProcessing: processing } : {}),
    };
  }
  return {
    async preflightMediaUpload(token, target, kind) {
      return preflight({ ...verifyToken(token), token }, target, kind);
    },

    async preflightOnsiteMediaUpload(publicKey, uploadToken, reviewId, kind) {
      return preflight(await onsiteScope(publicKey, uploadToken, reviewId), reviewId, kind);
    },

    async uploadOnsiteMedia(publicKey, uploadToken, reviewId, bytes) {
      return uploadMedia(await onsiteScope(publicKey, uploadToken, reviewId), reviewId, bytes);
    },

    async assertLinkActive(token) {
      const claims = verifyToken(token);
      await withTenantTransaction(pool, claims.tenantId, async (db) => {
        await lockActiveTenant(db, claims.tenantId);
        await readAuthorizedOrderForToken(db, claims);
      });
      return { tenantId: claims.tenantId };
    },

    async resolveVerifiedBuyerByToken(token) {
      const claims = verifyToken(token);
      return withTenantTransaction(pool, claims.tenantId, async (db) => {
        await lockActiveTenant(db, claims.tenantId);
        const order = await readAuthorizedOrderForToken(db, claims);
        if (!order.customerId?.trim()) {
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

    async loadFormByToken(token, includeMediaBindings = false) {
      const claims = verifyToken(token);
      const { tenantId, orderId } = claims;
      // Resolve billing before the final order and program read, without holding a connection.
      const entitlements = await getEntitlements?.(tenantId);
      const {
        order,
        policy,
        defaultLocale,
        shopUrl,
        program,
        reviewed,
        questions,
        variants,
        storedKeys,
        mediaTargets,
      } = await withTenantTransaction(pool, tenantId, async (db) => {
        await lockActiveTenant(db, tenantId);
        const current = await reviewableOrder(db, claims);
        const { order: live, profile } = current;
        const existingReviews = await findReviewsByOrderAndProducts(
          db,
          tenantId,
          orderId,
          live.items.map((item) => item.productId),
        );
        const definitions = await listCustomQuestions(db, tenantId);
        return {
          order: live,
          variants: current.variants,
          policy: current.policy,
          defaultLocale: profile?.widgets.defaultLocale,
          shopUrl: profile ? storefrontRoot(profile.host)?.href : undefined,
          program: await getProgram(db, tenantId),
          reviewed: existingReviews,
          mediaTargets:
            includeMediaBindings && existingReviews.size
              ? await laterMediaTargets(db, token, current, live.items, false)
              : undefined,
          questions: definitions,
          storedKeys: await reviewAttributeKeys(
            db,
            tenantId,
            definitions.length === 0
              ? []
              : Array.from(existingReviews.values(), (review) => review.id),
          ),
        };
      });
      const productsByQuestion = new Map<string, string[]>();
      for (const { productId } of order.items) {
        const existing = reviewed.get(productId);
        const variant = variants.get(productId);
        const selected = questionsForReview(
          questions,
          productId,
          existing && existing.variantId !== variant ? undefined : variant,
          existing && storedKeys.get(existing.id),
        );
        for (const { attributeKey } of selected.questions) {
          const ids = productsByQuestion.get(attributeKey);
          if (ids) ids.push(productId);
          else productsByQuestion.set(attributeKey, [productId]);
        }
      }
      const incentive = await offeredProgram(
        program,
        entitlements,
        claims.offer,
        deps.canOfferProgram,
      );
      const ref = incentive ? invitationOffer(incentive).ref : null;
      const items = order.items.map((item: OrderLineItemMeta) => {
        const existing = reviewed.get(item.productId);
        const target = mediaTargets?.get(item.productId);
        const matches =
          !existing ||
          (!existing.awardBlocked &&
            (existing.offerRef === null
              ? claims.offer === undefined
              : incentive !== null && matchesInvitationOffer(existing.offerRef, incentive)));
        return {
          lineItemId: item.lineItemId,
          productId: item.productId,
          title: safeProductDisplayTitle(item.title, "Your item"),
          imageUrl: safeHttpsUrl(item.imageUrl),
          alreadyReviewed: !!existing,
          ...(target && existing?.id === target.reviewId ? { mediaBinding: target.binding } : {}),
          ...(claims.offer !== undefined || !matches
            ? { incentiveEligible: !!incentive && matches }
            : {}),
        };
      });
      const reward = items.some((item) => item.incentiveEligible !== false) ? incentive : null;
      const template = resolveEmailTemplate(policy.emailTemplate);
      const rawDisclosure = reward?.disclosureText?.trim() || null;
      const safeDisclosure =
        rawDisclosure && reward
          ? normalizeIncentiveDisclosureForReward(rawDisclosure, {
              rewardType: reward.rewardType,
              rewardValue: reward.rewardValue,
              currencyCode: reward.currencyCode,
              minOrderCents: reward.minOrderCents,
              requireMedia: reward.requireMedia,
            })
          : null;
      const safeStoreName =
        policy.senderName && !isRatingGatedCopy(policy.senderName) ? policy.senderName : null;
      const view = {
        orderId: order.orderId,
        storeName: safeStoreName,
        accentColor: template.accentColor,
        logoUrl: template.logoUrl,
        ...(includeMediaBindings && shopUrl ? { shopUrl } : {}),
        incentiveDisclosure: safeDisclosure,
        ...(claims.offer === undefined && reward && ref ? { incentiveVersion: ref } : {}),
        incentiveRequiresMedia: reward?.requireMedia ?? false,
        allowVideo: allowsCapability(entitlements, "videoReviews"),
        ...(defaultLocale ? { defaultLocale } : {}),
        items,
        questions: questions
          .map((question) => ({
            ...toPublicQuestion(question),
            forProductIds: productsByQuestion.get(question.attributeKey) ?? [],
          }))
          .filter((question) => question.forProductIds.length > 0),
      };
      // Opening the form counts as a click on the first request. The form does not wait for this note.
      void withTenantTransaction(pool, tenantId, (db) =>
        markRequestEngagement(db, tenantId, orderId, "clicked", clock.now()),
      ).catch(() => console.error("The click on a review request could not be recorded"));
      return view;
    },

    async hasSubmissionReceipt(token, productId, commandId) {
      const claims = verifyToken(token);
      if (!isUuid(commandId)) throw new ReviewError("invalid_command_id");
      return withTenantTransaction(pool, claims.tenantId, async (db) => {
        await lockActiveTenant(db, claims.tenantId);
        const { order, variants } = await reviewableOrder(db, claims, "share");
        const line = order.items.find((item) => item.productId === productId);
        if (!line) throw new ReviewError("not_found");
        const result = await db.query(
          `select 1 from collection_command c
           join review r on r.tenant_id=c.tenant_id and r.id=c.review_id
           where c.tenant_id=$1 and c.command_id=$2 and c.link_digest=$3
             and r.order_id=$4 and r.product_id=$5 and r.state <> 'erased'`,
          [
            claims.tenantId,
            commandId,
            receiptDigest(token, line, variants.get(line.productId)),
            order.orderId,
            productId,
          ],
        );
        return result.rowCount === 1;
      });
    },

    async submitByToken(token, input, commandId) {
      const claims = verifyToken(token);
      if (commandId !== undefined && !isUuid(commandId))
        throw new ReviewError("invalid_command_id");
      const now = clock.now();

      const entitlements =
        claims.offer === null ? undefined : await getEntitlements?.(claims.tenantId);
      const context = await withTenantTransaction(pool, claims.tenantId, async (db) => {
        await lockActiveTenant(db, claims.tenantId);
        await db.query(
          "select pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2 || ':' || $3, 0))",
          [claims.tenantId, claims.orderId, input.productId],
        );
        const { order, variants } = await reviewableOrder(db, claims);
        const matchedItem = order.items.find((i) => i.productId === input.productId);
        if (!matchedItem) throw new ReviewError("invalid_subject", { field: "productId" });

        if (commandId) {
          const prior = await db.query(
            "select 1 from collection_command where tenant_id=$1 and command_id=$2",
            [claims.tenantId, commandId],
          );
          if (prior.rowCount)
            throw new ReviewError("command_conflict", { reason: "duplicate_submission" });
        }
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
        return {
          order,
          matchedItem,
          existing,
          email,
          variantId: variants.get(matchedItem.productId),
          program: claims.offer === null ? null : await getProgram(db, claims.tenantId),
        };
      });

      let reviewId: string;
      let revision: number;
      let created: boolean;

      const content = {
        ...(input.title !== undefined ? { title: input.title } : {}),
        body: input.body,
        rating: input.rating,
      };
      const assertInTx = async (db: Db) => {
        const { order, variants } = await reviewableOrder(db, claims, "share");
        if (
          order.customerId !== context.order.customerId ||
          order.emailHmac !== context.order.emailHmac
        ) {
          throw new ReviewError("not_found");
        }
        const bound = order.items.some(
          (item) =>
            item.productId === input.productId &&
            item.lineItemId === context.matchedItem.lineItemId &&
            variants.get(item.productId) === context.variantId,
        );
        if (!bound) throw new ReviewError("invalid_subject", { field: "productId" });
      };
      const hooksFor = (variantId?: string) => ({
        assertInTx,
        async writeInTx(db: Db, savedReviewId: string) {
          if (commandId) {
            // Concurrent callers can both pass preflight. Only the winning transaction
            // may commit its revision, screening, custom answers and downstream events.
            const saved = await db.query(
              `insert into collection_command(tenant_id,command_id,link_digest,review_id)
               values ($1,$2,$3,$4) on conflict (tenant_id,command_id) do nothing`,
              [
                claims.tenantId,
                commandId,
                receiptDigest(token, context.matchedItem, context.variantId),
                savedReviewId,
              ],
            );
            if (!saved.rowCount)
              throw new ReviewError("command_conflict", { reason: "duplicate_submission" });
          }
          await answerHooks(claims.tenantId, input, variantId).writeInTx?.(db, savedReviewId);
          // The buyer can submit after the provider starts delivery but before it
          // acknowledges the send. Keep the earliest acceptance on that exact
          // first-send claim. Only the sender can confirm a scheduled invitation.
          const next = requestTransition("sent", "review_submitted");
          if (next.ok && isUuid(claims.requestId)) {
            await db.query(
              `update request
               set state = case when state='sent' then $4::request_state else state end,
                   submitted_at=$5
               where tenant_id=$1 and id=$2 and order_id=$3 and email_hmac is not null
                 and submitted_at is null
                 and (state='sent' or (state='scheduled' and step='first' and sent_at <= $5))`,
              [claims.tenantId, claims.requestId, claims.orderId, next.to, now],
            );
          }
        },
      });
      const reviseExisting = async (existingId: string, variantId: string | null) => {
        if (variantId !== null && variantId !== context.variantId)
          throw new ReviewError("invalid_subject", { field: "variantId" });
        const rev = await core.submitRevision(
          claims.tenantId,
          existingId,
          content,
          hooksFor(variantId ?? undefined),
        );
        reviewId = existingId;
        revision = rev.revision;
        created = false;
      };

      const offer = await offeredProgram(
        context.program,
        entitlements,
        claims.offer,
        deps.canOfferProgram,
      );
      if (context.existing) {
        await reviseExisting(context.existing.id, context.existing.variantId);
      } else {
        // What the shopper saw and what can still be awarded are separate facts.
        const original =
          claims.offer === undefined ? (offer ? invitationOffer(offer) : null) : claims.offer;
        const displayName = input.authorDisplayName ?? context.order.authorDisplayName ?? undefined;
        const sub = await core
          .submitReview(
            claims.tenantId,
            {
              subject: {
                kind: "product",
                productId: input.productId,
                ...(context.variantId ? { variantId: context.variantId } : {}),
              },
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
              ...(input.language ? { language: input.language } : {}),
              incentive: {
                kind: original?.kind ?? "none",
                disclosed: original !== null,
                ...(original ? { offerRef: original.ref } : {}),
                ...(!offer ? { awardBlocked: true } : {}),
              },
              source: claims.channel === "sms" ? "request_sms" : "request_email",
              collectionMethod: "post_fulfillment",
              // A merchant's manual request names no real purchase (FTC 16 CFR 465).
              verification: context.order.orderId.startsWith(MANUAL_ORDER_PREFIX)
                ? { status: "unverified", method: "signed_link" }
                : { status: "verified_buyer", method: "signed_link", verifiedAt: now },
            },
            hooksFor(context.variantId),
          )
          .catch(async (error: unknown) => {
            if (!isSignedLinkDuplicate(error)) throw error;
            const winner = await withTenantTransaction(pool, claims.tenantId, (db) =>
              findReviewByOrderAndProduct(db, claims.tenantId, claims.orderId, input.productId),
            );
            if (!winner) throw error;
            return { duplicateOf: winner.id, variantId: winner.variantId };
          });
        if ("duplicateOf" in sub) {
          await reviseExisting(sub.duplicateOf, sub.variantId);
        } else {
          reviewId = sub.reviewId;
          revision = 1;
          created = true;
        }
      }

      const result = { reviewId: reviewId!, revision: revision!, created: created! };
      return {
        ...result,
        ...(claims.offer === undefined && offer
          ? { incentiveVersion: invitationOffer(offer).ref }
          : {}),
        incentiveStatus: !offer ? "unavailable" : result.created ? "offered" : "reviewed",
      };
    },

    async uploadMediaByToken(token, target, bytes) {
      return uploadMedia({ ...verifyToken(token), token }, target, bytes);
    },

    async submitOnsite(publicKey, input) {
      const tenant = await findActiveTenantByPublicKey(pool, publicKey);
      if (!tenant) throw new ReviewError("not_found");
      const verifyEmail =
        sender && publicBaseUrl && input.email && isSingleEmailAddress(input.email)
          ? input.email
          : undefined;
      const answers = answerHooks(tenant.id, input).writeInTx;
      let issued: IssuedVerification | undefined;
      const { reviewId, state } = await core.submitReview(
        tenant.id,
        {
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
          ...(input.language ? { language: input.language } : {}),
          source: "onsite",
          collectionMethod: "unsolicited",
          verification: { status: "unverified", method: "none" },
        },
        verifyEmail
          ? {
              async writeInTx(db, savedReviewId) {
                await answers?.(db, savedReviewId);
                issued = await issueOnsiteVerification(db, tenant.id, savedReviewId, verifyEmail);
              },
            }
          : answers
            ? { writeInTx: answers }
            : {},
      );
      if (verifyEmail && issued) {
        await sendOnsiteVerification(tenant.id, verifyEmail, issued, input.language).catch(() =>
          console.error("On-site review verification email failed"),
        );
      }
      const nowSec = Math.floor(clock.now().getTime() / 1000);
      return {
        reviewId,
        state,
        uploadToken: mintUploadToken(keyring, { tenantId: tenant.id, reviewId }, nowSec),
      };
    },

    async verifyOnsiteReview(token) {
      if (!ONSITE_VERIFICATION_TOKEN.test(token)) return "invalid";
      const hashed = tokenHash(token);
      const { rows } = await pool.query<{ tenantId: string | null }>(
        `select public.lookup_onsite_verification_tenant($1) as "tenantId"`,
        [hashed],
      );
      const tenantId = rows[0]?.tenantId;
      if (!tenantId) return "invalid";
      return withTenantTransaction(
        pool,
        tenantId,
        async (db): Promise<OnsiteVerificationOutcome> => {
          if ((await lockTenantLifecycle(db, tenantId)) !== "active") return "invalid";
          const now = clock.now();
          const { rows: found } = await db.query<{
            id: string;
            reviewId: string;
            expiresAt: Date;
            verifiedAt: Date | null;
            emailHmacs: string[];
          }>(
            `select v.id, v.review_id as "reviewId", v.expires_at as "expiresAt",
                  v.verified_at as "verifiedAt",
                  coalesce(v.email_hmacs, array[encode(v.email_hmac, 'hex')]) as "emailHmacs"
             from review_onsite_verification v
             join review r on r.tenant_id = v.tenant_id and r.id = v.review_id
            where v.tenant_id = $1 and v.token_hash = $2 and r.state <> 'erased'
              for update of v`,
            [tenantId, hashed],
          );
          const link = found[0];
          if (!link) return "invalid";
          if (link.verifiedAt === null) {
            if (link.expiresAt <= now) return "invalid";
            await db.query(
              "update review_onsite_verification set verified_at = $3 where tenant_id = $1 and id = $2",
              [tenantId, link.id, now],
            );
            await db.query(LOCK_CANDIDATE_ORDERS, [tenantId, link.reviewId, link.emailHmacs]);
            const { rows: upgraded } = await db.query<{ productId: string; published: boolean }>(
              UPGRADE_TO_VERIFIED_BUYER,
              [tenantId, link.reviewId, link.emailHmacs, now],
            );
            const upgrade = upgraded[0];
            if (upgrade?.published) {
              await enqueue(db, {
                tenantId,
                reviewId: link.reviewId,
                productId: upgrade.productId,
                cause: "publish_revision",
                decisionId: null,
                now,
              });
            }
          }
          const { rows: review } = await db.query<{ buyer: boolean }>(
            `select app_verification_status = 'verified_buyer' as buyer
             from review where tenant_id = $1 and id = $2`,
            [tenantId, link.reviewId],
          );
          return review[0]?.buyer ? "verified_buyer" : "email_confirmed";
        },
      );
    },
  };
}

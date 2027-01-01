import { createHmac } from "node:crypto";
import type pg from "pg";
import { requireLead, type Actor } from "../domain/actor.ts";
import {
  bodyHash,
  isSafeKey,
  MAX_BODY_CHARS,
  MAX_TITLE_CHARS,
  parseAuthorDisplayName,
  parseReviewContent,
  type ReviewContent,
} from "../domain/content.ts";
import { deadlineSince, isOverdue, type Clock } from "../domain/deadline.ts";
import {
  type DecisionRecord,
  parseDecisionCommand,
  type DecisionCommand,
  type DecisionLookup,
} from "../domain/decision.ts";
import { emailHmac, emailHmacsForKeys } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import { reconcileExpiredMediaUploadIntentsInTx } from "./media-storage.ts";
import { replyMailKeys } from "./reply-mail-key.ts";
import { lockTenantConfig } from "../store/config-v1.ts";
import { assertTenantConfigWithinLimitsInTx } from "./config-limits.ts";
import { feedTransition, type FeedEvent } from "../domain/feed.ts";
import {
  computeIntegrityFromGroups,
  type IntegrityOptions,
  type IntegrityReport,
} from "../domain/integrity.ts";
import type { Keyring } from "../domain/keyring.ts";
import { preserveErasedOrderReward } from "../store/incentives.ts";
import type { ModerationAlertRecord } from "../domain/moderation-alerts.ts";
import {
  DEFAULT_PUBLISH_POLICY,
  policyOptions,
  type PublishPolicyConfig,
} from "../domain/policy.ts";
import {
  checkedPolicy,
  diffConfig,
  exportConfig,
  type ConfigApproval,
  type ConfigExport,
  type ConfigPlan,
} from "../domain/review-config.ts";
import {
  DEFAULT_REQUEST_POLICY,
  DEFAULT_REVIEWS_PROFILE,
  canonicalJson,
  diffProfile,
  exportProfile as buildProfileExport,
  type ProfileApproval,
  type ProfileExport,
  type ProfilePlan,
  type ReviewsProfileV1,
} from "../domain/reviews-profile.ts";
import { isUuid } from "../domain/uuid.ts";
import { detectLanguage, normalizeLanguageTag } from "../domain/locales.ts";
import {
  DECIDED_STATES,
  publicationTransition,
  type PublicationEvent,
  type PublicationState,
} from "../domain/publication.ts";
import {
  checkEvidence,
  clipText,
  displayEvidence,
  feedEventForRemoval,
} from "../domain/reasons.ts";
import {
  flagTransition,
  runScreening,
  screeningTransition,
  type FlagEvent,
} from "../domain/screening.ts";
import {
  parseMediaModerationCommand,
  type BlindRevisionView,
  type DecidedRevisionView,
  type FlagView,
  type MediaStatus,
  type ModerationItem,
  type ModerationMediaView,
  type PublishedContextView,
} from "../domain/views.ts";
import { applyStoreRatingSummaryDelta, refreshStoreRatingSummary } from "../store/checkout-cro.ts";
import { deleteCustomQuestionsForTenant } from "../store/custom-questions.ts";
import {
  bindTenantScope,
  isPgError,
  withRepeatableReadTenantTransaction,
  withTenantTransaction,
  withTransaction,
  type Db,
} from "../store/db.ts";
import { productList, type ListedProduct } from "../store/product-list.ts";
import { storedProductNames } from "../store/product-names.ts";
import { REVIEW_EXPORT_PAGE_ROWS } from "../domain/review-export.ts";
import {
  decidedReviewPage,
  decidedRatingSnapshot,
  decidedReviewExport,
  decidedReviewExportPage,
  decidedReviewReplyStats,
  decidedReviewReplyPage,
  MAX_DECIDED_RESPONSE_BYTES,
  type DecidedReviewFilter,
  type DecidedReviewPage,
  type DecidedReviewReplyPage,
} from "../store/decided-reviews.ts";
import {
  decisionByCommandId,
  decisionById,
  decisionHistory,
  decisionsForReview,
  effectiveReviewDecisionId,
  insertDecision,
  revisionWasRejected,
} from "../store/decisions.ts";
import { sameWidgetTheme } from "../domain/widget-theme.ts";
import {
  enqueue,
  enqueueRatingSyncForRatedProducts,
  enqueueWidgetThemeRefresh,
  listOutbox,
  markDone,
  ERASURE_BLOCKING_JOB_SQL,
  openJobsForReview,
  type OutboxCause,
  type OutboxJob,
  type OutboxKind,
} from "../store/outbox.ts";
import { listModerationAlerts, recordDueModerationAlerts } from "../store/moderation-alerts.ts";
import {
  hasLeasedDelivery,
  hasLeasedDeliveryForReview,
  scrubDeliveriesForErasure,
  stopTenantDeliveries,
} from "../store/webhooks-and-billing.ts";
import {
  deleteTenantIntegrations,
  hasLeasedIntegrationDelivery,
  hasLeasedIntegrationDeliveryForReview,
  scrubDeliveriesForErasure as scrubIntegrationDeliveriesForErasure,
  stopTenantIntegrationDeliveries,
} from "../store/ecosystem-integrations.ts";
import {
  adminMediaBlobRef,
  queueRow,
  queueRows,
  MAX_QUEUE_ITEMS,
  MAX_QUEUE_RESPONSE_BYTES,
  takeWithinByteBudget,
  erasedAt,
  integrityGroupStats,
  overdueCandidates,
  reviewForDecidedView,
  revisionWithRating,
  timelineRevisions,
  type AdminMediaBlobRef,
  type QueueRow,
} from "../store/reads.ts";
import {
  DEFAULT_REMOVAL_PAGE_SIZE,
  enqueueEraseRemoval,
  enqueueShopRedactionRemovals,
  openRemovalDeliveries,
} from "../store/retail-syndication.ts";
import { deleteFlowDeliveriesForReview } from "../store/shopify-flow-deliveries.ts";
import { getProgram as readIncentiveProgram } from "../store/incentives.ts";
import { reconcileWidgetRefreshJob } from "../store/widget-refresh.ts";
import {
  DEFAULT_EMAIL_TEMPLATE,
  assembledEmailCopyIsRatingGated,
} from "../domain/email-template.ts";
import { assembledSmsCopyIsRatingGated } from "../domain/sms-settings.ts";
import {
  duplicateExists,
  feedState,
  flagsFor,
  insertFeedEntry,
  insertReview,
  insertRevision,
  insertScreening,
  flagIsCited,
  flagOwner,
  lockFlag,
  lockReview,
  revisionText,
  setFeedState,
  setFlagStatus,
  clearHeldBack,
  setReviewState,
  type ReviewRow,
} from "../store/reviews.ts";
import {
  lockImportTombstones,
  tombstoneHits,
  writeTombstones,
  type TombstoneHits,
  type TombstoneProbe,
} from "../store/tombstones.ts";
import {
  activeProfileRevision,
  activeRequestPolicy,
  insertProfileRevision,
  insertRequestPolicy,
  readProfileRevision,
} from "../store/profiles.ts";
import {
  activePolicy,
  assertTenantActive,
  bumpMatchingOpenRedactionJobsInTx,
  insertPolicy,
  insertTenant,
  lockTenant,
  lockTenantLifecycle,
  lockTenantRedactionGateExclusive,
  lockTenantRedactionGateShared,
  lockTenantState,
  readPolicyVersion,
  readTenantStateWithGeneration,
  tenantExists,
  type TenantRow,
} from "../store/tenants.ts";

export interface ReviewPublishedLifecycleEvent {
  readonly kind: "review.published";
  readonly tenantId: string;
  readonly reviewId: string;
  readonly decisionId: string;
  readonly productId: string | null;
  readonly customerId: string | null;
  readonly verifiedBuyer: boolean;
  readonly incentiveDisclosed: boolean;
  readonly hasMedia: boolean;
}

export type ReviewLifecycleEvent =
  | {
      readonly kind: "review.submitted";
      readonly tenantId: string;
      readonly reviewId: string;
      readonly productId: string | null;
      readonly customerId: string | null;
      readonly verifiedBuyer: boolean;
      readonly incentiveDisclosed: boolean;
    }
  | ReviewPublishedLifecycleEvent
  | {
      readonly kind: "review.rejected";
      readonly tenantId: string;
      readonly reviewId: string;
      readonly decisionId: string;
      readonly productId: string | null;
      readonly customerId: string | null;
      readonly verifiedBuyer: boolean;
      readonly incentiveDisclosed: boolean;
      readonly hasMedia: boolean;
    };

export interface ReviewCoreDeps {
  readonly pool: pg.Pool;
  /** Every rule reads time here, never from the database. */
  readonly clock: Clock;
  readonly keyring: Keyring;
  /** Test seam: a throw is a crash just before commit. */
  readonly beforeCommit?: () => void | Promise<void>;
  /** Optional post-commit event hook for outbound webhooks and Shopify Flow triggers. */
  readonly onReviewEvent?: (event: ReviewLifecycleEvent) => void | Promise<void>;
  /**
   * Optional in-transaction hook fired when a review publishes (manual, auto-publish, or deadline).
   * Commits with the publication decision so outbox rows are never lost on a post-commit crash.
   */
  readonly onReviewPublishedInTx?: (db: Db, event: ReviewPublishedLifecycleEvent) => Promise<void>;
  /**
   * Runs once with all new moderation alerts inside the sweep's transaction, so what it writes
   * commits with the alerts or not at all. Takes precedence over `onModerationAlertInTx`.
   * A throw rolls the whole sweep back.
   */
  readonly onModerationAlertsInTx?: (
    db: Db,
    tenantId: string,
    alerts: readonly ModerationAlertRecord[],
  ) => Promise<void>;
  /**
   * Runs once per new moderation alert inside the sweep's transaction, so what it writes commits
   * with the alert or not at all. A throw rolls the whole sweep back.
   */
  readonly onModerationAlertInTx?: (
    db: Db,
    tenantId: string,
    alert: ModerationAlertRecord,
  ) => Promise<void>;
  /** Runs once per new moderation alert after the sweep commits. A throw is ignored. */
  readonly onModerationAlert?: (
    tenantId: string,
    alert: ModerationAlertRecord,
  ) => void | Promise<void>;
  /** Optional post-commit object-storage deletion hook called by `finalizeErasure`. */
  readonly deleteMediaBlob?: (storageKey: string) => Promise<void>;
  readonly removalPageSize?: number;
  /**
   * The outbox kinds this server cannot deliver for a tenant on this host. An erasure does
   * not wait for them. They stay open, because another process may have the settings to deliver
   * them. Default: none, so every open job blocks an erasure.
   */
  readonly uncarriedOutboxKinds?: (
    host: TenantRow["host"],
    tenantId: string,
  ) => readonly OutboxKind[];
}

export interface SubmitReviewInput {
  readonly subject:
    | { readonly kind: "product"; readonly productId: string; readonly variantId?: string }
    | { readonly kind: "store" };
  readonly content: {
    readonly title?: string | null;
    readonly body: string;
    readonly rating: number;
  };
  readonly author?: {
    readonly customerId?: string;
    readonly displayName?: string;
    /** Hashed under the tenant's key and then dropped; the address is never stored. */
    readonly email?: string;
  };
  readonly order?: { readonly orderId?: string; readonly lineItemId?: string };
  readonly language?: string;
  readonly source?: "request_email" | "request_sms" | "onsite" | "api" | "sampling";
  readonly collectionMethod?: "post_fulfillment" | "unsolicited";
  readonly verification?: {
    readonly status: "verified_buyer" | "verified_reviewer" | "unverified";
    readonly method: "order_match" | "signed_link" | "email_confirm" | "none";
    readonly verifiedAt?: Date;
  };
  readonly affiliation?: ReviewAffiliation;
  readonly incentive?: {
    readonly kind: "none" | "coupon" | "points" | "product" | "free_product";
    readonly disclosed: boolean;
    readonly offerRef?: string;
    readonly awardBlocked?: true;
  };
}

export interface SubmitHooks {
  readonly assertInTx?: (db: Db) => Promise<void>;
  readonly writeInTx?: (db: Db, reviewId: string) => Promise<void>;
}

export const REVIEW_AFFILIATIONS = ["none", "employee", "affiliated"] as const;
export type ReviewAffiliation = (typeof REVIEW_AFFILIATIONS)[number];

export function isReviewAffiliation(value: unknown): value is ReviewAffiliation {
  return (REVIEW_AFFILIATIONS as readonly unknown[]).includes(value);
}

/** Room left for the route's envelope inside the decided-response budget (the BFF caps at 2 MiB). */
const DETAIL_BYTE_BUDGET = MAX_DECIDED_RESPONSE_BYTES - 256;

const shownDecision = (decision: DecisionRecord): DecisionRecord => ({
  ...decision,
  evidence: displayEvidence(decision.evidence),
});

export type AuditEntry =
  | { readonly kind: "revision"; readonly at: Date; readonly n: number; readonly screening: string }
  | { readonly kind: "decision"; readonly at: Date; readonly decision: DecisionRecord }
  | { readonly kind: "erased"; readonly at: Date };

export interface DecidedReviewView {
  readonly id: string;
  readonly productName: string | null;
  readonly state: PublicationState;
  /** The revision the decision covered. It has a rating because it has been decided. */
  readonly revision: DecidedRevisionView;
  readonly decision: DecisionRecord;
  /** Screening flags of the decided revision only, never of a pending edit. */
  readonly flags: readonly FlagView[];
  /** Reply bodies are paged through `listReviewReplies`, never embedded. */
  readonly replyCount: number;
  readonly unconfirmedEmail?: boolean;
}

export interface ReviewReplyListOptions {
  readonly limit?: number;
  readonly offset?: number;
}

export const PRODUCT_LIST_LIMITS = { defaultLimit: 20, maxLimit: 50 } as const;

export interface ProductListOptions {
  readonly search?: string;
  readonly limit?: number;
}

export const REVIEW_REPLY_LIMITS = { defaultLimit: 20, maxLimit: 50, maxOffset: 10_000 } as const;

export type DecidedReviewListOptions = Partial<DecidedReviewFilter>;

export const DECIDED_REVIEW_LIMITS = {
  defaultLimit: 25,
  maxLimit: 100,
  maxOffset: 10_000,
  maxSearchChars: 120,
} as const;

import { isReplyScope, validExtraFilters } from "../domain/review-views.ts";
export function checkedDecidedReviewFilter(options: DecidedReviewListOptions): DecidedReviewFilter {
  const { limit = DECIDED_REVIEW_LIMITS.defaultLimit, offset = 0, ...filters } = options;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    !validExtraFilters(filters) ||
    (filters.replied !== undefined &&
      typeof filters.replied !== "boolean" &&
      !isReplyScope(filters.replied)) ||
    (filters.assignment === "mine" && !filters.operatorId) ||
    !!(filters.products && filters.productId) ||
    limit > DECIDED_REVIEW_LIMITS.maxLimit ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > DECIDED_REVIEW_LIMITS.maxOffset ||
    (filters.search !== undefined &&
      filters.search.length > DECIDED_REVIEW_LIMITS.maxSearchChars) ||
    (filters.state !== undefined && !DECIDED_STATES.includes(filters.state)) ||
    (filters.rating !== undefined && ![1, 2, 3, 4, 5].includes(filters.rating)) ||
    (filters.subject !== undefined && !["product", "store"].includes(filters.subject))
  )
    throw new ReviewError("invalid_command");
  return { ...filters, limit, offset };
}

function checkedReplyPage(options: ReviewReplyListOptions): { limit: number; offset: number } {
  const { limit = REVIEW_REPLY_LIMITS.defaultLimit, offset = 0 } = options;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > REVIEW_REPLY_LIMITS.maxLimit ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > REVIEW_REPLY_LIMITS.maxOffset
  )
    throw new ReviewError("invalid_command");
  return { limit, offset };
}

export type DecideActor = Exclude<Actor, { readonly kind: "rule" }>;

type StepCommand = Exclude<DecisionCommand, { readonly action: "change_reason" }>;

export interface FinalizePendingErasuresOptions {
  /** Optional allowlist of review IDs to finalize so customer redaction only scrubs its own set. */
  readonly reviewIds?: readonly string[];
}

export interface CapturedReviewIdentity {
  readonly id: string;
  readonly orderId: string | null;
  readonly emailHmac: string | null;
  readonly emailKeyId: string | null;
}

export interface EraseReviewsForRedactionOptions {
  /** Runs inside the erasure transaction after locking tenant + review and BEFORE `erase`. */
  readonly onCapturedInTx?: (db: Db, captured: CapturedReviewIdentity) => Promise<void>;
  /** Runs after the erasure transaction commits with the captured review identity. */
  readonly onCaptured?: (captured: CapturedReviewIdentity) => void;
}

export interface ReviewCore {
  createTenant(input: { host: "shopify" | "commerce"; shopKey: string }): Promise<TenantRow>;
  activePolicy(tenantId: string): Promise<{ version: number; config: PublishPolicyConfig }>;
  exportConfig(tenantId: string): Promise<ConfigExport>;
  planConfig(tenantId: string, raw: unknown): Promise<ConfigPlan>;
  applyConfig(
    tenantId: string,
    raw: unknown,
    expected: ConfigApproval,
    actor: Actor,
  ): Promise<{ version: number; changed: boolean }>;
  exportProfile(tenantId: string): Promise<ProfileExport>;
  planProfile(tenantId: string, raw: unknown): Promise<ProfilePlan>;
  /** `ratingSyncQueued`: products queued for rating sync because this apply turned it on. */
  applyProfile(
    tenantId: string,
    raw: unknown,
    expected: ProfileApproval,
    actor: Actor,
  ): Promise<{ version: number; changed: boolean; ratingSyncQueued?: number }>;
  /** A new policy version. Only a person approves one (§5.3). */
  publishPolicy(tenantId: string, raw: unknown, actor: Actor): Promise<{ version: number }>;

  /**
   * `assertInTx` runs inside the write transaction of `submitReview` and `submitRevision`, after
   * the tenant is share-locked and before anything is written, so a caller's precondition cannot
   * go stale before the write. `writeInTx` runs in the same transaction once the review row and
   * its new revision exist, so a caller's child rows commit or roll back with the review.
   */
  submitReview(
    tenantId: string,
    input: SubmitReviewInput,
    options?: SubmitHooks,
  ): Promise<{ reviewId: string; state: "pending" | "published" }>;
  submitRevision(
    tenantId: string,
    reviewId: string,
    content: SubmitReviewInput["content"],
    options?: SubmitHooks,
  ): Promise<{ revision: number }>;

  decide(
    tenantId: string,
    reviewId: string,
    command: unknown,
    actor: DecideActor,
    commandId: string,
    guard?: "no_pending_media",
  ): Promise<DecisionRecord>;
  resolveFlag(tenantId: string, flagId: string, event: FlagEvent, actor: Actor): Promise<void>;
  setReviewAffiliation(
    tenantId: string,
    reviewId: string,
    input: {
      readonly affiliation: ReviewAffiliation;
      readonly reason: string;
      readonly actor: Actor;
      readonly commandId: string;
    },
  ): Promise<{ readonly reviewId: string; readonly affiliation: ReviewAffiliation }>;
  /** D8: publishes every pending review and revision that has waited out the deadline. */
  sweepDeadlines(tenantId: string): Promise<DecisionRecord[]>;
  /**
   * Records an alert for each waiting review that has passed the decision SLA, or is still
   * flagged at day 3 or day 10, and returns the new alerts. An inactive tenant gets none.
   */
  sweepModerationAlerts(tenantId: string): Promise<ModerationAlertRecord[]>;
  /** Newest first. `activeOnly` keeps the alerts whose revision still waits for a decision. */
  listModerationAlerts(
    tenantId: string,
    options?: { readonly limit?: number; readonly activeOnly?: boolean },
  ): Promise<ModerationAlertRecord[]>;

  eraseReview(
    tenantId: string,
    reviewId: string,
    options?: EraseReviewsForRedactionOptions,
  ): Promise<void>;
  /** Deletes the text, media and identity once the removal jobs are done (§2.5). */
  finalizeErasure(tenantId: string, reviewId: string): Promise<void>;
  /** Finalizes erased reviews for `tenantId` that have zero remaining open outbox jobs. */
  finalizePendingErasures(
    tenantId: string,
    limit?: number,
    options?: FinalizePendingErasuresOptions,
  ): Promise<string[]>;
  /** Drains durable `media_deletion_outbox` rows via `deleteMediaBlob` with retry backoff. */
  drainPendingMediaDeletions(tenantId: string, limit?: number): Promise<number>;
  /** Deletes up to `limit` expired on-site verification tokens. Returns how many it deleted. */
  pruneExpiredOnsiteVerifications(tenantId: string, limit?: number): Promise<number>;
  /** Marks an uninstalled tenant as pending full GDPR `shop/redact` cleanup. */
  requestTenantRedaction(tenantId: string): Promise<boolean>;
  /**
   * Executes resumable `shop/redact` cleanup and sets `tenant.redacted_at` only once
   * `deleteHostGrant` returns `true` (if supplied; `false` or a throw retries next tick) and zero
   * unscrubbed reviews, cache jobs, media deletions, video cleanups, and partner removal
   * deliveries remain. The syndication targets are kept until every removal is delivered, so a
   * dead-lettered removal holds the redaction open until it is requeued.
   */
  processTenantRedaction(
    tenantId: string,
    options?: {
      readonly maxBatches?: number;
      readonly batchSize?: number;
      readonly onReviewErased?: (reviewId: string) => Promise<void>;
      readonly drainCacheInvalidations?: () => Promise<void>;
      readonly drainVideoCleanups?: () => Promise<unknown>;
      readonly dispatchSyndicationRemovals?: () => Promise<unknown>;
      readonly deleteHostGrant?: () => Promise<boolean>;
    },
  ): Promise<{
    readonly completed: boolean;
    readonly remainingHostGrants: number;
    readonly remainingReviews: number;
    readonly remainingCacheJobs: number;
    readonly remainingMediaDeletes: number;
    readonly remainingVideoCleanups: number;
    readonly remainingSyndicationRemovals: number;
  }>;
  eraseReviewsForCustomer(
    tenantId: string,
    customerId: string,
    options?: EraseReviewsForRedactionOptions,
  ): Promise<string[]>;
  eraseReviewsForEmail(
    tenantId: string,
    email: string,
    options?: EraseReviewsForRedactionOptions,
  ): Promise<string[]>;
  /** Erases non-erased reviews whose stored `author_email_hmac` matches any recovered hash. */
  eraseReviewsForEmailHmacs(
    tenantId: string,
    emailHmacs: readonly string[],
    options?: EraseReviewsForRedactionOptions,
  ): Promise<string[]>;
  eraseReviewsForOrders(
    tenantId: string,
    orderIds: readonly string[],
    options?: EraseReviewsForRedactionOptions,
  ): Promise<string[]>;
  /**
   * The order ids on every review by this customer or these emails/HMACs that is not yet scrubbed,
   * an erased one included, so a retried `customers/redact` still finds the orders to clean.
   */
  redactionOrderIds(
    tenantId: string,
    customerId: string,
    emails: readonly string[],
    extraEmailHmacs?: readonly string[],
  ): Promise<string[]>;
  /**
   * Recovers order ids, review ids, and stored key-versioned `author_email_hmac` values from
   * unscrubbed reviews matching this customer, order ids, emails, or recovered HMACs.
   */
  recoverReviewRedactionTargets(
    tenantId: string,
    customerId: string,
    emails: readonly string[],
    extraEmailHmacs?: readonly string[],
    orderIds?: readonly string[],
  ): Promise<{
    readonly orderIds: readonly string[];
    readonly reviewIds: readonly string[];
    readonly emailHmacs: readonly { readonly hmac: string; readonly keyId: string | null }[];
  }>;
  tombstoneHits(tenantId: string, probe: TombstoneProbe): Promise<TombstoneHits>;

  moderationQueue(tenantId: string, limit?: number, team?: boolean): Promise<ModerationItem[]>;
  moderationItem(tenantId: string, reviewId: string, team?: boolean): Promise<ModerationItem>;
  /** Person-only, rating-blind per-media reject/restore without rejecting the entire review. */
  moderateMedia(
    tenantId: string,
    reviewId: string,
    mediaId: string,
    command: unknown,
    actor: DecideActor,
  ): Promise<ModerationMediaView>;
  moderationMediaBlobRef(
    tenantId: string,
    reviewId: string,
    mediaId: string,
  ): Promise<AdminMediaBlobRef | null>;
  decidedReview(tenantId: string, reviewId: string): Promise<DecidedReviewView>;
  /** The store's products, most published reviews first. */
  listProducts(
    tenantId: string,
    options?: ProductListOptions,
  ): Promise<{ readonly items: readonly ListedProduct[] }>;
  /** Published, rejected and unpublished reviews only; never pending, received or erased. */
  exportReviewRows(
    tenantId: string,
    options?: DecidedReviewListOptions,
  ): ReturnType<typeof decidedReviewExport>;
  /**
   * The same rows without the cap, one page at a time: pass the last row's ID as `after` for the
   * next page. An empty page ends the export.
   */
  exportReviewRowsPage(
    tenantId: string,
    options: DecidedReviewListOptions,
    after: string | null,
  ): ReturnType<typeof decidedReviewExportPage>;
  exportReviewRatings(
    tenantId: string,
    options?: DecidedReviewListOptions,
  ): ReturnType<typeof decidedRatingSnapshot>;
  listDecidedReviews(
    tenantId: string,
    options?: DecidedReviewListOptions,
  ): Promise<DecidedReviewPage>;
  listReviewReplies(
    tenantId: string,
    reviewId: string,
    options?: ReviewReplyListOptions,
  ): Promise<DecidedReviewReplyPage>;
  auditTimeline(
    tenantId: string,
    reviewId: string,
    filter?: string | { readonly batchId: string },
  ): Promise<AuditEntry[]>;
  integrityReport(
    tenantId: string,
    window: { from: Date; to: Date },
    options?: IntegrityOptions,
  ): Promise<IntegrityReport>;

  outbox(
    tenantId: string,
    options?: { open?: boolean; limit?: number; afterId?: string; throughId?: string },
  ): Promise<OutboxJob[]>;
  markOutboxDone(tenantId: string, ids: readonly string[]): Promise<void>;
}

export { isUuid };

function parseContent(input: SubmitReviewInput["content"]): ReviewContent {
  const parsed = parseReviewContent(input);
  if (!parsed.ok) throw new ReviewError("invalid_content", parsed.error);
  return parsed.value;
}

/** The language the client sent (normalized), else a guess from the text, else unknown. */
function reviewLanguage(sent: string | undefined, content: ReviewContent): string | null {
  return (
    normalizeLanguageTag(sent) ?? detectLanguage(`${content.title ?? ""}\n${content.body}`) ?? null
  );
}

function parseAuthorName(input: string | null | undefined): string | null {
  const parsed = parseAuthorDisplayName(input);
  if (!parsed.ok) throw new ReviewError("invalid_content", parsed.error);
  return parsed.value;
}

function decisionActor(actor: Actor): DecisionRecord["actor"] {
  switch (actor.kind) {
    case "person":
      return { kind: "person", id: actor.id, role: actor.role, rule: null, policyVersion: null };
    case "rule":
      return {
        kind: "rule",
        id: null,
        role: null,
        rule: actor.name,
        policyVersion: actor.policyVersion,
      };
    default:
      return { kind: "import", id: null, role: null, rule: null, policyVersion: null };
  }
}

async function lockOrThrow(db: Db, tenantId: string, reviewId: string): Promise<ReviewRow> {
  const review =
    isUuid(tenantId) && isUuid(reviewId) ? await lockReview(db, tenantId, reviewId) : undefined;
  if (!review) throw new ReviewError("not_found");
  return review;
}

/** What auto-publish may read of a screening run: whether it flagged, and under which policy. */
interface ScreeningOutcome {
  readonly flagged: boolean;
  readonly policy: Awaited<ReturnType<typeof activePolicy>>;
}

async function screenRevision(
  db: Db,
  review: ReviewRow,
  n: number,
  content: ReviewContent,
  now: Date,
  authorName: string | null,
): Promise<ScreeningOutcome> {
  const policy = await activePolicy(db, review.tenantId);
  const duplicate = await duplicateExists(db, {
    tenantId: review.tenantId,
    productId: review.productId,
    hash: bodyHash(content.body),
    excludeReviewId: review.id,
  });
  const findings = runScreening(
    { title: content.title, body: content.body, authorName },
    policy.config.checks,
    {
      duplicate,
      ...(policyOptions(policy.config).custom_profanity_words
        ? { customProfanityWords: policyOptions(policy.config).custom_profanity_words! }
        : {}),
    },
  );
  const created = screeningTransition("none", "create");
  const finished = screeningTransition(
    created.ok ? created.to : "none",
    findings.length > 0 ? "finish_flagged" : "finish_clean",
  );
  if (!finished.ok || finished.to === "not_run" || finished.to === "not_applicable") {
    throw new Error("screening machine refused a run that must be legal");
  }
  await insertScreening(db, {
    tenantId: review.tenantId,
    reviewId: review.id,
    n,
    state: finished.to,
    findings,
    now,
  });
  return { flagged: findings.length > 0, policy };
}

interface PublishedEventDetail {
  readonly decision: DecisionRecord;
  readonly productId: string | null;
  readonly customerId: string | null;
  readonly verifiedBuyer: boolean;
  readonly incentiveDisclosed: boolean;
  readonly hasMedia: boolean;
}

async function decisionEventDetail(
  db: Db,
  tenantId: string,
  reviewId: string,
  action: DecisionRecord["action"],
): Promise<Omit<PublishedEventDetail, "decision" | "productId"> | undefined> {
  const detail = await db.query<{
    customerId: string | null;
    verifiedBuyer: boolean;
    incentiveDisclosed: boolean;
    hasMedia: boolean;
  }>(
    `select r.author_customer_id as "customerId",
       (r.app_verification_status = 'verified_buyer') as "verifiedBuyer",
       coalesce((r.incentive->>'disclosed')::boolean, false) as "incentiveDisclosed",
       exists (
         select 1 from review_media m
         where m.tenant_id = r.tenant_id
           and m.review_id = r.id
           and ($3::text <> 'publish' or m.status = 'published')
       ) as "hasMedia"
     from review r where r.tenant_id = $1 and r.id = $2`,
    [tenantId, reviewId, action],
  );
  return detail.rows[0];
}

/**
 * The `auto_publish` rule (16 CFR 465.7): a revision whose screening raised no flag publishes at
 * once when the active policy turns `auto_publish_clean` on. It reads only that screening outcome,
 * never the rating, sentiment or anything standing in for them. A flagged revision, or any revision
 * under a policy with the rule off, waits for a person or the deadline rule as before.
 */
async function autoPublishIfClean(
  db: Db,
  tenantId: string,
  reviewId: string,
  revision: number,
  screening: ScreeningOutcome,
  now: Date,
): Promise<PublishedEventDetail | null> {
  const config = { ...screening.policy.config, ...policyOptions(screening.policy.config) };
  const verifiedOnly = config.auto_publish_verified_only === true;
  if (screening.flagged || !(config.auto_publish_clean || verifiedOnly)) return null;
  const review = await lockOrThrow(db, tenantId, reviewId);
  if (review.currentRevision !== revision || review.heldBackAs != null) return null;
  if (verifiedOnly) {
    const status = await db.query<{ verified: boolean }>(
      `select (app_verification_status = 'verified_buyer') as verified
       from review where tenant_id = $1 and id = $2`,
      [tenantId, reviewId],
    );
    if (status.rows[0]?.verified !== true) return null;
  }
  const { record } = await applyDecision(
    db,
    review,
    { action: "publish", revision },
    { kind: "rule", name: "auto_publish", policyVersion: screening.policy.version },
    `auto_publish:${reviewId}:${revision}`,
    now,
  );
  if (config.auto_publish_clean_media === true) {
    await db.query(
      `update review_media set status = 'published'
       where tenant_id = $1 and review_id = $2 and status = 'pending' and not requires_media_approval`,
      [tenantId, reviewId],
    );
  }
  const detail = await decisionEventDetail(db, tenantId, reviewId, "publish");
  return {
    decision: record,
    productId: review.productId,
    customerId: detail?.customerId ?? null,
    verifiedBuyer: detail?.verifiedBuyer ?? false,
    incentiveDisclosed: detail?.incentiveDisclosed ?? false,
    hasMedia: detail?.hasMedia ?? false,
  };
}

async function syncStoreSummaryIncremental(
  db: Db,
  input: {
    readonly tenantId: string;
    readonly verified: boolean;
    readonly wasPublished: boolean;
    readonly isPublished: boolean;
    readonly oldRating: number | null;
    readonly newRating: number | null;
    readonly now: Date;
  },
): Promise<void> {
  await bindTenantScope(db, input.tenantId);
  if (
    (input.wasPublished && input.oldRating === null) ||
    (input.isPublished && input.newRating === null)
  ) {
    await refreshStoreRatingSummary(db, input.tenantId, input.now);
    return;
  }

  const countDelta = ((input.isPublished ? 1 : 0) - (input.wasPublished ? 1 : 0)) as -1 | 0 | 1;
  const verifiedDelta = (input.verified ? countDelta : 0) as -1 | 0 | 1;
  const ratingDelta = (input.newRating ?? 0) - (input.oldRating ?? 0);
  const verifiedRatingDelta = input.verified ? ratingDelta : 0;
  const histDelta: [number, number, number, number, number] = [0, 0, 0, 0, 0];
  if (input.oldRating !== null && input.oldRating >= 1 && input.oldRating <= 5) {
    histDelta[input.oldRating - 1] = (histDelta[input.oldRating - 1] ?? 0) - 1;
  }
  if (input.newRating !== null && input.newRating >= 1 && input.newRating <= 5) {
    histDelta[input.newRating - 1] = (histDelta[input.newRating - 1] ?? 0) + 1;
  }

  const updated = await applyStoreRatingSummaryDelta(db, {
    tenantId: input.tenantId,
    countDelta,
    verifiedDelta,
    ratingDelta,
    verifiedRatingDelta,
    histDelta,
    now: input.now,
  });
  if (!updated) {
    await refreshStoreRatingSummary(db, input.tenantId, input.now);
  }
}

async function applyDecision(
  db: Db,
  review: ReviewRow,
  command: StepCommand,
  actor: Actor,
  commandId: string,
  now: Date,
  guard?: "no_pending_media",
): Promise<{ readonly record: DecisionRecord; readonly replayed: boolean }> {
  if (review.state === "erased") throw new ReviewError("illegal_transition");
  const replay = await decisionByCommandId(db, review.tenantId, commandId);
  if (replay) {
    const same =
      replay.reviewId === review.id &&
      replay.action === command.action &&
      (command.action === "revert" ? true : replay.revisionN === command.revision) &&
      (command.action === "reject" || command.action === "unpublish"
        ? replay.reason === command.reason
        : true) &&
      (command.action === "revert" ? replay.revertsDecisionId === command.decisionId : true);
    if (!same) throw new ReviewError("command_conflict");
    return { record: replay, replayed: true };
  }

  const awaitingRevision = review.state === "published";
  // An overlapping export's hold writes no decision, so a person's publish is what releases it.
  const releasesHold =
    command.action === "publish" && review.state === "unpublished" && review.heldBackAs != null;
  let event: PublicationEvent;
  switch (command.action) {
    case "publish":
      event = releasesHold ? "release_hold" : awaitingRevision ? "publish_revision" : "publish";
      break;
    case "reject":
      event = awaitingRevision ? "reject_revision" : "reject";
      break;
    case "unpublish":
      event = "unpublish";
      break;
    case "revert":
      event = "revert";
      break;
  }
  const step = publicationTransition(review.state, event, actor.kind);
  if (!step.ok) throw new ReviewError(step.error);

  const revisionEvent = event === "publish_revision" || event === "reject_revision";
  if (revisionEvent) {
    const pending =
      review.publishedRevision !== null &&
      review.currentRevision > review.publishedRevision &&
      !(await revisionWasRejected(db, review.id, review.currentRevision));
    if (!pending) throw new ReviewError("no_pending_revision");
  }

  // Releasing a hold puts back what was published before it. A person who sends that approved
  // revision releases it, and a newer edit keeps waiting for moderation. A rejected revision stays
  // rejected: when the current one was rejected, only the approved one can be released.
  let releasedRevision: number | null = review.currentRevision;
  if (event === "release_hold") {
    const approved = review.publishedRevision;
    const sentApproved =
      approved !== null &&
      command.action === "publish" &&
      command.revision === approved &&
      !(await revisionWasRejected(db, review.id, approved));
    if (sentApproved || (await revisionWasRejected(db, review.id, review.currentRevision)))
      releasedRevision = approved;
  }
  if (releasedRevision === null) throw new ReviewError("no_pending_revision");

  if (command.action !== "revert") {
    const covered = command.action === "unpublish" ? review.publishedRevision : releasedRevision;
    if (command.revision !== covered) {
      throw new ReviewError("stale_revision", {
        sent: command.revision,
        current: covered,
      });
    }
  }

  // Collection and import lock this same tenant/review before attaching media. A text
  // revision alone cannot tell us whether a new upload arrived since the moderator read it.
  if (command.action === "publish" && guard === "no_pending_media") {
    const pending = await db.query(
      "select 1 from review_media where tenant_id = $1 and review_id = $2 and status = 'pending' limit 1",
      [review.tenantId, review.id],
    );
    if (pending.rows.length > 0) throw new ReviewError("pending_media");
  }

  let revisionN = releasedRevision;
  let revertsDecisionId: string | null = null;
  if (command.action === "revert") {
    const target = isUuid(command.decisionId)
      ? await decisionById(db, review.tenantId, review.id, command.decisionId)
      : undefined;
    if (!target) throw new ReviewError("decision_not_found");
    // Only a reject or an unpublish has a state to return to. Reverting a publish would publish.
    if (target.action !== "reject" && target.action !== "unpublish")
      throw new ReviewError("illegal_transition", {
        reason: "decision_not_revertable",
        action: target.action,
      });
    const effective = await effectiveReviewDecisionId(db, review.id);
    if (target.scope !== "review" || effective !== target.id) {
      throw new ReviewError("decision_not_revertable");
    }
    revisionN = target.revisionN;
    revertsDecisionId = target.id;
  }

  let reason: DecisionRecord["reason"] = null;
  let evidence: unknown = null;
  if (command.action === "reject" || command.action === "unpublish") {
    reason = command.reason;
    evidence = command.evidence;
    revisionN = command.revision;
    const text = await revisionText(db, review.id, revisionN);
    const flags = await flagsFor(db, review.id, revisionN);
    const verdict = checkEvidence(command.reason, command.evidence, {
      text: `${text?.title ?? ""}\n${text?.body ?? ""}`,
      flags: flags.map((flag) => ({ id: flag.id, check: flag.check, status: flag.status })),
    });
    if (!verdict.ok) throw new ReviewError(verdict.error);
  }

  let newPublishedRating: number | null =
    review.state === "published" ? (review.publishedRating ?? null) : null;
  switch (event) {
    case "publish":
    case "publish_revision":
      newPublishedRating = await setReviewState(db, {
        review,
        state: step.to,
        publishedRevision: review.currentRevision,
        publishedAt: event === "publish",
        now,
      });
      break;
    case "release_hold":
      newPublishedRating = await setReviewState(db, {
        review,
        state: step.to,
        publishedRevision: releasedRevision,
        publishedAt: true,
        now,
      });
      await clearHeldBack(db, review.tenantId, review.id);
      break;
    case "reject_revision":
      await clearHeldBack(db, review.tenantId, review.id);
      break;
    default:
      newPublishedRating = await setReviewState(db, {
        review,
        state: step.to,
        publishedRevision: review.publishedRevision,
        publishedAt: false,
        now,
      });
  }

  // Later uploads require a decision by media ID, even on an ordinary publish or revert.
  if (
    guard !== "no_pending_media" &&
    !(actor.kind === "rule" && actor.name === "auto_publish") &&
    (event === "publish" ||
      event === "publish_revision" ||
      event === "release_hold" ||
      (event === "revert" && step.to === "published"))
  ) {
    await db.query(
      `update review_media set status = 'published'
       where tenant_id = $1 and review_id = $2 and status = 'pending' and not requires_media_approval`,
      [review.tenantId, review.id],
    );
  }

  const record = await insertDecision(db, review.tenantId, {
    reviewId: review.id,
    revisionN,
    scope: revisionEvent ? "revision" : "review",
    action: command.action,
    reason,
    evidence,
    actor: decisionActor(actor),
    stateBefore: review.state,
    stateAfter: step.to,
    revertsDecisionId,
    commandId,
    at: now,
  });

  if (review.subjectKind === "product") {
    let feedEvent: FeedEvent | undefined;
    if (reason !== null && event !== "reject_revision") feedEvent = feedEventForRemoval(reason);
    else if ((event === "revert" || event === "release_hold") && step.to === "published")
      feedEvent = "republish";
    if (feedEvent) {
      const current = await feedState(db, review.id);
      if (current) {
        const next = feedTransition(current, feedEvent);
        if (!next.ok) throw new Error(`feed machine refused ${current} --${feedEvent}-->`);
        if (next.to !== current)
          await setFeedState(db, { reviewId: review.id, state: next.to, now });
      }
    }
  }

  const cause: OutboxCause | undefined =
    event === "publish" || event === "publish_revision" || event === "unpublish"
      ? event
      : event === "release_hold"
        ? "publish"
        : event === "revert" && step.to === "published"
          ? "revert"
          : undefined;
  if (cause) {
    await enqueue(db, {
      tenantId: review.tenantId,
      reviewId: review.id,
      productId: review.productId,
      cause,
      decisionId: record.id,
      now,
    });
    await syncStoreSummaryIncremental(db, {
      tenantId: review.tenantId,
      verified: review.verified === true,
      wasPublished: review.state === "published",
      isPublished: step.to === "published",
      oldRating: review.state === "published" ? (review.publishedRating ?? null) : null,
      newRating: step.to === "published" ? newPublishedRating : null,
      now,
    });
  }
  return { record, replayed: false };
}

async function applyChangeReason(
  db: Db,
  review: ReviewRow,
  command: Extract<DecisionCommand, { readonly action: "change_reason" }>,
  actor: Actor,
  commandId: string,
  now: Date,
): Promise<{ readonly record: DecisionRecord; readonly replayed: boolean }> {
  if (review.state === "erased") throw new ReviewError("illegal_transition");
  const replay = await decisionByCommandId(db, review.tenantId, commandId);
  if (replay) {
    const same =
      replay.reviewId === review.id &&
      replay.reason === command.reason &&
      (replay.action === "reject" || replay.action === "unpublish") &&
      replay.revertsDecisionId === null;
    if (!same) throw new ReviewError("command_conflict");
    return { record: replay, replayed: true };
  }
  const target = isUuid(command.decisionId)
    ? await decisionById(db, review.tenantId, review.id, command.decisionId)
    : undefined;
  if (!target) throw new ReviewError("decision_not_found");
  const effective = await effectiveReviewDecisionId(db, review.id);
  if (
    target.scope !== "review" ||
    effective !== target.id ||
    (target.action !== "reject" && target.action !== "unpublish")
  ) {
    throw new ReviewError("decision_not_revertable");
  }
  await applyDecision(
    db,
    review,
    { action: "revert", decisionId: target.id },
    actor,
    `${commandId}:revert`,
    now,
  );
  const reverted = await lockReview(db, review.tenantId, review.id);
  if (!reverted) throw new ReviewError("not_found");
  return applyDecision(
    db,
    reverted,
    {
      action: target.action,
      revision: target.revisionN,
      reason: command.reason,
      evidence: command.evidence,
    },
    actor,
    commandId,
    now,
  );
}

class TenantNotRedactingError extends ReviewError {
  constructor() {
    super("illegal_transition", { reason: "tenant_not_redacting" });
  }
}

/**
 * Where a tenant stands against the redaction cycle a worker started at `generation`:
 * `current` while that cycle is still open, `finished` once a peer set `redacted_at` for it, and
 * `stale` when the tenant has since been reinstalled, uninstalled again, or asked to redact again.
 * Setting `redacted_at` raises `lifecycle_generation` by exactly one, so a cycle a peer finished
 * reads as `generation + 1`.
 */
type RedactionCycle = "current" | "finished" | "stale";

async function lockRedactionCycle(
  db: Db,
  tenantId: string,
  generation: string,
  lock: "share" | "update",
): Promise<RedactionCycle> {
  const { rows } = await db.query<{ cycle: RedactionCycle }>(
    `select case
       when uninstalled_at is null or redact_requested_at is null then 'stale'
       when redacted_at is null and lifecycle_generation = $2::bigint then 'current'
       when redacted_at is not null and lifecycle_generation = $2::bigint + 1 then 'finished'
       else 'stale'
     end as cycle
     from tenant where id = $1
     for ${lock}`,
    [tenantId, generation],
  );
  return rows[0]?.cycle ?? "stale";
}

/**
 * Locks the tenant row, then the review, as shop/redact does. A redaction erasure also checks that
 * its cycle is still open. Every `erase` takes its review from here.
 */
async function lockForErasure(
  db: Db,
  tenantId: string,
  reviewId: string,
  options: { readonly redactionGeneration?: string },
): Promise<ReviewRow> {
  if (options.redactionGeneration === undefined) {
    await lockTenantState(db, tenantId);
  } else if (
    (await lockRedactionCycle(db, tenantId, options.redactionGeneration, "share")) !== "current"
  ) {
    throw new TenantNotRedactingError();
  }
  await lockTenantRedactionGateExclusive(db, tenantId);
  return lockOrThrow(db, tenantId, reviewId);
}

async function erase(db: Db, review: ReviewRow, now: Date): Promise<void> {
  const step = publicationTransition(review.state, "erase", "system");
  if (!step.ok) throw new ReviewError(step.error);
  await setReviewState(db, {
    review,
    state: step.to,
    publishedRevision: review.publishedRevision,
    publishedAt: false,
    now,
  });
  if (review.subjectKind === "product") {
    const current = await feedState(db, review.id);
    if (current) {
      const next = feedTransition(current, "erase");
      if (next.ok && next.to !== current)
        await setFeedState(db, { reviewId: review.id, state: next.to, now });
    }
  }
  if (review.publishedRevision !== null) {
    await enqueue(db, {
      tenantId: review.tenantId,
      reviewId: review.id,
      productId: review.productId,
      cause: "erase",
      decisionId: null,
      now,
    });
    const tenant = await db.query<{ redacting: boolean }>(
      "select redact_requested_at is not null as redacting from tenant where id = $1",
      [review.tenantId],
    );
    if (tenant.rows[0]?.redacting === false) {
      await enqueueEraseRemoval(db, { tenantId: review.tenantId, reviewId: review.id, now });
    }
  }
  if (review.state === "published") {
    await syncStoreSummaryIncremental(db, {
      tenantId: review.tenantId,
      verified: review.verified === true,
      wasPublished: true,
      isPublished: false,
      oldRating: review.publishedRating ?? null,
      newRating: null,
      now,
    });
  }
  await db.query("delete from moderation_alert where tenant_id = $1 and review_id = $2", [
    review.tenantId,
    review.id,
  ]);
  await deleteShopperSignals(db, review.tenantId, [review.id]);
  await db.query("delete from review_translation where tenant_id = $1 and review_id = $2", [
    review.tenantId,
    review.id,
  ]);
  await db.query("delete from review_translation_lease where tenant_id = $1 and review_id = $2", [
    review.tenantId,
    review.id,
  ]);
  await db.query("delete from review_onsite_verification where tenant_id = $1 and review_id = $2", [
    review.tenantId,
    review.id,
  ]);
  await scrubDeliveriesForErasure(db, review.tenantId, { reviewIds: [review.id] }, now);
  // Stop queued Klaviyo and helpdesk sends now, not only at finalize.
  await scrubIntegrationDeliveriesForErasure(db, review.tenantId, { reviewIds: [review.id] }, now);
}

const SHOPPER_SIGNAL_TABLES = [
  "review_helpfulness_vote",
  "review_helpfulness_summary",
  "review_abuse_report",
  "review_abuse_alert",
] as const;

/** Deletes the votes, reports and alerts of `reviewIds`, or of every review when null. */
async function deleteShopperSignals(
  db: Db,
  tenantId: string,
  reviewIds: readonly string[] | null,
): Promise<void> {
  for (const table of SHOPPER_SIGNAL_TABLES) {
    await db.query(
      `delete from ${table} where tenant_id = $1 and ($2::uuid[] is null or review_id = any($2::uuid[]))`,
      [tenantId, reviewIds],
    );
  }
}

function toBlindRevision(row: QueueRow, flags: BlindRevisionView["flags"]): BlindRevisionView {
  return {
    n: row.revisionN,
    title: row.title,
    body: row.body,
    submittedAt: row.revisionSubmittedAt,
    screening: row.screening,
    flags,
  };
}

function toModerationItem(row: QueueRow): ModerationItem {
  const published: PublishedContextView | null =
    row.pubN !== null && row.pubBody !== null
      ? { n: row.pubN, title: row.pubTitle, body: row.pubBody }
      : null;
  return {
    ...(row.escalation ? { escalation: row.escalation } : {}),
    review: {
      id: row.id,
      subjectKind: row.subjectKind,
      productId: row.productId,
      authorDisplayName: row.authorDisplayName,
      state: row.state,
      submittedAt: row.submittedAt,
      ...(row.heldBackAs === null ? {} : { heldBackAs: row.heldBackAs }),
      pending: toBlindRevision(row, row.flags),
      media: row.media,
    },
    published,
  };
}

async function profileState(db: Db, tenantId: string, lock: boolean) {
  const {
    rows: [tenant],
  } = await db.query<Pick<TenantRow, "host">>(
    `select host from tenant where id = $1${lock ? " for update" : ""}`,
    [tenantId],
  );
  if (!tenant) throw new ReviewError("not_found");
  const revision = await activeProfileRevision(db, tenantId);
  const profile = revision?.profile ?? {
    ...DEFAULT_REVIEWS_PROFILE,
    host: { ...DEFAULT_REVIEWS_PROFILE.host, kind: tenant.host },
    publishPolicy: (await activePolicy(db, tenantId)).config,
    requestPolicy: (await activeRequestPolicy(db, tenantId))?.config ?? DEFAULT_REQUEST_POLICY,
  };
  return {
    host: tenant.host,
    current: buildProfileExport(tenantId, revision?.version ?? 1, profile),
    needsBackfill: !revision,
  };
}

export function createReviewCore(deps: ReviewCoreDeps): ReviewCore {
  const { pool, clock, keyring } = deps;
  const removalPageSize = deps.removalPageSize ?? DEFAULT_REMOVAL_PAGE_SIZE;
  async function uncarriedKinds(db: Db, tenantId: string): Promise<readonly OutboxKind[]> {
    if (!deps.uncarriedOutboxKinds) return [];
    const { rows } = await db.query<Pick<TenantRow, "host">>(
      "select host from tenant where id = $1",
      [tenantId],
    );
    return rows[0] ? deps.uncarriedOutboxKinds(rows[0].host, tenantId) : [];
  }
  const tx = <T>(fn: (db: Db) => Promise<T>): Promise<T> =>
    withTransaction(pool, fn, deps.beforeCommit);
  const ttx = <T>(tenantId: string, fn: (db: Db) => Promise<T>): Promise<T> => {
    if (!isUuid(tenantId)) throw new ReviewError("not_found");
    return withTenantTransaction(pool, tenantId, fn, deps.beforeCommit);
  };

  // A decision between the count and the page must not change the list's snapshot.
  function readDecided<T>(tenantId: string, fn: (db: Db) => Promise<T>): Promise<T> {
    if (!isUuid(tenantId)) throw new ReviewError("not_found");
    return withRepeatableReadTenantTransaction(pool, tenantId, async (db) => {
      const tenant = await readTenantStateWithGeneration(db, tenantId);
      if (!tenant || tenant.state !== "active") throw new ReviewError("not_found");
      return fn(db);
    });
  }

  async function emitPublished(
    tenantId: string,
    reviewId: string,
    published: PublishedEventDetail,
  ): Promise<void> {
    if (!deps.onReviewEvent) return;
    await Promise.resolve(
      deps.onReviewEvent({
        kind: "review.published",
        tenantId,
        reviewId,
        decisionId: published.decision.id,
        productId: published.productId,
        customerId: published.customerId,
        verifiedBuyer: published.verifiedBuyer,
        incentiveDisclosed: published.incentiveDisclosed,
        hasMedia: published.hasMedia,
      }),
    ).catch(() => {});
  }

  async function readUnscrubbedReviewIdentityInTx(
    db: Db,
    tenantId: string,
    reviewId: string,
  ): Promise<CapturedReviewIdentity | undefined> {
    const { rows } = await db.query<{
      id: string;
      orderId: string | null;
      emailHmac: string | null;
      emailKeyId: string | null;
    }>(
      `select id, order_id as "orderId", author_email_hmac as "emailHmac",
         author_email_key_id as "emailKeyId"
       from review
       where tenant_id = $1 and id = $2 and scrubbed_at is null`,
      [tenantId, reviewId],
    );
    return rows[0];
  }

  /** A batch erasure meets reviews a concurrent run already erased. Those are done, not errors. */
  async function eraseUnlessErased(
    tenantId: string,
    reviewId: string,
    options: EraseReviewsForRedactionOptions & { readonly redactionGeneration?: string } = {},
  ): Promise<void> {
    let captured: CapturedReviewIdentity | undefined;
    await ttx(tenantId, async (db) => {
      const review = await lockForErasure(db, tenantId, reviewId, options);
      if (options.onCapturedInTx || options.onCaptured) {
        captured = await readUnscrubbedReviewIdentityInTx(db, tenantId, reviewId);
      }
      if (review.state !== "erased") await erase(db, review, clock.now());
      // Terminal leaf (Level 4-5): persist captured review identity into customer_redaction_job
      // atomically inside this same transaction AFTER all review/outbox writes.
      if (captured && options.onCapturedInTx) {
        await options.onCapturedInTx(db, captured);
      }
    });
    if (captured) options.onCaptured?.(captured);
  }

  async function savePolicy(
    tenantId: string,
    actor: Actor,
    request: { policy: unknown } | { proposal: unknown; expected: ConfigApproval },
  ) {
    requireLead(actor);
    const { id: approvedById, role: approvedByRole } = actor;
    const change = "policy" in request ? { config: checkedPolicy(request.policy) } : request;
    return ttx(tenantId, async (db) => {
      if (!(await lockTenantConfig(db, tenantId))) throw new ReviewError("not_found");
      await assertTenantActive(db, tenantId);
      if (!(await lockTenant(db, tenantId))) throw new ReviewError("not_found");
      let config: PublishPolicyConfig;
      if ("proposal" in change) {
        const { proposal, expected } = change;
        if (expected?.tenant_id !== tenantId) throw new ReviewError("command_conflict");
        const row = await activePolicy(db, tenantId);
        const current = exportConfig(tenantId, row.version, row.config);
        const plan = diffConfig(current, proposal);
        if (expected.base_revision !== row.version) {
          if (row.version < 2 || expected.base_revision !== row.version - 1 || plan.changes.length)
            throw new ReviewError("stale_revision");
          const prior = await readPolicyVersion(db, tenantId, expected.base_revision);
          if (!prior) throw new ReviewError("stale_revision");
          const original = diffConfig(
            exportConfig(tenantId, prior.version, prior.config),
            proposal,
          );
          if (
            original.plan_hash !== expected.plan_hash ||
            JSON.stringify(original.desired) !== JSON.stringify(current.config)
          )
            throw new ReviewError("stale_revision");
          return { version: row.version, changed: false };
        }
        if (expected.plan_hash !== plan.plan_hash) throw new ReviewError("command_conflict");
        if (!plan.changes.length) return { version: row.version, changed: false };
        config = plan.desired.publish_policy;
      } else config = change.config;
      const version = await insertPolicy(db, {
        tenantId,
        config,
        approvedById,
        approvedByRole,
        now: clock.now(),
      });
      await bindTenantScope(db, tenantId);
      const existingProfile = await activeProfileRevision(db, tenantId);
      if (existingProfile) {
        const syncedProfile: ReviewsProfileV1 = {
          ...existingProfile.profile,
          publishPolicy: config,
        };
        if (canonicalJson(syncedProfile) !== canonicalJson(existingProfile.profile)) {
          await insertProfileRevision(db, {
            tenantId,
            profile: syncedProfile,
            approvedById,
            approvedByRole,
            now: clock.now(),
          });
        }
      }
      await assertTenantConfigWithinLimitsInTx(db, tenantId, { errorCode: "policy_invalid" });
      return { version, changed: true };
    });
  }

  const DOMAIN_SHOP_KEY =
    /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

  const core: ReviewCore = {
    async createTenant(input) {
      return tx(async (db) => {
        const now = clock.now();
        const tenant = await insertTenant(db, { ...input, now });
        await bindTenantScope(db, tenant.id);
        await insertPolicy(db, {
          tenantId: tenant.id,
          config: DEFAULT_PUBLISH_POLICY,
          approvedById: "system",
          approvedByRole: "default",
          now,
        });
        await insertRequestPolicy(db, {
          tenantId: tenant.id,
          config: DEFAULT_REQUEST_POLICY,
          approvedById: "system",
          approvedByRole: "default",
          now,
        });
        const initialProfile: ReviewsProfileV1 = {
          ...DEFAULT_REVIEWS_PROFILE,
          host: {
            ...DEFAULT_REVIEWS_PROFILE.host,
            kind: input.host,
            shopDomain: DOMAIN_SHOP_KEY.test(input.shopKey) ? input.shopKey.toLowerCase() : null,
          },
        };
        await insertProfileRevision(db, {
          tenantId: tenant.id,
          profile: initialProfile,
          approvedById: "system",
          approvedByRole: "default",
          now,
        });
        return tenant;
      });
    },

    activePolicy: (tenantId) => ttx(tenantId, (db) => activePolicy(db, tenantId)),

    async exportConfig(tenantId) {
      return ttx(tenantId, async (db) => {
        if (!(await tenantExists(db, tenantId))) throw new ReviewError("not_found");
        const row = await activePolicy(db, tenantId);
        return exportConfig(tenantId, row.version, row.config);
      });
    },

    async planConfig(tenantId, raw) {
      return diffConfig(await core.exportConfig(tenantId), raw);
    },

    applyConfig: (tenantId, proposal, expected, actor) =>
      savePolicy(tenantId, actor, { proposal, expected }),

    async exportProfile(tenantId) {
      if (!isUuid(tenantId)) throw new ReviewError("not_found");
      return withRepeatableReadTenantTransaction(
        pool,
        tenantId,
        async (db) => (await profileState(db, tenantId, false)).current,
      );
    },

    async planProfile(tenantId, raw) {
      if (!isUuid(tenantId)) throw new ReviewError("not_found");
      return withRepeatableReadTenantTransaction(pool, tenantId, async (db) => {
        const { current } = await profileState(db, tenantId, false);
        const plan = diffProfile(current, raw);
        await assertTenantConfigWithinLimitsInTx(db, tenantId, {
          profileOverride: plan.desired,
          errorCode: "profile_invalid",
        });
        return plan;
      });
    },

    async applyProfile(tenantId, proposal, expected, actor) {
      requireLead(actor);
      if (!isUuid(tenantId)) throw new ReviewError("not_found");
      return withTenantTransaction(
        pool,
        tenantId,
        async (db) => {
          if (!(await lockTenantConfig(db, tenantId))) throw new ReviewError("not_found");
          await assertTenantActive(db, tenantId);
          const { host, current, needsBackfill } = await profileState(db, tenantId, true);
          if (expected?.tenantId !== tenantId) throw new ReviewError("command_conflict");
          const plan = diffProfile(current, proposal);
          if (plan.desired.host.kind !== host) throw new ReviewError("invalid_command");
          if (expected.baseVersion !== current.version) {
            if (
              current.version < 2 ||
              expected.baseVersion !== current.version - 1 ||
              plan.changes.length > 0
            ) {
              throw new ReviewError("stale_revision");
            }
            const prior = await readProfileRevision(db, tenantId, expected.baseVersion);
            if (!prior) throw new ReviewError("stale_revision");
            const original = diffProfile(
              buildProfileExport(tenantId, prior.version, prior.profile),
              proposal,
            );
            if (
              original.planHash !== expected.planHash ||
              canonicalJson(original.desired) !== canonicalJson(current.profile)
            ) {
              throw new ReviewError("stale_revision");
            }
            return { version: current.version, changed: false };
          }
          if (expected.planHash !== plan.planHash) throw new ReviewError("command_conflict");
          const now = clock.now();
          if (needsBackfill) {
            await insertProfileRevision(db, {
              tenantId,
              profile: current.profile,
              approvedById: "system",
              approvedByRole: "default",
              now,
            });
          }
          if (plan.changes.length === 0) return { version: current.version, changed: false };

          if (
            canonicalJson(current.profile.publishPolicy) !==
            canonicalJson(plan.desired.publishPolicy)
          ) {
            await insertPolicy(db, {
              tenantId,
              config: plan.desired.publishPolicy,
              approvedById: actor.id,
              approvedByRole: actor.role,
              now,
            });
          }
          if (
            canonicalJson(current.profile.requestPolicy) !==
            canonicalJson(plan.desired.requestPolicy)
          ) {
            const incentive = await readIncentiveProgram(db, tenantId);
            if (incentive?.enabled) {
              const reqPolicy = plan.desired.requestPolicy;
              const emailTpl = reqPolicy.emailTemplate ?? DEFAULT_EMAIL_TEMPLATE;
              if (
                assembledEmailCopyIsRatingGated(
                  emailTpl,
                  reqPolicy.senderName,
                  null,
                  incentive.disclosureText,
                  reqPolicy.postalAddress,
                ) ||
                (reqPolicy.sms?.messageTemplate !== undefined &&
                  assembledSmsCopyIsRatingGated(
                    reqPolicy.sms.messageTemplate,
                    reqPolicy.senderName,
                    incentive.disclosureText,
                  ))
              ) {
                throw new ReviewError("profile_invalid", {
                  issues: [
                    "requestPolicy combines with incentive_program.disclosure_text to ask for or reward a particular rating",
                  ],
                });
              }
            }
            await insertRequestPolicy(db, {
              tenantId,
              config: plan.desired.requestPolicy,
              approvedById: actor.id,
              approvedByRole: actor.role,
              now,
            });
          }
          const version = await insertProfileRevision(db, {
            tenantId,
            profile: plan.desired,
            approvedById: actor.id,
            approvedByRole: actor.role,
            now,
          });
          if (canonicalJson(current.profile.widgets) !== canonicalJson(plan.desired.widgets)) {
            await reconcileWidgetRefreshJob(db, tenantId, "widget_settings_changed", now);
          }
          if (!sameWidgetTheme(current.profile.widgets.theme, plan.desired.widgets.theme)) {
            await enqueueWidgetThemeRefresh(db, tenantId, now);
          }
          // Sync queues nothing while off, so turning it on pushes every published rating.
          const ratingSyncQueued =
            !current.profile.widgets.metafieldSyncEnabled &&
            plan.desired.widgets.metafieldSyncEnabled
              ? await enqueueRatingSyncForRatedProducts(db, tenantId, now)
              : 0;
          await assertTenantConfigWithinLimitsInTx(db, tenantId, {
            profileOverride: plan.desired,
            errorCode: "profile_invalid",
          });
          return { version, changed: true, ratingSyncQueued };
        },
        deps.beforeCommit,
      );
    },

    async publishPolicy(tenantId, policy, actor) {
      const { version } = await savePolicy(tenantId, actor, { policy });
      return { version };
    },

    async submitReview(tenantId, input, options = {}) {
      const content = parseContent(input.content);
      const authorDisplayName = parseAuthorName(input.author?.displayName);
      if (input.subject.kind === "product") {
        if (!isSafeKey(input.subject.productId))
          throw new ReviewError("invalid_subject", { field: "productId" });
        if (input.subject.variantId !== undefined && !isSafeKey(input.subject.variantId))
          throw new ReviewError("invalid_subject", { field: "variantId" });
      }
      return ttx(tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        await lockTenantRedactionGateShared(db, tenantId);
        await options.assertInTx?.(db);
        const now = clock.now();
        const email = input.author?.email
          ? emailHmac(keyring, tenantId, input.author.email)
          : undefined;
        const received = publicationTransition("none", "submit", "reviewer");
        if (!received.ok) throw new Error("the submit row must be legal");
        const reviewId = await insertReview(db, {
          tenantId,
          subjectKind: input.subject.kind,
          productId: input.subject.kind === "product" ? input.subject.productId : null,
          variantId: input.subject.kind === "product" ? (input.subject.variantId ?? null) : null,
          authorCustomerId: input.author?.customerId ?? null,
          authorDisplayName,
          authorEmailHmac: email?.hmac ?? null,
          authorEmailKeyId: email?.keyId ?? null,
          orderId: input.order?.orderId ?? null,
          lineItemId: input.order?.lineItemId ?? null,
          language: reviewLanguage(input.language, content),
          source: input.source ?? "onsite",
          collectionMethod: input.collectionMethod ?? "unsolicited",
          verificationStatus: input.verification?.status ?? "unverified",
          verificationMethod: input.verification?.method ?? "none",
          verifiedAt: input.verification?.verifiedAt ?? null,
          incentive: input.incentive ?? { kind: "none", disclosed: false },
          affiliation: input.affiliation ?? "none",
          state: received.to,
          now,
        });
        await insertRevision(db, {
          tenantId,
          reviewId,
          n: 1,
          content,
          hash: bodyHash(content.body),
          now,
        });
        if (input.subject.kind === "product")
          await insertFeedEntry(db, { tenantId, reviewId, now });
        await options.writeInTx?.(db, reviewId);

        const review = (await lockReview(db, tenantId, reviewId)) as ReviewRow;
        const screening = await screenRevision(db, review, 1, content, now, authorDisplayName);
        const screened = publicationTransition(review.state, "finish_screening", "system");
        if (!screened.ok) throw new Error("the finish_screening row must be legal");
        await setReviewState(db, {
          review,
          state: screened.to,
          publishedRevision: null,
          publishedAt: false,
          now,
        });
        const published = await autoPublishIfClean(db, tenantId, reviewId, 1, screening, now);
        if (published && deps.onReviewPublishedInTx) {
          await deps.onReviewPublishedInTx(db, {
            kind: "review.published",
            tenantId,
            reviewId,
            decisionId: published.decision.id,
            productId: published.productId,
            customerId: published.customerId,
            verifiedBuyer: published.verifiedBuyer,
            incentiveDisclosed: published.incentiveDisclosed,
            hasMedia: published.hasMedia,
          });
        }
        // Terminal leaf (Level 4-5): coordinate matching review submissions (sampling, onsite,
        // request link, or API) with any open `customer_redaction_job` by appending `reviewId`
        // and incrementing `revision` so in-flight redactions loop and erase it before completing.
        const authorEmail = input.author?.email?.trim();
        await bumpMatchingOpenRedactionJobsInTx(db, tenantId, {
          customerId: input.author?.customerId ?? null,
          orderId: input.order?.orderId ?? null,
          reviewId,
          emailHmacs: email ? [{ hmac: email.hmac, keyId: email.keyId }] : [],
          ...(authorEmail
            ? {
                hmacForKeyId: (keyId: string) =>
                  emailHmac(keyring, tenantId, authorEmail, keyId).hmac,
                fallbackKeyIds: keyring.keyIds(),
              }
            : {}),
          now,
        });
        return { reviewId, published };
      }).then(async ({ reviewId, published }) => {
        if (deps.onReviewEvent) {
          await Promise.resolve(
            deps.onReviewEvent({
              kind: "review.submitted",
              tenantId,
              reviewId,
              productId: input.subject.kind === "product" ? input.subject.productId : null,
              customerId: input.author?.customerId ?? null,
              verifiedBuyer: input.verification?.status === "verified_buyer",
              incentiveDisclosed: input.incentive?.disclosed === true,
            }),
          ).catch(() => {});
        }
        if (published) await emitPublished(tenantId, reviewId, published);
        return { reviewId, state: published ? ("published" as const) : ("pending" as const) };
      });
    },

    async submitRevision(tenantId, reviewId, rawContent, options = {}) {
      const content = parseContent(rawContent);
      return ttx(tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        await lockTenantRedactionGateShared(db, tenantId);
        await options.assertInTx?.(db);
        const review = await lockOrThrow(db, tenantId, reviewId);
        const step = publicationTransition(review.state, "submit_revision", "reviewer");
        if (!step.ok) throw new ReviewError(step.error);
        const now = clock.now();
        const n = review.currentRevision + 1;
        await insertRevision(db, {
          tenantId,
          reviewId,
          n,
          content,
          hash: bodyHash(content.body),
          now,
        });
        await options.writeInTx?.(db, reviewId);
        const names = await db.query<{ name: string | null }>(
          "select author_display_name as name from review where id = $1",
          [reviewId],
        );
        const screening = await screenRevision(
          db,
          { ...review, currentRevision: n },
          n,
          content,
          now,
          names.rows[0]?.name ?? null,
        );
        const published = await autoPublishIfClean(db, tenantId, reviewId, n, screening, now);
        if (published && deps.onReviewPublishedInTx) {
          await deps.onReviewPublishedInTx(db, {
            kind: "review.published",
            tenantId,
            reviewId,
            decisionId: published.decision.id,
            productId: published.productId,
            customerId: published.customerId,
            verifiedBuyer: published.verifiedBuyer,
            incentiveDisclosed: published.incentiveDisclosed,
            hasMedia: published.hasMedia,
          });
        }
        // Terminal leaf (Level 4-5): if an open redaction job targets this review's identity,
        // bump its revision so in-flight redaction loops to erase the newly submitted revision.
        const meta = await db.query<{
          customerId: string | null;
          orderId: string | null;
          emailHmac: string | null;
          emailKeyId: string | null;
        }>(
          `select author_customer_id as "customerId", order_id as "orderId",
             author_email_hmac as "emailHmac", author_email_key_id as "emailKeyId"
           from review where tenant_id = $1 and id = $2`,
          [tenantId, reviewId],
        );
        const revMeta = meta.rows[0];
        await bumpMatchingOpenRedactionJobsInTx(db, tenantId, {
          customerId: revMeta?.customerId ?? null,
          orderId: revMeta?.orderId ?? null,
          reviewId,
          emailHmacs: revMeta?.emailHmac
            ? [{ hmac: revMeta.emailHmac, keyId: revMeta.emailKeyId }]
            : [],
          now,
        });
        return { revision: n, published };
      }).then(async ({ revision, published }) => {
        if (published) await emitPublished(tenantId, reviewId, published);
        return { revision };
      });
    },

    async decide(tenantId, reviewId, rawCommand, actor, commandId, guard) {
      const parsed = parseDecisionCommand(rawCommand);
      if (!parsed.ok) throw new ReviewError(parsed.error.code, parsed.error);
      if ((actor as Actor).kind === "rule") throw new ReviewError("actor_not_allowed");
      if (commandId.trim() === "" || commandId.length > 200)
        throw new ReviewError("invalid_command_id");
      try {
        const outcome = await ttx(tenantId, async (db) => {
          await assertTenantActive(db, tenantId);
          const review = await lockOrThrow(db, tenantId, reviewId);
          const command = parsed.value;
          const { record: decision, replayed } =
            command.action === "change_reason"
              ? await applyChangeReason(db, review, command, actor, commandId, clock.now())
              : await applyDecision(db, review, command, actor, commandId, clock.now(), guard);
          let meta:
            | {
                customerId: string | null;
                verifiedBuyer: boolean;
                incentiveDisclosed: boolean;
                hasMedia: boolean;
              }
            | undefined;
          if (
            !replayed &&
            (deps.onReviewEvent || (decision.action === "publish" && deps.onReviewPublishedInTx)) &&
            (decision.action === "publish" || decision.action === "reject")
          ) {
            meta = await decisionEventDetail(db, tenantId, review.id, decision.action);
            if (decision.action === "publish" && deps.onReviewPublishedInTx) {
              await deps.onReviewPublishedInTx(db, {
                kind: "review.published",
                tenantId,
                reviewId: decision.reviewId,
                decisionId: decision.id,
                productId: review.productId,
                customerId: meta?.customerId ?? null,
                verifiedBuyer: meta?.verifiedBuyer ?? false,
                incentiveDisclosed: meta?.incentiveDisclosed ?? false,
                hasMedia: meta?.hasMedia ?? false,
              });
            }
          }
          return { decision, replayed, productId: review.productId, meta };
        });
        if (
          !outcome.replayed &&
          deps.onReviewEvent &&
          (outcome.decision.action === "publish" || outcome.decision.action === "reject")
        ) {
          await Promise.resolve(
            deps.onReviewEvent({
              kind: outcome.decision.action === "publish" ? "review.published" : "review.rejected",
              tenantId,
              reviewId: outcome.decision.reviewId,
              decisionId: outcome.decision.id,
              productId: outcome.productId,
              customerId: outcome.meta?.customerId ?? null,
              verifiedBuyer: outcome.meta?.verifiedBuyer ?? false,
              incentiveDisclosed: outcome.meta?.incentiveDisclosed ?? false,
              hasMedia: outcome.meta?.hasMedia ?? false,
            }),
          ).catch(() => {});
        }
        return outcome.decision;
      } catch (error) {
        if (isPgError(error, "23505")) throw new ReviewError("command_conflict");
        if (isPgError(error, "23503")) throw new ReviewError("invalid_reference");
        throw error;
      }
    },

    async resolveFlag(tenantId, flagId, event, actor) {
      if (!isUuid(tenantId) || !isUuid(flagId)) throw new ReviewError("not_found");
      await ttx(tenantId, async (db) => {
        const owner = await flagOwner(db, tenantId, flagId);
        if (!owner) throw new ReviewError("not_found");
        await assertTenantActive(db, tenantId);
        await lockOrThrow(db, tenantId, owner);
        const flag = await lockFlag(db, tenantId, flagId);
        if (!flag) throw new ReviewError("not_found");
        if (event === "clear" && (await flagIsCited(db, flag.reviewId, flagId)))
          throw new ReviewError("flag_cited");
        const step = flagTransition(flag.status, event, actor.kind);
        if (!step.ok) throw new ReviewError(step.error);
        await setFlagStatus(db, {
          flagId,
          status: step.to,
          actorId: actor.kind === "person" ? actor.id : "",
          now: clock.now(),
        });
      });
    },

    async sweepDeadlines(tenantId) {
      const now = clock.now();
      const { policy, candidates, days } = await ttx(tenantId, async (db) => {
        const currentPolicy = await activePolicy(db, tenantId);
        const deadlineDays = currentPolicy.config.deadline_days;
        const rows = await overdueCandidates(
          db,
          tenantId,
          new Date(now.getTime() - deadlineDays * 86_400_000),
        );
        return { policy: currentPolicy, candidates: rows, days: deadlineDays };
      });
      const decided: DecisionRecord[] = [];
      for (const { id } of candidates) {
        const record = await ttx(tenantId, async (db) => {
          if ((await lockTenantLifecycle(db, tenantId)) !== "active") return undefined;
          const review = await lockReview(db, tenantId, id);
          if (!review) return undefined;
          // A moderator may have published the text since the candidates were read. Pending media
          // can still hold the review in the queue, but the deadline never decides media, and a
          // review held back by the old app waits for a person.
          const row = await queueRow(db, tenantId, id, { textOnly: true });
          if (!row || row.heldBackAs !== null) return undefined;
          if (!isOverdue(deadlineSince(row), now, days)) return undefined;
          const { record: decision, replayed } = await applyDecision(
            db,
            review,
            { action: "publish", revision: review.currentRevision },
            { kind: "rule", name: "deadline", policyVersion: policy.version },
            `deadline:${review.id}:${review.currentRevision}`,
            now,
          );
          const detail = replayed
            ? undefined
            : await decisionEventDetail(db, tenantId, review.id, "publish");
          if (detail && deps.onReviewPublishedInTx) {
            await deps.onReviewPublishedInTx(db, {
              kind: "review.published",
              tenantId,
              reviewId: id,
              decisionId: decision.id,
              productId: review.productId,
              customerId: detail.customerId,
              verifiedBuyer: detail.verifiedBuyer,
              incentiveDisclosed: detail.incentiveDisclosed,
              hasMedia: detail.hasMedia,
            });
          }
          return { decision, productId: review.productId, detail };
        });
        if (!record) continue;
        decided.push(record.decision);
        // The same post-commit event a person's publish sends, so webhooks, integrations, Flow
        // and the held-back coupon all follow a deadline publish too.
        if (record.detail) {
          await emitPublished(tenantId, id, {
            decision: record.decision,
            productId: record.productId,
            ...record.detail,
          });
        }
      }
      return decided;
    },

    async sweepModerationAlerts(tenantId) {
      const alerts = await ttx(tenantId, async (db) => {
        if ((await lockTenantLifecycle(db, tenantId)) !== "active") return [];
        const policy = await activePolicy(db, tenantId);
        // Read after the connection checkout and the lock wait. A time read before them can be
        // older than the deadline that passed while the sweep waited.
        const recorded = await recordDueModerationAlerts(db, tenantId, {
          now: clock.now(),
          policyVersion: policy.version,
          decisionSlaHours: policy.config.decision_sla_hours,
          deadlineDays: policy.config.deadline_days,
        });
        if (recorded.length > 0) {
          if (deps.onModerationAlertsInTx) {
            await deps.onModerationAlertsInTx(db, tenantId, recorded);
          } else if (deps.onModerationAlertInTx) {
            for (const alert of recorded) await deps.onModerationAlertInTx(db, tenantId, alert);
          }
        }
        return recorded;
      });
      if (deps.onModerationAlert) {
        for (const alert of alerts) {
          try {
            await deps.onModerationAlert(tenantId, alert);
          } catch {}
        }
      }
      return alerts;
    },

    async listModerationAlerts(tenantId, options = {}) {
      const limit = options.limit ?? 100;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
        throw new ReviewError("invalid_command");
      }
      return ttx(tenantId, (db) =>
        listModerationAlerts(db, tenantId, { limit, activeOnly: options.activeOnly ?? false }),
      );
    },

    async eraseReview(tenantId, reviewId, options) {
      let captured: CapturedReviewIdentity | undefined;
      await ttx(tenantId, async (db) => {
        const review = await lockForErasure(db, tenantId, reviewId, {});
        if (review.state !== "erased" && (options?.onCapturedInTx || options?.onCaptured)) {
          captured = await readUnscrubbedReviewIdentityInTx(db, tenantId, reviewId);
        }
        await erase(db, review, clock.now());
        if (captured && options?.onCapturedInTx) {
          await options.onCapturedInTx(db, captured);
        }
      });
      if (captured) options?.onCaptured?.(captured);
    },

    async finalizeErasure(tenantId, reviewId) {
      await ttx(tenantId, async (db) => {
        // The tenant row first, as shop/redact does, and without refusing an inactive tenant:
        // redaction itself finalizes erasures.
        const tenantState = await lockTenantState(db, tenantId);
        // Erasure takes the exclusive gate before changing review state. Under the shared
        // gate an erased review cannot gain another reservation. Lock its order before
        // its review, as collection does. The order flag and the scrub commit together.
        await lockTenantRedactionGateShared(db, tenantId);
        if (tenantState !== "redacting") {
          await preserveErasedOrderReward(db, tenantId, reviewId, keyring);
        }
        await lockImportTombstones(db, tenantId);
        const review = await lockOrThrow(db, tenantId, reviewId);
        if (review.state !== "erased") throw new ReviewError("not_erased");
        const now = clock.now();
        const uncarried = await uncarriedKinds(db, tenantId);
        if (
          (await openJobsForReview(db, tenantId, reviewId, uncarried)) > 0 ||
          (await hasLeasedDeliveryForReview(db, tenantId, reviewId, now)) ||
          (await hasLeasedIntegrationDeliveryForReview(db, tenantId, reviewId, now))
        ) {
          throw new ReviewError("erasure_jobs_pending");
        }
        await db.query(
          `insert into media_deletion_outbox (tenant_id, storage_key, created_at, next_attempt_at)
           select tenant_id, storage_key, $3, $3
           from review_media
           where tenant_id = $1 and review_id = $2`,
          [tenantId, reviewId, now],
        );
        await db.query("select set_config('reviews.erasing', 'on', true)");
        await db.query(
          `update review_revision set title = null, body = null, rating = null, body_hash = null,
             erased_at = $2 where review_id = $1 and erased_at is null`,
          [reviewId, now],
        );
        await db.query(
          `update decision set evidence = '{"kind": "erased"}'::jsonb
           where review_id = $1 and evidence is not null and evidence <> '{"kind": "erased"}'::jsonb`,
          [reviewId],
        );
        await db.query(
          `update review_affiliation_change set reason = '[erased]'
           where tenant_id = $1 and review_id = $2`,
          [tenantId, reviewId],
        );
        await db.query("select set_config('reviews.erasing', 'off', true)");
        await db.query("update screening_flag set span = null where review_id = $1", [reviewId]);
        const replies = await db.query<{ id: string }>(
          `with removed as (
             delete from reply where tenant_id = $1 and review_id = $2 returning id
           ), attempts as (
             delete from reply_command where tenant_id = $1 and review_id = $2 returning reply_id
           )
           select id from removed union select reply_id from attempts`,
          [tenantId, reviewId],
        );
        if (replies.rows.length > 0) {
          await db.query(
            "delete from mail_send_idempotency where tenant_id = $1 and scoped_key = any($2::text[])",
            [
              tenantId,
              replies.rows.flatMap((reply) => {
                const { scopedKey, legacyKey } = replyMailKeys(tenantId, reviewId, reply.id);
                return [scopedKey, legacyKey];
              }),
            ],
          );
        }
        await db.query("delete from collection_command where tenant_id=$1 and review_id=$2", [
          tenantId,
          reviewId,
        ]);
        await db.query("delete from review_media where review_id = $1", [reviewId]);
        await db.query("delete from review_attribute where tenant_id = $1 and review_id = $2", [
          tenantId,
          reviewId,
        ]);
        await db.query("delete from moderation_alert where tenant_id = $1 and review_id = $2", [
          tenantId,
          reviewId,
        ]);
        await deleteShopperSignals(db, tenantId, [reviewId]);
        await db.query("delete from review_translation where tenant_id = $1 and review_id = $2", [
          tenantId,
          reviewId,
        ]);
        await db.query(
          "delete from review_translation_lease where tenant_id = $1 and review_id = $2",
          [tenantId, reviewId],
        );
        await db.query(
          `update incentive_issuance
           set state = 'erased',
               coupon_code = null, emailed_at = null,
               erased_at = $3,
               revocation_pending = (external_discount_id is not null and revoked_at is null)
           where tenant_id = $1 and review_id = $2 and state <> 'erased'`,
          [tenantId, reviewId, now],
        );
        if (review.productId !== null) {
          await db.query(
            "delete from product_ai_summary where tenant_id = $1 and product_id = $2",
            [tenantId, review.productId],
          );
          // An unpublished review leaves the input hash unchanged. Clearing the stored hash makes
          // the next pass rebuild the chips instead of reading them as settled. The refresh state
          // row is locked before the topics, the same order as `saveTopics`.
          await db.query(
            `update product_ai_refresh_state set topics_input_hash = null, attempted_at = '-infinity'
             where tenant_id = $1 and product_id = $2`,
            [tenantId, review.productId],
          );
          // Topic labels and samples may come from the erased text. The refresh pass rebuilds them.
          await db.query("delete from product_ai_topic where tenant_id = $1 and product_id = $2", [
            tenantId,
            review.productId,
          ]);
        }
        await scrubDeliveriesForErasure(db, tenantId, { reviewIds: [reviewId] }, now);
        await scrubIntegrationDeliveriesForErasure(db, tenantId, { reviewIds: [reviewId] }, now);
        await writeTombstones(db, reviewId, now);
        const tenant = await db.query<{ redacting: boolean }>(
          "select redact_requested_at is not null as redacting from tenant where id = $1",
          [tenantId],
        );
        if (review.publishedRevision !== null && tenant.rows[0]?.redacting === false) {
          await enqueueEraseRemoval(db, { tenantId, reviewId, now });
        }
        await db.query("delete from review_external_ref where review_id = $1", [reviewId]);
        // Every item, open, resolved or superseded, holds the export's copy of the buyer's text.
        await db.query("delete from remoderation_item where tenant_id = $1 and review_id = $2", [
          tenantId,
          reviewId,
        ]);
        await deleteFlowDeliveriesForReview(db, tenantId, reviewId);
        await db.query(
          `update review set author_customer_id = null, author_display_name = null,
             author_email_hmac = null, author_email_key_id = null, order_id = null,
             line_item_id = null, variant_id = null, import_key = null, scrubbed_at = $2,
             updated_at = $2 where id = $1`,
          [reviewId, now],
        );
      });
      if (deps.deleteMediaBlob) {
        await core.drainPendingMediaDeletions(tenantId).catch(() => {});
      }
    },

    async drainPendingMediaDeletions(tenantId, limit = 100) {
      if (!isUuid(tenantId) || !deps.deleteMediaBlob) return 0;
      const now = clock.now();
      const pending = await ttx(tenantId, async (db) => {
        await lockTenantState(db, tenantId);
        await reconcileExpiredMediaUploadIntentsInTx(db, tenantId, now);
        const { rows } = await db.query<{ id: string; storageKey: string; attempts: number }>(
          `select id::text as id, storage_key as "storageKey", attempts
           from media_deletion_outbox
           where tenant_id = $1 and done_at is null and next_attempt_at <= $2
           order by next_attempt_at asc, id asc
           limit $3`,
          [tenantId, now, limit],
        );
        return rows;
      });
      let deleted = 0;
      for (const row of pending) {
        try {
          await deps.deleteMediaBlob(row.storageKey);
          await ttx(tenantId, (db) =>
            db.query(
              `update media_deletion_outbox set done_at = $3 where tenant_id = $1 and id = $2::bigint`,
              [tenantId, row.id, clock.now()],
            ),
          );
          deleted++;
        } catch {
          const delaySec = Math.min(60 * 2 ** Math.min(row.attempts, 12), 86_400);
          const nextAttempt = new Date(clock.now().getTime() + delaySec * 1000);
          await ttx(tenantId, (db) =>
            db.query(
              `update media_deletion_outbox
               set attempts = attempts + 1, next_attempt_at = $3
               where tenant_id = $1 and id = $2::bigint and done_at is null`,
              [tenantId, row.id, nextAttempt],
            ),
          ).catch(() => {});
        }
      }
      return deleted;
    },

    async pruneExpiredOnsiteVerifications(tenantId, limit = 500) {
      if (!isUuid(tenantId)) return 0;
      return ttx(tenantId, async (db) => {
        const { rowCount } = await db.query(
          `delete from review_onsite_verification
            where tenant_id = $1
              and id in (select id from review_onsite_verification
                          where tenant_id = $1 and expires_at <= $2
                          order by expires_at
                          limit $3)`,
          [tenantId, clock.now(), limit],
        );
        return rowCount ?? 0;
      });
    },

    async requestTenantRedaction(tenantId) {
      if (!isUuid(tenantId)) return false;
      return ttx(tenantId, async (db) => {
        const { rowCount } = await db.query(
          `update tenant
           set redact_requested_at = coalesce(redact_requested_at, $2)
           where id = $1 and uninstalled_at is not null`,
          [tenantId, clock.now()],
        );
        return (rowCount ?? 0) > 0;
      });
    },

    async processTenantRedaction(tenantId, options = {}) {
      const idle = {
        completed: false,
        remainingHostGrants: 0,
        remainingReviews: 0,
        remainingCacheJobs: 0,
        remainingMediaDeletes: 0,
        remainingVideoCleanups: 0,
        remainingSyndicationRemovals: 0,
      };
      if (!isUuid(tenantId)) {
        return idle;
      }
      const batchSize = options.batchSize ?? 500;
      const maxBatches = options.maxBatches ?? Number.POSITIVE_INFINITY;

      const cycleEnd = { finished: { ...idle, completed: true }, stale: idle };

      const started = await ttx(tenantId, async (db) => {
        const { rows } = await db.query<{ redacted: boolean; generation: string }>(
          `select redacted_at is not null as redacted, lifecycle_generation::text as generation
           from tenant
           where id = $1 and uninstalled_at is not null and redact_requested_at is not null
           for share`,
          [tenantId],
        );
        if (!rows[0]) return idle;
        if (rows[0].redacted) return { ...idle, completed: true };
        await stopTenantDeliveries(db, tenantId, clock.now());
        await stopTenantIntegrationDeliveries(db, tenantId, clock.now(), "tenant_redacted");
        return rows[0].generation;
      });
      if (typeof started !== "string") return started;
      const generation = started;
      const hostGrantDeleted = options.deleteHostGrant
        ? await options.deleteHostGrant().catch(() => false)
        : true;
      const hostGrantEnded = options.deleteHostGrant !== undefined && hostGrantDeleted;

      for (let pass = 0; pass < maxBatches; pass++) {
        const batch = await ttx(tenantId, async (db) => {
          const { rows } = await db.query<{ id: string }>(
            `select id from review
             where tenant_id = $1 and state <> 'erased'
             order by id asc
             limit $2`,
            [tenantId, batchSize],
          );
          return rows.map((r) => r.id);
        });
        if (batch.length === 0) break;
        for (const reviewId of batch) {
          try {
            await eraseUnlessErased(tenantId, reviewId, { redactionGeneration: generation });
          } catch (error) {
            if (error instanceof TenantNotRedactingError) return idle;
            throw error;
          }
          await options.onReviewErased?.(reviewId);
        }
      }

      const settled = await ttx(tenantId, async (db) => {
        const cycle = await lockRedactionCycle(db, tenantId, generation, "update");
        if (cycle !== "current") return cycleEnd[cycle];
        await enqueueShopRedactionRemovals(db, {
          tenantId,
          now: clock.now(),
          pageSize: removalPageSize,
        });
        await db.query(
          `update outbox
           set done_at = coalesce(done_at, $2)
           where tenant_id = $1
             and done_at is null
             and kind in ('sync_rating', 'rewrite_widget_metafield')`,
          [tenantId, clock.now()],
        );
        return null;
      });
      if (settled) return settled;
      if (options.dispatchSyndicationRemovals) {
        await options.dispatchSyndicationRemovals().catch(() => {});
      }
      if (options.drainCacheInvalidations) {
        await options.drainCacheInvalidations().catch(() => {});
      }

      for (let pass = 0; pass < maxBatches; pass++) {
        const finalized = await core.finalizePendingErasures(tenantId, batchSize);
        if (finalized.length === 0) break;
      }
      for (let pass = 0; pass < maxBatches; pass++) {
        const drained = await core.drainPendingMediaDeletions(tenantId, batchSize);
        if (drained === 0) break;
      }
      if (options.drainVideoCleanups) {
        await options.drainVideoCleanups().catch(() => {});
      }

      return ttx(tenantId, async (db) => {
        const cycle = await lockRedactionCycle(db, tenantId, generation, "update");
        if (cycle !== "current") return cycleEnd[cycle];

        await db.query("delete from product_answer where tenant_id = $1", [tenantId]);
        await db.query("delete from product_question where tenant_id = $1", [tenantId]);
        // Summary, refresh state, then topics: the order `finalizeErasure` and `saveTopics` use.
        await db.query("delete from product_ai_summary where tenant_id = $1", [tenantId]);
        await db.query("delete from product_ai_refresh_state where tenant_id = $1", [tenantId]);
        await db.query("delete from product_ai_topic where tenant_id = $1", [tenantId]);
        await db.query("delete from review_engagement_event where tenant_id = $1", [tenantId]);
        await db.query("delete from review_attributed_order where tenant_id = $1", [tenantId]);
        await db.query("delete from review_attribution_daily_rollup where tenant_id = $1", [
          tenantId,
        ]);
        await db.query("delete from attribution_rollup_state where tenant_id = $1", [tenantId]);
        await db.query("delete from moderation_alert where tenant_id = $1", [tenantId]);
        await deleteShopperSignals(db, tenantId, null);
        await db.query("delete from review_translation where tenant_id = $1", [tenantId]);
        // A holder that outlives this delete saves nothing: it no longer owns the lease.
        await db.query("delete from review_translation_lease where tenant_id = $1", [tenantId]);
        await db.query("delete from checkout_cro_order_attribution where tenant_id = $1", [
          tenantId,
        ]);
        await db.query("delete from checkout_cro_exposure where tenant_id = $1", [tenantId]);
        await db.query("delete from checkout_cro_daily_rollup where tenant_id = $1", [tenantId]);
        await db.query("delete from feed_token where tenant_id = $1", [tenantId]);
        await db.query("delete from mail_send_idempotency where tenant_id = $1", [tenantId]);
        await db.query("delete from mail_feedback_dedupe where tenant_id = $1", [tenantId]);
        await db.query("delete from mail_suppression_v2 where tenant_id = $1", [tenantId]);
        await db.query("delete from suppression where tenant_id = $1", [tenantId]);
        await db.query("delete from sms_send_idempotency where tenant_id = $1", [tenantId]);
        await db.query("delete from sms_suppression where tenant_id = $1", [tenantId]);
        await db.query("delete from collection_submit_rate where tenant_id = $1", [tenantId]);
        await db.query("delete from request where tenant_id = $1", [tenantId]);
        await db.query("delete from review_request_order where tenant_id = $1", [tenantId]);
        await db.query("delete from review_erased_order_key where tenant_id = $1", [tenantId]);
        await db.query("delete from customer_redaction_job where tenant_id = $1", [tenantId]);
        await db.query("delete from customer_data_request_export where tenant_id = $1", [tenantId]);
        await db.query("delete from pending_host_order_event where tenant_id = $1", [tenantId]);
        await db.query("delete from review_onsite_verification where tenant_id = $1", [tenantId]);
        await db.query("delete from tenant_sms_credential where tenant_id = $1", [tenantId]);
        await reconcileExpiredMediaUploadIntentsInTx(db, tenantId, clock.now());
        // A bounded redaction pass can reach this sweep before every review has
        // been erased. Scrub retained reservations before awaiting late receipts.
        if (!hostGrantEnded) {
          await db.query(
            `update incentive_issuance
                set state = 'erased', coupon_code = null, emailed_at = null,
                    erased_at = coalesce(erased_at, $2),
                    revocation_pending = (external_discount_id is not null and revoked_at is null)
              where tenant_id = $1 and state <> 'erased'`,
            [tenantId, clock.now()],
          );
        }
        await db.query(
          `delete from incentive_issuance i where i.tenant_id = $1 and
            ($2 or (i.unresolved_creates = 0 and not i.revocation_pending and not exists (
              select 1 from incentive_additional_receipt a
              where a.tenant_id = i.tenant_id and a.review_id = i.review_id and a.revocation_pending
            )))`,
          [tenantId, hostGrantEnded],
        );
        await db.query("delete from incentive_program where tenant_id = $1", [tenantId]);
        await db.query("delete from sampling_recipient where tenant_id = $1", [tenantId]);
        await db.query("delete from sampling_campaign where tenant_id = $1", [tenantId]);
        await db.query("delete from review_attribute where tenant_id = $1", [tenantId]);
        await deleteCustomQuestionsForTenant(db, tenantId);
        await db.query("delete from remoderation_item where tenant_id = $1", [tenantId]);
        await db.query("delete from widget_refresh_job where tenant_id = $1", [tenantId]);
        await db.query("delete from shopify_flow_delivery where tenant_id = $1", [tenantId]);
        await db.query("delete from import_preview where tenant_id = $1", [tenantId]);
        await db.query("delete from collection_command where tenant_id = $1", [tenantId]);
        await db.query("delete from reply_command where tenant_id = $1", [tenantId]);
        await db.query("delete from reply_templates where tenant_id = $1", [tenantId]);
        await db.query("delete from review_follow_up where tenant_id = $1", [tenantId]);
        await db.query("delete from review_workspace where tenant_id = $1", [tenantId]);
        await db.query("delete from import_reply_restriction where tenant_id = $1", [tenantId]);
        await db.query("delete from import_batch where tenant_id = $1", [tenantId]);
        await db.query(
          "delete from product_rating_summary where tenant_id = $1 and published_count = 0",
          [tenantId],
        );
        await db.query("delete from product_rating_sync_state where tenant_id = $1", [tenantId]);
        await db.query("delete from product_name where tenant_id = $1", [tenantId]);
        await db.query("delete from store_rating_summary where tenant_id = $1", [tenantId]);
        await db.query("delete from escalation where tenant_id = $1", [tenantId]);
        await db.query("delete from workflow_runs where workspace_id = $1::text", [tenantId]);
        await db.query("delete from product_review_group_share where owner_tenant_id = $1", [
          tenantId,
        ]);
        await db.query(
          `update product_review_group_share
           set status = 'revoked', revoked_at = coalesce(revoked_at, $2)
           where target_tenant_id = $1 and status <> 'revoked'`,
          [tenantId, clock.now()],
        );
        await db.query("delete from product_review_group where tenant_id = $1", [tenantId]);
        await db.query("delete from rating_sync_log where tenant_id = $1", [tenantId]);
        await db.query("delete from syndication_export_log where tenant_id = $1", [tenantId]);
        await db.query("delete from tenant_billing_subscription where tenant_id = $1", [tenantId]);
        await db.query(
          `delete from shop_app_sync_lease
           where tenant_id = $1 and (leased_until is null or leased_until <= clock_timestamp())`,
          [tenantId],
        );
        const shopAppLeased =
          (
            await db.query(
              `select 1 from shop_app_sync_lease
               where tenant_id = $1 limit 1`,
              [tenantId],
            )
          ).rowCount === 1;
        const counts = await db.query<{
          remainingReviews: number;
          remainingCacheJobs: number;
          remainingMediaDeletes: number;
          remainingMediaUploads: number;
          remainingVideoCleanups: number;
        }>(
          `select
             (select count(*)::int from review
              where tenant_id = $1 and (state <> 'erased' or scrubbed_at is null)) as "remainingReviews",
             (select count(*)::int from outbox
              where tenant_id = $1 and done_at is null
                and kind <> all($2::outbox_kind[])) as "remainingCacheJobs",
             (select count(*)::int from media_deletion_outbox
              where tenant_id = $1 and done_at is null) as "remainingMediaDeletes",
             (select count(*)::int from media_upload_intent
              where tenant_id = $1) as "remainingMediaUploads",
             (select count(*)::int from review_media_video_cleanup
              where tenant_id = $1 and completed_at is null)
             + (select count(*)::int from review_media_video_asset
              where tenant_id = $1 and status <> 'deleted') as "remainingVideoCleanups"`,
          [tenantId, await uncarriedKinds(db, tenantId)],
        );
        const remaining = counts.rows[0] ?? {
          remainingReviews: 0,
          remainingCacheJobs: 0,
          remainingMediaDeletes: 0,
          remainingMediaUploads: 0,
          remainingVideoCleanups: 0,
        };
        await enqueueShopRedactionRemovals(db, {
          tenantId,
          now: clock.now(),
          pageSize: removalPageSize,
        });
        const remainingSyndicationRemovals = await openRemovalDeliveries(db, tenantId);
        const deliveryLeased = await hasLeasedDelivery(db, tenantId, clock.now());
        if (remaining.remainingReviews === 0 && !deliveryLeased) {
          await db.query("delete from outbound_webhook_delivery where tenant_id = $1", [tenantId]);
          await db.query("delete from outbound_webhook_endpoint where tenant_id = $1", [tenantId]);
        }
        // Claims skip a redacting tenant, but a send confirmed before the redaction may still be
        // in flight. Its lease holds the integration rows, and the redaction, until it settles.
        const integrationLeased = await hasLeasedIntegrationDelivery(db, tenantId, clock.now());
        if (remaining.remainingReviews === 0 && !integrationLeased) {
          await deleteTenantIntegrations(db, tenantId);
        }
        if (remaining.remainingReviews === 0 && remainingSyndicationRemovals === 0) {
          await db.query("delete from retail_syndication_delivery where tenant_id = $1", [
            tenantId,
          ]);
          await db.query("delete from retail_syndication_target where tenant_id = $1", [tenantId]);
        }
        const pendingMediaCount = remaining.remainingMediaDeletes + remaining.remainingMediaUploads;
        const mediaDone = !deps.deleteMediaBlob || pendingMediaCount === 0;
        const completed =
          hostGrantDeleted &&
          !deliveryLeased &&
          !integrationLeased &&
          !shopAppLeased &&
          remaining.remainingReviews === 0 &&
          remaining.remainingCacheJobs === 0 &&
          mediaDone &&
          remaining.remainingVideoCleanups === 0 &&
          remainingSyndicationRemovals === 0;
        if (completed) {
          await db.query(
            "update tenant set redacted_at = coalesce(redacted_at, $2) where id = $1",
            [tenantId, clock.now()],
          );
        }
        return {
          completed,
          remainingHostGrants: hostGrantDeleted ? 0 : 1,
          remainingReviews: remaining.remainingReviews,
          remainingCacheJobs: remaining.remainingCacheJobs,
          remainingMediaDeletes: deps.deleteMediaBlob ? pendingMediaCount : 0,
          remainingVideoCleanups: remaining.remainingVideoCleanups,
          remainingSyndicationRemovals,
        };
      });
    },

    async finalizePendingErasures(tenantId, limit = 100, options = {}) {
      if (!isUuid(tenantId)) return [];
      const allowedReviewIds = options.reviewIds
        ? [...new Set(options.reviewIds.filter((id) => isUuid(id)))]
        : undefined;
      if (allowedReviewIds !== undefined && allowedReviewIds.length === 0) return [];
      const ids = await ttx(tenantId, async (db) => {
        const uncarried = await uncarriedKinds(db, tenantId);
        const { rows } = allowedReviewIds
          ? await db.query<{ id: string }>(
              `select r.id
               from review r
               where r.tenant_id = $1
                 and r.id = any($4::uuid[])
                 and r.state = 'erased'
                 and r.scrubbed_at is null
                 and not exists (
                   select 1 from outbox o
                   where o.tenant_id = r.tenant_id and o.review_id = r.id
                     and ${ERASURE_BLOCKING_JOB_SQL}
                 )
               order by r.updated_at asc
               limit $2`,
              [tenantId, limit, uncarried, allowedReviewIds],
            )
          : await db.query<{ id: string }>(
              `select r.id
               from review r
               where r.tenant_id = $1
                 and r.state = 'erased'
                 and r.scrubbed_at is null
                 and not exists (
                   select 1 from outbox o
                   where o.tenant_id = r.tenant_id and o.review_id = r.id
                     and ${ERASURE_BLOCKING_JOB_SQL}
                 )
               order by r.updated_at asc
               limit $2`,
              [tenantId, limit, uncarried],
            );
        return rows.map((row) => row.id);
      });
      const finalized: string[] = [];
      for (const id of ids) {
        try {
          await core.finalizeErasure(tenantId, id);
          finalized.push(id);
        } catch (error) {
          if (error instanceof ReviewError && error.code === "erasure_jobs_pending") continue;
          throw error;
        }
      }
      return finalized;
    },

    async eraseReviewsForCustomer(tenantId, customerId, options) {
      if (!isUuid(tenantId)) return [];
      const rows = await ttx(tenantId, async (db) => {
        const res = await db.query<{ id: string }>(
          "select id from review where tenant_id = $1 and author_customer_id = $2 and state <> 'erased'",
          [tenantId, customerId],
        );
        return res.rows;
      });
      for (const { id } of rows) await eraseUnlessErased(tenantId, id, options);
      return rows.map((row) => row.id);
    },

    async eraseReviewsForEmail(tenantId, email, options) {
      if (!isUuid(tenantId)) return [];
      const matched = await ttx(tenantId, async (db) => {
        const { rows: keys } = await db.query<{ keyId: string }>(
          `select distinct author_email_key_id as "keyId" from review
           where tenant_id = $1 and author_email_key_id is not null`,
          [tenantId],
        );
        const ids: string[] = [];
        for (const { hmac, keyId } of emailHmacsForKeys(
          keyring,
          tenantId,
          email,
          keys.map((row) => row.keyId),
        )) {
          const { rows } = await db.query<{ id: string }>(
            `select id from review where tenant_id = $1 and author_email_hmac = $2
               and author_email_key_id = $3 and state <> 'erased'`,
            [tenantId, hmac, keyId],
          );
          for (const { id } of rows) ids.push(id);
        }
        return ids;
      });
      for (const id of matched) await eraseUnlessErased(tenantId, id, options);
      return matched;
    },

    async eraseReviewsForEmailHmacs(tenantId, emailHmacs, options) {
      const hashes = [...new Set(emailHmacs.map((h) => h.trim()).filter(Boolean))];
      if (!isUuid(tenantId) || hashes.length === 0) return [];
      const matched = await ttx(tenantId, async (db) => {
        const { rows } = await db.query<{ id: string }>(
          `select id from review
           where tenant_id = $1 and author_email_hmac = any($2::text[]) and state <> 'erased'`,
          [tenantId, hashes],
        );
        return rows.map((row) => row.id);
      });
      for (const id of matched) await eraseUnlessErased(tenantId, id, options);
      return matched;
    },

    async eraseReviewsForOrders(tenantId, orderIds, options) {
      if (!isUuid(tenantId) || orderIds.length === 0) return [];
      const rows = await ttx(tenantId, async (db) => {
        const res = await db.query<{ id: string }>(
          `select id from review
           where tenant_id = $1 and order_id = any($2::text[]) and state <> 'erased'`,
          [tenantId, [...orderIds]],
        );
        return res.rows;
      });
      for (const { id } of rows) await eraseUnlessErased(tenantId, id, options);
      return rows.map((row) => row.id);
    },

    async redactionOrderIds(tenantId, customerId, emails, extraEmailHmacs = []) {
      if (!isUuid(tenantId)) return [];
      return ttx(tenantId, async (db) => {
        const { rows: keys } = await db.query<{ keyId: string }>(
          `select distinct author_email_key_id as "keyId" from review
           where tenant_id = $1 and author_email_key_id is not null`,
          [tenantId],
        );
        const keyIds = keys.map((row) => row.keyId);
        const hmacs = [
          ...new Set([
            ...emails.flatMap((email) =>
              emailHmacsForKeys(keyring, tenantId, email, keyIds).map((h) => h.hmac),
            ),
            ...extraEmailHmacs.map((h) => h.trim()).filter(Boolean),
          ]),
        ];
        const { rows } = await db.query<{ orderId: string }>(
          `select distinct order_id as "orderId" from review
           where tenant_id = $1 and order_id is not null
             and (author_customer_id = $2 or author_email_hmac = any($3::text[]))`,
          [tenantId, customerId, hmacs],
        );
        return rows.map((row) => row.orderId);
      });
    },

    async recoverReviewRedactionTargets(
      tenantId,
      customerId,
      emails,
      extraEmailHmacs = [],
      orderIds = [],
    ) {
      if (!isUuid(tenantId)) return { orderIds: [], reviewIds: [], emailHmacs: [] };
      return ttx(tenantId, async (db) => {
        const { rows: keys } = await db.query<{ keyId: string }>(
          `select distinct author_email_key_id as "keyId" from review
           where tenant_id = $1 and author_email_key_id is not null`,
          [tenantId],
        );
        const keyIds = keys.map((row) => row.keyId);
        const hmacs = [
          ...new Set([
            ...emails.flatMap((email) =>
              emailHmacsForKeys(keyring, tenantId, email, keyIds).map((h) => h.hmac),
            ),
            ...extraEmailHmacs.map((h) => h.trim()).filter(Boolean),
          ]),
        ];
        const { rows } = await db.query<{
          id: string;
          orderId: string | null;
          emailHmac: string | null;
          emailKeyId: string | null;
        }>(
          `select id, order_id as "orderId", author_email_hmac as "emailHmac",
             author_email_key_id as "emailKeyId"
           from review
           where tenant_id = $1
             and scrubbed_at is null
             and (
               author_customer_id = $2
               or order_id = any($3::text[])
               or author_email_hmac = any($4::text[])
             )`,
          [tenantId, customerId, [...orderIds], hmacs],
        );
        const seenHmacs = new Map<string, string | null>();
        const foundOrders = new Set<string>();
        const foundReviews = new Set<string>();
        for (const row of rows) {
          foundReviews.add(row.id);
          if (row.orderId) foundOrders.add(row.orderId);
          if (row.emailHmac) {
            const existing = seenHmacs.get(row.emailHmac);
            if (existing === undefined || (existing === null && row.emailKeyId !== null)) {
              seenHmacs.set(row.emailHmac, row.emailKeyId);
            }
          }
        }
        return {
          orderIds: [...foundOrders],
          reviewIds: [...foundReviews],
          emailHmacs: [...seenHmacs.entries()].map(([hmac, keyId]) => ({ hmac, keyId })),
        };
      });
    },

    tombstoneHits: (tenantId, probe) =>
      isUuid(tenantId)
        ? ttx(tenantId, (db) => tombstoneHits(db, tenantId, probe))
        : Promise.resolve({ importKey: false, refs: [] }),

    async moderationQueue(tenantId, limit = MAX_QUEUE_ITEMS, team = false) {
      if (!isUuid(tenantId)) return [];
      const rows = await ttx(tenantId, (db) =>
        queueRows(db, tenantId, Math.min(MAX_QUEUE_ITEMS, limit), team),
      );
      return takeWithinByteBudget(rows.map(toModerationItem), MAX_QUEUE_RESPONSE_BYTES, limit);
    },

    async moderationItem(tenantId, reviewId, team = false) {
      if (!isUuid(tenantId) || !isUuid(reviewId)) throw new ReviewError("not_found");
      const row = await ttx(tenantId, (db) => queueRow(db, tenantId, reviewId, { team }));
      if (!row) throw new ReviewError("not_found");
      return toModerationItem(row);
    },

    async moderateMedia(tenantId, reviewId, mediaId, rawCommand, actor) {
      if ((actor as Actor).kind !== "person") throw new ReviewError("actor_not_allowed");
      const parsed = parseMediaModerationCommand(rawCommand);
      if (!parsed.ok) throw new ReviewError(parsed.error.code, parsed.error);
      if (!isUuid(tenantId) || !isUuid(reviewId) || !isUuid(mediaId)) {
        throw new ReviewError("not_found");
      }
      return ttx(tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        const review = await lockOrThrow(db, tenantId, reviewId);
        if (review.state === "erased") throw new ReviewError("illegal_transition");
        const { rows } = await db.query<ModerationMediaView>(
          `select id, kind, status, width, height from review_media
           where tenant_id = $1 and review_id = $2 and id = $3 for update`,
          [tenantId, reviewId, mediaId],
        );
        const current = rows[0];
        if (!current) throw new ReviewError("not_found");

        let nextStatus: MediaStatus;
        if (parsed.value.action === "reject") {
          nextStatus = "rejected";
        } else if (review.state === "pending") {
          nextStatus = "pending";
        } else if (review.state === "published") {
          nextStatus = "published";
        } else {
          throw new ReviewError("illegal_transition");
        }

        if (nextStatus !== current.status) {
          await db.query(
            `update review_media set status = $4
             where tenant_id = $1 and review_id = $2 and id = $3`,
            [tenantId, reviewId, mediaId, nextStatus],
          );
          if (review.state === "published") {
            await enqueue(db, {
              tenantId,
              reviewId: review.id,
              productId: review.productId,
              mediaId: current.id,
              cause: nextStatus === "rejected" ? "unpublish" : "publish",
              decisionId: null,
              now: clock.now(),
            });
          }
        }
        return {
          id: current.id,
          kind: current.kind,
          status: nextStatus,
          width: current.width,
          height: current.height,
        };
      });
    },

    async setReviewAffiliation(rawTenantId, reviewId, input) {
      const { actor, affiliation, commandId } = input;
      if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
      const reason = input.reason.trim();
      if (!isReviewAffiliation(affiliation)) {
        throw new ReviewError("invalid_command", { field: "affiliation" });
      }
      if (reason === "" || reason.length > 500 || reason.includes("\0")) {
        throw new ReviewError("invalid_command", { field: "reason" });
      }
      if (commandId.trim() === "" || commandId.length > 200 || commandId.includes("\0")) {
        throw new ReviewError("invalid_command_id");
      }
      return ttx(rawTenantId, async (db) => {
        await assertTenantActive(db, rawTenantId);
        const review = await lockOrThrow(db, rawTenantId, reviewId);
        if (review.state === "erased") throw new ReviewError("illegal_transition");
        const { tenantId } = review;
        if (affiliation === "none") {
          const stored = await db.query<{ affiliation: ReviewAffiliation }>(
            "select affiliation::text as affiliation from review where tenant_id = $1 and id = $2",
            [tenantId, review.id],
          );
          if (stored.rows[0]?.affiliation !== "none") requireLead(actor);
        }
        const commandHash = (keyId: string) =>
          createHmac("sha256", keyring.tenantKey(tenantId, keyId, "affiliation_command"))
            .update(commandId, "utf8")
            .digest("hex");
        await db.query(
          `select pg_advisory_xact_lock(hashtextextended($1::text || ':affiliation_cmd:' || $2, 0))`,
          [tenantId, commandId],
        );
        const replay = await db.query<{ reviewId: string; affiliation: ReviewAffiliation }>(
          `select review_id as "reviewId", affiliation::text as affiliation
           from review_affiliation_command
           where tenant_id = $1 and command_id_hash = any($2::text[])`,
          [tenantId, keyring.keyIds().map(commandHash)],
        );
        const replayed = replay.rows[0];
        if (replayed) {
          if (replayed.reviewId !== review.id || replayed.affiliation !== affiliation) {
            throw new ReviewError("command_conflict");
          }
          return { reviewId: review.id, affiliation };
        }
        const now = clock.now();
        const hash = commandHash(keyring.currentKeyId(tenantId));
        await db.query(
          `insert into review_affiliation_command
             (tenant_id, command_id_hash, review_id, affiliation, at)
           values ($1, $2, $3, $4::affiliation_kind, $5)`,
          [tenantId, hash, review.id, affiliation, now],
        );
        const changed = await db.query(
          `with previous as (
             select affiliation from review where tenant_id = $1 and id = $2
           ), updated as (
             update review set affiliation = $3::affiliation_kind, updated_at = $4
             where tenant_id = $1 and id = $2 and affiliation <> $3::affiliation_kind
             returning id
           )
           insert into review_affiliation_change
             (tenant_id, review_id, affiliation_before, affiliation_after, reason, actor_id,
              actor_role, command_id_hash, at)
           select $1, updated.id, previous.affiliation, $3::affiliation_kind, $5, $6, $7, $8, $4
           from updated, previous`,
          [tenantId, review.id, affiliation, now, reason, actor.id, actor.role, hash],
        );
        if (changed.rowCount && review.state === "published") {
          await enqueue(db, {
            tenantId,
            reviewId: review.id,
            productId: review.productId,
            cause: "publish_revision",
            decisionId: null,
            now,
          });
        }
        return { reviewId: review.id, affiliation };
      }).catch((error: unknown) => {
        throw isPgError(error, "23505") ? new ReviewError("command_conflict") : error;
      });
    },

    async moderationMediaBlobRef(tenantId, reviewId, mediaId) {
      if (!isUuid(tenantId) || !isUuid(reviewId) || !isUuid(mediaId)) return null;
      return ttx(
        tenantId,
        async (db) => (await adminMediaBlobRef(db, tenantId, reviewId, mediaId)) ?? null,
      );
    },

    async decidedReview(tenantId, reviewId) {
      if (!isUuid(tenantId) || !isUuid(reviewId)) throw new ReviewError("not_found");
      return ttx(tenantId, async (db) => {
        const review = await reviewForDecidedView(db, tenantId, reviewId);
        if (!review || review.state === "erased") throw new ReviewError("not_found");
        const decisions = await decisionsForReview(db, tenantId, reviewId);
        const effectiveId = await effectiveReviewDecisionId(db, reviewId);
        const effective = decisions.find((decision) => decision.id === effectiveId);
        if (!effective || !["published", "rejected", "unpublished"].includes(review.state)) {
          throw new ReviewError("review_undecided");
        }
        const n =
          review.state === "rejected"
            ? effective.revisionN
            : (review.publishedRevision ?? effective.revisionN);
        const revision = await revisionWithRating(db, reviewId, n);
        if (!revision) throw new ReviewError("not_found");
        const flags = await flagsFor(db, reviewId, n);
        const { total: replyCount, unconfirmedEmail } = await decidedReviewReplyStats(
          db,
          tenantId,
          reviewId,
        );
        const names = await storedProductNames(db, tenantId, [review.productId]);
        const view = {
          id: review.id,
          productName: names.get(review.productId ?? "") ?? null,
          state: review.state,
          ...(review.heldBackAs ? { heldBackAs: review.heldBackAs } : {}),
          revision: {
            ...revision,
            title: revision.title === null ? null : clipText(revision.title, MAX_TITLE_CHARS),
            body: clipText(revision.body, MAX_BODY_CHARS),
          },
          decision: shownDecision(effective),
          replyCount,
          ...(unconfirmedEmail ? { unconfirmedEmail } : {}),
        };
        const shownFlags = flags.map((flag) => ({
          ...flag,
          span: flag.span === null ? null : clipText(flag.span, MAX_BODY_CHARS),
        }));
        return {
          ...view,
          flags: takeWithinByteBudget(
            shownFlags,
            DETAIL_BYTE_BUDGET - Buffer.byteLength(JSON.stringify(view)),
            Infinity,
          ),
        };
      });
    },

    async listReviewReplies(tenantId, reviewId, options = {}) {
      const page = checkedReplyPage(options);
      if (!isUuid(tenantId) || !isUuid(reviewId)) throw new ReviewError("not_found");
      return ttx(tenantId, async (db) => {
        const review = await reviewForDecidedView(db, tenantId, reviewId);
        if (!review || review.state === "erased") throw new ReviewError("not_found");
        if (!(DECIDED_STATES as readonly string[]).includes(review.state))
          throw new ReviewError("review_undecided");
        return decidedReviewReplyPage(db, tenantId, reviewId, page);
      });
    },

    async listDecidedReviews(tenantId, options = {}) {
      const filter = checkedDecidedReviewFilter(options);
      return readDecided(tenantId, (db) => decidedReviewPage(db, tenantId, filter));
    },
    async exportReviewRows(tenantId, options = {}) {
      if (options.limit !== undefined || options.offset !== undefined)
        throw new ReviewError("invalid_command");
      const filter = checkedDecidedReviewFilter(options);
      return readDecided(tenantId, (db) => decidedReviewExport(db, tenantId, filter));
    },
    async exportReviewRowsPage(tenantId, options, after) {
      if (options.limit !== undefined || options.offset !== undefined)
        throw new ReviewError("invalid_command");
      if (after !== null && !isUuid(after)) throw new ReviewError("invalid_command");
      const filter = checkedDecidedReviewFilter(options);
      return readDecided(tenantId, (db) =>
        decidedReviewExportPage(db, tenantId, filter, after, REVIEW_EXPORT_PAGE_ROWS),
      );
    },
    async exportReviewRatings(tenantId, options = {}) {
      if (options.limit !== undefined || options.offset !== undefined)
        throw new ReviewError("invalid_command");
      const filter = checkedDecidedReviewFilter(options);
      return readDecided(tenantId, (db) => decidedRatingSnapshot(db, tenantId, filter));
    },

    async listProducts(tenantId, options = {}) {
      const { limit = PRODUCT_LIST_LIMITS.defaultLimit, search } = options;
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > PRODUCT_LIST_LIMITS.maxLimit ||
        (search !== undefined && search.length > DECIDED_REVIEW_LIMITS.maxSearchChars)
      )
        throw new ReviewError("invalid_command");
      return ttx(tenantId, async (db) => ({
        items: await productList(db, tenantId, {
          limit,
          ...(search === undefined ? {} : { search }),
        }),
      }));
    },

    async auditTimeline(tenantId, reviewId, filter) {
      if (!isUuid(tenantId) || !isUuid(reviewId)) throw new ReviewError("not_found");
      if (filter !== undefined) {
        const lookup: DecisionLookup = typeof filter === "string" ? { decisionId: filter } : filter;
        if (!isUuid(lookup.batchId === undefined ? lookup.decisionId : lookup.batchId))
          throw new ReviewError("invalid_command");
        const records = await ttx(tenantId, (db) =>
          decisionHistory(db, tenantId, reviewId, lookup),
        );
        if (!records.length) throw new ReviewError("not_found");
        return records.map((decision): AuditEntry => ({
          kind: "decision",
          at: decision.at,
          decision,
        }));
      }
      const { revisions, decisions, erased } = await ttx(tenantId, async (db) => {
        const revs = await timelineRevisions(db, tenantId, reviewId);
        const decs = await decisionsForReview(db, tenantId, reviewId);
        const er = await erasedAt(db, tenantId, reviewId);
        return { revisions: revs, decisions: decs, erased: er };
      });
      if (revisions.length === 0) throw new ReviewError("not_found");
      const entries: AuditEntry[] = [
        ...revisions.map((r): AuditEntry => ({
          kind: "revision",
          at: r.submittedAt,
          n: r.n,
          screening: r.screening,
        })),
        ...decisions.map((decision): AuditEntry => ({
          kind: "decision",
          at: decision.at,
          decision: shownDecision(decision),
        })),
        ...(erased ? [{ kind: "erased", at: erased } as AuditEntry] : []),
      ];
      const newestFirst = entries.toSorted((a, b) => a.at.getTime() - b.at.getTime()).toReversed();
      return takeWithinByteBudget(newestFirst, DETAIL_BYTE_BUDGET, Infinity).toReversed();
    },

    async integrityReport(tenantId, window, options) {
      const { low, high } = await ttx(tenantId, (db) => integrityGroupStats(db, tenantId, window));
      return computeIntegrityFromGroups(low, high, options);
    },

    outbox: (tenantId, options) => ttx(tenantId, (db) => listOutbox(db, tenantId, options)),
    markOutboxDone: (tenantId, ids) =>
      ttx(tenantId, (db) => markDone(db, tenantId, ids, clock.now())),
  };
  return core;
}

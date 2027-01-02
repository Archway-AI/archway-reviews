// Typed browser/BFF client for the Archway Reviews admin HTTP API.
// It holds no credentials: a Next.js route handler or BFF proxy injects S2S HMAC or OAuth 2.1
// Bearer headers server-side through `getHeaders`, and may swap transport through `fetchImpl`.
import type {
  CheckoutCroExperimentConfig,
  ProfileExport,
  ProfilePlan,
  ReviewsProfileV1,
} from "../../../src/domain/reviews-profile.ts";
import { isShopIntake, type ShopIntake } from "../../../src/domain/shop-intake.ts";
import type { CustomQuestionDefinition } from "../../../src/domain/custom-questions.ts";
import type { ReplySource } from "../../../src/domain/reply-source.ts";
import type { EmailTemplateConfig } from "../../../src/domain/email-template.ts";
import { isSafeKey } from "../../../src/domain/safe-key.ts";
import {
  compareFitCounts,
  FIT_LIMIT,
  hasNarrowSample,
} from "../../../src/domain/fit-thresholds.ts";
import type {
  FitEvidence,
  FitLanguage,
  MerchantFitEvidence,
  RecurringFitVariant,
} from "../../../src/domain/fit-evidence.ts";
import { SMS_PROVIDERS, type SmsRequestSettings } from "../../../src/domain/sms-settings.ts";
import {
  FLOATING_TAB_POSITIONS,
  WIDGET_COLOR_SCHEMES,
  WIDGET_FONT_FAMILIES,
  WIDGET_LAYOUTS,
  WIDGET_MAX_RADIUS_PX,
  WIDGET_STAR_STYLES,
  type WidgetThemeConfig,
} from "../../../src/domain/widget-theme.ts";
import type { RequestStep } from "../../../src/domain/request.ts";
import { type Locale, SUPPORTED_LOCALES } from "../../../src/domain/locales.ts";
import type {
  ConfigDiffOperation,
  ConfigValidationIssue,
  ReviewsConfigDiffPlan,
  ReviewsConfigDocumentV1,
  ReviewsConfigResourceSection,
  ReviewsConfigValidationResult,
} from "../../../src/domain/config-v1.ts";
import type {
  CheckoutLiftReport,
  VariantLiftComparison,
  VariantLiftMetrics,
} from "../../../src/domain/cro-stats.ts";
import type {
  DecisionAction,
  DecisionLookup,
  DecisionRecord,
} from "../../../src/domain/decision.ts";
import type {
  AmountUnitScale,
  IncentiveIssuance,
  IssuedCouponResult,
  RewardType,
} from "../../../src/domain/incentives.ts";
import type {
  GroupStats,
  IntegrityReason,
  IntegrityReport,
} from "../../../src/domain/integrity.ts";
import {
  MODERATION_ALERT_KINDS,
  type ModerationAlertRecord,
} from "../../../src/domain/moderation-alerts.ts";
import {
  PRODUCT_GROUP_SCOPES,
  type ProductGroup,
  type ProductGroupInput,
  type ProductGroupMemberInput,
  type ProductGroupShare,
  type ProductGroupShareStatus,
} from "../../../src/domain/product-groups.ts";
import type { ReviewAttribute, SummaryOutput } from "../../../src/domain/qa-and-ai.ts";
import type { ReplyLintResult, ReplyLintRule } from "../../../src/domain/reply-lint.ts";
import type {
  GoogleSellerRatingsEligibility,
  RetailSyndicationPartner,
  SyndicationTransport,
} from "../../../src/domain/retail-syndication-delivery.ts";
import type { SyndicationChannel } from "../../../src/domain/syndication-feed.ts";
import {
  MEDIA_STATUSES,
  type MediaModerationAction,
  type ModerationItem,
  type ModerationMediaView,
} from "../../../src/domain/views.ts";
import {
  BILLING_INTERVALS,
  PLAN_TIERS,
  isSubscriptionStatus,
  type SubscriptionStatus,
  SYNDICATION_CHANNELS,
} from "../../../src/domain/billing.ts";
import {
  FLOW_ACTION_HANDLES,
  FLOW_ACTION_RUN_STATUSES,
  HELPDESK_TRIGGERS,
  INTEGRATION_ACTIONS,
  INTEGRATION_DELIVERY_STATUSES,
  INTEGRATION_KINDS,
  LOW_RATING_MAX_CHOICES,
  LOYALTY_PROVIDERS,
  type FlowActionHandle,
  type IntegrationAction,
  type IntegrationDeliveryStatus,
  type IntegrationKind,
  type IntegrationSettingsByKind,
} from "./integrations.ts";
import { RULE_NAMES } from "../../../src/domain/actor.ts";
import {
  ANALYTICS_RANGES,
  analyticsWindow,
  type AnalyticsRange,
  type RequestProduct,
  type ReviewAnalytics,
} from "../../../src/domain/analytics.ts";
import type { ImportSource } from "../../../src/domain/import-key.ts";
import {
  CAMPAIGN_STATUSES,
  RECIPIENT_STATUSES,
  type CampaignAction,
} from "../../../src/domain/sampling.ts";
import type { CampaignView } from "../../../src/service/sampling.ts";
import type { RecipientView } from "../../../src/store/sampling.ts";
import type { OutboundWebhookTopic } from "../../../src/domain/outbound-webhooks.ts";
import {
  DECIDED_STATES,
  HELD_BACK_AS,
  PUBLICATION_STATES,
  type DecidedState,
  type HeldBackAs,
} from "../../../src/domain/publication.ts";
import {
  isDisplayEvidence,
  REJECTION_REASONS,
  type RejectionReason,
} from "../../../src/domain/reasons.ts";
import { FLAG_CHECKS, FLAG_STATUSES, SCREENING_STATES } from "../../../src/domain/screening.ts";
import { canonicalId, sameId } from "../../../src/domain/uuid.ts";
import { parseStrictIsoTimestamp } from "../../../src/domain/strict-iso-timestamp.ts";
import { parseApiBaseUrl, pathSegment } from "../../../src/domain/base-url.ts";
import { SHA256_HEX_PATTERN } from "../../../src/domain/config-preconditions.ts";
import { SHOPIFY_EXTENSIONS } from "../../../src/domain/shopify-extensions.ts";
import {
  isCheckoutCroConfig,
  isCheckoutExperimentList,
} from "../../../src/domain/checkout-cro-spec.ts";
import type { BulkDecideResult } from "../../../src/service/bulk-moderation.ts";
import type {
  ImportPreview,
  PreviewRow,
  ImportHistoryEntry,
  ImportPart,
  ImportPicturesReport,
  ImportReport,
  ReconciliationReport,
} from "../../../src/service/importers.ts";
import type { ReplyRecord } from "../../../src/service/replies.ts";
import type {
  ReviewsConfigApplyReceipt,
  ReviewsConfigExportResult,
} from "../../../src/service/config-v1.ts";
import type {
  AuditEntry,
  DECIDED_REVIEW_LIMITS,
  DecidedReviewView,
  REVIEW_REPLY_LIMITS,
  ReviewAffiliation,
} from "../../../src/service/review-core.ts";
import type {
  SyndicationAnalytics,
  SyndicationDeliveryStatus,
  SyndicationDeliveryView,
  SyndicationDispatchReport,
  SyndicationTargetView,
} from "../../../src/service/retail-syndication-delivery.ts";
import type { SetupStatus } from "../../../src/service/setup-status.ts";
import type { ShopAppIngestSummary } from "../../../src/service/shop-app-sync.ts";
import type { SyndicationChannelStatus } from "../../../src/service/syndication-feed.ts";
import type {
  DecidedReviewPage,
  DecidedReviewReplyPage,
} from "../../../src/store/decided-reviews.ts";
import type { AdminAnswer } from "../../../src/store/qa-and-ai.ts";
import type { OutboundWebhookDelivery } from "../../../src/store/webhooks-and-billing.ts";

export const ADMIN_IMPORT_FORMATS = [
  "judgeme",
  "okendo",
  "trustpilot",
  "powerreviews_csv",
  "powerreviews_xml",
  "yotpo",
  "loox",
  "junip",
  "klaviyo",
  "reviewsio",
] as const;
export type AdminImportFormat = (typeof ADMIN_IMPORT_FORMATS)[number];

/** One import batch in the history, with the reconciliation report the server stored for it. */
export type AdminImportHistoryEntry = ImportHistoryEntry & {
  /** Matches the server's batch hash so a resumed multipart upload binds to the exact same part. */
  readonly fileHash?: string;
  /** Null while running, after a failure, and for runs before 0076. Absent from older servers. */
  readonly reconciliationReport?: ReconciliationReport | null;
};

export interface ReviewsAdminClientConfig {
  /** Origin (and optional path prefix) of the Reviews API or the BFF proxy in front of it. */
  readonly baseUrl: string;
  readonly fetchImpl?: typeof fetch;
  /** Supplies per-request headers. Keep server credentials in the BFF and use session tokens in browsers. */
  readonly getHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
}

export interface RequestHealthSnapshot {
  readonly byState: Readonly<Record<string, number>>;
  readonly byExitReason: Readonly<Record<string, number>>;
}

export type RequestEmailStep = RequestStep;

export interface RequestEmailPreviewInput {
  /** Absent keeps the saved template; null previews the defaults. */
  readonly emailTemplate?: EmailTemplateConfig | null;
  readonly step?: RequestEmailStep;
  /** Defaults to the merchant's language. Overrides apply to this request only. */
  readonly locale?: Locale;
}

export interface RequestEmailPreview {
  readonly subject: string;
  readonly html: string;
  readonly text: string;
}

export interface RequestEmailTestSendInput extends RequestEmailPreviewInput {
  readonly to: string;
}

/**
 * One review request sent outside the schedule. `to` is the buyer's email and `productId` the
 * product to ask about. `orderId` links the request to an order when there is one.
 */
export interface ManualReviewRequestInput {
  readonly to: string;
  readonly productId: string;
  readonly orderId?: string;
}

export interface ManualReviewRequestResult {
  readonly requestId: string;
  /** `queued` when the request will go out, otherwise why it did not (for example `suppressed`). */
  readonly status: string;
  readonly queued: boolean;
}

/** One unexpired `customers/data_request` export the API holds for the merchant. */
export interface AdminDataRequestExportSummary {
  readonly id: string;
  readonly shopifyDataRequestId: string | null;
  readonly reviewCount: number;
  readonly questionCount: number;
  readonly samplingCount: number;
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

export interface AdminDataRequestExportPage {
  readonly exports: readonly AdminDataRequestExportSummary[];
  /** Pass back as `cursor` for the next page. Null on the last page, and from an API that does not page. */
  readonly nextCursor: string | null;
}

export type OrderBackfillMode = "evidence_only" | "schedule_requests";

export interface OrderBackfillInput {
  readonly mode: OrderBackfillMode;
  /** `schedule_requests` only: how many days back to invite buyers, 1 to 365. */
  readonly lookbackDays?: number;
  /** The previous run's `nextCursor`, to continue the same window. */
  readonly cursor?: string;
  /** Most orders this one request reads, 1 to 1000. The API picks 250 when absent. */
  readonly maxOrders?: number;
}

export interface OrderBackfillResult {
  readonly ordersScanned: number;
  readonly ordersStored: number;
  readonly requestsScheduled: number;
  /** Null when the window is done. */
  readonly nextCursor: string | null;
  /** True when the API shortened the requested window. */
  readonly windowTruncated?: boolean;
  /** Orders in the window the API could not read, when it counts them. */
  readonly truncatedOrders?: number;
}

export interface SmsCredentialsInput {
  readonly provider: "twilio";
  readonly accountSid: string;
  /** Omit or send null to keep the stored token. */
  readonly authToken?: string | null;
  readonly senderNumbers: readonly string[];
}

export interface RequestEmailTestSendResult {
  readonly sent: boolean;
  readonly status: string;
  readonly provider: string;
  readonly subject: string;
  /** Why the provider refused the message, when it says. */
  readonly suppressReason?: string;
}

/** A printable review QR code. `svg` is a standalone SVG document; never inject it as HTML. */
export interface AdminQrCode {
  /** The public short link the code encodes; it redirects to the storefront's review block. */
  readonly targetUrl: string;
  readonly svg: string;
  readonly filename: string;
}

export interface ReplyResult {
  readonly id: string;
  readonly reviewId?: string;
  readonly shownOnSite: boolean;
  readonly emailed: boolean;
  /** Set when the email or the place on the site is in doubt. */
  readonly notice?: string;
  /** The mail service may or may not have the email. */
  readonly emailUnconfirmed?: true;
}

export interface UpsertProductGroupInput extends ProductGroupInput {
  readonly members?: readonly ProductGroupMemberInput[];
  /** Create only: an existing group with this key answers 409 `group_already_exists`. */
  readonly createOnly?: boolean;
}

export interface FeedTokenRotation {
  readonly channel: SyndicationChannel;
  /** The plaintext feed token, returned once at rotation. Only its hash is stored server-side. */
  readonly token: string;
  readonly path?: string;
}

export interface ProfileApplyResult {
  readonly version: number;
  readonly changed: boolean;
}

export interface AdminQaQuestion {
  readonly productName?: string | null;
  readonly id: string;
  readonly productId: string;
  readonly authorDisplayName: string | null;
  readonly body: string;
  readonly state: "pending" | "published" | "hidden";
  readonly submittedAt: Date;
  readonly publishedAt: Date | null;
  /** Listed questions only, oldest first and at most 5. Absent from older servers and from moderate. */
  readonly answers?: readonly AdminQaListedAnswer[];
  /** Every answer the question has, including ones `answers` leaves out. */
  readonly answerCount?: number;
}

/** Who wrote an answer. `community` is a shopper answer imported from another platform. */
export type AdminAnswerAuthorKind = "merchant" | "verified_buyer" | "community";

export interface AdminQaAnswer {
  readonly id: string;
  readonly authorKind: AdminAnswerAuthorKind;
  readonly authorDisplayName: string | null;
  readonly body: string;
  readonly createdAt: Date;
}

export type AdminQaListedAnswer = Omit<AdminAnswer, "authorKind"> & {
  readonly authorKind: AdminAnswerAuthorKind;
};

/** A review reply after a change, as `PATCH /v1/admin/reviews/:reviewId/replies/:replyId` returns it. */
export type AdminReply = ReplyRecord;

export interface AdminBulkDecideItem {
  readonly reviewId: string;
  /** The pending revision the moderator saw. A newer one fails that item with `stale_revision`. */
  readonly expectedRevision: number;
}

/** Bulk reject cites a flag per review; without `evidence` the server picks the matching one. */
export type AdminBulkDecideInput =
  | {
      readonly action: "publish";
      readonly commandId: string;
      /** Single-item recovery cannot approve attachments outside the loaded queue. */
      readonly requireNoPendingMedia?: true;
      readonly items: readonly AdminBulkDecideItem[];
    }
  | {
      readonly action: "reject";
      readonly reason: RejectionReason;
      readonly commandId: string;
      readonly items: readonly (AdminBulkDecideItem & {
        readonly evidence?: { readonly kind: "flag"; readonly flagId: string };
      })[];
    };

export type AdminBulkDecideResult = BulkDecideResult;

export type AdminReviewAttribute = ReviewAttribute;

/** One row of `GET /v1/admin/moderation/alerts`: no rating, review text, flag span or identity. */
export type AdminModerationAlert = ModerationAlertRecord;

export interface AdminAiSummary extends SummaryOutput {
  readonly productId: string;
  readonly sourceReviewCount: number;
  readonly minRatingSeen: number;
  readonly maxRatingSeen: number;
  readonly inputHash: string;
  readonly generatedAt: Date;
}

export interface AdminAiReplyDraft {
  readonly draftBody: string;
  readonly lint: ReplyLintResult;
  readonly requiresHumanApproval: true;
}

export interface AdminReviewTranslation {
  readonly revision: number;
  readonly isTranslated: true;
  readonly translatedFrom: string;
  readonly translatedTo: string;
  readonly title: string | null;
  readonly body: string;
  readonly provider: string;
  readonly createdAt: Date;
}

/** A moderator's translation request: a stored or fresh translation, or the review already is in that language. */
export type AdminTranslateReviewResult =
  | {
      readonly reviewId: string;
      readonly targetLang: Locale;
      readonly status: "translated";
      readonly cached: boolean;
      readonly translation: AdminReviewTranslation;
    }
  | {
      readonly reviewId: string;
      readonly targetLang: Locale;
      readonly status: "same_language";
      readonly sourceLang: string;
    };

export interface AdminIncentiveProgramInput {
  readonly enabled: boolean;
  readonly rewardType: "percentage_off" | "fixed_amount_off" | "free_shipping" | "loyalty_points";
  readonly rewardValue: number;
  readonly currencyCode: string | null;
  readonly minOrderCents: number | null;
  readonly codePrefix: string;
  readonly expiresInDays: number;
  readonly requireMedia: boolean;
  readonly disclosureText: string;
}

export interface AdminIncentiveProgram extends AdminIncentiveProgramInput {
  readonly tenantId: string;
  readonly updatedAt: Date;
  /** `legacy_hundredths` until the program is saved again after migration 0077. */
  readonly amountUnitScale?: AmountUnitScale;
}

export interface AdminIncentiveIssuance {
  readonly id: string;
  readonly tenantId: string;
  readonly reviewId: string;
  readonly rewardType: AdminIncentiveProgramInput["rewardType"];
  readonly rewardValue: number;
  readonly currencyCode: string | null;
  readonly amountUnitScale?: AmountUnitScale;
  readonly couponCode: string | null;
  readonly externalDiscountId: string | null;
  readonly provider: string;
  readonly state: "issued" | "revoked" | "erased";
  readonly issuedAt: Date;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  readonly erasedAt: Date | null;
}

/** A sampling campaign with its funnel metrics. The average rating is display-only. */
export type AdminSamplingCampaign = CampaignView;
/** A roster row. It never carries an address. */
export type AdminSamplingRecipient = RecipientView;
export interface AdminSamplingCampaignInput {
  readonly name: string;
  readonly productIds: readonly string[];
  readonly disclosureText?: string;
  readonly inviteDelayDays?: number;
}
export interface AdminSamplingRecipientInput {
  readonly email: string;
  readonly productId: string;
  readonly orderReference?: string;
  readonly shipmentReference?: string;
}
export interface AdminSamplingEnrollResult {
  readonly enrolled: number;
  readonly duplicates: number;
  readonly duplicatesInBatch: number;
}

export interface AdminOutboundWebhookEndpoint {
  readonly id: string;
  readonly url: string;
  readonly topics: readonly string[];
  readonly enabled: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export type CustomQuestionKind = CustomQuestionDefinition["kind"];

type CustomQuestionCommon = Pick<
  CustomQuestionDefinition,
  | "attributeKey"
  | "label"
  | "helpText"
  | "required"
  | "enabled"
  | "sortOrder"
  | "scope"
  | "productIds"
  | "variantProductId"
  | "variantIds"
>;

/** One merchant-defined question, as `GET /v1/admin/custom-questions` returns it. */
export type CustomQuestion = CustomQuestionDefinition & {
  readonly id: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

/** The create body. Fields the API defaults are optional; any unknown field is refused. */
export type CustomQuestionInput = Pick<CustomQuestionCommon, "attributeKey" | "label"> &
  Partial<Omit<CustomQuestionCommon, "attributeKey" | "label">> &
  (
    | {
        readonly kind: "scale_1_5";
        readonly lowLabel: string;
        readonly midLabel: string;
        readonly highLabel: string;
      }
    | { readonly kind: "single_choice"; readonly options: readonly string[] }
    | {
        readonly kind: "multi_choice";
        readonly options: readonly string[];
        readonly maxSelections?: number;
      }
    | {
        readonly kind: "profile_attribute";
        readonly options: readonly string[];
        readonly displayOnReviewCard?: boolean;
      }
  );

/** Any subset of the mutable fields. `kind`, `attributeKey` and `id` never change after create. */
export interface CustomQuestionPatch extends Partial<Omit<CustomQuestionCommon, "attributeKey">> {
  readonly lowLabel?: string;
  readonly midLabel?: string;
  readonly highLabel?: string;
  readonly options?: readonly string[];
  readonly maxSelections?: number;
  readonly displayOnReviewCard?: boolean;
}

/** What a connector holds. The credential itself never comes back, only whether one is saved. */
export type AdminIntegrationConnector = {
  readonly [K in IntegrationKind]: {
    readonly id: string;
    readonly kind: K;
    readonly enabled: boolean;
    readonly settings: IntegrationSettingsByKind[K];
    readonly credentialSet: boolean;
    readonly credentialSecretRef: string | null;
    readonly updatedAt: Date;
  };
}[IntegrationKind];

export interface AdminSaveIntegrationInput {
  readonly enabled: boolean;
  readonly settings: IntegrationSettingsByKind[IntegrationKind];
  /** Omitted keeps the saved credential, null clears it, a string replaces it. */
  readonly credential?: string | null;
}

export interface AdminIntegrationTestResult {
  readonly ok: boolean;
  readonly statusCode: number | null;
  readonly error: string | null;
  readonly shadow: boolean;
}

export interface AdminIntegrationDelivery {
  readonly id: string;
  readonly connectorKind: IntegrationKind;
  readonly action: IntegrationAction;
  readonly eventId: string;
  readonly status: IntegrationDeliveryStatus;
  readonly attempts: number;
  readonly lastStatusCode: number | null;
  readonly lastError: string | null;
  readonly reviewId: string | null;
  readonly questionId: string | null;
  readonly createdAt: Date;
  readonly deliveredAt: Date | null;
}

export interface AdminFlowActionRun {
  readonly actionRunId: string;
  readonly handle: FlowActionHandle;
  readonly status: (typeof FLOW_ACTION_RUN_STATUSES)[number];
  readonly result: Readonly<Record<string, unknown>>;
  readonly createdAt: Date;
}

export const FLOW_DELIVERY_STATUSES = [
  "pending",
  "delivered",
  "failed",
  "skipped_missing_fields",
  "dead_letter",
] as const;
export type AdminFlowDeliveryStatus = (typeof FLOW_DELIVERY_STATUSES)[number];

/** One Shopify Flow trigger the app sent, or tried to send, to the store. */
export interface AdminFlowDelivery {
  readonly id: string;
  /** The Flow trigger handle, such as `review-published`. */
  readonly trigger: string;
  readonly status: AdminFlowDeliveryStatus;
  readonly attempts: number;
  readonly lastError: string | null;
  readonly reviewId: string | null;
  readonly createdAt: Date;
  readonly deliveredAt: Date | null;
}

export interface AdminFlowDeliveryReplayResult {
  readonly ok: true;
  readonly id: string;
  readonly status: AdminFlowDeliveryStatus;
}

export interface AdminBillingSubscription {
  readonly planTier: "free" | "starter" | "growth" | "scale" | "enterprise";
  readonly billingInterval: "monthly" | "annual";
  readonly status: SubscriptionStatus | "unknown";
  readonly externalSubscriptionId: string | null;
  readonly monthlyOrderLimit: number | null;
  readonly currentPeriodEnd: Date | null;
  readonly updatedAt: Date | null;
}

export interface AdminBillingSnapshot {
  /** `disabled` on a self-hosted deployment, where every tenant has full entitlements. */
  readonly billingMode?: "shopify" | "disabled";
  readonly subscription: AdminBillingSubscription;
  readonly entitlements: {
    readonly planTier: AdminBillingSubscription["planTier"];
    readonly status: AdminBillingSubscription["status"];
    readonly active: boolean;
    readonly inGracePeriod: boolean;
    readonly monthlyOrderLimit: number | null;
    readonly capabilities: {
      readonly checkoutCro: boolean;
      readonly productGroups: boolean;
      readonly qaAndAi: boolean;
      readonly outboundWebhooks: boolean;
      readonly mcpAccess: boolean;
      readonly videoReviews: boolean;
      readonly incentiveCoupons: boolean;
      readonly syndicationChannels: readonly SyndicationChannel[];
    };
  };
}

export type AdminDecidedState = DecidedState;
export type AdminAffiliation = ReviewAffiliation;
/** An API older than product names leaves the field out. */
type WithProductName<T> = Omit<T, "productName"> & { readonly productName?: string | null };
/**
 * An import held this review back for its source status. Publishing it releases the hold. Absent
 * from an API older than the release, and null when no hold applies.
 */
type WithSourceHold<T> = T & { readonly heldBackAs?: HeldBackAs | null };
export type AdminDecidedReviewPage = Omit<DecidedReviewPage, "items"> & {
  readonly items: readonly WithSourceHold<WithProductName<DecidedReviewPage["items"][number]>>[];
};
export type AdminReviewReplyPage = DecidedReviewReplyPage;
export type AdminDecidedReview = WithProductName<DecidedReviewView>;
export interface AdminProduct {
  readonly productId: string;
  readonly name: string | null;
  readonly reviewCount: number;
}
export type AdminDecisionRecord = DecisionRecord;
export type AdminAuditEntry = AuditEntry;
export type AdminIntegrityReport = IntegrityReport;
/** Who is signed in. Only a store lead may import, backfill or switch a store to live. */
export type ActorRole = "lead" | "moderator";
/**
 * Setup status as Studio reads it. The host authorization fields, the operator role and the open
 * overlap-conflict count are optional so an API older than this Studio still loads.
 */
export type AdminSetupStatus = Omit<SetupStatus, "host" | "metafieldSync" | "counts"> & {
  readonly actorRole?: ActorRole;
  readonly host: SetupStatus["host"] & {
    /** The app is installed on the store. */
    readonly installed?: boolean;
    /** The API holds a working access token for the store. */
    readonly authorized?: boolean;
    readonly scopesGranted?: readonly string[];
    /** Why the last token exchange failed, when it did. */
    readonly tokenExchangeError?: string | null;
    /** Shopify scopes the app asks for that the store has not granted. */
    readonly missingScopes?: readonly string[];
    /** Which scope-gated capabilities the granted scopes allow. */
    readonly capabilityScopes?: {
      readonly orders?: boolean;
      readonly metafields?: boolean;
      readonly discounts?: boolean;
    };
  };
  readonly metafieldSync: SetupStatus["metafieldSync"] & {
    /** Storefront metafield refresh jobs still queued after a cutover or a bulk change. */
    readonly refreshProgress?: {
      readonly pendingJobs: number;
      readonly processedProducts: number;
      readonly failedProducts: number;
    };
  };
  readonly counts: SetupStatus["counts"] & { readonly openRemoderationItems?: number };
};

export interface HostReconnectResult {
  readonly ok: true;
  readonly setup: AdminSetupStatus;
}

export interface CutoverInput {
  /** The merchant confirmed the previous reviews app no longer writes product ratings. */
  readonly confirmIncumbentDisabled: true;
  readonly enableMetafieldSync?: boolean;
  readonly enableRequests?: boolean;
}

export interface CutoverResult {
  readonly ok: true;
  readonly metafieldSyncEnabled: boolean;
  readonly requestsEnabled: boolean;
  readonly productsQueued: number;
}

export const REMODERATION_CONFLICT_KINDS = [
  "status",
  "content",
  "rating",
  "reply",
  "multiple",
] as const;
export type RemoderationConflictKind = (typeof REMODERATION_CONFLICT_KINDS)[number];

export const REMODERATION_RESOLUTIONS = [
  "keep_existing",
  "accept_incoming",
  "hold_offline",
] as const;
export type RemoderationResolution = (typeof REMODERATION_RESOLUTIONS)[number];

/**
 * A review a later import disagrees with. It carries no star rating: the open queue stays
 * rating-blind (FTC 16 CFR 465), so only whether the rating changed is known here.
 */
export interface RemoderationItem {
  readonly id: string;
  readonly reviewId: string;
  readonly importBatchId: string;
  readonly productId: string;
  readonly authorName: string | null;
  readonly conflictKind: RemoderationConflictKind;
  readonly currentState: string;
  readonly sourceStatusBefore: string;
  readonly sourceStatusAfter: string;
  readonly currentTitle: string | null;
  readonly currentBody: string | null;
  readonly incomingTitle: string | null;
  readonly incomingBody: string | null;
  readonly incomingRatingChanged: boolean;
  readonly currentReplyBody: string | null;
  readonly incomingReplyBody: string | null;
  readonly incomingReplyPublic: boolean | null;
  readonly createdAt: Date;
  /** The review revision the conflict was opened against. Accepting the export is pinned to it. */
  readonly expectedReviewRevision?: number | null;
  /** The review's live revision when the list was read. Keeping or holding offline is pinned to it. */
  readonly currentReviewRevision?: number;
  /** True when an undecided buyer edit waits in moderation (`current > published`). */
  readonly pendingEditAwaitingModeration?: boolean;
  readonly incomingReplyPermission?: RemoderationReplyPermission | null;
  /** The export changed the incentive or affiliation disclosure. */
  readonly incomingDisclosureChanged?: boolean;
  readonly currentIncentiveDisclosed?: boolean;
  readonly incomingIncentiveDisclosed?: boolean | null;
  readonly incomingIncentiveKind?: string | null;
  readonly currentAffiliation?: RemoderationAffiliation;
  readonly incomingAffiliation?: RemoderationAffiliation | null;
}

export const REMODERATION_REPLY_PERMISSIONS = [
  "public",
  "private",
  "email_only",
  "unspecified",
] as const;
export type RemoderationReplyPermission = (typeof REMODERATION_REPLY_PERMISSIONS)[number];
export const REMODERATION_AFFILIATIONS = ["none", "employee", "affiliated"] as const;
export type RemoderationAffiliation = (typeof REMODERATION_AFFILIATIONS)[number];

export interface RemoderationPage {
  readonly items: readonly RemoderationItem[];
  readonly totalOpen: number;
}

export interface RemoderationResolveResult {
  readonly ok: true;
  readonly id: string;
  readonly reviewId: string;
  readonly resolution: RemoderationResolution;
  readonly reviewState: string;
}

export interface RemoderationBulkResult {
  readonly ok: true;
  readonly resolved: number;
}
export type AdminIncentiveIssueResult = IssuedCouponResult;
export type AdminOutboundWebhookDelivery = OutboundWebhookDelivery;
export type AdminProductGroupShare = ProductGroupShare;
export type AdminFeedChannelStatus = SyndicationChannelStatus;
export type AdminSyndicationTarget = SyndicationTargetView;
export type AdminSyndicationDelivery = SyndicationDeliveryView;
export type AdminSyndicationDispatchReport = SyndicationDispatchReport;
export type AdminGsrEligibility = GoogleSellerRatingsEligibility;
export type AdminSyndicationAnalytics = SyndicationAnalytics;
export type AdminShopIntake = ShopIntake;
export type AdminShopAppIngestSummary = ShopAppIngestSummary;
export type AdminConfigValidation = ReviewsConfigValidationResult;
export type AdminConfigDiffPlan = ReviewsConfigDiffPlan;
export type AdminConfigExport = ReviewsConfigExportResult;
export type AdminConfigApplyReceipt = ReviewsConfigApplyReceipt;

import {
  isReplyTemplates,
  isStoredReplyTemplates,
  type ReplyTemplates,
  type TemplateSet,
} from "../../../src/domain/reply-templates.ts";
import {
  type ExtraReviewFilters,
  type ReplyFilter,
  type ReviewWorkspace,
  type SavedReviewView,
  isReviewWorkspace,
} from "../../../src/domain/review-views.ts";
import { readCapped } from "./read-capped.ts";
import {
  MAX_DECIDED_RESPONSE_BYTES,
  isReviewExport,
  type ReviewExportRow,
} from "../../../src/domain/review-export.ts";
import {
  isRatingSnapshotList,
  type RatingSnapshot,
} from "../../../src/domain/migration-reconciliation.ts";
import {
  validTag,
  isFollowUp,
  type FollowUp,
  type FollowUpEdit,
  type CitationClaim,
  type PendingEscalation,
} from "../../../src/domain/review-follow-up.ts";
import {
  isBulkResult as isBulkFollowUpResult,
  type BulkFollowUpRequest,
  type BulkFollowUpResult,
} from "../../../src/domain/bulk-follow-up.ts";
export interface AdminDecidedReviewListOptions extends ExtraReviewFilters {
  readonly state?: AdminDecidedState;
  readonly productId?: string;
  readonly rating?: 1 | 2 | 3 | 4 | 5;
  readonly subject?: "product" | "store";
  readonly replied?: ReplyFilter;
  readonly search?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface AdminReviewTimeline {
  readonly reviewId: string;
  readonly entries: readonly AdminAuditEntry[];
}

export interface AdminReviewAffiliationInput {
  readonly affiliation: AdminAffiliation;
  readonly reason: string;
  readonly commandId: string;
}

export interface AdminReviewAffiliationResult {
  readonly reviewId: string;
  readonly affiliation: AdminAffiliation;
}

export interface AdminIntegrityWindow {
  /** ISO-8601 instants; the backend rounds each bound out to midnight UTC. */
  readonly from?: string;
  readonly to?: string;
}

/**
 * `GET /v1/admin/attribution/summary`: review-influenced revenue over the last `days` days. An order is
 * influenced when the shopper used the reviews widget for a product they then bought within
 * `attributionWindowDays`; revenue counts only those products' line items. Rates are `null`
 * until there is a denominator. Without a single `currencyCode`, read the per-currency list.
 */
export interface AdminAttributionSummary {
  readonly days: number;
  /** Inclusive UTC dates, `YYYY-MM-DD`. */
  readonly from: string;
  readonly to: string;
  readonly widgetViews: number;
  readonly viewingSessions: number;
  readonly interactingSessions: number;
  readonly interactions: {
    readonly filterUses: number;
    readonly mediaOpens: number;
    readonly qaViews: number;
    readonly reviewClicks: number;
  };
  readonly interactionRate: number | null;
  readonly influencedOrders: number;
  /** Orders where the shopper only viewed reviews. Never counted as influenced. */
  readonly viewOnlyOrders: number;
  readonly influencedRevenueCents: number | null;
  readonly currencyCode: string | null;
  readonly influencedRevenueByCurrency: readonly {
    readonly currencyCode: string;
    readonly cents: number;
  }[];
  readonly influencedConversionRate: number | null;
  readonly attributionWindowDays: 7;
  readonly method: "interaction_within_7_days_engaged_line_items";
}

export interface AdminProductGroupMembersInput {
  readonly members: readonly ProductGroupMemberInput[];
  readonly preserveExistingRoles?: boolean;
}

export interface AdminProductGroupShareInput {
  readonly targetTenantId: string;
  readonly targetProductId: string;
}

export interface AdminSyndicationTargetInput {
  readonly partner: RetailSyndicationPartner;
  readonly channel: SyndicationChannel;
  readonly transport: SyndicationTransport;
  /** Omit to keep the stored URL of an existing target. Never send the redacted display value. */
  readonly endpointUrl?: string;
  readonly authHeaderName?: string;
  readonly partnerAccountId?: string | null;
  /** Omit to keep the stored credential; `null` clears it. It is never returned. */
  readonly credential?: string | null;
  /**
   * `sftp_direct` only (and required then, except the port): the pinned destination. There is no
   * `endpointUrl` for it, and `credential` is the OpenSSH or PEM private key text.
   */
  readonly sftpHost?: string;
  readonly sftpPort?: number;
  readonly sftpUsername?: string;
  readonly sftpRemotePath?: string;
  readonly sftpHostKeySha256?: string;
  readonly sftpHostPublicKey?: string;
  readonly enabled?: boolean;
  /** ISO `updatedAt` of the target being edited; a concurrent change answers 409 `stale_revision`. */
  readonly expectedUpdatedAt?: string;
  /** Create only: an existing target for this partner answers 409 `stale_revision`. */
  readonly createOnly?: boolean;
}

export interface AdminSyndicationDeliveryListOptions {
  readonly targetId?: string;
  readonly status?: SyndicationDeliveryStatus;
  readonly limit?: number;
}

export interface AdminSyndicationEnqueueResult {
  readonly deliveryId: string;
  /** True when `batchKey` was already queued; no second delivery is created. */
  readonly duplicate: boolean;
  readonly reviewCount: number;
  readonly payloadSha256: string;
}

export interface AdminShopAppSyncResult {
  readonly productId: string;
  readonly reviewCount: number;
  readonly skipped?: true;
}

export type AdminConfigJsonSchema = Readonly<Record<string, unknown>>;

export interface AdminMcpManifest {
  readonly schema: "archway.mcp.v1";
  readonly server: {
    readonly name: string;
    readonly version: string;
    readonly configSchema?: string;
  };
  readonly endpoints: Readonly<Record<string, string>>;
  readonly resources: readonly {
    readonly uri: string;
    readonly name: string;
    readonly mimeType: string;
  }[];
  readonly tools: readonly {
    readonly name: string;
    readonly description: string;
    readonly readOnly: boolean;
    readonly approvalRequired: boolean;
    readonly personOnly: boolean;
    readonly inputSchema: Readonly<Record<string, unknown>>;
  }[];
}

export interface AdminConfigDocumentOptions {
  readonly overlay?: Readonly<Record<string, unknown>> | null;
}

export interface AdminConfigDiffOptions extends AdminConfigDocumentOptions {
  readonly prune?: boolean;
}

export interface AdminConfigApplyInput extends AdminConfigDiffOptions {
  /** The backend dry-runs unless this is exactly `false`. */
  readonly dryRun?: boolean;
  /** Required to apply a plan that removes settings. Without it the API answers DESTRUCTIVE_NOT_AUTHORIZED. */
  readonly authorizeDestructive?: boolean;
  readonly config: unknown;
  readonly expectedRevision?: string;
  readonly planHash?: string;
  readonly idempotencyKey?: string;
}

export class ReviewsAdminApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail: unknown;

  constructor(status: number, code: string, message: string, detail?: unknown) {
    super(message);
    this.name = "ReviewsAdminApiError";
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export interface ReviewsAdminClient {
  getModerationQueue(): Promise<readonly ModerationItem[]>;
  getModerationItem(
    reviewId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ModerationItem>;
  bulkReviewFollowUp(
    filters: Omit<AdminDecidedReviewListOptions, "limit" | "offset">,
    cmd: BulkFollowUpRequest,
  ): Promise<BulkFollowUpResult>;
  setPendingEscalation(
    reviewId: string,
    edit: PendingEscalation,
  ): Promise<NonNullable<ModerationItem["escalation"]>>;
  getReviewFollowUp(reviewId: string): Promise<FollowUp>;
  saveReviewFollowUp(reviewId: string, edit: FollowUpEdit | CitationClaim): Promise<FollowUp>;
  exportReviewRows(
    options?: Omit<AdminDecidedReviewListOptions, "offset" | "limit">,
  ): Promise<ReviewExportRow[]>;
  exportReviewRatings(
    options?: Omit<AdminDecidedReviewListOptions, "offset" | "limit">,
  ): Promise<RatingSnapshot[]>;
  /** The matching reviews as CSV text, in the API's own column order. No size cap: a large store's file can pass 16 MiB. */
  exportReviewsCsv(
    options?: Omit<AdminDecidedReviewListOptions, "offset" | "limit">,
  ): Promise<string>;
  /** Asks one buyer for a review now, outside the order schedule. */
  sendManualReviewRequest(input: ManualReviewRequestInput): Promise<ManualReviewRequestResult>;
  listDecidedReviews(options?: AdminDecidedReviewListOptions): Promise<AdminDecidedReviewPage>;
  getDecidedReview(reviewId: string): Promise<AdminDecidedReview>;
  /** Most published reviews first. An API older than this route answers 404. */
  listProducts(options?: {
    readonly search?: string;
    readonly limit?: number;
  }): Promise<readonly AdminProduct[]>;
  listReviewReplies(
    reviewId: string,
    page?: { readonly limit?: number; readonly offset?: number },
  ): Promise<AdminReviewReplyPage>;
  getReviewTimeline(
    reviewId: string,
    options?: DecisionLookup & { readonly signal?: AbortSignal },
  ): Promise<AdminReviewTimeline>;
  setReviewAffiliation(
    reviewId: string,
    input: AdminReviewAffiliationInput,
  ): Promise<AdminReviewAffiliationResult>;
  getIntegrityReport(options?: AdminIntegrityWindow): Promise<AdminIntegrityReport>;
  getSetupStatus(): Promise<AdminSetupStatus>;
  getAnalytics(range: AnalyticsRange): Promise<ReviewAnalytics>;
  issueIncentive(reviewId: string): Promise<AdminIncentiveIssueResult>;
  listWebhookDeliveries(options?: {
    readonly endpointId?: string;
    readonly limit?: number;
  }): Promise<readonly AdminOutboundWebhookDelivery[]>;
  addProductGroupMember(
    groupKey: string,
    input: AdminProductGroupMembersInput,
  ): Promise<ProductGroup>;
  removeProductGroupMember(
    groupKey: string,
    productId: string,
  ): Promise<{ readonly removed: boolean }>;
  /** Deletes the group with its members and shares. The products themselves stay. */
  deleteGroup(
    groupKey: string,
  ): Promise<{ readonly deleted: true; readonly productIds: readonly string[] }>;
  createProductGroupShare(
    groupKey: string,
    input: AdminProductGroupShareInput,
  ): Promise<AdminProductGroupShare>;
  revokeProductGroupShare(
    groupKey: string,
    shareId: string,
  ): Promise<{ readonly revoked: boolean }>;
  listIncomingShares(): Promise<readonly AdminProductGroupShare[]>;
  acceptIncomingShare(shareId: string): Promise<AdminProductGroupShare>;
  revokeIncomingShare(shareId: string): Promise<{ readonly revoked: boolean }>;
  listFeedStatus(): Promise<Readonly<Record<SyndicationChannel, AdminFeedChannelStatus>>>;
  listSyndicationTargets(): Promise<readonly AdminSyndicationTarget[]>;
  upsertSyndicationTarget(input: AdminSyndicationTargetInput): Promise<AdminSyndicationTarget>;
  disableSyndicationTarget(
    targetId: string,
    expectedUpdatedAt: string,
  ): Promise<AdminSyndicationTarget>;
  listSyndicationDeliveries(
    options?: AdminSyndicationDeliveryListOptions,
  ): Promise<readonly AdminSyndicationDelivery[]>;
  enqueueSyndicationDelivery(input: {
    readonly targetId: string;
    readonly batchKey: string;
  }): Promise<AdminSyndicationEnqueueResult>;
  dispatchSyndicationDeliveries(options?: {
    readonly limit?: number;
  }): Promise<AdminSyndicationDispatchReport>;
  getGsrEligibility(): Promise<AdminGsrEligibility>;
  /** Partner delivery health and feed pull counts over the last `days` days (1..365, default 30). */
  getSyndicationAnalytics(days?: number): Promise<AdminSyndicationAnalytics>;
  /** Recorded Shop batches only. A read does not contact Shopify. */
  getShopIntake(): Promise<AdminShopIntake>;
  syncShopApp(input: { readonly productId: string }): Promise<AdminShopAppSyncResult>;
  ingestShopApp(input: {
    readonly reviews: readonly unknown[];
  }): Promise<AdminShopAppIngestSummary>;
  getConfigSchema(): Promise<AdminConfigJsonSchema>;
  getMcpManifest(): Promise<AdminMcpManifest>;
  exportConfigV1(): Promise<AdminConfigExport>;
  validateConfigV1(
    doc: unknown,
    options?: AdminConfigDocumentOptions,
  ): Promise<AdminConfigValidation>;
  diffConfigV1(doc: unknown, options?: AdminConfigDiffOptions): Promise<AdminConfigDiffPlan>;
  applyConfigV1(input: AdminConfigApplyInput): Promise<AdminConfigApplyReceipt>;
  getModerationAlerts(options?: {
    readonly limit?: number;
    readonly activeOnly?: boolean;
  }): Promise<readonly AdminModerationAlert[]>;
  decideReview(
    reviewId: string,
    input: { readonly decision: unknown; readonly commandId: string },
  ): Promise<AdminDecisionRecord>;
  /** Up to 50 reviews in one call. Resolves 200 with per-review results even when some fail. */
  bulkDecide(input: AdminBulkDecideInput): Promise<AdminBulkDecideResult>;
  moderateReviewMedia(
    reviewId: string,
    mediaId: string,
    action: MediaModerationAction,
  ): Promise<ModerationMediaView>;
  getModerationMediaPreviewUrl(reviewId: string, mediaId: string): string;
  fetchModerationMediaPreview(
    reviewId: string,
    mediaId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly contentType: string; readonly bytes: Uint8Array }>;
  postReply(
    reviewId: string,
    input: {
      readonly commandId?: string;
      readonly expectedSource?: ReplySource;
      /** A UUID. The same reply sent again under the same id is stored and emailed once. */
      readonly replyId?: string;
      readonly body: string;
      readonly shownOnSite: boolean;
      readonly emailed: boolean;
      readonly recipientEmail?: string;
      readonly leadOverride?: boolean;
    },
  ): Promise<ReplyResult>;
  /** Emailed replies answer 409 `command_conflict` with `detail.reason` "reply_emailed_immutable". */
  editReply(
    reviewId: string,
    replyId: string,
    input: { readonly body: string; readonly leadOverride?: boolean },
  ): Promise<AdminReply>;
  /** Shows an emailed reply on the site. No email is sent. */
  showReply(reviewId: string, replyId: string): Promise<AdminReply>;
  getFitEvidence(
    productId: string,
    variantId?: string,
    language?: FitLanguage,
  ): Promise<MerchantFitEvidence>;
  listQaQueue(options?: {
    /** Omitted means pending. "all" returns pending, published and hidden questions. */
    readonly state?: AdminQaQuestion["state"] | "all";
    readonly productId?: string;
    readonly limit?: number;
    readonly offset?: number;
  }): Promise<readonly AdminQaQuestion[]>;
  moderateQuestion(questionId: string, state: "published" | "hidden"): Promise<AdminQaQuestion>;
  answerQuestion(
    questionId: string,
    input: {
      readonly body: string;
      readonly authorDisplayName?: string;
      readonly leadOverride?: boolean;
    },
  ): Promise<AdminQaAnswer>;
  /** `body` edits merchant answers only; buyer answers can only be hidden or published. */
  updateQaAnswer(
    answerId: string,
    patch: { readonly body?: string; readonly state?: "published" | "hidden" },
  ): Promise<AdminQaListedAnswer>;
  setReviewAttributes(
    reviewId: string,
    attributes: readonly AdminReviewAttribute[],
  ): Promise<readonly AdminReviewAttribute[]>;
  generateAiSummary(
    productId: string,
    options?: { readonly force?: boolean },
  ): Promise<AdminAiSummary>;
  draftAiReply(reviewId: string, expectedSource?: ReplySource): Promise<AdminAiReplyDraft>;
  /** 404 when no AI provider is set up, 402 off-plan, 429 `detail.retryAfterSec`, 502 `ai_unavailable`. */
  translateReview(reviewId: string, targetLang: Locale): Promise<AdminTranslateReviewResult>;
  getIncentiveProgram(): Promise<AdminIncentiveProgram>;
  updateIncentiveProgram(program: AdminIncentiveProgramInput): Promise<AdminIncentiveProgram>;
  listIncentiveIssuances(options?: {
    readonly limit?: number;
    readonly offset?: number;
  }): Promise<readonly AdminIncentiveIssuance[]>;
  listSamplingCampaigns(): Promise<readonly AdminSamplingCampaign[]>;
  getSamplingCampaign(campaignId: string): Promise<AdminSamplingCampaign>;
  createSamplingCampaign(input: AdminSamplingCampaignInput): Promise<AdminSamplingCampaign>;
  transitionSamplingCampaign(
    campaignId: string,
    action: CampaignAction,
  ): Promise<AdminSamplingCampaign>;
  listSamplingRecipients(
    campaignId: string,
    options?: { readonly limit?: number; readonly offset?: number },
  ): Promise<readonly AdminSamplingRecipient[]>;
  enrollSamplingRecipients(
    campaignId: string,
    recipients: readonly AdminSamplingRecipientInput[],
  ): Promise<AdminSamplingEnrollResult>;
  markSamplingShipped(
    campaignId: string,
    input: { readonly recipientIds: readonly string[]; readonly shipmentReference?: string },
  ): Promise<{ readonly shipped: number; readonly skipped: number }>;
  optOutSamplingRecipient(campaignId: string, recipientId: string): Promise<void>;
  listOutboundWebhooks(): Promise<readonly AdminOutboundWebhookEndpoint[]>;
  createOutboundWebhook(input: {
    readonly url: string;
    readonly topics: readonly string[];
    readonly enabled?: boolean;
  }): Promise<{ readonly endpoint: AdminOutboundWebhookEndpoint; readonly signingSecret: string }>;
  /** Resolves `null` when a proxy answers 204 No Content. */
  deleteOutboundWebhook(endpointId: string): Promise<{ readonly deleted: true } | null>;
  listCustomQuestions(): Promise<readonly CustomQuestion[]>;
  createCustomQuestion(input: CustomQuestionInput): Promise<CustomQuestion>;
  updateCustomQuestion(questionId: string, patch: CustomQuestionPatch): Promise<CustomQuestion>;
  deleteCustomQuestion(
    questionId: string,
  ): Promise<{ readonly deleted: true; readonly id: string }>;
  listIntegrations(): Promise<readonly AdminIntegrationConnector[]>;
  saveIntegration(
    kind: IntegrationKind,
    input: AdminSaveIntegrationInput,
  ): Promise<AdminIntegrationConnector>;
  /** Resolves `null` when a proxy answers 204 No Content. */
  deleteIntegration(kind: IntegrationKind): Promise<{ readonly deleted: true } | null>;
  testIntegration(kind: IntegrationKind): Promise<AdminIntegrationTestResult>;
  listIntegrationDeliveries(options?: {
    readonly kind?: IntegrationKind;
    readonly limit?: number;
  }): Promise<readonly AdminIntegrationDelivery[]>;
  listFlowActionRuns(options?: { readonly limit?: number }): Promise<readonly AdminFlowActionRun[]>;
  /** Recent Shopify Flow trigger deliveries, newest first. */
  listFlowDeliveries(options?: {
    readonly limit?: number;
    readonly status?: string;
  }): Promise<readonly AdminFlowDelivery[]>;
  /** Lead only. Queues a failed or dead-lettered Flow trigger delivery to send again. */
  replayFlowDelivery(id: string): Promise<AdminFlowDeliveryReplayResult>;
  getBillingSubscription(): Promise<AdminBillingSnapshot>;
  createBillingSubscription(input: {
    readonly planTier: AdminBillingSubscription["planTier"];
    readonly billingInterval: AdminBillingSubscription["billingInterval"];
    readonly returnUrl: string;
    /** 0 to 30 days; the backend defaults to 0. */
    readonly trialDays?: number;
  }): Promise<{
    readonly confirmationUrl: string;
    readonly subscription: AdminBillingSubscription;
  }>;
  getRequestHealth(): Promise<RequestHealthSnapshot>;
  previewRequestEmail(input: RequestEmailPreviewInput): Promise<RequestEmailPreview>;
  /** 403 unless the caller is a lead or moderator, 429 when rate limited, 400 for a bad address or draft. */
  sendTestRequestEmail(input: RequestEmailTestSendInput): Promise<RequestEmailTestSendResult>;
  /** 409 `storefront_not_configured` when the profile has no storefront URL or shop domain. */
  getStoreQrCode(): Promise<AdminQrCode>;
  /**
   * `path` is the storefront product page a scan lands on, such as `/products/mug`. 400 for an ID
   * with characters a product ID cannot have or a path `isStorefrontPath` refuses; 409 as for the
   * store code.
   */
  getProductQrCode(productId: string, path?: string): Promise<AdminQrCode>;
  listExperiments(): Promise<readonly CheckoutCroExperimentConfig[]>;
  getExperimentLift(experimentId: string): Promise<CheckoutLiftReport>;
  refreshExperimentRollups(): Promise<{ readonly upsertedRows: number }>;
  /** `days` defaults to the backend's own window when omitted. */
  getAttributionSummary(options?: { readonly days?: number }): Promise<AdminAttributionSummary>;
  getReplyTemplates(): Promise<ReplyTemplates>;
  setReplyTemplates(input: TemplateSet): Promise<ReplyTemplates>;
  getReviewViews(): Promise<ReviewWorkspace>;
  setReviewViews(input: { version: number; views: SavedReviewView[] }): Promise<ReviewWorkspace>;
  previewImport(input: {
    format: AdminImportFormat;
    payload: string;
    part?: ImportPart;
    /** Replies without a visibility column are public only when the merchant confirms it. */
    confirmPublicReplies?: boolean;
  }): Promise<ImportPreview>;
  runImport(input: {
    readonly format: AdminImportFormat;
    readonly payload: string;
    readonly part?: ImportPart;
    readonly confirmPublicReplies?: boolean;
  }): Promise<ImportReport>;
  /** Copies the pictures of reviews that `runImport` brought in. Goes on at `next`. */
  copyImportPictures(input: {
    readonly format: AdminImportFormat;
    readonly payload: string;
    readonly from: number;
  }): Promise<ImportPicturesReport>;
  listImports(options?: { readonly fileId?: string }): Promise<readonly AdminImportHistoryEntry[]>;
  listProductGroups(): Promise<readonly ProductGroup[]>;
  upsertProductGroup(input: UpsertProductGroupInput): Promise<ProductGroup>;
  rotateFeedToken(channel: SyndicationChannel): Promise<FeedTokenRotation>;
  exportProfile(): Promise<ProfileExport>;
  planProfile(profile: unknown): Promise<ProfilePlan>;
  applyProfile(input: {
    readonly profile: unknown;
    readonly expectedVersion: number;
    readonly planHash: string;
  }): Promise<ProfileApplyResult>;
  /** Lead only. Unexpired GDPR `customers/data_request` exports, newest first, without payloads. */
  listDataRequestExports(options?: {
    readonly limit?: number;
    readonly cursor?: string;
  }): Promise<AdminDataRequestExportPage>;
  /** Lead only. One export's JSON payload, as the exact text the API sent, ready to save as a file. */
  getDataRequestExport(exportId: string): Promise<string>;
  /** Lead only. Reads past orders from the store, one batch per call. */
  runOrderBackfill(input: OrderBackfillInput): Promise<OrderBackfillResult>;
  /** Lead only. Asks the store for a fresh access token, then returns the new setup status. */
  reconnectHost(): Promise<HostReconnectResult>;
  /** Lead only. Ends migration mode: product rating sync (and optionally requests) goes live. */
  activateCutover(input: CutoverInput): Promise<CutoverResult>;
  /** Open overlap conflicts from imports, oldest first. */
  listRemoderation(page?: {
    readonly limit?: number;
    readonly offset?: number;
  }): Promise<RemoderationPage>;
  /**
   * Lead only. With `expectedReviewRevision`, a newer import or review edit answers 409
   * `stale_revision`, or `command_conflict` with reason `remoderation_superseded`, instead of
   * overwriting it.
   */
  resolveRemoderation(
    id: string,
    resolution: RemoderationResolution,
    options?: { readonly expectedReviewRevision?: number },
  ): Promise<RemoderationResolveResult>;
  /** Lead only. `expectedReviewRevisions` maps conflict id to the review revision it was opened against. */
  bulkResolveRemoderation(
    ids: readonly string[],
    resolution: RemoderationResolution,
    options?: { readonly expectedReviewRevisions?: Readonly<Record<string, number>> },
  ): Promise<RemoderationBulkResult>;
  /** Lead only. Stores the store's own Twilio account for SMS review requests. */
  saveSmsCredentials(input: SmsCredentialsInput): Promise<Readonly<Record<string, unknown>> | null>;
}

/** Revives `*At`, `at` and `currentPeriodEnd` ISO instants to `Date`; an impossible calendar date stays a string, so `isDate` rejects it. */
function reviveDates(key: string, value: unknown): unknown {
  return typeof value === "string" &&
    (key.endsWith("At") || key === "at" || key === "currentPeriodEnd")
    ? (parseStrictIsoTimestamp(value) ?? value)
    : value;
}

type Shape = (value: unknown) => boolean;
/** One check per key of `T`, so a validator cannot skip a field its declared type has. */
type Fields<T> = { readonly [K in keyof T]-?: Shape };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isString = (value: unknown): value is string => typeof value === "string";
const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const isNullableString = (value: unknown): value is string | null =>
  value === null || isString(value);
const isNumber: Shape = (value) => typeof value === "number" && Number.isFinite(value);
const isId: Shape = (value) => isString(value) && value !== "";
const isDate: Shape = (value) => value instanceof Date && !Number.isNaN(value.getTime());
const isUnknown: Shape = () => true;
const nullable =
  (check: Shape): Shape =>
  (value) =>
    value === null || check(value);
const optional =
  (check: Shape): Shape =>
  (value) =>
    value === undefined || check(value);
const oneOf =
  (...values: readonly unknown[]): Shape =>
  (value) =>
    values.includes(value);
/** Matches the members of the union `T`; the record makes the compiler check the list is complete. */
const memberOf = <T extends string>(members: string extends T ? never : Record<T, true>): Shape =>
  oneOf(...Object.keys(members));
const anyOf =
  (...checks: readonly Shape[]): Shape =>
  (value) =>
    checks.some((check) => check(value));
const intIn =
  (min: number, max: number): Shape =>
  (value) =>
    Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
const arrayOf =
  (item: Shape): Shape =>
  (value) =>
    Array.isArray(value) && value.every(item);
const recordOf =
  (item: Shape): Shape =>
  (value) =>
    isRecord(value) && Object.values(value).every(item);

function hasFields(
  value: unknown,
  fields: Readonly<Record<string, Shape>>,
): value is Record<string, unknown> {
  return isRecord(value) && Object.entries(fields).every(([key, check]) => check(value[key]));
}

const shape =
  <T>(fields: Fields<T>): Shape =>
  (value) =>
    hasFields(value, fields);
const listOf =
  (key: string, item: Shape): Shape =>
  (value) =>
    isRecord(value) && arrayOf(item)(value[key]);
const isDataRequestExportSummary = shape<AdminDataRequestExportSummary>({
  id: isId,
  shopifyDataRequestId: optional(isNullableString),
  reviewCount: isCount,
  questionCount: isCount,
  samplingCount: isCount,
  createdAt: isDate,
  expiresAt: isDate,
});
const isQrCode = shape<AdminQrCode>({
  targetUrl: isId,
  svg: (value) => isString(value) && value.startsWith("<svg "),
  filename: (value) => isString(value) && /^[A-Za-z0-9_-]+\.svg$/.test(value),
});
type Result<K extends keyof ReviewsAdminClient> = NonNullable<
  Awaited<ReturnType<ReviewsAdminClient[K]>>
>;

const SETUP_COUNT_FIELDS = [
  "pendingModeration",
  "activeAlerts",
  "publishedReviews",
  "decidedReviews",
  "pendingQuestions",
  "productGroups",
  "runningExperiments",
  "outboundWebhooks",
  "retailTargets",
] as const satisfies readonly (keyof AdminSetupStatus["counts"])[];

/** The tenant and host fields Studio binds a store from. */
export function hasSetupTenant(value: unknown): value is AdminSetupStatus {
  return hasFields(value, {
    tenantId: (id) => isString(id) && id !== "",
    host: (host) =>
      hasFields(host, {
        kind: (kind) => kind === "shopify" || kind === "commerce",
        shopDomain: isNullableString,
        storefrontBaseUrl: isNullableString,
      }),
  });
}

/** A complete setup payload: every field Studio's setup, overview and settings views read. */
export function isAdminSetupStatus(value: unknown): value is AdminSetupStatus {
  return (
    hasSetupTenant(value) &&
    hasFields(value, {
      publicKey: isString,
      // The next five are missing from an API older than this Studio.
      actorRole: optional(oneOf("lead", "moderator")),
      host: (host) =>
        hasFields(host, {
          deployment: isNullableString,
          connected: isBoolean,
          installed: optional(isBoolean),
          authorized: optional(isBoolean),
          scopesGranted: optional(arrayOf(isString)),
          tokenExchangeError: optional(isNullableString),
          missingScopes: optional(arrayOf(isString)),
          capabilityScopes: optional((scopes) =>
            hasFields(scopes, {
              orders: optional(isBoolean),
              metafields: optional(isBoolean),
              discounts: optional(isBoolean),
            }),
          ),
        }),
      metafieldSync: (sync) =>
        hasFields(sync, {
          enabled: isBoolean,
          syncedProducts: isCount,
          pendingProducts: isCount,
          failedProducts: isCount,
          lastSyncedAt: nullable(isDate),
          refreshProgress: optional((progress) =>
            hasFields(progress, {
              pendingJobs: isCount,
              processedProducts: isCount,
              failedProducts: isCount,
            }),
          ),
        }),
      requests: (requests) =>
        hasFields(requests, {
          enabled: isBoolean,
          senderAdapter: isString,
          senderConfigured: isBoolean,
          // Missing from an API older than this Studio.
          senderAvailable: optional(isBoolean),
          delayBasis: isString,
          delayDays: isCount,
        }),
      publishPolicy: (policy) =>
        hasFields(policy, {
          autoPublishClean: isBoolean,
          decisionSlaHours: isCount,
          deadlineDays: isCount,
        }),
      counts: (counts) =>
        hasFields(counts, {
          ...Object.fromEntries(SETUP_COUNT_FIELDS.map((key) => [key, isCount])),
          rejectedReviews: optional(isCount),
          hiddenReviews: optional(isCount),
          publishedQuestions: optional(isCount),
          hiddenQuestions: optional(isCount),
          openRemoderationItems: optional(isCount),
        }),
      shopifyExtensions: (extensions) =>
        hasFields(
          extensions,
          Object.fromEntries(
            Object.entries(SHOPIFY_EXTENSIONS).map(([key, handle]) => [
              key,
              (field: unknown) => field === handle,
            ]),
          ),
        ),
    })
  );
}

const isStringArray = arrayOf(isString);
const isIdArray = arrayOf(isId);
const isRating = intIn(1, 5);
const isVersion = intIn(1, Number.MAX_SAFE_INTEGER);
const DECIDED_PAGE: Pick<typeof DECIDED_REVIEW_LIMITS, "maxLimit" | "maxOffset"> = {
  maxLimit: 100,
  maxOffset: 10_000,
};
const REPLY_PAGE: Pick<typeof REVIEW_REPLY_LIMITS, "maxLimit" | "maxOffset"> = {
  maxLimit: 50,
  maxOffset: 10_000,
};
const pageOf = (item: Shape, max: { readonly maxLimit: number; readonly maxOffset: number }) =>
  shape<AdminDecidedReviewPage>({
    items: arrayOf(item),
    total: isCount,
    limit: intIn(1, max.maxLimit),
    offset: intIn(0, max.maxOffset),
  });

const isDecidedState = oneOf(...DECIDED_STATES);
const isPublicationState = oneOf(...PUBLICATION_STATES);
const isScreening = oneOf(...SCREENING_STATES);
const isSubjectKind = oneOf("product", "store");
const isDecisionAction = memberOf<DecisionAction>({
  publish: true,
  reject: true,
  unpublish: true,
  revert: true,
});
const isAffiliation = memberOf<AdminAffiliation>({ none: true, employee: true, affiliated: true });
const isRewardType = memberOf<RewardType>({
  percentage_off: true,
  fixed_amount_off: true,
  free_shipping: true,
  loyalty_points: true,
});
type Flag = AdminDecidedReview["flags"][number];
const isRejectionReason = nullable(oneOf(...REJECTION_REASONS));
const isFlag = shape<Flag>({
  id: isId,
  check: oneOf(...FLAG_CHECKS),
  span: isNullableString,
  status: oneOf(...FLAG_STATUSES),
});
const isMedia = shape<ModerationMediaView>({
  id: isId,
  kind: oneOf("image", "video"),
  status: oneOf(...MEDIA_STATUSES),
  width: nullable(isCount),
  height: nullable(isCount),
});
function isEscalation(value: unknown): value is NonNullable<ModerationItem["escalation"]> {
  return hasFields(value, { version: isCount, escalated: isBoolean });
}
const isModerationItem = shape<ModerationItem>({
  escalation: optional(isEscalation),
  review: shape<ModerationItem["review"]>({
    id: isId,
    subjectKind: isSubjectKind,
    productId: isNullableString,
    authorDisplayName: isNullableString,
    state: isPublicationState,
    submittedAt: isDate,
    pending: shape<ModerationItem["review"]["pending"]>({
      n: isCount,
      title: isNullableString,
      body: isString,
      submittedAt: isDate,
      screening: isScreening,
      flags: arrayOf(isFlag),
    }),
    media: optional(arrayOf(isMedia)),
    heldBackAs: optional(oneOf(...HELD_BACK_AS)),
  }),
  published: nullable(
    shape<NonNullable<ModerationItem["published"]>>({
      n: isCount,
      title: isNullableString,
      body: isString,
    }),
  ),
});
const isDecisionRecord = shape<AdminDecisionRecord>({
  id: isId,
  reviewId: isId,
  revisionN: isCount,
  scope: oneOf("review", "revision"),
  action: isDecisionAction,
  reason: isRejectionReason,
  evidence: isDisplayEvidence,
  actor: shape<AdminDecisionRecord["actor"]>({
    kind: oneOf("person", "rule", "import"),
    id: isNullableString,
    role: isNullableString,
    rule: nullable(oneOf(...RULE_NAMES)),
    policyVersion: nullable(isCount),
  }),
  stateBefore: isPublicationState,
  stateAfter: isPublicationState,
  revertsDecisionId: isNullableString,
  commandId: isString,
  at: isDate,
});
const isProduct = shape<AdminProduct>({
  productId: isId,
  name: isNullableString,
  reviewCount: isCount,
});
type DecidedListItem = AdminDecidedReviewPage["items"][number];
const isDecidedListItem = shape<DecidedListItem>({
  followUp: optional(
    nullable(
      shape<NonNullable<DecidedListItem["followUp"]>>({
        tags: arrayOf(validTag),
        assigned: isBoolean,
        escalated: isBoolean,
      }),
    ),
  ),
  id: isId,
  subjectKind: isSubjectKind,
  productId: isNullableString,
  productName: optional(isNullableString),
  authorDisplayName: isNullableString,
  state: isDecidedState,
  verifiedBuyer: isBoolean,
  affiliation: isAffiliation,
  incentiveDisclosed: isBoolean,
  submittedAt: isDate,
  revisionN: isCount,
  rating: isRating,
  title: isNullableString,
  body: isString,
  decision: shape<DecidedListItem["decision"]>({
    id: isId,
    kind: isDecisionAction,
    reason: isRejectionReason,
    at: isDate,
    actorRole: isNullableString,
  }),
  replyCount: isCount,
  unconfirmedEmail: optional(isBoolean),
  latestReply: optional(
    nullable(
      shape<NonNullable<DecidedListItem["latestReply"]>>({
        body: isString,
        shownOnSite: isBoolean,
        createdAt: isDate,
      }),
    ),
  ),
  source: optional(isString),
  heldBackAs: optional(nullable(oneOf(...HELD_BACK_AS))),
  mediaCount: isCount,
  attributes: arrayOf(
    shape<DecidedListItem["attributes"][number]>({
      attributeKey: isString,
      attributeLabel: isString,
      valueText: isString,
      numericScale: nullable(isNumber),
    }),
  ),
  flags: arrayOf(isFlag),
});
const isDecidedReview = shape<AdminDecidedReview>({
  id: isId,
  productName: optional(isNullableString),
  state: isDecidedState,
  revision: shape<AdminDecidedReview["revision"]>({
    n: isCount,
    title: isNullableString,
    body: isString,
    rating: isRating,
  }),
  decision: isDecisionRecord,
  flags: arrayOf(isFlag),
  replyCount: isCount,
  unconfirmedEmail: optional(isBoolean),
});
const isReviewReply = shape<AdminReviewReplyPage["items"][number]>({
  id: isId,
  body: isString,
  shownOnSite: isBoolean,
  emailed: isBoolean,
  emailStatus: optional(oneOf("accepted", "queued", "unconfirmed")),
  emailUnconfirmed: optional(isBoolean),
  createdAt: isDate,
});
const isTimeline = shape<AdminReviewTimeline>({
  reviewId: isId,
  entries: arrayOf(
    anyOf(
      shape<Extract<AdminAuditEntry, { kind: "revision" }>>({
        kind: oneOf("revision"),
        at: isDate,
        n: isCount,
        screening: isScreening,
      }),
      shape<Extract<AdminAuditEntry, { kind: "decision" }>>({
        kind: oneOf("decision"),
        at: isDate,
        decision: isDecisionRecord,
      }),
      shape<Extract<AdminAuditEntry, { kind: "erased" }>>({ kind: oneOf("erased"), at: isDate }),
    ),
  ),
});
const isAlert = shape<AdminModerationAlert>({
  id: isId,
  kind: oneOf(...MODERATION_ALERT_KINDS),
  reviewId: isId,
  revisionN: isCount,
  subjectKind: isSubjectKind,
  productId: isNullableString,
  screening: isScreening,
  flagChecks: arrayOf(oneOf(...FLAG_CHECKS)),
  submittedAt: isDate,
  dueAt: isDate,
  deadlineAt: isDate,
  decisionSlaHours: isCount,
  deadlineDays: isCount,
  policyVersion: isCount,
  triggeredAt: isDate,
  active: isBoolean,
});
const isGroupStats = shape<GroupStats>({
  total: isCount,
  decided: isCount,
  publishedShare: nullable(isNumber),
  autoPublishShare: nullable(isNumber),
  medianDecisionMs: nullable(isNumber),
});
const isIntegrityReason = memberOf<IntegrityReason>({
  published_share_gap: true,
  auto_publish_share_gap: true,
  decision_time_gap: true,
});
const isIntegrityReport = shape<AdminIntegrityReport>({
  low: isGroupStats,
  high: isGroupStats,
  gaps: shape<AdminIntegrityReport["gaps"]>({
    publishedShare: nullable(isNumber),
    autoPublishShare: nullable(isNumber),
    medianDecisionMs: nullable(isNumber),
  }),
  sampleRecommended: isBoolean,
  reasons: arrayOf(isIntegrityReason),
  countsRedacted: isBoolean,
});
const isAffiliationResult = shape<AdminReviewAffiliationResult>({
  reviewId: isId,
  affiliation: isAffiliation,
});
const isReply = shape<ReplyResult>({
  id: isId,
  reviewId: optional(isId),
  shownOnSite: isBoolean,
  emailed: isBoolean,
  notice: optional(isString),
  emailUnconfirmed: optional(isBoolean),
});
const isEditedReply = shape<AdminReply>({
  id: isId,
  reviewId: isId,
  shownOnSite: isBoolean,
  emailed: isBoolean,
  body: isString,
  authorId: isString,
  postedAt: isDate,
  editedAt: nullable(isDate),
});
const isBulkResult = shape<AdminBulkDecideResult>({
  succeeded: arrayOf(
    shape<AdminBulkDecideResult["succeeded"][number]>({
      reviewId: isId,
      decision: isDecisionRecord,
    }),
  ),
  failed: arrayOf(
    shape<AdminBulkDecideResult["failed"][number]>({
      reviewId: isId,
      code: isString,
      message: isString,
    }),
  ),
});
const isAmountUnitScale = memberOf<AmountUnitScale>({
  legacy_hundredths: true,
  iso4217_minor: true,
});
const isIssuanceBase = {
  id: isId,
  tenantId: isId,
  reviewId: isId,
  rewardType: isRewardType,
  rewardValue: isNumber,
  currencyCode: isNullableString,
  couponCode: isNullableString,
  externalDiscountId: isNullableString,
  provider: isString,
  issuedAt: isDate,
  expiresAt: isDate,
  revokedAt: nullable(isDate),
  erasedAt: nullable(isDate),
  revocationPending: optional(isBoolean),
  amountUnitScale: optional(isAmountUnitScale),
  minOrderCents: optional(nullable(isNumber)),
  minOrderSnapshotted: optional(isBoolean),
} as const;
const isIssuance = shape<IncentiveIssuance>({
  ...isIssuanceBase,
  state: memberOf<IncentiveIssuance["state"]>({
    pending: true,
    issued: true,
    revoked: true,
    erased: true,
  }),
});
const isListedIssuance = shape<AdminIncentiveIssuance & { readonly revocationPending?: boolean }>({
  ...isIssuanceBase,
  state: memberOf<AdminIncentiveIssuance["state"]>({
    issued: true,
    revoked: true,
    erased: true,
  }),
});
const isIssueResult = anyOf(
  shape<Extract<AdminIncentiveIssueResult, { issued: true }>>({
    issued: oneOf(true),
    alreadyIssued: isBoolean,
    issuance: isIssuance,
  }),
  shape<Extract<AdminIncentiveIssueResult, { issued: false }>>({
    issued: oneOf(false),
    reason: memberOf<Extract<AdminIncentiveIssueResult, { issued: false }>["reason"]>({
      program_disabled: true,
      order_inactive: true,
      offer_changed: true,
      media_required: true,
      erased: true,
      loyalty_connector_missing: true,
      free_product_review: true,
      tenant_inactive: true,
      checks_not_passed: true,
      order_already_rewarded: true,
    }),
  }),
);
const isIncentiveProgram = shape<AdminIncentiveProgram>({
  enabled: isBoolean,
  rewardType: isRewardType,
  rewardValue: isNumber,
  currencyCode: isNullableString,
  minOrderCents: nullable(isCount),
  codePrefix: isString,
  expiresInDays: isCount,
  requireMedia: isBoolean,
  disclosureText: isString,
  tenantId: isId,
  updatedAt: isDate,
  amountUnitScale: optional(isAmountUnitScale),
});
const isSamplingCampaign = shape<AdminSamplingCampaign>({
  id: isId,
  name: isId,
  productIds: isIdArray,
  disclosureText: isId,
  inviteDelayDays: intIn(0, 60),
  status: oneOf(...CAMPAIGN_STATUSES),
  createdAt: isDate,
  updatedAt: isDate,
  activatedAt: nullable(isDate),
  completedAt: nullable(isDate),
  cancelledAt: nullable(isDate),
  metrics: shape<AdminSamplingCampaign["metrics"]>({
    enrolled: isCount,
    shipped: isCount,
    invited: isCount,
    submitted: isCount,
    optedOut: isCount,
    completionRate: nullable(isNumber),
    averageRating: nullable(isNumber),
    averageRatingUse: oneOf("display_only"),
  }),
});
const isSamplingRecipient = shape<AdminSamplingRecipient>({
  id: isId,
  campaignId: isId,
  productId: isId,
  orderReference: isNullableString,
  shipmentReference: isNullableString,
  status: oneOf(...RECIPIENT_STATUSES),
  enrolledAt: isDate,
  shippedAt: nullable(isDate),
  inviteDueAt: nullable(isDate),
  invitedAt: nullable(isDate),
  submittedAt: nullable(isDate),
  optedOutAt: nullable(isDate),
  reviewId: nullable(isId),
  inviteAttempts: isCount,
  lastInviteError: isNullableString,
  emailScrubbed: isBoolean,
});
const isWebhookTopic = memberOf<OutboundWebhookTopic>({
  "review.submitted": true,
  "review.published": true,
  "review.rejected": true,
  "question.submitted": true,
  "question.published": true,
  "answer.published": true,
  "checkout.experiment_converted": true,
  "incentive.issued": true,
  "moderation.sla_breached": true,
  "moderation.flagged_day_3": true,
  "moderation.flagged_day_10": true,
  "moderation.abuse_reported": true,
});
const isWebhookDelivery = shape<AdminOutboundWebhookDelivery>({
  id: isId,
  endpointId: nullable(isId),
  eventId: isId,
  topic: isWebhookTopic,
  status: memberOf<AdminOutboundWebhookDelivery["status"]>({
    pending: true,
    delivered: true,
    dead_letter: true,
  }),
  attempts: isCount,
  nextAttemptAt: isDate,
  lastStatusCode: nullable(isCount),
  lastError: isNullableString,
  createdAt: isDate,
  deliveredAt: nullable(isDate),
});
const isWebhookEndpoint = shape<AdminOutboundWebhookEndpoint>({
  id: isId,
  url: isString,
  topics: arrayOf(isWebhookTopic),
  enabled: isBoolean,
  createdAt: isDate,
  updatedAt: isDate,
});
const isOptionList = arrayOf(isString);
const isCustomQuestion = (() => {
  const common = {
    id: isId,
    attributeKey: isId,
    label: isString,
    helpText: isNullableString,
    required: isBoolean,
    enabled: isBoolean,
    sortOrder: intIn(0, 10_000),
    scope: oneOf("store", "products", "variants"),
    productIds: isIdArray,
    variantProductId: optional(isId),
    variantIds: optional(isIdArray),
    createdAt: isDate,
    updatedAt: isDate,
  } as const;
  const kind = (name: CustomQuestionKind): Shape => oneOf(name);
  const fields = anyOf(
    shape<Extract<CustomQuestion, { kind: "scale_1_5" }>>({
      ...common,
      kind: kind("scale_1_5"),
      lowLabel: isString,
      midLabel: isString,
      highLabel: isString,
    }),
    shape<Extract<CustomQuestion, { kind: "single_choice" }>>({
      ...common,
      kind: kind("single_choice"),
      options: isOptionList,
    }),
    shape<Extract<CustomQuestion, { kind: "multi_choice" }>>({
      ...common,
      kind: kind("multi_choice"),
      options: isOptionList,
      maxSelections: intIn(1, 5),
    }),
    shape<Extract<CustomQuestion, { kind: "profile_attribute" }>>({
      ...common,
      kind: kind("profile_attribute"),
      options: isOptionList,
      displayOnReviewCard: isBoolean,
    }),
  );
  return (value: unknown) => {
    if (!isRecord(value) || !fields(value)) return false;
    if (value.scope !== "variants")
      return value.variantIds === undefined && value.variantProductId === undefined;
    return (
      Array.isArray(value.productIds) &&
      value.productIds.length === 0 &&
      typeof value.variantProductId === "string" &&
      isSafeKey(value.variantProductId) &&
      Array.isArray(value.variantIds) &&
      value.variantIds.length > 0 &&
      value.variantIds.length <= 500 &&
      value.variantIds.every(isSafeKey) &&
      new Set(value.variantIds).size === value.variantIds.length
    );
  };
})();
const isIntegrationKind = oneOf(...INTEGRATION_KINDS);
const isHelpdeskTrigger = oneOf(...HELPDESK_TRIGGERS);
const HELPDESK_ROUTING_SHAPES = {
  triggerOn: isHelpdeskTrigger,
  triggers: optional(arrayOf(isHelpdeskTrigger)),
  lowRatingMax: optional((value) => (LOW_RATING_MAX_CHOICES as readonly unknown[]).includes(value)),
};
const INTEGRATION_SETTINGS_SHAPES: Readonly<Record<IntegrationKind, Shape>> = {
  klaviyo: shape<IntegrationSettingsByKind["klaviyo"]>({ syncProfileAttributes: isBoolean }),
  archway_helpdesk: shape<IntegrationSettingsByKind["archway_helpdesk"]>({
    ...HELPDESK_ROUTING_SHAPES,
    endpointUrl: isString,
  }),
  gorgias: shape<IntegrationSettingsByKind["gorgias"]>({
    ...HELPDESK_ROUTING_SHAPES,
    account: isString,
    apiUserEmail: isString,
  }),
  zendesk: shape<IntegrationSettingsByKind["zendesk"]>({
    ...HELPDESK_ROUTING_SHAPES,
    subdomain: isString,
    apiUserEmail: isString,
  }),
  loyalty: shape<IntegrationSettingsByKind["loyalty"]>({
    provider: oneOf(...LOYALTY_PROVIDERS),
    endpointUrl: isNullableString,
  }),
};
const isIntegrationConnector: Shape = (value) =>
  hasFields(value, {
    id: isId,
    kind: isIntegrationKind,
    enabled: isBoolean,
    credentialSet: isBoolean,
    credentialSecretRef: isNullableString,
    updatedAt: isDate,
  }) && INTEGRATION_SETTINGS_SHAPES[value.kind as IntegrationKind](value.settings);
const isIntegrationDelivery = shape<AdminIntegrationDelivery>({
  id: isId,
  connectorKind: isIntegrationKind,
  action: oneOf(...INTEGRATION_ACTIONS),
  eventId: isString,
  status: oneOf(...INTEGRATION_DELIVERY_STATUSES),
  attempts: isCount,
  lastStatusCode: nullable(isCount),
  lastError: isNullableString,
  reviewId: nullable(isId),
  questionId: nullable(isId),
  createdAt: isDate,
  deliveredAt: nullable(isDate),
});
const isFlowActionRun = shape<AdminFlowActionRun>({
  actionRunId: isId,
  handle: oneOf(...FLOW_ACTION_HANDLES),
  status: oneOf(...FLOW_ACTION_RUN_STATUSES),
  result: isRecord,
  createdAt: isDate,
});
const isFlowDeliveryStatus = oneOf(...FLOW_DELIVERY_STATUSES);
const isFlowDelivery = shape<AdminFlowDelivery>({
  id: isId,
  trigger: isString,
  status: isFlowDeliveryStatus,
  attempts: isCount,
  lastError: isNullableString,
  reviewId: nullable(isId),
  createdAt: isDate,
  deliveredAt: nullable(isDate),
});
const subscriptionShape = (status: Shape) =>
  shape<AdminBillingSubscription>({
    planTier: oneOf(...PLAN_TIERS),
    billingInterval: oneOf(...BILLING_INTERVALS),
    status,
    externalSubscriptionId: isNullableString,
    monthlyOrderLimit: nullable(isCount),
    currentPeriodEnd: nullable(isDate),
    updatedAt: nullable(isDate),
  });
type Entitlements = AdminBillingSnapshot["entitlements"];
const isStatusName: Shape = (value) => isString(value) && value.trim() !== "";
const isBillingSnapshot = shape<AdminBillingSnapshot>({
  billingMode: optional(oneOf("shopify", "disabled")),
  subscription: subscriptionShape(isStatusName),
  entitlements: shape<Entitlements>({
    planTier: oneOf(...PLAN_TIERS),
    status: isStatusName,
    active: isBoolean,
    inGracePeriod: isBoolean,
    monthlyOrderLimit: nullable(isCount),
    capabilities: shape<Entitlements["capabilities"]>({
      checkoutCro: isBoolean,
      productGroups: isBoolean,
      qaAndAi: isBoolean,
      outboundWebhooks: isBoolean,
      mcpAccess: isBoolean,
      videoReviews: isBoolean,
      incentiveCoupons: isBoolean,
      syndicationChannels: arrayOf(oneOf(...SYNDICATION_CHANNELS)),
    }),
  }),
});
const isProductGroup = shape<ProductGroup>({
  id: isId,
  groupKey: isId,
  scope: oneOf(...PRODUCT_GROUP_SCOPES),
  title: isString,
  productIds: isIdArray,
  createdAt: isDate,
  updatedAt: isDate,
});
const isShare = shape<AdminProductGroupShare>({
  id: isId,
  ownerTenantId: isId,
  groupId: isId,
  targetTenantId: isId,
  targetProductId: isId,
  status: memberOf<ProductGroupShareStatus>({ pending: true, accepted: true, revoked: true }),
  acceptedAt: nullable(isDate),
  revokedAt: nullable(isDate),
  createdAt: isDate,
});
const isRevoked = shape<Result<"revokeIncomingShare">>({ revoked: isBoolean });
const isFeedStatus = shape<AdminFeedChannelStatus>({
  configured: isBoolean,
  lastRotatedAt: nullable(isDate),
  publishedReviewCount: isCount,
});
const isSyndicationChannelValue = memberOf<SyndicationChannel>({
  google_v2_4: true,
  meta_commerce: true,
  tiktok_shop: true,
  retail_syndication: true,
});
const isSyndicationTarget = shape<AdminSyndicationTarget>({
  id: isId,
  partner: memberOf<RetailSyndicationPartner>({
    walmart: true,
    target: true,
    bazaarvoice: true,
    powerreviews: true,
    google_seller_ratings: true,
    shop_app: true,
  }),
  channel: isSyndicationChannelValue,
  transport: memberOf<SyndicationTransport>({
    https_push: true,
    signed_put: true,
    sftp_manifest: true,
    sftp_direct: true,
  }),
  endpointUrl: isString,
  partnerAccountId: isNullableString,
  authHeaderName: isString,
  hasCredential: isBoolean,
  sftp: nullable(
    shape<NonNullable<AdminSyndicationTarget["sftp"]>>({
      host: isId,
      port: intIn(1, 65535),
      username: isId,
      remotePath: isString,
      hostKeySha256: isId,
    }),
  ),
  enabled: isBoolean,
  createdAt: isDate,
  updatedAt: isDate,
});
const isTargetEnvelope = shape<{ readonly target: unknown }>({ target: isSyndicationTarget });
const isSyndicationAnalytics = shape<AdminSyndicationAnalytics>({
  windowDays: intIn(1, 365),
  generatedAt: isDate,
  partners: arrayOf(
    shape<AdminSyndicationAnalytics["partners"][number]>({
      targetId: isId,
      partner: memberOf<RetailSyndicationPartner>({
        walmart: true,
        target: true,
        bazaarvoice: true,
        powerreviews: true,
        google_seller_ratings: true,
        shop_app: true,
      }),
      channel: isSyndicationChannelValue,
      transport: memberOf<SyndicationTransport>({
        https_push: true,
        signed_put: true,
        sftp_manifest: true,
        sftp_direct: true,
      }),
      enabled: isBoolean,
      deliveries: shape<AdminSyndicationAnalytics["partners"][number]["deliveries"]>({
        delivered: isCount,
        failed: isCount,
        deadLetter: isCount,
        pending: isCount,
      }),
      successRate: nullable(isNumber),
      reviewsSyndicated: nullable(isCount),
      removalBatchesDelivered: isCount,
      lastSuccessfulSyncAt: nullable(isDate),
    }),
  ),
  feeds: arrayOf(
    shape<AdminSyndicationAnalytics["feeds"][number]>({
      channel: isSyndicationChannelValue,
      pullCount: isCount,
      reviewsLastPull: nullable(isCount),
      lastPulledAt: nullable(isDate),
    }),
  ),
});
const isSyndicationDelivery = shape<AdminSyndicationDelivery>({
  id: isId,
  targetId: isId,
  batchKey: isString,
  status: memberOf<SyndicationDeliveryStatus>({
    pending: true,
    delivered: true,
    failed: true,
    dead_letter: true,
  }),
  reviewCount: isCount,
  payloadSha256: isString,
  payloadBytes: isCount,
  attempts: isCount,
  nextAttemptAt: isDate,
  lastHttpStatus: nullable(isCount),
  lastError: isNullableString,
  createdAt: isDate,
  deliveredAt: nullable(isDate),
});
const isConfigSchema = oneOf("archway.reviews.config.v1" satisfies AdminConfigDiffPlan["schema"]);
const isConfigSchemaVersion = oneOf("1" satisfies AdminConfigDiffPlan["schema_version"]);
const isConfigSection = memberOf<ReviewsConfigResourceSection>({
  host: true,
  publish_policy: true,
  request_policy: true,
  widgets: true,
  checkout_cro: true,
  incentive_program: true,
  product_review_groups: true,
  outbound_webhooks: true,
  retail_syndication_targets: true,
  ecosystem_integrations: true,
});
const isSha256Hex: Shape = (value) => isString(value) && SHA256_HEX_PATTERN.test(value);
const isRedactedConfigSection = oneOf(
  "outbound_webhooks",
  "retail_syndication_targets",
  "ecosystem_integrations",
);
const isConfigResources: Shape = (value) =>
  isRecord(value) && Object.keys(value).every((key) => isConfigSection(key));
const isConfigDocument = shape<ReviewsConfigDocumentV1>({
  schema: isConfigSchema,
  schema_version: isConfigSchemaVersion,
  content_sha256: isSha256Hex,
  resources: isConfigResources,
});
const isConfigIssue = shape<ConfigValidationIssue>({
  path: isString,
  code: isString,
  message: isString,
});
const isConfigPlan = shape<AdminConfigDiffPlan>({
  schema: isConfigSchema,
  schema_version: isConfigSchemaVersion,
  adapted_from: isNullableString,
  base_revision: isString,
  desired_revision: isString,
  plan_hash: isString,
  prune: isBoolean,
  in_sync: isBoolean,
  has_changes: isBoolean,
  summary: shape<AdminConfigDiffPlan["summary"]>({
    create: isCount,
    update: isCount,
    delete: isCount,
    unchanged: isCount,
  }),
  risk: shape<AdminConfigDiffPlan["risk"]>({
    level: memberOf<AdminConfigDiffPlan["risk"]["level"]>({ low: true, medium: true, high: true }),
    reasons: isStringArray,
  }),
  operations: arrayOf(
    shape<ConfigDiffOperation>({
      resource: isString,
      action: memberOf<ConfigDiffOperation["action"]>({
        create: true,
        update: true,
        delete: true,
        unchanged: true,
      }),
      before: isUnknown,
      after: isUnknown,
    }),
  ),
  unmanaged: isStringArray,
  desired: isConfigDocument,
  effective_desired: isConfigDocument,
  specified_sections: arrayOf(isConfigSection),
});
const nullableNumber = nullable(isNumber);
const nullableCount = nullable(isCount);
const requestProductFields = {
  productId: (value) => isString(value) && isSafeKey(value),
  submitted: isCount,
  published: isCount,
} satisfies Fields<RequestProduct>;
const isRequestProduct = (value: unknown) =>
  hasFields(value, requestProductFields) &&
  Object.keys(value).length === Object.keys(requestProductFields).length;
const isAnalytics = shape<ReviewAnalytics>({
  range: oneOf(...ANALYTICS_RANGES),
  sinceAt: nullable(isDate),
  unit: oneOf("day", "week", "month", "year"),
  received: shape<ReviewAnalytics["received"]>({ count: isCount, previous: nullableCount }),
  published: shape<ReviewAnalytics["published"]>({
    count: isCount,
    average: nullableNumber,
    previousAverage: nullableNumber,
    verified: isCount,
    stars: (value) => arrayOf(isCount)(value) && (value as readonly number[]).length === 5,
  }),
  overall: shape<ReviewAnalytics["overall"]>({ count: isCount, average: nullableNumber }),
  requests: shape<ReviewAnalytics["requests"]>({
    sent: isCount,
    reviewed: isCount,
    previousSent: nullableCount,
  }),
  requestCohort: optional(
    shape<NonNullable<ReviewAnalytics["requestCohort"]>>({
      measuredAt: isDate,
      products: optional(
        (value) => Array.isArray(value) && value.length <= 5 && value.every(isRequestProduct),
      ),
      schedule: optional(
        shape<NonNullable<NonNullable<ReviewAnalytics["requestCohort"]>["schedule"]>>({
          due: isCount,
          sent: isCount,
          late: isCount,
          skipped: isCount,
          failed: isCount,
          unconfirmed: isCount,
        }),
      ),
      delivered: isCount,
      opened: isCount,
      clicked: isCount,
      bounced: isCount,
      published: isCount,
    }),
  ),
  timeline: arrayOf(
    shape<ReviewAnalytics["timeline"][number]>({ startAt: isDate, count: isCount }),
  ),
  undated: isCount,
  sources: arrayOf(
    shape<ReviewAnalytics["sources"][number]>({
      source: isId,
      count: isCount,
      average: nullableNumber,
    }),
  ),
  topProducts: arrayOf(
    shape<ReviewAnalytics["topProducts"][number]>({
      productId: isId,
      productName: isNullableString,
      count: isCount,
      average: nullableNumber,
    }),
  ),
});
// Validate per-product counts against distinct order totals. Products can overlap.
function validRequestProducts(
  rows: readonly RequestProduct[],
  reviewed: number,
  published: number,
) {
  const ids = new Set<string>();
  for (const [index, row] of rows.entries()) {
    if (ids.has(row.productId) || row.submitted === 0 || row.submitted > reviewed) return false;
    if (row.published > row.submitted || row.published > published) return false;
    const prior = rows[index - 1];
    if (
      prior &&
      (prior.submitted < row.submitted ||
        (prior.submitted === row.submitted && prior.productId > row.productId))
    )
      return false;
    ids.add(row.productId);
  }
  return true;
}

function validAnalytics(value: unknown, range: AnalyticsRange): boolean {
  if (!isAnalytics(value)) return false;
  const data = value as ReviewAnalytics;
  const {
    requestCohort: cohort,
    requests: { sent, reviewed },
  } = data;
  if (data.range !== range || reviewed > sent) return false;
  if (!cohort) return true;
  if (cohort.products && !validRequestProducts(cohort.products, reviewed, cohort.published))
    return false;
  const schedule = cohort.schedule;
  if (
    schedule &&
    (schedule.late > schedule.sent ||
      schedule.sent + schedule.unconfirmed + schedule.failed + schedule.skipped !== schedule.due)
  )
    return false;
  return (
    data.sinceAt?.getTime() === analyticsWindow(range, cohort.measuredAt)?.since.getTime() &&
    cohort.published <= reviewed &&
    [cohort.delivered, cohort.opened, cohort.clicked, cohort.bounced].every((n) => n <= sent)
  );
}

const isLiftReport = shape<CheckoutLiftReport>({
  experimentId: isId,
  currencyCode: optional(isNullableString),
  controlVariantKey: isNullableString,
  variants: arrayOf(
    shape<VariantLiftMetrics<number | null>>({
      variantKey: isId,
      sessions: isCount,
      orders: isCount,
      revenueCents: nullableNumber,
      completionRate: isNumber,
      revenuePerSessionCents: nullableNumber,
      aovCents: nullableNumber,
      liftVsControl: nullable(
        shape<VariantLiftComparison<number | null>>({
          completionRateRelative: nullableNumber,
          completionRateAbsolute: isNumber,
          rpsRelative: nullableNumber,
          rpsDeltaCents: nullableNumber,
          aovRelative: nullableNumber,
          aovDeltaCents: nullableNumber,
          completionZScore: nullableNumber,
          completionPValue: nullableNumber,
          rpsZScore: nullableNumber,
          rpsPValue: nullableNumber,
          bayesianProbToBeatControl: isNumber,
          isStatisticallySignificant: isBoolean,
        }),
      ),
    }),
  ),
});
const isDay: Shape = (value) => isString(value) && /^\d{4}-\d{2}-\d{2}$/.test(value);
const isAttributionSummary = shape<AdminAttributionSummary>({
  days: isVersion,
  from: isDay,
  to: isDay,
  widgetViews: isCount,
  viewingSessions: isCount,
  interactingSessions: isCount,
  interactions: shape<AdminAttributionSummary["interactions"]>({
    filterUses: isCount,
    mediaOpens: isCount,
    qaViews: isCount,
    reviewClicks: isCount,
  }),
  interactionRate: nullableNumber,
  influencedOrders: isCount,
  viewOnlyOrders: isCount,
  influencedRevenueCents: nullable(isCount),
  currencyCode: nullable(isId),
  influencedRevenueByCurrency: arrayOf(
    shape<AdminAttributionSummary["influencedRevenueByCurrency"][number]>({
      currencyCode: isId,
      cents: isCount,
    }),
  ),
  influencedConversionRate: nullableNumber,
  attributionWindowDays: oneOf(7),
  method: oneOf("interaction_within_7_days_engaged_line_items"),
});
const isRemoderationResolution = oneOf(...REMODERATION_RESOLUTIONS);
const isRemoderationItem = shape<RemoderationItem>({
  id: isId,
  reviewId: isId,
  importBatchId: isId,
  productId: isId,
  authorName: isNullableString,
  conflictKind: oneOf(...REMODERATION_CONFLICT_KINDS),
  currentState: isString,
  sourceStatusBefore: isString,
  sourceStatusAfter: isString,
  currentTitle: isNullableString,
  currentBody: isNullableString,
  incomingTitle: isNullableString,
  incomingBody: isNullableString,
  incomingRatingChanged: isBoolean,
  currentReplyBody: isNullableString,
  incomingReplyBody: isNullableString,
  incomingReplyPublic: nullable(isBoolean),
  createdAt: isDate,
  expectedReviewRevision: optional(nullable(isCount)),
  currentReviewRevision: optional(isCount),
  pendingEditAwaitingModeration: optional(isBoolean),
  incomingReplyPermission: optional(nullable(oneOf(...REMODERATION_REPLY_PERMISSIONS))),
  incomingDisclosureChanged: optional(isBoolean),
  currentIncentiveDisclosed: optional(isBoolean),
  incomingIncentiveDisclosed: optional(nullable(isBoolean)),
  incomingIncentiveKind: optional(isNullableString),
  currentAffiliation: optional(oneOf(...REMODERATION_AFFILIATIONS)),
  incomingAffiliation: optional(nullable(oneOf(...REMODERATION_AFFILIATIONS))),
});
const isRowIssue = shape<ImportReport["unmapped"][number]>({ rowIndex: isCount, reason: isString });
const isImportCounts = shape<ImportReport["counts"]>({
  total: isCount,
  created: isCount,
  publishedOnImport: isCount,
  queuedForModeration: isCount,
  merged: isCount,
  remoderationOpened: isCount,
  tombstoneSkipped: isCount,
  unmapped: isCount,
  conflicts: isCount,
  mediaNotImported: optional(isCount),
});
const isPreview = shape<ImportPreview>({
  id: isId,
  rows: arrayOf(
    shape<PreviewRow>({
      row: isCount,
      reason: isString,
      productId: isNullableString,
      sourceVariantId: isNullableString,
      privateReply: isBoolean,
      rating: nullable(isCount),
      action: memberOf<PreviewRow["action"]>({
        create: true,
        hold: true,
        merge: true,
        skip: true,
        reject: true,
      }),
    }),
  ),
});
const isImportReport = shape<ImportReport>({
  batchId: isId,
  source: memberOf<ImportSource>({
    import_judgeme: true,
    import_okendo: true,
    import_trustpilot: true,
    import_powerreviews: true,
    import_yotpo: true,
    import_loox: true,
    import_junip: true,
    import_klaviyo: true,
    import_reviewsio: true,
    shop_app: true,
  }),
  counts: isImportCounts,
  unmapped: arrayOf(isRowIssue),
  conflicts: arrayOf(isRowIssue),
  rejectedMediaUrls: isStringArray,
});
const isImportPicturesReport = shape<ImportPicturesReport>({
  unverifiedRows: optional(isCount),
  withheldRows: optional(isCount),
  next: nullable(isCount),
  added: isCount,
  refused: isCount,
  failed: isCount,
});
const isImportHistoryEntry = shape<AdminImportHistoryEntry>({
  batchId: isId,
  source: memberOf<ImportHistoryEntry["source"]>({
    import_judgeme: true,
    import_okendo: true,
    import_trustpilot: true,
    import_powerreviews: true,
    import_yotpo: true,
    import_loox: true,
    import_junip: true,
    import_klaviyo: true,
    import_reviewsio: true,
  }),
  status: memberOf<ImportHistoryEntry["status"]>({ running: true, failed: true, completed: true }),
  fileHash: optional(isString),
  counts: nullable(isImportCounts),
  part: optional(
    nullable(
      shape<ImportPart>({
        offset: isCount,
        rows: isCount,
        of: isCount,
        fileId: optional(isString),
      }),
    ),
  ),
  startedAt: isDate,
  finishedAt: nullable(isDate),
  reconciliationReport: optional(nullable(isRecord)),
});
const isAnswerAuthorKind = memberOf<AdminAnswerAuthorKind>({
  merchant: true,
  verified_buyer: true,
  community: true,
});
const isListedAnswer = shape<AdminQaListedAnswer>({
  id: isId,
  questionId: isId,
  authorKind: isAnswerAuthorKind,
  authorDisplayName: isNullableString,
  body: isString,
  state: memberOf<AdminQaListedAnswer["state"]>({ published: true, hidden: true, erased: true }),
  createdAt: isDate,
});
const isQuestion = shape<AdminQaQuestion>({
  productName: optional(isNullableString),
  id: isId,
  productId: isId,
  authorDisplayName: isNullableString,
  body: isString,
  state: memberOf<AdminQaQuestion["state"]>({ pending: true, published: true, hidden: true }),
  submittedAt: isDate,
  publishedAt: nullable(isDate),
  answers: optional(arrayOf(isListedAnswer)),
  answerCount: optional(isCount),
});
const isFitDomain = (value: unknown): value is "footwear" => value === "footwear";
const isFitWindow = shape<FitEvidence["current"]>({
  from: isId,
  untilExclusive: isId,
  sampled: isCount,
  truncated: isBoolean,
  matched: isCount,
  mentions: shape<FitEvidence["current"]["mentions"]>({
    narrow: isCount,
    wide: isCount,
    standard: isCount,
  }),
  citations: arrayOf(
    shape<FitEvidence["current"]["citations"][number]>({
      reviewId: isId,
      revision: isCount,
      quote: isString,
      signal: oneOf("narrow", "wide", "standard"),
      domain: isFitDomain,
    }),
  ),
});
const isNarrowSample: Shape = (value) =>
  isRecord(value) &&
  isCount(value.sampled) &&
  isCount(value.narrow) &&
  hasNarrowSample(value.sampled, value.narrow);
const isRecurringVariant = shape<RecurringFitVariant>({
  variantId: (value) => isString(value) && isSafeKey(value),
  current: isNarrowSample,
  previous: isNarrowSample,
});
const isFitEvidenceShape = shape<MerchantFitEvidence>({
  topic: (x) => x === "width",
  domain: isFitDomain,
  language: oneOf("en", "es"),
  current: isFitWindow,
  previous: isFitWindow,
  status: oneOf("mixed", "mentions", "insufficient"),
  narrowShareChangePoints: nullable(isNumber),
  recurringNarrowFit: isBoolean,
  recurringVariants: optional(arrayOf(isRecurringVariant)),
  fallback: (x) => x === null || x === "read_reviews",
});
function isFitEvidence(value: unknown, language: FitLanguage): boolean {
  if (!isFitEvidenceShape(value)) return false;
  const report = value as MerchantFitEvidence;
  if (report.language !== language) return false;
  for (const { matched, mentions, sampled, truncated } of [report.current, report.previous]) {
    // One review can contribute to multiple directions, at most once per direction.
    if (
      sampled > FIT_LIMIT ||
      (truncated && sampled !== FIT_LIMIT) ||
      matched > sampled ||
      Math.max(mentions.narrow, mentions.standard, mentions.wide) > matched ||
      matched > mentions.narrow + mentions.standard + mentions.wide
    )
      return false;
  }
  const expected = compareFitCounts(report.current, report.previous);
  if (
    report.status !== expected.status ||
    report.fallback !== expected.fallback ||
    report.narrowShareChangePoints !== expected.narrowShareChangePoints ||
    report.recurringNarrowFit !== expected.recurringNarrowFit
  )
    return false;
  const rows = report.recurringVariants;
  if (!rows?.length) return true;
  if (!report.recurringNarrowFit || new Set(rows.map((row) => row.variantId)).size !== rows.length)
    return false;
  for (const period of ["current", "previous"] as const) {
    const totals = report[period];
    let available = totals.sampled,
      narrow = totals.mentions.narrow;
    for (const row of rows) {
      available -= row[period].sampled;
      narrow -= row[period].narrow;
    }
    if (narrow < 0 || available < narrow) return false;
  }
  return true;
}
/** Answers and their total come together, belong to the question, and never exceed the total. */
function isListedQuestion(value: unknown): boolean {
  if (!isQuestion(value)) return false;
  const { id, answers, answerCount } = value as AdminQaQuestion;
  if (answers === undefined || answerCount === undefined)
    return answers === undefined && answerCount === undefined;
  return answerCount >= answers.length && answers.every((answer) => sameId(answer.questionId, id));
}
const isAttribute = shape<AdminReviewAttribute>({
  attributeKey: isId,
  attributeLabel: isString,
  valueText: isString,
  numericScale: optional(isNumber),
});
type RequestPolicy = ReviewsProfileV1["requestPolicy"];
const isDelayBasis = memberOf<RequestPolicy["delayBasis"]>({ delivered: true, fulfilled: true });
const isSenderAdapter = memberOf<RequestPolicy["senderAdapter"]>({
  capture: true,
  ses_tenant: true,
  resend: true,
  klaviyo_event: true,
  campaigns: true,
});
const isFlagChecksMap: Shape = (value) =>
  isRecord(value) &&
  Object.keys(value).length === FLAG_CHECKS.length &&
  FLAG_CHECKS.every((check) => Object.hasOwn(value, check) && isBoolean(value[check]));
const isReplyLintRule = memberOf<ReplyLintRule>({
  legal_threat: true,
  public_accusation: true,
  conditional_incentive: true,
});
const isProfileChangeOp = memberOf<ProfilePlan["changes"][number]["op"]>({
  add: true,
  change: true,
  remove: true,
});
const isProfile = shape<ReviewsProfileV1>({
  schemaVersion: oneOf("archway.reviews.profile.v1" satisfies ReviewsProfileV1["schemaVersion"]),
  host: shape<ReviewsProfileV1["host"]>({
    kind: memberOf<ReviewsProfileV1["host"]["kind"]>({ shopify: true, commerce: true }),
    shopDomain: isNullableString,
    deployment: isNullableString,
    storefrontBaseUrl: isNullableString,
    secretSlots: isRecord,
  }),
  publishPolicy: shape<ReviewsProfileV1["publishPolicy"]>({
    checks: isFlagChecksMap,
    auto_publish_clean: isBoolean,
    decision_sla_hours: isCount,
    deadline_days: isCount,
  }),
  requestPolicy: shape<ReviewsProfileV1["requestPolicy"]>({
    enabled: isBoolean,
    delayBasis: isDelayBasis,
    delayDays: isCount,
    fallbackDays: isCount,
    reminders: isCount,
    reminderDelayDays: isCount,
    dedupWindowDays: isCount,
    maxProductsPerRequest: isCount,
    consentMode: memberOf<ReviewsProfileV1["requestPolicy"]["consentMode"]>({
      subscribed_only: true,
      existing_customer_optout: true,
    }),
    excludedProductIds: isStringArray,
    senderName: isNullableString,
    senderDomain: isNullableString,
    postalAddress: isNullableString,
    senderAdapter: isSenderAdapter,
    emailTemplate: optional(
      shape<EmailTemplateConfig>({
        subjectTemplate: isString,
        reminderSubjectTemplate: isString,
        heading: isString,
        introBody: isString,
        ctaLabel: isString,
        logoUrl: isNullableString,
        accentColor: isString,
        showProductThumbnails: isBoolean,
        showQuickStarLinks: isBoolean,
      }),
    ),
    sms: optional(
      shape<SmsRequestSettings>({
        enabled: isBoolean,
        provider: oneOf(...SMS_PROVIDERS),
        senderNumber: isNullableString,
        quietHoursStart: isString,
        quietHoursEnd: isString,
        timeZone: isString,
        messageTemplate: isString,
      }),
    ),
  }),
  widgets: shape<ReviewsProfileV1["widgets"]>({
    defaultSort: oneOf("most_recent" satisfies ReviewsProfileV1["widgets"]["defaultSort"]),
    pageSize: isCount,
    showVerifiedBadge: isBoolean,
    showPhotos: isBoolean,
    richSnippetsProductJsonLd: isBoolean,
    richSnippetsStoreReviewsJsonLd: oneOf(
      false satisfies ReviewsProfileV1["widgets"]["richSnippetsStoreReviewsJsonLd"],
    ),
    metafieldSyncEnabled: isBoolean,
    theme: optional(
      shape<WidgetThemeConfig>({
        accentColor: isString,
        starColor: isString,
        starStyle: oneOf(...WIDGET_STAR_STYLES),
        layout: oneOf(...WIDGET_LAYOUTS),
        colorScheme: oneOf(...WIDGET_COLOR_SCHEMES),
        fontFamily: oneOf(...WIDGET_FONT_FAMILIES),
        borderRadiusPx: intIn(0, WIDGET_MAX_RADIUS_PX),
        showHistogram: isBoolean,
        showAiSummary: isBoolean,
        showAttributes: isBoolean,
        showQa: isBoolean,
        showMediaStrip: isBoolean,
        floatingTabEnabled: isBoolean,
        floatingTabPosition: oneOf(...FLOATING_TAB_POSITIONS),
      }),
    ),
    autoTranslate: optional(isBoolean),
    defaultLocale: optional(oneOf(...SUPPORTED_LOCALES)),
  }),
  checkoutCro: isCheckoutCroConfig,
});

/** Rejects a well-formed response that describes a different review than the one requested. */
function sameReview<T>(reviewId: string, value: T, ids: (value: T) => readonly string[]): T {
  if (ids(value).some((id) => !sameId(id, reviewId))) {
    throw new ReviewsAdminApiError(
      200,
      "invalid_response",
      "The API returned a different review than the one requested.",
    );
  }
  return value;
}

function invalidBulkResult(): never {
  throw new ReviewsAdminApiError(
    200,
    "invalid_response",
    "The API did not return one matching result for each review.",
  );
}

/** Require exactly one receipt per item before the queue offers retries or undo. */
function sameBulkReviews(
  input: AdminBulkDecideInput,
  result: AdminBulkDecideResult,
): AdminBulkDecideResult {
  const remaining = new Map(input.items.map((item) => [canonicalId(item.reviewId), item]));
  if (remaining.size !== input.items.length) invalidBulkResult();
  for (const { reviewId, decision } of result.succeeded) {
    const key = canonicalId(reviewId);
    const item = remaining.get(key);
    if (
      !item ||
      !sameId(decision.reviewId, reviewId) ||
      decision.revisionN !== item.expectedRevision ||
      decision.action !== input.action ||
      decision.reason !== (input.action === "reject" ? input.reason : null) ||
      decision.actor.kind !== "person" ||
      decision.commandId !== `${input.commandId}:${item.reviewId}`
    )
      invalidBulkResult();
    remaining.delete(key);
  }
  for (const { reviewId } of result.failed) {
    if (!remaining.delete(canonicalId(reviewId))) invalidBulkResult();
  }
  if (remaining.size !== 0) invalidBulkResult();
  return result;
}

function query(
  options: Readonly<Record<string, string | number | boolean | undefined>> = {},
): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return params.size ? `?${params}` : "";
}

const decidedQuery = (options: AdminDecidedReviewListOptions) => ({
  source: options.source,
  from: options.from,
  through: options.through,
  media: options.media,
  buyer: options.buyer,
  tag: options.tag,
  assignment: options.assignment,
  escalation: options.escalation,
  products: options.products,
  state: options.state,
  productId: options.productId,
  rating: options.rating,
  subject: options.subject,
  replied: options.replied,
  search: options.search,
});

export function createReviewsAdminClient(config: ReviewsAdminClientConfig): ReviewsAdminClient {
  const base = parseApiBaseUrl(config.baseUrl);
  const doFetch = config.fetchImpl ?? ((input, init) => fetch(input, init));
  const seg = pathSegment;

  /**
   * Sends one JSON request. A success must carry a JSON body matching `valid`; an empty 204 is
   * accepted only with `allowNoContent`, and then resolves `null`.
   */
  async function call<T>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    valid: Shape,
    body?: unknown,
    options: {
      readonly allowNoContent?: boolean;
      readonly byteLimit?: number;
      readonly signal?: AbortSignal;
      /** Resolves the body text as is, for a success that is not JSON. `valid` then checks the text. */
      readonly text?: { readonly accept: string };
    } = {},
  ): Promise<T> {
    const extra = config.getHeaders ? await config.getHeaders() : {};
    const headers: Record<string, string> = {
      accept: options.text?.accept ?? "application/json",
      ...extra,
    };
    const init: RequestInit = { method, headers, redirect: "error" };
    if (options.signal) init.signal = options.signal;
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await doFetch(`${base}${path}`, init);
    let text: string;
    if (options.byteLimit !== undefined) {
      const bytes = await readCapped(res.body, options.byteLimit);
      if (!bytes)
        throw new ReviewsAdminApiError(413, "response_too_large", "Narrow the export filters.");
      text = new TextDecoder().decode(bytes);
    } else {
      text = await res.text();
    }
    if (res.ok) {
      if (res.status === 204 && options.allowNoContent) return null as T;
      const invalid = (message: string) =>
        new ReviewsAdminApiError(res.status, "invalid_response", message);
      if (!text) throw invalid("The API returned an empty response.");
      if (options.text) {
        if (!valid(text)) throw invalid("The API returned an unexpected response.");
        return text as T;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text, reviveDates);
      } catch {
        throw invalid("The API returned an invalid response.");
      }
      if (!valid(parsed)) throw invalid("The API returned an unexpected response.");
      return parsed as T;
    }
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text, reviveDates) : null;
    } catch {
      // Non-JSON error body
    }
    // Config v1 routes nest the error as `{ error: { code, message, details } }`.
    const failure = isRecord(parsed) ? parsed.error : undefined;
    const nested = isRecord(failure) ? failure : undefined;
    const code =
      typeof failure === "string"
        ? failure
        : typeof nested?.code === "string"
          ? nested.code
          : "http_error";
    const detail = isRecord(parsed) ? (parsed.detail ?? nested?.details) : undefined;
    throw new ReviewsAdminApiError(
      res.status,
      code,
      `Archway Reviews admin API ${method} ${path} responded ${res.status} (${code})`,
      detail,
    );
  }

  async function patchReply(reviewId: string, replyId: string, input: object): Promise<AdminReply> {
    return sameReview(
      reviewId,
      await call<AdminReply>(
        "PATCH",
        `/v1/admin/reviews/${seg(reviewId)}/replies/${seg(replyId)}`,
        (value) => isEditedReply(value) && sameId((value as AdminReply).id, replyId),
        input,
      ),
      (reply) => [reply.reviewId],
    );
  }

  return {
    async getModerationQueue() {
      const res = await call<
        readonly ModerationItem[] | { readonly items: readonly ModerationItem[] }
      >(
        "GET",
        "/v1/admin/moderation/queue",
        anyOf(arrayOf(isModerationItem), listOf("items", isModerationItem)),
      );
      return "items" in res ? res.items : res;
    },
    async getModerationAlerts(options = {}) {
      const res = await call<{ readonly alerts: readonly AdminModerationAlert[] }>(
        "GET",
        `/v1/admin/moderation/alerts${query({
          limit: options.limit,
          activeOnly: options.activeOnly === undefined ? undefined : String(options.activeOnly),
        })}`,
        listOf("alerts", isAlert),
      );
      return res.alerts;
    },
    getModerationItem: async (reviewId, options) =>
      sameReview(
        reviewId,
        await call<ModerationItem>(
          "GET",
          `/v1/admin/moderation/items/${seg(reviewId)}`,
          isModerationItem,
          undefined,
          options,
        ),
        (item) => [item.review.id],
      ),
    bulkReviewFollowUp: (filters, cmd) =>
      call(
        "POST",
        `/v1/admin/reviews/bulk/follow-up${query(decidedQuery(filters))}`,
        (v) =>
          isBulkFollowUpResult(v) &&
          v.applied === (cmd.confirm !== undefined) &&
          (!cmd.confirm || v.selection === cmd.confirm),
        cmd,
      ),
    setPendingEscalation: (reviewId, edit) =>
      call(
        "POST",
        `/v1/admin/moderation/items/${seg(reviewId)}/escalation`,
        (value) =>
          isEscalation(value) &&
          value.escalated === edit.escalated &&
          (value.version === edit.version || value.version === edit.version + 1),
        edit,
      ),
    getReviewFollowUp: (reviewId) =>
      call(
        "GET",
        `/v1/admin/reviews/${seg(reviewId)}/follow-up`,
        (v) => isFollowUp(v) && sameId(v.reviewId, reviewId),
      ),
    saveReviewFollowUp: (reviewId, edit) =>
      call(
        "POST",
        `/v1/admin/reviews/${seg(reviewId)}/follow-up`,
        (v) => isFollowUp(v) && sameId(v.reviewId, reviewId),
        edit,
      ),
    exportReviewRows: (options = {}) =>
      call(
        "GET",
        `/v1/admin/reviews${query({ export: "rows", ...decidedQuery(options) })}`,
        isReviewExport,
        undefined,
        { byteLimit: MAX_DECIDED_RESPONSE_BYTES },
      ),
    exportReviewRatings: (options = {}) =>
      call(
        "GET",
        `/v1/admin/reviews${query({ export: "ratings", ...decidedQuery(options) })}`,
        isRatingSnapshotList,
        undefined,
        { byteLimit: MAX_DECIDED_RESPONSE_BYTES },
      ),
    exportReviewsCsv: (options = {}) =>
      call(
        "GET",
        `/v1/admin/reviews${query({ export: "csv", ...decidedQuery(options) })}`,
        isString,
        undefined,
        { text: { accept: "text/csv" } },
      ),
    sendManualReviewRequest: (input) =>
      call(
        "POST",
        "/v1/admin/requests/manual",
        shape<ManualReviewRequestResult>({ requestId: isId, status: isId, queued: isBoolean }),
        input,
      ),
    listDecidedReviews: (options = {}) =>
      call(
        "GET",
        `/v1/admin/reviews${query({
          ...decidedQuery(options),
          limit: options.limit,
          offset: options.offset,
        })}`,
        pageOf(isDecidedListItem, DECIDED_PAGE),
      ),
    getDecidedReview: async (reviewId) =>
      sameReview(
        reviewId,
        await call<AdminDecidedReview>(
          "GET",
          `/v1/admin/reviews/${seg(reviewId)}`,
          isDecidedReview,
        ),
        (review) => [review.id, review.decision.reviewId],
      ),
    async listProducts(options = {}) {
      const res = await call<{ readonly items: readonly AdminProduct[] }>(
        "GET",
        `/v1/admin/products${query({ search: options.search || undefined, limit: options.limit })}`,
        listOf("items", isProduct),
      );
      return res.items;
    },
    listReviewReplies: (reviewId, page = {}) =>
      call(
        "GET",
        `/v1/admin/reviews/${seg(reviewId)}/replies${query(page)}`,
        pageOf(isReviewReply, REPLY_PAGE),
      ),
    getReviewTimeline: async (reviewId, options) =>
      sameReview(
        reviewId,
        await call<AdminReviewTimeline>(
          "GET",
          `/v1/admin/reviews/${seg(reviewId)}/timeline${query({ decisionId: options?.decisionId, batchId: options?.batchId })}`,
          isTimeline,
          undefined,
          options,
        ),
        (timeline) => [
          timeline.reviewId,
          ...timeline.entries.flatMap((entry) =>
            entry.kind === "decision" ? [entry.decision.reviewId] : [],
          ),
        ],
      ),
    setReviewAffiliation: (reviewId, input) =>
      call("POST", `/v1/admin/reviews/${seg(reviewId)}/affiliation`, isAffiliationResult, input),
    getIntegrityReport: (options = {}) =>
      call(
        "GET",
        `/v1/admin/integrity${query({ from: options.from, to: options.to })}`,
        isIntegrityReport,
      ),
    getSetupStatus: () => call("GET", "/v1/admin/setup", isAdminSetupStatus),
    getAnalytics: (range) =>
      call("GET", `/v1/admin/analytics${query({ range })}`, (value) =>
        validAnalytics(value, range),
      ),
    issueIncentive: (reviewId) =>
      call("POST", `/v1/admin/incentives/issue/${seg(reviewId)}`, isIssueResult),
    async listWebhookDeliveries(options = {}) {
      const res = await call<{ readonly deliveries: readonly AdminOutboundWebhookDelivery[] }>(
        "GET",
        `/v1/admin/outbound-webhooks/deliveries${query({
          endpointId: options.endpointId,
          limit: options.limit,
        })}`,
        listOf("deliveries", isWebhookDelivery),
      );
      return res.deliveries;
    },
    // Group keys and Shopify GIDs may hold slashes the BFF refuses in paths, so both travel
    // in the body or query.
    addProductGroupMember: (groupKey, input) =>
      call("POST", "/v1/admin/product-groups/members", isProductGroup, { groupKey, ...input }),
    removeProductGroupMember: (groupKey, productId) =>
      call(
        "DELETE",
        `/v1/admin/product-groups/members${query({ groupKey, productId })}`,
        shape<Result<"removeProductGroupMember">>({ removed: isBoolean }),
      ),
    deleteGroup: (groupKey) =>
      call(
        "DELETE",
        `/v1/admin/product-groups/${seg(groupKey)}`,
        shape<Result<"deleteGroup">>({
          deleted: (value) => value === true,
          productIds: arrayOf(isString),
        }),
      ),
    createProductGroupShare: (groupKey, input) =>
      call("POST", "/v1/admin/product-groups/shares", isShare, { groupKey, ...input }),
    revokeProductGroupShare: (groupKey, shareId) =>
      call(
        "DELETE",
        `/v1/admin/product-groups/shares/${seg(shareId)}${query({ groupKey })}`,
        isRevoked,
      ),
    async listIncomingShares() {
      const res = await call<{ readonly shares: readonly AdminProductGroupShare[] }>(
        "GET",
        "/v1/admin/product-groups/incoming-shares",
        listOf("shares", isShare),
      );
      return res.shares;
    },
    acceptIncomingShare: (shareId) =>
      call("POST", `/v1/admin/product-groups/incoming-shares/${seg(shareId)}/accept`, isShare),
    revokeIncomingShare: (shareId) =>
      call("DELETE", `/v1/admin/product-groups/incoming-shares/${seg(shareId)}`, isRevoked),
    async listFeedStatus() {
      const res = await call<{
        readonly channels: Readonly<Record<SyndicationChannel, AdminFeedChannelStatus>>;
      }>(
        "GET",
        "/v1/admin/feeds",
        shape<{ readonly channels: unknown }>({
          channels: shape<Result<"listFeedStatus">>({
            google_v2_4: isFeedStatus,
            meta_commerce: isFeedStatus,
            tiktok_shop: isFeedStatus,
            retail_syndication: isFeedStatus,
          }),
        }),
      );
      return res.channels;
    },
    async listSyndicationTargets() {
      const res = await call<{ readonly targets: readonly AdminSyndicationTarget[] }>(
        "GET",
        "/v1/admin/syndication/targets",
        listOf("targets", isSyndicationTarget),
      );
      return res.targets;
    },
    async upsertSyndicationTarget(input) {
      const res = await call<{ readonly target: AdminSyndicationTarget }>(
        "PUT",
        "/v1/admin/syndication/targets",
        isTargetEnvelope,
        input,
      );
      return res.target;
    },
    async disableSyndicationTarget(targetId, expectedUpdatedAt) {
      const res = await call<{ readonly target: AdminSyndicationTarget }>(
        "POST",
        `/v1/admin/syndication/targets/${seg(targetId)}/disable`,
        isTargetEnvelope,
        { expectedUpdatedAt },
      );
      return res.target;
    },
    async listSyndicationDeliveries(options = {}) {
      const res = await call<{ readonly deliveries: readonly AdminSyndicationDelivery[] }>(
        "GET",
        `/v1/admin/syndication/deliveries${query({
          targetId: options.targetId,
          status: options.status,
          limit: options.limit,
        })}`,
        listOf("deliveries", isSyndicationDelivery),
      );
      return res.deliveries;
    },
    enqueueSyndicationDelivery: (input) =>
      call(
        "POST",
        "/v1/admin/syndication/deliveries",
        shape<AdminSyndicationEnqueueResult>({
          deliveryId: isId,
          duplicate: isBoolean,
          reviewCount: isCount,
          payloadSha256: isId,
        }),
        input,
      ),
    dispatchSyndicationDeliveries: (options) =>
      call(
        "POST",
        "/v1/admin/syndication/deliveries/dispatch",
        shape<AdminSyndicationDispatchReport>({
          claimed: isCount,
          delivered: isCount,
          retried: isCount,
          deadLettered: isCount,
        }),
        options?.limit === undefined ? undefined : { limit: options.limit },
      ),
    getGsrEligibility: () =>
      call(
        "GET",
        "/v1/admin/syndication/gsr-eligibility",
        shape<AdminGsrEligibility>({
          eligible: isBoolean,
          reviewCount12m: isCount,
          averageRating: nullable(isNumber),
          issues: isStringArray,
        }),
      ),
    getSyndicationAnalytics: (days) =>
      call("GET", `/v1/admin/syndication/analytics${query({ days })}`, isSyndicationAnalytics),
    getShopIntake: () => call("GET", "/v1/admin/shop-app/intake", isShopIntake),
    syncShopApp: (input) =>
      call(
        "POST",
        "/v1/admin/shop-app/sync",
        shape<AdminShopAppSyncResult>({
          productId: isId,
          reviewCount: isCount,
          skipped: optional(oneOf(true)),
        }),
        input,
      ),
    ingestShopApp: (input) =>
      call(
        "POST",
        "/v1/admin/shop-app/ingest",
        shape<AdminShopAppIngestSummary>({
          imported: isCount,
          skippedTombstoned: isCount,
          skippedDuplicate: isCount,
          invalid: isCount,
        }),
        input,
      ),
    getConfigSchema: () =>
      call(
        "GET",
        "/v1/config/schema.json",
        shape<{ readonly $id: unknown; readonly type: unknown; readonly properties: unknown }>({
          $id: isId,
          type: oneOf("object"),
          properties: isRecord,
        }),
      ),
    getMcpManifest: () =>
      call(
        "GET",
        "/mcp/manifest",
        shape<AdminMcpManifest>({
          schema: oneOf("archway.mcp.v1"),
          server: shape<AdminMcpManifest["server"]>({
            name: isString,
            version: isString,
            configSchema: optional(isString),
          }),
          endpoints: recordOf(isString),
          resources: arrayOf(
            shape<AdminMcpManifest["resources"][number]>({
              uri: isString,
              name: isString,
              mimeType: isString,
            }),
          ),
          tools: arrayOf(
            shape<AdminMcpManifest["tools"][number]>({
              name: isId,
              description: isString,
              readOnly: isBoolean,
              approvalRequired: isBoolean,
              personOnly: isBoolean,
              inputSchema: isRecord,
            }),
          ),
        }),
      ),
    exportConfigV1: () =>
      call(
        "GET",
        "/v1/config/export",
        shape<AdminConfigExport>({
          revision: isId,
          content_sha256: isSha256Hex,
          config: isConfigDocument,
          redacted_sections: optional(arrayOf(isRedactedConfigSection)),
        }),
      ),
    validateConfigV1: (doc, options = {}) =>
      call(
        "POST",
        "/v1/config/validate",
        shape<AdminConfigValidation>({
          valid: isBoolean,
          adapted_from: isNullableString,
          issues: arrayOf(isConfigIssue),
          warnings: arrayOf(isConfigIssue),
          canonical: nullable(isConfigDocument),
          revision: isNullableString,
          content_sha256: nullable(isSha256Hex),
          specified_sections: arrayOf(isConfigSection),
        }),
        {
          config: doc,
          ...(options.overlay === undefined ? {} : { overlay: options.overlay }),
        },
      ),
    diffConfigV1: (doc, options = {}) =>
      call("POST", "/v1/config/diff", isConfigPlan, {
        config: doc,
        ...(options.overlay === undefined ? {} : { overlay: options.overlay }),
        ...(options.prune === undefined ? {} : { prune: options.prune }),
      }),
    applyConfigV1: (input) =>
      call(
        "POST",
        "/v1/config/apply",
        shape<AdminConfigApplyReceipt>({
          schema: isConfigSchema,
          schema_version: isConfigSchemaVersion,
          adapted_from: isNullableString,
          dry_run: isBoolean,
          applied: isBoolean,
          idempotent_replay: isBoolean,
          revision: isString,
          before_revision: isString,
          after_revision: isString,
          content_sha256: isSha256Hex,
          plan: isConfigPlan,
          config: isConfigDocument,
          rollback_snapshot: isConfigDocument,
        }),
        {
          config: input.config,
          ...(input.overlay === undefined ? {} : { overlay: input.overlay }),
          ...(input.dryRun === undefined ? {} : { dry_run: input.dryRun }),
          ...(input.prune === undefined ? {} : { prune: input.prune }),
          ...(input.authorizeDestructive === undefined
            ? {}
            : { authorize_destructive: input.authorizeDestructive }),
          ...(input.expectedRevision === undefined
            ? {}
            : { expected_revision: input.expectedRevision }),
          ...(input.planHash === undefined ? {} : { plan_hash: input.planHash }),
          ...(input.idempotencyKey === undefined ? {} : { idempotency_key: input.idempotencyKey }),
        },
      ),
    decideReview: (reviewId, input) =>
      call("POST", `/v1/admin/moderation/items/${seg(reviewId)}/decide`, isDecisionRecord, input),
    bulkDecide: async (input) =>
      sameBulkReviews(
        input,
        await call<AdminBulkDecideResult>(
          "POST",
          "/v1/admin/moderation/bulk-decide",
          isBulkResult,
          input,
        ),
      ),
    moderateReviewMedia: (reviewId, mediaId, action) =>
      call(
        "POST",
        `/v1/admin/moderation/items/${seg(reviewId)}/media/${seg(mediaId)}/decide`,
        isMedia,
        { action },
      ),
    getModerationMediaPreviewUrl: (reviewId, mediaId) =>
      `${base}/v1/admin/moderation/items/${seg(reviewId)}/media/${seg(mediaId)}`,
    async fetchModerationMediaPreview(reviewId, mediaId, options = {}) {
      const path = `/v1/admin/moderation/items/${seg(reviewId)}/media/${seg(mediaId)}`;
      const extra = config.getHeaders ? await config.getHeaders() : {};
      const res = await doFetch(`${base}${path}`, {
        method: "GET",
        headers: extra,
        redirect: "error",
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!res.ok) {
        let code = "http_error";
        let detail: unknown;
        try {
          const parsed: unknown = await res.json();
          if (isRecord(parsed) && typeof parsed.error === "string") {
            code = parsed.error;
            detail = parsed.detail;
          }
        } catch {
          // Non-JSON error body
        }
        throw new ReviewsAdminApiError(
          res.status,
          code,
          `Archway Reviews admin API GET ${path} responded ${res.status} (${code})`,
          detail,
        );
      }
      return {
        contentType: res.headers.get("content-type") ?? "application/octet-stream",
        bytes: new Uint8Array(await res.arrayBuffer()),
      };
    },
    postReply: (reviewId, input) =>
      call("POST", `/v1/admin/reviews/${seg(reviewId)}/replies`, isReply, input),
    editReply: patchReply,
    showReply: (reviewId, replyId) => patchReply(reviewId, replyId, { shownOnSite: true }),
    getFitEvidence: (productId, variantId, language = "en") =>
      call(
        "GET",
        `/v1/admin/ai/products/${seg(productId)}/fit-evidence${query({ variantId, language: language === "en" ? undefined : language })}`,
        (value) => isFitEvidence(value, language),
      ),
    listQaQueue: (options) =>
      call("GET", `/v1/admin/qa/questions${query(options)}`, arrayOf(isListedQuestion)),
    moderateQuestion: (questionId, state) =>
      call("POST", `/v1/admin/qa/questions/${seg(questionId)}/moderate`, isQuestion, { state }),
    answerQuestion: (questionId, input) =>
      call(
        "POST",
        `/v1/admin/qa/questions/${seg(questionId)}/answers`,
        shape<AdminQaAnswer>({
          id: isId,
          authorKind: isAnswerAuthorKind,
          authorDisplayName: isNullableString,
          body: isString,
          createdAt: isDate,
        }),
        input,
      ),
    updateQaAnswer: (answerId, patch) =>
      call(
        "PATCH",
        `/v1/admin/qa/answers/${seg(answerId)}`,
        (value) => isListedAnswer(value) && sameId((value as AdminQaListedAnswer).id, answerId),
        patch,
      ),
    setReviewAttributes: (reviewId, attributes) =>
      call("PUT", `/v1/admin/reviews/${seg(reviewId)}/attributes`, arrayOf(isAttribute), {
        attributes,
      }),
    generateAiSummary: (productId, options) =>
      call(
        "POST",
        "/v1/admin/ai/summary",
        shape<AdminAiSummary>({
          summaryText: isString,
          positiveThemes: isStringArray,
          criticalThemes: isStringArray,
          modelId: isString,
          productId: isId,
          sourceReviewCount: isCount,
          minRatingSeen: isRating,
          maxRatingSeen: isRating,
          inputHash: isString,
          generatedAt: isDate,
        }),
        { productId, ...(options?.force === undefined ? {} : { force: options.force }) },
      ),
    draftAiReply: (reviewId, expectedSource) =>
      call(
        "POST",
        `/v1/admin/ai/reviews/${seg(reviewId)}/draft-reply`,
        shape<AdminAiReplyDraft>({
          draftBody: isId,
          lint: shape<ReplyLintResult>({
            clean: isBoolean,
            hits: arrayOf(
              shape<ReplyLintResult["hits"][number]>({ rule: isReplyLintRule, match: isString }),
            ),
          }),
          requiresHumanApproval: oneOf(true),
        }),
        expectedSource === undefined ? undefined : { expectedSource },
      ),
    translateReview: (reviewId, targetLang) =>
      call(
        "POST",
        `/v1/admin/ai/reviews/${seg(reviewId)}/translate`,
        anyOf(
          shape<Extract<AdminTranslateReviewResult, { status: "translated" }>>({
            reviewId: isId,
            targetLang: oneOf(...SUPPORTED_LOCALES),
            status: oneOf("translated"),
            cached: isBoolean,
            translation: shape<AdminReviewTranslation>({
              revision: isCount,
              isTranslated: oneOf(true),
              translatedFrom: isId,
              translatedTo: isId,
              title: isNullableString,
              body: isString,
              provider: isString,
              createdAt: isDate,
            }),
          }),
          shape<Extract<AdminTranslateReviewResult, { status: "same_language" }>>({
            reviewId: isId,
            targetLang: oneOf(...SUPPORTED_LOCALES),
            status: oneOf("same_language"),
            sourceLang: isId,
          }),
        ),
        { targetLang },
      ),
    getIncentiveProgram: () => call("GET", "/v1/admin/incentives/program", isIncentiveProgram),
    updateIncentiveProgram: (program) =>
      call("PUT", "/v1/admin/incentives/program", isIncentiveProgram, program),
    async listIncentiveIssuances(options) {
      const res = await call<{ readonly issuances: readonly AdminIncentiveIssuance[] }>(
        "GET",
        `/v1/admin/incentives/issuances${query(options)}`,
        listOf("issuances", isListedIssuance),
      );
      return res.issuances;
    },
    async listSamplingCampaigns() {
      const res = await call<{ readonly campaigns: readonly AdminSamplingCampaign[] }>(
        "GET",
        "/v1/admin/sampling/campaigns",
        listOf("campaigns", isSamplingCampaign),
      );
      return res.campaigns;
    },
    getSamplingCampaign: (campaignId) =>
      call("GET", `/v1/admin/sampling/campaigns/${seg(campaignId)}`, isSamplingCampaign),
    createSamplingCampaign: (input) =>
      call("POST", "/v1/admin/sampling/campaigns", isSamplingCampaign, input),
    transitionSamplingCampaign: (campaignId, action) =>
      call(
        "POST",
        `/v1/admin/sampling/campaigns/${seg(campaignId)}/${seg(action)}`,
        isSamplingCampaign,
      ),
    async listSamplingRecipients(campaignId, options) {
      const res = await call<{ readonly recipients: readonly AdminSamplingRecipient[] }>(
        "GET",
        `/v1/admin/sampling/campaigns/${seg(campaignId)}/recipients${query(options)}`,
        listOf("recipients", isSamplingRecipient),
      );
      return res.recipients;
    },
    enrollSamplingRecipients: (campaignId, recipients) =>
      call(
        "POST",
        `/v1/admin/sampling/campaigns/${seg(campaignId)}/recipients`,
        shape<AdminSamplingEnrollResult>({
          enrolled: isCount,
          duplicates: isCount,
          duplicatesInBatch: isCount,
        }),
        { recipients },
      ),
    markSamplingShipped: (campaignId, input) =>
      call(
        "POST",
        `/v1/admin/sampling/campaigns/${seg(campaignId)}/recipients/ship`,
        shape<Result<"markSamplingShipped">>({ shipped: isCount, skipped: isCount }),
        input,
      ),
    async optOutSamplingRecipient(campaignId, recipientId) {
      await call(
        "POST",
        `/v1/admin/sampling/campaigns/${seg(campaignId)}/recipients/${seg(recipientId)}/opt-out`,
        shape<{ readonly ok: true }>({ ok: oneOf(true) }),
      );
    },
    async listOutboundWebhooks() {
      const res = await call<{ readonly endpoints: readonly AdminOutboundWebhookEndpoint[] }>(
        "GET",
        "/v1/admin/outbound-webhooks",
        listOf("endpoints", isWebhookEndpoint),
      );
      return res.endpoints;
    },
    createOutboundWebhook: (input) =>
      call(
        "POST",
        "/v1/admin/outbound-webhooks",
        shape<Result<"createOutboundWebhook">>({
          endpoint: isWebhookEndpoint,
          signingSecret: isId,
        }),
        input,
      ),
    deleteOutboundWebhook: (endpointId) =>
      call(
        "DELETE",
        `/v1/admin/outbound-webhooks/${seg(endpointId)}`,
        shape<Result<"deleteOutboundWebhook">>({ deleted: oneOf(true) }),
        undefined,
        { allowNoContent: true },
      ),
    async listCustomQuestions() {
      const res = await call<{ readonly questions: readonly CustomQuestion[] }>(
        "GET",
        "/v1/admin/custom-questions",
        listOf("questions", isCustomQuestion),
      );
      return res.questions;
    },
    createCustomQuestion: (input) =>
      call("POST", "/v1/admin/custom-questions", isCustomQuestion, input),
    updateCustomQuestion: (questionId, patch) =>
      call("PATCH", `/v1/admin/custom-questions/${seg(questionId)}`, isCustomQuestion, patch),
    deleteCustomQuestion: (questionId) =>
      call(
        "DELETE",
        `/v1/admin/custom-questions/${seg(questionId)}`,
        shape<Result<"deleteCustomQuestion">>({ deleted: oneOf(true), id: isId }),
      ),
    async listIntegrations() {
      const res = await call<{ readonly connectors: readonly AdminIntegrationConnector[] }>(
        "GET",
        "/v1/admin/integrations",
        listOf("connectors", isIntegrationConnector),
      );
      return res.connectors;
    },
    async saveIntegration(kind, input) {
      const res = await call<{ readonly connector: AdminIntegrationConnector }>(
        "PUT",
        `/v1/admin/integrations/${seg(kind)}`,
        shape<{ readonly connector: unknown }>({ connector: isIntegrationConnector }),
        input,
      );
      return res.connector;
    },
    deleteIntegration: (kind) =>
      call(
        "DELETE",
        `/v1/admin/integrations/${seg(kind)}`,
        shape<Result<"deleteIntegration">>({ deleted: oneOf(true) }),
        undefined,
        { allowNoContent: true },
      ),
    testIntegration: (kind) =>
      call(
        "POST",
        `/v1/admin/integrations/${seg(kind)}/test`,
        shape<AdminIntegrationTestResult>({
          ok: isBoolean,
          statusCode: nullable(isCount),
          error: isNullableString,
          shadow: isBoolean,
        }),
      ),
    async listIntegrationDeliveries(options = {}) {
      const res = await call<{ readonly deliveries: readonly AdminIntegrationDelivery[] }>(
        "GET",
        `/v1/admin/integrations/deliveries${query({ kind: options.kind, limit: options.limit })}`,
        listOf("deliveries", isIntegrationDelivery),
      );
      return res.deliveries;
    },
    async listFlowActionRuns(options = {}) {
      const res = await call<{ readonly runs: readonly AdminFlowActionRun[] }>(
        "GET",
        `/v1/admin/integrations/flow-action-runs${query({ limit: options.limit })}`,
        listOf("runs", isFlowActionRun),
      );
      return res.runs;
    },
    async listFlowDeliveries(options = {}) {
      const res = await call<{ readonly deliveries: readonly AdminFlowDelivery[] }>(
        "GET",
        `/v1/admin/integrations/flow-deliveries${query({ limit: options.limit, status: options.status })}`,
        listOf("deliveries", isFlowDelivery),
      );
      return res.deliveries;
    },
    replayFlowDelivery: (id) =>
      call(
        "POST",
        `/v1/admin/integrations/flow-deliveries/${seg(id)}/replay`,
        (value) =>
          hasFields(value, { ok: oneOf(true), id: isId, status: isFlowDeliveryStatus }) &&
          sameId((value as { readonly id: string }).id, id),
      ),
    async getBillingSubscription() {
      const { billingMode, subscription, entitlements } = await call<AdminBillingSnapshot>(
        "GET",
        "/v1/admin/billing/subscription",
        isBillingSnapshot,
      );
      return {
        ...(billingMode === undefined ? {} : { billingMode }),
        subscription: {
          ...subscription,
          status: isSubscriptionStatus(subscription.status) ? subscription.status : "unknown",
        },
        entitlements: {
          ...entitlements,
          status: isSubscriptionStatus(entitlements.status) ? entitlements.status : "unknown",
        },
      };
    },
    createBillingSubscription: (input) =>
      call(
        "POST",
        "/v1/admin/billing/subscribe",
        shape<Result<"createBillingSubscription">>({
          confirmationUrl: isId,
          subscription: subscriptionShape(isSubscriptionStatus),
        }),
        input,
      ),
    getRequestHealth: () =>
      call(
        "GET",
        "/v1/admin/requests/health",
        shape<RequestHealthSnapshot>({
          byState: recordOf(isCount),
          byExitReason: recordOf(isCount),
        }),
      ),
    previewRequestEmail: (input) =>
      call(
        "POST",
        "/v1/admin/requests/email-preview",
        shape<RequestEmailPreview>({ subject: isString, html: isString, text: isString }),
        input,
      ),
    sendTestRequestEmail: (input) =>
      call(
        "POST",
        "/v1/admin/requests/test-send",
        shape<RequestEmailTestSendResult>({
          sent: isBoolean,
          status: isString,
          provider: isString,
          subject: isString,
          suppressReason: optional(isString),
        }),
        input,
      ),
    getStoreQrCode: () => call("GET", "/v1/admin/qr/store", isQrCode),
    getProductQrCode: (productId, path) =>
      call("GET", `/v1/admin/qr/products/${seg(productId)}${query({ path })}`, isQrCode),
    async listExperiments() {
      const res = await call<{ readonly experiments: readonly CheckoutCroExperimentConfig[] }>(
        "GET",
        "/v1/admin/experiments",
        (value) => isRecord(value) && isCheckoutExperimentList(value.experiments),
      );
      return res.experiments;
    },
    getExperimentLift: (experimentId) =>
      call("GET", `/v1/admin/experiments/${seg(experimentId)}/report`, isLiftReport),
    // Matches src/api/checkout-blocks.ts: POST /v1/admin/experiments/rollup.
    refreshExperimentRollups: () =>
      call(
        "POST",
        "/v1/admin/experiments/rollup",
        shape<Result<"refreshExperimentRollups">>({ upsertedRows: isCount }),
      ),
    getAttributionSummary: (options = {}) =>
      call(
        "GET",
        `/v1/admin/attribution/summary${query({ days: options.days })}`,
        isAttributionSummary,
      ),
    getReplyTemplates: () => call("GET", "/v1/admin/reply-templates", isStoredReplyTemplates),
    setReplyTemplates: (input) =>
      call("POST", "/v1/admin/reply-templates", isReplyTemplates, input),
    getReviewViews: () => call("GET", "/v1/admin/review-views", isReviewWorkspace),
    setReviewViews: (input) => call("POST", "/v1/admin/review-views", isReviewWorkspace, input),
    previewImport: (input) => call("POST", "/v1/admin/imports/preview", isPreview, input),
    runImport: (input) => call("POST", "/v1/admin/imports", isImportReport, input),
    copyImportPictures: (input) =>
      call("POST", "/v1/admin/imports/pictures", isImportPicturesReport, input),
    async listImports(options) {
      const path = `/v1/admin/imports${query({ fileId: options?.fileId })}`;
      const res = await call<{ readonly imports: readonly AdminImportHistoryEntry[] }>(
        "GET",
        path,
        listOf("imports", isImportHistoryEntry),
      );
      return res.imports;
    },
    async listProductGroups() {
      const res = await call<{ readonly groups: readonly ProductGroup[] }>(
        "GET",
        "/v1/admin/product-groups",
        listOf("groups", isProductGroup),
      );
      return res.groups;
    },
    upsertProductGroup: (input) => call("POST", "/v1/admin/product-groups", isProductGroup, input),
    rotateFeedToken: (channel) =>
      call(
        "POST",
        `/v1/admin/feeds/${seg(channel)}/rotate`,
        shape<FeedTokenRotation>({
          channel: isSyndicationChannelValue,
          token: isId,
          path: optional(isString),
        }),
      ),
    exportProfile: () =>
      call(
        "GET",
        "/v1/admin/profile",
        shape<ProfileExport>({ tenantId: isId, version: isVersion, profile: isProfile }),
      ),
    // Matches src/api/admin-profile.ts: POST /v1/admin/profile/diff with `{ proposal }`.
    planProfile: (profile) =>
      call(
        "POST",
        "/v1/admin/profile/diff",
        shape<ProfilePlan>({
          tenantId: isId,
          baseVersion: isVersion,
          planHash: isId,
          changes: arrayOf(
            shape<ProfilePlan["changes"][number]>({
              path: isString,
              op: isProfileChangeOp,
              before: isUnknown,
              after: isUnknown,
            }),
          ),
          desired: isProfile,
        }),
        { proposal: profile },
      ),
    applyProfile: (input) =>
      call(
        "POST",
        "/v1/admin/profile/apply",
        shape<ProfileApplyResult>({ version: isVersion, changed: isBoolean }),
        {
          proposal: input.profile,
          expectedVersion: input.expectedVersion,
          planHash: input.planHash,
        },
      ),
    async listDataRequestExports(options = {}) {
      const page = await call<{
        readonly exports: readonly AdminDataRequestExportSummary[];
        readonly nextCursor?: string | null;
      }>(
        "GET",
        `/v1/admin/privacy/data-requests${query({ limit: options.limit, cursor: options.cursor })}`,
        (value) =>
          listOf("exports", isDataRequestExportSummary)(value) &&
          optional(isNullableString)((value as { nextCursor?: unknown }).nextCursor),
      );
      return {
        exports: page.exports.map((item) => ({
          id: item.id,
          shopifyDataRequestId: item.shopifyDataRequestId ?? null,
          reviewCount: item.reviewCount,
          questionCount: item.questionCount,
          samplingCount: item.samplingCount,
          createdAt: item.createdAt,
          expiresAt: item.expiresAt,
        })),
        nextCursor: page.nextCursor || null,
      };
    },
    getDataRequestExport: (exportId) =>
      call(
        "GET",
        `/v1/admin/privacy/data-requests/${seg(exportId)}`,
        (text) => {
          try {
            return isRecord(JSON.parse(text as string));
          } catch {
            return false;
          }
        },
        undefined,
        { text: { accept: "application/json" } },
      ),
    runOrderBackfill: (input) =>
      call(
        "POST",
        "/v1/admin/orders/backfill",
        shape<OrderBackfillResult>({
          ordersScanned: isCount,
          ordersStored: isCount,
          requestsScheduled: isCount,
          nextCursor: isNullableString,
          windowTruncated: optional(isBoolean),
          truncatedOrders: optional(isCount),
        }),
        {
          mode: input.mode,
          ...(input.mode === "schedule_requests" && input.lookbackDays !== undefined
            ? { lookbackDays: input.lookbackDays }
            : {}),
          ...(input.cursor ? { cursor: input.cursor } : {}),
          ...(input.maxOrders === undefined ? {} : { maxOrders: input.maxOrders }),
        },
      ),
    reconnectHost: () =>
      call(
        "POST",
        "/v1/admin/setup/reconnect",
        shape<HostReconnectResult>({ ok: oneOf(true), setup: isAdminSetupStatus }),
        {},
      ),
    activateCutover: (input) =>
      call(
        "POST",
        "/v1/admin/setup/activate-cutover",
        shape<CutoverResult>({
          ok: oneOf(true),
          metafieldSyncEnabled: isBoolean,
          requestsEnabled: isBoolean,
          productsQueued: isCount,
        }),
        input,
      ),
    listRemoderation: (page = {}) => {
      const params = new URLSearchParams({
        limit: String(page.limit ?? 50),
        offset: String(page.offset ?? 0),
      });
      return call(
        "GET",
        `/v1/admin/remoderation?${params}`,
        shape<RemoderationPage>({ items: arrayOf(isRemoderationItem), totalOpen: isCount }),
      );
    },
    resolveRemoderation: (id, resolution, options = {}) =>
      call(
        "POST",
        `/v1/admin/remoderation/${seg(id)}/resolve`,
        (value) =>
          hasFields(value, {
            ok: oneOf(true),
            id: isId,
            reviewId: isId,
            resolution: isRemoderationResolution,
            reviewState: isString,
          }) && sameId((value as { readonly id: string }).id, id),
        {
          resolution,
          ...(options.expectedReviewRevision != null
            ? { expectedReviewRevision: options.expectedReviewRevision }
            : {}),
        },
      ),
    bulkResolveRemoderation: (ids, resolution, options = {}) =>
      call(
        "POST",
        "/v1/admin/remoderation/bulk-resolve",
        shape<RemoderationBulkResult>({ ok: oneOf(true), resolved: isCount }),
        {
          ids,
          resolution,
          ...(options.expectedReviewRevisions
            ? { expectedReviewRevisions: options.expectedReviewRevisions }
            : {}),
        },
      ),
    saveSmsCredentials: (input) =>
      call("PUT", "/v1/admin/sms/credentials", isRecord, input, { allowNoContent: true }),
  };
}

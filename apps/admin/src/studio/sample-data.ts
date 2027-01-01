import { PLAN_CATALOG, resolveEntitlements, isPlanTier } from "../../../../src/domain/billing.ts";
import {
  analyticsWindow,
  type AnalyticsRange,
  type ReviewAnalytics,
} from "../../../../src/domain/analytics.ts";
import type { ConfigValidationIssue } from "../../../../src/domain/config-v1.ts";
import type { SmsSettingsConfigV1, WidgetThemeConfigV1 } from "../../../../src/domain/config-v1.ts";
import { parseSmsSettings } from "../../../../src/domain/sms-settings.ts";
import { parseWidgetTheme } from "../../../../src/domain/widget-theme.ts";
import type {
  ConfigDiffOperation,
  ConfigDiffRisk,
  EcosystemIntegrationConfigV1,
  EmailTemplateConfigV1,
  IncentiveProgramConfigV1,
  OutboundWebhookConfigV1,
  ProductReviewGroupConfigV1,
  ProductReviewGroupMemberConfigV1,
  RetailSyndicationTargetConfigV1,
  ReviewsConfigDiffPlan,
  ReviewsConfigDocumentV1,
  ReviewsConfigResourceSection,
  ReviewsConfigResourcesV1,
  ReviewsConfigValidationResult,
} from "../../../../src/domain/config-v1.ts";
import { trimTrailingSlashes } from "../../../../src/domain/base-url.ts";
import type { ReplySource } from "../../../../src/domain/reply-source.ts";
import { isUuid, sameId } from "../../../../src/domain/uuid.ts";
import {
  isCheckoutBlockSlot,
  isCheckoutBlockSpec,
  isCheckoutCroConfig,
  isCheckoutExperiment,
  isCheckoutExperimentList,
  MAX_STATIC_CHECKOUT_BLOCKS,
} from "../../../../src/domain/checkout-cro-spec.ts";
import {
  DEPLOYMENT_SLUG_PATTERN,
  ENV_SLOT_PATTERN,
  findSecretQueryParam,
  RESOURCE_KEY_PATTERN,
  SECRET_REF_PATTERN,
  SHA256_HEX_PATTERN,
  parseExpectedRevisionValue,
  parseIdempotencyKeyValue,
  parsePlanHashValue,
  validateProfilePlainText,
} from "../../../../src/domain/config-preconditions.ts";
import { ReviewError } from "../../../../src/domain/errors.ts";
import type { CheckoutLiftReport, VariantLiftMetrics } from "../../../../src/domain/cro-stats.ts";
import { type DecisionCommand, parseDecisionCommand } from "../../../../src/domain/decision.ts";
import {
  type EmailTemplateConfig,
  previewCollectPath,
  parseEmailTemplate,
  previewEmailStep,
  renderReviewRequestEmail,
  SAMPLE_EMAIL_ITEMS,
} from "../../../../src/domain/email-template.ts";
import {
  DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
  validateIncentiveProgramInput,
} from "../../../../src/domain/incentive-program.ts";
import {
  assertConfigDocumentWithinLimits,
  assertSafeJsonStructure,
  MAX_JSON_DEPTH,
} from "../../../../src/domain/json-structure.ts";
import {
  MAX_WEBHOOK_ENDPOINTS_PER_TENANT,
  type OutboundWebhookTopic,
  validateOutboundWebhookInput,
} from "../../../../src/domain/outbound-webhook-input.ts";
import {
  DEFAULT_PUBLISH_POLICY,
  findForbiddenSignals,
  type PublishPolicyConfig,
} from "../../../../src/domain/policy.ts";
import { renderQrSvg } from "../../../../src/domain/qr.ts";
import {
  isStorefrontPath,
  QR_TITLE,
  qrFilename,
  qrTargetUrl,
  type QrSubject,
  storefrontRoot,
} from "../../../../src/domain/qr-link.ts";
import { validateSyndicationTargetInput } from "../../../../src/domain/retail-syndication-input.ts";
import { validateReviewAttributes } from "../../../../src/domain/review-attributes.ts";
import {
  parseCustomQuestionCreate,
  parseCustomQuestionPatch,
  questionLimitReason,
} from "../../../../src/domain/custom-questions.ts";
import { isSafeKey } from "../../../../src/domain/safe-key.ts";
import { validateHttpsMediaUrl } from "../../../../src/domain/ssrf.ts";
import {
  type ProductGroup,
  type ProductGroupMemberRole,
  type ProductGroupScope,
  type ProductGroupShare,
  parseProductGroupConfigMembers,
  parseProductGroupInput,
  parseProductGroupMemberInput,
} from "../../../../src/domain/product-groups.ts";
import type { PublicationState } from "../../../../src/domain/publication.ts";
import {
  checkEvidence,
  type Evidence,
  MIN_NOTE_CHARS,
  REASON_INFO,
  REJECTION_REASONS,
  type RejectionReason,
} from "../../../../src/domain/reasons.ts";
import { lintMerchantReply } from "../../../../src/domain/reply-lint.ts";
import type {
  CheckoutCroConfig,
  CheckoutCroExperimentConfig,
  HostBindingConfig,
  ProfileChange,
  ProfileExport,
  ProfilePlan,
  RequestPolicyConfig,
  ReviewsProfileV1,
  WidgetsConfig,
} from "../../../../src/domain/reviews-profile.ts";
import {
  FLAG_CHECKS,
  type FlagCheck,
  type FlagStatus,
  type ScreeningState,
} from "../../../../src/domain/screening.ts";
import { parseStrictIsoTimestamp } from "../../../../src/domain/strict-iso-timestamp.ts";
import type { SyndicationChannel } from "../../../../src/domain/syndication-feed.ts";
import type {
  BlindRevisionView,
  FlagView,
  MediaModerationAction,
  ModerationItem,
  ModerationMediaView,
} from "../../../../src/domain/views.ts";
import { isLocale, type Locale, SUPPORTED_LOCALES } from "../../../../src/domain/locales.ts";
import {
  campaignMetrics,
  campaignTransition,
  isCampaignAction,
  validateCampaignInput,
  validateRecipientBatch,
  type SamplingValidationError,
} from "../../../../src/domain/sampling.ts";
import type { ImportHistoryEntry, ImportReport } from "../../../../src/service/importers.ts";
import type { AdminSamplingCampaign, AdminSamplingRecipient } from "../client.ts";
import { IMPORT_SOURCE } from "./views/importing/vendors.ts";
import {
  ADMIN_IMPORT_FORMATS,
  type AdminAffiliation,
  type AdminAiReplyDraft,
  type AdminAiSummary,
  type AdminAttributionSummary,
  type AdminAuditEntry,
  type AdminBillingSnapshot,
  type AdminBulkDecideInput,
  type AdminBulkDecideResult,
  type AdminBillingSubscription,
  type AdminConfigApplyInput,
  type AdminConfigApplyReceipt,
  type AdminConfigDocumentOptions,
  type AdminConfigExport,
  type AdminConfigJsonSchema,
  type AdminDecidedReview,
  type AdminDecidedReviewListOptions,
  type AdminDecidedReviewPage,
  type AdminProduct,
  type AdminDecidedState,
  type AdminFeedChannelStatus,
  type AdminFlowActionRun,
  type AdminFlowDelivery,
  type AdminGsrEligibility,
  type AdminSyndicationAnalytics,
  type AdminImportFormat,
  type AdminIncentiveIssuance,
  type AdminIncentiveProgram,
  type AdminIncentiveProgramInput,
  type AdminIntegrationConnector,
  type AdminIntegrationDelivery,
  type AdminMcpManifest,
  type AdminModerationAlert,
  type AdminOutboundWebhookDelivery,
  type AdminOutboundWebhookEndpoint,
  type AdminProductGroupShare,
  type AdminQrCode,
  type AdminQaAnswer,
  type AdminQaListedAnswer,
  type AdminQaQuestion,
  type AdminReply,
  type AdminReviewAttribute,
  type AdminReviewReplyPage,
  type AdminSetupStatus,
  type AdminShopIntake,
  type AdminSyndicationDelivery,
  type AdminSyndicationTarget,
  type AdminSyndicationTargetInput,
  type CustomQuestion,
  type CustomQuestionInput,
  type CustomQuestionPatch,
  type AdminTranslateReviewResult,
  type FeedTokenRotation,
  type ProfileApplyResult,
  type ReplyResult,
  type RequestEmailPreview,
  type RequestEmailPreviewInput,
  type RequestEmailTestSendInput,
  type ManualReviewRequestInput,
  type AdminDataRequestExportPage,
  type AdminDataRequestExportSummary,
  type OrderBackfillInput,
  type OrderBackfillResult,
  REMODERATION_RESOLUTIONS,
  type RemoderationItem,
  type RemoderationResolution,
  type ManualReviewRequestResult,
  type RequestEmailTestSendResult,
  type RequestHealthSnapshot,
  type ReviewsAdminClient,
  ReviewsAdminApiError,
  type UpsertProductGroupInput,
} from "../client.ts";
import {
  INTEGRATION_KINDS,
  INTEGRATION_SETTINGS_V1_KEYS,
  validateIntegrationSettings,
  type IntegrationKind,
} from "../integrations.ts";

export const SAMPLE_TENANT_ID = "5a3f0c1e-7b2d-4c8a-9e61-0f1e1d5a4b77";
export const SAMPLE_PRODUCTS: readonly { readonly id: string; readonly title: string }[] = [
  { id: "sku-pour-over-kettle", title: "Pour-over kettle" },
  { id: "sku-ceramic-mug-12oz", title: "Ceramic mug, 12 oz" },
  { id: "sku-walnut-tray", title: "Walnut serving tray" },
];

const KETTLE = "sku-pour-over-kettle";
const MUG = "sku-ceramic-mug-12oz";
const TRAY = "sku-walnut-tray";
const SHOP_DOMAIN = "fieldworkgoods.myshopify.com";
const STOREFRONT_URL = "https://fieldworkgoods.example.com";
const SAMPLE_PUBLIC_KEY = "pk_sample_fieldwork";
const SAMPLE_MAIL_PROVIDER = "resend";
const NORTHWIND_TENANT_ID = "9d2b6e14-3a58-4f07-b1c9-6e0a7d3c2f18";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const PROFILE_SCHEMA = "archway.reviews.profile.v1" as const;
const CONFIG_SCHEMA = "archway.reviews.config.v1" as const;

type Rec = Readonly<Record<string, unknown>>;
type DecidedItem = AdminDecidedReviewPage["items"][number];
type DecisionRecord = AdminDecidedReview["decision"];
type StoredReply = AdminReviewReplyPage["items"][number];
type StoredAttribute = DecidedItem["attributes"][number];

export interface SampleReviewsAdminClientOptions {
  readonly now?: () => Date;
  readonly latencyMs?: number;
  /** Simulates a provider response only for a newly saved email, never a replay. */
  readonly replyEmailStatus?: () => "accepted" | "unconfirmed";
}

function fail(status: number, code: string, detail?: unknown): never {
  throw new ReviewsAdminApiError(status, code, `Sample data refused the request (${code})`, detail);
}

function refuseInvalid<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof ReviewError && error.code === "invalid_command") {
      return fail(400, "invalid_command", error.detail);
    }
    throw error;
  }
}

function parseExpectedUpdatedAt(raw: string): Date {
  return (
    parseStrictIsoTimestamp(raw) ?? fail(400, "invalid_command", { field: "expectedUpdatedAt" })
  );
}

function advancedUpdatedAt(now: Date, previous: Date): Date {
  return new Date(Math.max(now.getTime(), previous.getTime() + 1));
}

function isRecord(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function out<T>(value: T): T {
  return structuredClone(value);
}

function randomHex(bytes: number): string {
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function digestHex(text: string): string {
  let hex = "";
  for (let seed = 1; seed <= 8; seed++) {
    let h = (0x811c9dc5 ^ Math.imul(seed, 0x9e3779b1)) >>> 0;
    for (let i = 0; i < text.length; i++) {
      h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
    }
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
    h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0;
    hex += ((h ^ (h >>> 15)) >>> 0).toString(16).padStart(8, "0");
  }
  return hex;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .toSorted();
    return `{${entries.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function readLimit(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) fail(400, "invalid_command");
  return value;
}

function readOffset(value: number | undefined): number {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0 || value > 10_000) fail(400, "invalid_command");
  return value;
}

function productName(productId: string | null): string | null {
  return SAMPLE_PRODUCTS.find((product) => product.id === productId)?.title ?? null;
}

function productTitle(productId: string | null): string {
  return productName(productId) ?? "this product";
}

function firstName(display: string | null): string {
  return display?.split(" ")[0] ?? "there";
}

interface Revision {
  readonly n: number;
  readonly title: string | null;
  readonly body: string;
  readonly submittedAt: Date;
  readonly screening: ScreeningState;
  readonly flags: readonly FlagView[];
}

interface DecidedRevision extends Revision {
  readonly rating: number;
}

interface ReviewRecord {
  readonly id: string;
  readonly productId: string;
  readonly authorDisplayName: string;
  readonly verifiedBuyer: boolean;
  affiliation: AdminAffiliation;
  readonly incentiveDisclosed: boolean;
  readonly submittedAt: Date;
  state: PublicationState;
  decided: DecidedRevision | null;
  pending: Revision | null;
  media: ModerationMediaView[];
  replies: StoredReply[];
  attributes: StoredAttribute[];
  decisions: DecisionRecord[];
  timeline: AdminAuditEntry[];
}

interface ProductGroupRecord {
  group: ProductGroup;
  roles: Map<string, ProductGroupMemberRole>;
}

interface QuestionRecord {
  question: AdminQaQuestion;
  answers: AdminQaListedAnswer[];
}

type SampleAlert = Omit<AdminModerationAlert, "active">;

import {
  emptyFollowUp,
  updatePendingEscalation,
  parsePendingEscalation,
  updateFollowUp,
  visibleFollowUp,
  type FollowUpRecord,
} from "../../../../src/domain/review-follow-up.ts";
interface State {
  followUps: Map<string, FollowUpRecord>;
  seq: number;
  reviews: Map<string, ReviewRecord>;
  /** FTC 16 CFR 465: a waiting review's rating stays here, out of every queue view, until a decision. */
  pendingRatings: Map<string, number>;
  commands: Map<string, { readonly fingerprint: string; readonly record: DecisionRecord }>;
  alerts: SampleAlert[];
  questions: Map<string, QuestionRecord>;
  profile: ReviewsProfileV1;
  readonly seededCheckoutCro: CheckoutCroConfig;
  profileVersion: number;
  syncedProducts: number;
  lastSyncedAt: Date | null;
  /** Open overlap conflicts from an earlier import. Rating-blind: no star rating is kept here. */
  remoderation: RemoderationItem[];
  program: AdminIncentiveProgram;
  issuances: AdminIncentiveIssuance[];
  webhooks: AdminOutboundWebhookEndpoint[];
  webhookDeliveries: AdminOutboundWebhookDelivery[];
  customQuestions: CustomQuestion[];
  /** The credential is kept as a flag only: the demo never holds a secret. */
  integrations: AdminIntegrationConnector[];
  integrationDeliveries: AdminIntegrationDelivery[];
  flowActionRuns: AdminFlowActionRun[];
  flowDeliveries: AdminFlowDelivery[];
  samplingCampaigns: AdminSamplingCampaign[];
  samplingRecipients: AdminSamplingRecipient[];
  imports: ImportHistoryEntry[];
  billing: AdminBillingSnapshot;
  groups: Map<string, ProductGroupRecord>;
  outgoingShares: AdminProductGroupShare[];
  incomingShares: AdminProductGroupShare[];
  feedRotatedAt: Map<SyndicationChannel, Date>;
  readonly shopIntake: AdminShopIntake;
  targets: AdminSyndicationTarget[];
  deliveries: AdminSyndicationDelivery[];
  summaries: Map<string, AdminAiSummary>;
  configReceipts: Map<
    string,
    { readonly fingerprint: string; readonly receipt: AdminConfigApplyReceipt }
  >;
}

interface Ctx {
  readonly state: State;
  readonly now: () => Date;
  readonly replyEmailStatus: () => "accepted" | "unconfirmed";
}

function nextId(state: State, prefix: string): string {
  state.seq += 1;
  return `${prefix}-${state.seq}`;
}

const SAMPLE_ACTOR: DecisionRecord["actor"] = {
  kind: "person",
  id: "person-sample-owner",
  role: "owner",
  rule: null,
  policyVersion: null,
};

interface FlagSpec {
  readonly check: FlagCheck;
  readonly span: string | null;
  readonly status: FlagStatus;
}

interface EditSpec {
  readonly title: string;
  readonly body: string;
  readonly rating: number;
  readonly ageHours: number;
}

interface ReviewSpec {
  readonly id: string;
  readonly productId: string;
  readonly author: string;
  readonly rating: number;
  readonly title: string;
  readonly body: string;
  readonly ageHours: number;
  readonly outcome: "pending" | "published" | "rejected" | "unpublished";
  readonly verified?: boolean;
  readonly affiliation?: AdminAffiliation;
  readonly incentiveDisclosed?: boolean;
  readonly flags?: readonly FlagSpec[];
  readonly reason?: RejectionReason;
  readonly evidence?: Evidence | "first_flag";
  readonly media?: readonly ModerationMediaView[];
  readonly replies?: readonly Pick<StoredReply, "body" | "shownOnSite" | "emailed">[];
  readonly attributes?: readonly StoredAttribute[];
  readonly edit?: EditSpec;
}

const REVIEW_SPECS: readonly ReviewSpec[] = [
  {
    id: "rev-q-101",
    productId: KETTLE,
    author: "Dana R.",
    rating: 4,
    title: "Great for pour-over",
    body: "Heats fast and the gooseneck spout gives me real control over the pour. The lid fits a little loose, but I use it every morning.",
    ageHours: 60,
    outcome: "pending",
    verified: true,
  },
  {
    id: "rev-q-102",
    productId: MUG,
    author: "Marcus T.",
    rating: 2,
    title: "Lovely shape, small crack",
    body: "The mug arrived with a hairline crack near the handle. Reach me at 312-555-0147 and I can send photos.",
    ageHours: 96,
    outcome: "pending",
    verified: true,
    flags: [{ check: "personal_info", span: "312-555-0147", status: "open" }],
  },
  {
    id: "rev-q-103",
    productId: TRAY,
    author: "Wren A.",
    rating: 3,
    title: "Decent tray",
    body: "Nice grain, but check out https://cheap-trays.example.com/deal for a better price on similar ones.",
    ageHours: 264,
    outcome: "pending",
    flags: [{ check: "spam_links", span: "https://cheap-trays.example.com/deal", status: "open" }],
  },
  {
    id: "rev-q-104",
    productId: KETTLE,
    author: "Priya N.",
    rating: 5,
    title: "Exactly what I wanted",
    body: "Beautiful matte finish and it keeps water hot for ages. A photo of it on my counter is attached.",
    ageHours: 3,
    outcome: "pending",
    verified: true,
    media: [{ id: "media-104-1", kind: "image", status: "pending", width: 1200, height: 900 }],
  },
  {
    id: "rev-d-201",
    productId: KETTLE,
    author: "Hannah L.",
    rating: 5,
    title: "Worth every penny",
    body: "Boils quickly and the temperature dial is accurate. My pour-over improved right away.",
    ageHours: 900,
    outcome: "published",
    verified: true,
    incentiveDisclosed: true,
    replies: [
      {
        body: "Thank you, Hannah. We are glad the kettle fits your morning routine.",
        shownOnSite: true,
        emailed: false,
      },
    ],
    attributes: [
      {
        attributeKey: "ease_of_use",
        attributeLabel: "Ease of use",
        valueText: "Very easy",
        numericScale: 5,
      },
      { attributeKey: "value", attributeLabel: "Value", valueText: "Good value", numericScale: 4 },
    ],
  },
  {
    id: "rev-d-202",
    productId: KETTLE,
    author: "Owen B.",
    rating: 4,
    title: "Solid build",
    body: "Feels sturdy and the cord is a good length. I wish the lid had a locking latch.",
    ageHours: 700,
    outcome: "published",
    verified: true,
    media: [{ id: "media-202-1", kind: "image", status: "published", width: 1024, height: 768 }],
  },
  {
    id: "rev-d-203",
    productId: KETTLE,
    author: "Sofia M.",
    rating: 1,
    title: "Stopped heating after a month",
    body: "The base stopped heating after about a month of daily use. Support was slow to answer my first message.",
    ageHours: 500,
    outcome: "published",
    verified: true,
    replies: [
      {
        body: "We are sorry the base failed, Sofia. Our support team has your details and will follow up with a replacement.",
        shownOnSite: true,
        emailed: true,
      },
    ],
    attributes: [
      {
        attributeKey: "reliability",
        attributeLabel: "Reliability",
        valueText: "Poor",
        numericScale: 1,
      },
    ],
  },
  {
    id: "rev-d-204",
    productId: MUG,
    author: "Liam K.",
    rating: 5,
    title: "Our favorite mug",
    body: "Holds a generous amount of coffee and the glaze feels great. Full disclosure: I work at the shop.",
    ageHours: 650,
    outcome: "published",
    affiliation: "employee",
  },
  {
    id: "rev-d-205",
    productId: MUG,
    author: "Grace P.",
    rating: 3,
    title: "Nice but heavy",
    body: "Good looking mug, though it is heavier than I expected and the handle is a bit small for my hand.",
    ageHours: 400,
    outcome: "published",
    verified: true,
  },
  {
    id: "rev-d-206",
    productId: MUG,
    author: "Noah S.",
    rating: 4,
    title: "Gift that landed well",
    body: "Bought two as gifts and both people loved them. Colors match the photos.",
    ageHours: 300,
    outcome: "published",
    verified: true,
    incentiveDisclosed: true,
  },
  {
    id: "rev-d-207",
    productId: TRAY,
    author: "Chloe D.",
    rating: 2,
    title: "Pretty but scratches easily",
    body: "Looks great on the table, but it picked up scratches within a few weeks of normal use.",
    ageHours: 250,
    outcome: "published",
    verified: true,
    replies: [
      {
        body: "Thanks for the honest note, Chloe. A light re-oiling usually hides surface scratches, and we can send a care kit.",
        shownOnSite: true,
        emailed: true,
      },
    ],
  },
  {
    id: "rev-d-208",
    productId: TRAY,
    author: "Elena V.",
    rating: 5,
    title: "Beautiful tray",
    body: "Solid walnut with a lovely oil finish. Holds a full set of mugs without tipping.",
    ageHours: 960,
    outcome: "published",
    verified: true,
    edit: {
      title: "Finish wore off",
      body: "After two months of regular use the oil finish wore off near the handles and the tray needs re-oiling.",
      rating: 1,
      ageHours: 10,
    },
  },
  {
    id: "rev-d-209",
    productId: KETTLE,
    author: "Ethan W.",
    rating: 4,
    title: "Best prices anywhere",
    body: "Great kettle! Buy cheaper at https://cheap-deals.example.com/kettles today.",
    ageHours: 200,
    outcome: "rejected",
    flags: [
      { check: "spam_links", span: "https://cheap-deals.example.com/kettles", status: "upheld" },
    ],
    reason: "spam_or_advertising",
    evidence: "first_flag",
  },
  {
    id: "rev-d-210",
    productId: MUG,
    author: "Ava J.",
    rating: 1,
    title: "Handle snapped",
    body: "The handle snapped off in the first week. Email me at ava.j@example.com for the order details.",
    ageHours: 180,
    outcome: "rejected",
    verified: true,
    flags: [{ check: "personal_info", span: "ava.j@example.com", status: "upheld" }],
    reason: "personal_info",
    evidence: "first_flag",
  },
  {
    id: "rev-d-211",
    productId: TRAY,
    author: "Lucas H.",
    rating: 2,
    title: "Shipping was slow",
    body: "The tray itself is fine. My complaint is with my local carrier, who left the box in the rain for two days.",
    ageHours: 160,
    outcome: "unpublished",
    verified: true,
    reason: "unrelated",
    evidence: { kind: "span", quote: "my local carrier, who left the box in the rain" },
  },
  {
    id: "rev-d-212",
    productId: KETTLE,
    author: "Mia C.",
    rating: 5,
    title: "Perfect in every way",
    body: "Perfect product, perfect company, perfect everything. Five stars.",
    ageHours: 120,
    outcome: "unpublished",
    reason: "fake",
    evidence: {
      kind: "note",
      text: "Text matches a batch of near-identical submissions and says nothing about the product.",
    },
  },
];

function emptyState(now: Date): State {
  const profile = seedProfile();
  return {
    seq: 1000,
    reviews: new Map(),
    followUps: new Map(),
    pendingRatings: new Map(),
    commands: new Map(),
    alerts: [],
    questions: new Map(),
    profile,
    seededCheckoutCro: out(profile.checkoutCro),
    profileVersion: 3,
    syncedProducts: 0,
    lastSyncedAt: null,
    remoderation: sampleRemoderation(),
    program: {
      tenantId: SAMPLE_TENANT_ID,
      enabled: true,
      rewardType: "percentage_off",
      rewardValue: 10,
      currencyCode: null,
      minOrderCents: null,
      codePrefix: "FIELDWORK",
      expiresInDays: 30,
      requireMedia: false,
      disclosureText: "Eligible reviews can earn a thank-you coupon, whatever the rating.",
      updatedAt: new Date(now.getTime() - 20 * DAY_MS),
    },
    issuances: [],
    webhooks: [],
    webhookDeliveries: [],
    customQuestions: [],
    integrations: [],
    integrationDeliveries: [],
    flowActionRuns: [],
    flowDeliveries: [],
    samplingCampaigns: [],
    samplingRecipients: [],
    imports: [],
    billing: seedBilling(now),
    groups: new Map(),
    outgoingShares: [],
    incomingShares: [],
    feedRotatedAt: new Map([["google_v2_4", new Date(now.getTime() - 12 * DAY_MS)]]),
    shopIntake: seedShopIntake(now),
    targets: [],
    deliveries: [],
    summaries: new Map(),
    configReceipts: new Map(),
  };
}

function seedProfile(): ReviewsProfileV1 {
  return {
    schemaVersion: PROFILE_SCHEMA,
    host: {
      kind: "shopify",
      shopDomain: SHOP_DOMAIN,
      deployment: null,
      storefrontBaseUrl: STOREFRONT_URL,
      secretSlots: {
        hostClientSecretSlot: "SHOPIFY_CLIENT_SECRET",
        checkoutSigningSecretSlot: "CHECKOUT_SIGNING_SECRET",
        revalidateSecretSlot: "REVALIDATE_SECRET",
      },
    },
    publishPolicy: {
      checks: { profanity: true, personal_info: true, spam_links: true, duplicate: true },
      auto_publish_clean: false,
      decision_sla_hours: 48,
      deadline_days: 14,
    },
    requestPolicy: {
      enabled: true,
      delayBasis: "delivered",
      delayDays: 7,
      fallbackDays: 14,
      reminders: 1,
      reminderDelayDays: 7,
      dedupWindowDays: 30,
      maxProductsPerRequest: 5,
      consentMode: "subscribed_only",
      excludedProductIds: [],
      senderName: "Fieldwork Goods",
      senderDomain: "fieldworkgoods.example.com",
      postalAddress: "1200 Sample Avenue, Suite 4, Chicago, IL 60601",
      senderAdapter: "capture",
    },
    widgets: {
      defaultSort: "most_recent",
      pageSize: 10,
      showVerifiedBadge: true,
      showPhotos: true,
      richSnippetsProductJsonLd: true,
      richSnippetsStoreReviewsJsonLd: false,
      metafieldSyncEnabled: true,
    },
    checkoutCro: {
      blocks: [
        {
          id: "static-packed-with-care",
          slot: "after_order_summary",
          order: 1,
          enabled: true,
          block: {
            type: "callout_banner",
            tone: "info",
            title: "Packed with care",
            body: "Every order is wrapped and checked by hand before it ships.",
          },
        },
      ],
      experiments: [
        {
          experimentId: "exp-rating-banner",
          name: "Live rating banner above the pay button",
          slot: "before_pay_button",
          status: "concluded",
          winnerVariantKey: "rating_banner",
          variants: [
            {
              variantKey: "control",
              isHoldout: true,
              weight: 50,
              blocks: [{ id: "rb-control", order: 1, block: { type: "control_holdout" } }],
            },
            {
              variantKey: "rating_banner",
              weight: 50,
              blocks: [
                {
                  id: "rb-banner",
                  order: 1,
                  block: {
                    type: "rating_banner",
                    scoreMode: "live",
                    minReviewsToShow: 5,
                    countFormat: "exact",
                    maxStars: 5,
                    starStyle: "stars",
                    starColor: "#C8892B",
                    labelTemplate: "Rated {score} from {count} reviews",
                    backgroundColor: "#FAF7F2",
                  },
                },
              ],
            },
          ],
        },
        {
          experimentId: "exp-trust-grid",
          name: "Trust grid above the pay button",
          slot: "before_pay_button",
          status: "running",
          winnerVariantKey: null,
          variants: [
            {
              variantKey: "control",
              isHoldout: true,
              weight: 50,
              blocks: [{ id: "tg-control", order: 1, block: { type: "control_holdout" } }],
            },
            {
              variantKey: "trust_grid",
              weight: 50,
              blocks: [
                {
                  id: "tg-grid",
                  order: 1,
                  block: {
                    type: "trust_grid",
                    columns: 2,
                    items: [
                      {
                        icon: "shield-check",
                        title: "Secure checkout",
                        subtitle: "Encrypted payment",
                      },
                      {
                        icon: "truck",
                        title: "Ships in 2 days",
                        subtitle: "From our Chicago studio",
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

function seedShopIntake(now: Date): AdminShopIntake {
  const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  return {
    batches: [
      { status: "running", startedAt: minutesAgo(2), finishedAt: null, counts: null },
      {
        status: "completed",
        startedAt: minutesAgo(120),
        finishedAt: minutesAgo(119),
        counts: {
          created: 8,
          queuedForModeration: 8,
          merged: 2,
          tombstoneSkipped: 1,
          unmapped: 0,
          conflicts: 0,
        },
      },
      {
        status: "failed",
        startedAt: minutesAgo(240),
        finishedAt: minutesAgo(238),
        counts: null,
      },
    ],
  };
}

function seedBilling(now: Date): AdminBillingSnapshot {
  return {
    subscription: {
      planTier: "growth",
      billingInterval: "monthly",
      status: "active",
      externalSubscriptionId: "sample-subscription-1001",
      monthlyOrderLimit: PLAN_CATALOG.growth.monthlyOrderLimit,
      currentPeriodEnd: new Date(now.getTime() + 18 * DAY_MS),
      updatedAt: new Date(now.getTime() - 12 * DAY_MS),
    },
    entitlements: resolveEntitlements({ planTier: "growth", status: "active" }),
  };
}

function seedDecision(
  state: State,
  review: ReviewRecord,
  fields: Pick<DecisionRecord, "action" | "reason" | "evidence" | "stateBefore" | "stateAfter"> & {
    readonly at: Date;
    readonly revisionN: number;
  },
): DecisionRecord {
  const id = nextId(state, "dec");
  const decision: DecisionRecord = {
    id,
    reviewId: review.id,
    revisionN: fields.revisionN,
    scope: "review",
    action: fields.action,
    reason: fields.reason,
    evidence: fields.evidence,
    actor: SAMPLE_ACTOR,
    stateBefore: fields.stateBefore,
    stateAfter: fields.stateAfter,
    revertsDecisionId: null,
    commandId: `seed-${id}`,
    at: fields.at,
  };
  review.decisions.push(decision);
  review.timeline.push({ kind: "decision", at: fields.at, decision });
  return decision;
}

function seedReview(state: State, now: Date, spec: ReviewSpec): ReviewRecord {
  const ago = (hours: number): Date => new Date(now.getTime() - hours * HOUR_MS);
  const submittedAt = ago(spec.ageHours);
  const flags: FlagView[] = (spec.flags ?? []).map((flag, index) => ({
    id: `flag-${spec.id}-${index + 1}`,
    check: flag.check,
    span: flag.span,
    status: flag.status,
  }));
  const revision: Revision = {
    n: 1,
    title: spec.title,
    body: spec.body,
    submittedAt,
    screening: flags.length > 0 ? "flagged" : "clean",
    flags,
  };
  const review: ReviewRecord = {
    id: spec.id,
    productId: spec.productId,
    authorDisplayName: spec.author,
    verifiedBuyer: spec.verified ?? false,
    affiliation: spec.affiliation ?? "none",
    incentiveDisclosed: spec.incentiveDisclosed ?? false,
    submittedAt,
    state: "pending",
    decided: null,
    pending: null,
    media: (spec.media ?? []).map((item) => ({ ...item })),
    replies: [],
    attributes: (spec.attributes ?? []).map((item) => ({ ...item })),
    decisions: [],
    timeline: [{ kind: "revision", at: submittedAt, n: 1, screening: revision.screening }],
  };
  if (spec.outcome === "pending") {
    review.pending = revision;
    state.pendingRatings.set(spec.id, spec.rating);
    return review;
  }
  review.decided = { ...revision, rating: spec.rating };
  const decidedAt = new Date(submittedAt.getTime() + 6 * HOUR_MS);
  const firstFlag = flags[0];
  const evidence =
    spec.evidence === "first_flag" && firstFlag !== undefined
      ? { kind: "flag" as const, flagId: firstFlag.id }
      : (spec.evidence ?? null);
  if (spec.outcome === "rejected") {
    review.state = "rejected";
    seedDecision(state, review, {
      action: "reject",
      reason: spec.reason ?? null,
      evidence,
      stateBefore: "pending",
      stateAfter: "rejected",
      at: decidedAt,
      revisionN: 1,
    });
  } else {
    review.state = "published";
    seedDecision(state, review, {
      action: "publish",
      reason: null,
      evidence: null,
      stateBefore: "pending",
      stateAfter: "published",
      at: decidedAt,
      revisionN: 1,
    });
    review.media = review.media.map((item) =>
      item.status === "pending" ? { ...item, status: "published" } : item,
    );
  }
  if (spec.outcome === "unpublished") {
    review.state = "unpublished";
    seedDecision(state, review, {
      action: "unpublish",
      reason: spec.reason ?? null,
      evidence,
      stateBefore: "published",
      stateAfter: "unpublished",
      at: new Date(decidedAt.getTime() + 3 * DAY_MS),
      revisionN: 1,
    });
  }
  review.replies = (spec.replies ?? []).map((reply) => ({
    id: nextId(state, "reply"),
    body: reply.body,
    shownOnSite: reply.shownOnSite,
    emailed: reply.emailed,
    createdAt: new Date(decidedAt.getTime() + 2 * HOUR_MS),
  }));
  if (spec.edit !== undefined) {
    const editAt = ago(spec.edit.ageHours);
    review.pending = {
      n: 2,
      title: spec.edit.title,
      body: spec.edit.body,
      submittedAt: editAt,
      screening: "clean",
      flags: [],
    };
    state.pendingRatings.set(spec.id, spec.edit.rating);
    review.timeline.push({ kind: "revision", at: editAt, n: 2, screening: "clean" });
  }
  return review;
}

function seedAlert(
  state: State,
  review: ReviewRecord,
  kind: AdminModerationAlert["kind"],
): SampleAlert {
  const pending = review.pending;
  if (pending === null) return fail(500, "internal_error");
  const delayHours = kind === "decision_sla" ? 48 : kind === "flagged_day_3" ? 72 : 240;
  const dueAt = new Date(pending.submittedAt.getTime() + delayHours * HOUR_MS);
  return {
    id: nextId(state, "alert"),
    kind,
    reviewId: review.id,
    revisionN: pending.n,
    subjectKind: "product",
    productId: review.productId,
    screening: pending.screening,
    flagChecks: pending.flags.map((flag) => flag.check),
    submittedAt: pending.submittedAt,
    dueAt,
    deadlineAt: new Date(pending.submittedAt.getTime() + 14 * DAY_MS),
    decisionSlaHours: 48,
    deadlineDays: 14,
    policyVersion: 1,
    triggeredAt: dueAt,
  };
}

function seedQuestions(state: State, now: Date): void {
  const ago = (hours: number): Date => new Date(now.getTime() - hours * HOUR_MS);
  const rows: readonly {
    readonly id: string;
    readonly productId: string;
    readonly author: string;
    readonly body: string;
    readonly state: AdminQaQuestion["state"];
    readonly ageHours: number;
    readonly answer?: string;
    readonly buyerAnswer?: string;
  }[] = [
    {
      id: "qa-1",
      productId: KETTLE,
      author: "Jordan P.",
      body: "Is the kettle compatible with induction cooktops?",
      state: "pending",
      ageHours: 5,
    },
    {
      id: "qa-2",
      productId: TRAY,
      author: "Riley C.",
      body: "Can the walnut tray be washed in the dishwasher?",
      state: "pending",
      ageHours: 30,
      answer: "Please wash the tray by hand and dry it right away.",
    },
    {
      id: "qa-3",
      productId: MUG,
      author: "Sam T.",
      body: "Is the 12 oz mug microwave safe?",
      state: "published",
      ageHours: 200,
      answer: "Yes. The glaze is microwave and dishwasher safe.",
      buyerAnswer: "I heat mine in the microwave every morning. No cracks after a year.",
    },
    {
      id: "qa-4",
      productId: KETTLE,
      author: "Taylor G.",
      body: "How long is the power cord?",
      state: "published",
      ageHours: 320,
      answer: "The cord is 36 inches long.",
    },
    {
      id: "qa-5",
      productId: TRAY,
      author: "Casey L.",
      body: "Where can I buy this for less money?",
      state: "hidden",
      ageHours: 400,
    },
  ];
  for (const row of rows) {
    const submittedAt = ago(row.ageHours);
    const published = row.state === "published";
    state.questions.set(row.id, {
      question: {
        id: row.id,
        productId: row.productId,
        authorDisplayName: row.author,
        body: row.body,
        state: row.state,
        submittedAt,
        publishedAt: published ? new Date(submittedAt.getTime() + 2 * HOUR_MS) : null,
      },
      answers: [
        ...(row.answer === undefined
          ? []
          : [
              {
                id: `ans-${row.id}`,
                questionId: row.id,
                authorKind: "merchant" as const,
                authorDisplayName: "Fieldwork Goods",
                body: row.answer,
                state: published ? ("published" as const) : ("hidden" as const),
                createdAt: new Date(submittedAt.getTime() + 4 * HOUR_MS),
              },
            ]),
        ...(row.buyerAnswer === undefined
          ? []
          : [
              {
                id: `ans-${row.id}-buyer`,
                questionId: row.id,
                authorKind: "verified_buyer" as const,
                authorDisplayName: "Morgan K.",
                body: row.buyerAnswer,
                state: "published" as const,
                createdAt: new Date(submittedAt.getTime() + 30 * HOUR_MS),
              },
            ]),
      ],
    });
  }
}

function seedCommerce(state: State, now: Date): void {
  const ago = (hours: number): Date => new Date(now.getTime() - hours * HOUR_MS);
  const group = (
    id: string,
    groupKey: string,
    scope: ProductGroupScope,
    title: string,
    members: readonly [string, ProductGroupMemberRole][],
  ): void => {
    state.groups.set(id, {
      group: {
        id,
        groupKey,
        scope,
        title,
        productIds: members.map(([productId]) => productId),
        createdAt: ago(24 * 40),
        updatedAt: ago(24 * 9),
      },
      roles: new Map(members),
    });
  };
  group("grp-brew-set", "brew-set", "bundle", "Brew set", [
    [KETTLE, "primary"],
    [MUG, "bundle_component"],
  ]);
  group("grp-mug-family", "mug-family", "sku_family", "Ceramic mug family", [[MUG, "primary"]]);
  state.incomingShares = [
    {
      id: "share-nw-1",
      ownerTenantId: NORTHWIND_TENANT_ID,
      groupId: "grp-nw-stoneware",
      targetTenantId: SAMPLE_TENANT_ID,
      targetProductId: MUG,
      status: "pending",
      acceptedAt: null,
      revokedAt: null,
      createdAt: ago(30),
    },
    {
      id: "share-nw-2",
      ownerTenantId: NORTHWIND_TENANT_ID,
      groupId: "grp-nw-serveware",
      targetTenantId: SAMPLE_TENANT_ID,
      targetProductId: TRAY,
      status: "accepted",
      acceptedAt: ago(24 * 6),
      revokedAt: null,
      createdAt: ago(24 * 7),
    },
  ];
  state.webhooks = [
    {
      id: "whe-1",
      url: "https://hooks.example.com/reviews",
      topics: ["review.published", "moderation.sla_breached"],
      enabled: true,
      createdAt: ago(24 * 25),
      updatedAt: ago(24 * 25),
    },
  ];
  const delivery = (
    id: string,
    topic: OutboundWebhookTopic,
    status: AdminOutboundWebhookDelivery["status"],
    attempts: number,
    ageHours: number,
    lastStatusCode: number | null,
    lastError: string | null,
  ): AdminOutboundWebhookDelivery => ({
    id,
    endpointId: "whe-1",
    eventId: `event-${id}`,
    topic,
    status,
    attempts,
    nextAttemptAt: status === "pending" ? new Date(now.getTime() + 30 * 60_000) : ago(ageHours),
    lastStatusCode,
    lastError,
    createdAt: ago(ageHours + 1),
    deliveredAt: status === "delivered" ? ago(ageHours) : null,
  });
  state.webhookDeliveries = [
    delivery("wd-1", "review.published", "delivered", 1, 20, 200, null),
    delivery("wd-2", "moderation.sla_breached", "delivered", 1, 48, 200, null),
    delivery("wd-3", "review.published", "pending", 2, 2, 503, "Endpoint returned 503"),
    delivery("wd-4", "review.submitted", "dead_letter", 6, 240, 500, "Endpoint returned 500"),
  ];
  state.integrations = [
    {
      id: "int-klaviyo",
      kind: "klaviyo",
      enabled: true,
      settings: { syncProfileAttributes: true },
      credentialSet: true,
      credentialSecretRef: null,
      updatedAt: ago(24 * 12),
    },
  ];
  const integrationDelivery = (
    id: string,
    connectorKind: IntegrationKind,
    action: AdminIntegrationDelivery["action"],
    status: AdminIntegrationDelivery["status"],
    attempts: number,
    ageHours: number,
    lastStatusCode: number | null,
    lastError: string | null,
    reviewId: string | null,
  ): AdminIntegrationDelivery => ({
    id,
    connectorKind,
    action,
    eventId: `event-${id}`,
    status,
    attempts,
    lastStatusCode,
    lastError,
    reviewId,
    questionId: null,
    createdAt: ago(ageHours + 1),
    deliveredAt: status === "delivered" ? ago(ageHours) : null,
  });
  state.integrationDeliveries = [
    integrationDelivery(
      "idl-1",
      "klaviyo",
      "klaviyo.event",
      "delivered",
      1,
      3,
      202,
      null,
      "rev-d-201",
    ),
    integrationDelivery(
      "idl-2",
      "klaviyo",
      "klaviyo.profile",
      "delivered",
      1,
      3,
      202,
      null,
      "rev-d-201",
    ),
    integrationDelivery(
      "idl-3",
      "klaviyo",
      "klaviyo.event",
      "pending",
      2,
      1,
      429,
      "Klaviyo asked us to slow down",
      null,
    ),
    integrationDelivery(
      "idl-4",
      "klaviyo",
      "klaviyo.profile",
      "skipped",
      0,
      30,
      null,
      "Reviewer has no email on file",
      "rev-d-201",
    ),
    integrationDelivery(
      "idl-5",
      "klaviyo",
      "klaviyo.event",
      "dead_letter",
      6,
      200,
      401,
      "Klaviyo refused the key",
      null,
    ),
  ];
  state.flowActionRuns = [
    {
      actionRunId: "far-1",
      handle: "send-review-request",
      status: "completed",
      result: { scheduled: true },
      createdAt: ago(5),
    },
    {
      actionRunId: "far-2",
      handle: "issue-review-incentive",
      status: "rejected",
      result: { reason: "review_not_published" },
      createdAt: ago(26),
    },
    {
      actionRunId: "far-3",
      handle: "refresh-ai-summary",
      status: "accepted",
      result: {},
      createdAt: ago(50),
    },
  ];
  const flowDelivery = (
    id: string,
    trigger: string,
    status: AdminFlowDelivery["status"],
    attempts: number,
    hoursAgo: number,
    lastError: string | null,
  ): AdminFlowDelivery => ({
    id,
    trigger,
    status,
    attempts,
    lastError,
    reviewId: "rev-d-201",
    createdAt: ago(hoursAgo),
    deliveredAt: status === "delivered" ? ago(hoursAgo) : null,
  });
  state.flowDeliveries = [
    flowDelivery("fd-1", "review-published", "delivered", 1, 2, null),
    flowDelivery("fd-2", "review-created", "pending", 0, 3, null),
    flowDelivery("fd-3", "review-published", "failed", 2, 6, "Shopify answered 502"),
    flowDelivery("fd-4", "review-created", "skipped_missing_fields", 0, 9, "No customer email"),
    flowDelivery("fd-5", "review-created", "dead_letter", 6, 30, "Flow trigger not enabled"),
  ];
  state.targets = [
    {
      id: "tgt-1",
      partner: "shop_app",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://syndication.example.com/ingest",
      partnerAccountId: "fieldwork-goods",
      authHeaderName: "authorization",
      hasCredential: true,
      sftp: null,
      enabled: true,
      createdAt: ago(24 * 18),
      updatedAt: ago(24 * 18),
    },
  ];
  const syndicationDelivery = (
    id: string,
    status: AdminSyndicationDelivery["status"],
    ageHours: number,
    reviewCount: number,
    code: number | null,
    error: string | null,
  ): AdminSyndicationDelivery => ({
    id,
    targetId: "tgt-1",
    batchKey: `batch-${id}`,
    status,
    reviewCount,
    payloadSha256: digestHex(id),
    payloadBytes: reviewCount * 480,
    attempts: status === "pending" ? 0 : 1,
    nextAttemptAt: ago(ageHours),
    lastHttpStatus: code,
    lastError: error,
    createdAt: ago(ageHours + 1),
    deliveredAt: status === "delivered" ? ago(ageHours) : null,
  });
  state.deliveries = [
    syndicationDelivery("sd-1", "delivered", 72, 6, 202, null),
    syndicationDelivery("sd-2", "failed", 24, 8, 502, "Partner endpoint returned 502"),
  ];
}

function seedCustomQuestions(state: State, now: Date): void {
  const at = new Date(now.getTime() - 9 * DAY_MS);
  const common = {
    helpText: null,
    required: false,
    enabled: true,
    scope: "store",
    productIds: [],
    createdAt: at,
    updatedAt: at,
  } as const;
  state.customQuestions = [
    {
      ...common,
      id: "cq-1",
      kind: "scale_1_5",
      attributeKey: "apparel-fit",
      label: "Fit",
      helpText: "How did it fit?",
      sortOrder: 0,
      lowLabel: "Runs Small",
      midLabel: "True to Size",
      highLabel: "Runs Large",
    },
    {
      ...common,
      id: "cq-2",
      kind: "profile_attribute",
      attributeKey: "skin-type",
      label: "Skin type",
      helpText: "What is your skin type?",
      sortOrder: 1,
      options: ["Oily", "Dry", "Combination", "Sensitive", "Normal"],
      displayOnReviewCard: true,
    },
    {
      ...common,
      id: "cq-3",
      kind: "multi_choice",
      attributeKey: "usage",
      label: "Usage",
      helpText: "How do you use it?",
      sortOrder: 2,
      options: ["Daily", "Travel", "Gifting", "Work"],
      maxSelections: 2,
    },
  ];
}

function createState(now: Date): State {
  const state = emptyState(now);
  for (const spec of REVIEW_SPECS) state.reviews.set(spec.id, seedReview(state, now, spec));
  const waiting = (id: string): ReviewRecord => requireReview(state, id);
  state.alerts = [
    seedAlert(state, waiting("rev-q-101"), "decision_sla"),
    seedAlert(state, waiting("rev-q-102"), "flagged_day_3"),
    seedAlert(state, waiting("rev-q-103"), "flagged_day_3"),
    seedAlert(state, waiting("rev-q-103"), "flagged_day_10"),
  ].toSorted((a, b) => b.triggeredAt.getTime() - a.triggeredAt.getTime());
  seedQuestions(state, now);
  seedCommerce(state, now);
  seedCustomQuestions(state, now);
  const issue = (reviewId: string, ageHours: number): AdminIncentiveIssuance => ({
    id: nextId(state, "iss"),
    tenantId: SAMPLE_TENANT_ID,
    reviewId,
    rewardType: "percentage_off",
    rewardValue: 10,
    currencyCode: null,
    couponCode: `FIELDWORK-${randomHex(3).toUpperCase()}`,
    externalDiscountId: null,
    provider: "sample",
    state: "issued",
    issuedAt: new Date(now.getTime() - ageHours * HOUR_MS),
    expiresAt: new Date(now.getTime() - ageHours * HOUR_MS + 30 * DAY_MS),
    revokedAt: null,
    erasedAt: null,
  });
  state.issuances = [issue("rev-d-206", 280), issue("rev-d-201", 880)];
  return state;
}

const DECIDED_STATES: readonly AdminDecidedState[] = ["published", "rejected", "unpublished"];

function requireReview(state: State, reviewId: string): ReviewRecord {
  return state.reviews.get(reviewId) ?? fail(404, "not_found");
}

function isDecided(review: ReviewRecord): review is ReviewRecord & { decided: DecidedRevision } {
  return review.decided !== null && DECIDED_STATES.some((value) => value === review.state);
}

function requireDecided(
  state: State,
  reviewId: string,
): ReviewRecord & { decided: DecidedRevision } {
  const review = requireReview(state, reviewId);
  return isDecided(review) ? review : fail(404, "not_found");
}

function isAwaitingDecision(review: ReviewRecord): review is ReviewRecord & { pending: Revision } {
  return review.pending !== null && (review.state === "pending" || review.state === "published");
}

function waitingReviews(state: State): ReviewRecord[] {
  return [...state.reviews.values()]
    .filter(isAwaitingDecision)
    .toSorted(
      (a, b) => (a.pending?.submittedAt.getTime() ?? 0) - (b.pending?.submittedAt.getTime() ?? 0),
    );
}

function blindRevision(revision: Revision): BlindRevisionView {
  return {
    n: revision.n,
    title: revision.title,
    body: revision.body,
    submittedAt: revision.submittedAt,
    screening: revision.screening,
    flags: revision.flags.map((flag) => ({ ...flag })),
  };
}

function moderationItem(review: ReviewRecord, team?: FollowUpRecord): ModerationItem | null {
  if (!isAwaitingDecision(review)) return null;
  const published =
    review.decided !== null && review.state === "published"
      ? { n: review.decided.n, title: review.decided.title, body: review.decided.body }
      : null;
  return out({
    ...(team && review.state === "pending"
      ? { escalation: { version: team.version, escalated: team.escalated } }
      : {}),
    review: {
      id: review.id,
      subjectKind: "product",
      productId: review.productId,
      authorDisplayName: review.authorDisplayName,
      state: review.state,
      submittedAt: review.submittedAt,
      pending: blindRevision(review.pending),
      ...(review.media.length > 0 ? { media: review.media } : {}),
    },
    published,
  });
}

function effectiveDecision(review: ReviewRecord): DecisionRecord | null {
  const reverted = new Set(
    review.decisions.flatMap((decision) =>
      decision.revertsDecisionId === null ? [] : [decision.revertsDecisionId],
    ),
  );
  return (
    review.decisions.findLast(
      (decision) =>
        decision.scope === "review" && decision.action !== "revert" && !reverted.has(decision.id),
    ) ?? null
  );
}

function decidedItem(review: ReviewRecord & { decided: DecidedRevision }): DecidedItem {
  const decision = effectiveDecision(review) ?? fail(404, "not_found");
  return out({
    id: review.id,
    subjectKind: "product",
    productId: review.productId,
    productName: productName(review.productId),
    authorDisplayName: review.authorDisplayName,
    state: DECIDED_STATES.find((value) => value === review.state) ?? "published",
    verifiedBuyer: review.verifiedBuyer,
    affiliation: review.affiliation,
    incentiveDisclosed: review.incentiveDisclosed,
    submittedAt: review.submittedAt,
    revisionN: review.decided.n,
    rating: review.decided.rating,
    title: review.decided.title,
    body: review.decided.body,
    decision: {
      id: decision.id,
      kind: decision.action,
      reason: decision.reason,
      at: decision.at,
      actorRole: decision.actor.role,
    },
    replyCount: review.replies.length,
    ...(review.replies.some((reply) => reply.emailUnconfirmed) ? { unconfirmedEmail: true } : {}),
    latestReply:
      review.replies
        .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .map(({ body, shownOnSite, createdAt }) => ({ body, shownOnSite, createdAt }))[0] ?? null,
    source: "request_email",
    mediaCount: review.media.length,
    attributes: review.attributes,
    flags: review.decided.flags,
  });
}

function decidedReviews(state: State): (ReviewRecord & { decided: DecidedRevision })[] {
  return [...state.reviews.values()].filter(isDecided);
}

function publishedFor(state: State, productId?: string): DecidedRevision[] {
  return decidedReviews(state)
    .filter((review) => review.state === "published")
    .filter((review) => productId === undefined || review.productId === productId)
    .map((review) => review.decided);
}

function isAlertActive(state: State, alert: SampleAlert): boolean {
  const review = state.reviews.get(alert.reviewId);
  return review !== undefined && isAwaitingDecision(review) && alert.revisionN === review.pending.n;
}

function setupStatus(ctx: Ctx): AdminSetupStatus {
  const { state } = ctx;
  const { widgets, requestPolicy, publishPolicy, host, checkoutCro } = state.profile;
  const synced = widgets.metafieldSyncEnabled ? state.syncedProducts : 0;
  return out({
    tenantId: SAMPLE_TENANT_ID,
    publicKey: SAMPLE_PUBLIC_KEY,
    host: {
      kind: host.kind,
      shopDomain: host.shopDomain,
      storefrontBaseUrl: host.storefrontBaseUrl,
      deployment: host.deployment,
      connected: true,
      installed: true,
      authorized: true,
      scopesGranted: host.kind === "shopify" ? SAMPLE_SHOPIFY_SCOPES : [],
      tokenExchangeError: null,
    },
    actorRole: "lead",
    metafieldSync: {
      enabled: widgets.metafieldSyncEnabled,
      syncedProducts: synced,
      pendingProducts: widgets.metafieldSyncEnabled ? SAMPLE_PRODUCTS.length - synced : 0,
      failedProducts: 0,
      lastSyncedAt: state.lastSyncedAt,
    },
    requests: {
      enabled: requestPolicy.enabled,
      senderAdapter: requestPolicy.senderAdapter,
      senderConfigured: requestPolicy.senderAdapter === SAMPLE_MAIL_PROVIDER,
      senderAvailable: true,
      delayBasis: requestPolicy.delayBasis,
      delayDays: requestPolicy.delayDays,
    },
    publishPolicy: {
      autoPublishClean: publishPolicy.auto_publish_clean,
      decisionSlaHours: publishPolicy.decision_sla_hours,
      deadlineDays: publishPolicy.deadline_days,
    },
    counts: {
      pendingModeration: waitingReviews(state).length,
      activeAlerts: state.alerts.filter((alert) => isAlertActive(state, alert)).length,
      publishedReviews: publishedFor(state).length,
      decidedReviews: decidedReviews(state).length,
      rejectedReviews: decidedReviews(state).filter((r) => r.state === "rejected").length,
      hiddenReviews: decidedReviews(state).filter((r) => r.state === "unpublished").length,
      publishedQuestions: [...state.questions.values()].filter(
        (r) => r.question.state === "published",
      ).length,
      hiddenQuestions: [...state.questions.values()].filter((r) => r.question.state === "hidden")
        .length,
      pendingQuestions: [...state.questions.values()].filter(
        (entry) => entry.question.state === "pending",
      ).length,
      productGroups: state.groups.size,
      runningExperiments: checkoutCro.experiments.filter((exp) => exp.status === "running").length,
      outboundWebhooks: state.webhooks.length,
      retailTargets: state.targets.length,
      openRemoderationItems: state.remoderation.length,
    },
    shopifyExtensions: {
      appEmbed: "reviews-core",
      starRatingBlock: "star-rating",
      productReviewsBlock: "reviews",
      checkoutBlock: "archway-checkout-social-proof",
      customerAccountBlock: "archway-order-reviews",
    },
  });
}

const PARSE_BAD_REQUEST: ReadonlySet<string> = new Set([
  "invalid_command",
  "unknown_action",
  "unknown_field",
  "decision_id_required",
  "revision_required",
]);

function revisionText(revision: Revision): string {
  return `${revision.title ?? ""}\n${revision.body}`;
}

function assertEvidence(reason: RejectionReason, evidence: Evidence, revision: Revision): void {
  const result = checkEvidence(reason, evidence, {
    text: revisionText(revision),
    flags: revision.flags,
  });
  if (!result.ok) {
    fail(422, result.error, { minNoteChars: MIN_NOTE_CHARS });
  }
}

function upholdCited(revision: Revision, evidence: Evidence): Revision {
  if (evidence.kind !== "flag") return revision;
  return {
    ...revision,
    flags: revision.flags.map((flag) =>
      flag.id === evidence.flagId ? { ...flag, status: "upheld" } : flag,
    ),
  };
}

function requirePending(review: ReviewRecord, revision: number): Revision {
  if (review.pending === null) return fail(409, "no_pending_revision");
  if (!isAwaitingDecision(review)) return fail(409, "illegal_transition");
  if (review.pending.n !== revision) {
    return fail(409, "revision_mismatch", { currentRevision: review.pending.n });
  }
  return review.pending;
}

function takePendingRating(state: State, reviewId: string): number {
  const rating = state.pendingRatings.get(reviewId) ?? fail(409, "no_pending_revision");
  state.pendingRatings.delete(reviewId);
  return rating;
}

function logDecision(
  ctx: Ctx,
  review: ReviewRecord,
  fields: Pick<
    DecisionRecord,
    "revisionN" | "scope" | "action" | "reason" | "evidence" | "stateBefore" | "stateAfter"
  > & { readonly commandId: string; readonly reverts?: string },
): DecisionRecord {
  const at = ctx.now();
  const decision: DecisionRecord = {
    id: nextId(ctx.state, "dec"),
    reviewId: review.id,
    revisionN: fields.revisionN,
    scope: fields.scope,
    action: fields.action,
    reason: fields.reason,
    evidence: fields.evidence,
    actor: SAMPLE_ACTOR,
    stateBefore: fields.stateBefore,
    stateAfter: fields.stateAfter,
    revertsDecisionId: fields.reverts ?? null,
    commandId: fields.commandId,
    at,
  };
  review.decisions.push(decision);
  review.timeline.push({ kind: "decision", at, decision });
  return decision;
}

function publishRevision(
  ctx: Ctx,
  review: ReviewRecord,
  command: Extract<DecisionCommand, { action: "publish" }>,
  commandId: string,
): DecisionRecord {
  const pending = requirePending(review, command.revision);
  const rating = takePendingRating(ctx.state, review.id);
  const scope = review.decided === null ? "review" : "revision";
  const stateBefore = review.state;
  review.decided = { ...pending, rating };
  review.pending = null;
  review.state = "published";
  review.media = review.media.map((item) =>
    item.status === "pending" ? { ...item, status: "published" } : item,
  );
  return logDecision(ctx, review, {
    revisionN: pending.n,
    scope,
    action: "publish",
    reason: null,
    evidence: null,
    stateBefore,
    stateAfter: "published",
    commandId,
  });
}

function rejectRevision(
  ctx: Ctx,
  review: ReviewRecord,
  command: Extract<DecisionCommand, { action: "reject" }>,
  commandId: string,
): DecisionRecord {
  const pending = requirePending(review, command.revision);
  assertEvidence(command.reason, command.evidence, pending);
  const rating = takePendingRating(ctx.state, review.id);
  const stateBefore = review.state;
  const scope = review.decided === null ? "review" : "revision";
  if (scope === "review") {
    review.decided = { ...upholdCited(pending, command.evidence), rating };
    review.state = "rejected";
  }
  review.pending = null;
  return logDecision(ctx, review, {
    revisionN: pending.n,
    scope,
    action: "reject",
    reason: command.reason,
    evidence: command.evidence,
    stateBefore,
    stateAfter: review.state,
    commandId,
  });
}

function unpublishReview(
  ctx: Ctx,
  review: ReviewRecord,
  command: Extract<DecisionCommand, { action: "unpublish" }>,
  commandId: string,
): DecisionRecord {
  if (review.state !== "published" || review.decided === null) {
    return fail(409, "illegal_transition");
  }
  if (review.decided.n !== command.revision) {
    return fail(409, "revision_mismatch", { currentRevision: review.decided.n });
  }
  assertEvidence(command.reason, command.evidence, review.decided);
  review.decided = {
    ...upholdCited(review.decided, command.evidence),
    rating: review.decided.rating,
  };
  review.state = "unpublished";
  return logDecision(ctx, review, {
    revisionN: review.decided.n,
    scope: "review",
    action: "unpublish",
    reason: command.reason,
    evidence: command.evidence,
    stateBefore: "published",
    stateAfter: "unpublished",
    commandId,
  });
}

function requireEffective(review: ReviewRecord, decisionId: string): DecisionRecord {
  if (!review.decisions.some((decision) => decision.id === decisionId)) {
    return fail(404, "decision_not_found");
  }
  const target = effectiveDecision(review);
  if (target === null || target.id !== decisionId) return fail(409, "decision_not_revertable");
  if (target.action !== "reject" && target.action !== "unpublish") {
    return fail(409, "decision_not_revertable");
  }
  return target;
}

function revertDecision(
  ctx: Ctx,
  review: ReviewRecord,
  command: Extract<DecisionCommand, { action: "revert" }>,
  commandId: string,
): DecisionRecord {
  const target = requireEffective(review, command.decisionId);
  const stateBefore = review.state;
  const decided = review.decided ?? fail(409, "decision_not_revertable");
  if (target.action === "reject") {
    const { rating, ...revision } = decided;
    ctx.state.pendingRatings.set(review.id, rating);
    review.pending = revision;
    review.decided = null;
    review.state = "pending";
  } else {
    review.state = "published";
  }
  return logDecision(ctx, review, {
    revisionN: target.revisionN,
    scope: "review",
    action: "revert",
    reason: null,
    evidence: null,
    stateBefore,
    stateAfter: review.state,
    commandId,
    reverts: target.id,
  });
}

function changeReason(
  ctx: Ctx,
  review: ReviewRecord,
  command: Extract<DecisionCommand, { action: "change_reason" }>,
  commandId: string,
): DecisionRecord {
  const target = requireEffective(review, command.decisionId);
  const decided = review.decided ?? fail(409, "decision_not_revertable");
  assertEvidence(command.reason, command.evidence, decided);
  review.decided = { ...upholdCited(decided, command.evidence), rating: decided.rating };
  logDecision(ctx, review, {
    revisionN: target.revisionN,
    scope: "review",
    action: "revert",
    reason: null,
    evidence: null,
    stateBefore: review.state,
    stateAfter: target.stateBefore,
    commandId: `${commandId}:revert`,
    reverts: target.id,
  });
  return logDecision(ctx, review, {
    revisionN: target.revisionN,
    scope: "review",
    action: target.action,
    reason: command.reason,
    evidence: command.evidence,
    stateBefore: target.stateBefore,
    stateAfter: review.state,
    commandId,
  });
}

function applyCommand(
  ctx: Ctx,
  review: ReviewRecord,
  command: DecisionCommand,
  commandId: string,
): DecisionRecord {
  switch (command.action) {
    case "publish":
      return publishRevision(ctx, review, command, commandId);
    case "reject":
      return rejectRevision(ctx, review, command, commandId);
    case "unpublish":
      return unpublishReview(ctx, review, command, commandId);
    case "revert":
      return revertDecision(ctx, review, command, commandId);
    case "change_reason":
      return changeReason(ctx, review, command, commandId);
  }
}

function decideReview(
  ctx: Ctx,
  reviewId: string,
  input: {
    readonly decision: unknown;
    readonly commandId: string;
    readonly requireNoPendingMedia?: true;
  },
): DecisionRecord {
  const { commandId } = input;
  if (typeof commandId !== "string" || commandId.trim() === "") fail(400, "invalid_command_id");
  const parsed = parseDecisionCommand(input.decision);
  if (!parsed.ok) {
    fail(PARSE_BAD_REQUEST.has(parsed.error.code) ? 400 : 422, parsed.error.code, {
      field: parsed.error.field,
    });
  }
  const fingerprint = canonicalJson([reviewId, parsed.value]);
  const prior = ctx.state.commands.get(commandId);
  if (prior !== undefined) {
    if (prior.fingerprint !== fingerprint) fail(409, "command_conflict");
    return out(prior.record);
  }
  const review = requireReview(ctx.state, reviewId);
  if (input.requireNoPendingMedia && review.media.some((item) => item.status === "pending"))
    fail(409, "pending_media");
  const record = applyCommand(ctx, review, parsed.value, commandId);
  ctx.state.commands.set(commandId, { fingerprint, record });
  return out(record);
}

const MAX_BULK_ITEMS = 50;
const BULK_FAILURE_COPY: Readonly<Record<string, string>> = {
  pending_media: "Review the pending attachments in the queue before publishing.",
  not_found: "The review was not found.",
  stale_revision: "The review changed after it was read. Read it again before deciding.",
  illegal_transition: "The review is not in a state this action applies to.",
  evidence_required: "No open or upheld flag of a check this reason accepts is on the review.",
};

/** The pending revision's flag of a check the reason accepts: an upheld one first, then an open one. */
function bulkFlagId(
  state: State,
  item: AdminBulkDecideInput["items"][number],
  reason: RejectionReason,
): string {
  const pending = moderationItem(requireReview(state, item.reviewId))?.review.pending;
  if (pending?.n !== item.expectedRevision) return fail(409, "stale_revision");
  const usable = pending.flags.filter(
    (flag) => REASON_INFO[reason].flagChecks.includes(flag.check) && flag.status !== "cleared",
  );
  return (
    (usable.find((flag) => flag.status === "upheld") ?? usable[0])?.id ??
    fail(422, "evidence_required")
  );
}

function bulkDecide(ctx: Ctx, input: AdminBulkDecideInput): AdminBulkDecideResult {
  if (
    "requireNoPendingMedia" in input &&
    (input.action !== "publish" || input.requireNoPendingMedia !== true || input.items.length !== 1)
  )
    fail(400, "invalid_command");
  const ids = new Set(input.items.map((item) => item.reviewId));
  if (
    input.items.length < 1 ||
    input.items.length > MAX_BULK_ITEMS ||
    ids.size !== input.items.length
  )
    fail(400, "invalid_command", { field: "items", min: 1, max: MAX_BULK_ITEMS });
  if (input.action === "reject" && !REASON_INFO[input.reason].bulk) {
    fail(400, "reason_not_bulk_allowed", {
      reason: input.reason,
      bulkReasons: REJECTION_REASONS.filter((reason) => REASON_INFO[reason].bulk),
    });
  }
  const succeeded: AdminBulkDecideResult["succeeded"][number][] = [];
  const failed: AdminBulkDecideResult["failed"][number][] = [];
  for (const item of input.items) {
    try {
      const revision = item.expectedRevision;
      const decision =
        input.action === "publish"
          ? { action: "publish", revision }
          : {
              action: "reject",
              revision,
              reason: input.reason,
              evidence: {
                kind: "flag",
                flagId:
                  ("evidence" in item ? item.evidence?.flagId : undefined) ??
                  bulkFlagId(ctx.state, item, input.reason),
              },
            };
      const commandId = `${input.commandId}:${item.reviewId}`;
      succeeded.push({
        reviewId: item.reviewId,
        decision: decideReview(ctx, item.reviewId, {
          decision,
          commandId,
          ...(input.action === "publish" && input.requireNoPendingMedia
            ? { requireNoPendingMedia: true }
            : {}),
        }),
      });
    } catch (error) {
      const code = error instanceof ReviewsAdminApiError ? error.code : "internal_error";
      failed.push({
        reviewId: item.reviewId,
        code,
        message: BULK_FAILURE_COPY[code] ?? "The decision could not be recorded.",
      });
    }
  }
  return { succeeded, failed };
}

/** Refuses text the reply rules block, with the live server's error shape. */
function refuseLintHits(body: string, leadOverride: boolean | undefined): void {
  const lint = lintMerchantReply(body);
  if (!lint.clean && leadOverride !== true) {
    fail(422, "invalid_content", { reason: "reply_lint_blocked", hits: lint.hits });
  }
}

function editReply(
  ctx: Ctx,
  reviewId: string,
  replyId: string,
  input: Parameters<ReviewsAdminClient["editReply"]>[2],
): AdminReply {
  const review = requireDecided(ctx.state, reviewId);
  const index = review.replies.findIndex((reply) => reply.id === replyId);
  const current = review.replies[index] ?? fail(404, "not_found");
  if (current.emailed) fail(409, "command_conflict", { reason: "reply_emailed_immutable" });
  const body = cleanBody(input.body, 2000);
  refuseLintHits(body, input.leadOverride);
  review.replies[index] = { ...current, body };
  return {
    id: current.id,
    reviewId,
    shownOnSite: current.shownOnSite,
    emailed: current.emailed,
    body,
    authorId: "person-sample-owner",
    postedAt: current.createdAt,
    editedAt: ctx.now(),
  };
}

function showReply(ctx: Ctx, reviewId: string, replyId: string): AdminReply {
  const review = requireDecided(ctx.state, reviewId);
  const index = review.replies.findIndex((reply) => reply.id === replyId);
  const current = review.replies[index] ?? fail(404, "not_found");
  if (current.emailUnconfirmed)
    fail(409, "command_conflict", { reason: "reply_email_unconfirmed" });
  if (!current.emailed) fail(409, "command_conflict", { reason: "reply_not_emailed" });
  review.replies[index] = { ...current, shownOnSite: true };
  return {
    id: current.id,
    reviewId,
    shownOnSite: true,
    emailed: true,
    body: current.body,
    authorId: "person-sample-owner",
    postedAt: current.createdAt,
    editedAt: null,
  };
}

const PREVIEW_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="180" viewBox="0 0 240 180">' +
  '<rect width="240" height="180" fill="#e7e2d9"/><circle cx="120" cy="78" r="34" fill="#b8a98f"/>' +
  '<rect x="70" y="124" width="100" height="14" rx="7" fill="#b8a98f"/></svg>';

function findMedia(
  state: State,
  reviewId: string,
  mediaId: string,
): { readonly review: ReviewRecord; readonly index: number } {
  const review = requireReview(state, reviewId);
  const index = review.media.findIndex((item) => item.id === mediaId);
  return index === -1 ? fail(404, "not_found") : { review, index };
}

function moderateMedia(
  state: State,
  reviewId: string,
  mediaId: string,
  action: MediaModerationAction,
): ModerationMediaView {
  const { review, index } = findMedia(state, reviewId, mediaId);
  const current = review.media[index] ?? fail(404, "not_found");
  const restored =
    review.state === "published" && review.pending === null ? "published" : "pending";
  const updated: ModerationMediaView = {
    ...current,
    status: action === "reject" ? "rejected" : restored,
  };
  review.media[index] = updated;
  return out(updated);
}

function cleanBody(raw: unknown, max: number): string {
  if (typeof raw !== "string") return fail(422, "invalid_content", { reason: "body_required" });
  const body = raw.trim();
  if (body.length === 0 || body.length > max) {
    return fail(422, "invalid_content", { reason: "body_length", max });
  }
  return body;
}

function assertReplyAllowed(body: string, leadOverride: boolean | undefined): void {
  const lint = lintMerchantReply(body);
  if (!lint.clean && leadOverride !== true) fail(422, "reply_lint_blocked", { hits: lint.hits });
}

function requireReplySource(state: State, reviewId: string, expected?: ReplySource) {
  const review = requireDecided(state, reviewId);
  const decision = effectiveDecision(review);
  if (decision?.reason === "personal_info")
    fail(422, "invalid_content", { reason: "personal_info_redacted" });
  if (expected === undefined) return review;
  // Sample decisions use synthetic string IDs in place of production UUIDs.
  if (
    !isRecord(expected) ||
    Object.keys(expected).length !== 2 ||
    !Number.isSafeInteger(expected.revision) ||
    expected.revision < 1 ||
    expected.revision > 2147483647 ||
    typeof expected.decisionId !== "string" ||
    !expected.decisionId.trim()
  )
    fail(400, "invalid_command", { field: "expectedSource" });
  if (
    !decision ||
    expected.revision !== review.decided.n ||
    !sameId(expected.decisionId, decision.id)
  )
    fail(409, "stale_revision");
  return review;
}

interface SampleReplyReceipt {
  readonly id: string;
  readonly reviewId: string;
  readonly recipient: string | null;
}

function replyResult(reviewId: string, reply: StoredReply): ReplyResult {
  return {
    id: reply.id,
    reviewId,
    shownOnSite: reply.shownOnSite,
    emailed: reply.emailed,
    ...(reply.emailUnconfirmed
      ? {
          emailUnconfirmed: true,
          notice:
            "We could not confirm the email. It may have arrived, so we will not send it again by ourselves.",
        }
      : {}),
  };
}

function postReply(
  ctx: Ctx,
  reviewId: string,
  input: Parameters<ReviewsAdminClient["postReply"]>[1],
  replyCommands: Map<string, SampleReplyReceipt>,
): ReplyResult {
  const review =
    input.expectedSource === undefined
      ? requireDecided(ctx.state, reviewId)
      : requireReplySource(ctx.state, reviewId, input.expectedSource);
  if (review.state !== "published") fail(409, "illegal_transition");
  const body = cleanBody(input.body, 2000);
  assertReplyAllowed(body, input.leadOverride);
  if (input.emailed && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(input.recipientEmail ?? "")) {
    fail(422, "invalid_content", { reason: "recipient_required" });
  }
  if (input.replyId !== undefined && (typeof input.replyId !== "string" || !isUuid(input.replyId)))
    fail(400, "invalid_command", { field: "replyId" });
  const replyId = input.replyId?.toLowerCase();
  const key = input.commandId?.toLowerCase() ?? replyId;
  const recipient = input.emailed ? input.recipientEmail!.trim().toLowerCase() : null;
  const receipt = key ? replyCommands.get(key) : undefined;
  if (receipt) {
    if (!replyId || receipt.id !== replyId)
      fail(409, "command_conflict", { reason: "reply_already_attempted" });
    const prior = review.replies.find((reply) => reply.id === replyId);
    if (
      !prior ||
      receipt.reviewId !== reviewId ||
      prior.body !== body ||
      receipt.recipient !== recipient ||
      (!prior.emailed && prior.shownOnSite !== input.shownOnSite)
    )
      fail(409, "command_conflict", { reason: "reply_id_taken" });
    if (input.shownOnSite && !prior.shownOnSite && !prior.emailUnconfirmed) {
      showReply(ctx, reviewId, replyId);
      return replyResult(reviewId, { ...prior, shownOnSite: true });
    }
    return replyResult(reviewId, prior);
  }
  if (replyId && Array.from(replyCommands.values()).some((saved) => saved.id === replyId))
    fail(409, "command_conflict", { reason: "reply_id_taken" });
  const emailStatus = input.emailed ? ctx.replyEmailStatus() : undefined;
  const reply: StoredReply = {
    id: replyId ?? nextId(ctx.state, "reply"),
    body,
    shownOnSite: input.shownOnSite && emailStatus !== "unconfirmed",
    emailed: input.emailed,
    ...(emailStatus ? { emailStatus } : {}),
    ...(emailStatus === "unconfirmed" ? { emailUnconfirmed: true as const } : {}),
    createdAt: ctx.now(),
  };
  review.replies.push(reply);
  if (key) replyCommands.set(key, { id: reply.id, reviewId, recipient });
  return replyResult(reviewId, reply);
}

function setAttributes(
  state: State,
  reviewId: string,
  attributes: readonly AdminReviewAttribute[],
): readonly AdminReviewAttribute[] {
  const review = requireReview(state, reviewId);
  let validated: readonly AdminReviewAttribute[];
  try {
    validated = validateReviewAttributes(attributes);
  } catch (error) {
    if (error instanceof ReviewError) {
      return fail(422, error.code, error.detail);
    }
    throw error;
  }
  const stored: StoredAttribute[] = validated.map((attr) => ({
    attributeKey: attr.attributeKey,
    attributeLabel: attr.attributeLabel,
    valueText: attr.valueText,
    numericScale: attr.numericScale ?? null,
  }));
  review.attributes = stored;
  return validated;
}

const THEMES: Readonly<
  Record<string, { readonly positive: readonly string[]; readonly critical: readonly string[] }>
> = {
  [KETTLE]: {
    positive: ["Fast, even heating", "Gooseneck spout gives precise pouring"],
    critical: ["A heating base failed after about a month for one buyer", "Lid fits loosely"],
  },
  [MUG]: {
    positive: ["Pleasant glaze and shape", "Works well as a gift"],
    critical: ["Heavier than expected", "A hairline crack on arrival was reported"],
  },
  [TRAY]: {
    positive: ["Attractive walnut grain", "Sturdy enough for a full set of mugs"],
    critical: ["Surface scratches show up with regular use", "Oil finish wears near the handles"],
  },
};

function generateSummary(ctx: Ctx, productId: string, force: boolean | undefined): AdminAiSummary {
  const themes = THEMES[productId] ?? fail(404, "not_found");
  const reviews = publishedFor(ctx.state, productId);
  if (reviews.length === 0) fail(422, "invalid_content", { reason: "no_published_reviews" });
  const ratings = reviews.map((review) => review.rating);
  const inputHash = digestHex(canonicalJson(reviews.map((r) => [r.n, r.rating, r.body])));
  const cached = ctx.state.summaries.get(productId);
  if (cached !== undefined && cached.inputHash === inputHash && force !== true) return out(cached);
  const average = ratings.reduce((sum, value) => sum + value, 0) / ratings.length;
  const summary: AdminAiSummary = {
    productId,
    summaryText: `Based on ${reviews.length} published reviews of the ${productTitle(productId).toLowerCase()}, with an average of ${average.toFixed(1)} out of 5. Reviewers praise ${themes.positive[0]?.toLowerCase() ?? "its design"}, and some raise concerns such as ${themes.critical[0]?.toLowerCase() ?? "durability"}.`,
    positiveThemes: themes.positive,
    criticalThemes: themes.critical,
    modelId: "sample-summary-model",
    sourceReviewCount: reviews.length,
    minRatingSeen: Math.min(...ratings),
    maxRatingSeen: Math.max(...ratings),
    inputHash,
    generatedAt: ctx.now(),
  };
  ctx.state.summaries.set(productId, summary);
  return out(summary);
}

function draftReply(
  state: State,
  reviewId: string,
  expectedSource?: ReplySource,
): AdminAiReplyDraft {
  const review = requireReplySource(state, reviewId, expectedSource);
  const name = firstName(review.authorDisplayName);
  const product = productTitle(review.productId).toLowerCase();
  const draftBody =
    review.decided.rating <= 3
      ? `Hi ${name}, thank you for the honest feedback on the ${product}. We are sorry it fell short and want to make it right. Please write to support@fieldworkgoods.example.com and we will help.`
      : `Hi ${name}, thank you for taking the time to review the ${product}. We are glad it is working well for you.`;
  return { draftBody, lint: lintMerchantReply(draftBody), requiresHumanApproval: true };
}

/** Sample reviews are written in English, so "English" answers `same_language` and the rest get a labelled stand-in. */
function translateReview(
  ctx: Ctx,
  reviewId: string,
  targetLang: Locale,
): AdminTranslateReviewResult {
  const review = requireDecided(ctx.state, reviewId);
  if (targetLang === "en")
    return { reviewId, targetLang, status: "same_language", sourceLang: "en" };
  return {
    reviewId,
    targetLang,
    status: "translated",
    cached: false,
    translation: {
      revision: review.decided.n,
      isTranslated: true,
      translatedFrom: "en",
      translatedTo: targetLang,
      title: review.decided.title === null ? null : `[${targetLang}] ${review.decided.title}`,
      body: `[${targetLang}] ${review.decided.body}`,
      provider: "sample-translation-model",
      createdAt: ctx.now(),
    },
  };
}

function moderateQuestion(
  ctx: Ctx,
  questionId: string,
  next: "published" | "hidden",
): AdminQaQuestion {
  const entry = ctx.state.questions.get(questionId) ?? fail(404, "not_found");
  if (next !== "published" && next !== "hidden") fail(422, "invalid_content");
  entry.question = {
    ...entry.question,
    state: next,
    publishedAt:
      next === "published" ? (entry.question.publishedAt ?? ctx.now()) : entry.question.publishedAt,
  };
  return out(entry.question);
}

function answerQuestion(
  ctx: Ctx,
  questionId: string,
  input: Parameters<ReviewsAdminClient["answerQuestion"]>[1],
): AdminQaAnswer {
  const entry = ctx.state.questions.get(questionId) ?? fail(404, "not_found");
  if (entry.question.state === "hidden") fail(409, "illegal_transition");
  const body = cleanBody(input.body, 2000);
  assertReplyAllowed(body, input.leadOverride);
  const answer: AdminQaListedAnswer = {
    id: nextId(ctx.state, "ans"),
    questionId,
    authorKind: "merchant",
    authorDisplayName: input.authorDisplayName?.trim() || "Fieldwork Goods",
    body,
    state: "published",
    createdAt: ctx.now(),
  };
  entry.answers.push(answer);
  const { id, authorKind, authorDisplayName, createdAt } = answer;
  return out({ id, authorKind, authorDisplayName, body, createdAt } satisfies AdminQaAnswer);
}

function updateAnswer(
  ctx: Ctx,
  answerId: string,
  patch: Parameters<ReviewsAdminClient["updateQaAnswer"]>[1],
): AdminQaListedAnswer {
  if (patch.body === undefined && patch.state === undefined) fail(400, "invalid_command");
  if (patch.state !== undefined && patch.state !== "published" && patch.state !== "hidden")
    fail(400, "invalid_command");
  for (const entry of ctx.state.questions.values()) {
    const index = entry.answers.findIndex((answer) => answer.id === answerId);
    const current = entry.answers[index];
    if (current === undefined) continue;
    if (current.state === "erased") fail(404, "not_found");
    if (patch.state === "published" && entry.question.state !== "published")
      fail(409, "illegal_transition", { reason: "question_not_published" });
    let body = current.body;
    if (patch.body !== undefined) {
      if (current.authorKind !== "merchant")
        fail(409, "illegal_transition", { reason: "answer_body_not_editable" });
      body = cleanBody(patch.body, 2000);
      refuseLintHits(body, undefined);
    }
    const updated: AdminQaListedAnswer = { ...current, body, state: patch.state ?? current.state };
    entry.answers[index] = updated;
    return out(updated);
  }
  return fail(404, "not_found");
}

function updateProgram(ctx: Ctx, input: AdminIncentiveProgramInput): AdminIncentiveProgram {
  const issues: ConfigValidationIssue[] = [];
  const next = parseIncentive(input, ctx.state.program, issues, "incentiveProgram", true);
  if (issues.length > 0) fail(422, "invalid_content", { issues });
  const candidate: AdminIncentiveProgram = {
    ...next,
    tenantId: SAMPLE_TENANT_ID,
    updatedAt: ctx.now(),
  };
  assertSampleConfigWithinLimits(
    configDocument(
      configResources(ctx.state.profile, candidate, stateReadOnlyResources(ctx.state)),
    ),
  );
  ctx.state.program = candidate;
  return out(ctx.state.program);
}

function issueIncentive(
  ctx: Ctx,
  reviewId: string,
):
  | {
      readonly issued: true;
      readonly alreadyIssued: boolean;
      readonly issuance: AdminIncentiveIssuance;
    }
  | { readonly issued: false; readonly reason: "program_disabled" | "media_required" } {
  const { state } = ctx;
  const review = requireDecided(state, reviewId);
  if (review.state !== "published") fail(409, "review_undecided");
  const existing = state.issuances.find((item) => item.reviewId === reviewId);
  if (existing !== undefined) return out({ issued: true, alreadyIssued: true, issuance: existing });
  if (!state.program.enabled) return { issued: false, reason: "program_disabled" };
  if (state.program.requireMedia && review.media.length === 0) {
    return { issued: false, reason: "media_required" };
  }
  const issuedAt = ctx.now();
  // The reward never depends on the review's rating (FTC 16 CFR 465 and 255).
  const issuance: AdminIncentiveIssuance = {
    id: nextId(state, "iss"),
    tenantId: SAMPLE_TENANT_ID,
    reviewId,
    rewardType: state.program.rewardType,
    rewardValue: state.program.rewardValue,
    currencyCode: state.program.currencyCode,
    couponCode: `${state.program.codePrefix}-${randomHex(3).toUpperCase()}`,
    externalDiscountId: null,
    provider: "sample",
    state: "issued",
    issuedAt,
    expiresAt: new Date(issuedAt.getTime() + state.program.expiresInDays * DAY_MS),
    revokedAt: null,
    erasedAt: null,
  };
  state.issuances.unshift(issuance);
  return out({ issued: true, alreadyIssued: false, issuance });
}

const WEBHOOK_TOPICS = [
  "review.submitted",
  "review.published",
  "review.rejected",
  "question.submitted",
  "question.published",
  "answer.published",
  "checkout.experiment_converted",
  "incentive.issued",
  "moderation.sla_breached",
  "moderation.flagged_day_3",
  "moderation.flagged_day_10",
] as const satisfies readonly OutboundWebhookTopic[];

function parseHttpsUrl(raw: unknown, field: string): URL {
  const url = typeof raw === "string" ? URL.parse(raw) : null;
  if (url === null || url.protocol !== "https:" || url.username !== "" || url.password !== "") {
    return fail(422, "invalid_content", { field, reason: "https_url_required" });
  }
  if (url.hash !== "")
    return fail(422, "invalid_content", { field, reason: "fragment_not_allowed" });
  return url;
}

function samplingFailure(error: SamplingValidationError): Rec {
  return { field: error.field, ...(error.reason ? { reason: error.reason } : {}) };
}

function findCampaign(state: State, campaignId: string): AdminSamplingCampaign {
  return state.samplingCampaigns.find((c) => c.id === campaignId) ?? fail(404, "not_found");
}

function withMetrics(state: State, campaign: AdminSamplingCampaign): AdminSamplingCampaign {
  const rows = state.samplingRecipients.filter((r) => r.campaignId === campaign.id);
  const count = (pick: (r: AdminSamplingRecipient) => boolean): number => rows.filter(pick).length;
  return {
    ...campaign,
    metrics: campaignMetrics(
      {
        enrolled: rows.length,
        shipped: count((r) => r.shippedAt !== null),
        invited: count((r) => r.invitedAt !== null),
        submitted: count((r) => r.submittedAt !== null),
        optedOut: count((r) => r.optedOutAt !== null),
      },
      0,
      0,
    ),
  };
}

function createWebhook(
  ctx: Ctx,
  input: Parameters<ReviewsAdminClient["createOutboundWebhook"]>[0],
): { readonly endpoint: AdminOutboundWebhookEndpoint; readonly signingSecret: string } {
  const validated = validateOutboundWebhookInput({
    url: input.url,
    topics: input.topics,
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
  });
  if (!validated.ok) fail(422, "invalid_content", { reason: validated.error });
  if (ctx.state.webhooks.length >= MAX_WEBHOOK_ENDPOINTS_PER_TENANT) {
    fail(422, "invalid_content", { reason: "endpoint_limit" });
  }
  const at = ctx.now();
  const endpoint: AdminOutboundWebhookEndpoint = {
    id: nextId(ctx.state, "whe"),
    url: validated.value.url,
    topics: validated.value.topics,
    enabled: validated.value.enabled,
    createdAt: at,
    updatedAt: at,
  };
  const nextWebhooks = [...ctx.state.webhooks, endpoint];
  assertSampleConfigWithinLimits(
    configDocument(
      configResources(
        ctx.state.profile,
        ctx.state.program,
        stateReadOnlyResources({ ...ctx.state, webhooks: nextWebhooks }),
      ),
    ),
  );
  ctx.state.webhooks.push(endpoint);
  return { endpoint: out(endpoint), signingSecret: `whsec_sample_${randomHex(16)}` };
}

function checkQuestionLimit(
  questions: readonly CustomQuestion[],
  addsQuestion: boolean,
  enablesQuestion: boolean,
) {
  const reason = questionLimitReason(
    { total: questions.length, enabled: questions.filter((q) => q.enabled).length },
    { addsQuestion, enablesQuestion },
  );
  if (reason) fail(400, "invalid_command", { reason });
}

function createCustomQuestion(ctx: Ctx, input: CustomQuestionInput): CustomQuestion {
  const parsed = parseCustomQuestionCreate(input);
  if (!parsed.ok)
    return fail(400, "invalid_command", { reason: "invalid_question", issues: parsed.error });
  const questions = ctx.state.customQuestions;
  if (questions.some((question) => question.attributeKey === parsed.value.attributeKey))
    fail(409, "command_conflict", { reason: "attribute_key_taken" });
  checkQuestionLimit(questions, true, parsed.value.enabled);
  const at = ctx.now();
  const question = {
    ...parsed.value,
    id: nextId(ctx.state, "cq"),
    createdAt: at,
    updatedAt: at,
  };
  questions.push(question);
  return out(question);
}

function updateCustomQuestion(
  ctx: Ctx,
  questionId: string,
  patch: CustomQuestionPatch,
): CustomQuestion {
  const questions = ctx.state.customQuestions;
  const index = questions.findIndex((question) => question.id === questionId);
  const current = questions[index];
  if (current === undefined) return fail(404, "not_found");
  const parsed = parseCustomQuestionPatch(current, patch);
  if (!parsed.ok)
    return fail(400, "invalid_command", { reason: "invalid_question", issues: parsed.error });
  checkQuestionLimit(questions, false, parsed.value.enabled && !current.enabled);
  const next = {
    ...parsed.value,
    id: current.id,
    createdAt: current.createdAt,
    updatedAt: ctx.now(),
  };
  questions[index] = next;
  return out(next);
}

function listCustomQuestions(state: State): readonly CustomQuestion[] {
  return out(
    state.customQuestions.toSorted(
      (a, b) => a.sortOrder - b.sortOrder || a.createdAt.getTime() - b.createdAt.getTime(),
    ),
  );
}

function requireIntegrationKind(raw: string): IntegrationKind {
  const kind = INTEGRATION_KINDS.find((known) => known === raw);
  return kind ?? fail(404, "not_found");
}

function saveIntegration(
  ctx: Ctx,
  rawKind: string,
  input: Parameters<ReviewsAdminClient["saveIntegration"]>[1],
): AdminIntegrationConnector {
  const kind = requireIntegrationKind(rawKind);
  if (typeof input.enabled !== "boolean") fail(422, "invalid_content", { field: "enabled" });
  const checked = validateIntegrationSettings(
    kind,
    input.settings as unknown as Record<string, unknown>,
  );
  if (!checked.ok) {
    fail(422, "invalid_content", { field: `settings.${Object.keys(checked.errors)[0]}` });
  }
  const { credential } = input;
  if (credential !== undefined && credential !== null) {
    if (typeof credential !== "string" || credential.trim() === "" || credential.length > 4096) {
      fail(422, "invalid_content", { field: "credential" });
    }
  }
  const existing = ctx.state.integrations.find((connector) => connector.kind === kind);
  const connector = {
    id: existing?.id ?? nextId(ctx.state, "int"),
    kind,
    enabled: input.enabled,
    settings: checked.settings,
    credentialSet:
      credential === undefined ? (existing?.credentialSet ?? false) : credential !== null,
    credentialSecretRef: credential === undefined ? (existing?.credentialSecretRef ?? null) : null,
    updatedAt: ctx.now(),
  } as AdminIntegrationConnector;
  const next = [...ctx.state.integrations.filter((item) => item.kind !== kind), connector];
  assertSampleConfigWithinLimits(
    configDocument(
      configResources(
        ctx.state.profile,
        ctx.state.program,
        stateReadOnlyResources({ ...ctx.state, integrations: next }),
      ),
    ),
  );
  ctx.state.integrations = next;
  return out(connector);
}

function createSubscription(
  ctx: Ctx,
  input: Parameters<ReviewsAdminClient["createBillingSubscription"]>[0],
): Awaited<ReturnType<ReviewsAdminClient["createBillingSubscription"]>> {
  if (!isPlanTier(input.planTier)) fail(422, "invalid_content", { field: "planTier" });
  parseHttpsUrl(input.returnUrl, "returnUrl");
  const trialDays = input.trialDays ?? 0;
  if (!Number.isInteger(trialDays) || trialDays < 0 || trialDays > 30) {
    fail(422, "invalid_content", { field: "trialDays" });
  }
  const chargeId = 1_000_000 + ctx.state.seq++;
  const at = ctx.now();
  const subscription: AdminBillingSubscription = {
    planTier: input.planTier,
    billingInterval: input.billingInterval,
    status: "pending",
    externalSubscriptionId: `sample-subscription-${chargeId}`,
    monthlyOrderLimit: PLAN_CATALOG[input.planTier].monthlyOrderLimit,
    currentPeriodEnd: null,
    updatedAt: at,
  };
  return {
    confirmationUrl: `https://${SHOP_DOMAIN}/admin/charges/${chargeId}/confirm_recurring_application_charge`,
    subscription,
  };
}

interface VariantTotals {
  readonly variantKey: string;
  readonly sessions: number;
  readonly orders: number;
  readonly revenueCents: number;
}

const EXPERIMENT_TOTALS: Readonly<Record<string, readonly VariantTotals[]>> = {
  "exp-trust-grid": [
    { variantKey: "control", sessions: 4120, orders: 412, revenueCents: 2_546_160 },
    { variantKey: "trust_grid", sessions: 4098, orders: 463, revenueCents: 2_889_120 },
  ],
  "exp-rating-banner": [
    { variantKey: "control", sessions: 6310, orders: 598, revenueCents: 3_667_000 },
    { variantKey: "rating_banner", sessions: 6288, orders: 652, revenueCents: 4_057_000 },
  ],
};

function erfc(x: number): number {
  const t = 1 / (1 + 0.3275911 * x);
  const poly =
    t *
    (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return poly * Math.exp(-x * x);
}

function liftMetrics(control: VariantTotals, variant: VariantTotals): VariantLiftMetrics {
  const rate = (row: VariantTotals): number => row.orders / row.sessions;
  const perSession = (row: VariantTotals): number => row.revenueCents / row.sessions;
  const aov = (row: VariantTotals): number => row.revenueCents / row.orders;
  const pooled = (control.orders + variant.orders) / (control.sessions + variant.sessions);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / control.sessions + 1 / variant.sessions));
  const z = (rate(variant) - rate(control)) / se;
  const pValue = erfc(Math.abs(z) / Math.SQRT2);
  const base = {
    variantKey: variant.variantKey,
    sessions: variant.sessions,
    orders: variant.orders,
    revenueCents: variant.revenueCents,
    completionRate: rate(variant),
    revenuePerSessionCents: perSession(variant),
    aovCents: aov(variant),
  };
  return {
    ...base,
    liftVsControl: {
      completionRateRelative: (rate(variant) - rate(control)) / rate(control),
      completionRateAbsolute: rate(variant) - rate(control),
      rpsRelative: (perSession(variant) - perSession(control)) / perSession(control),
      rpsDeltaCents: perSession(variant) - perSession(control),
      aovRelative: (aov(variant) - aov(control)) / aov(control),
      aovDeltaCents: aov(variant) - aov(control),
      completionZScore: z,
      completionPValue: pValue,
      rpsZScore: null,
      rpsPValue: null,
      bayesianProbToBeatControl: 1 - pValue / 2,
      isStatisticallySignificant: pValue < 0.05,
    },
  };
}

/** A plausible 30-day shape for a small store; the counts do not scale with `days`. */
function attributionSummary(now: Date, days: number): AdminAttributionSummary {
  if (!Number.isSafeInteger(days) || days < 1 || days > 365) fail(400, "invalid_command");
  const viewingSessions = 3110;
  const interactingSessions = 742;
  const influencedOrders = 64;
  return {
    days,
    from: new Date(now.getTime() - (days - 1) * DAY_MS).toISOString().slice(0, 10),
    to: now.toISOString().slice(0, 10),
    widgetViews: 4820,
    viewingSessions,
    interactingSessions,
    interactions: { filterUses: 318, mediaOpens: 402, qaViews: 190, reviewClicks: 655 },
    interactionRate: interactingSessions / viewingSessions,
    influencedOrders,
    viewOnlyOrders: 38,
    influencedRevenueCents: 523_400,
    currencyCode: "USD",
    influencedRevenueByCurrency: [{ currencyCode: "USD", cents: 523_400 }],
    influencedConversionRate: influencedOrders / interactingSessions,
    attributionWindowDays: 7,
    method: "interaction_within_7_days_engaged_line_items",
  };
}

function experimentLift(experimentId: string): CheckoutLiftReport {
  const totals = EXPERIMENT_TOTALS[experimentId] ?? fail(404, "not_found");
  const control = totals[0] ?? fail(404, "not_found");
  return {
    experimentId,
    currencyCode: "USD",
    controlVariantKey: control.variantKey,
    variants: totals.map((row) =>
      row === control
        ? {
            variantKey: row.variantKey,
            sessions: row.sessions,
            orders: row.orders,
            revenueCents: row.revenueCents,
            completionRate: row.orders / row.sessions,
            revenuePerSessionCents: row.revenueCents / row.sessions,
            aovCents: row.revenueCents / row.orders,
            liftVsControl: null,
          }
        : liftMetrics(control, row),
    ),
  };
}

function runImport(input: {
  readonly format: AdminImportFormat;
  readonly payload: string;
}): ImportReport {
  if (!ADMIN_IMPORT_FORMATS.some((format) => format === input.format)) {
    fail(422, "invalid_content", { field: "format" });
  }
  if (typeof input.payload !== "string" || input.payload.trim() === "") {
    fail(422, "invalid_content", { field: "payload" });
  }
  const lines = input.payload.split("\n").filter((line) => line.trim() !== "").length;
  const total = Math.max(8, lines - 1);
  const unmapped = 2;
  const conflicts = 1;
  const tombstoneSkipped = 1;
  const merged = 1;
  const created = total - unmapped - conflicts - tombstoneSkipped - merged;
  const publishedOnImport = Math.floor(created / 2);
  return {
    batchId: `import-${randomHex(4)}`,
    source: IMPORT_SOURCE[input.format],
    counts: {
      total,
      created,
      publishedOnImport,
      queuedForModeration: created - publishedOnImport,
      merged,
      remoderationOpened: 0,
      tombstoneSkipped,
      unmapped,
      conflicts,
    },
    unmapped: [
      {
        rowIndex: 3,
        reason: "Product handle copper-whisk does not match a product in this store.",
      },
      { rowIndex: 7, reason: "Row has no product handle, product id or SKU." },
    ],
    conflicts: [
      {
        rowIndex: 5,
        reason: "A review with the same reference already exists with different text.",
      },
    ],
    rejectedMediaUrls: [
      "http://images.example.com/photos/kettle-1.jpg",
      "https://192.0.2.10/photos/mug-2.png",
    ],
  };
}

/** Admin group routes address a group by its stable `groupKey`, never by its row id. */
function requireGroup(state: State, groupKey: string): ProductGroupRecord {
  for (const record of state.groups.values()) {
    if (record.group.groupKey === groupKey) return record;
  }
  return fail(404, "not_found");
}

function validateMembers(
  members: readonly { readonly productId: string; readonly role: ProductGroupMemberRole }[],
): void {
  for (const member of members) {
    if (!SAMPLE_PRODUCTS.some((product) => product.id === member.productId)) {
      fail(422, "invalid_reference", { productId: member.productId });
    }
  }
}

function addMembers(
  ctx: Ctx,
  record: ProductGroupRecord,
  members: readonly { readonly productId: string; readonly role: ProductGroupMemberRole }[],
  preserveExistingRoles = false,
): ProductGroup {
  validateMembers(members);
  const nextRoles = new Map(record.roles);
  for (const member of members) {
    if (preserveExistingRoles && nextRoles.has(member.productId)) continue;
    nextRoles.set(member.productId, member.role);
  }
  const nextGroup: ProductGroup = {
    ...record.group,
    productIds: [...nextRoles.keys()],
    updatedAt: ctx.now(),
  };
  const nextGroups = new Map(ctx.state.groups);
  nextGroups.set(nextGroup.id, { group: nextGroup, roles: nextRoles });
  assertSampleConfigWithinLimits(
    configDocument(
      configResources(
        ctx.state.profile,
        ctx.state.program,
        stateReadOnlyResources({ ...ctx.state, groups: nextGroups }),
      ),
    ),
  );
  record.roles = nextRoles;
  record.group = nextGroup;
  return out(record.group);
}

function upsertGroup(ctx: Ctx, input: UpsertProductGroupInput): ProductGroup {
  const { members: rawMembers, createOnly, ...group } = input;
  if (createOnly !== undefined && typeof createOnly !== "boolean") {
    fail(400, "invalid_command", { field: "createOnly" });
  }
  const { groupKey, scope, title } = refuseInvalid(() => parseProductGroupInput(group));
  const members =
    rawMembers === undefined ? [] : refuseInvalid(() => parseProductGroupMemberInput(rawMembers));
  const existing = [...ctx.state.groups.values()].find(
    (record) => record.group.groupKey === groupKey,
  );
  if (createOnly === true && existing) fail(409, "group_already_exists");
  validateMembers(members);
  const at = ctx.now();
  const nextRoles = new Map(existing?.roles ?? []);
  for (const member of members) nextRoles.set(member.productId, member.role);
  const nextGroup: ProductGroup = {
    id: existing?.group.id ?? nextId(ctx.state, "grp"),
    groupKey,
    scope,
    title,
    productIds: [...nextRoles.keys()],
    createdAt: existing?.group.createdAt ?? at,
    updatedAt: at,
  };
  const nextRecord: ProductGroupRecord = { group: nextGroup, roles: nextRoles };
  const nextGroups = new Map(ctx.state.groups);
  nextGroups.set(nextGroup.id, nextRecord);
  assertSampleConfigWithinLimits(
    configDocument(
      configResources(
        ctx.state.profile,
        ctx.state.program,
        stateReadOnlyResources({ ...ctx.state, groups: nextGroups }),
      ),
    ),
  );
  ctx.state.groups.set(nextGroup.id, nextRecord);
  return out(nextGroup);
}

function createShare(
  ctx: Ctx,
  groupKey: string,
  input: { readonly targetTenantId: string; readonly targetProductId: string },
): AdminProductGroupShare {
  const { group } = requireGroup(ctx.state, groupKey);
  if (input.targetTenantId.trim() === "" || input.targetProductId.trim() === "") {
    fail(422, "invalid_content");
  }
  const share: ProductGroupShare = {
    id: nextId(ctx.state, "share"),
    ownerTenantId: SAMPLE_TENANT_ID,
    groupId: group.id,
    targetTenantId: input.targetTenantId,
    targetProductId: input.targetProductId,
    status: "pending",
    acceptedAt: null,
    revokedAt: null,
    createdAt: ctx.now(),
  };
  ctx.state.outgoingShares.push(share);
  return out(share);
}

function replaceShare(
  shares: AdminProductGroupShare[],
  shareId: string,
  change: (share: AdminProductGroupShare) => AdminProductGroupShare,
): AdminProductGroupShare {
  const index = shares.findIndex((share) => share.id === shareId);
  const current = shares[index] ?? fail(404, "not_found");
  const next = change(current);
  shares[index] = next;
  return out(next);
}

function redactQuery(url: URL): string {
  return `${url.origin}${url.pathname}${url.search === "" ? "" : "?redacted"}`;
}

function upsertTarget(ctx: Ctx, input: AdminSyndicationTargetInput): AdminSyndicationTarget {
  const at = ctx.now();
  if (input.expectedUpdatedAt !== undefined) {
    parseExpectedUpdatedAt(input.expectedUpdatedAt);
  }
  const validated = validateSyndicationTargetInput({
    partner: input.partner,
    channel: input.channel,
    transport: input.transport,
    ...(input.endpointUrl !== undefined ? { endpointUrl: input.endpointUrl } : {}),
    ...(input.partnerAccountId !== undefined ? { partnerAccountId: input.partnerAccountId } : {}),
    ...(input.authHeaderName !== undefined ? { authHeaderName: input.authHeaderName } : {}),
    ...(input.credential !== undefined ? { credential: input.credential } : {}),
    ...(input.sftpHost !== undefined ? { sftpHost: input.sftpHost } : {}),
    ...(input.sftpPort !== undefined ? { sftpPort: input.sftpPort } : {}),
    ...(input.sftpUsername !== undefined ? { sftpUsername: input.sftpUsername } : {}),
    ...(input.sftpRemotePath !== undefined ? { sftpRemotePath: input.sftpRemotePath } : {}),
    ...(input.sftpHostKeySha256 !== undefined
      ? { sftpHostKeySha256: input.sftpHostKeySha256 }
      : {}),
    ...(input.sftpHostPublicKey !== undefined
      ? { sftpHostPublicKey: input.sftpHostPublicKey }
      : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    ...(input.expectedUpdatedAt !== undefined
      ? { expectedUpdatedAt: input.expectedUpdatedAt }
      : {}),
  });
  if (!validated.ok) {
    if (validated.error === "invalid_expected_updated_at") {
      fail(400, "invalid_command", { field: "expectedUpdatedAt" });
    }
    fail(422, "invalid_content", { reason: validated.error });
  }
  const parsed = validated.value;
  const index = ctx.state.targets.findIndex((target) => target.partner === parsed.partner);
  const current = ctx.state.targets[index];
  if (input.createOnly === true && current !== undefined) fail(409, "stale_revision");
  if (parsed.expectedUpdatedAt !== null) {
    if (current?.updatedAt.getTime() !== parsed.expectedUpdatedAt.getTime()) {
      fail(409, "stale_revision");
    }
  }
  const sftp = parsed.sftp;
  if (sftp !== null && parsed.credential === undefined && current?.sftp == null) {
    fail(422, "invalid_content", { reason: "sftp_private_key_required" });
  }
  const endpointUrl =
    sftp !== null
      ? `sftp://${sftp.host.includes(":") ? `[${sftp.host}]` : sftp.host}:${sftp.port}${sftp.remotePath}`
      : parsed.endpointUrl === null
        ? ((current?.sftp == null ? current?.endpointUrl : undefined) ??
          fail(422, "invalid_content", { field: "endpointUrl" }))
        : redactQuery(new URL(parsed.endpointUrl));
  const hasCredential =
    parsed.credential === undefined
      ? (current?.hasCredential ?? false)
      : parsed.credential !== null;
  const next: AdminSyndicationTarget = {
    id: current?.id ?? nextId(ctx.state, "tgt"),
    partner: parsed.partner,
    channel: parsed.channel,
    transport: parsed.transport,
    endpointUrl,
    partnerAccountId: parsed.partnerAccountId,
    authHeaderName: parsed.authHeaderName,
    hasCredential,
    sftp:
      sftp === null
        ? null
        : {
            host: sftp.host,
            port: sftp.port,
            username: sftp.username,
            remotePath: sftp.remotePath,
            hostKeySha256: sftp.hostKeySha256,
          },
    enabled: parsed.enabled,
    createdAt: current?.createdAt ?? at,
    updatedAt: current === undefined ? at : advancedUpdatedAt(at, current.updatedAt),
  };
  const nextTargets = [...ctx.state.targets];
  if (current === undefined) nextTargets.push(next);
  else nextTargets[index] = next;
  assertSampleConfigWithinLimits(
    configDocument(
      configResources(
        ctx.state.profile,
        ctx.state.program,
        stateReadOnlyResources({ ...ctx.state, targets: nextTargets }),
      ),
    ),
  );
  if (current === undefined) ctx.state.targets.push(next);
  else ctx.state.targets[index] = next;
  return out(next);
}

function requireTarget(state: State, targetId: string): AdminSyndicationTarget {
  return state.targets.find((target) => target.id === targetId) ?? fail(404, "not_found");
}

function enqueueDelivery(
  ctx: Ctx,
  input: { readonly targetId: string; readonly batchKey: string },
): Awaited<ReturnType<ReviewsAdminClient["enqueueSyndicationDelivery"]>> {
  requireTarget(ctx.state, input.targetId);
  const batchKey = input.batchKey.trim();
  if (batchKey === "" || batchKey.length > 200) fail(422, "invalid_content", { field: "batchKey" });
  const existing = ctx.state.deliveries.find(
    (delivery) => delivery.targetId === input.targetId && delivery.batchKey === batchKey,
  );
  if (existing !== undefined) {
    return {
      deliveryId: existing.id,
      duplicate: true,
      reviewCount: existing.reviewCount,
      payloadSha256: existing.payloadSha256,
    };
  }
  const at = ctx.now();
  const reviewCount = publishedFor(ctx.state).length;
  const delivery: AdminSyndicationDelivery = {
    id: nextId(ctx.state, "sd"),
    targetId: input.targetId,
    batchKey,
    status: "pending",
    reviewCount,
    payloadSha256: digestHex(`${input.targetId}:${batchKey}`),
    payloadBytes: reviewCount * 480,
    attempts: 0,
    nextAttemptAt: at,
    lastHttpStatus: null,
    lastError: null,
    createdAt: at,
    deliveredAt: null,
  };
  ctx.state.deliveries.unshift(delivery);
  return {
    deliveryId: delivery.id,
    duplicate: false,
    reviewCount,
    payloadSha256: delivery.payloadSha256,
  };
}

function dispatchDeliveries(
  ctx: Ctx,
  limit: number | undefined,
): Awaited<ReturnType<ReviewsAdminClient["dispatchSyndicationDeliveries"]>> {
  const max = readLimit(limit, 25, 100);
  const at = ctx.now();
  const due = ctx.state.deliveries
    .filter((delivery) => delivery.status === "pending")
    .slice(0, max);
  let delivered = 0;
  let retried = 0;
  for (const delivery of due) {
    const target = ctx.state.targets.find((candidate) => candidate.id === delivery.targetId);
    const index = ctx.state.deliveries.indexOf(delivery);
    const ok = target?.enabled === true;
    ctx.state.deliveries[index] = {
      ...delivery,
      status: ok ? "delivered" : "failed",
      attempts: delivery.attempts + 1,
      lastHttpStatus: ok && target?.transport !== "sftp_direct" ? 202 : null,
      lastError: ok ? null : "target_disabled",
      deliveredAt: ok ? at : null,
    };
    if (ok) delivered += 1;
    else retried += 1;
  }
  return { claimed: due.length, delivered, retried, deadLettered: 0 };
}

function gsrEligibility(state: State): AdminGsrEligibility {
  const published = publishedFor(state);
  const average =
    published.length === 0
      ? null
      : published.reduce((sum, review) => sum + review.rating, 0) / published.length;
  const issues = published.length < 100 ? [`insufficient_reviews:${published.length}<100`] : [];
  return {
    eligible: issues.length === 0,
    reviewCount12m: published.length,
    averageRating: average,
    issues,
  };
}

function syndicationAnalytics(state: State, now: Date, days = 30): AdminSyndicationAnalytics {
  if (!Number.isSafeInteger(days) || days < 1 || days > 365) {
    fail(400, "invalid_command", { field: "days" });
  }
  const since = now.getTime() - days * DAY_MS;
  const inWindow = (delivery: AdminSyndicationDelivery) => delivery.createdAt.getTime() >= since;
  return out({
    windowDays: days,
    generatedAt: now,
    partners: state.targets.map((target) => {
      const own = state.deliveries.filter((delivery) => delivery.targetId === target.id);
      const windowed = own.filter(inWindow);
      const count = (status: AdminSyndicationDelivery["status"]) =>
        windowed.filter((delivery) => delivery.status === status).length;
      const deliveries = {
        delivered: count("delivered"),
        failed: count("failed"),
        deadLetter: count("dead_letter"),
        pending: count("pending"),
      };
      const attempted = deliveries.delivered + deliveries.failed + deliveries.deadLetter;
      const delivered = own
        .filter((delivery) => delivery.status === "delivered" && delivery.deliveredAt !== null)
        .toSorted((a, b) => (b.deliveredAt?.getTime() ?? 0) - (a.deliveredAt?.getTime() ?? 0));
      return {
        targetId: target.id,
        partner: target.partner,
        channel: target.channel,
        transport: target.transport,
        enabled: target.enabled,
        deliveries,
        successRate: attempted === 0 ? null : deliveries.delivered / attempted,
        reviewsSyndicated: delivered[0]?.reviewCount ?? null,
        removalBatchesDelivered: 0,
        lastSuccessfulSyncAt: delivered[0]?.deliveredAt ?? null,
      };
    }),
    feeds: FEED_CHANNELS.map((channel) => {
      const rotated = state.feedRotatedAt.get(channel) ?? null;
      return {
        channel,
        pullCount: rotated === null ? 0 : 4,
        reviewsLastPull: rotated === null ? null : publishedFor(state).length,
        lastPulledAt: rotated === null ? null : new Date(now.getTime() - 3 * HOUR_MS),
      };
    }),
  });
}

function feedStatus(state: State): Readonly<Record<SyndicationChannel, AdminFeedChannelStatus>> {
  const count = publishedFor(state).length;
  const channel = (name: SyndicationChannel): AdminFeedChannelStatus => {
    const lastRotatedAt = state.feedRotatedAt.get(name) ?? null;
    return { configured: lastRotatedAt !== null, lastRotatedAt, publishedReviewCount: count };
  };
  return out({
    google_v2_4: channel("google_v2_4"),
    meta_commerce: channel("meta_commerce"),
    tiktok_shop: channel("tiktok_shop"),
    retail_syndication: channel("retail_syndication"),
  });
}

const FEED_CHANNELS: readonly SyndicationChannel[] = [
  "google_v2_4",
  "meta_commerce",
  "tiktok_shop",
  "retail_syndication",
];

function rotateFeed(ctx: Ctx, channel: SyndicationChannel): FeedTokenRotation {
  if (!FEED_CHANNELS.some((known) => known === channel)) fail(404, "not_found");
  ctx.state.feedRotatedAt.set(channel, ctx.now());
  const token = `sfeed_sample_${randomHex(12)}`;
  return { channel, token, path: `/v1/feeds/${channel}/${token}` };
}

interface Reader {
  bool(raw: Rec, key: string, fallback: boolean): boolean;
  int(raw: Rec, key: string, fallback: number, min: number, max: number): number;
  text(
    raw: Rec,
    key: string,
    fallback: string | null,
    max: number,
    pattern?: RegExp,
  ): string | null;
  choice<T extends string>(raw: Rec, key: string, fallback: T, allowed: readonly T[]): T;
  strings(raw: Rec, key: string, fallback: readonly string[], maxItems: number): readonly string[];
}

function reader(issues: ConfigValidationIssue[], path: string): Reader {
  const bad = (key: string, message: string): void => {
    issues.push({ path: `${path}.${key}`, code: "invalid_value", message });
  };
  return {
    bool(raw, key, fallback) {
      const value = raw[key];
      if (value === undefined) return fallback;
      if (typeof value === "boolean") return value;
      bad(key, "Use true or false.");
      return fallback;
    },
    int(raw, key, fallback, min, max) {
      const value = raw[key];
      if (value === undefined) return fallback;
      if (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max) {
        return value;
      }
      bad(key, `Use a whole number from ${min} to ${max}.`);
      return fallback;
    },
    text(raw, key, fallback, max, pattern) {
      const value = raw[key];
      if (value === undefined) return fallback;
      if (value === null) return null;
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed === "") return null;
        if (trimmed.length <= max && (pattern === undefined || pattern.test(trimmed))) {
          return trimmed;
        }
      }
      bad(key, "Use a shorter value in the expected format.");
      return fallback;
    },
    choice(raw, key, fallback, allowed) {
      const value = raw[key];
      if (value === undefined) return fallback;
      const hit = allowed.find((option) => option === value);
      if (hit !== undefined) return hit;
      bad(key, `Use one of: ${allowed.join(", ")}.`);
      return fallback;
    },
    strings(raw, key, fallback, maxItems) {
      const value = raw[key];
      if (value === undefined) return fallback;
      if (
        Array.isArray(value) &&
        value.length <= maxItems &&
        value.every((item): item is string => typeof item === "string" && item.length <= 128)
      ) {
        return value;
      }
      bad(key, `Use a list of up to ${maxItems} short values.`);
      return fallback;
    },
  };
}

function sectionOf(input: Rec, key: string, issues: ConfigValidationIssue[]): Rec {
  const value = input[key];
  if (value === undefined) return {};
  if (isRecord(value)) return value;
  issues.push({ path: key, code: "invalid_value", message: "Expected an object." });
  return {};
}

const DOMAIN_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const SECRET_SLOT_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
const REQUEST_POLICY_SAFE_PROFILE_KEYS = new Set([
  "senderName",
  "senderDomain",
  "postalAddress",
  "excludedProductIds",
  "emailTemplate",
  "sms",
]);
const REQUEST_POLICY_SAFE_CONFIG_KEYS = new Set([
  "sender_name",
  "sender_domain",
  "postal_address",
  "excluded_product_ids",
  "email_template",
  "sms",
]);

const HOST_PROFILE_KEYS = [
  "kind",
  "shopDomain",
  "deployment",
  "storefrontBaseUrl",
  "secretSlots",
] as const;
const HOST_SECRET_SLOT_KEYS = [
  "hostClientSecretSlot",
  "checkoutSigningSecretSlot",
  "revalidateSecretSlot",
] as const;
const PUBLISH_POLICY_KEYS = [
  "checks",
  "auto_publish_clean",
  "decision_sla_hours",
  "deadline_days",
] as const;
const REQUEST_POLICY_PROFILE_KEYS = [
  "enabled",
  "delayBasis",
  "delayDays",
  "fallbackDays",
  "reminders",
  "reminderDelayDays",
  "dedupWindowDays",
  "maxProductsPerRequest",
  "consentMode",
  "excludedProductIds",
  "senderName",
  "senderDomain",
  "postalAddress",
  "senderAdapter",
  "emailTemplate",
  "sms",
] as const;
const WIDGETS_PROFILE_KEYS = [
  "defaultSort",
  "defaultLocale",
  "pageSize",
  "showVerifiedBadge",
  "showPhotos",
  "richSnippetsProductJsonLd",
  "richSnippetsStoreReviewsJsonLd",
  "metafieldSyncEnabled",
  "theme",
] as const;
const INCENTIVE_PROFILE_KEYS = [
  "enabled",
  "rewardType",
  "rewardValue",
  "currencyCode",
  "minOrderCents",
  "codePrefix",
  "expiresInDays",
  "requireMedia",
  "disclosureText",
] as const;
const INCENTIVE_UPDATE_KEYS = [...INCENTIVE_PROFILE_KEYS, "tenantId", "updatedAt"] as const;
const INCENTIVE_RATING_GATE_TOKENS: ReadonlySet<string> = new Set([
  "rating",
  "ratings",
  "star",
  "stars",
  "sentiment",
  "positive",
  "negative",
  "threshold",
]);

function rejectUnknownKeys(
  raw: Rec,
  allowed: readonly string[],
  prefix: string,
  issues: ConfigValidationIssue[],
  message = "This field is not supported.",
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      issues.push({
        path: prefix === "" ? key : `${prefix}.${key}`,
        code: "UNKNOWN_KEY",
        message,
      });
    }
  }
}

function findIncentiveRatingGatePath(raw: unknown, prefix: string): string | null {
  const stack: Array<{ readonly node: unknown; readonly path: string; readonly depth: number }> = [
    { node: raw, path: prefix, depth: 0 },
  ];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.depth > MAX_JSON_DEPTH || typeof cur.node !== "object" || cur.node === null) continue;
    for (const [key, val] of Object.entries(cur.node)) {
      const nextPath = `${cur.path}.${key}`;
      const tokens = key
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
      if (tokens.some((token) => INCENTIVE_RATING_GATE_TOKENS.has(token))) {
        return nextPath;
      }
      stack.push({ node: val, path: nextPath, depth: cur.depth + 1 });
    }
  }
  return null;
}

function checkPlainTextValue(
  raw: unknown,
  min: number,
  max: number,
  fallback: string | null,
  path: string,
  issues: ConfigValidationIssue[],
): string | null {
  if (raw === undefined) return fallback;
  if (raw === null) return null;
  const checked = validateProfilePlainText(raw, min, max);
  if (!checked.ok) {
    issues.push({
      path,
      code: "invalid_value",
      message: `Use plain text from ${min} to ${max} characters without disallowed control characters.`,
    });
    return fallback;
  }
  return checked.value;
}

function checkStorefrontUrl(
  raw: unknown,
  fallback: string | null,
  path: string,
  issues: ConfigValidationIssue[],
): string | null {
  if (raw === undefined) return fallback;
  if (raw === null) return null;
  if (typeof raw !== "string" || raw.trim() === "") {
    issues.push({ path, code: "INVALID_URL", message: "Use an https:// storefront URL." });
    return fallback;
  }
  const checked = validateHttpsMediaUrl(raw.trim());
  if (!checked.ok || checked.url.hash || checked.url.search) {
    issues.push({
      path,
      code: "INVALID_URL",
      message: "Storefront URL must be a clean https:// URL with no query string or fragment.",
    });
    return fallback;
  }
  return checked.url.origin + trimTrailingSlashes(checked.url.pathname);
}

function parseHost(
  raw: Rec,
  base: HostBindingConfig,
  issues: ConfigValidationIssue[],
): HostBindingConfig {
  rejectUnknownKeys(raw, HOST_PROFILE_KEYS, "host", issues);
  const read = reader(issues, "host");
  const slots = sectionOf(raw, "secretSlots", issues);
  rejectUnknownKeys(slots, HOST_SECRET_SLOT_KEYS, "host.secretSlots", issues);
  const slot = reader(issues, "host.secretSlots");

  let shopDomain = base.shopDomain;
  if (raw.shopDomain !== undefined) {
    if (raw.shopDomain === null) {
      shopDomain = null;
    } else if (typeof raw.shopDomain === "string" && DOMAIN_PATTERN.test(raw.shopDomain.trim())) {
      shopDomain = raw.shopDomain.trim().toLowerCase();
    } else {
      issues.push({
        path: "host.shopDomain",
        code: "INVALID_DOMAIN",
        message: "Use null or a valid domain.",
      });
    }
  }

  let deployment = base.deployment;
  if (raw.deployment !== undefined) {
    if (raw.deployment === null) {
      deployment = null;
    } else if (typeof raw.deployment === "string" && DEPLOYMENT_SLUG_PATTERN.test(raw.deployment)) {
      deployment = raw.deployment;
    } else {
      issues.push({
        path: "host.deployment",
        code: "INVALID_SLUG",
        message: "Use null or a safe deployment slug without spaces.",
      });
    }
  }

  return {
    kind: read.choice(raw, "kind", base.kind, ["shopify", "commerce"]),
    shopDomain,
    deployment,
    storefrontBaseUrl: checkStorefrontUrl(
      raw.storefrontBaseUrl,
      base.storefrontBaseUrl,
      "host.storefrontBaseUrl",
      issues,
    ),
    secretSlots: {
      hostClientSecretSlot: slot.text(
        slots,
        "hostClientSecretSlot",
        base.secretSlots.hostClientSecretSlot,
        64,
        SECRET_SLOT_PATTERN,
      ),
      checkoutSigningSecretSlot: slot.text(
        slots,
        "checkoutSigningSecretSlot",
        base.secretSlots.checkoutSigningSecretSlot,
        64,
        SECRET_SLOT_PATTERN,
      ),
      revalidateSecretSlot: slot.text(
        slots,
        "revalidateSecretSlot",
        base.secretSlots.revalidateSecretSlot,
        64,
        SECRET_SLOT_PATTERN,
      ),
    },
  };
}

function parsePublishPolicy(
  raw: Rec,
  base: PublishPolicyConfig,
  issues: ConfigValidationIssue[],
): PublishPolicyConfig {
  for (const path of findForbiddenSignals(raw, "publishPolicy")) {
    issues.push({
      path,
      code: "FORBIDDEN_SIGNAL",
      message: "FTC 16 CFR 465 forbids moderation rules naming rating or sentiment signals.",
    });
  }
  rejectUnknownKeys(raw, PUBLISH_POLICY_KEYS, "publishPolicy", issues);
  const read = reader(issues, "publishPolicy");
  const checks = sectionOf(raw, "checks", issues);
  rejectUnknownKeys(checks, FLAG_CHECKS, "publishPolicy.checks", issues);
  const check = reader(issues, "publishPolicy.checks");
  return {
    checks: {
      profanity: check.bool(checks, "profanity", base.checks.profanity),
      personal_info: check.bool(checks, "personal_info", base.checks.personal_info),
      spam_links: check.bool(checks, "spam_links", base.checks.spam_links),
      duplicate: check.bool(checks, "duplicate", base.checks.duplicate),
    },
    auto_publish_clean: read.bool(raw, "auto_publish_clean", base.auto_publish_clean),
    decision_sla_hours: read.int(raw, "decision_sla_hours", base.decision_sla_hours, 1, 336),
    deadline_days: read.int(raw, "deadline_days", base.deadline_days, 1, 14),
  };
}

function parseRequestPolicy(
  raw: Rec,
  base: RequestPolicyConfig,
  issues: ConfigValidationIssue[],
): RequestPolicyConfig {
  const filtered = Object.fromEntries(
    Object.entries(raw).filter(([key]) => !REQUEST_POLICY_SAFE_PROFILE_KEYS.has(key)),
  );
  for (const path of findForbiddenSignals(filtered, "requestPolicy")) {
    issues.push({
      path,
      code: "FORBIDDEN_SIGNAL",
      message: "FTC 16 CFR 465 forbids request rules naming rating, sentiment, or refund signals.",
    });
  }
  rejectUnknownKeys(raw, REQUEST_POLICY_PROFILE_KEYS, "requestPolicy", issues);
  const read = reader(issues, "requestPolicy");
  const enabled = read.bool(raw, "enabled", base.enabled);

  let excludedProductIds = [...base.excludedProductIds];
  if (raw.excludedProductIds !== undefined) {
    if (!Array.isArray(raw.excludedProductIds)) {
      issues.push({
        path: "requestPolicy.excludedProductIds",
        code: "invalid_value",
        message: "Expected an array of safe product keys.",
      });
    } else {
      const dedup = new Set<string>();
      for (const item of raw.excludedProductIds) {
        if (typeof item !== "string" || !isSafeKey(item)) {
          issues.push({
            path: "requestPolicy.excludedProductIds",
            code: "invalid_value",
            message: "Excluded product IDs must be safe keys.",
          });
        } else {
          dedup.add(item);
        }
      }
      excludedProductIds = [...dedup].toSorted();
    }
  } else {
    excludedProductIds = [...new Set(excludedProductIds)].toSorted();
  }

  const senderName = checkPlainTextValue(
    raw.senderName,
    1,
    100,
    base.senderName,
    "requestPolicy.senderName",
    issues,
  );

  let senderDomain = base.senderDomain;
  if (raw.senderDomain !== undefined) {
    if (raw.senderDomain === null) {
      senderDomain = null;
    } else if (
      typeof raw.senderDomain === "string" &&
      DOMAIN_PATTERN.test(raw.senderDomain.trim())
    ) {
      senderDomain = raw.senderDomain.trim().toLowerCase();
    } else {
      issues.push({
        path: "requestPolicy.senderDomain",
        code: "invalid_value",
        message: "Use null or a valid domain.",
      });
    }
  }

  const postalAddress = checkPlainTextValue(
    raw.postalAddress,
    5,
    240,
    base.postalAddress,
    "requestPolicy.postalAddress",
    issues,
  );

  if (enabled) {
    if (!postalAddress || postalAddress.trim().length < 5) {
      issues.push({
        path: "requestPolicy.postalAddress",
        code: "invalid_value",
        message: "A postal address is required before enabling review requests.",
      });
    }
    if (!senderName || senderName.trim().length === 0) {
      issues.push({
        path: "requestPolicy.senderName",
        code: "invalid_value",
        message: "A sender name is required before enabling review requests.",
      });
    }
  }

  const templateIssues: string[] = [];
  const emailTemplate = parseEmailTemplate(
    raw.emailTemplate,
    base.emailTemplate,
    "requestPolicy.emailTemplate",
    templateIssues,
  );
  for (const message of templateIssues) {
    issues.push({ path: "requestPolicy.emailTemplate", code: "invalid_value", message });
  }
  const smsIssues: string[] = [];
  const sms = parseSmsSettings(raw.sms, base.sms, "requestPolicy.sms", smsIssues);
  for (const message of smsIssues) {
    issues.push({ path: "requestPolicy.sms", code: "invalid_value", message });
  }

  return {
    enabled,
    delayBasis: read.choice(raw, "delayBasis", base.delayBasis, ["delivered", "fulfilled"]),
    delayDays: read.int(raw, "delayDays", base.delayDays, 0, 365),
    fallbackDays: read.int(raw, "fallbackDays", base.fallbackDays, 0, 365),
    reminders: read.int(raw, "reminders", base.reminders, 0, 2),
    reminderDelayDays: read.int(raw, "reminderDelayDays", base.reminderDelayDays, 1, 90),
    dedupWindowDays: read.int(raw, "dedupWindowDays", base.dedupWindowDays, 1, 90),
    maxProductsPerRequest: read.int(raw, "maxProductsPerRequest", base.maxProductsPerRequest, 1, 7),
    consentMode: read.choice(raw, "consentMode", base.consentMode, [
      "subscribed_only",
      "existing_customer_optout",
    ]),
    excludedProductIds,
    senderName,
    senderDomain,
    postalAddress,
    senderAdapter: read.choice(raw, "senderAdapter", base.senderAdapter, [
      "capture",
      "ses_tenant",
      "resend",
      "klaviyo_event",
      "campaigns",
    ]),
    ...(emailTemplate ? { emailTemplate } : {}),
    ...(sms ? { sms } : {}),
  };
}

function parseWidgets(
  raw: Rec,
  base: WidgetsConfig,
  issues: ConfigValidationIssue[],
): WidgetsConfig {
  rejectUnknownKeys(raw, WIDGETS_PROFILE_KEYS, "widgets", issues);
  const read = reader(issues, "widgets");
  if (
    raw.richSnippetsStoreReviewsJsonLd !== undefined &&
    raw.richSnippetsStoreReviewsJsonLd !== false
  ) {
    issues.push({
      path: "widgets.richSnippetsStoreReviewsJsonLd",
      code: "invalid_value",
      message: "Store review snippets are not supported.",
    });
  }
  const themeIssues: string[] = [];
  const theme = parseWidgetTheme(raw.theme, base.theme, "widgets.theme", themeIssues);
  for (const message of themeIssues) {
    issues.push({ path: "widgets.theme", code: "invalid_value", message });
  }
  const defaultLocale = raw.defaultLocale === undefined ? base.defaultLocale : raw.defaultLocale;
  if (defaultLocale !== undefined && !isLocale(defaultLocale)) {
    issues.push({
      path: "widgets.defaultLocale",
      code: "invalid_value",
      message: `Use one of: ${SUPPORTED_LOCALES.join(", ")}.`,
    });
  }
  return {
    defaultSort: read.choice(raw, "defaultSort", base.defaultSort, ["most_recent"]),
    ...(isLocale(defaultLocale) ? { defaultLocale } : {}),
    pageSize: read.int(raw, "pageSize", base.pageSize, 1, 50),
    showVerifiedBadge: read.bool(raw, "showVerifiedBadge", base.showVerifiedBadge),
    showPhotos: read.bool(raw, "showPhotos", base.showPhotos),
    richSnippetsProductJsonLd: read.bool(
      raw,
      "richSnippetsProductJsonLd",
      base.richSnippetsProductJsonLd,
    ),
    richSnippetsStoreReviewsJsonLd: false,
    metafieldSyncEnabled: read.bool(raw, "metafieldSyncEnabled", base.metafieldSyncEnabled),
    ...(theme ? { theme } : {}),
  };
}

function rejectUnknownFields(
  raw: Rec,
  allowed: readonly string[],
  prefix: string,
  issues: ConfigValidationIssue[],
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      issues.push({
        path: `${prefix}.${key}`,
        code: "unknown_field",
        message: "This field is not part of the checkout configuration.",
      });
    }
  }
}

function verifyStandaloneTrustGridIcons(
  blocks: readonly { readonly block: unknown }[],
  prefix: string,
  issues: ConfigValidationIssue[],
): void {
  for (let i = 0; i < blocks.length; i++) {
    const spec = blocks[i]?.block;
    if (!isRecord(spec) || spec.type !== "trust_grid" || !Array.isArray(spec.items)) continue;
    for (let j = 0; j < spec.items.length; j++) {
      const item = spec.items[j];
      if (!isRecord(item) || !isRecord(item.icon) || typeof item.icon.url !== "string") continue;
      const iconPath = `${prefix}[${i}].block.items[${j}].icon.url`;
      const checked = validateHttpsMediaUrl(item.icon.url);
      if (!checked.ok) {
        issues.push({
          path: iconPath,
          code:
            checked.reason === "credentials_in_url"
              ? "RAW_SECRET_FORBIDDEN"
              : "INVALID_CHECKOUT_CRO",
          message: `${iconPath} rejected (${checked.reason}).`,
        });
        continue;
      }
      const secretParam = findSecretQueryParam(checked.url);
      if (secretParam) {
        issues.push({
          path: iconPath,
          code: "RAW_SECRET_FORBIDDEN",
          message: `${iconPath} must not carry credentials in query parameter "${secretParam}".`,
        });
      }
    }
  }
}

function normalizeHexColor(value: unknown): unknown {
  return typeof value === "string" && /^#[0-9A-Fa-f]{6}$/.test(value) ? value.toUpperCase() : value;
}

function normalizeAssetIconUrl(value: unknown): unknown {
  if (typeof value !== "string" || value.includes("#") || /\p{Cc}/u.test(value)) return value;
  const parsed = URL.parse(value);
  if (!parsed || parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
    return value;
  }
  return parsed.origin + parsed.pathname + parsed.search;
}

function normalizeStandaloneBlockSpec(raw: unknown): unknown {
  if (!isRecord(raw) || typeof raw.type !== "string") return raw;
  switch (raw.type) {
    case "rating_banner":
      return {
        ...raw,
        scoreMode: raw.scoreMode === undefined ? "live" : raw.scoreMode,
        minReviewsToShow: raw.minReviewsToShow === undefined ? 1 : raw.minReviewsToShow,
        countFormat: raw.countFormat ?? "exact",
        ...(raw.starColor !== undefined ? { starColor: normalizeHexColor(raw.starColor) } : {}),
        ...(typeof raw.labelTemplate === "string"
          ? { labelTemplate: raw.labelTemplate.trim() }
          : {}),
        ...(raw.backgroundColor !== undefined
          ? { backgroundColor: normalizeHexColor(raw.backgroundColor) }
          : {}),
        ...(raw.backgroundEndColor !== undefined
          ? { backgroundEndColor: normalizeHexColor(raw.backgroundEndColor) }
          : {}),
        ...(raw.borderColor !== undefined
          ? { borderColor: normalizeHexColor(raw.borderColor) }
          : {}),
        ...(raw.textColor !== undefined ? { textColor: normalizeHexColor(raw.textColor) } : {}),
      };
    case "quote_card":
      return {
        ...raw,
        ...(typeof raw.heading === "string" ? { heading: raw.heading.trim() } : {}),
        matchMode: raw.matchMode ?? "cart_product_first",
        verifiedOnly: raw.verifiedOnly ?? true,
        minRating: raw.minRating ?? 5,
        maxBodyChars: raw.maxBodyChars === undefined ? 180 : raw.maxBodyChars,
        ...(raw.backgroundColor !== undefined
          ? { backgroundColor: normalizeHexColor(raw.backgroundColor) }
          : {}),
        ...(raw.borderColor !== undefined
          ? { borderColor: normalizeHexColor(raw.borderColor) }
          : {}),
        ...(raw.textColor !== undefined ? { textColor: normalizeHexColor(raw.textColor) } : {}),
      };
    case "trust_grid":
      return {
        ...raw,
        ...(Array.isArray(raw.items)
          ? {
              items: raw.items.map((item) =>
                isRecord(item)
                  ? {
                      ...item,
                      ...(isRecord(item.icon)
                        ? {
                            icon: {
                              ...item.icon,
                              ...(item.icon.url !== undefined
                                ? { url: normalizeAssetIconUrl(item.icon.url) }
                                : {}),
                              ...(typeof item.icon.alt === "string"
                                ? { alt: item.icon.alt.trim() }
                                : {}),
                            },
                          }
                        : {}),
                      ...(typeof item.title === "string" ? { title: item.title.trim() } : {}),
                      ...(typeof item.subtitle === "string"
                        ? { subtitle: item.subtitle.trim() }
                        : {}),
                    }
                  : item,
              ),
            }
          : {}),
      };
    case "callout_banner":
      return {
        ...raw,
        ...(typeof raw.title === "string" ? { title: raw.title.trim() } : {}),
        ...(typeof raw.body === "string" ? { body: raw.body.trim() } : {}),
      };
    default:
      return raw;
  }
}

function normalizeStandaloneExperiment(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const variants = Array.isArray(raw.variants)
    ? raw.variants
        .map((variant) => {
          if (!isRecord(variant)) return variant;
          const blocks = Array.isArray(variant.blocks)
            ? variant.blocks
                .map((vb) =>
                  isRecord(vb) ? { ...vb, block: normalizeStandaloneBlockSpec(vb.block) } : vb,
                )
                .toSorted((a, b) => {
                  if (!isRecord(a) || !isRecord(b)) return 0;
                  const ao = typeof a.order === "number" ? a.order : 0;
                  const bo = typeof b.order === "number" ? b.order : 0;
                  const aid = typeof a.id === "string" ? a.id : "";
                  const bid = typeof b.id === "string" ? b.id : "";
                  return ao - bo || compareCodeUnits(aid, bid);
                })
            : variant.blocks;
          return { ...variant, blocks };
        })
        .toSorted((a, b) => {
          if (!isRecord(a) || !isRecord(b)) return 0;
          const ak = typeof a.variantKey === "string" ? a.variantKey : "";
          const bk = typeof b.variantKey === "string" ? b.variantKey : "";
          return compareCodeUnits(ak, bk);
        })
    : raw.variants;
  return {
    ...raw,
    ...(typeof raw.name === "string" ? { name: raw.name.trim() } : {}),
    winnerVariantKey: raw.winnerVariantKey === undefined ? null : raw.winnerVariantKey,
    variants,
  };
}

function parseStandaloneCheckoutCro(
  raw: Rec,
  base: CheckoutCroConfig,
  issues: ConfigValidationIssue[],
): CheckoutCroConfig {
  rejectUnknownFields(raw, ["blocks", "experiments"], "checkoutCro", issues);
  const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

  let blocks: readonly CheckoutCroConfig["blocks"][number][] = base.blocks;
  if (raw.blocks !== undefined) {
    if (!Array.isArray(raw.blocks)) {
      issues.push(invalidCheckout("checkoutCro.blocks", "Expected an array of checkout blocks."));
    } else {
      if (raw.blocks.length > MAX_STATIC_CHECKOUT_BLOCKS) {
        issues.push(
          invalidCheckout(
            "checkoutCro.blocks",
            `At most ${MAX_STATIC_CHECKOUT_BLOCKS} static checkout blocks are allowed.`,
          ),
        );
      }
      const seen = new Set<string>();
      const validBlocks: CheckoutCroConfig["blocks"][number][] = [];
      for (let i = 0; i < raw.blocks.length; i++) {
        const entry = raw.blocks[i];
        const entryPath = `checkoutCro.blocks[${i}]`;
        if (!isRecord(entry)) {
          issues.push(invalidCheckout(entryPath, "Expected a checkout block object."));
          continue;
        }
        const before = issues.length;
        rejectUnknownFields(entry, ["id", "slot", "order", "enabled", "block"], entryPath, issues);
        if (typeof entry.id !== "string" || !SLUG.test(entry.id)) {
          issues.push(invalidCheckout(`${entryPath}.id`, "Expected a safe checkout block id."));
        } else if (seen.has(entry.id)) {
          issues.push(invalidCheckout(`${entryPath}.id`, "Duplicate checkout block id."));
        } else {
          seen.add(entry.id);
        }
        if (!isCheckoutBlockSlot(entry.slot)) {
          issues.push(
            invalidCheckout(`${entryPath}.slot`, "Expected a valid checkout block slot."),
          );
        }
        if (
          typeof entry.order !== "number" ||
          !Number.isInteger(entry.order) ||
          entry.order < 1 ||
          entry.order > 100
        ) {
          issues.push(
            invalidCheckout(`${entryPath}.order`, "Expected an integer order from 1 to 100."),
          );
        }
        if (typeof entry.enabled !== "boolean") {
          issues.push(invalidCheckout(`${entryPath}.enabled`, "Expected a boolean enabled flag."));
        }
        const normalizedBlock = normalizeStandaloneBlockSpec(entry.block);
        if (!isCheckoutBlockSpec(normalizedBlock)) {
          issues.push(
            invalidCheckout(`${entryPath}.block`, "Expected a valid checkout block spec."),
          );
        }
        if (issues.length === before) {
          validBlocks.push({
            id: entry.id as string,
            slot: entry.slot as CheckoutCroConfig["blocks"][number]["slot"],
            order: entry.order as number,
            enabled: entry.enabled as boolean,
            block: normalizedBlock as CheckoutCroConfig["blocks"][number]["block"],
          });
        }
      }
      verifyStandaloneTrustGridIcons(validBlocks, "checkoutCro.blocks", issues);
      blocks = validBlocks.toSorted(
        (a, b) =>
          compareCodeUnits(a.slot, b.slot) || a.order - b.order || compareCodeUnits(a.id, b.id),
      );
    }
  }

  let experiments: readonly CheckoutCroExperimentConfig[] = base.experiments;
  if (raw.experiments !== undefined) {
    if (!Array.isArray(raw.experiments)) {
      issues.push(
        invalidCheckout("checkoutCro.experiments", "Expected an array of checkout experiments."),
      );
    } else {
      const validExperiments: CheckoutCroExperimentConfig[] = [];
      for (let i = 0; i < raw.experiments.length; i++) {
        const entry = normalizeStandaloneExperiment(raw.experiments[i]);
        const entryPath = `checkoutCro.experiments[${i}]`;
        if (!isCheckoutExperiment(entry)) {
          issues.push(
            invalidCheckout(
              entryPath,
              "Expected a complete, valid checkout experiment with valid variants summing to 100.",
            ),
          );
          continue;
        }
        validExperiments.push(entry);
      }
      if (validExperiments.length === raw.experiments.length) {
        if (!isCheckoutExperimentList(validExperiments)) {
          issues.push(
            invalidCheckout(
              "checkoutCro.experiments",
              "Experiment IDs must be unique and each slot may run at most one experiment.",
            ),
          );
        }
        for (let eIdx = 0; eIdx < validExperiments.length; eIdx++) {
          const exp = validExperiments[eIdx]!;
          for (let vIdx = 0; vIdx < exp.variants.length; vIdx++) {
            verifyStandaloneTrustGridIcons(
              exp.variants[vIdx]!.blocks,
              `checkoutCro.experiments[${eIdx}].variants[${vIdx}].blocks`,
              issues,
            );
          }
        }
      }
      experiments = validExperiments.toSorted((a, b) =>
        compareCodeUnits(a.experimentId, b.experimentId),
      );
    }
  }

  return { blocks, experiments };
}

function parseCheckoutCro(
  raw: Rec,
  base: CheckoutCroConfig,
  seeded: CheckoutCroConfig,
  issues: ConfigValidationIssue[],
  standalone = false,
): CheckoutCroConfig {
  if (standalone) {
    return parseStandaloneCheckoutCro(raw, base, issues);
  }
  rejectUnknownFields(raw, ["blocks", "experiments"], "checkoutCro", issues);

  let blocks: readonly CheckoutCroConfig["blocks"][number][] = base.blocks;
  if (raw.blocks !== undefined) {
    if (!Array.isArray(raw.blocks)) {
      issues.push(invalidCheckout("checkoutCro.blocks", "Expected an array of checkout blocks."));
    } else {
      const knownBlocks = new Map<string, CheckoutCroConfig["blocks"][number]>([
        ...seeded.blocks.map((block): readonly [string, CheckoutCroConfig["blocks"][number]] => [
          block.id,
          block,
        ]),
        ...base.blocks.map((block): readonly [string, CheckoutCroConfig["blocks"][number]] => [
          block.id,
          block,
        ]),
      ]);
      const seen = new Set<string>();
      const nextBlocks: CheckoutCroConfig["blocks"][number][] = [];
      for (let i = 0; i < raw.blocks.length; i++) {
        const entry = raw.blocks[i];
        const entryPath = `checkoutCro.blocks[${i}]`;
        if (!isRecord(entry)) {
          issues.push(invalidCheckout(entryPath, "Expected a checkout block object."));
          continue;
        }
        rejectUnknownFields(entry, ["id", "slot", "order", "enabled", "block"], entryPath, issues);
        if (typeof entry.id !== "string" || entry.id.trim() === "") {
          issues.push(invalidCheckout(`${entryPath}.id`, "Expected a checkout block id."));
          continue;
        }
        if (seen.has(entry.id)) {
          issues.push(invalidCheckout(`${entryPath}.id`, "Duplicate checkout block id."));
          continue;
        }
        seen.add(entry.id);
        const existing = knownBlocks.get(entry.id);
        if (existing === undefined) {
          issues.push(
            invalidCheckout(
              `${entryPath}.id`,
              "Unknown checkout block id; sample data only updates existing blocks.",
            ),
          );
          continue;
        }
        const blockPath = `checkoutCro.blocks.${existing.id}`;
        if (entry.slot !== undefined && entry.slot !== existing.slot) {
          issues.push(
            invalidCheckout(
              `${blockPath}.slot`,
              "Changing a checkout block slot is not supported in sample data.",
            ),
          );
        }
        if (
          entry.block !== undefined &&
          canonicalJson(entry.block) !== canonicalJson(existing.block)
        ) {
          issues.push(
            invalidCheckout(
              `${blockPath}.block`,
              "Editing checkout block contents is not supported in sample data.",
            ),
          );
        }
        const read = reader(issues, blockPath);
        nextBlocks.push({
          ...existing,
          order: read.int(entry, "order", existing.order, 1, 100),
          enabled: read.bool(entry, "enabled", existing.enabled),
        });
      }
      blocks = nextBlocks.toSorted(
        (a, b) =>
          compareCodeUnits(a.slot, b.slot) || a.order - b.order || compareCodeUnits(a.id, b.id),
      );
    }
  }

  let experiments: readonly CheckoutCroExperimentConfig[] = base.experiments;
  if (raw.experiments !== undefined) {
    if (!Array.isArray(raw.experiments)) {
      issues.push(
        invalidCheckout("checkoutCro.experiments", "Expected an array of checkout experiments."),
      );
    } else {
      const seededExpById = new Map(seeded.experiments.map((exp) => [exp.experimentId, exp]));
      const knownExps = new Map<string, CheckoutCroExperimentConfig>([
        ...seeded.experiments.map((exp): readonly [string, CheckoutCroExperimentConfig] => [
          exp.experimentId,
          exp,
        ]),
        ...base.experiments.map((exp): readonly [string, CheckoutCroExperimentConfig] => [
          exp.experimentId,
          exp,
        ]),
      ]);
      const seenExp = new Set<string>();
      const nextExps: CheckoutCroExperimentConfig[] = [];
      for (let i = 0; i < raw.experiments.length; i++) {
        const entry = raw.experiments[i];
        const entryPath = `checkoutCro.experiments[${i}]`;
        if (!isRecord(entry)) {
          issues.push(invalidCheckout(entryPath, "Expected a checkout experiment object."));
          continue;
        }
        rejectUnknownFields(
          entry,
          ["experimentId", "name", "slot", "status", "winnerVariantKey", "variants"],
          entryPath,
          issues,
        );
        if (typeof entry.experimentId !== "string" || entry.experimentId.trim() === "") {
          issues.push(
            invalidCheckout(`${entryPath}.experimentId`, "Expected a checkout experiment id."),
          );
          continue;
        }
        if (seenExp.has(entry.experimentId)) {
          issues.push(
            invalidCheckout(`${entryPath}.experimentId`, "Duplicate checkout experiment id."),
          );
          continue;
        }
        seenExp.add(entry.experimentId);
        const existing = knownExps.get(entry.experimentId);
        if (existing === undefined) {
          issues.push(
            invalidCheckout(
              `${entryPath}.experimentId`,
              "Unknown checkout experiment id; sample data only updates existing experiments.",
            ),
          );
          continue;
        }
        const seededExp = seededExpById.get(existing.experimentId);
        const expPath = `checkoutCro.experiments.${existing.experimentId}`;
        if (entry.name !== undefined && entry.name !== existing.name) {
          issues.push(
            invalidCheckout(
              `${expPath}.name`,
              "Renaming a checkout experiment is not supported in sample data.",
            ),
          );
        }
        if (entry.slot !== undefined && entry.slot !== existing.slot) {
          issues.push(
            invalidCheckout(
              `${expPath}.slot`,
              "Changing a checkout experiment slot is not supported in sample data.",
            ),
          );
        }
        const read = reader(issues, expPath);
        const status = read.choice(entry, "status", existing.status, [
          "draft",
          "running",
          "paused",
          "concluded",
        ]);
        let winner = existing.winnerVariantKey;
        if (entry.winnerVariantKey !== undefined) {
          if (entry.winnerVariantKey === null) {
            winner = null;
          } else if (typeof entry.winnerVariantKey === "string") {
            winner = entry.winnerVariantKey;
            if (winner === "" || winner !== winner.trim() || winner.length > 64) {
              issues.push(
                invalidCheckout(
                  `${expPath}.winnerVariantKey`,
                  "Winner variant key must exactly match a variant key or be null.",
                ),
              );
            }
          } else {
            issues.push(
              invalidCheckout(
                `${expPath}.winnerVariantKey`,
                "Expected a variant key string or null.",
              ),
            );
          }
        }

        let variants = existing.variants;
        if (entry.variants !== undefined) {
          if (!Array.isArray(entry.variants)) {
            issues.push(invalidCheckout(`${expPath}.variants`, "Expected an array of variants."));
          } else {
            const seededVariantByKey = new Map(
              (seededExp?.variants ?? []).map((variant) => [variant.variantKey, variant]),
            );
            const knownVariants = new Map<string, CheckoutCroExperimentConfig["variants"][number]>([
              ...(seededExp?.variants ?? []).map(
                (v): readonly [string, CheckoutCroExperimentConfig["variants"][number]] => [
                  v.variantKey,
                  v,
                ],
              ),
              ...existing.variants.map(
                (v): readonly [string, CheckoutCroExperimentConfig["variants"][number]] => [
                  v.variantKey,
                  v,
                ],
              ),
            ]);
            const seenVariants = new Set<string>();
            const nextVariants: CheckoutCroExperimentConfig["variants"][number][] = [];
            for (let vi = 0; vi < entry.variants.length; vi++) {
              const vEntry = entry.variants[vi];
              const vEntryPath = `${expPath}.variants[${vi}]`;
              if (!isRecord(vEntry)) {
                issues.push(invalidCheckout(vEntryPath, "Expected a variant object."));
                continue;
              }
              rejectUnknownFields(
                vEntry,
                ["variantKey", "isHoldout", "weight", "blocks"],
                vEntryPath,
                issues,
              );
              if (typeof vEntry.variantKey !== "string" || vEntry.variantKey.trim() === "") {
                issues.push(invalidCheckout(`${vEntryPath}.variantKey`, "Expected a variant key."));
                continue;
              }
              if (seenVariants.has(vEntry.variantKey)) {
                issues.push(invalidCheckout(`${vEntryPath}.variantKey`, "Duplicate variant key."));
                continue;
              }
              seenVariants.add(vEntry.variantKey);
              const baseVariant = knownVariants.get(vEntry.variantKey);
              if (baseVariant === undefined) {
                issues.push(
                  invalidCheckout(
                    `${vEntryPath}.variantKey`,
                    "Unknown variant key; sample data only updates existing variants.",
                  ),
                );
                continue;
              }
              const seededVariant = seededVariantByKey.get(baseVariant.variantKey);
              const variantPath = `${expPath}.variants.${baseVariant.variantKey}`;
              if (vEntry.isHoldout !== undefined && vEntry.isHoldout !== baseVariant.isHoldout) {
                issues.push(
                  invalidCheckout(
                    `${variantPath}.isHoldout`,
                    "Changing a variant holdout flag is not supported in sample data.",
                  ),
                );
              }
              const weight = reader(issues, variantPath).int(
                vEntry,
                "weight",
                baseVariant.weight,
                1,
                100,
              );
              let variantBlocks = baseVariant.blocks;
              if (vEntry.blocks !== undefined) {
                if (!Array.isArray(vEntry.blocks)) {
                  issues.push(
                    invalidCheckout(`${variantPath}.blocks`, "Expected an array of blocks."),
                  );
                } else {
                  const knownVBlocks = new Map<
                    string,
                    CheckoutCroExperimentConfig["variants"][number]["blocks"][number]
                  >([
                    ...(seededVariant?.blocks ?? []).map(
                      (
                        b,
                      ): readonly [
                        string,
                        CheckoutCroExperimentConfig["variants"][number]["blocks"][number],
                      ] => [b.id, b],
                    ),
                    ...baseVariant.blocks.map(
                      (
                        b,
                      ): readonly [
                        string,
                        CheckoutCroExperimentConfig["variants"][number]["blocks"][number],
                      ] => [b.id, b],
                    ),
                  ]);
                  const seenVBlocks = new Set<string>();
                  const nextVBlocks: CheckoutCroExperimentConfig["variants"][number]["blocks"][number][] =
                    [];
                  for (let bi = 0; bi < vEntry.blocks.length; bi++) {
                    const vbEntry = vEntry.blocks[bi];
                    const vbPath = `${variantPath}.blocks[${bi}]`;
                    if (!isRecord(vbEntry)) {
                      issues.push(invalidCheckout(vbPath, "Expected a variant block object."));
                      continue;
                    }
                    rejectUnknownFields(vbEntry, ["id", "order", "block"], vbPath, issues);
                    if (typeof vbEntry.id !== "string" || vbEntry.id.trim() === "") {
                      issues.push(invalidCheckout(`${vbPath}.id`, "Expected a variant block id."));
                      continue;
                    }
                    if (seenVBlocks.has(vbEntry.id)) {
                      issues.push(invalidCheckout(`${vbPath}.id`, "Duplicate variant block id."));
                      continue;
                    }
                    seenVBlocks.add(vbEntry.id);
                    const baseVb = knownVBlocks.get(vbEntry.id);
                    if (baseVb === undefined) {
                      issues.push(
                        invalidCheckout(
                          `${vbPath}.id`,
                          "Unknown variant block id; sample data only updates existing blocks.",
                        ),
                      );
                      continue;
                    }
                    const blockPath = `${variantPath}.blocks.${baseVb.id}`;
                    if (
                      vbEntry.block !== undefined &&
                      canonicalJson(vbEntry.block) !== canonicalJson(baseVb.block)
                    ) {
                      issues.push(
                        invalidCheckout(
                          `${blockPath}.block`,
                          "Editing variant block contents is not supported in sample data.",
                        ),
                      );
                    }
                    const order = reader(issues, blockPath).int(
                      vbEntry,
                      "order",
                      baseVb.order,
                      1,
                      100,
                    );
                    nextVBlocks.push({ ...baseVb, order });
                  }
                  variantBlocks = nextVBlocks.toSorted(
                    (a, b) => a.order - b.order || compareCodeUnits(a.id, b.id),
                  );
                }
              }
              nextVariants.push({
                ...baseVariant,
                weight,
                blocks: variantBlocks,
              });
            }
            variants = nextVariants.toSorted((a, b) =>
              compareCodeUnits(a.variantKey, b.variantKey),
            );
          }
        }
        nextExps.push({
          ...existing,
          status,
          winnerVariantKey: winner,
          variants,
        });
      }
      experiments = nextExps.toSorted((a, b) => compareCodeUnits(a.experimentId, b.experimentId));
    }
  }

  return { blocks, experiments };
}

const invalidCheckout = (path: string, message: string): ConfigValidationIssue => ({
  path,
  code: "invalid_value",
  message,
});

/** Runs the shared checkout validators over the resulting configuration, whatever entry point built it. */
function checkoutIssues(cro: CheckoutCroConfig): ConfigValidationIssue[] {
  const isValidCro: (value: unknown) => boolean = isCheckoutCroConfig;
  const isValidExperiment: (value: unknown) => boolean = isCheckoutExperiment;
  const found = [
    ...cro.blocks
      .filter((block) => !isValidCro({ blocks: [block], experiments: [] }))
      .map((block) =>
        invalidCheckout(`checkoutCro.blocks.${block.id}`, "This checkout block is invalid."),
      ),
    ...cro.experiments
      .filter((experiment) => !isValidExperiment(experiment))
      .map((experiment) =>
        invalidCheckout(
          `checkoutCro.experiments.${experiment.experimentId}`,
          "Use block orders from 1 to 100, whole-number weights from 1 that add up to 100, and a winner variant for a concluded experiment.",
        ),
      ),
  ];
  if (found.length === 0 && !isValidCro(cro)) {
    found.push(
      invalidCheckout(
        "checkoutCro",
        "Checkout blocks and experiments must be unique, and each slot may run one experiment.",
      ),
    );
  }
  return found;
}

const PROFILE_KEYS = [
  "schemaVersion",
  "host",
  "publishPolicy",
  "requestPolicy",
  "widgets",
  "checkoutCro",
];

function parseProfileInput(
  input: unknown,
  base: ReviewsProfileV1,
  seededCheckoutCro: CheckoutCroConfig,
  standalone = false,
): { readonly profile: ReviewsProfileV1; readonly issues: ConfigValidationIssue[] } {
  const issues: ConfigValidationIssue[] = [];
  const safe = assertSafeJsonStructure(input);
  if (!safe.ok) {
    issues.push(safe.issue);
    return { profile: base, issues };
  }
  if (!isRecord(input)) {
    issues.push({ path: "", code: "invalid_value", message: "Expected a profile object." });
    return { profile: base, issues };
  }
  for (const key of Object.keys(input)) {
    if (!PROFILE_KEYS.includes(key)) {
      issues.push({
        path: key,
        code: "unknown_field",
        message: "This field is not part of the profile.",
      });
    }
  }
  if (input.schemaVersion !== undefined && input.schemaVersion !== PROFILE_SCHEMA) {
    issues.push({
      path: "schemaVersion",
      code: "invalid_value",
      message: "Unsupported profile version.",
    });
  }
  const profile: ReviewsProfileV1 = {
    schemaVersion: PROFILE_SCHEMA,
    host: parseHost(sectionOf(input, "host", issues), base.host, issues),
    publishPolicy: parsePublishPolicy(
      sectionOf(input, "publishPolicy", issues),
      base.publishPolicy,
      issues,
    ),
    requestPolicy: parseRequestPolicy(
      sectionOf(input, "requestPolicy", issues),
      base.requestPolicy,
      issues,
    ),
    widgets: parseWidgets(sectionOf(input, "widgets", issues), base.widgets, issues),
    checkoutCro: parseCheckoutCro(
      sectionOf(input, "checkoutCro", issues),
      base.checkoutCro,
      seededCheckoutCro,
      issues,
      standalone,
    ),
  };
  if (!standalone) {
    issues.push(...checkoutIssues(profile.checkoutCro));
  }
  return { profile, issues };
}

const SAMPLE_API_URL = "https://reviews.fieldworkgoods.example.com";
const SAMPLE_EMAIL_ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Mirrors POST /v1/admin/requests/email-preview: the draft, or the saved template, on sample items. */
function renderRequestEmail(state: State, input: RequestEmailPreviewInput): RequestEmailPreview {
  const policy = state.profile.requestPolicy;
  const issues: string[] = [];
  const template = parseEmailTemplate(
    input.emailTemplate,
    policy.emailTemplate,
    "emailTemplate",
    issues,
  );
  const step = previewEmailStep(input.step, issues);
  if (input.locale !== undefined && !isLocale(input.locale)) {
    issues.push(`locale must be one of ${SUPPORTED_LOCALES.join(", ")}`);
  }
  if (issues.length > 0) fail(400, "invalid_content", { issues });
  const locale = input.locale ?? state.profile.widgets.defaultLocale;
  return renderReviewRequestEmail({
    template,
    step,
    ...(locale ? { locale } : {}),
    storeName: policy.senderName ?? "Your store",
    collectUrl: `${SAMPLE_API_URL}${previewCollectPath(locale)}`,
    items: SAMPLE_EMAIL_ITEMS,
    incentiveDisclosure:
      state.program.enabled &&
      state.billing.entitlements.active &&
      state.billing.entitlements.capabilities.incentiveCoupons
        ? state.program.disclosureText
        : null,
    postalAddress: policy.postalAddress,
    unsubscribeUrl: null,
  });
}

/** Sample mode never delivers mail: every test send is captured, as Test mode does. */
function captureTestRequestEmail(
  state: State,
  input: RequestEmailTestSendInput,
): RequestEmailTestSendResult {
  if (typeof input.to !== "string" || !SAMPLE_EMAIL_ADDRESS.test(input.to)) {
    fail(400, "invalid_content", { issues: ["to must be one email address"] });
  }
  const email = renderRequestEmail(state, input);
  return { sent: true, status: "sent", provider: "capture", subject: `[Test] ${email.subject}` };
}

/** Mirrors POST /v1/admin/requests/manual. Nothing is sent from the sample. */
function queueManualRequest(
  state: State,
  input: ManualReviewRequestInput,
): ManualReviewRequestResult {
  if (typeof input.to !== "string" || !SAMPLE_EMAIL_ADDRESS.test(input.to.trim())) {
    fail(400, "invalid_content", { issues: ["to must be one email address"] });
  }
  if (typeof input.productId !== "string" || !isSafeKey(input.productId)) {
    fail(400, "invalid_command", { field: "productId" });
  }
  return { requestId: nextId(state, "req-manual"), status: "queued", queued: true };
}

const SAMPLE_CSV_COLUMNS = [
  "review_id",
  "product_id",
  "product_name",
  "state",
  "rating",
  "title",
  "body",
  "author",
  "verified_buyer",
  "submitted_at",
] as const;

/** Quotes a cell. A leading formula character is defused so a spreadsheet never runs buyer text. */
function csvCell(value: string | number | boolean | null): string {
  const text = value === null ? "" : String(value);
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** The sample's stand-in for GET /v1/admin/reviews?export=csv. */
function sampleReviewsCsv(
  state: State,
  options: Omit<AdminDecidedReviewListOptions, "offset" | "limit">,
): string {
  const lines: string[] = [SAMPLE_CSV_COLUMNS.join(",")];
  for (let offset = 0; ; offset += 100) {
    const page = listDecided(state, { ...options, offset, limit: 100 });
    for (const review of page.items)
      lines.push(
        [
          review.id,
          review.productId,
          review.productName ?? null,
          review.state,
          review.rating,
          review.title,
          review.body,
          review.authorDisplayName,
          review.verifiedBuyer,
          review.submittedAt.toISOString(),
        ]
          .map(csvCell)
          .join(","),
      );
    if (offset + page.items.length >= page.total) break;
  }
  return `${lines.join("\r\n")}\r\n`;
}

/** Mirrors GET /v1/admin/qr/store and /v1/admin/qr/products/:productId. */
function sampleQrCode(state: State, subject: QrSubject, path?: string): AdminQrCode {
  if (subject.kind === "product" && !isSafeKey(subject.productId)) {
    fail(400, "invalid_command", { field: "productId" });
  }
  if (path !== undefined && (subject.kind !== "product" || !isStorefrontPath(path))) {
    fail(400, "invalid_command", { field: "path" });
  }
  if (!storefrontRoot(state.profile.host)) fail(409, "storefront_not_configured");
  const targetUrl = qrTargetUrl(SAMPLE_API_URL, SAMPLE_PUBLIC_KEY, subject, path ?? null);
  return {
    targetUrl,
    svg: renderQrSvg(targetUrl, { title: QR_TITLE }),
    filename: qrFilename(subject),
  };
}

function profileExport(state: State): ProfileExport {
  return out({ tenantId: SAMPLE_TENANT_ID, version: state.profileVersion, profile: state.profile });
}

function collectChanges(
  before: unknown,
  after: unknown,
  path: string,
  into: ProfileChange[],
): void {
  if (canonicalJson(before) === canonicalJson(after)) return;
  if (isRecord(before) && isRecord(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].toSorted();
    for (const key of keys) {
      const child = path === "" ? key : `${path}.${key}`;
      const had = before[key] !== undefined;
      const has = after[key] !== undefined;
      if (!had && has) into.push({ path: child, op: "add", before: undefined, after: after[key] });
      else if (had && !has)
        into.push({ path: child, op: "remove", before: before[key], after: undefined });
      else collectChanges(before[key], after[key], child, into);
    }
    return;
  }
  into.push({ path, op: "change", before, after });
}

function planProfile(state: State, proposal: unknown): ProfilePlan {
  const { profile: desired, issues } = parseProfileInput(
    proposal,
    state.profile,
    state.seededCheckoutCro,
  );
  if (issues.length > 0)
    fail(422, "profile_invalid", {
      issues: issues.map((issue) => `${issue.path}: ${issue.message}`),
    });
  const expanded = configDocument(
    configResources(desired, state.program, stateReadOnlyResources(state)),
  );
  const expandedSafe = assertConfigDocumentWithinLimits(expanded);
  if (!expandedSafe.ok) {
    fail(422, "profile_invalid", {
      issues: [`${expandedSafe.issue.path}: ${expandedSafe.issue.message}`],
    });
  }
  const changes: ProfileChange[] = [];
  collectChanges(state.profile, desired, "", changes);
  return out({
    tenantId: SAMPLE_TENANT_ID,
    baseVersion: state.profileVersion,
    planHash: digestHex(
      canonicalJson([SAMPLE_TENANT_ID, state.profileVersion, state.profile, desired]),
    ),
    changes,
    desired,
  });
}

function commitProfile(ctx: Ctx, desired: ReviewsProfileV1): ProfileApplyResult {
  const { state } = ctx;
  const changed = canonicalJson(state.profile) !== canonicalJson(desired);
  if (changed) {
    state.profile = out(desired);
    state.profileVersion += 1;
  }
  if (state.profile.widgets.metafieldSyncEnabled) {
    state.syncedProducts = SAMPLE_PRODUCTS.length;
    state.lastSyncedAt = ctx.now();
  }
  return { version: state.profileVersion, changed };
}

function applyProfile(
  ctx: Ctx,
  input: { readonly profile: unknown; readonly expectedVersion: number; readonly planHash: string },
): ProfileApplyResult {
  if (input.expectedVersion !== ctx.state.profileVersion) {
    fail(409, "stale_revision", { currentVersion: ctx.state.profileVersion });
  }
  const plan = planProfile(ctx.state, input.profile);
  if (plan.planHash !== input.planHash) fail(409, "command_conflict");
  return commitProfile(ctx, plan.desired);
}

const MANAGED_SECTIONS = [
  "host",
  "publish_policy",
  "request_policy",
  "widgets",
  "checkout_cro",
  "incentive_program",
] as const satisfies readonly ReviewsConfigResourceSection[];
const READ_ONLY_SECTIONS = [
  "product_review_groups",
  "outbound_webhooks",
  "retail_syndication_targets",
  "ecosystem_integrations",
] as const satisfies readonly ReviewsConfigResourceSection[];

function slotToRef(slot: string | null): { readonly $secretRef: string } | null {
  return slot === null ? null : { $secretRef: `env:${slot}` };
}

const HOST_CONFIG_KEYS = [
  "kind",
  "shop_domain",
  "deployment",
  "storefront_base_url",
  "secrets",
] as const;
const HOST_SECRETS_CONFIG_KEYS = [
  "host_client_secret",
  "checkout_signing_secret",
  "revalidate_secret",
] as const;
const REQUEST_POLICY_CONFIG_KEYS = [
  "enabled",
  "delay_basis",
  "delay_days",
  "fallback_days",
  "reminders",
  "reminder_delay_days",
  "dedup_window_days",
  "max_products_per_request",
  "consent_mode",
  "excluded_product_ids",
  "sender_name",
  "sender_domain",
  "postal_address",
  "sender_adapter",
  "email_template",
  "sms",
] as const;
/** Profile (camelCase) key to config (snake_case) key for `request_policy.email_template`. */
const EMAIL_TEMPLATE_CONFIG_KEYS: Readonly<Record<keyof EmailTemplateConfig, string>> = {
  subjectTemplate: "subject_template",
  reminderSubjectTemplate: "reminder_subject_template",
  heading: "heading",
  introBody: "intro_body",
  ctaLabel: "cta_label",
  logoUrl: "logo_url",
  accentColor: "accent_color",
  showProductThumbnails: "show_product_thumbnails",
  showQuickStarLinks: "show_quick_star_links",
};

function emailTemplateToConfig(t: EmailTemplateConfig): EmailTemplateConfigV1 {
  return {
    subject_template: t.subjectTemplate,
    reminder_subject_template: t.reminderSubjectTemplate,
    heading: t.heading,
    intro_body: t.introBody,
    cta_label: t.ctaLabel,
    logo_url: t.logoUrl,
    accent_color: t.accentColor,
    show_product_thumbnails: t.showProductThumbnails,
    show_quick_star_links: t.showQuickStarLinks,
  };
}

/** Mirrors the backend: report keys that are not Config v1 snake_case keys, rename only known ones. */
function emailTemplateFromConfig(raw: unknown, issues: ConfigValidationIssue[]): unknown {
  if (!isRecord(raw)) return raw;
  const toProfile = new Map(
    Object.entries(EMAIL_TEMPLATE_CONFIG_KEYS).map(([camel, snake]) => [snake, camel]),
  );
  rejectUnknownKeys(raw, [...toProfile.keys()], "resources.request_policy.email_template", issues);
  return Object.fromEntries(
    Object.entries(raw).flatMap(([key, value]) => {
      const camel = toProfile.get(key);
      return camel ? [[camel, value]] : [];
    }),
  );
}
const WIDGETS_CONFIG_KEYS = [
  "default_sort",
  "default_locale",
  "page_size",
  "show_verified_badge",
  "show_photos",
  "rich_snippets_product_json_ld",
  "rich_snippets_store_reviews_json_ld",
  "metafield_sync_enabled",
  "theme",
] as const;
const INCENTIVE_CONFIG_KEYS = [
  "enabled",
  "reward_type",
  "reward_value",
  "currency_code",
  "min_order_cents",
  "code_prefix",
  "expires_in_days",
  "require_media",
  "disclosure_text",
] as const;

function parseHostSecretRef(
  value: unknown,
  path: string,
  issues: ConfigValidationIssue[],
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (
    isRecord(value) &&
    Object.keys(value).length === 1 &&
    typeof value.$secretRef === "string" &&
    ENV_SLOT_PATTERN.test(value.$secretRef)
  ) {
    return value.$secretRef.slice(4);
  }
  issues.push({
    path,
    code: "INVALID_SECRET_REF",
    message: `${path} must be null or { "$secretRef": "env:SLOT_NAME" } with no extra fields.`,
  });
  return undefined;
}

function hostFromConfig(raw: unknown, issues: ConfigValidationIssue[]): unknown {
  if (!isRecord(raw)) {
    issues.push({
      path: "resources.host",
      code: "INVALID_TYPE",
      message: "resources.host must be an object.",
    });
    return {};
  }
  rejectUnknownKeys(raw, HOST_CONFIG_KEYS, "resources.host", issues);
  let secretSlots: Record<string, unknown> | undefined;
  if (raw.secrets !== undefined) {
    if (!isRecord(raw.secrets)) {
      issues.push({
        path: "resources.host.secrets",
        code: "INVALID_TYPE",
        message: "resources.host.secrets must be an object.",
      });
    } else {
      rejectUnknownKeys(raw.secrets, HOST_SECRETS_CONFIG_KEYS, "resources.host.secrets", issues);
      secretSlots = {
        hostClientSecretSlot: parseHostSecretRef(
          raw.secrets.host_client_secret,
          "resources.host.secrets.host_client_secret",
          issues,
        ),
        checkoutSigningSecretSlot: parseHostSecretRef(
          raw.secrets.checkout_signing_secret,
          "resources.host.secrets.checkout_signing_secret",
          issues,
        ),
        revalidateSecretSlot: parseHostSecretRef(
          raw.secrets.revalidate_secret,
          "resources.host.secrets.revalidate_secret",
          issues,
        ),
      };
    }
  }
  return {
    ...(raw.kind === undefined ? {} : { kind: raw.kind }),
    ...(raw.shop_domain === undefined ? {} : { shopDomain: raw.shop_domain }),
    ...(raw.deployment === undefined ? {} : { deployment: raw.deployment }),
    ...(raw.storefront_base_url === undefined
      ? {}
      : { storefrontBaseUrl: raw.storefront_base_url }),
    ...(secretSlots === undefined ? {} : { secretSlots }),
  };
}

function parseIncentive(
  raw: unknown,
  base: AdminIncentiveProgramInput,
  issues: ConfigValidationIssue[],
  path: string,
  allowMetadata = false,
): AdminIncentiveProgramInput {
  if (!isRecord(raw)) {
    issues.push({
      path,
      code: "INVALID_TYPE",
      message: "Expected an incentive program object.",
    });
    return base;
  }
  const gatePath = findIncentiveRatingGatePath(raw, path);
  if (gatePath !== null) {
    issues.push({
      path: gatePath,
      code: "FORBIDDEN_SIGNAL",
      message: "FTC 16 CFR 465 forbids rating- or sentiment-gated incentives.",
    });
    return base;
  }
  const allowedKeys = allowMetadata ? INCENTIVE_UPDATE_KEYS : INCENTIVE_PROFILE_KEYS;
  const preCount = issues.length;
  rejectUnknownKeys(raw, allowedKeys, path, issues);
  if (issues.length > preCount) return base;

  const candidate: Record<string, unknown> = {
    enabled: base.enabled,
    rewardType: base.rewardType,
    rewardValue: base.rewardValue,
    currencyCode: base.currencyCode,
    minOrderCents: base.minOrderCents,
    codePrefix: base.codePrefix,
    expiresInDays: base.expiresInDays,
    requireMedia: base.requireMedia,
    disclosureText: base.disclosureText,
  };
  for (const key of INCENTIVE_PROFILE_KEYS) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) {
      candidate[key] = raw[key];
    }
  }
  try {
    return validateIncentiveProgramInput(candidate);
  } catch (error) {
    if (error instanceof ReviewError) {
      const detail = isRecord(error.detail) ? error.detail : undefined;
      const reason = typeof detail?.reason === "string" ? detail.reason : undefined;
      const field = typeof detail?.field === "string" ? detail.field : undefined;
      issues.push({
        path: field ? `${path}.${field}` : path,
        code:
          reason === "rating_gated_incentive_forbidden"
            ? "FORBIDDEN_SIGNAL"
            : "INVALID_INCENTIVE_PROGRAM",
        message:
          reason === "rating_gated_incentive_forbidden"
            ? "FTC 16 CFR 465 forbids rating- or sentiment-gated incentives."
            : `Invalid incentive program field (${field ?? error.code}).`,
      });
      return base;
    }
    throw error;
  }
}

interface ReadOnlyResources {
  readonly product_review_groups: readonly ProductReviewGroupConfigV1[];
  readonly outbound_webhooks: readonly OutboundWebhookConfigV1[];
  readonly retail_syndication_targets: readonly RetailSyndicationTargetConfigV1[];
  readonly ecosystem_integrations: readonly EcosystemIntegrationConfigV1[];
}

const EMPTY_READ_ONLY_RESOURCES: ReadOnlyResources = {
  product_review_groups: [],
  outbound_webhooks: [],
  retail_syndication_targets: [],
  ecosystem_integrations: [],
};

const DEFAULT_STANDALONE_PROFILE: ReviewsProfileV1 = {
  schemaVersion: PROFILE_SCHEMA,
  host: {
    kind: "shopify",
    shopDomain: null,
    deployment: null,
    storefrontBaseUrl: null,
    secretSlots: {
      hostClientSecretSlot: null,
      checkoutSigningSecretSlot: null,
      revalidateSecretSlot: null,
    },
  },
  publishPolicy: DEFAULT_PUBLISH_POLICY,
  requestPolicy: {
    enabled: false,
    delayBasis: "delivered",
    delayDays: 7,
    fallbackDays: 14,
    reminders: 1,
    reminderDelayDays: 7,
    dedupWindowDays: 7,
    maxProductsPerRequest: 7,
    consentMode: "subscribed_only",
    excludedProductIds: [],
    senderName: null,
    senderDomain: null,
    postalAddress: null,
    senderAdapter: "capture",
  },
  widgets: {
    defaultSort: "most_recent",
    pageSize: 10,
    showVerifiedBadge: true,
    showPhotos: true,
    richSnippetsProductJsonLd: true,
    richSnippetsStoreReviewsJsonLd: false,
    metafieldSyncEnabled: true,
  },
  checkoutCro: { blocks: [], experiments: [] },
};

const DEFAULT_STANDALONE_PROGRAM: AdminIncentiveProgramInput = {
  enabled: false,
  rewardType: "percentage_off",
  rewardValue: 10,
  currencyCode: null,
  minOrderCents: null,
  codePrefix: "THANKS",
  expiresInDays: 30,
  requireMedia: false,
  disclosureText: DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
};

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function stripExportUrlQuery(rawUrl: string): string {
  const parsed = URL.parse(rawUrl);
  return parsed ? `${parsed.origin}${parsed.pathname}` : rawUrl;
}

function assertSampleConfigWithinLimits(doc: ReviewsConfigDocumentV1): void {
  const safe = assertConfigDocumentWithinLimits(doc);
  if (!safe.ok) {
    fail(422, "invalid_content", {
      reason: "config_structure_limit_exceeded",
      issues: [safe.issue.message],
    });
  }
}

function stateReadOnlyResources(state: State): ReadOnlyResources {
  return {
    product_review_groups: [...state.groups.values()]
      .map(({ group, roles }) => ({
        group_key: group.groupKey,
        scope: group.scope,
        title: group.title,
        members: group.productIds
          .map((productId) => ({
            product_id: productId,
            role: roles.get(productId) ?? "member",
          }))
          .toSorted((a, b) => compareCodeUnits(a.product_id, b.product_id)),
      }))
      .toSorted((a, b) => compareCodeUnits(a.group_key, b.group_key)),
    outbound_webhooks: state.webhooks
      .map((endpoint, index) => ({
        key: `webhook-${index + 1}`,
        url: stripExportUrlQuery(endpoint.url),
        topics: [
          ...new Set(
            endpoint.topics.filter((topic): topic is OutboundWebhookTopic =>
              WEBHOOK_TOPICS.some((known) => known === topic),
            ),
          ),
        ].toSorted(compareCodeUnits),
        enabled: endpoint.enabled,
        signing_secret_ref: { $secretRef: "env:SAMPLE_WEBHOOK_SIGNING" },
      }))
      .toSorted((a, b) => compareCodeUnits(a.key, b.key)),
    // `sftp_direct` targets are admin-API-only: config never carries them.
    retail_syndication_targets: state.targets
      .filter((target) => target.transport !== "sftp_direct")
      .map((target) => ({
        partner: target.partner,
        channel: target.channel,
        transport: target.transport,
        endpoint_url: stripExportUrlQuery(target.endpointUrl),
        partner_account_id: target.partnerAccountId,
        auth_header_name: target.authHeaderName,
        auth_secret_ref: target.hasCredential
          ? { $secretRef: "env:SAMPLE_PARTNER_CREDENTIAL" }
          : null,
        enabled: target.enabled,
      }))
      .toSorted((a, b) => compareCodeUnits(a.partner, b.partner)),
    ecosystem_integrations: state.integrations
      .map((connector) => ({
        kind: connector.kind,
        enabled: connector.enabled,
        settings: integrationSettingsToV1(connector.kind, connector.settings),
        credential_ref: connector.credentialSecretRef
          ? { $secretRef: connector.credentialSecretRef }
          : connector.credentialSet
            ? { $secretRef: `custody:integrations/${connector.kind}` }
            : null,
      }))
      .toSorted((a, b) => INTEGRATION_KINDS.indexOf(a.kind) - INTEGRATION_KINDS.indexOf(b.kind)),
  };
}

function integrationSettingsToV1(
  kind: IntegrationKind,
  settings: object,
): Readonly<Record<string, unknown>> {
  const values = settings as Readonly<Record<string, unknown>>;
  return Object.fromEntries(
    Object.entries<string>(INTEGRATION_SETTINGS_V1_KEYS[kind]).map(([camel, snake]) => [
      snake,
      values[camel],
    ]),
  );
}

function configResources(
  profile: ReviewsProfileV1,
  program: AdminIncentiveProgramInput,
  readOnly: ReadOnlyResources,
): ReviewsConfigResourcesV1 {
  const { host, requestPolicy: rp, widgets: w } = profile;
  const incentive: IncentiveProgramConfigV1 = {
    enabled: program.enabled,
    reward_type: program.rewardType,
    reward_value: program.rewardValue,
    currency_code: program.currencyCode,
    min_order_cents: program.minOrderCents,
    code_prefix: program.codePrefix,
    expires_in_days: program.expiresInDays,
    require_media: program.requireMedia,
    disclosure_text: program.disclosureText,
  };
  return {
    host: {
      kind: host.kind,
      shop_domain: host.shopDomain,
      deployment: host.deployment,
      storefront_base_url: host.storefrontBaseUrl,
      secrets: {
        host_client_secret: slotToRef(host.secretSlots.hostClientSecretSlot),
        checkout_signing_secret: slotToRef(host.secretSlots.checkoutSigningSecretSlot),
        revalidate_secret: slotToRef(host.secretSlots.revalidateSecretSlot),
      },
    },
    publish_policy: profile.publishPolicy,
    request_policy: {
      enabled: rp.enabled,
      delay_basis: rp.delayBasis,
      delay_days: rp.delayDays,
      fallback_days: rp.fallbackDays,
      reminders: rp.reminders,
      reminder_delay_days: rp.reminderDelayDays,
      dedup_window_days: rp.dedupWindowDays,
      max_products_per_request: rp.maxProductsPerRequest,
      consent_mode: rp.consentMode,
      excluded_product_ids: rp.excludedProductIds,
      sender_name: rp.senderName,
      sender_domain: rp.senderDomain,
      postal_address: rp.postalAddress,
      sender_adapter: rp.senderAdapter,
      ...(rp.emailTemplate ? { email_template: emailTemplateToConfig(rp.emailTemplate) } : {}),
      ...(rp.sms ? { sms: snakeKeys(rp.sms) as unknown as SmsSettingsConfigV1 } : {}),
    },
    widgets: {
      default_sort: w.defaultSort,
      ...(w.defaultLocale !== undefined ? { default_locale: w.defaultLocale } : {}),
      page_size: w.pageSize,
      show_verified_badge: w.showVerifiedBadge,
      show_photos: w.showPhotos,
      rich_snippets_product_json_ld: w.richSnippetsProductJsonLd,
      rich_snippets_store_reviews_json_ld: false,
      metafield_sync_enabled: w.metafieldSyncEnabled,
      ...(w.theme ? { theme: snakeKeys(w.theme) as unknown as WidgetThemeConfigV1 } : {}),
    },
    checkout_cro: profile.checkoutCro,
    incentive_program: incentive,
    product_review_groups: readOnly.product_review_groups,
    outbound_webhooks: readOnly.outbound_webhooks,
    retail_syndication_targets: readOnly.retail_syndication_targets,
    ecosystem_integrations: readOnly.ecosystem_integrations,
  };
}

function configDocument(resources: ReviewsConfigResourcesV1): ReviewsConfigDocumentV1 {
  return {
    schema: CONFIG_SCHEMA,
    schema_version: "1",
    content_sha256: digestHex(canonicalJson(resources)),
    resources,
  };
}

function revisionOf(doc: ReviewsConfigDocumentV1): string {
  return `cfg_${doc.content_sha256.slice(0, 16)}`;
}

function currentDocument(state: State): ReviewsConfigDocumentV1 {
  return configDocument(
    configResources(state.profile, state.program, stateReadOnlyResources(state)),
  );
}

interface ParsedConfig {
  readonly issues: ConfigValidationIssue[];
  readonly warnings: ConfigValidationIssue[];
  readonly specified: readonly ReviewsConfigResourceSection[];
  readonly profile: ReviewsProfileV1;
  readonly program: AdminIncentiveProgramInput;
  readonly readOnly: ReadOnlyResources;
}

function camelKeys(raw: Rec): Rec {
  return Object.fromEntries(
    Object.entries(raw).map(([key, value]) => [
      key.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase()),
      value,
    ]),
  );
}

/** Shallow camelCase to snake_case rename for the flat `theme` and `sms` objects. */
function snakeKeys(raw: object): Rec {
  return Object.fromEntries(
    Object.entries(raw).map(([key, value]) => [
      key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
      value,
    ]),
  );
}

function snakePath(path: string): string {
  return path.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

const PROTOTYPE_POLLUTION_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const TOP_LEVEL_CONFIG_KEYS = ["schema", "schema_version", "content_sha256", "resources"] as const;

function isSecretRefRecord(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length === 1 && typeof value.$secretRef === "string";
}

function assertNoPrototypeKeys(value: unknown, depth = 0): void {
  if (depth > MAX_JSON_DEPTH) {
    throw new Error(`Document exceeds maximum nesting depth (${MAX_JSON_DEPTH}).`);
  }
  if (Array.isArray(value)) {
    for (const item of value) assertNoPrototypeKeys(item, depth + 1);
    return;
  }
  if (isRecord(value)) {
    for (const key of Object.keys(value)) {
      if (PROTOTYPE_POLLUTION_KEYS.has(key)) {
        throw new Error(`Forbidden prototype key "${key}".`);
      }
      assertNoPrototypeKeys(value[key], depth + 1);
    }
  }
}

function deepMergeOverlayValue(base: unknown, overlay: unknown, depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) {
    throw new Error(`Overlay merge exceeds maximum nesting depth (${MAX_JSON_DEPTH}).`);
  }
  if (overlay === undefined) return out(base);
  if (isSecretRefRecord(overlay) || isSecretRefRecord(base) || Array.isArray(overlay)) {
    return out(overlay);
  }
  if (isRecord(base) && isRecord(overlay)) {
    const merged: Record<string, unknown> = {};
    for (const key of Object.keys(base)) merged[key] = out(base[key]);
    for (const key of Object.keys(overlay)) {
      if (PROTOTYPE_POLLUTION_KEYS.has(key)) {
        throw new Error(`Forbidden prototype key "${key}" in overlay.`);
      }
      merged[key] = deepMergeOverlayValue(merged[key], overlay[key], depth + 1);
    }
    return merged;
  }
  return out(overlay);
}

function mergeConfigOverlay(
  doc: unknown,
  overlay: unknown,
  issues: ConfigValidationIssue[],
): unknown {
  const docSafe = assertSafeJsonStructure(doc);
  if (!docSafe.ok) {
    issues.push(docSafe.issue);
    return null;
  }
  try {
    assertNoPrototypeKeys(doc);
  } catch (error) {
    issues.push({
      path: "$",
      code: "INVALID_PROTOTYPE_KEY",
      message: error instanceof Error ? error.message : "Forbidden prototype key.",
    });
    return null;
  }
  if (overlay === undefined || overlay === null) return doc;
  const overlaySafe = assertSafeJsonStructure(overlay);
  if (!overlaySafe.ok) {
    issues.push(overlaySafe.issue);
    return null;
  }
  if (!isRecord(doc)) {
    issues.push({
      path: "",
      code: "invalid_document",
      message: "Expected a config document object.",
    });
    return null;
  }
  if (!isRecord(overlay)) {
    issues.push({
      path: "overlay",
      code: "INVALID_OVERLAY",
      message: "Overlay must be a plain JSON object.",
    });
    return null;
  }
  try {
    assertNoPrototypeKeys(overlay);
    const merged = deepMergeOverlayValue(doc, overlay) as Record<string, unknown>;
    if ("content_sha256" in merged && !("content_sha256" in overlay)) {
      delete merged.content_sha256;
    }
    const mergedSafe = assertSafeJsonStructure(merged);
    if (!mergedSafe.ok) {
      issues.push(mergedSafe.issue);
      return null;
    }
    return merged;
  } catch (error) {
    issues.push({
      path: "overlay",
      code: "INVALID_OVERLAY",
      message: error instanceof Error ? error.message : "Failed to merge overlay.",
    });
    return null;
  }
}

const PRODUCT_GROUP_CONFIG_KEYS = ["group_key", "scope", "title", "members"] as const;
const OUTBOUND_WEBHOOK_CONFIG_KEYS = [
  "key",
  "url",
  "topics",
  "enabled",
  "signing_secret_ref",
] as const;
const RETAIL_TARGET_CONFIG_KEYS = [
  "partner",
  "channel",
  "transport",
  "endpoint_url",
  "partner_account_id",
  "auth_header_name",
  "auth_secret_ref",
  "enabled",
] as const;

function isValidSecretRefValue(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.keys(value).length === 1 &&
    typeof value.$secretRef === "string" &&
    SECRET_REF_PATTERN.test(value.$secretRef) &&
    !value.$secretRef.includes("..")
  );
}

function parseReadOnlySections(
  resources: Rec,
  base: ReadOnlyResources,
  issues: ConfigValidationIssue[],
): ReadOnlyResources {
  let product_review_groups = base.product_review_groups;
  if (resources.product_review_groups !== undefined) {
    if (!Array.isArray(resources.product_review_groups)) {
      issues.push({
        path: "resources.product_review_groups",
        code: "INVALID_TYPE",
        message: "resources.product_review_groups must be an array.",
      });
    } else {
      const seenKeys = new Set<string>();
      const parsedGroups: ProductReviewGroupConfigV1[] = [];
      for (let i = 0; i < resources.product_review_groups.length; i++) {
        const item = resources.product_review_groups[i];
        const p = `resources.product_review_groups[${i}]`;
        if (!isRecord(item)) {
          issues.push({ path: p, code: "INVALID_TYPE", message: `${p} must be an object.` });
          continue;
        }
        const before = issues.length;
        rejectUnknownKeys(item, PRODUCT_GROUP_CONFIG_KEYS, p, issues);
        if (issues.length > before) continue;

        let parsedGroup;
        try {
          parsedGroup = parseProductGroupInput({
            groupKey: item.group_key,
            scope: item.scope,
            title: item.title,
          });
        } catch (error) {
          issues.push({
            path: p,
            code: "INVALID_PRODUCT_GROUP",
            message: error instanceof Error ? error.message : "Invalid product review group.",
          });
          continue;
        }
        if (seenKeys.has(parsedGroup.groupKey)) {
          issues.push({
            path: `${p}.group_key`,
            code: "DUPLICATE_KEY",
            message: `Duplicate product_review_groups group_key "${parsedGroup.groupKey}".`,
          });
          continue;
        }
        seenKeys.add(parsedGroup.groupKey);

        let members: ProductReviewGroupMemberConfigV1[] = [];
        if (item.members !== undefined) {
          if (!Array.isArray(item.members)) {
            issues.push({
              path: `${p}.members`,
              code: "INVALID_TYPE",
              message: `${p}.members must be an array.`,
            });
            continue;
          }
          if (item.members.length > 0) {
            const camelMembers: Array<Record<string, unknown>> = [];
            let memberBad = false;
            for (let mIdx = 0; mIdx < item.members.length; mIdx++) {
              const member = item.members[mIdx];
              const mp = `${p}.members[${mIdx}]`;
              if (!isRecord(member)) {
                issues.push({
                  path: mp,
                  code: "INVALID_TYPE",
                  message: `${mp} must be an object.`,
                });
                memberBad = true;
                continue;
              }
              const pre = issues.length;
              rejectUnknownKeys(member, ["product_id", "role"], mp, issues);
              if (issues.length > pre) {
                memberBad = true;
                continue;
              }
              camelMembers.push({
                productId: member.product_id,
                ...(member.role !== undefined ? { role: member.role } : {}),
              });
            }
            if (memberBad) continue;
            try {
              const parsedMembers = parseProductGroupConfigMembers(camelMembers);
              members = parsedMembers
                .map((m) => ({ product_id: m.productId, role: m.role }))
                .toSorted((a, b) => compareCodeUnits(a.product_id, b.product_id));
            } catch (error) {
              const detail =
                error instanceof ReviewError && isRecord(error.detail) ? error.detail : undefined;
              issues.push({
                path: `${p}.members`,
                code:
                  detail?.problem === "duplicate_product"
                    ? "DUPLICATE_KEY"
                    : "INVALID_GROUP_MEMBER",
                message: error instanceof Error ? error.message : "Invalid product group members.",
              });
              continue;
            }
          }
        }
        parsedGroups.push({
          group_key: parsedGroup.groupKey,
          scope: parsedGroup.scope,
          title: parsedGroup.title,
          members,
        });
      }
      product_review_groups = parsedGroups.toSorted((a, b) =>
        compareCodeUnits(a.group_key, b.group_key),
      );
    }
  }

  let outbound_webhooks = base.outbound_webhooks;
  if (resources.outbound_webhooks !== undefined) {
    if (!Array.isArray(resources.outbound_webhooks)) {
      issues.push({
        path: "resources.outbound_webhooks",
        code: "INVALID_TYPE",
        message: "resources.outbound_webhooks must be an array.",
      });
    } else {
      if (resources.outbound_webhooks.length > MAX_WEBHOOK_ENDPOINTS_PER_TENANT) {
        issues.push({
          path: "resources.outbound_webhooks",
          code: "ENDPOINT_LIMIT_EXCEEDED",
          message: `At most ${MAX_WEBHOOK_ENDPOINTS_PER_TENANT} outbound webhooks are allowed per tenant.`,
        });
      }
      const seenKeys = new Set<string>();
      const parsedHooks: OutboundWebhookConfigV1[] = [];
      for (let i = 0; i < resources.outbound_webhooks.length; i++) {
        const item = resources.outbound_webhooks[i];
        const p = `resources.outbound_webhooks[${i}]`;
        if (!isRecord(item)) {
          issues.push({ path: p, code: "INVALID_TYPE", message: `${p} must be an object.` });
          continue;
        }
        const before = issues.length;
        rejectUnknownKeys(item, OUTBOUND_WEBHOOK_CONFIG_KEYS, p, issues);
        if (issues.length > before) continue;

        if (typeof item.key !== "string" || !RESOURCE_KEY_PATTERN.test(item.key)) {
          issues.push({
            path: `${p}.key`,
            code: "INVALID_RESOURCE_KEY",
            message: `${p}.key must match ^[a-z0-9][a-z0-9_-]{0,63}$.`,
          });
          continue;
        }
        if (seenKeys.has(item.key)) {
          issues.push({
            path: `${p}.key`,
            code: "DUPLICATE_KEY",
            message: `Duplicate outbound_webhooks key "${item.key}".`,
          });
          continue;
        }
        seenKeys.add(item.key);

        const validated = validateOutboundWebhookInput({
          url: item.url,
          topics: item.topics,
          ...(item.enabled !== undefined ? { enabled: item.enabled } : {}),
        });
        if (!validated.ok) {
          issues.push({
            path: p,
            code: "INVALID_OUTBOUND_WEBHOOK",
            message: `Outbound webhook "${item.key}" invalid: ${validated.error}.`,
          });
          continue;
        }
        const secretParam = findSecretQueryParam(new URL(validated.value.url));
        if (secretParam) {
          issues.push({
            path: `${p}.url`,
            code: "RAW_SECRET_FORBIDDEN",
            message: `${p}.url must not carry credentials in query parameter "${secretParam}".`,
          });
        }
        if (!isValidSecretRefValue(item.signing_secret_ref)) {
          issues.push({
            path: `${p}.signing_secret_ref`,
            code: "INVALID_SECRET_REF",
            message: `${p}.signing_secret_ref must be a single-field { "$secretRef": "..." } reference.`,
          });
          continue;
        }
        parsedHooks.push({
          key: item.key,
          url: validated.value.url,
          topics: [...new Set(validated.value.topics)].toSorted(compareCodeUnits),
          enabled: validated.value.enabled,
          signing_secret_ref: {
            $secretRef: (item.signing_secret_ref as { readonly $secretRef: string }).$secretRef,
          },
        });
      }
      outbound_webhooks = parsedHooks.toSorted((a, b) => compareCodeUnits(a.key, b.key));
    }
  }

  let retail_syndication_targets = base.retail_syndication_targets;
  if (resources.retail_syndication_targets !== undefined) {
    if (!Array.isArray(resources.retail_syndication_targets)) {
      issues.push({
        path: "resources.retail_syndication_targets",
        code: "INVALID_TYPE",
        message: "resources.retail_syndication_targets must be an array.",
      });
    } else {
      const seenPartners = new Set<string>();
      const parsedTargets: RetailSyndicationTargetConfigV1[] = [];
      for (let i = 0; i < resources.retail_syndication_targets.length; i++) {
        const item = resources.retail_syndication_targets[i];
        const p = `resources.retail_syndication_targets[${i}]`;
        if (!isRecord(item)) {
          issues.push({ path: p, code: "INVALID_TYPE", message: `${p} must be an object.` });
          continue;
        }
        const before = issues.length;
        rejectUnknownKeys(item, RETAIL_TARGET_CONFIG_KEYS, p, issues);
        if (issues.length > before) continue;

        const validated = validateSyndicationTargetInput({
          partner: item.partner,
          channel: item.channel,
          transport: item.transport,
          endpointUrl: item.endpoint_url,
          ...(item.partner_account_id !== undefined
            ? { partnerAccountId: item.partner_account_id }
            : {}),
          ...(item.auth_header_name !== undefined ? { authHeaderName: item.auth_header_name } : {}),
          ...(item.enabled !== undefined ? { enabled: item.enabled } : {}),
        });
        if (!validated.ok) {
          issues.push({
            path: p,
            code: "INVALID_SYNDICATION_TARGET",
            message: `Retail syndication target invalid: ${validated.error}.`,
          });
          continue;
        }
        const endpointUrl = validated.value.endpointUrl;
        if (endpointUrl === null) {
          issues.push({
            path: `${p}.endpoint_url`,
            code: "INVALID_SYNDICATION_TARGET",
            message: "Retail syndication target invalid: invalid_endpoint_url.",
          });
          continue;
        }
        if (seenPartners.has(validated.value.partner)) {
          issues.push({
            path: `${p}.partner`,
            code: "DUPLICATE_KEY",
            message: `Duplicate retail_syndication_targets partner "${validated.value.partner}".`,
          });
          continue;
        }
        seenPartners.add(validated.value.partner);

        const secretParam = findSecretQueryParam(new URL(endpointUrl));
        if (secretParam) {
          issues.push({
            path: `${p}.endpoint_url`,
            code: "RAW_SECRET_FORBIDDEN",
            message: `${p}.endpoint_url must not carry credentials in query parameter "${secretParam}".`,
          });
        }
        let authSecretRef: { readonly $secretRef: string } | null = null;
        if (item.auth_secret_ref !== undefined && item.auth_secret_ref !== null) {
          if (!isValidSecretRefValue(item.auth_secret_ref)) {
            issues.push({
              path: `${p}.auth_secret_ref`,
              code: "INVALID_SECRET_REF",
              message: `${p}.auth_secret_ref must be null or a single-field { "$secretRef": "..." } reference.`,
            });
            continue;
          }
          authSecretRef = {
            $secretRef: (item.auth_secret_ref as { readonly $secretRef: string }).$secretRef,
          };
        }
        parsedTargets.push({
          partner: validated.value.partner,
          channel: validated.value.channel,
          transport: validated.value.transport,
          endpoint_url: endpointUrl,
          partner_account_id: validated.value.partnerAccountId,
          auth_header_name: validated.value.authHeaderName,
          auth_secret_ref: authSecretRef,
          enabled: validated.value.enabled,
        });
      }
      retail_syndication_targets = parsedTargets.toSorted((a, b) =>
        compareCodeUnits(a.partner, b.partner),
      );
    }
  }
  return {
    product_review_groups,
    outbound_webhooks,
    retail_syndication_targets,
    ecosystem_integrations: parseEcosystemIntegrations(resources, base, issues),
  };
}

const INTEGRATION_CONFIG_KEYS = ["kind", "enabled", "settings", "credential_ref"] as const;

function parseEcosystemIntegrations(
  resources: Rec,
  base: ReadOnlyResources,
  issues: ConfigValidationIssue[],
): readonly EcosystemIntegrationConfigV1[] {
  const section = "resources.ecosystem_integrations";
  const raw = resources.ecosystem_integrations;
  if (raw === undefined) return base.ecosystem_integrations;
  if (!Array.isArray(raw)) {
    issues.push({ path: section, code: "INVALID_TYPE", message: `${section} must be an array.` });
    return base.ecosystem_integrations;
  }
  if (raw.length > INTEGRATION_KINDS.length) {
    issues.push({
      path: section,
      code: "CONNECTOR_LIMIT_EXCEEDED",
      message: `At most ${INTEGRATION_KINDS.length} ecosystem integrations are allowed, one per kind.`,
    });
    return base.ecosystem_integrations;
  }
  const seen = new Set<IntegrationKind>();
  const parsed: EcosystemIntegrationConfigV1[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item: unknown = raw[i];
    const p = `${section}[${i}]`;
    if (!isRecord(item)) {
      issues.push({ path: p, code: "INVALID_TYPE", message: `${p} must be an object.` });
      continue;
    }
    const before = issues.length;
    rejectUnknownKeys(item, INTEGRATION_CONFIG_KEYS, p, issues);
    if (issues.length > before) continue;
    const kind = INTEGRATION_KINDS.find((known) => known === item.kind);
    if (kind === undefined) {
      issues.push({
        path: `${p}.kind`,
        code: "INVALID_INTEGRATION_KIND",
        message: `${p}.kind must be one of ${INTEGRATION_KINDS.join(", ")}.`,
      });
      continue;
    }
    if (seen.has(kind)) {
      issues.push({
        path: `${p}.kind`,
        code: "DUPLICATE_KEY",
        message: `Duplicate ecosystem_integrations kind "${kind}".`,
      });
      continue;
    }
    seen.add(kind);
    if (typeof item.enabled !== "boolean") {
      issues.push({
        path: `${p}.enabled`,
        code: "INVALID_TYPE",
        message: `${p}.enabled must be a boolean.`,
      });
      continue;
    }
    const keys: Readonly<Record<string, string>> = INTEGRATION_SETTINGS_V1_KEYS[kind];
    const settingsRaw = isRecord(item.settings) ? item.settings : null;
    const unknownKey =
      settingsRaw === null
        ? "settings"
        : Object.keys(settingsRaw).find((key) => !Object.values(keys).includes(key));
    const camel = Object.fromEntries(
      Object.entries(keys).map(([camelKey, snake]) => [camelKey, settingsRaw?.[snake]]),
    );
    const checked = validateIntegrationSettings(kind, camel);
    if (unknownKey !== undefined || !checked.ok) {
      const field = unknownKey ?? Object.keys((checked as { errors: object }).errors)[0] ?? "";
      const path = `${p}.settings${unknownKey === "settings" ? "" : `.${keys[field] ?? field}`}`;
      issues.push({
        path,
        code: "INVALID_INTEGRATION_SETTINGS",
        message: `${path} is missing or invalid for the ${kind} integration.`,
      });
      continue;
    }
    let credentialRef: { readonly $secretRef: string } | null = null;
    if (item.credential_ref !== undefined && item.credential_ref !== null) {
      if (!isValidSecretRefValue(item.credential_ref)) {
        issues.push({
          path: `${p}.credential_ref`,
          code: "INVALID_SECRET_REF",
          message: `${p}.credential_ref must be null or a single-field { "$secretRef": "..." } reference.`,
        });
        continue;
      }
      credentialRef = {
        $secretRef: (item.credential_ref as { readonly $secretRef: string }).$secretRef,
      };
    }
    parsed.push({
      kind,
      enabled: item.enabled,
      settings: integrationSettingsToV1(kind, checked.settings),
      credential_ref: credentialRef,
    });
  }
  return parsed.toSorted(
    (a, b) => INTEGRATION_KINDS.indexOf(a.kind) - INTEGRATION_KINDS.indexOf(b.kind),
  );
}

function parseConfig(
  state: State,
  rawDoc: unknown,
  overlay: unknown,
  options: { readonly standalone: boolean },
): ParsedConfig {
  const issues: ConfigValidationIssue[] = [];
  const warnings: ConfigValidationIssue[] = [];
  const baseProfile = options.standalone ? DEFAULT_STANDALONE_PROFILE : state.profile;
  const baseProgram: AdminIncentiveProgramInput = options.standalone
    ? DEFAULT_STANDALONE_PROGRAM
    : state.program;
  const baseReadOnly = options.standalone
    ? EMPTY_READ_ONLY_RESOURCES
    : stateReadOnlyResources(state);
  const base = { profile: baseProfile, program: baseProgram, readOnly: baseReadOnly };
  const doc = mergeConfigOverlay(rawDoc, overlay, issues);
  if (issues.length > 0) return { issues, warnings, specified: [], ...base };
  if (!isRecord(doc)) {
    issues.push({
      path: "",
      code: "invalid_document",
      message: "Expected a config document object.",
    });
    return { issues, warnings, specified: [], ...base };
  }
  rejectUnknownKeys(doc, TOP_LEVEL_CONFIG_KEYS, "", issues);
  if (doc.schema !== CONFIG_SCHEMA) {
    issues.push({
      path: "schema",
      code: "invalid_schema",
      message: `Expected schema ${CONFIG_SCHEMA}.`,
    });
  }
  if (doc.schema_version !== "1") {
    issues.push({
      path: "schema_version",
      code: "invalid_schema",
      message: "Expected schema_version 1.",
    });
  }
  if (doc.content_sha256 !== undefined) {
    if (typeof doc.content_sha256 !== "string" || !SHA256_HEX_PATTERN.test(doc.content_sha256)) {
      issues.push({
        path: "content_sha256",
        code: "INVALID_CONTENT_SHA256",
        message: "content_sha256 must be a 64-character lowercase hex SHA-256 digest.",
      });
    }
  }
  const resources = isRecord(doc.resources) ? doc.resources : {};
  if (!isRecord(doc.resources)) {
    issues.push({
      path: "resources",
      code: "invalid_document",
      message: "Expected a resources object.",
    });
  }
  const known: readonly string[] = [...MANAGED_SECTIONS, ...READ_ONLY_SECTIONS];
  for (const key of Object.keys(resources)) {
    if (!known.includes(key)) {
      issues.push({
        path: `resources.${key}`,
        code: "unknown_section",
        message: "Unknown resource section.",
      });
    }
  }
  const specified = [...MANAGED_SECTIONS, ...READ_ONLY_SECTIONS].filter(
    (section) => resources[section] !== undefined,
  );
  const readOnly = parseReadOnlySections(resources, baseReadOnly, issues);
  const currentReadOnly = stateReadOnlyResources(state);
  for (const section of READ_ONLY_SECTIONS) {
    if (
      resources[section] !== undefined &&
      canonicalJson(readOnly[section]) !== canonicalJson(currentReadOnly[section])
    ) {
      warnings.push({
        path: `resources.${section}`,
        code: "read_only_in_sample",
        message: "Sample data keeps this section read-only here. Change it from its own screen.",
      });
    }
  }

  let requestPolicyShape: unknown = undefined;
  if (resources.request_policy !== undefined) {
    if (!isRecord(resources.request_policy)) {
      issues.push({
        path: "resources.request_policy",
        code: "INVALID_TYPE",
        message: "resources.request_policy must be an object.",
      });
    } else {
      const filteredRequest = Object.fromEntries(
        Object.entries(resources.request_policy).filter(
          ([key]) => !REQUEST_POLICY_SAFE_CONFIG_KEYS.has(key),
        ),
      );
      for (const path of findForbiddenSignals(filteredRequest, "resources.request_policy")) {
        issues.push({
          path,
          code: "FORBIDDEN_SIGNAL",
          message:
            "FTC 16 CFR 465 forbids request rules naming rating, sentiment, or refund signals.",
        });
      }
      rejectUnknownKeys(
        resources.request_policy,
        REQUEST_POLICY_CONFIG_KEYS,
        "resources.request_policy",
        issues,
      );
      const camelPolicy = camelKeys(resources.request_policy);
      const sms = resources.request_policy.sms;
      requestPolicyShape = {
        ...camelPolicy,
        ...(resources.request_policy.email_template === undefined
          ? {}
          : {
              emailTemplate: emailTemplateFromConfig(
                resources.request_policy.email_template,
                issues,
              ),
            }),
        ...(isRecord(sms) ? { sms: camelKeys(sms) } : {}),
      };
    }
  }

  let widgetsShape: unknown = undefined;
  if (resources.widgets !== undefined) {
    if (!isRecord(resources.widgets)) {
      issues.push({
        path: "resources.widgets",
        code: "INVALID_TYPE",
        message: "resources.widgets must be an object.",
      });
    } else {
      rejectUnknownKeys(resources.widgets, WIDGETS_CONFIG_KEYS, "resources.widgets", issues);
      const theme = resources.widgets.theme;
      widgetsShape = {
        ...camelKeys(resources.widgets),
        ...(isRecord(theme) ? { theme: camelKeys(theme) } : {}),
      };
    }
  }

  const hostShape =
    resources.host === undefined ? undefined : hostFromConfig(resources.host, issues);

  const shape: Rec = {
    ...(hostShape === undefined ? {} : { host: hostShape }),
    ...(resources.publish_policy === undefined ? {} : { publishPolicy: resources.publish_policy }),
    ...(requestPolicyShape === undefined ? {} : { requestPolicy: requestPolicyShape }),
    ...(widgetsShape === undefined ? {} : { widgets: widgetsShape }),
    ...(resources.checkout_cro === undefined ? {} : { checkoutCro: resources.checkout_cro }),
  };
  const parsed = parseProfileInput(shape, baseProfile, state.seededCheckoutCro, options.standalone);

  const programIssues: ConfigValidationIssue[] = [];
  let program: AdminIncentiveProgramInput = baseProgram;
  if (resources.incentive_program !== undefined) {
    if (!isRecord(resources.incentive_program)) {
      issues.push({
        path: "resources.incentive_program",
        code: "INVALID_TYPE",
        message: "resources.incentive_program must be an object.",
      });
    } else {
      const gatePath = findIncentiveRatingGatePath(
        resources.incentive_program,
        "resources.incentive_program",
      );
      if (gatePath !== null) {
        issues.push({
          path: gatePath,
          code: "FORBIDDEN_SIGNAL",
          message: "FTC 16 CFR 465 forbids rating- or sentiment-gated incentives.",
        });
      } else {
        const preCount = issues.length;
        rejectUnknownKeys(
          resources.incentive_program,
          INCENTIVE_CONFIG_KEYS,
          "resources.incentive_program",
          issues,
        );
        if (issues.length === preCount) {
          program = parseIncentive(
            camelKeys(resources.incentive_program),
            baseProgram,
            programIssues,
            "incentiveProgram",
          );
        }
      }
    }
  }
  for (const issue of [...parsed.issues, ...programIssues]) {
    issues.push({ ...issue, path: `resources.${snakePath(issue.path)}` });
  }
  return { issues, warnings, specified, profile: parsed.profile, program, readOnly };
}

function validateConfig(
  state: State,
  doc: unknown,
  overlay?: unknown,
): ReviewsConfigValidationResult {
  const parsed = parseConfig(state, doc, overlay, { standalone: true });
  if (parsed.issues.length > 0) {
    return out({
      valid: false,
      adapted_from: null,
      issues: parsed.issues,
      warnings: parsed.warnings,
      canonical: null,
      revision: null,
      content_sha256: null,
      specified_sections: parsed.specified,
    });
  }
  const canonical = configDocument(
    configResources(parsed.profile, parsed.program, parsed.readOnly),
  );
  const canonicalSafe = assertConfigDocumentWithinLimits(canonical);
  if (!canonicalSafe.ok) {
    return out({
      valid: false,
      adapted_from: null,
      issues: [canonicalSafe.issue],
      warnings: parsed.warnings,
      canonical: null,
      revision: null,
      content_sha256: null,
      specified_sections: parsed.specified,
    });
  }
  return out({
    valid: true,
    adapted_from: null,
    issues: [],
    warnings: parsed.warnings,
    canonical,
    revision: revisionOf(canonical),
    content_sha256: canonical.content_sha256,
    specified_sections: parsed.specified,
  });
}

const hasChanged = (a: unknown, b: unknown): boolean => canonicalJson(a) !== canonicalJson(b);

const requestSender = (policy: ReviewsConfigResourcesV1["request_policy"]): unknown[] => [
  policy.sender_adapter,
  policy.sender_name,
  policy.sender_domain,
  policy.postal_address,
  policy.enabled,
];

function assessRisk(
  before: ReviewsConfigResourcesV1,
  after: ReviewsConfigResourcesV1,
): ConfigDiffRisk {
  const reasons: { readonly level: ConfigDiffRisk["level"]; readonly text: string }[] = [];
  if (hasChanged(before.host, after.host)) {
    reasons.push({ level: "high", text: "Changes how this store is connected." });
  }
  if (!before.publish_policy.auto_publish_clean && after.publish_policy.auto_publish_clean) {
    reasons.push({ level: "high", text: "Publishes clean reviews without a person reading them." });
  }
  if (hasChanged(before.publish_policy.checks, after.publish_policy.checks)) {
    reasons.push({ level: "medium", text: "Changes which screening checks run." });
  }
  if (hasChanged(requestSender(before.request_policy), requestSender(after.request_policy))) {
    reasons.push({
      level: "medium",
      text: "Changes who review requests come from or whether they send.",
    });
  }
  if (hasChanged(before.checkout_cro, after.checkout_cro)) {
    reasons.push({
      level: "medium",
      text: "Changes checkout blocks or experiments that shoppers may see.",
    });
  }
  if (!before.incentive_program.enabled && after.incentive_program.enabled) {
    reasons.push({ level: "medium", text: "Turns on thank-you coupons." });
  }
  const order = { low: 0, medium: 1, high: 2 } as const;
  const level = reasons.reduce<ConfigDiffRisk["level"]>(
    (top, reason) => (order[reason.level] > order[top] ? reason.level : top),
    "low",
  );
  return { level, reasons: reasons.map((reason) => reason.text) };
}

function diffConfig(
  state: State,
  doc: unknown,
  prune: boolean,
  overlay?: unknown,
): { readonly plan: ReviewsConfigDiffPlan; readonly parsed: ParsedConfig } {
  const parsed = parseConfig(state, doc, overlay, { standalone: false });
  if (parsed.issues.length > 0) fail(422, "CONFIG_INVALID", { issues: parsed.issues });
  const proposed = configDocument(configResources(parsed.profile, parsed.program, parsed.readOnly));
  const proposedSafe = assertConfigDocumentWithinLimits(proposed);
  if (!proposedSafe.ok) fail(422, "CONFIG_INVALID", { issues: [proposedSafe.issue] });
  const current = currentDocument(state);
  const desiredResources = configResources(
    parsed.profile,
    parsed.program,
    stateReadOnlyResources(state),
  );
  const desired = configDocument(desiredResources);
  const desiredSafe = assertConfigDocumentWithinLimits(desired);
  if (!desiredSafe.ok) fail(422, "CONFIG_INVALID", { issues: [desiredSafe.issue] });
  const operations: ConfigDiffOperation[] = MANAGED_SECTIONS.filter((section) =>
    parsed.specified.includes(section),
  ).map((section) => {
    const before = current.resources[section];
    const after = desiredResources[section];
    return {
      resource: section,
      action: canonicalJson(before) === canonicalJson(after) ? "unchanged" : "update",
      before,
      after,
    };
  });
  const count = (action: ConfigDiffOperation["action"]): number =>
    operations.filter((operation) => operation.action === action).length;
  const hasChanges = operations.some((operation) => operation.action !== "unchanged");
  const baseRevision = revisionOf(current);
  const desiredRevision = revisionOf(desired);
  const unmanaged = [
    ...current.resources.product_review_groups.map(
      (group) => `product_review_groups/${group.group_key}`,
    ),
    ...current.resources.outbound_webhooks.map((hook) => `outbound_webhooks/${hook.key}`),
    ...current.resources.retail_syndication_targets.map(
      (target) => `retail_syndication_targets/${target.partner}:${target.channel}`,
    ),
    ...current.resources.ecosystem_integrations.map(
      (integration) => `ecosystem_integrations/${integration.kind}`,
    ),
  ];
  const plan: ReviewsConfigDiffPlan = {
    schema: CONFIG_SCHEMA,
    schema_version: "1",
    adapted_from: null,
    base_revision: baseRevision,
    desired_revision: desiredRevision,
    plan_hash: `sha256:${digestHex(canonicalJson([baseRevision, desiredRevision, prune, operations.map((o) => [o.resource, o.action])]))}`,
    prune,
    in_sync: !hasChanges,
    has_changes: hasChanges,
    summary: { create: 0, update: count("update"), delete: 0, unchanged: count("unchanged") },
    risk: assessRisk(current.resources, desiredResources),
    operations,
    unmanaged,
    desired,
    effective_desired: desired,
    specified_sections: parsed.specified,
  };
  return { plan: out(plan), parsed };
}

function exportConfig(state: State): AdminConfigExport {
  const config = currentDocument(state);
  return out({ revision: revisionOf(config), content_sha256: config.content_sha256, config });
}

function applyConfig(ctx: Ctx, input: AdminConfigApplyInput): AdminConfigApplyReceipt {
  const dryRun = input.dryRun !== false;
  const prune = input.prune === true;

  let expectedRevision: string | undefined;
  if (input.expectedRevision !== undefined) {
    const parsed = parseExpectedRevisionValue(input.expectedRevision);
    if (!parsed.ok) fail(400, "INVALID_PRECONDITION", { message: parsed.message });
    expectedRevision = parsed.value;
  }

  let planHash: string | undefined;
  if (input.planHash !== undefined) {
    const parsed = parsePlanHashValue(input.planHash);
    if (!parsed.ok) fail(400, "INVALID_PRECONDITION", { message: parsed.message });
    planHash = parsed.value;
  }

  let idempotencyKey: string | undefined;
  if (input.idempotencyKey !== undefined) {
    const parsed = parseIdempotencyKeyValue(input.idempotencyKey);
    if (!parsed.ok) fail(400, "INVALID_PRECONDITION", { message: parsed.message });
    idempotencyKey = parsed.value;
  }

  const configSafe = assertSafeJsonStructure(input.config);
  if (!configSafe.ok) fail(422, "CONFIG_INVALID", { issues: [configSafe.issue] });
  if (input.overlay !== undefined && input.overlay !== null) {
    const overlaySafe = assertSafeJsonStructure(input.overlay);
    if (!overlaySafe.ok) fail(422, "CONFIG_INVALID", { issues: [overlaySafe.issue] });
  }

  let fingerprint: string | undefined;
  if (!dryRun && idempotencyKey !== undefined) {
    fingerprint = digestHex(
      canonicalJson({
        config: input.config,
        overlay: input.overlay ?? null,
        prune,
        expectedRevision: expectedRevision ?? null,
        planHash: planHash ?? null,
      }),
    );
    const replay = ctx.state.configReceipts.get(idempotencyKey);
    if (replay !== undefined) {
      if (replay.fingerprint !== fingerprint) fail(409, "IDEMPOTENCY_CONFLICT");
      return out({ ...replay.receipt, idempotent_replay: true });
    }
  }

  const { plan, parsed } = diffConfig(ctx.state, input.config, prune, input.overlay);
  if (!dryRun && (expectedRevision === undefined || planHash === undefined)) {
    fail(428, "PRECONDITION_REQUIRED");
  }
  if (parsed.profile.host.kind !== ctx.state.profile.host.kind) {
    fail(400, "HOST_KIND_IMMUTABLE");
  }
  if (expectedRevision !== undefined && expectedRevision !== plan.base_revision) {
    fail(409, "REVISION_CONFLICT");
  }
  if (planHash !== undefined && planHash !== plan.plan_hash) {
    fail(409, "PLAN_HASH_CONFLICT");
  }

  const before = currentDocument(ctx.state);
  const beforeSafe = assertConfigDocumentWithinLimits(before);
  if (!beforeSafe.ok) fail(422, "CONFIG_INVALID", { issues: [beforeSafe.issue] });
  if (dryRun) {
    return out({
      schema: CONFIG_SCHEMA,
      schema_version: "1",
      adapted_from: null,
      dry_run: true,
      applied: false,
      idempotent_replay: false,
      revision: plan.base_revision,
      before_revision: plan.base_revision,
      after_revision: plan.desired_revision,
      content_sha256: before.content_sha256,
      plan,
      config: before,
      rollback_snapshot: before,
    });
  }

  if (plan.has_changes) {
    commitProfile(ctx, parsed.profile);
    ctx.state.program = { ...parsed.program, tenantId: SAMPLE_TENANT_ID, updatedAt: ctx.now() };
  }
  const config = currentDocument(ctx.state);
  const receipt: AdminConfigApplyReceipt = {
    schema: CONFIG_SCHEMA,
    schema_version: "1",
    adapted_from: null,
    dry_run: false,
    applied: plan.has_changes,
    idempotent_replay: false,
    revision: revisionOf(config),
    before_revision: revisionOf(before),
    after_revision: revisionOf(config),
    content_sha256: config.content_sha256,
    plan,
    config,
    rollback_snapshot: before,
  };
  if (idempotencyKey !== undefined && fingerprint !== undefined) {
    ctx.state.configReceipts.set(idempotencyKey, { fingerprint, receipt });
  }
  return out(receipt);
}

const CONFIG_JSON_SCHEMA: AdminConfigJsonSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://schemas.archwayai.com/config/archway.reviews.config.v1.json",
  title: "Reviews configuration, version 1",
  type: "object",
  required: ["schema", "schema_version", "resources"],
  additionalProperties: false,
  properties: {
    schema: { const: CONFIG_SCHEMA },
    schema_version: { const: "1" },
    content_sha256: { type: "string" },
    resources: {
      type: "object",
      additionalProperties: false,
      properties: {
        host: { type: "object" },
        publish_policy: { type: "object" },
        request_policy: { type: "object" },
        widgets: { type: "object" },
        checkout_cro: { type: "object" },
        incentive_program: { type: "object" },
        product_review_groups: { type: "array" },
        outbound_webhooks: { type: "array" },
        retail_syndication_targets: { type: "array" },
        ecosystem_integrations: { type: "array" },
      },
    },
  },
};

const MCP_MANIFEST: AdminMcpManifest = {
  schema: "archway.mcp.v1",
  server: {
    name: "reviews-sample",
    version: "0.1.0",
    configSchema: "https://schemas.archwayai.com/config/archway.reviews.config.v1.json",
  },
  endpoints: { manifest: "/mcp/manifest", rpc: "/mcp" },
  resources: [
    { uri: "reviews://setup", name: "Setup status", mimeType: "application/json" },
    { uri: "reviews://config", name: "Reviews configuration", mimeType: "application/json" },
  ],
  tools: [
    {
      name: "list_moderation_queue",
      description: "List reviews waiting for a decision. Ratings are never included.",
      readOnly: true,
      approvalRequired: false,
      personOnly: false,
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "draft_reply",
      description: "Draft a reply to a decided review for a person to approve.",
      readOnly: true,
      approvalRequired: false,
      personOnly: false,
      inputSchema: {
        type: "object",
        required: ["reviewId"],
        properties: { reviewId: { type: "string" } },
      },
    },
    {
      name: "decide_review",
      description: "Publish or reject a review. Only a person can approve this.",
      readOnly: false,
      approvalRequired: true,
      personOnly: true,
      inputSchema: {
        type: "object",
        required: ["reviewId", "decision"],
        properties: { reviewId: { type: "string" }, decision: { type: "object" } },
      },
    },
    {
      name: "apply_config",
      description: "Apply a reviews configuration document after a person approves the plan.",
      readOnly: false,
      approvalRequired: true,
      personOnly: true,
      inputSchema: {
        type: "object",
        required: ["config"],
        properties: { config: { type: "object" } },
      },
    },
  ],
};

const REQUEST_HEALTH: RequestHealthSnapshot = {
  byState: {
    waiting_for_trigger: 9,
    scheduled: 14,
    sent: 61,
    submitted: 17,
    bounced: 2,
    complained: 0,
    not_requested: 11,
  },
  byExitReason: { no_consent: 5, recent_request: 3, already_reviewed: 2, no_email: 1 },
};

const SAMPLE_REQUESTS: Readonly<Record<AnalyticsRange, ReviewAnalytics["requests"]>> = {
  "30d": { sent: 78, reviewed: 17, previousSent: 64 },
  "90d": { sent: 214, reviewed: 51, previousSent: 188 },
  "12m": { sent: 790, reviewed: 196, previousSent: 610 },
  all: { sent: 1_340, reviewed: 322, previousSent: null },
};

function sampleAnalytics({ state, now }: Ctx, range: AnalyticsRange): ReviewAnalytics {
  const at = now();
  const window = analyticsWindow(range, at);
  const since = window?.since ?? null;
  const inRange = (date: Date) => since === null || date >= since;
  const written = [...state.reviews.values()].filter((review) => review.state !== "erased");
  const published = written.filter(
    (review): review is ReviewRecord & { decided: DecidedRevision } =>
      review.state === "published" && review.decided !== null,
  );
  const rate = (reviews: typeof published) => ({
    count: reviews.length,
    average:
      reviews.length === 0
        ? null
        : reviews.reduce((sum, review) => sum + review.decided.rating, 0) / reviews.length,
  });
  const isBefore = ({ submittedAt }: ReviewRecord) =>
    window !== null && submittedAt < window.previousUntil && submittedAt >= window.previousSince;
  const current = published.filter((review) => inRange(review.submittedAt));
  const stars = (n: number) => current.filter((review) => review.decided.rating === n).length;
  const unit = range === "30d" ? "day" : range === "90d" ? "week" : "month";
  const first = since ?? written.map((review) => review.submittedAt).toSorted((a, b) => +a - +b)[0];
  const slots: Date[] = [];
  const slot = new Date(first ?? at);
  slot.setUTCHours(0, 0, 0, 0);
  if (unit === "week") slot.setUTCDate(slot.getUTCDate() - ((slot.getUTCDay() + 6) % 7));
  if (unit === "month") slot.setUTCDate(1);
  while (slot.getTime() <= at.getTime()) {
    slots.push(new Date(slot));
    if (unit === "month") slot.setUTCMonth(slot.getUTCMonth() + 1);
    else slot.setUTCDate(slot.getUTCDate() + (unit === "week" ? 7 : 1));
  }
  const products = [...new Set(current.map((review) => review.productId))];
  const requests = SAMPLE_REQUESTS[range];
  const publishedOrders = Math.floor(requests.reviewed * 0.85);
  return {
    range,
    sinceAt: since,
    unit,
    received: {
      count: written.filter((review) => inRange(review.submittedAt)).length,
      previous: window ? written.filter(isBefore).length : null,
    },
    published: {
      ...rate(current),
      previousAverage: rate(published.filter(isBefore)).average,
      verified: current.filter((review) => review.verifiedBuyer).length,
      stars: [stars(1), stars(2), stars(3), stars(4), stars(5)],
    },
    overall: rate(published),
    requests,
    requestCohort: {
      measuredAt: at,
      schedule: {
        due: requests.sent + 9,
        sent: requests.sent,
        late: 8,
        skipped: 5,
        failed: 1,
        unconfirmed: 3,
      },
      delivered: Math.floor(requests.sent * 0.92),
      opened: Math.floor(requests.sent * 0.61),
      clicked: Math.floor(requests.sent * 0.4),
      bounced: Math.floor(requests.sent * 0.03),
      published: publishedOrders,
      // A single order can include several reviewed products.
      products: [
        { productId: KETTLE, share: 0.5 },
        { productId: MUG, share: 0.4 },
        { productId: TRAY, share: 0.25 },
        {
          productId:
            "fieldwork-goods/home/kitchen-and-dining/barware/espresso-cups/stoneware/sea-blue/hand-glazed-ceramic-espresso-cup-and-saucer-set",
          share: 0.15,
        },
      ].map(({ productId, share }) => ({
        productId,
        submitted: Math.floor(requests.reviewed * share),
        published: Math.floor(publishedOrders * share),
      })),
    },
    timeline: slots.map((startAt, index) => ({
      startAt: since !== null && startAt < since ? since : startAt,
      count: written.filter(
        ({ submittedAt }) =>
          inRange(submittedAt) &&
          submittedAt >= startAt &&
          (slots[index + 1] === undefined || submittedAt < slots[index + 1]!),
      ).length,
    })),
    undated: 0,
    sources: current.length === 0 ? [] : [{ source: "request_email", ...rate(current) }],
    topProducts: products
      .map((productId) => ({
        productId,
        productName: productName(productId),
        ...rate(current.filter((review) => review.productId === productId)),
      }))
      .toSorted((a, b) => b.count - a.count || a.productId.localeCompare(b.productId))
      .slice(0, 5),
  };
}

const INTEGRITY_REDACTED = {
  low: {
    total: 0,
    decided: 0,
    publishedShare: null,
    autoPublishShare: null,
    medianDecisionMs: null,
  },
  high: {
    total: 0,
    decided: 0,
    publishedShare: null,
    autoPublishShare: null,
    medianDecisionMs: null,
  },
  gaps: { publishedShare: null, autoPublishShare: null, medianDecisionMs: null },
  sampleRecommended: false,
  reasons: [],
  countsRedacted: true,
} as const;

function listProducts(
  state: State,
  options: { readonly search?: string; readonly limit?: number },
): readonly AdminProduct[] {
  const limit = readLimit(options.limit, 20, 50);
  const search = options.search?.trim().toLowerCase() ?? "";
  const counts = new Map<string, number>();
  for (const review of decidedReviews(state))
    if (review.state === "published")
      counts.set(review.productId, (counts.get(review.productId) ?? 0) + 1);
  return out(
    [...counts]
      .map(([productId, reviewCount]) => ({
        productId,
        name: productName(productId),
        reviewCount,
      }))
      .filter(
        (product) =>
          search === "" ||
          product.name?.toLowerCase().includes(search) ||
          product.productId === search,
      )
      .toSorted((a, b) => b.reviewCount - a.reviewCount)
      .slice(0, limit),
  );
}

function listDecided(state: State, options: AdminDecidedReviewListOptions): AdminDecidedReviewPage {
  const limit = readLimit(options.limit, 25, 100);
  const offset = readOffset(options.offset);
  const { state: wanted, rating, productId, subject, replied } = options;
  if (replied !== undefined && typeof replied !== "boolean" && !isReplyScope(replied))
    fail(400, "invalid_command");
  if (wanted !== undefined && !DECIDED_STATES.includes(wanted)) fail(400, "invalid_command");
  if (rating !== undefined && ![1, 2, 3, 4, 5].includes(rating)) fail(400, "invalid_command");
  const search = options.search?.trim().toLowerCase();
  if (search !== undefined && search.length > 120) fail(400, "invalid_command");
  const matches = decidedReviews(state)
    .filter((review) => wanted === undefined || review.state === wanted)
    .filter((review) => productId === undefined || review.productId === productId)
    .filter(() => !options.source || options.source === "request_email")
    .filter((review) => {
      const item = state.followUps.get(review.id);
      return (
        (!options.tag || !!item?.tags.includes(options.tag)) &&
        (!options.escalation || !!item?.escalated === (options.escalation === "open")) &&
        (!options.assignment ||
          (options.assignment === "mine"
            ? item?.owner === "demo"
            : !!item?.owner === (options.assignment === "assigned")))
      );
    })
    .filter((review) => !options.buyer || review.verifiedBuyer === (options.buyer === "verified"))
    .filter((review) =>
      options.media === "image" || options.media === "video"
        ? review.media.some((m) => m.kind === options.media)
        : !options.media || review.media.length > 0 === (options.media === "with"),
    )
    .filter(
      (review) => !options.products || options.products.split(",").includes(review.productId ?? ""),
    )
    .filter(
      (review) => !options.from || review.submittedAt.toISOString().slice(0, 10) >= options.from,
    )
    .filter(
      (review) =>
        !options.through || review.submittedAt.toISOString().slice(0, 10) <= options.through,
    )
    .filter((review) => rating === undefined || review.decided.rating === rating)
    .filter(() => subject !== "store")
    .filter(({ replies }) => {
      if (replied === undefined) return true;
      if (typeof replied === "boolean") return replies.length > 0 === replied;
      return replies.length > 0 && replies.some((r) => r.shownOnSite) === (replied === "site");
    })
    .filter(
      (review) =>
        search === undefined ||
        search === "" ||
        [review.decided.title, review.decided.body, review.authorDisplayName].some((text) =>
          text?.toLowerCase().includes(search),
        ),
    )
    .toSorted((a, b) => b.submittedAt.getTime() - a.submittedAt.getTime())
    .map((review) => {
      const item = decidedItem(review);
      const team = state.followUps.get(review.id);
      return team
        ? {
            ...item,
            followUp: { tags: [...team.tags], escalated: team.escalated, assigned: !!team.owner },
          }
        : item;
    });
  return { items: matches.slice(offset, offset + limit), total: matches.length, limit, offset };
}

/** Mirrors MAX_ADMIN_ANSWERS_PER_QUESTION in src/store/qa-and-ai.ts. */
const MAX_LISTED_ANSWERS = 5;

function listQuestions(
  state: State,
  options: Parameters<ReviewsAdminClient["listQaQueue"]>[0],
): readonly AdminQaQuestion[] {
  const limit = readLimit(options?.limit, 50, 200);
  const offset = readOffset(options?.offset);
  return out(
    [...state.questions.values()]
      .map(({ question, answers }) => ({
        ...question,
        answers: answers.slice(0, MAX_LISTED_ANSWERS),
        answerCount: answers.length,
      }))
      .filter((question) =>
        options?.state === "all" ? true : question.state === (options?.state ?? "pending"),
      )
      .filter(
        (question) => options?.productId === undefined || question.productId === options.productId,
      )
      .toSorted((a, b) => b.submittedAt.getTime() - a.submittedAt.getTime())
      .slice(offset, offset + limit),
  );
}

import { validTemplateSet, type ReplyTemplates } from "../../../../src/domain/reply-templates.ts";
import {
  isReplyScope,
  isSavedView,
  type ReviewWorkspace,
} from "../../../../src/domain/review-views.ts";
import { streamCsvRecords } from "../../../../src/domain/streaming-import.ts";
import {
  importRowConflict,
  normalizeJudgemeRecord,
  normalizeOkendoRecord,
  normalizeYotpoRecord,
} from "../../../../src/domain/csv-vendors.ts";
import { planChanges } from "../../../../src/domain/bulk-follow-up.ts";
function buildClient(ctx: Ctx): ReviewsAdminClient {
  const replyCommands = new Map<string, SampleReplyReceipt>();
  let replySet: ReplyTemplates = { version: 0, templates: [], canManage: true };
  let previewKey = "",
    previewId = 0;
  let workspace: ReviewWorkspace = { version: 0, views: [], shared: [] };
  const { state } = ctx;
  return {
    async getModerationQueue() {
      return waitingReviews(state).flatMap(
        (review) => moderationItem(review, state.followUps.get(review.id) ?? emptyFollowUp()) ?? [],
      );
    },
    async getModerationItem(reviewId) {
      return (
        moderationItem(
          requireReview(state, reviewId),
          state.followUps.get(reviewId) ?? emptyFollowUp(),
        ) ?? fail(404, "not_found")
      );
    },
    async bulkReviewFollowUp(filters, cmd) {
      const rows = listDecided(state, { ...filters, limit: 100 }).items.map((item) => ({
        id: item.id,
        ...(state.followUps.get(item.id) ?? emptyFollowUp()),
      }));
      const key = JSON.stringify([
        filters,
        cmd.action,
        cmd.tag,
        cmd.exclude,
        rows.map((r) => [r.id, r.version]),
      ]);
      if (!cmd.confirm) {
        previewKey = key;
        previewId++;
      }
      const selection = previewId.toString(16).padStart(64, "0");
      if (cmd.confirm && (cmd.confirm !== selection || key !== previewKey))
        fail(409, "command_conflict");
      const changes = planChanges(rows, cmd);
      if (cmd.confirm) {
        for (const { row, tags, escalated, event } of changes) {
          state.followUps.set(row.id, {
            version: row.version + 1,
            tags,
            escalated,
            owner: row.owner,
            note: row.note,
            history: [
              { by: "demo", whenMs: ctx.now().getTime(), changes: [event] },
              ...row.history.slice(0, 19),
            ],
          });
        }
      }
      return {
        changes: changes.length,
        matched: rows.length,
        excluded: cmd.exclude.length,
        applied: !!cmd.confirm,
        selection,
      };
    },
    async setPendingEscalation(id, edit) {
      const review = requireReview(state, id);
      if (review.state !== "pending" || !review.pending) return fail(404, "not_found");
      const current = state.followUps.get(id) ?? emptyFollowUp();
      if (review.pending.n !== edit.revision || current.version !== edit.version)
        return fail(409, "command_conflict");
      const record = updatePendingEscalation(
        current,
        parsePendingEscalation(edit),
        review.pending.n,
        "demo",
        ctx.now().getTime(),
      );
      state.followUps.set(id, record);
      return { version: record.version, escalated: record.escalated };
    },
    async getReviewFollowUp(id) {
      requireDecided(state, id);
      return structuredClone(
        visibleFollowUp(state.followUps.get(id) ?? emptyFollowUp(), id, "demo", true),
      );
    },
    async saveReviewFollowUp(id, edit) {
      const review = requireDecided(state, id);
      const record = updateFollowUp(
        state.followUps.get(id) ?? emptyFollowUp(),
        edit,
        "demo",
        true,
        ctx.now().getTime(),
        {
          state: review.state,
          published: review.decided.n,
          product: review.productId,
          variant: null,
        },
      );
      state.followUps.set(id, record);
      return structuredClone(visibleFollowUp(record, id, "demo", true));
    },
    async exportReviewRows(options = {}) {
      const rows = [];
      for (let offset = 0; ; offset += 100) {
        const page = listDecided(state, { ...options, offset, limit: 100 });
        for (const {
          id,
          subjectKind,
          productId,
          state: status,
          revisionN,
          rating,
          submittedAt,
        } of page.items)
          rows.push({ id, subjectKind, productId, state: status, revisionN, rating, submittedAt });
        if (offset + page.items.length >= page.total) return rows;
      }
    },
    async exportReviewRatings(options = {}) {
      const products = new Map<string, number[]>();
      for (let offset = 0; ; offset += 100) {
        const page = listDecided(state, { ...options, offset, limit: 100 });
        for (const row of page.items) {
          const id = row.productId!;
          const stars = products.get(id) ?? [0, 0, 0, 0, 0];
          stars[row.rating - 1] = (stars[row.rating - 1] ?? 0) + 1;
          products.set(id, stars);
        }
        if (offset + page.items.length >= page.total) break;
      }
      return [...products].map(([id, stars]) => ({ scope: "product" as const, id, stars }));
    },
    async exportReviewsCsv(options = {}) {
      return sampleReviewsCsv(state, options);
    },
    async sendManualReviewRequest(input) {
      return queueManualRequest(state, input);
    },
    async listDecidedReviews(options = {}) {
      return listDecided(state, options);
    },
    async getDecidedReview(reviewId) {
      const review = requireDecided(state, reviewId);
      const decision = effectiveDecision(review) ?? fail(404, "not_found");
      const { n, title, body, rating } = review.decided;
      return out({
        id: review.id,
        state: review.state,
        productName: productName(review.productId),
        revision: { n, title, body, rating },
        decision,
        replyCount: review.replies.length,
        ...(review.replies.some((reply) => reply.emailUnconfirmed)
          ? { unconfirmedEmail: true }
          : {}),
        flags: review.decided.flags,
      });
    },
    async listProducts(options = {}) {
      return listProducts(state, options);
    },
    async listReviewReplies(reviewId, page = {}) {
      const review = requireDecided(state, reviewId);
      const limit = readLimit(page.limit, 20, 50);
      const offset = readOffset(page.offset);
      const replies = review.replies.toSorted(
        (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
      );
      return out({
        items: replies.slice(offset, offset + limit),
        total: replies.length,
        limit,
        offset,
      });
    },
    async getReviewTimeline(reviewId, options) {
      const review = requireReview(state, reviewId);
      if (options) {
        const target = review.decisions.find(
          (row) =>
            row.actor.kind === "person" &&
            (row.action === "publish" || row.action === "reject") &&
            (options.batchId !== undefined
              ? row.commandId === `${options.batchId}:${reviewId}`
              : row.id === options.decisionId),
        );
        if (!target) return fail(404, "not_found");
        const records = review.decisions.filter(
          (row) =>
            row.actor.kind === "person" &&
            (row.id === target.id || row.revertsDecisionId === target.id),
        );
        return out({
          reviewId,
          entries: records.map((row): AdminAuditEntry => ({
            kind: "decision",
            at: row.at,
            decision: { ...row, evidence: null, actor: { ...row.actor, id: null } },
          })),
        });
      }
      const entries = review.timeline.toSorted((a, b) => a.at.getTime() - b.at.getTime());
      return out({ reviewId, entries });
    },
    async setReviewAffiliation(reviewId, input) {
      const review = requireReview(state, reviewId);
      if (!["none", "employee", "affiliated"].includes(input.affiliation)) {
        fail(422, "invalid_content", { field: "affiliation" });
      }
      if (input.reason.trim().length < 3 || input.commandId.trim() === "") {
        fail(422, "invalid_content", { field: "reason" });
      }
      review.affiliation = input.affiliation;
      return { reviewId, affiliation: review.affiliation };
    },
    async getIntegrityReport() {
      return out(INTEGRITY_REDACTED);
    },
    async getSetupStatus() {
      return setupStatus(ctx);
    },
    async issueIncentive(reviewId) {
      return issueIncentive(ctx, reviewId);
    },
    async listWebhookDeliveries(options = {}) {
      const limit = readLimit(options.limit, 50, 200);
      return out(
        state.webhookDeliveries
          .filter(
            (delivery) =>
              options.endpointId === undefined || delivery.endpointId === options.endpointId,
          )
          .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(0, limit),
      );
    },
    async addProductGroupMember(groupKey, input) {
      const record = requireGroup(state, groupKey);
      const members = refuseInvalid(() => parseProductGroupMemberInput(input.members));
      return addMembers(ctx, record, members, input.preserveExistingRoles === true);
    },
    async removeProductGroupMember(groupKey, productId) {
      const record = requireGroup(state, groupKey);
      const removed = record.roles.delete(productId);
      if (removed)
        record.group = {
          ...record.group,
          productIds: [...record.roles.keys()],
          updatedAt: ctx.now(),
        };
      return { removed };
    },
    async deleteGroup(groupKey) {
      const { group } = requireGroup(state, groupKey);
      state.groups.delete(group.id);
      state.outgoingShares = state.outgoingShares.filter((share) => share.groupId !== group.id);
      return { deleted: true, productIds: group.productIds };
    },
    async createProductGroupShare(groupKey, input) {
      return createShare(ctx, groupKey, input);
    },
    async revokeProductGroupShare(groupKey, shareId) {
      const { group } = requireGroup(state, groupKey);
      const share = state.outgoingShares.find(
        (item) => item.id === shareId && item.groupId === group.id,
      );
      if (share === undefined) fail(404, "not_found");
      replaceShare(state.outgoingShares, shareId, (current) => ({
        ...current,
        status: "revoked",
        revokedAt: current.revokedAt ?? ctx.now(),
      }));
      return { revoked: true };
    },
    async listIncomingShares() {
      return out(state.incomingShares);
    },
    async acceptIncomingShare(shareId) {
      return replaceShare(state.incomingShares, shareId, (share) =>
        share.status === "revoked"
          ? fail(409, "illegal_transition")
          : { ...share, status: "accepted", acceptedAt: share.acceptedAt ?? ctx.now() },
      );
    },
    async revokeIncomingShare(shareId) {
      const share =
        state.incomingShares.find((item) => item.id === shareId) ?? fail(404, "not_found");
      const revoked = share.status !== "revoked";
      replaceShare(state.incomingShares, shareId, (current) => ({
        ...current,
        status: "revoked",
        revokedAt: current.revokedAt ?? ctx.now(),
      }));
      return { revoked };
    },
    async listFeedStatus() {
      return feedStatus(state);
    },
    async listSyndicationTargets() {
      return out(state.targets);
    },
    async upsertSyndicationTarget(input) {
      return upsertTarget(ctx, input);
    },
    async disableSyndicationTarget(targetId, expectedUpdatedAt) {
      const target = requireTarget(state, targetId);
      const expected = parseExpectedUpdatedAt(expectedUpdatedAt);
      if (target.updatedAt.getTime() !== expected.getTime()) fail(409, "stale_revision");
      const next: AdminSyndicationTarget = {
        ...target,
        enabled: false,
        updatedAt: advancedUpdatedAt(ctx.now(), target.updatedAt),
      };
      const index = state.targets.indexOf(target);
      const nextTargets = [...state.targets];
      nextTargets[index] = next;
      assertSampleConfigWithinLimits(
        configDocument(
          configResources(
            state.profile,
            state.program,
            stateReadOnlyResources({ ...state, targets: nextTargets }),
          ),
        ),
      );
      state.targets[index] = next;
      return out(next);
    },
    async listSyndicationDeliveries(options = {}) {
      const limit = readLimit(options.limit, 50, 200);
      return out(
        state.deliveries
          .filter(
            (delivery) => options.targetId === undefined || delivery.targetId === options.targetId,
          )
          .filter((delivery) => options.status === undefined || delivery.status === options.status)
          .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(0, limit),
      );
    },
    async enqueueSyndicationDelivery(input) {
      return enqueueDelivery(ctx, input);
    },
    async dispatchSyndicationDeliveries(options) {
      return dispatchDeliveries(ctx, options?.limit);
    },
    async getGsrEligibility() {
      return gsrEligibility(state);
    },
    async getSyndicationAnalytics(days) {
      return syndicationAnalytics(state, ctx.now(), days);
    },
    async getShopIntake() {
      return out(state.shopIntake);
    },
    async syncShopApp(input) {
      if (!SAMPLE_PRODUCTS.some((product) => product.id === input.productId))
        fail(404, "not_found");
      const reviewCount = publishedFor(state, input.productId).length;
      return reviewCount === 0
        ? { productId: input.productId, reviewCount, skipped: true }
        : { productId: input.productId, reviewCount };
    },
    async ingestShopApp(input) {
      const valid = input.reviews.filter(
        (item) =>
          isRecord(item) &&
          typeof item.body === "string" &&
          item.body.trim() !== "" &&
          typeof item.rating === "number" &&
          Number.isInteger(item.rating) &&
          item.rating >= 1 &&
          item.rating <= 5,
      );
      return {
        imported: valid.length,
        skippedTombstoned: 0,
        skippedDuplicate: 0,
        invalid: input.reviews.length - valid.length,
      };
    },
    async getConfigSchema() {
      return out(CONFIG_JSON_SCHEMA);
    },
    async getMcpManifest() {
      return out(MCP_MANIFEST);
    },
    async exportConfigV1() {
      return exportConfig(state);
    },
    async validateConfigV1(doc, options?: AdminConfigDocumentOptions) {
      return validateConfig(state, doc, options?.overlay);
    },
    async diffConfigV1(doc, options = {}) {
      return diffConfig(state, doc, options.prune === true, options.overlay).plan;
    },
    async applyConfigV1(input) {
      return applyConfig(ctx, input);
    },
    async getModerationAlerts(options = {}) {
      const limit = readLimit(options.limit, 50, 200);
      return out(
        state.alerts
          .map((alert) => ({ ...alert, active: isAlertActive(state, alert) }))
          .filter((alert) => options.activeOnly !== true || alert.active)
          .slice(0, limit),
      );
    },
    async decideReview(reviewId, input) {
      return decideReview(ctx, reviewId, input);
    },
    async bulkDecide(input) {
      return bulkDecide(ctx, input);
    },
    async moderateReviewMedia(reviewId, mediaId, action) {
      return moderateMedia(state, reviewId, mediaId, action);
    },
    getModerationMediaPreviewUrl(reviewId, mediaId) {
      return `/sample-media/${encodeURIComponent(reviewId)}/${encodeURIComponent(mediaId)}`;
    },
    async fetchModerationMediaPreview(reviewId, mediaId) {
      findMedia(state, reviewId, mediaId);
      return { contentType: "image/svg+xml", bytes: new TextEncoder().encode(PREVIEW_SVG) };
    },
    async postReply(reviewId, input) {
      if (
        (input.expectedSource !== undefined || input.commandId !== undefined) &&
        (typeof input.commandId !== "string" || !isUuid(input.commandId))
      )
        fail(400, "invalid_command", { field: "commandId" });
      return postReply(ctx, reviewId, input, replyCommands);
    },
    async editReply(reviewId, replyId, input) {
      return editReply(ctx, reviewId, replyId, input);
    },
    async showReply(reviewId, replyId) {
      return showReply(ctx, reviewId, replyId);
    },
    async getFitEvidence(_productId, _variantId, language = "en") {
      const end = ctx.now().getTime(),
        span = 28 * 86400000;
      const period = (until: number) => ({
        from: new Date(until - span).toISOString(),
        untilExclusive: new Date(until).toISOString(),
        sampled: 0,
        truncated: false,
        matched: 0,
        mentions: { narrow: 0, wide: 0, standard: 0 },
        citations: [],
      });
      return {
        topic: "width",
        domain: "footwear",
        language,
        current: period(end),
        previous: period(end - span),
        status: "insufficient",
        narrowShareChangePoints: null,
        recurringNarrowFit: false,
        fallback: "read_reviews",
      };
    },
    async listQaQueue(options) {
      return listQuestions(state, options);
    },
    async moderateQuestion(questionId, next) {
      return moderateQuestion(ctx, questionId, next);
    },
    async answerQuestion(questionId, input) {
      return answerQuestion(ctx, questionId, input);
    },
    async updateQaAnswer(answerId, patch) {
      return updateAnswer(ctx, answerId, patch);
    },
    async setReviewAttributes(reviewId, attributes) {
      return out(setAttributes(state, reviewId, attributes));
    },
    async generateAiSummary(productId, options) {
      return generateSummary(ctx, productId, options?.force);
    },
    async draftAiReply(reviewId, expectedSource) {
      return draftReply(state, reviewId, expectedSource);
    },
    async translateReview(reviewId, targetLang) {
      return translateReview(ctx, reviewId, targetLang);
    },
    async getIncentiveProgram() {
      return out(state.program);
    },
    async updateIncentiveProgram(program) {
      return updateProgram(ctx, program);
    },
    async listIncentiveIssuances(options = {}) {
      const limit = readLimit(options.limit, 50, 200);
      const offset = readOffset(options.offset);
      return out(
        state.issuances
          .toSorted((a, b) => b.issuedAt.getTime() - a.issuedAt.getTime())
          .slice(offset, offset + limit),
      );
    },
    async listSamplingCampaigns() {
      return out(state.samplingCampaigns.map((c) => withMetrics(state, c)));
    },
    async getSamplingCampaign(campaignId) {
      return out(withMetrics(state, findCampaign(state, campaignId)));
    },
    async createSamplingCampaign(input) {
      const validated = validateCampaignInput(input);
      if (!validated.ok) return fail(422, "invalid_command", samplingFailure(validated.error));
      const at = ctx.now();
      const campaign: AdminSamplingCampaign = {
        id: nextId(state, "smp"),
        name: validated.value.name,
        productIds: [...validated.value.productIds],
        disclosureText: validated.value.disclosureText,
        inviteDelayDays: validated.value.inviteDelayDays,
        status: "draft",
        createdAt: at,
        updatedAt: at,
        activatedAt: null,
        completedAt: null,
        cancelledAt: null,
        metrics: campaignMetrics(
          { enrolled: 0, shipped: 0, invited: 0, submitted: 0, optedOut: 0 },
          0,
          0,
        ),
      };
      state.samplingCampaigns.push(campaign);
      return out(campaign);
    },
    async transitionSamplingCampaign(campaignId, action) {
      const campaign = findCampaign(state, campaignId);
      if (!isCampaignAction(action)) return fail(400, "invalid_command", { field: "action" });
      const next = campaignTransition(campaign.status, action);
      if (next === null) return fail(409, "illegal_transition");
      const at = ctx.now();
      const updated: AdminSamplingCampaign = {
        ...campaign,
        status: next,
        updatedAt: at,
        activatedAt: next === "active" ? at : campaign.activatedAt,
        completedAt: next === "completed" ? at : campaign.completedAt,
        cancelledAt: next === "cancelled" ? at : campaign.cancelledAt,
      };
      state.samplingCampaigns[state.samplingCampaigns.indexOf(campaign)] = updated;
      return out(withMetrics(state, updated));
    },
    async listSamplingRecipients(campaignId, options = {}) {
      findCampaign(state, campaignId);
      const limit = readLimit(options.limit, 100, 500);
      const offset = readOffset(options.offset);
      return out(
        state.samplingRecipients
          .filter((r) => r.campaignId === campaignId)
          .slice(offset, offset + limit),
      );
    },
    async enrollSamplingRecipients(campaignId, recipients) {
      const campaign = findCampaign(state, campaignId);
      if (campaign.status !== "draft" && campaign.status !== "active") {
        return fail(409, "illegal_transition");
      }
      const validated = validateRecipientBatch(recipients, campaign.productIds);
      if (!validated.ok) return fail(422, "invalid_command", samplingFailure(validated.error));
      const at = ctx.now();
      let enrolled = 0;
      for (const row of validated.value.rows) {
        state.samplingRecipients.push({
          id: nextId(state, "smr"),
          campaignId,
          productId: row.productId,
          orderReference: row.orderReference,
          shipmentReference: row.shipmentReference,
          status: "enrolled",
          enrolledAt: at,
          shippedAt: null,
          inviteDueAt: null,
          invitedAt: null,
          submittedAt: null,
          optedOutAt: null,
          reviewId: null,
          inviteAttempts: 0,
          lastInviteError: null,
          emailScrubbed: false,
        });
        enrolled++;
      }
      return { enrolled, duplicates: 0, duplicatesInBatch: validated.value.duplicatesInBatch };
    },
    async markSamplingShipped(campaignId, input) {
      const campaign = findCampaign(state, campaignId);
      if (campaign.status !== "active") return fail(409, "illegal_transition");
      const at = ctx.now();
      let shipped = 0;
      let skipped = 0;
      for (const id of input.recipientIds) {
        const index = state.samplingRecipients.findIndex(
          (r) => r.id === id && r.campaignId === campaignId,
        );
        const recipient = state.samplingRecipients[index];
        if (!recipient || recipient.status !== "enrolled") {
          skipped++;
          continue;
        }
        state.samplingRecipients[index] = {
          ...recipient,
          status: "shipped",
          shippedAt: at,
          inviteDueAt: new Date(at.getTime() + campaign.inviteDelayDays * DAY_MS),
          shipmentReference: input.shipmentReference ?? recipient.shipmentReference,
        };
        shipped++;
      }
      return { shipped, skipped };
    },
    async optOutSamplingRecipient(campaignId, recipientId) {
      findCampaign(state, campaignId);
      const index = state.samplingRecipients.findIndex(
        (r) => r.id === recipientId && r.campaignId === campaignId,
      );
      const recipient = state.samplingRecipients[index];
      if (!recipient) return fail(404, "not_found");
      state.samplingRecipients[index] = {
        ...recipient,
        status: "opted_out",
        optedOutAt: ctx.now(),
        inviteDueAt: null,
      };
    },
    async listOutboundWebhooks() {
      return out(state.webhooks);
    },
    async createOutboundWebhook(input) {
      return createWebhook(ctx, input);
    },
    async deleteOutboundWebhook(endpointId) {
      const index = state.webhooks.findIndex((endpoint) => endpoint.id === endpointId);
      if (index === -1) fail(404, "not_found");
      state.webhooks.splice(index, 1);
      state.webhookDeliveries = state.webhookDeliveries.filter((d) => d.endpointId !== endpointId);
      return { deleted: true };
    },
    async listCustomQuestions() {
      return listCustomQuestions(state);
    },
    async createCustomQuestion(input) {
      return createCustomQuestion(ctx, input);
    },
    async updateCustomQuestion(questionId, patch) {
      return updateCustomQuestion(ctx, questionId, patch);
    },
    async deleteCustomQuestion(questionId) {
      const index = state.customQuestions.findIndex((question) => question.id === questionId);
      if (index === -1) fail(404, "not_found");
      state.customQuestions.splice(index, 1);
      return { deleted: true, id: questionId };
    },
    async listIntegrations() {
      return out(
        state.integrations.toSorted(
          (a, b) => INTEGRATION_KINDS.indexOf(a.kind) - INTEGRATION_KINDS.indexOf(b.kind),
        ),
      );
    },
    async saveIntegration(kind, input) {
      return saveIntegration(ctx, kind, input);
    },
    async deleteIntegration(kind) {
      const index = state.integrations.findIndex((connector) => connector.kind === kind);
      if (index === -1) fail(404, "not_found");
      state.integrations.splice(index, 1);
      return { deleted: true };
    },
    async testIntegration(kind) {
      const connector = state.integrations.find((item) => item.kind === kind);
      if (connector === undefined) fail(404, "not_found");
      // Sample data never calls out, so the check always passes in shadow mode.
      return { ok: true, statusCode: null, error: null, shadow: true };
    },
    async listIntegrationDeliveries(options = {}) {
      const limit = readLimit(options.limit, 50, 200);
      return out(
        state.integrationDeliveries
          .filter(
            (delivery) => options.kind === undefined || delivery.connectorKind === options.kind,
          )
          .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(0, limit),
      );
    },
    async listFlowActionRuns(options = {}) {
      const limit = readLimit(options.limit, 50, 200);
      return out(
        state.flowActionRuns
          .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(0, limit),
      );
    },
    async listFlowDeliveries(options = {}) {
      const limit = readLimit(options.limit, 50, 200);
      return out(
        state.flowDeliveries
          .filter((delivery) => options.status === undefined || delivery.status === options.status)
          .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(0, limit),
      );
    },
    async replayFlowDelivery(id) {
      const index = state.flowDeliveries.findIndex((delivery) => delivery.id === id);
      const delivery = state.flowDeliveries[index];
      if (!delivery) fail(404, "not_found");
      if (delivery.status !== "failed" && delivery.status !== "dead_letter")
        fail(409, "command_conflict", { reason: "not_replayable" });
      state.flowDeliveries[index] = { ...delivery, status: "pending", lastError: null };
      return { ok: true, id, status: "pending" };
    },
    async getBillingSubscription() {
      return out(state.billing);
    },
    async createBillingSubscription(input) {
      return createSubscription(ctx, input);
    },
    async getAnalytics(range) {
      return sampleAnalytics(ctx, range);
    },
    async getRequestHealth() {
      return out(REQUEST_HEALTH);
    },
    async previewRequestEmail(input) {
      return renderRequestEmail(state, input);
    },
    async sendTestRequestEmail(input) {
      return captureTestRequestEmail(state, input);
    },
    async getStoreQrCode() {
      return sampleQrCode(state, { kind: "store" });
    },
    async getProductQrCode(productId, path) {
      return sampleQrCode(state, { kind: "product", productId }, path);
    },
    async listExperiments() {
      return out(state.profile.checkoutCro.experiments);
    },
    async getExperimentLift(experimentId) {
      if (!state.profile.checkoutCro.experiments.some((e) => e.experimentId === experimentId)) {
        fail(404, "not_found");
      }
      return experimentLift(experimentId);
    },
    async refreshExperimentRollups() {
      const upsertedRows = state.profile.checkoutCro.experiments.reduce(
        (sum, experiment) => sum + experiment.variants.length,
        0,
      );
      return { upsertedRows };
    },
    async getAttributionSummary(options = {}) {
      return attributionSummary(ctx.now(), options.days ?? 30);
    },
    async getReplyTemplates() {
      return structuredClone(replySet);
    },
    async setReplyTemplates(input) {
      if (!validTemplateSet(input)) fail(400, "invalid_command");
      if (input.version !== replySet.version) fail(409, "command_conflict");
      replySet = {
        templates: structuredClone(input.templates),
        version: input.version + 1,
        canManage: true,
      };
      return structuredClone(replySet);
    },
    async getReviewViews() {
      return structuredClone(workspace);
    },
    async setReviewViews(input) {
      if (input.version !== workspace.version) fail(409, "command_conflict");
      if (
        input.views.length > 12 ||
        !input.views.every(isSavedView) ||
        input.views.filter((v) => v.defaultView).length > 1
      )
        fail(400, "invalid_command");
      workspace = {
        version: workspace.version + 1,
        views: structuredClone(input.views),
        shared: [],
      };
      return structuredClone(workspace);
    },
    async previewImport(input) {
      const rows = [];
      const parse =
        input.format === "judgeme"
          ? normalizeJudgemeRecord
          : input.format === "okendo"
            ? normalizeOkendoRecord
            : normalizeYotpoRecord;
      for await (const { record, rowIndex } of streamCsvRecords([input.payload], {
        strictColumns: true,
        source: IMPORT_SOURCE[input.format],
      })) {
        const row = parse(record);
        const conflict = row && importRowConflict(row);
        rows.push({
          row: rowIndex + 1 + (input.part?.offset ?? 0),
          action:
            !row || conflict
              ? ("reject" as const)
              : row.sourceStatus === "published"
                ? ("create" as const)
                : ("hold" as const),
          reason: conflict ?? row?.sourceStatus ?? "invalid_content",
          productId: row?.productId ?? null,
          sourceVariantId: null,
          rating: row?.scoreConflict ? null : (row?.rating ?? null),
          privateReply: !!row?.replyBody && !row.replyIsPublic,
        });
      }
      return { id: "sample", rows };
    },
    async runImport(input) {
      const report = runImport(input);
      const at = ctx.now();
      state.imports.unshift({
        batchId: report.batchId,
        source: IMPORT_SOURCE[input.format],
        status: "completed",
        counts: report.counts,
        part: input.part ?? null,
        startedAt: at,
        finishedAt: at,
      });
      return report;
    },
    async copyImportPictures() {
      return { next: null, added: 0, refused: 0, failed: 0 };
    },
    async listImports() {
      return out(state.imports);
    },
    async listProductGroups() {
      return out([...state.groups.values()].map((record) => record.group));
    },
    async upsertProductGroup(input) {
      return upsertGroup(ctx, input);
    },
    async rotateFeedToken(channel) {
      return rotateFeed(ctx, channel);
    },
    async exportProfile() {
      return profileExport(state);
    },
    async planProfile(profile) {
      return planProfile(state, profile);
    },
    async applyProfile(input) {
      return applyProfile(ctx, input);
    },
    async listDataRequestExports(options = {}) {
      return sampleDataRequestExports(ctx, options);
    },
    async getDataRequestExport(exportId) {
      const found = sampleDataRequests(ctx).find((item) => item.id === exportId);
      if (!found) fail(404, "not_found");
      return JSON.stringify({ dataRequestId: found.shopifyDataRequestId, reviews: [] });
    },
    async runOrderBackfill(input) {
      return sampleOrderBackfill(input);
    },
    async reconnectHost() {
      return { ok: true, setup: setupStatus(ctx) };
    },
    async activateCutover(input) {
      if (input.confirmIncumbentDisabled !== true)
        fail(400, "invalid_command", { field: "confirmIncumbentDisabled" });
      const { profile } = ctx.state;
      const metafieldSyncEnabled =
        input.enableMetafieldSync !== false || profile.widgets.metafieldSyncEnabled;
      const requestsEnabled = input.enableRequests === true || profile.requestPolicy.enabled;
      const productsQueued =
        metafieldSyncEnabled && !profile.widgets.metafieldSyncEnabled ? SAMPLE_PRODUCTS.length : 0;
      commitProfile(ctx, {
        ...profile,
        widgets: { ...profile.widgets, metafieldSyncEnabled },
        requestPolicy: { ...profile.requestPolicy, enabled: requestsEnabled },
      });
      return { ok: true, metafieldSyncEnabled, requestsEnabled, productsQueued };
    },
    async listRemoderation(page = {}) {
      const limit = readLimit(page.limit, 50, 200);
      const offset = Math.max(0, Math.trunc(page.offset ?? 0));
      const open = ctx.state.remoderation;
      return out({ items: open.slice(offset, offset + limit), totalOpen: open.length });
    },
    async resolveRemoderation(id, resolution) {
      const item = takeRemoderation(ctx, [id], resolution)[0];
      if (!item) fail(404, "not_found");
      return {
        ok: true,
        id: item.id,
        reviewId: item.reviewId,
        resolution,
        reviewState: remoderatedState(item, resolution),
      };
    },
    async bulkResolveRemoderation(ids, resolution) {
      return { ok: true, resolved: takeRemoderation(ctx, ids, resolution).length };
    },
    async saveSmsCredentials(input) {
      if (input.provider !== "twilio" || !/^AC[0-9a-f]{32}$/i.test(input.accountSid))
        fail(400, "invalid_command", { field: "accountSid" });
      return {
        provider: input.provider,
        accountSid: input.accountSid,
        senderNumbers: [...input.senderNumbers],
      };
    },
  };
}

const DAY_MS_SAMPLE = 86_400_000;

/** Two exports Shopify asked for this week; each expires 30 days after it was made. */
function sampleDataRequests(ctx: Ctx): readonly AdminDataRequestExportSummary[] {
  const now = ctx.now().getTime();
  return [1, 4].map((daysAgo, index) => ({
    id: `00000000-0000-4000-8000-00000000000${index + 1}`,
    shopifyDataRequestId: `${9_100_200 + index}`,
    reviewCount: index === 0 ? 3 : 1,
    questionCount: index === 0 ? 1 : 0,
    samplingCount: 0,
    createdAt: new Date(now - daysAgo * DAY_MS_SAMPLE),
    expiresAt: new Date(now + (30 - daysAgo) * DAY_MS_SAMPLE),
  }));
}

function sampleDataRequestExports(
  ctx: Ctx,
  options: { readonly limit?: number; readonly cursor?: string },
): AdminDataRequestExportPage {
  const all = sampleDataRequests(ctx);
  const start = options.cursor ? Number(options.cursor) : 0;
  const end = start + (options.limit ?? 50);
  return {
    exports: all.slice(start, end),
    nextCursor: end < all.length ? String(end) : null,
  };
}

/** The first batch reads 250 orders and leaves one more batch; the continuation finishes. */
const SAMPLE_SHOPIFY_SCOPES: readonly string[] = [
  "read_products",
  "read_orders",
  "read_customers",
  "write_products",
];

/** Two reviews a second vendor export disagrees with. Neither carries a star rating. */
function sampleRemoderation(): RemoderationItem[] {
  const at = new Date("2026-12-30T15:00:00.000Z");
  return [
    {
      id: "remod-sample-1",
      reviewId: "rev-import-kettle-7",
      importBatchId: "batch-sample-overlap",
      productId: KETTLE,
      authorName: "Priya S.",
      conflictKind: "status",
      currentState: "published",
      sourceStatusBefore: "published",
      sourceStatusAfter: "unpublished",
      currentTitle: "Boils fast",
      currentBody: "Heats up quickly and pours without dribbling.",
      incomingTitle: "Boils fast",
      incomingBody: "Heats up quickly and pours without dribbling.",
      incomingRatingChanged: false,
      currentReplyBody: null,
      incomingReplyBody: null,
      incomingReplyPublic: null,
      expectedReviewRevision: 3,
      createdAt: at,
    },
    {
      id: "remod-sample-2",
      reviewId: "rev-import-mug-3",
      importBatchId: "batch-sample-overlap",
      productId: "sku-ceramic-mug-12oz",
      authorName: null,
      conflictKind: "multiple",
      currentState: "published",
      sourceStatusBefore: "published",
      sourceStatusAfter: "published",
      currentTitle: "Nice mug",
      currentBody: "Holds heat well.",
      incomingTitle: "Nice mug, chipped later",
      incomingBody: "Holds heat well. The glaze chipped after a month.",
      incomingRatingChanged: true,
      currentReplyBody: null,
      incomingReplyBody: "Sorry to hear that. We have sent a replacement.",
      incomingReplyPublic: null,
      expectedReviewRevision: 5,
      incomingReplyPermission: "unspecified",
      incomingDisclosureChanged: true,
      currentIncentiveDisclosed: false,
      incomingIncentiveDisclosed: true,
      incomingIncentiveKind: "free_product",
      currentAffiliation: "none",
      incomingAffiliation: "none",
      createdAt: new Date(at.getTime() + 60_000),
    },
  ];
}

function remoderatedState(item: RemoderationItem, resolution: RemoderationResolution): string {
  if (resolution === "hold_offline") return "unpublished";
  if (resolution === "keep_existing") return item.currentState;
  // An export that adds or changes a disclosure goes back to a person before it can go live.
  if (item.incomingDisclosureChanged === true) return "pending";
  return item.sourceStatusAfter === "published" ? "published" : "unpublished";
}

/** Removes the open conflicts named by `ids` and returns them. Unknown ids are skipped. */
function takeRemoderation(
  ctx: Ctx,
  ids: readonly string[],
  resolution: RemoderationResolution,
): RemoderationItem[] {
  if (!REMODERATION_RESOLUTIONS.includes(resolution))
    fail(400, "invalid_command", { field: "resolution" });
  const wanted = new Set(ids);
  const taken = ctx.state.remoderation.filter((item) => wanted.has(item.id));
  ctx.state.remoderation = ctx.state.remoderation.filter((item) => !wanted.has(item.id));
  return out(taken);
}

function sampleOrderBackfill(input: OrderBackfillInput): OrderBackfillResult {
  if (input.mode !== "evidence_only" && input.mode !== "schedule_requests")
    fail(400, "invalid_command", { field: "mode" });
  const last = input.cursor !== undefined;
  const ordersScanned = last ? 84 : 250;
  return {
    ordersScanned,
    ordersStored: last ? 80 : 241,
    requestsScheduled: input.mode === "schedule_requests" ? (last ? 12 : 37) : 0,
    nextCursor: last ? null : "c2FtcGxlLWJhdGNoLTI",
  };
}

function withLatency(client: ReviewsAdminClient, latencyMs: number): ReviewsAdminClient {
  return new Proxy(client, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function" || property === "getModerationMediaPreviewUrl") return value;
      return async (...args: unknown[]) => {
        await new Promise((resolve) => setTimeout(resolve, latencyMs));
        return Reflect.apply(value, target, args);
      };
    },
  });
}

export function createSampleReviewsAdminClient(
  options: SampleReviewsAdminClientOptions = {},
): ReviewsAdminClient {
  const now = options.now ?? (() => new Date());
  const ctx: Ctx = {
    state: createState(now()),
    now,
    replyEmailStatus: options.replyEmailStatus ?? (() => "accepted"),
  };
  const client = buildClient(ctx);
  return options.latencyMs !== undefined && options.latencyMs > 0
    ? withLatency(client, options.latencyMs)
    : client;
}

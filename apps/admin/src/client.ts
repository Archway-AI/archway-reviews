// Typed browser/BFF client for the Archway Reviews admin HTTP API.
// It holds no credentials: a Next.js route handler or BFF proxy injects S2S HMAC or OAuth 2.1
// Bearer headers server-side through `getHeaders`, and may swap transport through `fetchImpl`.
import type {
  CheckoutCroExperimentConfig,
  ProfileExport,
  ProfilePlan,
} from "../../../src/domain/reviews-profile.ts";
import type { ExperimentLiftReport } from "../../../src/domain/cro-stats.ts";
import type { ModerationAlertRecord } from "../../../src/domain/moderation-alerts.ts";
import type {
  ProductGroup,
  ProductGroupInput,
  ProductGroupMemberInput,
} from "../../../src/domain/product-groups.ts";
import type { ReviewAttribute, SummaryOutput } from "../../../src/domain/qa-and-ai.ts";
import type { ReplyLintResult } from "../../../src/domain/reply-lint.ts";
import type { SyndicationChannel } from "../../../src/domain/syndication-feed.ts";
import type {
  MediaModerationAction,
  ModerationItem,
  ModerationMediaView,
} from "../../../src/domain/views.ts";
import { parseApiBaseUrl, pathSegment } from "../../../src/domain/base-url.ts";
import type { ImportReport } from "../../../src/service/importers.ts";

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

export interface ReplyResult {
  readonly id: string;
  readonly reviewId?: string;
  readonly shownOnSite: boolean;
  readonly emailed: boolean;
}

export interface UpsertProductGroupInput extends ProductGroupInput {
  readonly members?: readonly ProductGroupMemberInput[];
}

export interface FeedTokenRotation {
  readonly channel: SyndicationChannel;
  /** The plaintext feed token, returned once at rotation. Only its hash is stored server-side. */
  readonly token: string;
}

export interface ProfileApplyResult {
  readonly version: number;
  readonly changed: boolean;
}

export interface AdminQaQuestion {
  readonly id: string;
  readonly productId: string;
  readonly authorDisplayName: string | null;
  readonly body: string;
  readonly state: "pending" | "published" | "hidden";
  readonly submittedAt: Date;
  readonly publishedAt: Date | null;
}

export interface AdminQaAnswer {
  readonly id: string;
  readonly authorKind: "merchant" | "verified_buyer";
  readonly authorDisplayName: string | null;
  readonly body: string;
  readonly createdAt: Date;
}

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

export interface AdminIncentiveProgramInput {
  readonly enabled: boolean;
  readonly rewardType: "percentage_off" | "fixed_amount_off" | "free_shipping";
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
}

export interface AdminIncentiveIssuance {
  readonly id: string;
  readonly tenantId: string;
  readonly reviewId: string;
  readonly rewardType: AdminIncentiveProgramInput["rewardType"];
  readonly rewardValue: number;
  readonly currencyCode: string | null;
  readonly couponCode: string | null;
  readonly externalDiscountId: string | null;
  readonly provider: string;
  readonly state: "issued" | "revoked" | "erased";
  readonly issuedAt: Date;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  readonly erasedAt: Date | null;
}

export interface AdminOutboundWebhookEndpoint {
  readonly id: string;
  readonly url: string;
  readonly topics: readonly string[];
  readonly enabled: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface AdminBillingSubscription {
  readonly planTier: "starter" | "growth" | "scale" | "enterprise";
  readonly billingInterval: "monthly" | "annual";
  readonly status: "trial" | "active" | "past_due" | "cancelled" | "frozen";
  readonly externalSubscriptionId: string | null;
  readonly monthlyOrderLimit: number | null;
  readonly currentPeriodEnd: Date | null;
  readonly updatedAt: Date | null;
}

export interface AdminBillingSnapshot {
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
  getModerationAlerts(options?: {
    readonly limit?: number;
    readonly activeOnly?: boolean;
  }): Promise<readonly AdminModerationAlert[]>;
  decideReview(
    reviewId: string,
    input: { readonly decision: unknown; readonly commandId: string },
  ): Promise<unknown>;
  moderateReviewMedia(
    reviewId: string,
    mediaId: string,
    action: MediaModerationAction,
  ): Promise<ModerationMediaView>;
  getModerationMediaPreviewUrl(reviewId: string, mediaId: string): string;
  fetchModerationMediaPreview(
    reviewId: string,
    mediaId: string,
  ): Promise<{ readonly contentType: string; readonly bytes: Uint8Array }>;
  postReply(
    reviewId: string,
    input: {
      readonly body: string;
      readonly shownOnSite: boolean;
      readonly emailed: boolean;
      readonly recipientEmail?: string;
      readonly leadOverride?: boolean;
    },
  ): Promise<ReplyResult>;
  listQaQueue(options?: {
    readonly state?: AdminQaQuestion["state"];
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
  setReviewAttributes(
    reviewId: string,
    attributes: readonly AdminReviewAttribute[],
  ): Promise<readonly AdminReviewAttribute[]>;
  generateAiSummary(productId: string): Promise<AdminAiSummary>;
  draftAiReply(reviewId: string): Promise<AdminAiReplyDraft>;
  getIncentiveProgram(): Promise<AdminIncentiveProgram>;
  updateIncentiveProgram(program: AdminIncentiveProgramInput): Promise<AdminIncentiveProgram>;
  listIncentiveIssuances(options?: {
    readonly limit?: number;
    readonly offset?: number;
  }): Promise<readonly AdminIncentiveIssuance[]>;
  listOutboundWebhooks(): Promise<readonly AdminOutboundWebhookEndpoint[]>;
  createOutboundWebhook(input: {
    readonly url: string;
    readonly topics: readonly string[];
    readonly enabled?: boolean;
  }): Promise<{ readonly endpoint: AdminOutboundWebhookEndpoint; readonly signingSecret: string }>;
  deleteOutboundWebhook(endpointId: string): Promise<{ readonly deleted: true }>;
  getBillingSubscription(): Promise<AdminBillingSnapshot>;
  createBillingSubscription(input: {
    readonly planTier: AdminBillingSubscription["planTier"];
    readonly billingInterval: AdminBillingSubscription["billingInterval"];
    readonly returnUrl: string;
  }): Promise<{
    readonly confirmationUrl: string;
    readonly subscription: AdminBillingSubscription;
  }>;
  getRequestHealth(): Promise<RequestHealthSnapshot>;
  listExperiments(): Promise<readonly CheckoutCroExperimentConfig[]>;
  getExperimentLift(experimentId: string): Promise<ExperimentLiftReport>;
  refreshExperimentRollups(): Promise<{ readonly upsertedRows: number }>;
  runImport(input: {
    readonly format: AdminImportFormat;
    readonly payload: string;
  }): Promise<ImportReport>;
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
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** Revives `*At` and `currentPeriodEnd` ISO instants to `Date`, so decoded views match their domain types. */
function reviveDates(key: string, value: unknown): unknown {
  return typeof value === "string" &&
    (key.endsWith("At") || key === "currentPeriodEnd") &&
    ISO_INSTANT.test(value)
    ? new Date(value)
    : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function query(options: Readonly<Record<string, string | number | undefined>> = {}): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return params.size ? `?${params}` : "";
}

export function createReviewsAdminClient(config: ReviewsAdminClientConfig): ReviewsAdminClient {
  const base = parseApiBaseUrl(config.baseUrl);
  const doFetch = config.fetchImpl ?? ((input, init) => fetch(input, init));
  const seg = pathSegment;

  async function call<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<T> {
    const extra = config.getHeaders ? await config.getHeaders() : {};
    const headers: Record<string, string> = { accept: "application/json", ...extra };
    const init: RequestInit = { method, headers, redirect: "error" };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await doFetch(`${base}${path}`, init);
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text, reviveDates);
      } catch {
        parsed = null;
      }
    }
    if (!res.ok) {
      const code =
        isRecord(parsed) && typeof parsed.error === "string" ? parsed.error : "http_error";
      const detail = isRecord(parsed) ? parsed.detail : undefined;
      throw new ReviewsAdminApiError(
        res.status,
        code,
        `Archway Reviews admin API ${method} ${path} responded ${res.status} (${code})`,
        detail,
      );
    }
    return parsed as T;
  }

  return {
    async getModerationQueue() {
      const res = await call<
        readonly ModerationItem[] | { readonly items: readonly ModerationItem[] }
      >("GET", "/v1/admin/moderation/queue");
      return "items" in res ? res.items : res;
    },
    async getModerationAlerts(options = {}) {
      const res = await call<{ readonly alerts: readonly AdminModerationAlert[] }>(
        "GET",
        `/v1/admin/moderation/alerts${query({
          limit: options.limit,
          activeOnly: options.activeOnly === undefined ? undefined : String(options.activeOnly),
        })}`,
      );
      return res.alerts;
    },
    decideReview: (reviewId, input) =>
      call("POST", `/v1/admin/moderation/items/${seg(reviewId)}/decide`, input),
    moderateReviewMedia: (reviewId, mediaId, action) =>
      call("POST", `/v1/admin/moderation/items/${seg(reviewId)}/media/${seg(mediaId)}/decide`, {
        action,
      }),
    getModerationMediaPreviewUrl: (reviewId, mediaId) =>
      `${base}/v1/admin/moderation/items/${seg(reviewId)}/media/${seg(mediaId)}`,
    async fetchModerationMediaPreview(reviewId, mediaId) {
      const path = `/v1/admin/moderation/items/${seg(reviewId)}/media/${seg(mediaId)}`;
      const extra = config.getHeaders ? await config.getHeaders() : {};
      const res = await doFetch(`${base}${path}`, {
        method: "GET",
        headers: extra,
        redirect: "error",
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
      call("POST", `/v1/admin/reviews/${seg(reviewId)}/replies`, input),
    listQaQueue: (options) => call("GET", `/v1/admin/qa/questions${query(options)}`),
    moderateQuestion: (questionId, state) =>
      call("POST", `/v1/admin/qa/questions/${seg(questionId)}/moderate`, { state }),
    answerQuestion: (questionId, input) =>
      call("POST", `/v1/admin/qa/questions/${seg(questionId)}/answers`, input),
    setReviewAttributes: (reviewId, attributes) =>
      call("PUT", `/v1/admin/reviews/${seg(reviewId)}/attributes`, { attributes }),
    generateAiSummary: (productId) =>
      call("POST", `/v1/admin/ai/products/${seg(productId)}/summary`),
    draftAiReply: (reviewId) => call("POST", `/v1/admin/ai/reviews/${seg(reviewId)}/draft-reply`),
    getIncentiveProgram: () => call("GET", "/v1/admin/incentives/program"),
    updateIncentiveProgram: (program) => call("PUT", "/v1/admin/incentives/program", program),
    async listIncentiveIssuances(options) {
      const res = await call<{ readonly issuances: readonly AdminIncentiveIssuance[] }>(
        "GET",
        `/v1/admin/incentives/issuances${query(options)}`,
      );
      return res.issuances;
    },
    async listOutboundWebhooks() {
      const res = await call<{ readonly endpoints: readonly AdminOutboundWebhookEndpoint[] }>(
        "GET",
        "/v1/admin/outbound-webhooks",
      );
      return res.endpoints;
    },
    createOutboundWebhook: (input) => call("POST", "/v1/admin/outbound-webhooks", input),
    deleteOutboundWebhook: (endpointId) =>
      call("DELETE", `/v1/admin/outbound-webhooks/${seg(endpointId)}`),
    getBillingSubscription: () => call("GET", "/v1/admin/billing/subscription"),
    createBillingSubscription: (input) => call("POST", "/v1/admin/billing/subscribe", input),
    getRequestHealth: () => call("GET", "/v1/admin/requests/health"),
    async listExperiments() {
      const res = await call<{ readonly experiments: readonly CheckoutCroExperimentConfig[] }>(
        "GET",
        "/v1/admin/experiments",
      );
      return res.experiments;
    },
    getExperimentLift: (experimentId) =>
      call("GET", `/v1/admin/experiments/${seg(experimentId)}/report`),
    // Matches src/api/checkout-blocks.ts: POST /v1/admin/experiments/rollup.
    refreshExperimentRollups: () => call("POST", "/v1/admin/experiments/rollup"),
    runImport: (input) => call("POST", "/v1/admin/imports", input),
    async listProductGroups() {
      const res = await call<{ readonly groups: readonly ProductGroup[] }>(
        "GET",
        "/v1/admin/product-groups",
      );
      return res.groups;
    },
    upsertProductGroup: (input) => call("POST", "/v1/admin/product-groups", input),
    rotateFeedToken: (channel) => call("POST", `/v1/admin/feeds/${seg(channel)}/rotate`),
    exportProfile: () => call("GET", "/v1/admin/profile"),
    // Matches src/api/admin-profile.ts: POST /v1/admin/profile/diff with `{ proposal }`.
    planProfile: (profile) => call("POST", "/v1/admin/profile/diff", { proposal: profile }),
    applyProfile: (input) =>
      call("POST", "/v1/admin/profile/apply", {
        proposal: input.profile,
        expectedVersion: input.expectedVersion,
        planHash: input.planHash,
      }),
  };
}

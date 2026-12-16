// Typed browser/BFF client for the Archway Reviews admin HTTP API.
// It holds no credentials: a Next.js route handler or BFF proxy injects S2S HMAC or OAuth 2.1
// Bearer headers server-side through `getHeaders`, and may swap transport through `fetchImpl`.
import type {
  CheckoutCroExperimentConfig,
  ProfileExport,
  ProfilePlan,
} from "../../../src/domain/reviews-profile.ts";
import type { ExperimentLiftReport } from "../../../src/domain/cro-stats.ts";
import type {
  ProductGroup,
  ProductGroupInput,
  ProductGroupMemberInput,
} from "../../../src/domain/product-groups.ts";
import type { SyndicationChannel } from "../../../src/domain/syndication-feed.ts";
import type { ModerationItem } from "../../../src/domain/views.ts";
import type { ImportReport } from "../../../src/service/importers.ts";

export const ADMIN_IMPORT_FORMATS = [
  "judgeme",
  "okendo",
  "trustpilot",
  "powerreviews_csv",
  "powerreviews_xml",
  "yotpo",
] as const;
export type AdminImportFormat = (typeof ADMIN_IMPORT_FORMATS)[number];

export interface ReviewsAdminClientConfig {
  /** Origin (and optional path prefix) of the Reviews API or the BFF proxy in front of it. */
  readonly baseUrl: string;
  readonly fetchImpl?: typeof fetch;
  /** Supplies auth headers per request. Runs server-side in a BFF; never ship secrets to browsers. */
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
  decideReview(
    reviewId: string,
    input: { readonly decision: unknown; readonly commandId: string },
  ): Promise<unknown>;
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

/** Revives `*At` ISO instants to `Date`, so decoded views match their domain types. */
function reviveDates(key: string, value: unknown): unknown {
  return typeof value === "string" && key.endsWith("At") && ISO_INSTANT.test(value)
    ? new Date(value)
    : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createReviewsAdminClient(config: ReviewsAdminClientConfig): ReviewsAdminClient {
  const base = config.baseUrl.replace(/\/+$/, "");
  const doFetch = config.fetchImpl ?? ((input, init) => fetch(input, init));
  const seg = encodeURIComponent;

  async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const extra = config.getHeaders ? await config.getHeaders() : {};
    const headers: Record<string, string> = { accept: "application/json", ...extra };
    const init: RequestInit = { method, headers };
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
    decideReview: (reviewId, input) =>
      call("POST", `/v1/admin/moderation/items/${seg(reviewId)}/decide`, input),
    postReply: (reviewId, input) =>
      call("POST", `/v1/admin/reviews/${seg(reviewId)}/replies`, input),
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

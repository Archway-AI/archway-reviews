import type pg from "pg";
import { replyTemplates } from "../service/reply-templates.ts";
import { reviewFeature } from "../service/review-feature.ts";
import { reviewWorkspace } from "../service/review-workspace.ts";
import { isUuid } from "../domain/uuid.ts";
import { bulkFollowUp } from "../service/bulk-follow-up.ts";
import {
  canManageFollowUp,
  reviewFollowUp,
  setPendingEscalation,
} from "../service/review-follow-up.ts";
import {
  isReplyScope,
  validExtraFilters,
  type ExtraReviewFilters,
} from "../domain/review-views.ts";
import { setImmediate } from "node:timers/promises";
import { requireLead } from "../domain/actor.ts";
import { isAnalyticsRange } from "../domain/analytics.ts";
import { redactModerationItemForAgent } from "../domain/agent-views.ts";
import { systemClock, type Clock } from "../domain/deadline.ts";
import { ReviewError, type ReviewErrorCode } from "../domain/errors.ts";
import { hasNul, isSafeKey } from "../domain/content.ts";
import { isRecord } from "../domain/policy.ts";
import { displayEvidence } from "../domain/reasons.ts";
import { parseReplySource } from "../domain/reply-source.ts";
import { streamCsvRecords } from "../domain/streaming-import.ts";
import type { ImportPictures } from "../service/import-pictures.ts";
import {
  CSV_IMPORT_FORMATS,
  csvImportHashes,
  type CsvImportFormat,
  type ImportPart,
  type ImportReport,
  type ImportService,
} from "../service/importers.ts";
import type { AnalyticsService } from "../service/analytics.ts";
import { BulkReasonRefusal, bulkDecide, requireBulkModerator } from "../service/bulk-moderation.ts";
import type { GetMediaBlob } from "../service/media-storage.ts";
import type { ReplyService } from "../service/replies.ts";
import type { RequestService } from "../service/requests.ts";
import {
  REVIEW_AFFILIATIONS,
  isReviewAffiliation,
  type DecidedReviewListOptions,
  type ProductListOptions,
  type ReviewCore,
} from "../service/review-core.ts";
import type { SetupStatusService } from "../service/setup-status.ts";
import { DECIDED_STATES, type DecidedState } from "../domain/publication.ts";
import { MAX_QUEUE_RESPONSE_BYTES, takeWithinByteBudget } from "../store/reads.ts";
import type { AdminAuthContext } from "./admin-profile.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";

const SAFE_ADMIN_MEDIA_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "video/mp4",
  "video/webm",
  "video/quicktime",
]);

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    return isRecord(parsed) ? parsed : null;
  } catch (error) {
    if (error instanceof Error && error.name === "PayloadTooLargeError") throw error;
    return null;
  }
}

export function intParam(value: string | null): number | undefined {
  if (value === null) return undefined;
  if (!/^\d{1,6}$/.test(value)) throw new ReviewError("invalid_command");
  return Number(value);
}

const DAY_MS = 86_400_000;
const MIN_INTEGRITY_WINDOW_MS = 7 * DAY_MS;
// Rounding each bound out to midnight can add up to one day to a 90-day request.
const MAX_INTEGRITY_WINDOW_MS = 91 * DAY_MS;

function isoParam(value: string | null): number | undefined {
  if (value === null) return undefined;
  const ms = Date.parse(value);
  const day = value.slice(0, 10);
  if (
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value) ||
    !Number.isFinite(ms) ||
    new Date(day).toISOString().slice(0, 10) !== day
  )
    throw new ReviewError("invalid_command");
  return ms;
}

const DECIDED_REVIEW_PARAMS = [
  "from",
  "through",
  "source",
  "media",
  "buyer",
  "tag",
  "assignment",
  "escalation",
  "export",
  "products",
  "state",
  "productId",
  "rating",
  "subject",
  "replied",
  "search",
  "limit",
  "offset",
];

/** Query string → typed options. Ranges (limit, offset, search length) are the core's to enforce. */
export function parseDecidedReviewQuery(params: URLSearchParams): DecidedReviewListOptions {
  if (DECIDED_REVIEW_PARAMS.some((name) => params.getAll(name).length > 1))
    throw new ReviewError("invalid_command");
  const additional = Object.fromEntries(
    [
      "from",
      "through",
      "source",
      "media",
      "buyer",
      "products",
      "tag",
      "assignment",
      "escalation",
    ].flatMap((k) => (params.has(k) ? [[k, params.get(k)]] : [])),
  ) as ExtraReviewFilters;
  if (!validExtraFilters(additional) || (additional.products && params.has("productId")))
    throw new ReviewError("invalid_command");
  const state = params.get("state");
  const productId = params.get("productId");
  const rating = params.get("rating");
  const subject = params.get("subject");
  const replied = params.get("replied");
  const search = params.get("search")?.trim();
  const limit = intParam(params.get("limit"));
  const offset = intParam(params.get("offset"));
  if (
    (subject !== null && subject !== "product" && subject !== "store") ||
    (replied !== null && replied !== "true" && replied !== "false" && !isReplyScope(replied)) ||
    (state !== null && !(DECIDED_STATES as readonly string[]).includes(state)) ||
    (productId !== null && !isSafeKey(productId)) ||
    (rating !== null && !/^[1-5]$/.test(rating)) ||
    (search !== undefined && hasNul(search))
  )
    throw new ReviewError("invalid_command");
  return {
    ...additional,
    ...(state === null ? {} : { state: state as DecidedState }),
    ...(productId === null ? {} : { productId }),
    ...(rating === null ? {} : { rating: Number(rating) as 1 | 2 | 3 | 4 | 5 }),
    ...(subject === null ? {} : { subject }),
    ...(replied === null ? {} : { replied: isReplyScope(replied) ? replied : replied === "true" }),
    ...(search ? { search } : {}),
    ...(limit === undefined ? {} : { limit }),
    ...(offset === undefined ? {} : { offset }),
  };
}

function parseProductQuery(params: URLSearchParams): ProductListOptions {
  if (["search", "limit"].some((name) => params.getAll(name).length > 1))
    throw new ReviewError("invalid_command");
  const search = params.get("search")?.trim();
  const limit = intParam(params.get("limit"));
  if (search !== undefined && hasNul(search)) throw new ReviewError("invalid_command");
  return { ...(search ? { search } : {}), ...(limit === undefined ? {} : { limit }) };
}

/** A malformed escape is a path nobody has: null, so callers answer 404 rather than 500. */
export function decodePathSegment(segment: string): string | null {
  try {
    const decoded = decodeURIComponent(segment);
    return hasNul(decoded) ? null : decoded;
  } catch {
    return null;
  }
}

const STATUS_BY_CODE: Partial<Record<ReviewErrorCode, number>> = {
  plan_upgrade_required: 402,
  actor_not_allowed: 403,
  not_found: 404,
  decision_not_found: 404,
  stale_revision: 409,
  group_already_exists: 409,
  command_conflict: 409,
  illegal_transition: 409,
  no_pending_revision: 409,
  review_undecided: 409,
  decision_not_revertable: 409,
  erasure_jobs_pending: 409,
  invalid_content: 422,
  reason_required: 422,
  reason_unknown: 422,
  evidence_required: 422,
  evidence_invalid: 422,
  evidence_kind_not_allowed: 422,
  flag_not_found: 422,
  flag_check_mismatch: 422,
  flag_cleared: 422,
  flag_cited: 422,
  quote_not_in_review: 422,
  note_too_short: 422,
  note_too_long: 422,
  rate_limited: 429,
  ai_unavailable: 502,
};

/** `ReviewError` → `{ error: code, detail? }` with 400/402/403/404/409/422/429; anything else is a 500. */
export function reviewErrorResponse(error: unknown): Response {
  // The server answers an over-limit body with 413.
  if (error instanceof Error && error.name === "PayloadTooLargeError") throw error;
  if (!(error instanceof ReviewError)) return jsonResponse(500, { error: "internal_error" });
  const status = STATUS_BY_CODE[error.code] ?? 400;
  return jsonResponse(
    status,
    error.detail === undefined
      ? { error: error.code }
      : { error: error.code, detail: error.detail },
  );
}

/** Postgres gave up waiting for a row that another change holds, such as a running import. */
const LOCK_NOT_AVAILABLE = "55P03";

/** Routes of the main switch that save everything in one transaction and call nothing before it. */
const ONE_TRANSACTION_ROUTES = new Set([
  "POST moderation/items/:id/escalation",
  "POST moderation/items/:id/decide",
  "POST reviews/:id/affiliation",
  "POST reviews/:id/feature",
  "POST imports/opt-outs",
]);

/**
 * For routes that save everything in one transaction. A lock that did not free up in time → 503
 * `busy`: nothing was saved, and the same request may be sent again. Other routes may have saved a
 * part or sent an email by then, so they keep `reviewErrorResponse`.
 */
function oneTransactionErrorResponse(error: unknown): Response {
  return (error as { code?: unknown } | null)?.code === LOCK_NOT_AVAILABLE
    ? jsonResponse(503, { error: "busy" })
    : reviewErrorResponse(error);
}

export const IMPORT_FORMATS = [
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
export type ImportFormat = (typeof IMPORT_FORMATS)[number];

export function isImportFormat(value: unknown): value is ImportFormat {
  return typeof value === "string" && (IMPORT_FORMATS as readonly string[]).includes(value);
}

const CSV_STREAM_FORMATS = {
  judgeme: "judgeme_csv",
  okendo: "okendo_csv",
  trustpilot: "trustpilot_csv",
  powerreviews_csv: "powerreviews_csv",
  yotpo: "yotpo_csv",
  loox: "loox_csv",
  junip: "junip_csv",
  klaviyo: "klaviyo_csv",
  reviewsio: "reviewsio_csv",
} as const satisfies Record<Exclude<ImportFormat, "powerreviews_xml">, CsvImportFormat>;

const CSV_RECORDS_PER_TICK = 500;

async function assertCsvParses(csv: string, format: CsvImportFormat): Promise<void> {
  let records = 0;
  for await (const _ of streamCsvRecords([csv], {
    strictColumns: true,
    source: CSV_IMPORT_FORMATS[format].source,
  })) {
    void _;
    if (++records % CSV_RECORDS_PER_TICK === 0) await setImmediate();
  }
}

export async function runImport(
  importer: ImportService,
  tenantId: string,
  format: ImportFormat,
  payload: string,
  part?: ImportPart,
): Promise<ImportReport> {
  if (format === "powerreviews_xml") return importer.importPowerReviewsXml(tenantId, payload);
  const source = CSV_STREAM_FORMATS[format];
  await assertCsvParses(payload, source);
  return importer.importCsvStream(tenantId, {
    source,
    chunks: [payload],
    ...csvImportHashes(source, payload),
    part,
  });
}

function isImportPart(value: unknown): value is ImportPart {
  if (typeof value !== "object" || value === null) return false;
  const { offset, rows, of } = value as Record<keyof ImportPart, unknown>;
  return (
    Number.isSafeInteger(offset) &&
    Number.isSafeInteger(rows) &&
    Number.isSafeInteger(of) &&
    (offset as number) >= 0 &&
    (rows as number) > 0 &&
    (offset as number) + (rows as number) <= (of as number)
  );
}

export interface AdminModerationHandlerDeps {
  readonly shadowMode?: boolean;
  readonly pool?: pg.Pool;
  readonly core: Pick<
    ReviewCore,
    | "moderationQueue"
    | "moderationItem"
    | "decide"
    | "moderateMedia"
    | "moderationMediaBlobRef"
    | "setReviewAffiliation"
  > &
    Partial<
      Pick<
        ReviewCore,
        | "integrityReport"
        | "listModerationAlerts"
        | "listDecidedReviews"
        | "exportReviewRatings"
        | "exportReviewRows"
        | "decidedReview"
        | "listProducts"
        | "listReviewReplies"
        | "auditTimeline"
      >
    >;
  readonly setupStatus?: Pick<SetupStatusService, "setupStatus">;
  readonly analytics?: AnalyticsService;
  readonly clock?: Clock;
  readonly requests: Pick<RequestService, "healthCard"> &
    Partial<Pick<RequestService, "importOptOuts">>;
  readonly replies?: Pick<ReplyService, "postReply" | "editReply" | "showReply">;
  readonly importer?: ImportService;
  readonly importPictures?: ImportPictures;
  readonly getMediaBlob?: GetMediaBlob;
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
}

/**
 * Admin moderation, replies, request health and imports:
 *   GET  /v1/admin/moderation/queue
 *   GET  /v1/admin/moderation/alerts?limit=&activeOnly=
 *   GET  /v1/admin/moderation/items/:reviewId
 *   GET  /v1/admin/moderation/items/:reviewId/media/:mediaId
 *   POST /v1/admin/moderation/items/:reviewId/media/:mediaId/decide   { action: "reject" | "restore" }
 *   POST /v1/admin/moderation/items/:reviewId/escalation            { revision, version, escalated }
 *   POST /v1/admin/moderation/items/:reviewId/decide                  { decision, commandId }
 *   POST /v1/admin/moderation/bulk-decide        { action, reason?, requireNoPendingMedia?, commandId, items: [{ reviewId, expectedRevision, evidence? }] }
 *   GET  /v1/admin/reviews?state=&productId=&rating=&subject=&replied=&search=&limit=&offset=
 *   GET  /v1/admin/reviews/:reviewId
 *   POST /v1/admin/reviews/bulk/follow-up     {action, tag?, exclude, confirm?}
 *   GET  /v1/admin/reviews/:reviewId/feature
 *   POST /v1/admin/reviews/:reviewId/feature      {revision, generation, version, featured}
 *   GET  /v1/admin/reviews/:reviewId/follow-up
 *   POST /v1/admin/reviews/:reviewId/follow-up   {version, assignment, tags, escalated, note}
 *   GET  /v1/admin/reviews/:reviewId/replies?limit=&offset=
 *   GET  /v1/admin/reviews/:reviewId/timeline?decisionId= or ?batchId=
 *   GET  /v1/admin/products?search=&limit=
 *   POST /v1/admin/reviews/:reviewId/replies                          { body, shownOnSite, emailed, commandId?, replyId?, expectedSource? }
 *   PATCH /v1/admin/reviews/:reviewId/replies/:replyId                { body, leadOverride? }
 *                                                                     or { shownOnSite: true }
 *   POST /v1/admin/reviews/:reviewId/affiliation                      { affiliation, reason, commandId? }
 *   GET  /v1/admin/requests/health
 *   GET  /v1/admin/setup
 *   GET  /v1/admin/analytics?range=30d|90d|12m|all
 *   GET  /v1/admin/imports
 *   POST /v1/admin/imports                                            { format, payload, part? }
 *   POST /v1/admin/imports/opt-outs                                   { mode, host, shopKey, vendor, rows, planHash? }
 *   POST /v1/admin/imports/pictures                                   { format, payload, from? }
 *
 * Queue, item and alert reads are the core's rating-blind views (16 CFR 465). Review reads show a
 * rating only for decided reviews and are person-only. Every mutation is
 * person-only, and the decision body goes to `core.decide` / `core.moderateMedia` unread, so its
 * closed reasons and unknown-field refusal (a `rating` included) stay the only gate. Bulk decide
 * refuses unknown fields at the top level and per item, then calls `core.decide` once per review.
 */
export function createAdminModerationHandler(
  deps: AdminModerationHandlerDeps,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const auth = await deps.authenticate(request);
    if (!auth) return jsonResponse(401, { error: "unauthorized" });

    const url = new URL(request.url);
    const rest = trimTrailingSlashes(url.pathname).replace(/^\/v1\/admin\//, "");
    const mediaRoute = /^moderation\/items\/([^/]+)\/media\/([^/]+)(\/decide)?$/.exec(rest);
    if (mediaRoute) {
      const reviewId = decodePathSegment(mediaRoute[1] ?? "");
      const mediaId = decodePathSegment(mediaRoute[2] ?? "");
      if (reviewId === null || mediaId === null) return jsonResponse(404, { error: "not_found" });
      try {
        if (request.method === "GET" && !mediaRoute[3]) {
          if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          if (!deps.getMediaBlob) return jsonResponse(404, { error: "not_found" });
          const ref = await deps.core.moderationMediaBlobRef(auth.tenantId, reviewId, mediaId);
          if (
            !ref ||
            (ref.status === "rejected" && auth.actor.role !== "lead" && !ref.awaitingDecision)
          )
            return jsonResponse(404, { error: "not_found" });
          const blob = await deps.getMediaBlob(ref.storageKey);
          if (!blob) return jsonResponse(404, { error: "not_found" });
          const mimeType =
            (ref.mimeType && SAFE_ADMIN_MEDIA_MIMES.has(ref.mimeType) ? ref.mimeType : null) ??
            (SAFE_ADMIN_MEDIA_MIMES.has(blob.mimeType) ? blob.mimeType : null) ??
            (ref.kind === "video" ? "video/mp4" : "image/jpeg");
          return new Response(new Uint8Array(blob.bytes), {
            status: 200,
            headers: {
              "content-type": mimeType,
              "content-disposition": "inline",
              "cache-control": "no-store",
              "content-security-policy": "default-src 'none'; sandbox",
              "x-content-type-options": "nosniff",
            },
          });
        }
        if (request.method === "POST" && mediaRoute[3] === "/decide") {
          if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          const body = await readJsonBody(request);
          if (!body) {
            throw new ReviewError("invalid_command", {
              expected: '{ action: "reject" | "restore" }',
            });
          }
          const updated = await deps.core.moderateMedia(
            auth.tenantId,
            reviewId,
            mediaId,
            body,
            auth.actor,
          );
          return jsonResponse(200, updated);
        }
        return jsonResponse(404, { error: "not_found" });
      } catch (error) {
        return oneTransactionErrorResponse(error);
      }
    }

    const replyRoute = /^reviews\/([^/]+)\/replies\/([^/]+)$/.exec(rest);
    if (replyRoute) {
      const reviewId = decodePathSegment(replyRoute[1] ?? "");
      const replyId = decodePathSegment(replyRoute[2] ?? "");
      if (request.method !== "PATCH" || !deps.replies || reviewId === null || replyId === null)
        return jsonResponse(404, { error: "not_found" });
      try {
        if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
        const body = await readJsonBody(request);
        if (body?.shownOnSite === true && body.body === undefined) {
          return jsonResponse(
            200,
            await deps.replies.showReply(auth.tenantId, replyId, auth.actor, { reviewId }),
          );
        }
        if (
          !body ||
          typeof body.body !== "string" ||
          (body.leadOverride !== undefined && typeof body.leadOverride !== "boolean")
        ) {
          throw new ReviewError("invalid_command", { expected: "{ body, leadOverride? }" });
        }
        const reply = await deps.replies.editReply(auth.tenantId, replyId, body.body, auth.actor, {
          reviewId,
          ...(body.leadOverride === undefined ? {} : { leadOverride: body.leadOverride }),
        });
        return jsonResponse(200, reply);
      } catch (error) {
        return oneTransactionErrorResponse(error);
      }
    }

    if (request.method === "POST" && rest === "reviews/bulk/follow-up" && deps.pool) {
      try {
        requireLead(auth.actor);
        if (
          [...url.searchParams.keys()].some(
            (key) =>
              !DECIDED_REVIEW_PARAMS.includes(key) || ["offset", "limit", "export"].includes(key),
          )
        )
          throw new ReviewError("invalid_command");
        const report = await bulkFollowUp(
          deps.pool,
          auth.tenantId,
          auth.actor,
          parseDecidedReviewQuery(url.searchParams),
          await readJsonBody(request),
          (deps.clock ?? systemClock).now(),
        );
        return report
          ? jsonResponse(200, report)
          : jsonResponse(413, { error: "selection_too_large" });
      } catch (error) {
        return reviewErrorResponse(error);
      }
    }
    const team = !!deps.pool && canManageFollowUp(auth.actor);
    const withId = /^(moderation\/items|reviews)\/([^/]+)(\/.*)?$/.exec(rest);
    const route = `${request.method} ${withId ? `${withId[1]}/:id${withId[3] ?? ""}` : rest}`;
    const id = decodePathSegment(withId?.[2] ?? "");
    if (id === null) return jsonResponse(404, { error: "not_found" });

    try {
      switch (route) {
        case "GET integrity": {
          requireLead(auth.actor);
          if (!deps.core.integrityReport) break;
          const now = (deps.clock ?? systemClock).now().getTime();
          const until = isoParam(url.searchParams.get("to"));
          const to = Math.ceil((until ?? now + 1) / DAY_MS) * DAY_MS;
          const from =
            Math.floor((isoParam(url.searchParams.get("from")) ?? to - 30 * DAY_MS) / DAY_MS) *
            DAY_MS;
          if (to - from < MIN_INTEGRITY_WINDOW_MS || to - from > MAX_INTEGRITY_WINDOW_MS)
            throw new ReviewError("invalid_command");
          return jsonResponse(
            200,
            await deps.core.integrityReport(auth.tenantId, {
              from: new Date(from),
              to: new Date(to),
            }),
          );
        }

        case "GET moderation/queue": {
          const rawLimit = url.searchParams.get("limit");
          const limit = intParam(rawLimit);
          if (limit !== undefined && limit < 1) throw new ReviewError("invalid_command");
          const queue = await deps.core.moderationQueue(auth.tenantId, limit, team);
          const items =
            auth.actor.kind === "agent" ? queue.map(redactModerationItemForAgent) : queue;
          return jsonResponse(200, takeWithinByteBudget(items, MAX_QUEUE_RESPONSE_BYTES, limit));
        }

        case "GET moderation/alerts": {
          if (!deps.core.listModerationAlerts) break;
          const limit = intParam(url.searchParams.get("limit"));
          const activeOnly = url.searchParams.get("activeOnly") ?? "false";
          if (activeOnly !== "true" && activeOnly !== "false") {
            throw new ReviewError("invalid_command");
          }
          return jsonResponse(200, {
            alerts: await deps.core.listModerationAlerts(auth.tenantId, {
              ...(limit === undefined ? {} : { limit }),
              activeOnly: activeOnly === "true",
            }),
          });
        }

        case "GET moderation/items/:id": {
          const item = await deps.core.moderationItem(auth.tenantId, id, team);
          return jsonResponse(
            200,
            auth.actor.kind === "agent" ? redactModerationItemForAgent(item) : item,
          );
        }

        case "POST moderation/items/:id/escalation": {
          if (!deps.pool) break;
          if (!team) throw new ReviewError("actor_not_allowed");
          const body = await readJsonBody(request);
          return jsonResponse(
            200,
            await setPendingEscalation(
              deps.pool,
              auth.tenantId,
              auth.actor,
              id,
              (deps.clock ?? systemClock).now(),
              body,
            ),
          );
        }

        case "POST moderation/items/:id/decide": {
          if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          const body = await readJsonBody(request);
          if (!body || typeof body.commandId !== "string" || !("decision" in body)) {
            throw new ReviewError("invalid_command", { expected: "{ decision, commandId }" });
          }
          const record = await deps.core.decide(
            auth.tenantId,
            id,
            body.decision,
            auth.actor,
            body.commandId,
          );
          return jsonResponse(200, { ...record, evidence: displayEvidence(record.evidence) });
        }

        case "POST moderation/bulk-decide": {
          if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          const body = await readJsonBody(request);
          return jsonResponse(200, await bulkDecide(deps.core, auth.tenantId, body, auth.actor));
        }

        case "GET reviews/:id/feature":
        case "POST reviews/:id/feature": {
          if (!deps.pool) break;
          requireLead(auth.actor);
          if (url.search) throw new ReviewError("invalid_command");
          if (deps.shadowMode && request.method === "POST")
            throw new ReviewError("actor_not_allowed");
          return jsonResponse(
            200,
            await reviewFeature(
              deps.pool,
              auth.tenantId,
              auth.actor,
              id,
              (deps.clock ?? systemClock).now(),
              request.method === "POST" ? await readJsonBody(request) : undefined,
            ),
          );
        }

        case "GET reviews/:id/follow-up":
        case "POST reviews/:id/follow-up": {
          if (!deps.pool) break;
          const edit = request.method === "POST" ? await readJsonBody(request) : undefined;
          return jsonResponse(
            200,
            await reviewFollowUp(
              deps.pool,
              auth.tenantId,
              auth.actor,
              id,
              (deps.clock ?? systemClock).now(),
              edit,
            ),
          );
        }
        case "GET reviews": {
          if (
            auth.actor.kind !== "person" ||
            (auth.actor.role !== "lead" && auth.actor.role !== "moderator")
          )
            throw new ReviewError("actor_not_allowed");
          const options = parseDecidedReviewQuery(url.searchParams);
          const selection =
            options.assignment === "mine" ? { ...options, operatorId: auth.actor.id } : options;
          if (url.searchParams.has("export")) {
            requireLead(auth.actor);
            const format = url.searchParams.get("export");
            if (
              (format !== "ratings" && format !== "rows") ||
              url.searchParams.has("limit") ||
              url.searchParams.has("offset") ||
              [...url.searchParams.keys()].some((key) => !DECIDED_REVIEW_PARAMS.includes(key))
            )
              throw new ReviewError("invalid_command");
            const exportSelection =
              format === "rows" ? deps.core.exportReviewRows : deps.core.exportReviewRatings;
            if (!exportSelection) break;
            const rows = await exportSelection(auth.tenantId, selection);
            if (rows === null) return jsonResponse(413, { error: "export_too_large" });
            return jsonResponse(200, rows);
          }
          if (!deps.core.listDecidedReviews) break;
          return jsonResponse(200, await deps.core.listDecidedReviews(auth.tenantId, selection));
        }

        case "GET products": {
          if (!deps.core.listProducts) break;
          if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          return jsonResponse(
            200,
            await deps.core.listProducts(auth.tenantId, parseProductQuery(url.searchParams)),
          );
        }

        case "GET reviews/:id": {
          if (!deps.core.decidedReview) break;
          if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          return jsonResponse(200, await deps.core.decidedReview(auth.tenantId, id));
        }

        case "GET reviews/:id/replies": {
          if (!deps.core.listReviewReplies) break;
          if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          if (["limit", "offset"].some((name) => url.searchParams.getAll(name).length > 1))
            throw new ReviewError("invalid_command");
          const limit = intParam(url.searchParams.get("limit"));
          const offset = intParam(url.searchParams.get("offset"));
          return jsonResponse(
            200,
            await deps.core.listReviewReplies(auth.tenantId, id, {
              ...(limit === undefined ? {} : { limit }),
              ...(offset === undefined ? {} : { offset }),
            }),
          );
        }

        case "GET reviews/:id/timeline": {
          if (!deps.core.auditTimeline) break;
          if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          const decisions = url.searchParams.getAll("decisionId");
          const batches = url.searchParams.getAll("batchId");
          if (decisions.length + batches.length > 1) throw new ReviewError("invalid_command");
          const filter = batches[0] === undefined ? decisions[0] : { batchId: batches[0] };
          if (filter !== undefined) requireBulkModerator(auth.actor);
          const entries =
            filter === undefined
              ? await deps.core.auditTimeline(auth.tenantId, id)
              : await deps.core.auditTimeline(auth.tenantId, id, filter);
          return jsonResponse(200, { reviewId: id, entries });
        }

        case "GET setup": {
          if (!deps.setupStatus) break;
          if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          return jsonResponse(200, await deps.setupStatus.setupStatus(auth.tenantId));
        }

        case "GET analytics": {
          if (!deps.analytics) break;
          if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          const range = url.searchParams.get("range") ?? "30d";
          if (!isAnalyticsRange(range)) throw new ReviewError("invalid_command");
          return jsonResponse(200, await deps.analytics.analytics(auth.tenantId, range));
        }

        case "POST reviews/:id/replies": {
          if (!deps.replies) break;
          if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          const body = await readJsonBody(request);
          if (
            !body ||
            typeof body.body !== "string" ||
            typeof body.shownOnSite !== "boolean" ||
            typeof body.emailed !== "boolean"
          ) {
            throw new ReviewError("invalid_command", {
              expected: "{ body, shownOnSite, emailed }",
            });
          }
          const key = request.headers.get("idempotency-key");
          const commandId = key ?? body.commandId;
          if (
            (key !== null && body.commandId !== undefined && body.commandId !== key) ||
            (commandId !== undefined && (typeof commandId !== "string" || !isUuid(commandId)))
          )
            throw new ReviewError("invalid_command", { field: "commandId" });
          const reply = await deps.replies.postReply(
            auth.tenantId,
            id,
            {
              body: body.body,
              shownOnSite: body.shownOnSite,
              emailed: body.emailed,
              ...(commandId !== undefined ? { commandId } : {}),
              ...(body.expectedSource !== undefined
                ? { expectedSource: parseReplySource(body.expectedSource) }
                : {}),
              ...(typeof body.recipientEmail === "string"
                ? { recipientEmail: body.recipientEmail }
                : {}),
              ...(typeof body.leadOverride === "boolean"
                ? { leadOverride: body.leadOverride }
                : {}),
              // The caller counts on it, so a bad one is refused instead of dropped.
              ...(body.replyId === undefined
                ? {}
                : { replyId: typeof body.replyId === "string" ? body.replyId : "" }),
            },
            auth.actor,
          );
          return jsonResponse(201, reply);
        }

        case "POST reviews/:id/affiliation": {
          if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          const body = await readJsonBody(request);
          const commandId = request.headers.get("idempotency-key") ?? body?.commandId;
          if (
            !body ||
            !isReviewAffiliation(body.affiliation) ||
            typeof body.reason !== "string" ||
            typeof commandId !== "string"
          ) {
            throw new ReviewError("invalid_command", {
              expected: "{ affiliation, reason, commandId } or an Idempotency-Key header",
              affiliations: REVIEW_AFFILIATIONS,
            });
          }
          return jsonResponse(
            200,
            await deps.core.setReviewAffiliation(auth.tenantId, id, {
              affiliation: body.affiliation,
              reason: body.reason,
              actor: auth.actor,
              commandId,
            }),
          );
        }

        case "GET requests/health":
          return jsonResponse(200, await deps.requests.healthCard(auth.tenantId));

        case "GET reply-templates":
        case "POST reply-templates": {
          if (!deps.pool) break;
          return jsonResponse(
            200,
            await replyTemplates(
              deps.pool,
              auth.tenantId,
              auth.actor,
              request.method === "POST" ? await readJsonBody(request) : undefined,
            ),
          );
        }
        case "GET review-views":
        case "POST review-views": {
          if (!deps.pool) break;
          return jsonResponse(
            200,
            await reviewWorkspace(
              deps.pool,
              auth.tenantId,
              auth.actor,
              request.method === "POST" ? await readJsonBody(request) : undefined,
            ),
          );
        }
        case "POST imports/opt-outs": {
          requireLead(auth.actor);
          if (!deps.requests.importOptOuts) break;
          if (
            url.search ||
            request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
              "application/json"
          )
            throw new ReviewError("invalid_command");
          return jsonResponse(
            200,
            await deps.requests.importOptOuts(
              auth.tenantId,
              auth.actor,
              await readJsonBody(request),
            ),
          );
        }
        case "GET imports/preview": {
          requireLead(auth.actor);
          const key = url.searchParams.get("id");
          if (!deps.importer?.readPreview || !key || !isUuid(key)) break;
          const preview = await deps.importer.readPreview(auth.tenantId, key);
          if (!preview) break;
          return jsonResponse(200, preview);
        }
        case "POST imports/preview": {
          requireLead(auth.actor);
          if (!deps.importer?.previewCsv) break;
          const body = await readJsonBody(request);
          if (
            !body ||
            !isImportFormat(body.format) ||
            body.format === "powerreviews_xml" ||
            typeof body.payload !== "string" ||
            (body.part !== undefined && !isImportPart(body.part))
          )
            throw new ReviewError("invalid_command");
          return jsonResponse(
            200,
            await deps.importer.previewCsv(
              auth.tenantId,
              CSV_STREAM_FORMATS[body.format],
              body.payload,
              body.part?.offset,
            ),
          );
        }
        case "GET imports": {
          if (!deps.importer) break;
          return jsonResponse(200, { imports: await deps.importer.listImports(auth.tenantId) });
        }

        case "POST imports": {
          if (!deps.importer) break;
          requireLead(auth.actor);
          const body = await readJsonBody(request);
          if (
            !body ||
            !isImportFormat(body.format) ||
            typeof body.payload !== "string" ||
            (body.part !== undefined && !isImportPart(body.part))
          ) {
            throw new ReviewError("invalid_command", {
              expected: "{ format, payload, part?: { offset, rows, of } }",
              formats: IMPORT_FORMATS,
            });
          }
          return jsonResponse(
            200,
            await runImport(deps.importer, auth.tenantId, body.format, body.payload, body.part),
          );
        }

        case "POST imports/pictures": {
          if (!deps.importPictures) break;
          requireLead(auth.actor);
          const body = await readJsonBody(request);
          const from = body?.from ?? 0;
          if (
            !body ||
            !isImportFormat(body.format) ||
            body.format === "powerreviews_xml" ||
            typeof body.payload !== "string" ||
            !Number.isSafeInteger(from) ||
            (from as number) < 0
          ) {
            throw new ReviewError("invalid_command", {
              expected: "{ format, payload, from? }",
              formats: Object.keys(CSV_STREAM_FORMATS),
            });
          }
          await assertCsvParses(body.payload, CSV_STREAM_FORMATS[body.format]);
          return jsonResponse(
            200,
            await deps.importPictures.copyPictures(auth.tenantId, {
              source: CSV_STREAM_FORMATS[body.format],
              payload: body.payload,
              from: from as number,
            }),
          );
        }
      }
      return jsonResponse(404, { error: "not_found" });
    } catch (error) {
      if (error instanceof BulkReasonRefusal) {
        return jsonResponse(400, { error: error.code, detail: error.detail });
      }
      return ONE_TRANSACTION_ROUTES.has(route)
        ? oneTransactionErrorResponse(error)
        : reviewErrorResponse(error);
    }
  };
}

import type pg from "pg";
import { requireLead } from "../domain/actor.ts";
import { allowsCapability, requireCapability, type GetEntitlements } from "../domain/billing.ts";
import { isSafeKey } from "../domain/content.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { parseReplySource } from "../domain/reply-source.ts";
import { isUuid } from "../domain/uuid.ts";
import type { DraftProvider, QaAndAiService, SummarizeProvider } from "../service/qa-and-ai.ts";
import {
  isTranslationBusy,
  TRANSLATION_BUSY_RETRY_AFTER_SEC,
  type TranslationOutcome,
  type TranslationService,
} from "../service/translation.ts";
import { localeFromTag } from "../domain/locales.ts";
import { findActiveTenantByPublicKey } from "../store/tenants.ts";
import {
  decodePathSegment,
  jsonResponse,
  readJsonBody,
  reviewErrorResponse,
} from "./admin-moderation.ts";
import {
  clientIpFromRequest,
  publicWriteIpLimiter,
  rateLimiterFor,
  type RequestRateGate,
  type SharedRateLimit,
} from "./rate-limit.ts";
import type { AdminAuthContext } from "./admin-profile.ts";
import { isPublicKeySyntax } from "./path.ts";
import { canonicalStorefrontPath } from "./public-routes.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";

function fitQuery(params: URLSearchParams) {
  const variant = params.get("variantId");
  const language = params.get("language") ?? "en";
  if (
    (variant !== null && !isSafeKey(variant)) ||
    params.getAll("variantId").length > 1 ||
    (language !== "en" && language !== "es") ||
    params.getAll("language").length > 1
  )
    throw new ReviewError("invalid_command");
  return { variant, language } as const;
}

interface PublicQaAndAiHandlerDeps {
  readonly pool: pg.Pool;
  readonly qaAndAi: QaAndAiService;
  readonly clock?: Clock;
  /** Optional shared cached lookup for public read routes. */
  readonly resolveActiveTenant?: (
    publicKey: string,
  ) => Promise<{ readonly id: string } | undefined>;
  /** Max public question submissions per IP+shop per 60s window. Default 10. */
  readonly publicRateLimitPerMinute?: number;
  /** Max public question posts per IP per 60s window, counted first. Default 30. 0 disables. */
  readonly publicIpRateLimitPerMinute?: number;
  /** Holds the public question limit across worker processes. Default: this process only. */
  readonly sharedRateLimit?: SharedRateLimit;
  /** Refuses a client IP over the shared public read limit, before any database read. */
  readonly limitPublicRead?: RequestRateGate;
  readonly onHoneypotHit?: (meta: { readonly publicKey: string; readonly ip: string }) => void;
  readonly getEntitlements?: GetEntitlements;
}

interface AdminQaAndAiHandlerDeps {
  readonly qaAndAi: QaAndAiService;
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
  readonly summarizeProvider?: SummarizeProvider;
  readonly draftProvider?: DraftProvider;
  /** Present only when an AI provider is configured; the translate route is a 404 otherwise. */
  readonly translations?: Pick<TranslationService, "translateReview">;
  readonly getEntitlements?: GetEntitlements;
}

const notFound = () => jsonResponse(404, { error: "not_found" });

function publicCacheJson(body: unknown, productId: string): Response {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "public, max-age=60, s-maxage=300",
    "x-content-type-options": "nosniff",
  };
  headers["surrogate-key"] = `product:${productId}`;
  headers["cache-tag"] = headers["surrogate-key"];
  return new Response(JSON.stringify(body), { status: 200, headers });
}

async function readAuthoredText(request: Request) {
  const input = await readJsonBody(request);
  if (
    !input ||
    typeof input.body !== "string" ||
    (input.authorDisplayName !== undefined && typeof input.authorDisplayName !== "string")
  ) {
    throw new ReviewError("invalid_command");
  }
  const text = {
    body: input.body,
    ...(input.authorDisplayName !== undefined
      ? { authorDisplayName: input.authorDisplayName }
      : {}),
  };
  return { text, input };
}

export function createPublicQaAndAiHandler(deps: PublicQaAndAiHandlerDeps) {
  const { pool, qaAndAi, clock, onHoneypotHit } = deps;
  const allowRate = rateLimiterFor(
    "public-questions",
    deps.publicRateLimitPerMinute ?? 10,
    deps.sharedRateLimit,
    clock ? () => clock.now().getTime() : undefined,
  );
  const allowIp = publicWriteIpLimiter(
    "public-questions-ip",
    deps.publicIpRateLimitPerMinute ?? 30,
    deps.sharedRateLimit,
    clock ? () => clock.now().getTime() : undefined,
  );

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const match =
      /^\/v1\/([^/]+)\/products\/([^/]+)\/(questions|qa|attributes|summary-ai|topics|fit-evidence)\/?$/.exec(
        canonicalStorefrontPath(url.pathname),
      );
    if (!match || request.method !== (match[3] === "questions" ? "POST" : "GET")) return notFound();
    const ip = clientIpFromRequest(request);
    if (match[3] === "questions") {
      if (allowIp && !(await allowIp(ip))) return jsonResponse(429, { error: "rate_limited" });
    } else {
      const limited = await deps.limitPublicRead?.(request);
      if (limited) return limited;
    }
    const publicKey = decodePathSegment(match[1] ?? "");
    const productId = decodePathSegment(match[2] ?? "");
    if (!publicKey || publicKey.includes("\0")) return notFound();
    if (
      match[3] === "questions"
        ? !isPublicKeySyntax(publicKey)
        : !/^pk_[A-Za-z0-9_-]{4,64}$/.test(publicKey)
    ) {
      return notFound();
    }
    if (!productId || !isSafeKey(productId)) return jsonResponse(400, { error: "invalid_command" });

    try {
      if (match[3] === "questions") {
        const tenant = await findActiveTenantByPublicKey(pool, publicKey);
        if (!tenant) return notFound();
        if (!(await allowRate(`${tenant.id}:${ip}`))) {
          return jsonResponse(429, { error: "rate_limited" });
        }
        const input = await readJsonBody(request);
        if (!input) throw new ReviewError("invalid_command");
        if (typeof input.website === "string" && input.website.trim().length > 0) {
          onHoneypotHit?.({ publicKey, ip });
          return jsonResponse(202, { accepted: true });
        }
        if (
          typeof input.body !== "string" ||
          (input.submissionId !== undefined && typeof input.submissionId !== "string") ||
          (input.authorDisplayName !== undefined && typeof input.authorDisplayName !== "string") ||
          (input.email !== undefined && typeof input.email !== "string")
        ) {
          throw new ReviewError("invalid_command");
        }
        if (!allowsCapability(await deps.getEntitlements?.(tenant.id), "qaAndAi")) {
          return notFound();
        }
        return jsonResponse(
          201,
          await qaAndAi.submitQuestion(tenant.id, {
            productId,
            body: input.body,
            ...(input.submissionId !== undefined ? { submissionId: input.submissionId } : {}),
            ...(input.authorDisplayName !== undefined
              ? { authorDisplayName: input.authorDisplayName }
              : {}),
            ...(input.email !== undefined ? { email: input.email } : {}),
          }),
        );
      }

      const tenant = deps.resolveActiveTenant
        ? await deps.resolveActiveTenant(publicKey)
        : await findActiveTenantByPublicKey(pool, publicKey);
      if (!tenant) return notFound();
      switch (match[3]) {
        case "qa":
          return publicCacheJson(
            await qaAndAi.listPublishedQa(tenant.id, productId, {
              limit: Number(url.searchParams.get("limit") ?? 50),
              offset: Number(url.searchParams.get("offset") ?? 0),
            }),
            productId,
          );
        case "attributes":
          return publicCacheJson(
            await qaAndAi.getProductAttributeSummary(tenant.id, productId),
            productId,
          );
        case "summary-ai": {
          if (!allowsCapability(await deps.getEntitlements?.(tenant.id), "qaAndAi")) {
            return notFound();
          }
          const summary = await qaAndAi.getProductAiSummary(tenant.id, productId);
          return summary ? publicCacheJson(summary, productId) : notFound();
        }
        case "fit-evidence": {
          if (!allowsCapability(await deps.getEntitlements?.(tenant.id), "qaAndAi"))
            return notFound();
          const { variant, language } = fitQuery(url.searchParams);
          const result = await qaAndAi.getFitEvidence(
            tenant.id,
            productId,
            variant,
            "public",
            language,
          );
          const linked = (window: typeof result.current) => ({
            ...window,
            citations: window.citations.map((c) => ({
              ...c,
              href: `/v1/${publicKey}/reviews/${c.reviewId}`,
            })),
          });
          return jsonResponse(200, {
            ...result,
            current: linked(result.current),
            previous: linked(result.previous),
          });
        }
        case "topics": {
          if (!allowsCapability(await deps.getEntitlements?.(tenant.id), "qaAndAi")) {
            return notFound();
          }
          return publicCacheJson(
            { topics: await qaAndAi.getProductTopics(tenant.id, productId) },
            productId,
          );
        }
        default:
          return notFound();
      }
    } catch (error) {
      return reviewErrorResponse(error);
    }
  };
}

export function createAdminQaAndAiHandler(deps: AdminQaAndAiHandlerDeps) {
  const { qaAndAi, summarizeProvider, draftProvider } = deps;
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const pathname = trimTrailingSlashes(url.pathname);

    const qaImport = /^\/v1\/admin\/qa\/imports\/yotpo\/(preview|apply)$/.exec(pathname);
    if (request.method === "POST" && qaImport) {
      try {
        const auth = await deps.authenticate(request);
        if (!auth) return jsonResponse(401, { error: "unauthorized" });
        requireLead(auth.actor);
        requireCapability(await deps.getEntitlements?.(auth.tenantId), "qaAndAi");
        const body = await readJsonBody(request);
        const apply = qaImport[1] === "apply";
        if (!body || Object.keys(body).some((k) => k !== "batch" && !(apply && k === "planHash")))
          throw new ReviewError("invalid_command");
        const hash = body.planHash;
        if (apply && (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)))
          throw new ReviewError("invalid_command");
        return jsonResponse(
          200,
          await qaAndAi.importYotpoQa(
            auth.tenantId,
            auth.actor,
            body.batch,
            apply && typeof hash === "string"
              ? { mode: "apply", planHash: hash }
              : { mode: "preview" },
          ),
        );
      } catch (error) {
        return reviewErrorResponse(error);
      }
    }

    if (request.method === "GET" && pathname === "/v1/admin/qa/questions") {
      try {
        const auth = await deps.authenticate(request);
        if (!auth) return jsonResponse(401, { error: "unauthorized" });
        if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
        const stateParam = url.searchParams.get("state") ?? "pending";
        if (
          stateParam !== "pending" &&
          stateParam !== "published" &&
          stateParam !== "hidden" &&
          stateParam !== "all"
        ) {
          throw new ReviewError("invalid_command");
        }
        const productIdParam = url.searchParams.get("productId") ?? undefined;
        const limitParam = url.searchParams.get("limit");
        const offsetParam = url.searchParams.get("offset");
        return jsonResponse(
          200,
          await qaAndAi.listAdminQuestions(
            auth.tenantId,
            {
              state: stateParam,
              ...(productIdParam !== undefined ? { productId: productIdParam } : {}),
              limit: limitParam === null ? 50 : Number(limitParam),
              offset: offsetParam === null ? 0 : Number(offsetParam),
            },
            auth.actor,
          ),
        );
      } catch (error) {
        return reviewErrorResponse(error);
      }
    }

    if (request.method === "POST" && pathname === "/v1/admin/ai/summary") {
      // Slash-safe form for ids such as Shopify GIDs: `{ productId, force? }` in the body.
      try {
        const auth = await deps.authenticate(request);
        if (!auth) return jsonResponse(401, { error: "unauthorized" });
        const { tenantId, actor } = auth;
        if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
        if (!summarizeProvider) return notFound();
        requireCapability(await deps.getEntitlements?.(tenantId), "qaAndAi");
        const body = await readJsonBody(request);
        const productId = body?.productId;
        if (typeof productId !== "string" || !productId || productId.includes("\0")) {
          throw new ReviewError("invalid_command", { field: "productId" });
        }
        if (body?.force !== undefined && typeof body.force !== "boolean") {
          throw new ReviewError("invalid_command", { field: "force" });
        }
        return jsonResponse(
          200,
          await qaAndAi.generateProductSummary(tenantId, productId, summarizeProvider, actor, {
            force: body?.force === true,
          }),
        );
      } catch (error) {
        return reviewErrorResponse(error);
      }
    }

    const answerMatch = /^\/v1\/admin\/qa\/answers\/([^/]+)$/.exec(pathname);
    if (answerMatch) {
      if (request.method !== "PATCH") return notFound();
      const answerId = decodePathSegment(answerMatch[1] ?? "");
      if (!answerId || !isUuid(answerId)) return notFound();
      try {
        const auth = await deps.authenticate(request);
        if (!auth) return jsonResponse(401, { error: "unauthorized" });
        const { tenantId, actor } = auth;
        if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
        requireCapability(await deps.getEntitlements?.(tenantId), "qaAndAi");
        const input = await readJsonBody(request);
        if (!input) throw new ReviewError("invalid_command");
        if (Object.keys(input).some((key) => key !== "body" && key !== "state")) {
          throw new ReviewError("unknown_field");
        }
        if (
          (input.body !== undefined && typeof input.body !== "string") ||
          (input.state !== undefined && input.state !== "published" && input.state !== "hidden")
        ) {
          throw new ReviewError("invalid_command");
        }
        return jsonResponse(
          200,
          await qaAndAi.updateAnswer(
            tenantId,
            answerId,
            {
              ...(input.body !== undefined ? { body: input.body } : {}),
              ...(input.state !== undefined ? { state: input.state } : {}),
            },
            actor,
          ),
        );
      } catch (error) {
        return reviewErrorResponse(error);
      }
    }

    const match =
      /^\/v1\/admin\/(qa\/questions|reviews|ai\/products|ai\/reviews)\/([^/]+)\/([^/]+)$/.exec(
        pathname,
      );
    if (!match) return notFound();
    const id = decodePathSegment(match[2] ?? "");
    if (!id || id.includes("\0") || (match[1] !== "ai/products" && !isUuid(id))) return notFound();

    try {
      const auth = await deps.authenticate(request);
      if (!auth) return jsonResponse(401, { error: "unauthorized" });
      const { tenantId, actor } = auth;
      if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
      switch (request.method + " " + match[1] + "/" + match[3]) {
        case "GET ai/products/fit-evidence": {
          requireCapability(await deps.getEntitlements?.(tenantId), "qaAndAi");
          if (!isSafeKey(id)) throw new ReviewError("invalid_command");
          const { variant, language } = fitQuery(url.searchParams);
          return jsonResponse(
            200,
            await qaAndAi.getFitEvidence(tenantId, id, variant, "merchant", language),
          );
        }
        case "POST qa/questions/moderate": {
          requireCapability(await deps.getEntitlements?.(tenantId), "qaAndAi");
          const state = (await readJsonBody(request))?.state;
          if (state !== "published" && state !== "hidden") throw new ReviewError("invalid_command");
          return jsonResponse(200, await qaAndAi.moderateQuestion(tenantId, id, state, actor));
        }
        case "POST qa/questions/answers": {
          requireCapability(await deps.getEntitlements?.(tenantId), "qaAndAi");
          const { text, input } = await readAuthoredText(request);
          if (
            (input.authorKind !== undefined && input.authorKind !== "merchant") ||
            (input.leadOverride !== undefined && typeof input.leadOverride !== "boolean")
          ) {
            throw new ReviewError("invalid_command");
          }
          return jsonResponse(
            201,
            await qaAndAi.answerQuestion(
              tenantId,
              id,
              {
                ...text,
                authorKind: "merchant",
                leadOverride: input.leadOverride === true,
              },
              actor,
            ),
          );
        }
        case "PUT reviews/attributes": {
          const input = await readJsonBody(request);
          if (!Array.isArray(input?.attributes)) throw new ReviewError("invalid_command");
          return jsonResponse(
            200,
            await qaAndAi.setReviewAttributes(tenantId, id, input.attributes),
          );
        }
        case "POST ai/products/summary": {
          if (!summarizeProvider) return notFound();
          requireCapability(await deps.getEntitlements?.(tenantId), "qaAndAi");
          const force = request.body ? (await readJsonBody(request))?.force : undefined;
          if (force !== undefined && typeof force !== "boolean")
            throw new ReviewError("invalid_command", { field: "force" });
          return jsonResponse(
            200,
            await qaAndAi.generateProductSummary(tenantId, id, summarizeProvider, actor, {
              force: force === true,
            }),
          );
        }
        case "POST ai/reviews/draft-reply": {
          if (!draftProvider) return notFound();
          requireCapability(await deps.getEntitlements?.(tenantId), "qaAndAi");
          const input = request.body ? await readJsonBody(request) : {};
          if (!input || Object.keys(input).some((key) => key !== "expectedSource"))
            throw new ReviewError("invalid_command");
          const expectedSource =
            "expectedSource" in input ? parseReplySource(input.expectedSource) : undefined;
          return jsonResponse(
            200,
            await qaAndAi.draftReplyForReview(tenantId, id, draftProvider, actor, expectedSource),
          );
        }
        case "POST ai/reviews/translate": {
          if (!deps.translations) return notFound();
          requireCapability(await deps.getEntitlements?.(tenantId), "qaAndAi");
          const targetLang = localeFromTag((await readJsonBody(request))?.targetLang);
          if (!targetLang) throw new ReviewError("invalid_command", { field: "targetLang" });
          let outcome: TranslationOutcome;
          try {
            outcome = await deps.translations.translateReview(tenantId, id, targetLang, actor);
          } catch (error) {
            if (!isTranslationBusy(error)) throw error;
            const busy = jsonResponse(503, { error: "ai_unavailable" });
            busy.headers.set("retry-after", String(TRANSLATION_BUSY_RETRY_AFTER_SEC));
            return busy;
          }
          if (outcome.status === "same_language") {
            return jsonResponse(200, {
              reviewId: id,
              targetLang,
              status: "same_language",
              sourceLang: outcome.sourceLang,
            });
          }
          const t = outcome.translation;
          return jsonResponse(200, {
            reviewId: id,
            targetLang,
            status: "translated",
            cached: outcome.cached,
            translation: {
              revision: t.revision,
              isTranslated: true,
              translatedFrom: t.sourceLang,
              translatedTo: t.targetLang,
              title: t.title,
              body: t.body,
              provider: t.provider,
              createdAt: t.createdAt.toISOString(),
            },
          });
        }
        default:
          return notFound();
      }
    } catch (error) {
      return reviewErrorResponse(error);
    }
  };
}

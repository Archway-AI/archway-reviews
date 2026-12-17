import type pg from "pg";
import { ReviewError } from "../domain/errors.ts";
import { isUuid } from "../domain/uuid.ts";
import type { DraftProvider, QaAndAiService, SummarizeProvider } from "../service/qa-and-ai.ts";
import { findTenantByPublicKey } from "../store/tenants.ts";
import {
  decodePathSegment,
  jsonResponse,
  readJsonBody,
  reviewErrorResponse,
} from "./admin-moderation.ts";
import type { AdminAuthContext } from "./admin-profile.ts";

interface PublicQaAndAiHandlerDeps {
  readonly pool: pg.Pool;
  readonly qaAndAi: QaAndAiService;
}

interface AdminQaAndAiHandlerDeps {
  readonly qaAndAi: QaAndAiService;
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
  readonly summarizeProvider?: SummarizeProvider;
  readonly draftProvider?: DraftProvider;
}

const notFound = () => jsonResponse(404, { error: "not_found" });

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

export function createPublicQaAndAiHandler({ pool, qaAndAi }: PublicQaAndAiHandlerDeps) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const match =
      /^\/v1\/public\/([^/]+)\/products\/([^/]+)\/(questions|qa|attributes|summary-ai)\/?$/.exec(
        url.pathname,
      );
    if (!match || request.method !== (match[3] === "questions" ? "POST" : "GET")) return notFound();
    const publicKey = decodePathSegment(match[1] ?? "");
    const productId = decodePathSegment(match[2] ?? "");
    if (!publicKey || !productId || publicKey.includes("\0") || productId.includes("\0"))
      return notFound();

    try {
      const tenant = await findTenantByPublicKey(pool, publicKey);
      if (!tenant) return notFound();
      switch (match[3]) {
        case "questions": {
          const { text, input } = await readAuthoredText(request);
          if (input.email !== undefined && typeof input.email !== "string")
            throw new ReviewError("invalid_command");
          return jsonResponse(
            201,
            await qaAndAi.submitQuestion(tenant.id, {
              productId,
              ...text,
              ...(input.email !== undefined ? { email: input.email } : {}),
            }),
          );
        }
        case "qa":
          return jsonResponse(
            200,
            await qaAndAi.listPublishedQa(tenant.id, productId, {
              limit: Number(url.searchParams.get("limit") ?? 50),
              offset: Number(url.searchParams.get("offset") ?? 0),
            }),
          );
        case "attributes":
          return jsonResponse(200, await qaAndAi.getProductAttributeSummary(tenant.id, productId));
        case "summary-ai": {
          const summary = await qaAndAi.getProductAiSummary(tenant.id, productId);
          return summary ? jsonResponse(200, summary) : notFound();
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
    const match =
      /^\/v1\/admin\/(qa\/questions|reviews|ai\/products|ai\/reviews)\/([^/]+)\/([^/]+)\/?$/.exec(
        new URL(request.url).pathname,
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
        case "POST qa/questions/moderate": {
          const state = (await readJsonBody(request))?.state;
          if (state !== "published" && state !== "hidden") throw new ReviewError("invalid_command");
          return jsonResponse(200, await qaAndAi.moderateQuestion(tenantId, id, state, actor));
        }
        case "POST qa/questions/answers": {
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
        case "POST ai/products/summary":
          if (!summarizeProvider) return notFound();
          return jsonResponse(
            200,
            await qaAndAi.generateProductSummary(tenantId, id, summarizeProvider),
          );
        case "POST ai/reviews/draft-reply":
          if (!draftProvider) return notFound();
          return jsonResponse(
            200,
            await qaAndAi.draftReplyForReview(tenantId, id, draftProvider, actor),
          );
        default:
          return notFound();
      }
    } catch (error) {
      return reviewErrorResponse(error);
    }
  };
}

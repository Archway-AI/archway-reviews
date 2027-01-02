import { isLead } from "../domain/actor.ts";
import { APP_VERSION } from "../domain/app-version.ts";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  getReviewsConfigJsonSchema,
  isPlainObject,
  parseExpectedRevisionValue,
  parseIdempotencyKeyValue,
  parsePlanHashValue,
} from "../domain/config-v1.ts";
import { ReviewError } from "../domain/errors.ts";
import { ConfigV1Error, type ReviewsConfigService } from "../service/config-v1.ts";
import type { AdminAuthContext } from "./admin-profile.ts";
import type { McpToolDefinition } from "./mcp.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";

export interface ConfigV1HttpHandlerDeps {
  readonly configV1?: ReviewsConfigService;
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
  readonly listMcpTools: () => readonly McpToolDefinition[];
}

const VALIDATE_WRAPPER_KEYS = new Set(["config", "overlay"]);
const DIFF_WRAPPER_KEYS = new Set(["config", "overlay", "prune"]);
const APPLY_WRAPPER_KEYS = new Set([
  "config",
  "overlay",
  "dry_run",
  "prune",
  "authorize_destructive",
  "expected_revision",
  "plan_hash",
  "idempotency_key",
]);

const BASE_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders: Readonly<Record<string, string>> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, ...extraHeaders },
  });
}

function errorResponse(status: number, code: string, message: string, details?: unknown): Response {
  return jsonResponse(status, {
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
    },
  });
}

function findUnknownOuterKey(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): string | null {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return key;
  }
  return null;
}

async function readJsonObject(
  request: Request,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch (error) {
    if (error instanceof Error && error.name === "PayloadTooLargeError") throw error;
    return {
      ok: false,
      response: errorResponse(400, "INVALID_JSON", "Request body must be valid JSON"),
    };
  }
  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      response: errorResponse(400, "INVALID_BODY", "Request body must be a JSON object"),
    };
  }
  return { ok: true, value: parsed };
}

export function buildMcpManifestDocument(
  tools: readonly McpToolDefinition[],
  options: { readonly configV1Enabled?: boolean } = {},
) {
  const configV1Enabled = options.configV1Enabled !== false;
  return {
    schema: "archway.mcp.v1" as const,
    server: {
      name: "archway-reviews" as const,
      version: APP_VERSION,
      ...(configV1Enabled ? { configSchema: REVIEWS_CONFIG_SCHEMA_ID } : {}),
    },
    endpoints: configV1Enabled
      ? {
          mcp: "/v1/mcp",
          configSchema: "/v1/config/schema.json",
          configExport: "/v1/config/export",
          configValidate: "/v1/config/validate",
          configDiff: "/v1/config/diff",
          configApply: "/v1/config/apply",
        }
      : {
          mcp: "/v1/mcp",
        },
    resources: configV1Enabled
      ? [
          {
            uri: "archway://reviews/config/schema",
            name: "Archway Reviews Config v1 JSON Schema",
            mimeType: "application/schema+json",
          },
        ]
      : [],
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      readOnly: tool.readOnly,
      approvalRequired: !tool.readOnly,
      personOnly: tool.personOnly,
      inputSchema: tool.inputSchema ?? { type: "object", additionalProperties: true },
    })),
  };
}

export function createConfigV1HttpHandler(
  deps: ConfigV1HttpHandlerDeps,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);
    const path = trimTrailingSlashes(url.pathname);

    if (request.method === "GET" && path === "/v1/config/schema.json") {
      return jsonResponse(200, getReviewsConfigJsonSchema(), {
        "cache-control": "public, max-age=300",
      });
    }

    if (request.method === "GET" && path === "/mcp/manifest") {
      return jsonResponse(
        200,
        buildMcpManifestDocument(deps.listMcpTools(), {
          configV1Enabled: Boolean(deps.configV1),
        }),
      );
    }

    if (!deps.configV1) {
      return errorResponse(503, "SERVICE_UNAVAILABLE", "Config v1 service is not configured");
    }

    const auth = await deps.authenticate(request);
    if (!auth) return errorResponse(401, "UNAUTHORIZED", "Authentication required");

    try {
      if (request.method === "GET" && path === "/v1/config/export") {
        const exported = await deps.configV1.exportConfigV1(auth.tenantId, auth.actor);
        return jsonResponse(200, exported, {
          etag: `"${exported.revision}"`,
          "x-archway-config-sha256": exported.content_sha256,
        });
      }

      if (request.method === "POST" && path === "/v1/config/validate") {
        const body = await readJsonObject(request);
        if (!body.ok) return body.response;
        const isWrapper = Object.hasOwn(body.value, "config");
        if (isWrapper) {
          const unknownKey = findUnknownOuterKey(body.value, VALIDATE_WRAPPER_KEYS);
          if (unknownKey) {
            return errorResponse(
              400,
              "UNKNOWN_KEY",
              `Unknown request body key "${unknownKey}" is not allowed`,
            );
          }
        }
        const payload = isWrapper ? body.value.config : body.value;
        let overlay: Record<string, unknown> | null = null;
        if (isWrapper && body.value.overlay !== undefined && body.value.overlay !== null) {
          if (!isPlainObject(body.value.overlay)) {
            return errorResponse(400, "INVALID_OVERLAY", "overlay must be a JSON object");
          }
          overlay = body.value.overlay;
        }
        const checked = deps.configV1.validateConfigV1(payload, { overlay });
        return jsonResponse(200, checked);
      }

      if (request.method === "POST" && path === "/v1/config/diff") {
        const body = await readJsonObject(request);
        if (!body.ok) return body.response;
        const isWrapper = Object.hasOwn(body.value, "config");
        if (isWrapper) {
          const unknownKey = findUnknownOuterKey(body.value, DIFF_WRAPPER_KEYS);
          if (unknownKey) {
            return errorResponse(
              400,
              "UNKNOWN_KEY",
              `Unknown request body key "${unknownKey}" is not allowed`,
            );
          }
          if (body.value.prune !== undefined && typeof body.value.prune !== "boolean") {
            return errorResponse(400, "INVALID_ARGUMENT", "prune must be a boolean");
          }
        }
        const payload = isWrapper ? body.value.config : body.value;
        let overlay: Record<string, unknown> | null = null;
        if (isWrapper && body.value.overlay !== undefined && body.value.overlay !== null) {
          if (!isPlainObject(body.value.overlay)) {
            return errorResponse(400, "INVALID_OVERLAY", "overlay must be a JSON object");
          }
          overlay = body.value.overlay;
        }
        const prune = isWrapper && body.value.prune === true;
        const plan = await deps.configV1.diffConfigV1(auth.tenantId, payload, {
          overlay,
          prune,
          actor: auth.actor,
        });
        return jsonResponse(200, plan);
      }

      if (request.method === "POST" && path === "/v1/config/apply") {
        const body = await readJsonObject(request);
        if (!body.ok) return body.response;
        const isWrapper = Object.hasOwn(body.value, "config");
        if (isWrapper) {
          const unknownKey = findUnknownOuterKey(body.value, APPLY_WRAPPER_KEYS);
          if (unknownKey) {
            return errorResponse(
              400,
              "UNKNOWN_KEY",
              `Unknown request body key "${unknownKey}" is not allowed`,
            );
          }
          if (body.value.dry_run !== undefined && typeof body.value.dry_run !== "boolean") {
            return errorResponse(400, "INVALID_ARGUMENT", "dry_run must be a boolean");
          }
          if (body.value.prune !== undefined && typeof body.value.prune !== "boolean") {
            return errorResponse(400, "INVALID_ARGUMENT", "prune must be a boolean");
          }
          if (
            body.value.authorize_destructive !== undefined &&
            typeof body.value.authorize_destructive !== "boolean"
          ) {
            return errorResponse(
              400,
              "INVALID_ARGUMENT",
              "authorize_destructive must be a boolean",
            );
          }
        }
        const payload = isWrapper ? body.value.config : body.value;
        let overlay: Record<string, unknown> | null = null;
        if (isWrapper && body.value.overlay !== undefined && body.value.overlay !== null) {
          if (!isPlainObject(body.value.overlay)) {
            return errorResponse(400, "INVALID_OVERLAY", "overlay must be a JSON object");
          }
          overlay = body.value.overlay;
        }
        const dryRun = isWrapper ? body.value.dry_run !== false : true;
        const prune = isWrapper && body.value.prune === true;
        const authorizeDestructive = isWrapper && body.value.authorize_destructive === true;

        // Parse & cross-check If-Match header vs body.expected_revision (fail closed on blank/malformed/conflict)
        const ifMatchHeader = request.headers.get("if-match");
        let parsedHeaderRevision: string | undefined;
        if (ifMatchHeader !== null) {
          const check = parseExpectedRevisionValue(ifMatchHeader);
          if (!check.ok) {
            return errorResponse(400, "INVALID_PRECONDITION", check.message);
          }
          parsedHeaderRevision = check.value;
        }
        let parsedBodyRevision: string | undefined;
        if (
          isWrapper &&
          Object.hasOwn(body.value, "expected_revision") &&
          body.value.expected_revision !== undefined
        ) {
          const check = parseExpectedRevisionValue(body.value.expected_revision);
          if (!check.ok) {
            return errorResponse(400, "INVALID_PRECONDITION", check.message);
          }
          parsedBodyRevision = check.value;
        }
        if (
          parsedHeaderRevision !== undefined &&
          parsedBodyRevision !== undefined &&
          parsedHeaderRevision !== parsedBodyRevision
        ) {
          return errorResponse(
            400,
            "CONFLICTING_PRECONDITION",
            "If-Match header does not match body expected_revision",
          );
        }
        const expectedRevision = parsedHeaderRevision ?? parsedBodyRevision;

        // Parse body.plan_hash (fail closed on blank/malformed)
        let planHash: string | undefined;
        if (
          isWrapper &&
          Object.hasOwn(body.value, "plan_hash") &&
          body.value.plan_hash !== undefined
        ) {
          const check = parsePlanHashValue(body.value.plan_hash);
          if (!check.ok) {
            return errorResponse(400, "INVALID_PRECONDITION", check.message);
          }
          planHash = check.value;
        }

        // Parse & cross-check Idempotency-Key header vs body.idempotency_key
        const idempotencyHeader = request.headers.get("idempotency-key");
        let parsedHeaderIdem: string | undefined;
        if (idempotencyHeader !== null) {
          const check = parseIdempotencyKeyValue(idempotencyHeader);
          if (!check.ok) {
            return errorResponse(400, "INVALID_PRECONDITION", check.message);
          }
          parsedHeaderIdem = check.value;
        }
        let parsedBodyIdem: string | undefined;
        if (
          isWrapper &&
          Object.hasOwn(body.value, "idempotency_key") &&
          body.value.idempotency_key !== undefined
        ) {
          const check = parseIdempotencyKeyValue(body.value.idempotency_key);
          if (!check.ok) {
            return errorResponse(400, "INVALID_PRECONDITION", check.message);
          }
          parsedBodyIdem = check.value;
        }
        if (
          parsedHeaderIdem !== undefined &&
          parsedBodyIdem !== undefined &&
          parsedHeaderIdem !== parsedBodyIdem
        ) {
          return errorResponse(
            400,
            "CONFLICTING_PRECONDITION",
            "Idempotency-Key header does not match body idempotency_key",
          );
        }
        const idempotencyKey = parsedHeaderIdem ?? parsedBodyIdem;

        const canApplyDestructive =
          auth.canApplyDestructive !== undefined
            ? isLead(auth.actor) && auth.canApplyDestructive === true
            : isLead(auth.actor);
        const receipt = await deps.configV1.applyConfigV1(auth.tenantId, auth.actor, payload, {
          overlay,
          dryRun,
          prune,
          authorizeDestructive,
          canApplyDestructive,
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          ...(planHash !== undefined ? { planHash } : {}),
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        });
        return jsonResponse(200, receipt, {
          etag: `"${receipt.revision}"`,
          "x-archway-config-sha256": receipt.content_sha256,
        });
      }

      return errorResponse(404, "NOT_FOUND", `Route not found: ${request.method} ${path}`);
    } catch (error) {
      if (error instanceof ConfigV1Error) {
        return errorResponse(error.status, error.code, error.message, error.detail);
      }
      // The server answers an over-limit body with 413.
      if (error instanceof Error && error.name === "PayloadTooLargeError") throw error;
      if (error instanceof ReviewError && error.code === "plan_upgrade_required") {
        return jsonResponse(402, {
          error: error.code,
          ...(isPlainObject(error.detail) ? error.detail : {}),
        });
      }
      return errorResponse(500, "INTERNAL_ERROR", "Internal error");
    }
  };
}

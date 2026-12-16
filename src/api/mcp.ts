import type { Actor } from "../domain/actor.ts";
import { ReviewError } from "../domain/errors.ts";
import { isRecord } from "../domain/policy.ts";
import type { CheckoutCroService } from "../service/checkout-cro.ts";
import { isSyndicationChannel } from "../domain/syndication-feed.ts";
import type { ImportService } from "../service/importers.ts";
import type { ProductGroupService } from "../service/product-groups.ts";
import type { ReplyService } from "../service/replies.ts";
import type { RequestService } from "../service/requests.ts";
import type { ReviewCore } from "../service/review-core.ts";
import type { SyndicationFeedService } from "../service/syndication-feed.ts";
import { IMPORT_FORMATS, isImportFormat, runImport } from "./admin-moderation.ts";
import type { AdminAuthContext } from "./admin-profile.ts";

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly personOnly: boolean;
}

export const REVIEWS_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "reviews_moderation_queue",
    description: "List pending reviews and revisions (strictly rating-blind, FTC 16 CFR 465).",
    readOnly: true,
    personOnly: false,
  },
  {
    name: "reviews_moderation_item",
    description: "Inspect one pending review item (strictly rating-blind).",
    readOnly: true,
    personOnly: false,
  },
  {
    name: "reviews_moderation_decide",
    description:
      "Record a person moderation decision (publish/reject/unpublish/revert/change_reason).",
    readOnly: false,
    personOnly: true,
  },
  {
    name: "reviews_reply_post",
    description: "Post a public, private-emailed, or internal reply after FTC 465.7(a) lint.",
    readOnly: false,
    personOnly: true,
  },
  {
    name: "reviews_profile_export",
    description: "Export canonical reviews-profile.json (zero secrets/PII).",
    readOnly: true,
    personOnly: false,
  },
  {
    name: "reviews_profile_diff",
    description: "Dry-run diff/plan of a proposed reviews-profile.json without mutating state.",
    readOnly: true,
    personOnly: false,
  },
  {
    name: "reviews_profile_apply",
    description:
      "Apply an approved reviews-profile.json plan with expectedVersion + planHash concurrency.",
    readOnly: false,
    personOnly: true,
  },
  {
    name: "reviews_cro_experiments_list",
    description: "List configured Checkout CRO experiments.",
    readOnly: true,
    personOnly: false,
  },
  {
    name: "reviews_cro_experiment_report",
    description:
      "Compute Checkout Completion Rate, RPS, AOV lift, z-test p-value, and Bayesian win probability.",
    readOnly: true,
    personOnly: false,
  },
  {
    name: "reviews_requests_health",
    description: "Read the review request health card (counts by state and exit reason).",
    readOnly: true,
    personOnly: false,
  },
  {
    name: "reviews_import_csv",
    description:
      "Run an idempotent import: { format, payload } for judgeme, okendo, trustpilot, powerreviews_csv, powerreviews_xml, yotpo (legacy { source, csv } still accepted).",
    readOnly: false,
    personOnly: true,
  },
  {
    name: "reviews_import_batch",
    description: "Alias of reviews_import_csv for non-CSV formats such as powerreviews_xml.",
    readOnly: false,
    personOnly: true,
  },
  {
    name: "reviews_product_groups_list",
    description: "List SKU-family, bundle, regional and sister-store product review groups.",
    readOnly: true,
    personOnly: false,
  },
  {
    name: "reviews_product_group_upsert",
    description: "Create or update a product review group { groupKey, scope, title, members? }.",
    readOnly: false,
    personOnly: true,
  },
  {
    name: "reviews_product_group_rollup",
    description:
      "Deduplicated rating rollup for a product across its groups and cross-store shares (all 1-5 stars count).",
    readOnly: true,
    personOnly: false,
  },
  {
    name: "reviews_syndication_token_rotate",
    description:
      "Rotate the feed path token for google_v2_4, meta_commerce, tiktok_shop or retail_syndication.",
    readOnly: false,
    personOnly: true,
  },
] as const;

const PRODUCT_GROUP_TOOLS: ReadonlySet<string> = new Set([
  "reviews_product_groups_list",
  "reviews_product_group_upsert",
  "reviews_product_group_rollup",
]);

export interface ReviewsMcpServerDeps {
  readonly core: ReviewCore;
  readonly cro: CheckoutCroService;
  readonly requests: Pick<RequestService, "healthCard">;
  readonly replies: ReplyService;
  readonly importer: ImportService;
  readonly productGroups?: ProductGroupService;
  readonly syndicationFeed?: SyndicationFeedService;
}

export interface ReviewsMcpServer {
  listTools(): readonly McpToolDefinition[];
  callTool(
    auth: { readonly tenantId: string; readonly actor: Actor },
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown>;
}

/**
 * Governed MCP server for `archway-reviews`.
 * Every tool routes through the EXACT same service and Config-as-Code write path as UI/API/CLI,
 * preserves FTC 16 CFR 465 rating-blindness on moderation reads & writes, and enforces person-only
 * approvals on mutations.
 */
export function createReviewsMcpServer(deps: ReviewsMcpServerDeps): ReviewsMcpServer {
  const productGroups = (): ProductGroupService => {
    if (!deps.productGroups) throw new ReviewError("not_found", { tool: "product_groups" });
    return deps.productGroups;
  };

  return {
    listTools: () =>
      REVIEWS_MCP_TOOLS.filter(
        (tool) =>
          (deps.productGroups || !PRODUCT_GROUP_TOOLS.has(tool.name)) &&
          (deps.syndicationFeed || tool.name !== "reviews_syndication_token_rotate"),
      ),

    async callTool(auth, toolName, args) {
      switch (toolName) {
        case "reviews_moderation_queue":
          return deps.core.moderationQueue(auth.tenantId);

        case "reviews_moderation_item": {
          if (typeof args.reviewId !== "string") {
            throw new ReviewError("invalid_command", { field: "reviewId" });
          }
          return deps.core.moderationItem(auth.tenantId, args.reviewId);
        }

        case "reviews_moderation_decide": {
          if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          if (typeof args.reviewId !== "string" || typeof args.commandId !== "string") {
            throw new ReviewError("invalid_command", { field: "reviewId|commandId" });
          }
          return deps.core.decide(
            auth.tenantId,
            args.reviewId,
            args.command,
            auth.actor,
            args.commandId,
          );
        }

        case "reviews_reply_post": {
          if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          if (
            typeof args.reviewId !== "string" ||
            typeof args.body !== "string" ||
            typeof args.shownOnSite !== "boolean" ||
            typeof args.emailed !== "boolean"
          ) {
            throw new ReviewError("invalid_command", { field: "reply" });
          }
          return deps.replies.postReply(
            auth.tenantId,
            args.reviewId,
            {
              body: args.body,
              shownOnSite: args.shownOnSite,
              emailed: args.emailed,
              ...(typeof args.recipientEmail === "string"
                ? { recipientEmail: args.recipientEmail }
                : {}),
              ...(typeof args.leadOverride === "boolean"
                ? { leadOverride: args.leadOverride }
                : {}),
            },
            auth.actor,
          );
        }

        case "reviews_profile_export":
          return deps.core.exportProfile(auth.tenantId);

        case "reviews_profile_diff":
          return deps.core.planProfile(auth.tenantId, args.proposal);

        case "reviews_profile_apply": {
          if (typeof args.expectedVersion !== "number" || typeof args.planHash !== "string") {
            throw new ReviewError("profile_invalid", {
              issues: ["expectedVersion and planHash are required"],
            });
          }
          return deps.core.applyProfile(
            auth.tenantId,
            args.proposal,
            {
              tenantId: auth.tenantId,
              baseVersion: args.expectedVersion,
              planHash: args.planHash,
            },
            auth.actor,
          );
        }

        case "reviews_cro_experiments_list":
          return deps.cro.listExperiments(auth.tenantId);

        case "reviews_cro_experiment_report": {
          if (typeof args.experimentId !== "string") {
            throw new ReviewError("invalid_command", { field: "experimentId" });
          }
          return deps.cro.experimentLiftReport(auth.tenantId, args.experimentId);
        }

        case "reviews_requests_health":
          return deps.requests.healthCard(auth.tenantId);

        case "reviews_import_csv":
        case "reviews_import_batch": {
          if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          const format = args.format ?? args.source;
          const payload = args.payload ?? args.csv;
          if (!isImportFormat(format)) {
            throw new ReviewError("invalid_command", { field: "format", formats: IMPORT_FORMATS });
          }
          if (typeof payload !== "string") {
            throw new ReviewError("invalid_command", { field: "payload" });
          }
          return runImport(deps.importer, auth.tenantId, format, payload);
        }

        case "reviews_product_groups_list":
          return productGroups().listGroups(auth.tenantId);

        case "reviews_product_group_upsert": {
          const groups = productGroups();
          if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          const { members, ...group } = args;
          const saved = await groups.upsertGroup(auth.tenantId, group);
          return members === undefined
            ? saved
            : groups.addMembers(auth.tenantId, saved.groupKey, members);
        }

        case "reviews_product_group_rollup": {
          if (typeof args.productId !== "string") {
            throw new ReviewError("invalid_command", { field: "productId" });
          }
          return productGroups().rollup(auth.tenantId, args.productId);
        }

        case "reviews_syndication_token_rotate": {
          if (!deps.syndicationFeed) throw new ReviewError("not_found", { tool: toolName });
          if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");
          if (typeof args.channel !== "string" || !isSyndicationChannel(args.channel)) {
            throw new ReviewError("invalid_command", { field: "channel" });
          }
          return deps.syndicationFeed.rotateChannelToken(auth.tenantId, args.channel);
        }

        default:
          throw new ReviewError("not_found", { tool: toolName });
      }
    },
  };
}

const HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: HEADERS });
}

export const MCP_PROTOCOL_VERSION = "2025-03-26";
const MCP_SERVER_INFO = { name: "archway-reviews", version: "0.1.0" } as const;

type JsonRpcId = string | number | null;

const JSONRPC_INVALID_REQUEST = -32600;
const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_INVALID_PARAMS = -32602;
const JSONRPC_INTERNAL_ERROR = -32603;
const JSONRPC_SERVER_ERROR = -32000;
const JSONRPC_FORBIDDEN = -32001;

function jsonRpcResult(id: JsonRpcId, result: unknown): Response {
  return respond(200, { jsonrpc: "2.0", id, result });
}

function jsonRpcError(id: JsonRpcId, code: number, message: string, data?: unknown): Response {
  return respond(200, {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  });
}

function reviewErrorCode(error: ReviewError): number {
  if (error.code === "actor_not_allowed") return JSONRPC_FORBIDDEN;
  if (
    error.code === "invalid_command" ||
    error.code === "invalid_content" ||
    error.code === "profile_invalid"
  ) {
    return JSONRPC_INVALID_PARAMS;
  }
  return JSONRPC_SERVER_ERROR;
}

function isJsonRpcRequest(
  body: Record<string, unknown>,
): body is Record<string, unknown> & { jsonrpc: "2.0"; method: string } {
  return body.jsonrpc === "2.0" && typeof body.method === "string";
}

/** Standard MCP (JSON-RPC 2.0 over Streamable HTTP, single-message POST) dispatch. */
async function handleJsonRpc(
  mcp: ReviewsMcpServer,
  auth: AdminAuthContext,
  body: Record<string, unknown> & { jsonrpc: "2.0"; method: string },
): Promise<Response> {
  const hasId = "id" in body;
  const rawId = body.id;
  if (
    hasId &&
    rawId !== null &&
    typeof rawId !== "string" &&
    !(typeof rawId === "number" && Number.isFinite(rawId))
  ) {
    return jsonRpcError(null, JSONRPC_INVALID_REQUEST, "Invalid Request");
  }
  const id: JsonRpcId = hasId ? (rawId as JsonRpcId) : null;
  const params = isRecord(body.params) ? body.params : {};

  // Notifications carry no id and get no JSON-RPC response body.
  if (!hasId || body.method.startsWith("notifications/")) {
    return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
  }

  switch (body.method) {
    case "initialize":
      return jsonRpcResult(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: MCP_SERVER_INFO,
      });

    case "ping":
      return jsonRpcResult(id, {});

    case "tools/list":
      return jsonRpcResult(id, {
        tools: mcp.listTools().map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: { type: "object", additionalProperties: true },
          annotations: { readOnlyHint: tool.readOnly, destructiveHint: !tool.readOnly },
        })),
      });

    case "tools/call": {
      if (typeof params.name !== "string") {
        return jsonRpcError(id, JSONRPC_INVALID_PARAMS, "params.name is required");
      }
      const tool = mcp.listTools().find((t) => t.name === params.name);
      if (!tool) return jsonRpcError(id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${params.name}`);
      // Person-only approvals: agents and rules may read and draft, never approve or mutate.
      if (tool.personOnly && auth.actor.kind !== "person") {
        return jsonRpcError(id, JSONRPC_FORBIDDEN, "actor_not_allowed");
      }
      const args = isRecord(params.arguments) ? params.arguments : {};
      try {
        // Same callTool path as the legacy endpoint, so moderation reads stay rating-blind.
        const result = await mcp.callTool(auth, tool.name, args);
        return jsonRpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(result ?? null) }],
          structuredContent: result,
        });
      } catch (error) {
        if (error instanceof ReviewError) {
          return jsonRpcError(id, reviewErrorCode(error), error.code, { detail: error.detail });
        }
        return jsonRpcError(id, JSONRPC_INTERNAL_ERROR, "internal_error");
      }
    }

    default:
      return jsonRpcError(id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${body.method}`);
  }
}

export function createMcpHttpHandler(deps: {
  readonly mcp: ReviewsMcpServer;
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
}): (request: Request) => Promise<Response> {
  return async (request) => {
    const auth = await deps.authenticate(request);
    if (!auth) return respond(401, { error: "unauthorized" });

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");

    if (request.method === "GET" && path === "/v1/mcp/tools") {
      return respond(200, { tools: deps.mcp.listTools() });
    }
    if (request.method !== "POST" || path !== "/v1/mcp") {
      return respond(404, { error: "not_found" });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return respond(400, { error: "invalid_json" });
    }
    if (isRecord(body) && isJsonRpcRequest(body)) {
      return handleJsonRpc(deps.mcp, auth, body);
    }
    if (isRecord(body) && body.jsonrpc === "2.0") {
      return jsonRpcError(null, JSONRPC_INVALID_REQUEST, "Invalid Request");
    }
    if (!isRecord(body) || typeof body.tool !== "string") {
      return respond(400, { error: "invalid_command" });
    }
    const args = isRecord(body.arguments) ? body.arguments : {};

    try {
      const result = await deps.mcp.callTool(auth, body.tool, args);
      return respond(200, { ok: true, result });
    } catch (error) {
      if (error instanceof ReviewError) {
        const status =
          error.code === "actor_not_allowed"
            ? 403
            : error.code === "not_found"
              ? 404
              : error.code === "stale_revision" || error.code === "command_conflict"
                ? 409
                : 400;
        return respond(status, { ok: false, error: error.code, detail: error.detail });
      }
      return respond(500, { ok: false, error: "internal_error" });
    }
  };
}

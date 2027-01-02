// POST /v1/shopify/flow/actions/:handle, the runtime URL of the Flow actions declared in
// extensions/flow-action-*. Flow signs the raw body with the app client secret
// (`x-shopify-hmac-sha256`, base64 HMAC-SHA256). Nothing reads the database before that check.
import { createHmac, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { trimTrailingSlashes } from "../domain/base-url.ts";
import type { Clock } from "../domain/deadline.ts";
import { isRecord } from "../domain/policy.ts";
import { withTenantTransaction } from "../store/db.ts";
import {
  claimFlowActionRun,
  finishFlowActionRun,
  releaseFlowActionRun,
  type FlowActionHandle,
} from "../store/ecosystem-integrations.ts";
import {
  FLOW_ACTION_HANDLES,
  type ShopifyFlowActionService,
} from "../service/shopify-flow-actions.ts";

export interface ShopifyFlowActionsHandlerDeps {
  /** The Shopify app client secret that signs Flow requests. Never logged. */
  readonly clientSecret: string;
  /** The tenant of an installed, active shop, or null. */
  readonly resolveTenant: (shopDomain: string) => Promise<string | null>;
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly actions: ShopifyFlowActionService;
}

export const FLOW_ACTIONS_PATH_PREFIX = "/v1/shopify/flow/actions/";
export const FLOW_HMAC_HEADER = "x-shopify-hmac-sha256";
const MAX_BODY_BYTES = 64 * 1024;
const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

const HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

const respond = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: HEADERS });

export function signFlowBody(clientSecret: string, rawBody: Uint8Array | string): string {
  return createHmac("sha256", clientSecret).update(rawBody).digest("base64");
}

function signatureValid(clientSecret: string, rawBody: Uint8Array, header: string | null) {
  if (!header) return false;
  const given = Buffer.from(header.trim(), "utf8");
  const expected = Buffer.from(signFlowBody(clientSecret, rawBody), "utf8");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Reads at most `MAX_BODY_BYTES`; null means the body is larger. */
async function readBoundedBody(request: Request): Promise<Uint8Array | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > MAX_BODY_BYTES) return null;
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

function isHandle(value: string): value is FlowActionHandle {
  return (FLOW_ACTION_HANDLES as readonly string[]).includes(value);
}

interface ParsedFlowRequest {
  readonly shopDomain: string;
  readonly actionRunId: string;
  readonly properties: Record<string, unknown>;
}

function parseFlowRequest(rawBody: Uint8Array, handle: FlowActionHandle): ParsedFlowRequest | null {
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
  } catch {
    return null;
  }
  if (!isRecord(body)) return null;
  const shopDomain =
    typeof body.shopify_domain === "string" ? body.shopify_domain.toLowerCase() : "";
  const actionRunId = body.action_run_id;
  if (!SHOP_DOMAIN.test(shopDomain)) return null;
  if (typeof actionRunId !== "string" || actionRunId.length < 1 || actionRunId.length > 200) {
    return null;
  }
  if (body.handle !== undefined && body.handle !== handle) return null;
  if (!isRecord(body.properties)) return null;
  return { shopDomain, actionRunId, properties: body.properties };
}

export function createShopifyFlowActionsHandler(
  deps: ShopifyFlowActionsHandlerDeps,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const path = trimTrailingSlashes(new URL(request.url).pathname);
    const handle = path.startsWith(FLOW_ACTIONS_PATH_PREFIX)
      ? path.slice(FLOW_ACTIONS_PATH_PREFIX.length)
      : "";
    if (request.method !== "POST" || !isHandle(handle)) return respond(404, { error: "not_found" });

    const rawBody = await readBoundedBody(request);
    if (!rawBody) return respond(413, { error: "payload_too_large" });
    if (!signatureValid(deps.clientSecret, rawBody, request.headers.get(FLOW_HMAC_HEADER))) {
      return respond(401, { error: "invalid_signature" });
    }
    const parsed = parseFlowRequest(rawBody, handle);
    if (!parsed) return respond(400, { error: "invalid_request" });

    const tenantId = await deps.resolveTenant(parsed.shopDomain);
    if (!tenantId) return respond(404, { error: "shop_not_installed" });

    const claim = await withTenantTransaction(deps.pool, tenantId, (db) =>
      claimFlowActionRun(db, tenantId, parsed.actionRunId, handle, deps.clock.now()),
    );
    if (claim.kind === "tenant_inactive") return respond(404, { error: "shop_not_installed" });
    if (claim.kind === "replay") {
      const replay = claim.run;
      if (replay.handle !== handle) return respond(409, { error: "action_run_id_conflict" });
      // Still running: a 5xx makes Flow retry later instead of recording a success that may
      // never happen.
      if (replay.status === "running") {
        return new Response(JSON.stringify({ error: "action_in_progress" }), {
          status: 503,
          headers: { ...HEADERS, "retry-after": "30" },
        });
      }
      return respond(replay.status === "rejected" ? 422 : 200, {
        status: replay.status,
        ...replay.result,
      });
    }

    // A claim that outlives `FLOW_ACTION_RUN_STALE_MS` may be reclaimed by Flow's retry. Finish
    // and release are fenced on `claimedAt`, so this run can then never overwrite or drop that one.
    const { claimedAt } = claim;
    try {
      const outcome = await deps.actions.run(tenantId, handle, parsed.properties);
      await withTenantTransaction(deps.pool, tenantId, (db) =>
        finishFlowActionRun(
          db,
          tenantId,
          parsed.actionRunId,
          claimedAt,
          outcome.status,
          outcome.result,
        ),
      );
      return respond(outcome.status === "rejected" ? 422 : 200, {
        status: outcome.status,
        ...outcome.result,
      });
    } catch {
      // Drop the claim so Flow's retry runs the action again instead of replaying a non-result.
      await withTenantTransaction(deps.pool, tenantId, (db) =>
        releaseFlowActionRun(db, tenantId, parsed.actionRunId, claimedAt),
      ).catch(() => {});
      return respond(500, { error: "internal_error" });
    }
  };
}

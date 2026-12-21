import {
  COMMERCE_MAX_PROVIDER_RESPONSE_BYTES,
  parseCommerceCheckoutRenderRequest,
  toCommerceProviderBlock,
  verifyCheckoutBlockSignature,
} from "../domain/checkout-cro.ts";
import { requireCapability, type GetEntitlements } from "../domain/billing.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { isRecord } from "../domain/policy.ts";
import type { CheckoutCroService } from "../service/checkout-cro.ts";
import { reviewErrorResponse } from "./admin-moderation.ts";
import type { AdminAuthContext } from "./admin-profile.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";

export interface CheckoutBlockTenantBinding {
  readonly tenantId: string;
  readonly signingSecret: string;
}

export interface CheckoutBlocksHandlerDeps {
  readonly cro: CheckoutCroService;
  readonly resolveTenant: (request: Request) => Promise<CheckoutBlockTenantBinding | null>;
  readonly clock?: Clock;
  /** Accept body-only signatures only when the timestamp header is absent. */
  readonly allowLegacyUnsignedTimestamp?: boolean;
  /** Maximum clock skew in seconds. Default 300. */
  readonly timestampToleranceSec?: number;
}

const MAX_BODY_BYTES = 262_144; // 256 KiB cap for checkout render requests
const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

/**
 * Signed `CHECKOUTBLOCKS1` App Block Provider endpoint:
 *   POST /v1/checkout-blocks/render
 *
 * Verifies Commerce's `X-Archway-Signature` (`v1=<hex>`) over timestamp, dot, and raw body bytes
 * in constant time, enforces a freshness window, and returns strictly typed
 * declarative checkout blocks within Commerce's `<= 800ms` fail-open budget.
 */
export function createCheckoutBlocksHandler(
  deps: CheckoutBlocksHandlerDeps,
): (request: Request) => Promise<Response> {
  const toleranceSec = deps.timestampToleranceSec ?? 300;

  return async (request) => {
    const url = new URL(request.url);
    const path = trimTrailingSlashes(url.pathname);
    if (request.method !== "POST" || path !== "/v1/checkout-blocks/render") {
      return respond(404, { error: "not_found" });
    }

    const tsHeader = request.headers.get("x-archway-timestamp");
    if (tsHeader === null && !deps.allowLegacyUnsignedTimestamp)
      return respond(401, { error: "invalid_timestamp" });
    if (tsHeader !== null) {
      if (!/^\d{1,15}$/.test(tsHeader)) return respond(401, { error: "invalid_timestamp" });
      const nowSec = Math.floor((deps.clock?.now().getTime() ?? Date.now()) / 1000);
      if (Math.abs(nowSec - Number(tsHeader)) > toleranceSec) {
        return respond(401, { error: "timestamp_out_of_window" });
      }
    }
    const sig = request.headers.get("x-archway-signature");
    if (!sig || !/^v1=[0-9a-fA-F]{64}$/.test(sig)) {
      return respond(401, { error: "invalid_signature" });
    }

    const binding = await deps.resolveTenant(request);
    if (!binding) return respond(401, { error: "unauthorized" });

    const reader = request.body?.getReader();
    if (!reader) return respond(400, { error: "invalid_body" });
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BODY_BYTES) {
          void reader.cancel().catch(() => {});
          return respond(413, { error: "payload_too_large" });
        }
        if (value.byteLength) chunks.push(value);
      }
    } catch {
      return respond(400, { error: "invalid_body" });
    } finally {
      reader.releaseLock();
    }
    if (!size) return respond(400, { error: "invalid_body" });
    const rawBytes = Buffer.concat(chunks, size);
    if (
      !verifyCheckoutBlockSignature(rawBytes, sig, binding.signingSecret, tsHeader ?? undefined)
    ) {
      return respond(401, { error: "invalid_signature" });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBytes));
    } catch {
      return respond(400, { error: "invalid_json" });
    }

    try {
      const rendered = await deps.cro.renderBlocks(binding.tenantId, parsed);
      return respond(200, rendered);
    } catch (error) {
      if (error instanceof ReviewError) {
        if (error.code === "not_found") return respond(404, { error: "not_found" });
        return respond(400, { error: error.code, detail: error.detail });
      }
      return respond(500, { error: "internal_error" });
    }
  };
}

export interface CommerceCheckoutBlocksHandlerDeps {
  readonly cro: CheckoutCroService;
  readonly resolveTenant: (request: Request) => Promise<CheckoutBlockTenantBinding | null>;
  /** When configured, verifies HMAC before hitting Postgres via `resolveTenant`. */
  readonly signingSecret?: string;
  readonly clock?: Clock;
  /** Maximum clock skew in seconds. Default 300. */
  readonly timestampToleranceSec?: number;
}

/**
 * Thin `CHECKOUTBLOCKS1B-v1` adapter for `archway-commerce`'s `readProviderResult()`:
 *   POST /v1/checkout-blocks/commerce-render
 *
 * - Resolves tenant + installed-app secret via `X-Archway-Client-Id` & `X-Archway-Org-Id`
 * - Enforces replay-protected `X-Archway-Timestamp` (<= 300s) + `X-Archway-Signature` (`v1=<hex>` over `<ts>.<body>`)
 * - Adapts Commerce's decimal `subtotal` and nullable `countryCode`
 * - Returns HTTP 200 with a SINGLE top-level content block (<= 16 KiB, zero placement fields),
 *   or HTTP 204 when no block applies to the requested slot.
 */
export function createCommerceCheckoutBlocksHandler(
  deps: CommerceCheckoutBlocksHandlerDeps,
): (request: Request) => Promise<Response> {
  const toleranceSec = deps.timestampToleranceSec ?? 300;

  return async (request) => {
    const url = new URL(request.url);
    const path = trimTrailingSlashes(url.pathname);
    if (request.method !== "POST" || path !== "/v1/checkout-blocks/commerce-render") {
      return respond(404, { error: "not_found" });
    }

    const headerClientId = request.headers.get("x-archway-client-id")?.trim();
    const headerOrgId = request.headers.get("x-archway-org-id")?.trim();
    if (!headerClientId || !headerOrgId) {
      return respond(401, { error: "unauthorized" });
    }

    const tsHeader = request.headers.get("x-archway-timestamp");
    if (tsHeader === null || !/^\d{1,15}$/.test(tsHeader)) {
      return respond(401, { error: "invalid_timestamp" });
    }
    const nowSec = Math.floor((deps.clock?.now().getTime() ?? Date.now()) / 1000);
    if (Math.abs(nowSec - Number(tsHeader)) > toleranceSec) {
      return respond(401, { error: "timestamp_out_of_window" });
    }
    const sig = request.headers.get("x-archway-signature");
    if (!sig || !/^v1=[0-9a-fA-F]{64}$/.test(sig)) {
      return respond(401, { error: "invalid_signature" });
    }

    const reader = request.body?.getReader();
    if (!reader) return respond(400, { error: "invalid_body" });
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BODY_BYTES) {
          void reader.cancel().catch(() => {});
          return respond(413, { error: "payload_too_large" });
        }
        if (value.byteLength) chunks.push(value);
      }
    } catch {
      return respond(400, { error: "invalid_body" });
    } finally {
      reader.releaseLock();
    }
    if (!size) return respond(400, { error: "invalid_body" });

    const rawBytes = Buffer.concat(chunks, size);
    if (deps.signingSecret !== undefined) {
      if (!verifyCheckoutBlockSignature(rawBytes, sig, deps.signingSecret, tsHeader)) {
        return respond(401, { error: "invalid_signature" });
      }
    }

    const binding = await deps.resolveTenant(request);
    if (!binding) return respond(401, { error: "unauthorized" });

    if (
      deps.signingSecret === undefined &&
      !verifyCheckoutBlockSignature(rawBytes, sig, binding.signingSecret, tsHeader)
    ) {
      return respond(401, { error: "invalid_signature" });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBytes));
    } catch {
      return respond(400, { error: "invalid_json" });
    }
    if (!isRecord(parsed)) return respond(400, { error: "invalid_json" });

    // Bind the signed payload to the exact tenant & app headers so a signed body cannot be
    // replayed across tenants even under a shared Commerce client secret.
    if (
      typeof parsed.orgId !== "string" ||
      parsed.orgId.trim().toLowerCase() !== headerOrgId.toLowerCase()
    ) {
      return respond(401, { error: "unauthorized" });
    }
    if (typeof parsed.clientId !== "string" || parsed.clientId.trim() !== headerClientId) {
      return respond(401, { error: "unauthorized" });
    }

    try {
      const normalized = parseCommerceCheckoutRenderRequest(parsed);
      const rendered = await deps.cro.renderBlocks(binding.tenantId, normalized);
      const singleBlock = toCommerceProviderBlock(rendered.blocks);
      if (!singleBlock) {
        return new Response(null, {
          status: 204,
          headers: {
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
        });
      }
      const serialized = JSON.stringify(singleBlock);
      if (Buffer.byteLength(serialized, "utf8") > COMMERCE_MAX_PROVIDER_RESPONSE_BYTES) {
        return respond(500, { error: "provider_response_too_large" });
      }
      return new Response(serialized, { status: 200, headers: JSON_HEADERS });
    } catch (error) {
      if (error instanceof ReviewError) {
        if (error.code === "not_found") return respond(404, { error: "not_found" });
        return respond(400, { error: error.code, detail: error.detail });
      }
      return respond(500, { error: "internal_error" });
    }
  };
}

/**
 * Admin HTTP endpoints for Checkout CRO Experiments & Lift Reporting:
 *   GET  /v1/admin/experiments
 *   GET  /v1/admin/experiments/:experimentId/report
 *   POST /v1/admin/experiments/rollup
 */
export function createAdminExperimentsHandler(deps: {
  readonly cro: CheckoutCroService;
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
  readonly getEntitlements?: GetEntitlements;
}): (request: Request) => Promise<Response> {
  return async (request) => {
    const auth = await deps.authenticate(request);
    if (!auth) return respond(401, { error: "unauthorized" });

    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);

    try {
      if (
        request.method === "GET" &&
        parts.length === 3 &&
        parts[0] === "v1" &&
        parts[1] === "admin" &&
        parts[2] === "experiments"
      ) {
        const experiments = await deps.cro.listExperiments(auth.tenantId);
        return respond(200, { experiments });
      }
      if (
        request.method === "GET" &&
        parts.length === 5 &&
        parts[0] === "v1" &&
        parts[1] === "admin" &&
        parts[2] === "experiments" &&
        parts[4] === "report"
      ) {
        let experimentId: string;
        try {
          experimentId = decodeURIComponent(parts[3] ?? "");
        } catch {
          return respond(404, { error: "not_found" });
        }
        const report = await deps.cro.experimentLiftReport(auth.tenantId, experimentId);
        return respond(200, report);
      }
      if (
        request.method === "POST" &&
        parts.length === 4 &&
        parts[0] === "v1" &&
        parts[1] === "admin" &&
        parts[2] === "experiments" &&
        parts[3] === "rollup"
      ) {
        if (auth.actor.kind !== "person") return respond(403, { error: "actor_not_allowed" });
        requireCapability(await deps.getEntitlements?.(auth.tenantId), "checkoutCro");
        const result = await deps.cro.refreshDailyRollups(auth.tenantId);
        return respond(200, result);
      }
      return respond(404, { error: "not_found" });
    } catch (error) {
      return reviewErrorResponse(error);
    }
  };
}

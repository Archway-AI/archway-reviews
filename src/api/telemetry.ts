import { parseTelemetryBatch, type TelemetryBatch } from "../domain/attribution.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import type { AttributionService } from "../service/attribution.ts";
import { decodePathSegment, jsonResponse, reviewErrorResponse } from "./admin-moderation.ts";
import type { AdminAuthContext } from "./admin-profile.ts";
import { isPublicKeySyntax } from "./path.ts";
import {
  clientIpFromRequest,
  keyedRateLimiter,
  publicWriteIpLimiter,
  type SharedRateLimit,
} from "./rate-limit.ts";

/** A beacon batch is at most 20 small events. */
export const MAX_TELEMETRY_BODY_BYTES = 8 * 1024;
const TELEMETRY_PATH = /^\/v1\/([^/]+)\/telemetry$/;
const SUMMARY_PATH = "/v1/admin/attribution/summary";
const DEFAULT_SUMMARY_DAYS = 30;

export interface PublicTelemetryHandlerDeps {
  readonly attribution: Pick<AttributionService, "recordEngagement">;
  /** The active tenant for a storefront public key, else null. */
  readonly tenantForKey: (publicKey: string) => Promise<string | null>;
  readonly clock: Clock;
  /** Beacon posts per client IP per 60 s, counted first. Default 120. 0 disables. */
  readonly ipRateLimitPerMinute?: number;
  /**
   * Beacon posts per tenant per 60 s, counted after the key resolves, so many IPs cannot flood one
   * tenant's storage. Over it the batch is dropped with a 204. Default 3000. 0 disables.
   */
  readonly tenantRateLimitPerMinute?: number;
  readonly sharedRateLimit?: SharedRateLimit;
}

export interface AdminAttributionHandlerDeps {
  readonly attribution: Pick<AttributionService, "summary">;
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
}

function noContent(): Response {
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

function isBeaconContentType(header: string | null): boolean {
  const type = header?.split(";")[0]?.trim().toLowerCase();
  return type === "application/json" || type === "text/plain";
}

/** The body as text, or null when it is larger than `maxBytes` or not UTF-8. */
async function readCappedText(request: Request, maxBytes: number): Promise<string | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
  } catch {
    return null;
  }
}

function parseBatch(text: string): TelemetryBatch | null {
  try {
    return parseTelemetryBatch(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * `POST /v1/:publicKey/telemetry`, the storefront reviews widget beacon. It takes
 * `application/json` or `text/plain`, because `navigator.sendBeacon` sends a string as
 * `text/plain` and so skips the CORS preflight. The IP limit is counted before the body is read
 * or the database is touched.
 *
 * The beacon fails open: once a batch is valid and the key is known, a storage failure still
 * answers 204 and the batch is dropped. Telemetry never makes the widget retry or show an error.
 */
export function createPublicTelemetryHandler(
  deps: PublicTelemetryHandlerDeps,
): (request: Request) => Promise<Response> {
  const allowIp = publicWriteIpLimiter(
    "public-telemetry-ip",
    deps.ipRateLimitPerMinute ?? 120,
    deps.sharedRateLimit,
    () => deps.clock.now().getTime(),
  );

  // A sliding-window counter: three numbers per tenant, not one timestamp per beacon.
  const allowTenant = keyedRateLimiter(
    "public-telemetry-tenant",
    deps.tenantRateLimitPerMinute ?? 3000,
    deps.sharedRateLimit,
    () => deps.clock.now().getTime(),
  );

  return async (request) => {
    const match = TELEMETRY_PATH.exec(trimTrailingSlashes(new URL(request.url).pathname));
    if (!match || request.method !== "POST") return jsonResponse(404, { error: "not_found" });
    try {
      if (allowIp && !(await allowIp(clientIpFromRequest(request)))) {
        return jsonResponse(429, { error: "rate_limited" });
      }
    } catch {
      return noContent();
    }
    const publicKey = decodePathSegment(match[1] ?? "");
    if (publicKey === null || !isPublicKeySyntax(publicKey)) {
      return jsonResponse(404, { error: "not_found" });
    }
    if (!isBeaconContentType(request.headers.get("content-type"))) {
      return jsonResponse(415, { error: "unsupported_media_type" });
    }
    const text = await readCappedText(request, MAX_TELEMETRY_BODY_BYTES);
    if (text === null) return jsonResponse(413, { error: "payload_too_large" });
    const batch = parseBatch(text);
    if (!batch) return jsonResponse(400, { error: "invalid_command" });
    try {
      const tenantId = await deps.tenantForKey(publicKey);
      if (!tenantId) return jsonResponse(404, { error: "not_found" });
      // Over the tenant budget the batch is dropped, never refused: the storefront sees no error.
      if (allowTenant && !(await allowTenant(tenantId)).allowed) return noContent();
      await deps.attribution.recordEngagement(tenantId, batch, deps.clock.now());
    } catch {
      // Fail open: analytics must never break the storefront.
    }
    return noContent();
  };
}

function parseDaysParam(value: string | null): number {
  if (value === null) return DEFAULT_SUMMARY_DAYS;
  if (!/^\d{1,3}$/.test(value)) throw new ReviewError("invalid_command", { field: "days" });
  return Number(value);
}

/**
 * `GET /v1/admin/attribution/summary?days=30`: review-influenced revenue for the authenticated
 * tenant. Any authenticated actor may read it.
 */
export function createAdminAttributionHandler(
  deps: AdminAttributionHandlerDeps,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);
    if (request.method !== "GET" || trimTrailingSlashes(url.pathname) !== SUMMARY_PATH) {
      return jsonResponse(404, { error: "not_found" });
    }
    const auth = await deps.authenticate(request);
    if (!auth) return jsonResponse(401, { error: "unauthorized" });
    try {
      const days = parseDaysParam(url.searchParams.get("days"));
      return jsonResponse(200, await deps.attribution.summary(auth.tenantId, days));
    } catch (error) {
      return reviewErrorResponse(error);
    }
  };
}

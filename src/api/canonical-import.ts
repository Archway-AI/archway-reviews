import { isLead } from "../domain/actor.ts";
import {
  MAX_CANONICAL_NDJSON_BYTES,
  MAX_CANONICAL_RECORDS_PER_BATCH,
  parseCanonicalNdjson,
  type CanonicalRawInputItem,
} from "../domain/canonical-migration.ts";
import { ReviewError } from "../domain/errors.ts";
import { isRecord } from "../domain/policy.ts";
import type { CanonicalImportService } from "../service/canonical-import.ts";
import { jsonResponse, reviewErrorResponse } from "./admin-moderation.ts";
import type { AdminAuthContext } from "./admin-profile.ts";

export interface CanonicalImportHandlerDeps {
  readonly canonicalImporter: CanonicalImportService;
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
  readonly maxBytes?: number;
  readonly maxRecords?: number;
}

class BodyLimitExceededError extends Error {
  override readonly name = "BodyLimitExceededError";
  constructor() {
    super("payload_too_large");
  }
}

function parseMediaType(header: string | null): string | null {
  if (!header) return null;
  const media = header.split(";")[0]?.trim().toLowerCase() ?? "";
  return media || null;
}

function parseDryRunParam(url: URL): boolean | null {
  const all = url.searchParams.getAll("dryRun");
  if (all.length === 0) return false;
  if (all.length > 1) return null;
  const value = all[0];
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  return null;
}

async function readBoundedUtf8Body(request: Request, maxBytes: number): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    if (!/^\d+$/.test(declared) || Number(declared) > maxBytes) {
      throw new BodyLimitExceededError();
    }
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new BodyLimitExceededError();
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof Error && error.name === "PayloadTooLargeError") {
      throw new BodyLimitExceededError();
    }
    throw error;
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(combined);
  } catch {
    throw new ReviewError("invalid_command", { expected: "valid UTF-8 payload" });
  }
}

/**
 * HTTP handler for `POST /v1/import/canonical-ndjson`.
 * - Lead-only admin authentication matching `POST /v1/admin/imports`.
 * - Accepts `application/x-ndjson` (raw NDJSON lines) or `application/json` (`{ records: [...] }`).
 * - Supports `?dryRun=1` / `?dryRun=true` (zero DB mutations and zero external side effects).
 */
export function createCanonicalImportHandler(
  deps: CanonicalImportHandlerDeps,
): (request: Request) => Promise<Response> {
  const maxBytes = deps.maxBytes ?? MAX_CANONICAL_NDJSON_BYTES;
  const maxRecords = deps.maxRecords ?? MAX_CANONICAL_RECORDS_PER_BATCH;

  return async (request) => {
    const auth = await deps.authenticate(request);
    if (!auth) return jsonResponse(401, { error: "unauthorized" });

    if (request.method !== "POST") {
      return new Response(JSON.stringify({ error: "method_not_allowed" }), {
        status: 405,
        headers: {
          allow: "POST",
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }

    try {
      const isConsoleS2s = auth.actor.kind === "agent" && auth.actor.id.startsWith("console-s2s:");
      if (!isLead(auth.actor) && !isConsoleS2s) {
        throw new ReviewError("actor_not_allowed");
      }

      const url = new URL(request.url);
      const dryRun = parseDryRunParam(url);
      if (dryRun === null) {
        throw new ReviewError("invalid_command", { expected: "dryRun=1|true|0|false" });
      }

      const mediaType = parseMediaType(request.headers.get("content-type"));
      const isNdjson = mediaType === "application/x-ndjson" || mediaType === "application/ndjson";
      const isJson = mediaType === "application/json";
      if (!isNdjson && !isJson) {
        return jsonResponse(415, {
          error: "unsupported_media_type",
          expected: ["application/x-ndjson", "application/json"],
        });
      }

      const rawText = await readBoundedUtf8Body(request, maxBytes);
      let items: readonly CanonicalRawInputItem[];

      if (isNdjson) {
        const parsed = parseCanonicalNdjson(rawText, { maxRecords });
        if (!parsed.ok) {
          return jsonResponse(413, {
            error: "batch_limit_exceeded",
            detail: { maxRecords: parsed.maxRecords },
          });
        }
        items = parsed.items;
      } else {
        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse(rawText);
        } catch {
          throw new ReviewError("invalid_command", { expected: "{ records: [...] }" });
        }
        if (!isRecord(parsedBody) || !Array.isArray(parsedBody.records)) {
          throw new ReviewError("invalid_command", { expected: "{ records: [...] }" });
        }
        if (parsedBody.records.length > maxRecords) {
          return jsonResponse(413, {
            error: "batch_limit_exceeded",
            detail: { maxRecords },
          });
        }
        items = parsedBody.records.map((value, index) => ({
          index,
          ok: true as const,
          value,
        }));
      }

      const summary = await deps.canonicalImporter.importCanonicalItems(auth.tenantId, {
        items,
        dryRun,
      });
      return jsonResponse(200, summary);
    } catch (error) {
      if (error instanceof BodyLimitExceededError) {
        return jsonResponse(413, { error: "payload_too_large" });
      }
      return reviewErrorResponse(error);
    }
  };
}

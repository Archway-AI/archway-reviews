import type pg from "pg";
import { trimTrailingSlashes } from "../domain/base-url.ts";
import { isSafeKey } from "../domain/content.ts";
import { ReviewError } from "../domain/errors.ts";
import { QrCapacityError, renderQrSvg } from "../domain/qr.ts";
import {
  isStorefrontPath,
  QR_TITLE,
  qrFilename,
  qrRedirectUrl,
  qrTargetUrl,
  storefrontRoot,
  type QrSubject,
} from "../domain/qr-link.ts";
import { withTenantTransaction } from "../store/db.ts";
import { activeProfileRevision } from "../store/profiles.ts";
import { tenantInstall } from "../store/setup-status.ts";
import { decodePathSegment, jsonResponse, reviewErrorResponse } from "./admin-moderation.ts";
import type { AdminAuthContext } from "./admin-profile.ts";
import type { RequestRateGate } from "./rate-limit.ts";

const ADMIN_ROUTE = /^\/v1\/admin\/qr\/(?:store|products\/([^/]+))$/;
/** `GET /v1/:publicKey/qr/store` and `GET /v1/:publicKey/qr/:productId`. */
export const PUBLIC_QR_ROUTE = /^\/v1\/([^/]+)\/qr\/([^/]+)$/;

const NOT_FOUND = JSON.stringify({ error: "not_found" });

function notFound(): Response {
  return new Response(NOT_FOUND, {
    status: 404,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function badRequest(): Response {
  return new Response(JSON.stringify({ error: "invalid_path" }), {
    status: 400,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

export interface PublicQrHandlerDeps {
  readonly pool: pg.Pool;
  readonly resolveActiveTenant: (publicKey: string) => Promise<{ readonly id: string } | undefined>;
  /** Refuses a client IP over the shared public read limit, before any database read. */
  readonly limitPublicRead?: RequestRateGate;
}

/** Redirects a scanned code to the storefront's review block. The response has no body. */
export function createPublicQrHandler(deps: PublicQrHandlerDeps) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== "GET") return notFound();
    const url = new URL(request.url);
    const match = PUBLIC_QR_ROUTE.exec(trimTrailingSlashes(url.pathname));
    if (!match) return notFound();
    const limited = await deps.limitPublicRead?.(request);
    if (limited) return limited;
    const publicKey = decodePathSegment(match[1] ?? "");
    const subject = decodePathSegment(match[2] ?? "");
    if (!publicKey || !subject || (subject !== "store" && !isSafeKey(subject))) return notFound();
    // A code the admin API issues carries a valid `p` only on a product link. Anything else is a
    // hand-made link, so refuse it rather than redirect to the storefront root.
    const storefrontPath = url.searchParams.get("p");
    if (storefrontPath !== null && (subject === "store" || !isStorefrontPath(storefrontPath))) {
      return badRequest();
    }
    const tenant = await deps.resolveActiveTenant(publicKey);
    if (!tenant) return notFound();
    const revision = await withTenantTransaction(deps.pool, tenant.id, (db) =>
      activeProfileRevision(db, tenant.id),
    );
    const root = revision ? storefrontRoot(revision.profile.host) : null;
    if (!root) return notFound();
    return new Response(null, {
      status: 302,
      headers: {
        location: qrRedirectUrl(root, url.searchParams),
        "cache-control": "public, max-age=300",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      },
    });
  };
}

export interface AdminQrHandlerDeps {
  readonly pool: pg.Pool;
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
  readonly publicBaseUrl?: string;
}

/**
 * `GET /v1/admin/qr/store` and `GET /v1/admin/qr/products/:productId` answer
 * `{ targetUrl, svg, filename }`; `?format=svg` answers the SVG file itself. A product code takes
 * `?path=/products/<handle>`, the storefront page a scan lands on. Read only.
 */
export function createAdminQrHandler(deps: AdminQrHandlerDeps) {
  return async (request: Request): Promise<Response> => {
    try {
      const auth = await deps.authenticate(request);
      if (!auth) return jsonResponse(401, { error: "unauthorized" });
      const url = new URL(request.url);
      const match = ADMIN_ROUTE.exec(trimTrailingSlashes(url.pathname));
      if (!match) return jsonResponse(404, { error: "not_found" });
      if (request.method !== "GET") return jsonResponse(405, { error: "method_not_allowed" });
      if (auth.actor.kind !== "person") throw new ReviewError("actor_not_allowed");

      let subject: QrSubject = { kind: "store" };
      if (match[1] !== undefined) {
        const productId = decodePathSegment(match[1]);
        if (productId === null || !isSafeKey(productId)) {
          throw new ReviewError("invalid_command", { field: "productId" });
        }
        subject = { kind: "product", productId };
      }
      const storefrontPath = url.searchParams.get("path");
      if (
        storefrontPath !== null &&
        (subject.kind !== "product" || !isStorefrontPath(storefrontPath))
      ) {
        throw new ReviewError("invalid_command", { field: "path" });
      }
      const format = url.searchParams.get("format");
      if (format !== null && format !== "svg") {
        throw new ReviewError("invalid_command", { field: "format" });
      }

      const { install, revision } = await withTenantTransaction(
        deps.pool,
        auth.tenantId,
        async (db) => ({
          install: await tenantInstall(db, auth.tenantId),
          revision: await activeProfileRevision(db, auth.tenantId),
        }),
      );
      if (!install) return jsonResponse(404, { error: "not_found" });
      if (!revision || !storefrontRoot(revision.profile.host)) {
        return jsonResponse(409, { error: "storefront_not_configured" });
      }

      const base = deps.publicBaseUrl ?? url.origin;
      const targetUrl = qrTargetUrl(base, install.publicKey, subject, storefrontPath);
      const svg = renderQrSvg(targetUrl, { title: QR_TITLE });
      const filename = qrFilename(subject);
      if (format === "svg") {
        return new Response(svg, {
          status: 200,
          headers: {
            "content-type": "image/svg+xml; charset=utf-8",
            "content-disposition": `attachment; filename="${filename}"`,
            "content-security-policy": "default-src 'none'; sandbox",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
        });
      }
      return jsonResponse(200, { targetUrl, svg, filename });
    } catch (error) {
      if (error instanceof QrCapacityError) return jsonResponse(422, { error: "qr_too_long" });
      return reviewErrorResponse(error);
    }
  };
}

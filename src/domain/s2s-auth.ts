import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Actor } from "./actor.ts";
import { canonicalUuid, isUuid } from "./uuid.ts";

export const ADMIN_SIGNATURE_PATTERN = /^v1=[0-9a-fA-F]{64}$/;
export const ADMIN_NONCE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
export const DEFAULT_MAX_SKEW_SECONDS = 300;
export const MAX_FUTURE_SKEW_SECONDS = 60;

interface IdentityFields {
  readonly tenantId: unknown;
  readonly actorId: unknown;
  readonly actorKind?: unknown;
  readonly role?: unknown;
}

function parseActor(id: string, actorKind: unknown, role: unknown): Actor | null {
  if (actorKind === "person")
    return role === "moderator" || role === "lead" ? { kind: "person", id, role } : null;
  if (actorKind === "agent")
    return role === "agent" || role === undefined || role === null || role === ""
      ? { kind: "agent", id }
      : null;
  return null;
}

export function parseAdminIdentity({
  tenantId,
  actorId,
  actorKind,
  role,
}: IdentityFields): { tenantId: string; actor: Actor } | null {
  if (
    typeof tenantId !== "string" ||
    !isUuid(tenantId) ||
    typeof actorId !== "string" ||
    !/^[A-Za-z0-9_|:@.+/-]{1,255}$/.test(actorId)
  )
    return null;
  const actor = parseActor(actorId, actorKind, role);
  return actor && { tenantId: canonicalUuid(tenantId), actor };
}

export function isFreshAdminTimestamp(
  timestamp: number,
  now: Date,
  maxSkewSeconds = DEFAULT_MAX_SKEW_SECONDS,
): boolean {
  const current = Math.floor(now.getTime() / 1000);
  return (
    Number.isSafeInteger(timestamp) &&
    timestamp >= 0 &&
    Number.isSafeInteger(maxSkewSeconds) &&
    maxSkewSeconds >= 0 &&
    Number.isFinite(current) &&
    current - timestamp <= maxSkewSeconds &&
    timestamp - current <= Math.min(MAX_FUTURE_SKEW_SECONDS, maxSkewSeconds)
  );
}

interface RequestFields extends IdentityFields {
  readonly secret: string;
  readonly timestamp: number;
  readonly method: string;
  readonly pathnameAndQuery: string;
  readonly rawBody: string | Uint8Array;
  readonly nonce?: string | undefined;
}

function validRequest(input: RequestFields) {
  return (
    input.secret.length > 0 &&
    Number.isSafeInteger(input.timestamp) &&
    input.timestamp >= 0 &&
    /^[a-z]+$/i.test(input.method) &&
    /^\/[^\r\n]*$/.test(input.pathnameAndQuery) &&
    (input.nonce === undefined || ADMIN_NONCE_PATTERN.test(input.nonce))
  );
}

function digest(input: RequestFields) {
  const canonical = [
    input.timestamp,
    input.method.toUpperCase(),
    input.pathnameAndQuery,
    input.tenantId,
    input.actorId,
    input.actorKind,
    input.role ?? "",
    createHash("sha256").update(input.rawBody).digest("hex"),
    ...(input.nonce === undefined ? [] : [input.nonce]),
  ].join("\n");
  return createHmac("sha256", input.secret).update(canonical).digest();
}

type SignerIdentity =
  | { readonly actorKind: "person"; readonly role: "lead" | "moderator" }
  | { readonly actorKind: "agent"; readonly role?: "agent" };

export function signAdminS2SRequest(
  input: Omit<RequestFields, "actorKind" | "role"> &
    SignerIdentity & { readonly tenantId: string; readonly actorId: string },
) {
  if (!validRequest(input) || !parseAdminIdentity(input))
    throw new Error("Invalid admin signing input");
  return "v1=" + digest(input).toString("hex");
}

export function verifyAdminS2SRequest(
  input: RequestFields & {
    readonly signature: string;
    readonly now: Date;
    readonly maxSkewSeconds?: number;
  },
) {
  const identity = parseAdminIdentity(input);
  if (
    !identity ||
    !validRequest(input) ||
    !isFreshAdminTimestamp(input.timestamp, input.now, input.maxSkewSeconds) ||
    !ADMIN_SIGNATURE_PATTERN.test(input.signature)
  )
    return null;
  return timingSafeEqual(digest(input), Buffer.from(input.signature.slice(3), "hex"))
    ? identity
    : null;
}

export interface ProtectedResourceConfig {
  readonly resourceUrl: string;
  readonly authorizationServers: readonly string[];
  readonly scopesSupported: readonly string[];
}

export function buildProtectedResourceMetadata(config: ProtectedResourceConfig) {
  return {
    resource: config.resourceUrl,
    authorization_servers: config.authorizationServers,
    bearer_methods_supported: ["header"],
    scopes_supported: config.scopesSupported,
  };
}

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Actor } from "./actor.ts";
import { canonicalUuid, isUuid } from "./uuid.ts";

interface IdentityFields {
  readonly tenantId: unknown;
  readonly actorId: unknown;
  readonly actorKind?: unknown;
  readonly role: unknown;
}

export function parseAdminIdentity({
  tenantId,
  actorId,
  actorKind = "person",
  role,
}: IdentityFields): { tenantId: string; actor: Actor } | null {
  if (
    typeof tenantId !== "string" ||
    !isUuid(tenantId) ||
    typeof actorId !== "string" ||
    !/^[A-Za-z0-9_|:@.+/-]{1,255}$/.test(actorId) ||
    (role !== "moderator" && role !== "lead")
  )
    return null;
  const tenant = canonicalUuid(tenantId);
  if (actorKind === "person")
    return { tenantId: tenant, actor: { kind: "person", id: actorId, role } };
  if (actorKind === "agent") return { tenantId: tenant, actor: { kind: "agent", id: actorId } };
  return null;
}

interface RequestFields extends IdentityFields {
  readonly secret: string;
  readonly timestamp: number;
  readonly method: string;
  readonly pathnameAndQuery: string;
  readonly rawBody: string | Uint8Array;
}

function validRequest(input: RequestFields) {
  return (
    input.secret.length > 0 &&
    Number.isSafeInteger(input.timestamp) &&
    input.timestamp >= 0 &&
    /^[a-z]+$/i.test(input.method) &&
    /^\/[^\r\n]*$/.test(input.pathnameAndQuery)
  );
}

function digest(input: RequestFields) {
  const canonical = [
    input.timestamp,
    input.method.toUpperCase(),
    input.pathnameAndQuery,
    input.tenantId,
    input.actorId,
    input.actorKind ?? "person",
    input.role,
    createHash("sha256").update(input.rawBody).digest("hex"),
  ].join("\n");
  return createHmac("sha256", input.secret).update(canonical).digest();
}

export function signAdminS2SRequest(
  input: RequestFields & {
    readonly tenantId: string;
    readonly actorId: string;
    readonly actorKind?: "agent" | "person";
    readonly role: "lead" | "moderator";
  },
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
  const skew = input.maxSkewSeconds ?? 300;
  const now = Math.floor(input.now.getTime() / 1000);
  if (
    !identity ||
    !validRequest(input) ||
    !Number.isSafeInteger(skew) ||
    skew < 0 ||
    !Number.isFinite(now) ||
    Math.abs(now - input.timestamp) > skew ||
    !/^v1=[0-9a-fA-F]{64}$/.test(input.signature)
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

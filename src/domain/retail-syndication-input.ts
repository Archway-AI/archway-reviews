import { isRecord } from "./policy.ts";
import { err, ok, type Result } from "./result.ts";
import { validateHttpsMediaUrl } from "./ssrf.ts";
import { parseStrictIsoTimestamp } from "./strict-iso-timestamp.ts";
import { isSyndicationChannel, type SyndicationChannel } from "./syndication-feed.ts";

export const RETAIL_SYNDICATION_PARTNERS = [
  "walmart",
  "target",
  "bazaarvoice",
  "powerreviews",
  "google_seller_ratings",
  "shop_app",
] as const;
export type RetailSyndicationPartner = (typeof RETAIL_SYNDICATION_PARTNERS)[number];

export const SYNDICATION_TRANSPORTS = ["https_push", "signed_put", "sftp_manifest"] as const;
export type SyndicationTransport = (typeof SYNDICATION_TRANSPORTS)[number];

const MAX_PARTNER_ACCOUNT_ID_LENGTH = 200;
const MAX_ENDPOINT_URL_LENGTH = 2048;
const MAX_CREDENTIAL_LENGTH = 4096;
const AUTH_HEADER_NAME = /^[a-z0-9-]{1,64}$/;
const RESERVED_HEADERS = new Set([
  "host",
  "content-length",
  "content-type",
  "transfer-encoding",
  "connection",
  "user-agent",
  "x-archway-syndication-timestamp",
  "x-archway-payload-sha256",
  "x-archway-batch-key",
  "x-archway-signature",
]);

export function isRetailSyndicationPartner(value: unknown): value is RetailSyndicationPartner {
  return (
    typeof value === "string" && (RETAIL_SYNDICATION_PARTNERS as readonly string[]).includes(value)
  );
}

export function isSyndicationTransport(value: unknown): value is SyndicationTransport {
  return typeof value === "string" && (SYNDICATION_TRANSPORTS as readonly string[]).includes(value);
}

export interface SyndicationTargetInput {
  readonly partner: RetailSyndicationPartner;
  readonly channel: SyndicationChannel;
  readonly transport: SyndicationTransport;
  /**
   * HTTPS only. For `sftp_manifest` this is the HTTPS manifest handoff endpoint.
   * `null` (omitted in the request) keeps the stored URL of an existing target.
   */
  readonly endpointUrl: string | null;
  readonly authHeaderName: string;
  readonly partnerAccountId: string | null;
  /** Omit to keep the stored credential on the same origin and header. Pass `null` to clear it. */
  readonly credential: string | null | undefined;
  readonly enabled: boolean;
  /** Optimistic lock: the stored target's `updatedAt` when the editor loaded it. */
  readonly expectedUpdatedAt: Date | null;
}

export type SyndicationTargetInputError =
  | "invalid_input"
  | "invalid_partner"
  | "invalid_channel"
  | "invalid_transport"
  | "invalid_endpoint_url"
  | `endpoint_${string}`
  | "invalid_auth_header_name"
  | "invalid_partner_account_id"
  | "invalid_credential"
  | "invalid_enabled"
  | "invalid_expected_updated_at";

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

function isHeaderValueSafe(value: string): boolean {
  if (value.length === 0 || value.trim() !== value) return false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

export function validateSyndicationTargetInput(
  raw: unknown,
): Result<SyndicationTargetInput, SyndicationTargetInputError> {
  if (!isRecord(raw)) return err("invalid_input");
  if (!isRetailSyndicationPartner(raw.partner)) return err("invalid_partner");
  if (typeof raw.channel !== "string" || !isSyndicationChannel(raw.channel)) {
    return err("invalid_channel");
  }
  if (!isSyndicationTransport(raw.transport)) return err("invalid_transport");
  let endpointUrl: string | null = null;
  if (raw.endpointUrl !== undefined) {
    if (
      typeof raw.endpointUrl !== "string" ||
      raw.endpointUrl.length === 0 ||
      raw.endpointUrl.length > MAX_ENDPOINT_URL_LENGTH
    ) {
      return err("invalid_endpoint_url");
    }
    const checked = validateHttpsMediaUrl(raw.endpointUrl);
    if (!checked.ok) return err(`endpoint_${checked.reason}` as const);
    if (checked.url.hash) return err("endpoint_fragment_not_allowed");
    if (checked.url.href.length > MAX_ENDPOINT_URL_LENGTH) return err("invalid_endpoint_url");
    endpointUrl = checked.url.href;
  }

  let authHeaderName = "authorization";
  if (raw.authHeaderName !== undefined) {
    if (typeof raw.authHeaderName !== "string") return err("invalid_auth_header_name");
    authHeaderName = raw.authHeaderName.toLowerCase();
    if (!AUTH_HEADER_NAME.test(authHeaderName) || RESERVED_HEADERS.has(authHeaderName)) {
      return err("invalid_auth_header_name");
    }
  }

  let partnerAccountId: string | null = null;
  if (raw.partnerAccountId !== undefined && raw.partnerAccountId !== null) {
    if (
      typeof raw.partnerAccountId !== "string" ||
      raw.partnerAccountId.trim().length === 0 ||
      raw.partnerAccountId.length > MAX_PARTNER_ACCOUNT_ID_LENGTH ||
      hasControlChars(raw.partnerAccountId)
    ) {
      return err("invalid_partner_account_id");
    }
    partnerAccountId = raw.partnerAccountId.trim();
  }

  let credential: string | null | undefined;
  if (raw.credential === null) credential = null;
  else if (raw.credential !== undefined) {
    if (
      typeof raw.credential !== "string" ||
      raw.credential.length > MAX_CREDENTIAL_LENGTH ||
      !isHeaderValueSafe(raw.credential)
    ) {
      return err("invalid_credential");
    }
    credential = raw.credential;
  }

  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") return err("invalid_enabled");

  let expectedUpdatedAt: Date | null = null;
  if (raw.expectedUpdatedAt !== undefined) {
    expectedUpdatedAt =
      typeof raw.expectedUpdatedAt === "string"
        ? parseStrictIsoTimestamp(raw.expectedUpdatedAt)
        : null;
    if (expectedUpdatedAt === null) {
      return err("invalid_expected_updated_at");
    }
  }

  return ok({
    partner: raw.partner,
    channel: raw.channel,
    transport: raw.transport,
    endpointUrl,
    authHeaderName,
    partnerAccountId,
    credential,
    enabled: raw.enabled ?? true,
    expectedUpdatedAt,
  });
}

import { isRecord } from "./policy.ts";
import { base64ToBytes, bytesToBase64, sha256 } from "./sha256.ts";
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

export const SYNDICATION_TRANSPORTS = [
  "https_push",
  "signed_put",
  "sftp_manifest",
  "sftp_direct",
] as const;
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

/**
 * The pinned SFTP destination of an `sftp_direct` target. The host key is supplied by the
 * operator and never learned from the server (no trust on first use).
 */
export interface SftpTargetSettings {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  /** The remote directory the payload file is written into. */
  readonly remotePath: string;
  /** `SHA256:` plus the unpadded base64 digest of the host key blob (OpenSSH form). */
  readonly hostKeySha256: string;
  /** One OpenSSH public key line: `<type> <base64>`. */
  readonly hostPublicKey: string;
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
  /** Non-null exactly when `transport` is `sftp_direct`. */
  readonly sftp: SftpTargetSettings | null;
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
  | "invalid_sftp_host"
  | `sftp_host_${string}`
  | "invalid_sftp_port"
  | "invalid_sftp_username"
  | "invalid_sftp_remote_path"
  | "invalid_sftp_host_key_sha256"
  | "invalid_sftp_host_public_key"
  | "host_key_fingerprint_mismatch"
  | "sftp_private_key_required"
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

const SFTP_FIELDS = [
  "sftpHost",
  "sftpPort",
  "sftpUsername",
  "sftpRemotePath",
  "sftpHostKeySha256",
  "sftpHostPublicKey",
] as const;
const SFTP_USERNAME = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;
const SFTP_REMOTE_PATH = /^\/[A-Za-z0-9._/-]{0,255}$/;
const SFTP_FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;
export const SFTP_KEY_TYPES = [
  "ssh-ed25519",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "rsa-sha2-256",
  "rsa-sha2-512",
  "ssh-rsa",
] as const;
const MAX_SFTP_PUBLIC_KEY_LENGTH = 8192;
const MAX_SFTP_PRIVATE_KEY_LENGTH = 16 * 1024;
const PRIVATE_KEY_BLOCK =
  /^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----\n[\s\S]*\n-----END [A-Z0-9 ]*PRIVATE KEY-----\n?$/;

/** The key type a host key blob names. `rsa-sha2-*` are signature names for `ssh-rsa` keys. */
export function sftpBlobKeyType(declaredType: string): string {
  return declaredType.startsWith("rsa-sha2-") ? "ssh-rsa" : declaredType;
}

function sftpHostKeyFingerprint(blob: Uint8Array): string {
  return `SHA256:${bytesToBase64(sha256(blob)).replace(/=+$/, "")}`;
}

/** 4 for a dotted-quad literal, 6 for an IPv6 literal, 0 for anything else. */
function ipFamily(host: string): 0 | 4 | 6 {
  if (host.includes(":")) return URL.canParse(`https://[${host}]/`) ? 6 : 0;
  const octets = host.split(".");
  return octets.length === 4 && octets.every((o) => /^\d{1,3}$/.test(o) && Number(o) <= 255)
    ? 4
    : 0;
}

/** Lowercases and checks an SFTP host against the same SSRF rules as an HTTPS target host. */
export function validateSftpHost(raw: unknown): Result<string, SyndicationTargetInputError> {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 253) {
    return err("invalid_sftp_host");
  }
  const host = raw.toLowerCase();
  if (host.endsWith(".") || !/^[a-z0-9.:-]+$/.test(host)) return err("invalid_sftp_host");
  const family = ipFamily(host);
  if (host.includes(":") && family !== 6) return err("invalid_sftp_host");
  if (family === 0 && /^\d+$/.test(host.slice(host.lastIndexOf(".") + 1))) {
    return err("invalid_sftp_host");
  }
  // The same host rules as every outbound HTTPS target: no localhost, `.internal`, single-label
  // names, or private, loopback, link-local, CGNAT, ULA, multicast and unspecified addresses.
  const checked = validateHttpsMediaUrl(family === 6 ? `https://[${host}]/` : `https://${host}/`);
  if (!checked.ok) return err(`sftp_host_${checked.reason}` as const);
  const canonical = checked.url.hostname.replace(/^\[|\]$/g, "");
  if (canonical !== host) return err("invalid_sftp_host");
  return ok(host);
}

function validateSftpSettings(
  raw: Record<string, unknown>,
): Result<SftpTargetSettings, SyndicationTargetInputError> {
  const host = validateSftpHost(raw.sftpHost);
  if (!host.ok) return host;

  let port = 22;
  if (raw.sftpPort !== undefined) {
    if (
      typeof raw.sftpPort !== "number" ||
      !Number.isInteger(raw.sftpPort) ||
      raw.sftpPort < 1 ||
      raw.sftpPort > 65535
    ) {
      return err("invalid_sftp_port");
    }
    port = raw.sftpPort;
  }

  if (typeof raw.sftpUsername !== "string" || !SFTP_USERNAME.test(raw.sftpUsername)) {
    return err("invalid_sftp_username");
  }
  if (
    typeof raw.sftpRemotePath !== "string" ||
    !SFTP_REMOTE_PATH.test(raw.sftpRemotePath) ||
    raw.sftpRemotePath.includes("//") ||
    raw.sftpRemotePath.split("/").includes("..")
  ) {
    return err("invalid_sftp_remote_path");
  }
  if (typeof raw.sftpHostKeySha256 !== "string" || !SFTP_FINGERPRINT.test(raw.sftpHostKeySha256)) {
    return err("invalid_sftp_host_key_sha256");
  }

  const line = raw.sftpHostPublicKey;
  if (typeof line !== "string" || line.length > MAX_SFTP_PUBLIC_KEY_LENGTH) {
    return err("invalid_sftp_host_public_key");
  }
  const parts = line.trim().split(" ");
  const [type, b64] = parts;
  if (
    parts.length !== 2 ||
    type === undefined ||
    b64 === undefined ||
    !(SFTP_KEY_TYPES as readonly string[]).includes(type) ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)
  ) {
    return err("invalid_sftp_host_public_key");
  }
  const blob = base64ToBytes(b64);
  if (blob === null) return err("invalid_sftp_host_public_key");
  const embeddedLength =
    blob.length >= 4 ? new DataView(blob.buffer, blob.byteOffset).getUint32(0) : 0;
  const embedded =
    embeddedLength > 0 && embeddedLength <= 64 && blob.length >= 4 + embeddedLength
      ? String.fromCharCode(...blob.subarray(4, 4 + embeddedLength))
      : null;
  if (embedded !== sftpBlobKeyType(type)) return err("invalid_sftp_host_public_key");
  if (sftpHostKeyFingerprint(blob) !== raw.sftpHostKeySha256) {
    return err("host_key_fingerprint_mismatch");
  }
  return ok({
    host: host.value,
    port,
    username: raw.sftpUsername,
    remotePath: raw.sftpRemotePath,
    hostKeySha256: raw.sftpHostKeySha256,
    hostPublicKey: `${type} ${b64}`,
  });
}

function isSftpPrivateKey(value: string): boolean {
  if (value.length > MAX_SFTP_PRIVATE_KEY_LENGTH || !PRIVATE_KEY_BLOCK.test(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if ((c < 0x20 && c !== 0x0a) || c === 0x7f) return false;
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
  const isSftp = raw.transport === "sftp_direct";
  if (!isSftp && SFTP_FIELDS.some((field) => raw[field] !== undefined)) return err("invalid_input");
  if (isSftp && raw.endpointUrl !== undefined) return err("invalid_input");
  let sftp: SftpTargetSettings | null = null;
  if (isSftp) {
    const settings = validateSftpSettings(raw);
    if (!settings.ok) return settings;
    sftp = settings.value;
  }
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
  if (isSftp) {
    // OpenSSH with BatchMode=yes cannot take a password, so only a private key is accepted.
    if (raw.credential !== undefined) {
      if (typeof raw.credential !== "string" || !isSftpPrivateKey(raw.credential)) {
        return err("sftp_private_key_required");
      }
      credential = raw.credential;
    }
  } else if (raw.credential === null) credential = null;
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
    sftp,
    enabled: raw.enabled ?? true,
    expectedUpdatedAt,
  });
}

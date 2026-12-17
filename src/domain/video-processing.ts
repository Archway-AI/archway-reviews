import { createHmac, timingSafeEqual } from "node:crypto";
import { isRecord } from "./policy.ts";
import { validateHttpsMediaUrl } from "./ssrf.ts";

export const VIDEO_PROVIDERS = ["cloudflare_stream", "mux"] as const;
export const VIDEO_ASSET_STATUSES = ["queued", "processing", "ready", "failed", "deleted"] as const;
export const MAX_VIDEO_DURATION_MS = 600_000;

export type VideoProvider = (typeof VIDEO_PROVIDERS)[number];
export type VideoAssetStatus = (typeof VIDEO_ASSET_STATUSES)[number];

export type VideoWebhookEvent = {
  readonly provider: VideoProvider;
  readonly externalAssetId: string;
  readonly durationMs: number | null;
} & (
  | {
      readonly status: "ready";
      readonly playbackUrl: string;
      readonly posterUrl: string;
      readonly errorCode: null;
    }
  | {
      readonly status: "processing" | "failed";
      readonly playbackUrl: null;
      readonly posterUrl: null;
      readonly errorCode: string | null;
    }
);

const SIGNATURE_WINDOW_SEC = 300;
const CLOUDFLARE_SIGNATURE = { timestamp: "time", digest: "sig1" };
const MUX_SIGNATURE = { timestamp: "t", digest: "v1" };

type WebhookBody = string | Uint8Array;
type SignatureKeys = { readonly timestamp: string; readonly digest: string };

function webhookDigest(rawBody: WebhookBody, secret: string, timestamp: string): Buffer {
  const hmac = createHmac("sha256", secret).update(`${timestamp}.`);
  return (
    typeof rawBody === "string" ? hmac.update(rawBody, "utf8") : hmac.update(rawBody)
  ).digest();
}

function signWebhook(
  rawBody: WebhookBody,
  secret: string,
  timestampSec: number,
  keys: SignatureKeys,
): string {
  const timestamp = String(timestampSec);
  const digest = webhookDigest(rawBody, secret, timestamp).toString("hex");
  return `${keys.timestamp}=${timestamp},${keys.digest}=${digest}`;
}

function verifySignature(
  rawBody: WebhookBody,
  header: string | null | undefined,
  secret: string,
  nowSec: number,
  keys: SignatureKeys,
): boolean {
  if (!header || header.length > 128 || !secret || !Number.isFinite(nowSec) || nowSec < 0) {
    return false;
  }

  const entries = header.split(",");
  if (entries.length !== 2) return false;
  let timestamp: string | undefined;
  let digest: string | undefined;
  for (const entry of entries) {
    const field = /^[ \t]*([a-z0-9]+)=([a-fA-F0-9]+)[ \t]*$/.exec(entry);
    if (!field) return false;
    if (field[1] === keys.timestamp && timestamp === undefined) {
      timestamp = field[2];
    } else if (field[1] === keys.digest && digest === undefined) {
      digest = field[2];
    } else {
      return false;
    }
  }
  if (!timestamp || !/^(0|[1-9][0-9]{0,15})$/.test(timestamp) || digest?.length !== 64) {
    return false;
  }
  const timestampSec = Number(timestamp);
  if (
    !Number.isSafeInteger(timestampSec) ||
    Math.abs(nowSec - timestampSec) > SIGNATURE_WINDOW_SEC
  ) {
    return false;
  }
  return timingSafeEqual(webhookDigest(rawBody, secret, timestamp), Buffer.from(digest, "hex"));
}

export function signCloudflareStreamWebhook(
  rawBody: WebhookBody,
  secret: string,
  timestampSec: number,
): string {
  return signWebhook(rawBody, secret, timestampSec, CLOUDFLARE_SIGNATURE);
}

export function verifyCloudflareStreamWebhookSignature(
  rawBody: WebhookBody,
  header: string | null | undefined,
  secret: string,
  nowSec: number,
): boolean {
  return verifySignature(rawBody, header, secret, nowSec, CLOUDFLARE_SIGNATURE);
}

export function signMuxWebhook(rawBody: WebhookBody, secret: string, timestampSec: number): string {
  return signWebhook(rawBody, secret, timestampSec, MUX_SIGNATURE);
}

export function verifyMuxWebhookSignature(
  rawBody: WebhookBody,
  header: string | null | undefined,
  secret: string,
  nowSec: number,
): boolean {
  return verifySignature(rawBody, header, secret, nowSec, MUX_SIGNATURE);
}

export function isVideoAssetId(raw: unknown): raw is string {
  return typeof raw === "string" && /^[A-Za-z0-9_-]{1,255}$/.test(raw);
}

function isCleanHttpUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || /[\p{White_Space}\p{Cc}\p{Cf}\\]|%(?![0-9a-f]{2})/iu.test(raw)) {
    return false;
  }
  const authority = /^https?:\/\/([^/?#]+)/i.exec(raw)?.[1];
  return authority !== undefined && !authority.includes("@");
}

export function parseVideoHttpsUrl(raw: unknown): URL | null {
  if (!isCleanHttpUrl(raw)) return null;
  const result = validateHttpsMediaUrl(raw);
  return result.ok ? result.url : null;
}

function parseEndpoint(raw: unknown): string | null {
  if (!isCleanHttpUrl(raw) || /[?#]/.test(raw)) return null;
  const secure = parseVideoHttpsUrl(raw);
  if (secure) return secure.href;

  const url = URL.parse(raw);
  if (url?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    return url.href;
  }
  return null;
}

export interface CloudflareStreamConfig {
  readonly accountId: string;
  readonly apiToken: string;
  readonly endpoint?: string;
}

export interface MuxConfig {
  readonly tokenId: string;
  readonly tokenSecret: string;
  readonly endpoint?: string;
}

function isToken(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && /^[A-Za-z0-9._~+/-]+=*$/.test(value);
}

export function validateCloudflareStreamConfig(raw: unknown): CloudflareStreamConfig {
  if (
    !isRecord(raw) ||
    typeof raw.accountId !== "string" ||
    !/^[a-f0-9]{32}$/i.test(raw.accountId) ||
    !isToken(raw.apiToken)
  ) {
    throw new Error("Invalid Cloudflare Stream credentials");
  }
  const { accountId, apiToken } = raw;
  if (raw.endpoint === undefined) return { accountId, apiToken };
  const endpoint = parseEndpoint(raw.endpoint);
  if (!endpoint) throw new Error("Invalid Cloudflare Stream endpoint");
  return { accountId, apiToken, endpoint };
}

export function validateMuxConfig(raw: unknown): MuxConfig {
  if (
    !isRecord(raw) ||
    typeof raw.tokenId !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(raw.tokenId) ||
    !isToken(raw.tokenSecret)
  ) {
    throw new Error("Invalid Mux credentials");
  }
  const { tokenId, tokenSecret } = raw;
  if (raw.endpoint === undefined) return { tokenId, tokenSecret };
  const endpoint = parseEndpoint(raw.endpoint);
  if (!endpoint) throw new Error("Invalid Mux endpoint");
  return { tokenId, tokenSecret, endpoint };
}

function parseErrorCode(raw: unknown): string | null {
  return typeof raw === "string" && /^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(raw) ? raw : null;
}

function normalizeWebhook(input: {
  provider: VideoProvider;
  externalAssetId: string;
  status: VideoWebhookEvent["status"];
  duration: unknown;
  playback?: unknown;
  poster?: unknown;
  error?: unknown;
}): VideoWebhookEvent | null {
  const { provider, externalAssetId, status } = input;
  const seconds =
    typeof input.duration === "number" && Number.isFinite(input.duration) ? input.duration : null;
  const overDuration = seconds !== null && seconds > MAX_VIDEO_DURATION_MS / 1000;
  const durationMs =
    seconds !== null && seconds >= 0 && !overDuration ? Math.round(seconds * 1000) : null;
  const asset = { provider, externalAssetId, durationMs };

  if (status === "ready" && !overDuration) {
    const playback = parseVideoHttpsUrl(input.playback);
    const poster = parseVideoHttpsUrl(input.poster);
    if (!playback || !poster) return null;
    return {
      ...asset,
      status,
      playbackUrl: playback.href,
      posterUrl: poster.href,
      errorCode: null,
    };
  }

  return {
    ...asset,
    status: status === "processing" ? status : "failed",
    playbackUrl: null,
    posterUrl: null,
    errorCode: status === "ready" ? "duration_out_of_range" : parseErrorCode(input.error),
  };
}

export function parseCloudflareStreamWebhook(body: unknown): VideoWebhookEvent | null {
  if (!isRecord(body) || !isVideoAssetId(body.uid)) return null;
  const status = isRecord(body.status) ? body.status : {};
  const state = status.state;
  if (state === "error") {
    return normalizeWebhook({
      provider: "cloudflare_stream",
      externalAssetId: body.uid,
      status: "failed",
      duration: body.duration,
      error: status.errorReasonCode ?? status.errReasonCode,
    });
  }

  const ready = body.readyToStream === true || (state === "ready" && body.readyToStream !== false);
  if (
    !ready &&
    !["pendingupload", "downloading", "queued", "inprogress", "ready"].includes(
      typeof state === "string" ? state : "",
    )
  ) {
    return null;
  }
  return normalizeWebhook({
    provider: "cloudflare_stream",
    externalAssetId: body.uid,
    status: ready ? "ready" : "processing",
    duration: body.duration,
    playback: isRecord(body.playback) ? body.playback.hls : null,
    poster: body.thumbnail,
  });
}

export function parseMuxWebhook(body: unknown): VideoWebhookEvent | null {
  if (!isRecord(body) || !isRecord(body.data) || !isVideoAssetId(body.data.id)) return null;
  const data = body.data;
  let status: VideoWebhookEvent["status"];
  switch (body.type) {
    case "video.asset.created":
      status = "processing";
      break;
    case "video.asset.updated":
      if (data.status === "ready") status = "ready";
      else if (data.status === "errored") status = "failed";
      else if (data.status === "preparing") status = "processing";
      else return null;
      break;
    case "video.asset.ready":
      status = "ready";
      break;
    case "video.asset.errored":
      status = "failed";
      break;
    default:
      return null;
  }

  let playbackId: string | undefined;
  if (status === "ready" && Array.isArray(data.playback_ids)) {
    for (const playback of data.playback_ids) {
      if (
        isRecord(playback) &&
        isVideoAssetId(playback.id) &&
        (playback.policy === "public" || playback.policy === undefined)
      ) {
        playbackId = playback.id;
        break;
      }
    }
  }

  return normalizeWebhook({
    provider: "mux",
    externalAssetId: body.data.id,
    status,
    duration: data.duration,
    playback: playbackId ? `https://stream.mux.com/${playbackId}.m3u8` : null,
    poster: playbackId ? `https://image.mux.com/${playbackId}/thumbnail.jpg` : null,
    error: status === "failed" && isRecord(data.errors) ? data.errors.type : null,
  });
}

export const REVISION_PATTERN = /^cfg_[0-9a-f]{16}$/;
export const PLAN_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
export const ENV_SLOT_PATTERN = /^env:([A-Z][A-Z0-9_]{1,63})$/;
export const SECRET_REF_PATTERN =
  /^(?:env:[A-Za-z0-9_-]{1,128}|(?:custody|vault|doppler|connect):[A-Za-z0-9_./:-]{1,128})$/;
export const DEPLOYMENT_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const RESOURCE_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const SECRET_QUERY_PARAM_FRAGMENTS = [
  "token",
  "secret",
  "key",
  "sig",
  "auth",
  "password",
  "passwd",
  "credential",
  "x-amz-",
  "x-goog-",
] as const;

export function isSecretQueryParamName(paramKey: string): boolean {
  const lower = paramKey.toLowerCase();
  return SECRET_QUERY_PARAM_FRAGMENTS.some((frag) => lower.includes(frag));
}

export function findSecretQueryParam(url: URL): string | null {
  if (!url.search) return null;
  for (const paramKey of url.searchParams.keys()) {
    if (isSecretQueryParamName(paramKey)) {
      return paramKey;
    }
  }
  return null;
}

/** Matches `reviews-profile.ts` control-character checks: allows tab, LF, and CR. */
export function hasProfileControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) return true;
  }
  return false;
}

/** Matches `reviews-profile.ts` `checkPlainText` for request-policy sender & postal text. */
export function validateProfilePlainText(
  value: unknown,
  minLen: number,
  maxLen: number,
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: "type" | "length" | "control" } {
  if (typeof value !== "string") return { ok: false, reason: "type" };
  const trimmed = value.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen) return { ok: false, reason: "length" };
  if (hasProfileControlChars(trimmed)) return { ok: false, reason: "control" };
  return { ok: true, value: trimmed };
}

export function parseExpectedRevisionValue(
  raw: unknown,
):
  { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string } {
  if (typeof raw !== "string") {
    return { ok: false, message: "expected_revision / If-Match must be a non-empty string" };
  }
  let trimmed = raw.trim();
  if (!trimmed || trimmed === "*") {
    return {
      ok: false,
      message:
        "expected_revision / If-Match must be a concrete cfg_<16-hex> revision (not empty or '*')",
    };
  }
  if (trimmed.startsWith("W/") || trimmed.startsWith("w/")) {
    trimmed = trimmed.slice(2).trim();
  }
  if (trimmed.startsWith('"') || trimmed.endsWith('"')) {
    if (!(trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)) {
      return { ok: false, message: "Malformed quoted expected_revision / If-Match value" };
    }
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!REVISION_PATTERN.test(trimmed)) {
    return {
      ok: false,
      message: "expected_revision / If-Match must match cfg_<16 lowercase hex chars>",
    };
  }
  return { ok: true, value: trimmed };
}

export function parsePlanHashValue(
  raw: unknown,
):
  { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string } {
  if (typeof raw !== "string") {
    return { ok: false, message: "plan_hash must be a string matching sha256:<64-hex>" };
  }
  const trimmed = raw.trim();
  if (!PLAN_HASH_PATTERN.test(trimmed)) {
    return { ok: false, message: "plan_hash must match sha256:<64 lowercase hex chars>" };
  }
  return { ok: true, value: trimmed };
}

export function parseIdempotencyKeyValue(
  raw: unknown,
):
  { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string } {
  if (typeof raw !== "string") {
    return { ok: false, message: "Idempotency-Key / idempotency_key must be a non-empty string" };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 256) {
    return {
      ok: false,
      message: "Idempotency-Key / idempotency_key must be 1..256 non-whitespace characters",
    };
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return {
        ok: false,
        message: "Idempotency-Key / idempotency_key must not contain control characters",
      };
    }
  }
  return { ok: true, value: trimmed };
}

/**
 * Pure, DOM-free OIDC JWT display claim readers shared between the Studio BFF server and browser.
 * Never used for authorization decisions — only for operator display name and active store hints.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function displayString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 320 && !/\p{Cc}/u.test(trimmed) ? trimmed : null;
}

/** Safely decodes unverified JWT payload claims for UI display (never used for authorization). */
export function readJwtDisplayClaims(token: string | null | undefined): Record<string, unknown> {
  if (typeof token !== "string") return {};
  const parts = token.split(".");
  const payload = parts[1];
  if (parts.length !== 3 || !payload || !/^[A-Za-z0-9_-]+$/.test(payload)) return {};
  try {
    const normalized = payload.replaceAll("-", "+").replaceAll("_", "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Extracts a human display name from one or more OIDC claim sets. */
export function extractOidcDisplayName(
  ...claimSets: readonly (Record<string, unknown> | null | undefined)[]
): string | null {
  const validSets = claimSets.filter(
    (entry): entry is Record<string, unknown> => entry !== null && entry !== undefined,
  );
  for (const claims of validSets) {
    for (const key of ["name", "full_name", "fullName", "display_name", "displayName"]) {
      const candidate = displayString(claims[key]);
      if (candidate) return candidate;
    }
  }
  for (const claims of validSets) {
    const given = displayString(claims["given_name"] ?? claims["givenName"]);
    const family = displayString(claims["family_name"] ?? claims["familyName"]);
    const combined = [given, family].filter(Boolean).join(" ").trim();
    if (combined) return combined;
  }
  for (const claims of validSets) {
    for (const key of ["preferred_username", "nickname"]) {
      const candidate = displayString(claims[key]);
      if (candidate) return candidate;
    }
  }
  return null;
}

/** Extracts the lowercase `store_id` UUID claim from a JWT access token, or null. */
export function extractJwtStoreId(token: string | null | undefined): string | null {
  const claims = readJwtDisplayClaims(token);
  const raw = typeof claims["store_id"] === "string" ? claims["store_id"].trim() : "";
  return raw && UUID_RE.test(raw) ? raw.toLowerCase() : null;
}

// The one rule set for the `api_base_url` setting of the storefront extensions (Customer Accounts
// order block and checkout block). The extensions use it to decide whether to call the API, and
// Studio uses it to decide which URL its setup guides may show. Pure: no Node or host APIs.

export const CANONICAL_API_ORIGIN = "https://api.reviews.archwayai.com";

export interface ExtensionBaseUrlOptions {
  /** Test-only: also accept `http://localhost` (any port). Never set in a shipped build. */
  readonly allowLocalhost?: boolean;
  /** Origins the extension build accepts. Defaults to the canonical API origin. */
  readonly allowedOrigins?: readonly string[] | undefined;
}

export type ExtensionBaseUrlResult =
  { readonly ok: true; readonly baseUrl: string } | { readonly ok: false; readonly reason: string };

/**
 * Accepts only an HTTPS URL (or localhost over HTTP when allowed) without userinfo, query string
 * or fragment, whose origin is in the allowed list. `baseUrl` is normalized: trailing slashes are
 * dropped, because the extensions append their own `/v1/...` path.
 */
export function validateExtensionBaseUrl(
  raw: string,
  { allowLocalhost = false, allowedOrigins }: ExtensionBaseUrlOptions = {},
): ExtensionBaseUrlResult {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "The URL is not a valid absolute URL." };
  }
  const local = allowLocalhost && url.protocol === "http:" && url.hostname === "localhost";
  if (!local && url.protocol !== "https:") {
    return { ok: false, reason: "The URL must use HTTPS." };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "The URL must not contain a username or password." };
  }
  if (url.search) return { ok: false, reason: "The URL must not contain a query string." };
  if (url.hash) return { ok: false, reason: "The URL must not contain a fragment." };
  const allowed = allowedOrigins ?? (local ? [url.origin] : [CANONICAL_API_ORIGIN]);
  if (!allowed.includes(url.origin)) {
    return { ok: false, reason: `The origin ${url.origin} is not one the extension accepts.` };
  }
  return { ok: true, baseUrl: url.origin + url.pathname.replace(/\/+$/, "") };
}

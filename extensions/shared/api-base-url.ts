// The one rule set for the `api_base_url` setting of the storefront extensions (Customer Accounts
// order block and checkout block). The extensions use it to decide whether to call the API, and
// Studio uses it to decide which URL its setup guides may show. Pure: no Node or host APIs.
//
// Shopify CLI bundles each extension from its own directory, so each extension keeps a copy of
// this file in its `src/`. test/api/w1e-extension-self-contained.test.ts holds the copies in step.

export interface ExtensionBaseUrlOptions {
  /** Test-only: also accept `http://localhost` (any port). Never set in a shipped build. */
  readonly allowLocalhost?: boolean;
  /**
   * Origins the extension build accepts. When set, it is the whole allowlist. With neither this
   * nor `allowAnyHttpsOrigin`, no origin is accepted: there is no hosted default.
   */
  readonly allowedOrigins?: readonly string[] | undefined;
  /**
   * Accept any public HTTPS origin, for self-hosted installs where the merchant's `api_base_url`
   * setting is the trust decision. Ignored when `allowedOrigins` is set.
   */
  readonly allowAnyHttpsOrigin?: boolean;
}

export type ExtensionBaseUrlResult =
  { readonly ok: true; readonly baseUrl: string } | { readonly ok: false; readonly reason: string };

const SPECIAL_USE_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];

/**
 * A DNS name that can resolve on the public internet: at least two labels, not an IP literal and
 * not a special-use name such as `localhost` or `*.local`.
 */
function isPublicHostname(hostname: string): boolean {
  if (hostname.startsWith("[") || /^[\d.]+$/.test(hostname)) return false;
  const name = hostname.replace(/\.$/, "");
  if (!name.includes(".") || name === "localhost") return false;
  return !SPECIAL_USE_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

/**
 * Accepts only an HTTPS URL (or localhost over HTTP when allowed) without userinfo, query string
 * or fragment, whose origin is in the allowed list, or any public HTTPS host when
 * `allowAnyHttpsOrigin` is set. `baseUrl` is normalized: trailing slashes are dropped, because the
 * extensions append their own `/v1/...` path.
 */
export function validateExtensionBaseUrl(
  raw: string,
  {
    allowLocalhost = false,
    allowedOrigins,
    allowAnyHttpsOrigin = false,
  }: ExtensionBaseUrlOptions = {},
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
  if (!allowedOrigins && !local && allowAnyHttpsOrigin) {
    if (!isPublicHostname(url.hostname)) {
      return {
        ok: false,
        reason: `The host ${url.hostname} is not a public domain name. Use the API's public HTTPS address.`,
      };
    }
  } else {
    const allowed = allowedOrigins ?? (local ? [url.origin] : []);
    if (!allowed.includes(url.origin)) {
      return { ok: false, reason: `The origin ${url.origin} is not one the extension accepts.` };
    }
  }
  return { ok: true, baseUrl: url.origin + url.pathname.replace(/\/+$/, "") };
}

const BLANK_SETTING_REASON = "The Archway Reviews API base URL setting is empty.";

/**
 * Checks the merchant's `api_base_url` block setting. A build that pins `allowedOrigins` accepts
 * only those; otherwise any public HTTPS address is accepted, so self-hosted installs work.
 */
export function validateApiBaseUrlSetting(
  raw: string | undefined,
  allowedOrigins?: readonly string[],
): ExtensionBaseUrlResult {
  const value = raw?.trim();
  if (!value) return { ok: false, reason: BLANK_SETTING_REASON };
  return validateExtensionBaseUrl(
    value,
    allowedOrigins ? { allowedOrigins } : { allowAnyHttpsOrigin: true },
  );
}

/** Editor-only setup instructions for a rejected setting. Buyers never see them. */
export function apiBaseUrlSetupNotice(reason: string): {
  readonly title: string;
  readonly body: string;
} {
  return {
    title: "Connect Archway Reviews",
    body:
      `${reason} In this block's settings, set “Archway Reviews API base URL” to the public HTTPS ` +
      "address of your Archway Reviews API, for example https://reviews.example.com, including " +
      "any path it is mounted under. Shoppers see nothing from this block until it is set.",
  };
}

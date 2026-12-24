// Where a printed review QR code points and where it lands. The code encodes a Reviews-owned
// short link, so the landing page can change without reprinting packaging.
import { trimTrailingSlashes } from "./base-url.ts";
import type { HostBindingConfig } from "./reviews-profile.ts";

export type QrSubject =
  { readonly kind: "store" } | { readonly kind: "product"; readonly productId: string };

/** The accessible name of every code. Neutral wording: it never asks for a rating (16 CFR 465). */
export const QR_TITLE = "Share your honest review";

/** The review block's anchor on the storefront. */
export const QR_ANCHOR = "archway-reviews";

const QR_UTM = "utm_source=qr&utm_medium=packaging";
const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"] as const;
const UTM_VALUE = /^[\w .~-]{1,100}$/;
const HOSTNAME =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** The longest storefront page path a code may carry. */
export const STOREFRONT_PATH_MAX = 200;
const STOREFRONT_PATH_FORBIDDEN = /[\p{Cc}\p{Cf}\s\\?#]|%2f|%5c/iu;

/**
 * Whether `path` is a page path on the storefront's own origin, such as `/products/mug`. It starts
 * with `/`, so it has no scheme; it has no `//`, so it names no other host. It has no `\`, `?`,
 * `#`, encoded slash, encoded dot, `.` or `..` segment, whitespace or control character, and is at
 * most 200 characters. The admin API, the scan redirect and Studio all apply this one rule.
 */
export function isStorefrontPath(path: string): boolean {
  return (
    path.length <= STOREFRONT_PATH_MAX &&
    path.startsWith("/") &&
    !path.includes("//") &&
    !STOREFRONT_PATH_FORBIDDEN.test(path) &&
    path.slice(1).split("/").every(isPlainSegment)
  );
}

/** A segment that is not `.` or `..`, however it is escaped. A malformed escape is refused. */
function isPlainSegment(segment: string): boolean {
  if (/%2e/i.test(segment)) return false;
  try {
    const decoded = decodeURIComponent(segment);
    return decoded !== "." && decoded !== "..";
  } catch {
    return false;
  }
}

/**
 * The public short link a code encodes: `/v1/:publicKey/qr/store` or `/v1/:publicKey/qr/:productId`.
 * With `storefrontPath`, the link carries it as `p`, and a scan lands on that storefront page.
 */
export function qrTargetUrl(
  publicBaseUrl: string,
  publicKey: string,
  subject: QrSubject,
  storefrontPath: string | null = null,
): string {
  const last = subject.kind === "store" ? "store" : encodeURIComponent(subject.productId);
  let query = QR_UTM;
  if (storefrontPath !== null) {
    if (!isStorefrontPath(storefrontPath)) throw new RangeError("invalid storefront path");
    // A `/` needs no escape in a query; leaving it keeps the printed code less dense.
    query = `p=${encodeURIComponent(storefrontPath).replaceAll("%2F", "/")}&${QR_UTM}`;
  }
  return `${trimTrailingSlashes(publicBaseUrl)}/v1/${encodeURIComponent(publicKey)}/qr/${last}?${query}`;
}

/** `archway-reviews-qr-store.svg`, or the product ID reduced to letters, digits, `_` and `-`. */
export function qrFilename(subject: QrSubject): string {
  if (subject.kind === "store") return "archway-reviews-qr-store.svg";
  const safe = subject.productId
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `archway-reviews-qr-${safe || "product"}.svg`;
}

/**
 * The storefront page a code lands on: `host.storefrontBaseUrl`, else `https://` + `host.shopDomain`.
 * Only https without userinfo; query and fragment dropped. Null when neither is usable.
 */
export function storefrontRoot(
  host: Pick<HostBindingConfig, "storefrontBaseUrl" | "shopDomain">,
): URL | null {
  if (host.storefrontBaseUrl !== null) {
    const url = URL.parse(host.storefrontBaseUrl);
    if (!url || url.protocol !== "https:" || url.username || url.password || !url.hostname) {
      return null;
    }
    return new URL(`${url.origin}${trimTrailingSlashes(url.pathname)}/`);
  }
  const domain = host.shopDomain?.toLowerCase();
  if (!domain || !HOSTNAME.test(domain)) return null;
  return new URL(`https://${domain}/`);
}

/**
 * The redirect for a scan: the storefront page the link's `p` names, else the storefront root,
 * then the scan's own UTM parameters and the review anchor. `p` is checked again with
 * `isStorefrontPath` and joined under the root's own path, so a storefront at `/shop` keeps every
 * landing page under `/shop`. Nothing else from the request reaches the redirect.
 */
export function qrRedirectUrl(root: URL, params: URLSearchParams): string {
  const path = params.get("p");
  const url =
    path !== null && isStorefrontPath(path)
      ? new URL(`${root.origin}${trimTrailingSlashes(root.pathname)}${path}`)
      : new URL(root.href);
  for (const key of UTM_KEYS) {
    const value = params.get(key);
    if (value !== null && UTM_VALUE.test(value)) url.searchParams.set(key, value);
  }
  url.hash = QR_ANCHOR;
  return url.href;
}

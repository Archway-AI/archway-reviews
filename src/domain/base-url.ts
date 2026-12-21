/** Drops trailing slashes in one linear pass. `/\/+$/` rescans a long slash run from every start. */
export function trimTrailingSlashes<T extends string | null | undefined>(value: T): T {
  if (value === undefined || value === null) return value;
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return (end === value.length ? value : value.slice(0, end)) as T;
}

const IPV4_LOOPBACK = /^127(?:\.\d{1,3}){3}$/;

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || IPV4_LOOPBACK.test(hostname);
}

/**
 * Validates an API base URL that will receive credentials. Requires `https:` (plain `http:` only on
 * loopback hosts) and rejects userinfo, query and fragment. Returns the URL without trailing slashes.
 */
export function parseApiBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("baseUrl must be an absolute URL");
  }
  const secure = url.protocol === "https:";
  if (!secure && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    throw new Error("baseUrl must use https (http is allowed only for loopback hosts)");
  }
  if (url.username || url.password) throw new Error("baseUrl must not contain credentials");
  if (url.search || url.hash || raw.includes("?") || raw.includes("#")) {
    throw new Error("baseUrl must not contain a query or fragment");
  }
  return trimTrailingSlashes(url.href);
}

/** Encodes one URL path segment, rejecting values that would change the route. */
export function pathSegment(value: string): string {
  if (
    typeof value !== "string" ||
    value === "" ||
    value === "." ||
    value === ".." ||
    /\p{Cc}/u.test(value)
  ) {
    throw new Error("Invalid path segment");
  }
  return encodeURIComponent(value);
}

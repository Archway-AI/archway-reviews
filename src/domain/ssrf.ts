// Pure SSRF guard for media import by URL (DESIGN-reviews.md §5.6).
// Refuses non-HTTPS schemes, localhost, private RFC1918, loopback, link-local,
// cloud metadata (169.254.169.254), CGNAT, and IPv4-mapped IPv6 addresses.

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function parseHextets(part: string): number[] | null {
  if (part === "") return [];
  const out: number[] = [];
  for (const group of part.split(":")) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    out.push(Number.parseInt(group, 16));
  }
  return out;
}

/**
 * Expands an IPv6 literal (with optional embedded dotted IPv4 tail and `%zone`) into eight
 * 16-bit hextets, or `null` when it is not a well-formed IPv6 address.
 */
function parseIpv6(ip: string): number[] | null {
  let text = ip;
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  if (!text.includes(":")) return null;

  const lastColon = text.lastIndexOf(":");
  const maybeV4 = text.slice(lastColon + 1);
  if (maybeV4.includes(".")) {
    const v4 = parseIpv4(maybeV4);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = parseHextets(halves[0]!);
  const rest = halves.length === 2 ? parseHextets(halves[1]!) : [];
  if (!head || !rest) return null;
  const explicit = head.length + rest.length;
  if (halves.length === 1) return explicit === 8 ? head : null;
  if (explicit > 7) return null;
  return [...head, ...Array.from({ length: 8 - explicit }, () => 0), ...rest];
}

function isPrivateOrReservedIpv6(hextets: readonly number[]): boolean {
  const [h0, h1, h2, h3, h4, h5] = hextets as [number, number, number, number, number, number];
  const firstFourZero = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0;
  const firstFiveZero = firstFourZero && h4 === 0;
  // ::ffff:0:0/96 IPv4-mapped — always refused, whatever IPv4 it embeds.
  if (firstFiveZero && h5 === 0xffff) return true;
  // ::ffff:0:0:0/96 IPv4-translated (SIIT, RFC 2765) — always refused.
  if (firstFourZero && h4 === 0xffff && h5 === 0) return true;
  // ::/96 covers `::`, `::1` and deprecated IPv4-compatible addresses.
  if (firstFiveZero && h5 === 0) return true;
  if (h0 === 0x0064 && h1 === 0xff9b) return true; // 64:ff9b::/96 & 64:ff9b:1::/48 NAT64
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true; // 100::/64 Discard-Only
  if (h0 === 0x2001 && h1 === 0x0000) return true; // 2001::/32 Teredo
  if (h0 === 0x2001 && (h1 & 0xfff0) === 0x0010) return true; // 2001:10::/28 ORCHID
  if (h0 === 0x2001 && (h1 & 0xfff0) === 0x0020) return true; // 2001:20::/28 ORCHIDv2
  if (h0 === 0x2001 && h1 === 0x0db8) return true; // 2001:db8::/32 Documentation
  if (h0 === 0x2002) return true; // 2002::/16 6to4 (embeds IPv4)
  if ((h0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((h0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((h0 & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((h0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  // Default-deny non-global unicast (anything outside 2000::/3).
  if ((h0 & 0xe000) !== 0x2000) return true;
  return false;
}

/**
 * True for private/reserved IPv4 and IPv6 literals. IPv6 rules apply ONLY when the input is an
 * IPv6 literal (contains `:`), so DNS names such as `fcdn.example.com` are never misclassified.
 * Unparseable IPv6-looking input is treated as reserved (fail closed).
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const trimmed = ip
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  const v4 = parseIpv4(trimmed);
  if (v4) {
    const [a, b, c] = v4;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & AWS/GCP metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24 & 192.0.2.0/24
    if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
    if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Tailscale
    if (a >= 224) return true; // multicast & reserved
    return false;
  }
  if (!trimmed.includes(":")) return false; // DNS hostname, not an IP literal
  const v6 = parseIpv6(trimmed);
  return v6 === null ? true : isPrivateOrReservedIpv6(v6);
}

export function validateHttpsMediaUrl(
  rawUrl: string,
): { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "https_only" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "credentials_in_url" };
  }
  // Strip brackets and trailing FQDN dots so `localhost.` or `metadata.google.internal.` cannot bypass checks.
  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    (!host.includes(".") && !host.includes(":"))
  ) {
    return { ok: false, reason: "forbidden_host" };
  }
  if (isPrivateOrReservedIp(host)) {
    return { ok: false, reason: "private_ip" };
  }
  return { ok: true, url: parsed };
}

/** A stored endpoint URL safe to show: its query string, which may carry a credential, is hidden. */
export function redactUrlQuery(raw: string): string {
  const url = URL.parse(raw);
  if (!url) return "";
  return url.search ? `${url.origin}${url.pathname}?[redacted]` : url.href;
}

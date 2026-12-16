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

export function isPrivateOrReservedIp(ip: string): boolean {
  const trimmed = ip.trim().toLowerCase();
  if (trimmed.startsWith("::ffff:")) {
    const mapped = trimmed.slice(7);
    if (parseIpv4(mapped)) return isPrivateOrReservedIp(mapped);
  }
  const v4 = parseIpv4(trimmed);
  if (v4) {
    const [a, b] = v4;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & AWS/GCP metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Tailscale
    if (a >= 224) return true; // multicast & reserved
    return false;
  }

  // IPv6 checks
  if (trimmed === "::" || trimmed === "::1") return true;
  if (trimmed.startsWith("fc") || trimmed.startsWith("fd")) return true; // fc00::/7 ULA
  if (/^fe[89ab]/.test(trimmed)) return true; // fe80::/10 link-local
  if (trimmed.startsWith("ff")) return true; // multicast
  return false;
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
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    return { ok: false, reason: "forbidden_host" };
  }
  if (isPrivateOrReservedIp(host)) {
    return { ok: false, reason: "private_ip" };
  }
  return { ok: true, url: parsed };
}

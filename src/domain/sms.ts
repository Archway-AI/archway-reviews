/**
 * SMS review requests: phone normalization, the keyed phone hash, quiet hours, inbound keywords,
 * Twilio request signatures and the send decision. Pure; only node:crypto.
 *
 * TCPA: a text needs explicit SMS consent, never goes out in the recipient's quiet hours, and STOP
 * is honored at once. FTC 16 CFR 465: nothing here reads a rating, a sentiment or review content.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

declare const E164_BRAND: unique symbol;
/** A phone number in E.164 form, for example "+15551234567". Only `normalizePhoneE164` makes one. */
export type E164Phone = string & { readonly [E164_BRAND]: true };

const E164 = /^\+[1-9]\d{6,14}$/;
const NANP = /^1\d{10}$/;
const PHONE_INPUT_MAX = 64;

/**
 * Strips spaces, dashes, dots and parentheses and maps a leading "00" to "+". Accepts "+" with
 * E.164 digits, or an 11-digit NANP number that starts with 1. Never guesses a country for a bare
 * local number.
 */
export function normalizePhoneE164(raw: string): E164Phone | null {
  if (typeof raw !== "string" || raw.length > PHONE_INPUT_MAX) return null;
  let compact = raw.trim().replace(/[\s\-.()]/g, "");
  if (compact.startsWith("00")) compact = `+${compact.slice(2)}`;
  if (E164.test(compact)) return compact as E164Phone;
  if (NANP.test(compact)) return `+${compact}` as E164Phone;
  return null;
}

/**
 * Hex HMAC-SHA256 of the phone under a per-tenant key derived from `secret`. This hash is the only
 * form of a phone number that is stored in clear.
 */
export function phoneHmac(secret: string, tenantId: string, phone: E164Phone): string {
  const tenantKey = createHmac("sha256", secret)
    .update(`reviews.sms:${tenantId.toLowerCase()}`)
    .digest();
  return createHmac("sha256", tenantKey).update(phone).digest("hex");
}

export interface QuietHours {
  /** "HH:MM", 24 hour. */
  readonly quietHoursStart: string;
  /** "HH:MM", 24 hour. */
  readonly quietHoursEnd: string;
  /** IANA zone. An invalid zone is read as UTC. */
  readonly timeZone: string;
}

export type QuietHoursDecision =
  { readonly allowed: true } | { readonly allowed: false; readonly resumeAt: Date };

const MINUTE_MS = 60_000;
const DAY_MINUTES = 1440;

function clockMinutes(clock: string): number {
  const m = /^(\d{2}):(\d{2})$/.exec(clock);
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
}

const wallClocks = new Map<string, Intl.DateTimeFormat>();

function wallClock(timeZone: string): Intl.DateTimeFormat {
  const cached = wallClocks.get(timeZone);
  if (cached) return cached;
  const options = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } as const;
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-US", { ...options, timeZone });
  } catch {
    format = new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" });
  }
  // Zones come from validated settings and a fixed list, so the cache stays small.
  if (wallClocks.size < 64) wallClocks.set(timeZone, format);
  return format;
}

function localMinutes(format: Intl.DateTimeFormat, at: number): number {
  let hour = 0;
  let minute = 0;
  for (const part of format.formatToParts(at)) {
    if (part.type === "hour") hour = Number(part.value) % 24;
    if (part.type === "minute") minute = Number(part.value);
  }
  return hour * 60 + minute;
}

/** The window is [start, 24:00) plus [00:00, end) when start is after end. */
function isQuiet(minute: number, start: number, end: number): boolean {
  if (start === end) return false;
  return start > end ? minute >= start || minute < end : minute >= start && minute < end;
}

/**
 * Reads the local wall time through `Intl.DateTimeFormat`. When the time is quiet, `resumeAt` is
 * the first minute whose local time is at or after `quietHoursEnd`, found by jumping and then
 * re-reading the local time, so a DST change on the way is accounted for.
 */
export function quietHoursDecision(now: Date, hours: QuietHours): QuietHoursDecision {
  const format = wallClock(hours.timeZone);
  const start = clockMinutes(hours.quietHoursStart);
  const end = clockMinutes(hours.quietHoursEnd);
  const quietAt = (at: number) => isQuiet(localMinutes(format, at), start, end);
  if (!quietAt(now.getTime())) return { allowed: true };

  let at = Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS;
  for (let pass = 0; pass < 8; pass++) {
    const minute = localMinutes(format, at);
    if (isQuiet(minute, start, end)) {
      at += ((end - minute + DAY_MINUTES) % DAY_MINUTES || DAY_MINUTES) * MINUTE_MS;
      continue;
    }
    if (quietAt(at - MINUTE_MS)) return { allowed: false, resumeAt: new Date(at) };
    // A spring-forward night makes the wall-clock jump overshoot: walk back to the end time.
    at -= ((minute - end + DAY_MINUTES) % DAY_MINUTES || 1) * MINUTE_MS;
  }
  // The end time falls in a skipped hour: take the first allowed minute.
  at = Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS;
  for (let step = 0; step <= 2 * DAY_MINUTES && quietAt(at); step++) at += MINUTE_MS;
  return { allowed: false, resumeAt: new Date(at) };
}

type Zones = readonly [string, ...string[]];

/**
 * The zones a NANP (+1) number may be in: the US zones from New York to Honolulu. The number
 * alone does not say which, so a send must be allowed in all of them.
 */
const NANP_ZONES = [
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Phoenix",
  "America/Los_Angeles",
  "America/Anchorage",
  "Pacific/Honolulu",
] as const;

/**
 * +1 area codes outside the US mainland zones. Each is one place in one zone, so quiet hours hold
 * there and the mainland zones do not shrink the window.
 */
const NANP_AREA_ZONES: Readonly<Record<string, string>> = {
  "787": "America/Puerto_Rico",
  "939": "America/Puerto_Rico",
  "340": "America/St_Thomas",
  "671": "Pacific/Guam",
  "670": "Pacific/Saipan",
  "684": "Pacific/Pago_Pago",
  "902": "America/Halifax",
  "782": "America/Halifax",
  "506": "America/Moncton",
  "428": "America/Moncton",
  "709": "America/St_Johns",
  "879": "America/St_Johns",
};

/**
 * E.164 country code to the zones its numbers may be in. A country that spans zones lists its
 * eastern and western ends, which bound every zone between them.
 */
const COUNTRY_ZONES: Readonly<Record<string, Zones>> = {
  "27": ["Africa/Johannesburg"],
  "31": ["Europe/Amsterdam"],
  "32": ["Europe/Brussels"],
  "33": ["Europe/Paris"],
  "34": ["Europe/Madrid", "Atlantic/Canary"],
  "39": ["Europe/Rome"],
  "41": ["Europe/Zurich"],
  "43": ["Europe/Vienna"],
  "44": ["Europe/London"],
  "45": ["Europe/Copenhagen"],
  "46": ["Europe/Stockholm"],
  "47": ["Europe/Oslo"],
  "48": ["Europe/Warsaw"],
  "49": ["Europe/Berlin"],
  "52": ["America/Cancun", "America/Tijuana"],
  "55": ["America/Noronha", "America/Rio_Branco"],
  "61": ["Australia/Sydney", "Australia/Perth"],
  "64": ["Pacific/Auckland"],
  "65": ["Asia/Singapore"],
  "81": ["Asia/Tokyo"],
  "82": ["Asia/Seoul"],
  "91": ["Asia/Kolkata"],
  "351": ["Europe/Lisbon", "Atlantic/Azores"],
  "353": ["Europe/Dublin"],
  "852": ["Asia/Hong_Kong"],
  "971": ["Asia/Dubai"],
};

/**
 * Every zone quiet hours must hold in for this phone. A NANP number keeps the store zone beside
 * the US zones, unless its area code is a territory or Atlantic Canada, which has its own zone. A known country code gives its own zones only, by longest prefix. An unknown one
 * gives the store zone.
 */
export function recipientTimeZones(phone: E164Phone, storeTimeZone: string): Zones {
  if (phone.startsWith("+1")) {
    const zone = NANP_AREA_ZONES[phone.slice(2, 5)];
    return zone ? [zone] : [storeTimeZone, ...NANP_ZONES];
  }
  for (let length = 3; length >= 1; length--) {
    const zones = COUNTRY_ZONES[phone.slice(1, 1 + length)];
    if (zones) return zones;
  }
  return [storeTimeZone];
}

/** `resumeAt: null`: no instant in the next two days is allowed in every zone. */
export type QuietHoursAcrossDecision =
  QuietHoursDecision | { readonly allowed: false; readonly resumeAt: null };

/** Each pass moves past at least one zone's quiet window. Eight zones settle in far fewer. */
const ACROSS_MAX_PASSES = 64;
const ACROSS_HORIZON_MS = 2 * DAY_MINUTES * MINUTE_MS;

/**
 * Quiet hours in `hours.timeZone` and in every zone of `extraZones` at once. Jumps to the first
 * allowed minute of each zone that is quiet until no zone is quiet, so the result is the first
 * instant allowed in all of them. Gives `resumeAt: null` when the zones share no allowed time
 * within two days or the pass cap is reached; the caller must then not send.
 */
export function quietHoursDecisionAcross(
  now: Date,
  hours: QuietHours,
  extraZones: readonly string[],
): QuietHoursAcrossDecision {
  const zones = [hours.timeZone, ...extraZones];
  let at = now.getTime();
  for (let pass = 0; pass < ACROSS_MAX_PASSES; pass++) {
    let moved = false;
    for (const timeZone of zones) {
      const decision = quietHoursDecision(new Date(at), { ...hours, timeZone });
      if (!decision.allowed) {
        at = decision.resumeAt.getTime();
        moved = true;
      }
    }
    if (!moved)
      return at === now.getTime() ? { allowed: true } : { allowed: false, resumeAt: new Date(at) };
    if (at - now.getTime() > ACROSS_HORIZON_MS) break;
  }
  return { allowed: false, resumeAt: null };
}

export type SmsKeyword = "opt_out" | "opt_in" | "help";

const OPT_OUT_WORDS = new Set([
  "STOP",
  "STOPALL",
  "UNSUBSCRIBE",
  "CANCEL",
  "END",
  "QUIT",
  "REVOKE",
  "OPTOUT",
]);
const OPT_IN_WORDS = new Set(["START", "UNSTOP", "YES"]);
const HELP_WORDS = new Set(["HELP", "INFO"]);

/**
 * Opt-out wins when any word is an opt-out keyword, so "please stop texting me" is an opt-out.
 * Opt-in and help need the whole message to be the keyword.
 */
export function parseSmsKeyword(body: string): SmsKeyword | null {
  const words = body
    .toUpperCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.join(" ") === "OPT OUT" || words.some((word) => OPT_OUT_WORDS.has(word))) {
    return "opt_out";
  }
  if (words.length !== 1) return null;
  const [word = ""] = words;
  if (OPT_IN_WORDS.has(word)) return "opt_in";
  if (HELP_WORDS.has(word)) return "help";
  return null;
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Twilio's scheme: base64(HMAC-SHA1(authToken, url + each key and value, keys sorted)), compared
 * in constant time.
 */
export function verifyTwilioSignature(input: {
  readonly authToken: string;
  readonly url: string;
  readonly params: Readonly<Record<string, string>>;
  readonly signature: string;
}): boolean {
  const { authToken, url, params, signature } = input;
  if (!authToken || !BASE64.test(signature)) return false;
  const signed = Object.keys(params)
    .toSorted()
    .reduce((text, key) => text + key + params[key], url);
  const expected = createHmac("sha1", authToken).update(signed, "utf8").digest();
  const given = Buffer.from(signature, "base64");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Every fact the SMS send decision reads. It carries no rating, sentiment or review content: the
 * decision must never depend on what a buyer thinks of the product.
 */
export interface SmsEligibilityFacts {
  readonly step: "first" | "reminder";
  readonly tenantInstalled: boolean;
  readonly testOrder: boolean;
  /** Cancelled, or revoked by a customer redaction. */
  readonly orderClosed: boolean;
  readonly policyEnabled: boolean;
  readonly smsEnabled: boolean;
  readonly providerMatches: boolean;
  readonly hasPhone: boolean;
  /** Explicit SMS consent. Email consent modes never stand in for it. */
  readonly hasSmsConsent: boolean;
  readonly eligibleItemCount: number;
  readonly phoneSuppressed: boolean;
  readonly alreadyReviewed: boolean;
  /** First step only: another order's SMS went to this phone inside the dedup window. */
  readonly recentSmsToPhone: boolean;
  /** Reminder only. */
  readonly firstSmsSent: boolean;
  /** Reminder only: the first request row is `submitted`. */
  readonly firstRequestSubmitted: boolean;
}

export type SmsSkipReason =
  | "uninstalled"
  | "test_order"
  | "order_closed"
  | "paused"
  | "provider_mismatch"
  | "no_phone"
  | "no_sms_consent"
  | "product_excluded"
  | "suppressed"
  | "already_reviewed"
  | "recent_request"
  | "first_not_sent";

/** Checks in order; the first that fails names the reason. */
const SMS_CHECKS: readonly (readonly [SmsSkipReason, (f: SmsEligibilityFacts) => boolean])[] = [
  ["uninstalled", (f) => f.tenantInstalled],
  ["test_order", (f) => !f.testOrder],
  ["order_closed", (f) => !f.orderClosed],
  ["paused", (f) => f.policyEnabled && f.smsEnabled],
  ["provider_mismatch", (f) => f.providerMatches],
  ["no_phone", (f) => f.hasPhone],
  ["no_sms_consent", (f) => f.hasSmsConsent],
  ["product_excluded", (f) => f.eligibleItemCount > 0],
  ["suppressed", (f) => !f.phoneSuppressed],
  ["already_reviewed", (f) => !f.alreadyReviewed],
  ["recent_request", (f) => f.step !== "first" || !f.recentSmsToPhone],
  ["first_not_sent", (f) => f.step !== "reminder" || f.firstSmsSent],
  ["already_reviewed", (f) => f.step !== "reminder" || !f.firstRequestSubmitted],
];

export function decideSmsEligibility(
  facts: SmsEligibilityFacts,
): { readonly send: true } | { readonly send: false; readonly reason: SmsSkipReason } {
  for (const [reason, passes] of SMS_CHECKS) {
    if (!passes(facts)) return { send: false, reason };
  }
  return { send: true };
}

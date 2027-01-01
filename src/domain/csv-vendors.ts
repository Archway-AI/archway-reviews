// Browser-safe mappings shared by Studio file checks and the import service.
import {
  classifyImportStatus,
  explicitCsvImportStatus,
  isUnconfirmedCsvImportStatus,
  normalizeCsvImportStatus,
  restrictiveFlagHold,
  type CsvImportSourceStatus,
} from "./import-status.ts";
import { isSafeKey } from "./safe-key.ts";
import { cleanProductName } from "./product-name.ts";
import { parseCsvTimestamp } from "./strict-iso-timestamp.ts";

export const IMPORT_SOURCES = [
  "import_judgeme",
  "import_okendo",
  "import_trustpilot",
  "import_powerreviews",
  "import_yotpo",
  "import_loox",
  "import_junip",
  "import_klaviyo",
  "import_reviewsio",
  "shop_app",
] as const;
export type ImportSource = (typeof IMPORT_SOURCES)[number];

export interface NormalizedImportRow {
  readonly source: ImportSource;
  readonly sourceId: string | null;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
  readonly affiliation?: "employee" | "affiliated";
  readonly incentiveKind?: "coupon" | "points" | "product" | "free_product";
  readonly variantId?: string;
  readonly variantConflict?: boolean;
  readonly ratingOnly?: boolean;
  readonly visibilityUnconfirmed?: boolean;
  readonly productConflict?: boolean;
  readonly scoreConflict?: boolean;
  readonly productHandle: string | null;
  readonly sku: string | null;
  /** The product's name, from exports that carry one. */
  readonly productName?: string | null;
  readonly title: string | null;
  readonly body: string;
  readonly rating: number;
  readonly submittedAt: Date;
  readonly authorName: string | null;
  readonly authorEmail: string | null;
  readonly sourceStatus: CsvImportSourceStatus;
  readonly replyBody: string | null;
  readonly replyDate: Date | null;
  /**
   * True only when the export says the reply was public. Undefined when it names no reply
   * visibility: the reply stays private unless a person confirms the old app showed it.
   */
  readonly replyIsPublic: boolean | undefined;
  /** Import visibility evidence only. It never records or requests delivery. */
  readonly replyEmailOnly?: "declared" | "conflict";
  readonly imageUrls: readonly string[];
  /** Kept as import claim ONLY — never displayed until host order re-verification (§7.2). */
  readonly vendorVerifiedClaim: boolean;
  /** The host's order id, in the form `customers/redact` names it, so the review can be erased by order. */
  readonly orderId?: string | null;
  /** ISO 639-1 language from the export, when it has one. The importer detects it otherwise. */
  readonly language?: string | null;
  /** Buyer answers the old app kept (Okendo attributes, Yotpo custom fields). Absent when none. */
  readonly customAttributes?: readonly ImportedAttribute[];
  /** Links to the buyer's videos on the old app's servers. Absent when none. */
  readonly videoUrls?: readonly string[];
  /** The export gave a date this importer cannot read. The row is refused, not redated. */
  readonly invalidDate?: true;
  /** The record's place below the header of the CSV it came from, when the reader knows it. */
  readonly csvRow?: number;
}

/** One answer, shaped like a `review_attribute` row. The importer validates it before storing. */
export interface ImportedAttribute {
  readonly attributeKey: string;
  readonly attributeLabel: string;
  readonly valueText: string;
  readonly numericScale?: number;
}

/**
 * Okendo writes a Shopify product ID as `shopify-<digits>`. The shop asks for a product with the
 * digits alone, so that one form is stored without its prefix.
 */
export function okendoProductId(productId: string): string {
  return productId.replace(/^shopify-(?=\d{1,20}$)/, "");
}

/** `Review Status` and `review_status` name the same column. */
export function csvColumn(header: string): string {
  return header.trim().toLowerCase().replaceAll(" ", "_");
}

/**
 * How a vendor writes `03/04/2026` when both numbers could be the month. A number above 12 always
 * settles it. Loox, Junip, Klaviyo and PowerReviews are US apps and write the month first.
 * REVIEWS.io and Trustpilot are European and write the day first.
 */
export const LEGACY_DAY_ORDER = {
  import_loox: "month_first",
  import_junip: "month_first",
  import_klaviyo: "month_first",
  import_powerreviews: "month_first",
  import_reviewsio: "day_first",
  import_trustpilot: "day_first",
} as const satisfies Partial<Record<ImportSource, "month_first" | "day_first">>;
type DayOrder = (typeof LEGACY_DAY_ORDER)[keyof typeof LEGACY_DAY_ORDER];

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const RFC2822_ZONES: Readonly<Record<string, string>> = {
  ut: "+0000",
  utc: "+0000",
  gmt: "+0000",
  z: "+0000",
  est: "-0500",
  edt: "-0400",
  cst: "-0600",
  cdt: "-0500",
  mst: "-0700",
  mdt: "-0600",
  pst: "-0800",
  pdt: "-0700",
};
const RFC2822_DATE =
  /^(?:[a-z]{3},\s*)?(\d{1,2})\s+([a-z]{3})\s+(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?(?:\s+([+-]\d{4}|[a-z]{1,3}))?$/i;
const NUMERIC_DATE =
  /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4})(?:[ T,]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([ap])\.?m\.?)?)?(?:\s*(Z|UTC|GMT|[+-]\d{2}:?\d{2}))?$/i;

const pad = (n: number | string) => String(n).padStart(2, "0");

/** `YYYY-MM-DD HH:mm:ss ±hhmm`, then the strict reader checks the calendar and the offset. */
function fromFields(y: string, m: number, d: number, time: string, zone: string): Date | null {
  return parseCsvTimestamp(`${y}-${pad(m)}-${pad(d)} ${time}${zone ? ` ${zone}` : ""}`);
}

/**
 * Dates from the secondary importers: ISO 8601, RFC 2822 (`Tue, 03 Nov 2026 10:00:00 +0000`) and
 * numeric dates with the year last. Null for anything else, so a bad date never becomes 1970.
 */
export function parseLegacyDate(raw: string | undefined, order: DayOrder): Date | null {
  const text = raw?.trim();
  if (!text) return null;
  const iso = parseCsvTimestamp(text);
  if (iso) return iso;
  const rfc = RFC2822_DATE.exec(text);
  if (rfc) {
    const [, day, monthName, year, hh = "00", mm = "00", ss = "00", zoneName] = rfc;
    const month = MONTHS.indexOf(monthName!.toLowerCase()) + 1;
    const zone = zoneName ? (RFC2822_ZONES[zoneName.toLowerCase()] ?? zoneName) : "";
    if (month === 0 || (zone && !/^[+-]\d{4}$/.test(zone))) return null;
    return fromFields(year!, month, Number(day), `${hh}:${mm}:${ss}`, zone);
  }
  const num = NUMERIC_DATE.exec(text);
  if (!num) return null;
  const [, a, , b, year, hh, mm = "00", ss = "00", meridiem, zone = ""] = num;
  const first = Number(a);
  const second = Number(b);
  const monthFirst = first > 12 ? false : second > 12 ? true : order === "month_first";
  let hour = Number(hh ?? 0);
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (meridiem.toLowerCase() === "p" ? 12 : 0);
  }
  return fromFields(
    year!,
    monthFirst ? first : second,
    monthFirst ? second : first,
    `${pad(hour)}:${mm}:${ss}`,
    zone,
  );
}

function parseUrls(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,;]+/)
    .map((u) => u.trim())
    .filter((u) => u.length > 0);
}

/** A JSON array of links (strings or `{ url }` objects), or links split on spaces and commas. */
export function parseUrlList(raw: string | undefined): string[] {
  const text = raw?.trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    const urls = parsed.map((item: unknown) => {
      if (typeof item === "string") return item.trim();
      if (item && typeof item === "object") {
        const { url, src } = item as { url?: unknown; src?: unknown };
        if (typeof url === "string") return url.trim();
        if (typeof src === "string") return src.trim();
      }
      return "";
    });
    return [...new Set(urls.filter((u) => u.length > 0))];
  }
  return [...new Set(parseUrls(text))];
}

const MAX_IMPORTED_ATTRIBUTES = 10;

/** A `review_attribute` key from a vendor's name: lower case, `_` for anything else. */
function attributeKeyOf(name: string): string | null {
  const key = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+/, "")
    .slice(0, 49)
    .replace(/_+$/, "");
  return key || null;
}

/** `skin_type` becomes `Skin type`. Column names lose their case when the CSV is read. */
function labelFromColumn(suffix: string): string {
  const words = suffix.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A choice list (`["a","b"]`) when the picks fit one, else the picks joined with commas. */
function attributeValue(raw: unknown): string | null {
  if (typeof raw === "string") return raw.trim() || null;
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  if (typeof raw === "boolean") return raw ? "Yes" : "No";
  if (!Array.isArray(raw)) return null;
  const picks = [...new Set(raw.map(attributeValue).filter((v): v is string => v !== null))];
  if (picks.length <= 1) return picks[0] ?? null;
  return picks.length <= 5 && picks.every((p) => p.length <= 40)
    ? JSON.stringify(picks)
    : picks.join(", ");
}

function attribute(
  name: string,
  label: string,
  raw: unknown,
  numericScale?: number,
): ImportedAttribute | null {
  const attributeKey = attributeKeyOf(name);
  const valueText = attributeValue(raw);
  const attributeLabel = label.trim();
  if (!attributeKey || !valueText || !attributeLabel) return null;
  return {
    attributeKey,
    attributeLabel,
    valueText,
    ...(numericScale === undefined ? {} : { numericScale }),
  };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Okendo's `attributes` JSON: `[{ title, value, type }]`, or a plain `{ title: value }` object. */
function jsonAttributes(text: string | undefined): ImportedAttribute[] {
  if (!text?.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (isObject(parsed))
    return Object.entries(parsed).flatMap(([name, value]) => attribute(name, name, value) ?? []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(isObject).flatMap((item) => {
    const name = [item.title, item.name, item.label, item.key].find(
      (v): v is string => typeof v === "string" && v.trim() !== "",
    );
    if (!name) return [];
    const value = item.value ?? item.values;
    const scale =
      typeof item.type === "string" &&
      /range|scale|slider/i.test(item.type) &&
      Number.isInteger(value) &&
      (value as number) >= 1 &&
      (value as number) <= 5
        ? (value as number)
        : undefined;
    return attribute(name, name, value, scale) ?? [];
  });
}

/** Columns named `<prefix><name>` (Okendo `attribute_fit`, Yotpo `cf_age_range`). */
function columnAttributes(
  record: Readonly<Record<string, string>>,
  prefix: RegExp,
): ImportedAttribute[] {
  return Object.entries(record).flatMap(([column, value]) => {
    const suffix = prefix.exec(column)?.[1];
    return suffix ? (attribute(suffix, labelFromColumn(suffix), value) ?? []) : [];
  });
}

/** The first answer for each key, at most as many as a review holds. */
function attributeField(
  attributes: readonly ImportedAttribute[],
): Pick<NormalizedImportRow, "customAttributes"> {
  const seen = new Set<string>();
  const kept = attributes
    .filter(({ attributeKey }) => !seen.has(attributeKey) && seen.add(attributeKey))
    .slice(0, MAX_IMPORTED_ATTRIBUTES);
  return kept.length ? { customAttributes: kept } : {};
}

function videoField(raw: string | undefined): Pick<NormalizedImportRow, "videoUrls"> {
  const videoUrls = parseUrlList(raw);
  return videoUrls.length ? { videoUrls } : {};
}

function productNameField(
  isStore: boolean,
  raw: string | undefined,
): Pick<NormalizedImportRow, "productName"> {
  const productName = isStore ? null : cleanProductName(raw);
  return productName ? { productName } : {};
}

const verifiedBuyer = /^(?:verified[-_ ]?(?:buyer|purchase|owner)|buyer|true|t|yes|y|1)$/i;

/** Okendo `isRecommended` as a `recommended` answer. Anything but a clear yes or no is left out. */
function recommendation(raw: string | undefined): ImportedAttribute[] {
  const value = raw?.trim() ?? "";
  const answer = /^(?:true|t|yes|y|1)$/i.test(value)
    ? "Yes"
    : /^(?:false|f|no|n|0)$/i.test(value)
      ? "No"
      : null;
  return answer
    ? [{ attributeKey: "recommended", attributeLabel: "Would recommend", valueText: answer }]
    : [];
}

/** The first of these columns with a value; undefined when the export has none of them. */
export function columnValue(
  record: Readonly<Record<string, string | undefined>>,
  ...columns: readonly string[]
): string | undefined {
  const present = columns.filter((column) => Object.hasOwn(record, column));
  return present.length === 0 ? undefined : (present.map((c) => record[c]).find(Boolean) ?? "");
}

/** The status of a row. If an export has two status columns, the one that holds it back counts. */
export function statusValue(
  record: Readonly<Record<string, string | undefined>>,
  ...columns: readonly string[]
): string | undefined {
  // A timed pending state must never outrank a stronger hold in another column.
  let pending: string | undefined;
  let unknown: string | undefined;
  for (const column of columns) {
    const value = record[column];
    if (!value) continue;
    const { kind } = classifyImportStatus(value, { allowFeaturedAsPublished: true });
    if (kind === "published") continue;
    if (kind === "held_back" || kind === "deleted") return value;
    if (kind === "pending") pending ??= value;
    else unknown ??= value;
  }
  return unknown ?? pending ?? columnValue(record, ...columns);
}

/** Only the vendor's status label, before importer holds and legacy defaults. */
export function explicitImportStatus(
  raw: string | undefined,
): NormalizedImportRow["sourceStatus"] | undefined {
  return explicitCsvImportStatus(raw);
}

function clampRating(raw: string | undefined): number {
  const trimmed = (raw ?? "").trim();
  if (!/^[1-5](?:\.0+)?$/.test(trimmed)) return 0;
  return Number(trimmed);
}

/** One CSV record, keyed by `csvColumn`, to a row; null drops the record. */
export type CsvRecordNormalizer = (
  record: Readonly<Record<string, string>>,
) => NormalizedImportRow | null;

export const normalizeJudgemeRecord: CsvRecordNormalizer = guarded((r) => {
  const body = r.body ?? "";
  const rating = clampRating(r.rating);
  if (rating === 0) return null;
  const productId = r.product_id || null;
  const productHandle = r.product_handle || null;
  const isStore = explicitStoreReview("import_judgeme", r) || (!productId && !productHandle);
  return {
    source: "import_judgeme",
    sourceId: r.id || null,
    subjectKind: isStore ? "store" : "product",
    productId: isStore ? null : productId,
    productHandle: isStore ? null : productHandle,
    sku: null,
    title: r.title || null,
    body,
    rating,
    ...isoDate(r.review_date || r.date),
    authorName: r.reviewer_name || r.name || null,
    authorEmail: r.reviewer_email || r.email || null,
    sourceStatus: normalizeCsvImportStatus(statusValue(r, "status", "curated")),
    replyBody: r.reply || null,
    replyDate: parseCsvTimestamp(r.reply_date),
    ...replyVisibility("judgeme", r),
    imageUrls: parseUrls(r.picture_urls || r.images),
    vendorVerifiedClaim: verifiedBuyer.test(
      (r.verified || r.verified_buyer || r.verified_purchase || r.is_verified || "").trim(),
    ),
    ...productNameField(isStore, r.product_title || r.product_name),
    ...videoField(r.video_url || r.video_urls),
  };
});

export const normalizeOkendoRecord: CsvRecordNormalizer = guarded((r) => {
  const body = r.body ?? "";
  const rating = clampRating(r.rating);
  if (rating === 0) return null;
  const handle = r.handle || null;
  const productId = okendoProductId(r.productid || r.product_id || "") || null;
  const sku = r.sku || null;
  const isStore = explicitStoreReview("import_okendo", r) || (!handle && !productId && !sku);
  return {
    source: "import_okendo",
    sourceId: r.reviewid || r.id || null,
    subjectKind: isStore ? "store" : "product",
    productId: isStore ? null : productId,
    productHandle: isStore ? null : handle,
    sku: isStore ? null : sku,
    productName: isStore ? null : cleanProductName(r.productname || r.product_name),
    title: r.title || null,
    body,
    rating,
    ...isoDate(r.datecreated || r.date_created),
    authorName: r.name || r.reviewername || r.reviewer_name || null,
    authorEmail: r.email || r.revieweremail || r.reviewer_email || null,
    sourceStatus: normalizeCsvImportStatus(columnValue(r, "status")),
    replyBody: r.reply || null,
    replyDate: parseCsvTimestamp(r.replydatecreated || r.replydate),
    ...replyVisibility("okendo", r),
    imageUrls: parseUrlList(r.imageurls || r.image_urls),
    vendorVerifiedClaim: verifiedBuyer.test((r.isverifiedbuyer || r.isverified || "").trim()),
    ...attributeField([
      ...columnAttributes(r, /^attribute[_:]+(.+)$/),
      ...jsonAttributes(r.attributes),
      ...recommendation(r.isrecommended),
    ]),
    ...videoField(r.videourls || r.video_urls),
  };
});

export const normalizeTrustpilotRecord: CsvRecordNormalizer = withRecordHolds((r) => {
  const body = r.body || r.text || "";
  const rating = clampRating(r.rating || r.stars);
  if (!body || rating === 0) return null;
  const sku = r.sku || null;
  const productHandle = r.product_handle || r.handle || null;
  const productId = r.product_id || null;
  const isStore = !sku && !productHandle && !productId;
  return {
    source: "import_trustpilot",
    sourceId: r.review_id || r.id || null,
    subjectKind: isStore ? "store" : "product",
    productId,
    productHandle,
    sku,
    title: r.title || null,
    body,
    rating,
    ...legacyDates("import_trustpilot", r.created_at || r.date, r.reply_date),
    authorName: r.consumer_name || r.name || null,
    authorEmail: r.consumer_email || r.email || null,
    ...csvStatus(statusValue(r, "status")),
    replyBody: r.reply || r.company_reply || null,
    replyIsPublic: undefined,
    imageUrls: parseUrls(r.image_urls),
    vendorVerifiedClaim: (r.is_verified ?? "").toLowerCase() === "true",
  };
});

/** A missing date imports as now. A date that is present but unreadable marks the row. */
function isoDate(
  raw: string | undefined,
): Pick<NormalizedImportRow, "submittedAt" | "invalidDate"> {
  const submittedAt = parseCsvTimestamp(raw);
  return {
    submittedAt: submittedAt ?? new Date(0),
    ...(raw?.trim() && !submittedAt ? { invalidDate: true as const } : {}),
  };
}

/**
 * The review and reply dates of a secondary importer. A missing review date imports as now. A
 * date that is present but unreadable marks the row, so the import refuses it with `invalid_date`.
 */
function legacyDates(
  source: keyof typeof LEGACY_DAY_ORDER,
  submitted: string | undefined,
  replied: string | undefined,
): Pick<NormalizedImportRow, "submittedAt" | "replyDate" | "invalidDate"> {
  const submittedAt = parseLegacyDate(submitted, LEGACY_DAY_ORDER[source]);
  return {
    submittedAt: submittedAt ?? new Date(0),
    replyDate: parseLegacyDate(replied, LEGACY_DAY_ORDER[source]),
    ...(submitted?.trim() && !submittedAt ? { invalidDate: true as const } : {}),
  };
}

function isTruthy(raw: string | undefined): boolean {
  const s = (raw ?? "").trim().toLowerCase();
  return ["true", "t", "yes", "y", "1", "verified"].includes(s);
}

const replyPermissionColumns = {
  judgeme: ["reply_is_public", "reply_public", "replyispublic"],
  okendo: ["replyispublic", "reply_is_public"],
  yotpo: ["comment_public", "comment_is_public"],
} as const;

const allReplyPermissions = [...new Set(Object.values(replyPermissionColumns).flat())];

// Archway migration annotations can restrict publication. They cannot grant it.
const emailOnlyColumns = [
  "reply_email_only",
  "replyemailonly",
  "comment_email_only",
  "commentemailonly",
];
const emailOnly = /^email[ _-]?only$/i;
const restricted = /^(?:false|f|no|n|0|private)$/i;

export function replyPermission(
  vendor: keyof typeof replyPermissionColumns,
  record: Readonly<Record<string, string>>,
): "public" | "private" | "unconfirmed" | "email_only" | "email_conflict" {
  let declared = false;
  let denied = false;
  for (const name of emailOnlyColumns) {
    if (!Object.hasOwn(record, name)) continue;
    const value = record[name]?.trim() ?? "";
    if (/^(?:true|t|yes|y|1)$/i.test(value) || emailOnly.test(value)) declared = true;
    else if (/^(?:false|f|no|n|0)$/i.test(value)) denied = true;
    else return "email_conflict";
  }
  const fields = allReplyPermissions.filter((name) => Object.hasOwn(record, name));
  if (declared || fields.some((name) => emailOnly.test(record[name]?.trim() ?? ""))) {
    const consistent = fields.every((name) => {
      const value = record[name]?.trim() ?? "";
      return restricted.test(value) || emailOnly.test(value);
    });
    return !denied && consistent ? "email_only" : "email_conflict";
  }
  // An unexpected alias may contradict consent but cannot grant it by itself.
  if (!replyPermissionColumns[vendor].some((name) => Object.hasOwn(record, name)))
    return "unconfirmed";
  if (fields.every((name) => /^(?:true|t|yes|y|1|public)$/i.test(record[name]?.trim() ?? "")))
    return "public";
  if (fields.every((name) => restricted.test(record[name]?.trim() ?? ""))) return "private";
  return "unconfirmed";
}

function replyVisibility(
  vendor: keyof typeof replyPermissionColumns,
  record: Readonly<Record<string, string>>,
): Pick<NormalizedImportRow, "replyIsPublic" | "replyEmailOnly"> {
  const permission = replyPermission(vendor, record);
  if (permission === "email_only") return { replyIsPublic: false, replyEmailOnly: "declared" };
  if (permission === "email_conflict") return { replyIsPublic: false, replyEmailOnly: "conflict" };
  if (permission === "public") return { replyIsPublic: true };
  // No permission column, or only blank ones, says nothing. Any other value keeps it private.
  return {
    replyIsPublic: permission === "unconfirmed" && silentPermission(record) ? undefined : false,
  };
}

/** Every reply permission column the record names is blank or public. */
function silentPermission(record: Readonly<Record<string, string>>): boolean {
  return allReplyPermissions
    .filter((name) => Object.hasOwn(record, name))
    .every((name) => /^(?:true|t|yes|y|1|public|)$/i.test(record[name]?.trim() ?? ""));
}

/**
 * Most exports name no reply permission, so their replies import as private. A person who
 * confirms those replies were public makes them public here. Any permission column that is not
 * public, and any email-only mark, still keeps the reply private.
 */
export function confirmPublicReply(
  row: NormalizedImportRow | null,
  record: Readonly<Record<string, string>>,
): NormalizedImportRow | null {
  if (!row?.replyBody || row.replyIsPublic !== undefined || row.replyEmailOnly) return row;
  // A blank cell says nothing. Only a value that is not public keeps the reply private.
  return silentPermission(record) ? { ...row, replyIsPublic: true } : row;
}

/** What the export says about who may read a reply, as a re-moderation item stores it. */
export type ImportReplyPermission = "public" | "private" | "email_only" | "unspecified";

export function importReplyPermission(
  row: Pick<NormalizedImportRow, "replyIsPublic" | "replyEmailOnly">,
): ImportReplyPermission {
  if (row.replyEmailOnly) return "email_only";
  if (row.replyIsPublic === true) return "public";
  return row.replyIsPublic === false ? "private" : "unspecified";
}

/**
 * The one rule for whether an imported reply shows on the storefront, shared by the first import
 * and by accepting an overlapping export's reply. Only an explicitly public reply shows, and
 * never one a score hold or a saved private or email-only restriction covers.
 */
export function importedReplyShown(reply: {
  readonly permission: ImportReplyPermission;
  readonly held: boolean;
  readonly restricted: boolean;
}): boolean {
  return reply.permission === "public" && !reply.held && !reply.restricted;
}

export function hasImportDisclosure(record: Readonly<Record<string, string>>): boolean {
  return Object.entries(record).some(
    ([key, value]) =>
      /incentiv|gifted|reward|disclosure|sponsored|affiliat|employee/.test(key) &&
      !!value &&
      !/^(?:0|false|no|none)$/i.test(value),
  );
}

export function importRowConflict(row: NormalizedImportRow) {
  if (row.invalidDate) return "invalid_date";
  if (row.scoreConflict) return "score_conflict";
  if (row.productConflict) return "product_conflict";
  if (row.variantConflict) return "variant_conflict";
  return null;
}

const YOTPO_SITE_REVIEWS_PRODUCT_ID = "yotpo_site_reviews";
const OKENDO_SITE_REVIEW_HANDLE = "site_review";

export function explicitStoreReview(
  source: ImportSource,
  record: Readonly<Record<string, string>>,
) {
  // An Archway annotation on a Judge.me migration copy, not a native export guarantee.
  if (source === "import_judgeme") return record.review_type?.toLowerCase() === "store_review";
  if (source === "import_yotpo")
    return (
      record.product_id?.toLowerCase() === YOTPO_SITE_REVIEWS_PRODUCT_ID ||
      /^site[ _]review$/i.test(record.review_type ?? "")
    );
  return source === "import_okendo" && record.handle?.toLowerCase() === OKENDO_SITE_REVIEW_HANDLE;
}

// A store marker must not silently discard a product reference. Check the raw
// fields because a normalized store row has already cleared its product keys.
function storeMappingConflict(source: ImportSource, record: Readonly<Record<string, string>>) {
  const siteId =
    source === "import_yotpo" && record.product_id?.toLowerCase() === YOTPO_SITE_REVIEWS_PRODUCT_ID;
  const siteHandle =
    source === "import_okendo" && record.handle?.toLowerCase() === OKENDO_SITE_REVIEW_HANDLE;
  return (
    (!!record.product_id && !siteId) ||
    (!!record.handle && !siteHandle) ||
    !!record.productid ||
    !!record.product_handle ||
    !!record.producthandle ||
    !!record.sku ||
    !!record.product_sku ||
    !!record.productsku ||
    /^product[ _]review$/i.test(record.review_type ?? "") ||
    (source === "import_judgeme" && !!record.review_type && !explicitStoreReview(source, record))
  );
}

/** Scoreless removal rows can still carry contradictory catalog identifiers. */
export function importMapping(
  source: ImportSource,
  record: Readonly<Record<string, string>>,
  subjectKind?: NormalizedImportRow["subjectKind"],
) {
  const store = subjectKind ? subjectKind === "store" : explicitStoreReview(source, record);
  const productConflict =
    (store && storeMappingConflict(source, record)) ||
    (source === "import_okendo" &&
      !!record.productid &&
      !!record.product_id &&
      okendoProductId(record.productid) !== okendoProductId(record.product_id));
  const variants = [
    ...new Set(
      [record.variantid, record.variant_id, record.product_variant_id, record.productvariantid]
        .filter((value): value is string => !!value)
        .map((value) => (source === "import_okendo" ? okendoProductId(value) : value)),
    ),
  ];
  const variant = variants[0];
  const variantConflict = !!variant && (variants.length !== 1 || !isSafeKey(variant) || store);
  return { productConflict, variant, variantConflict };
}

function guarded(normalize: CsvRecordNormalizer): CsvRecordNormalizer {
  return (record) => {
    const row = normalize(record);
    if (!row) return null;
    // Never truncate a malformed or fractional star value into a valid score.
    const rawScore = (row.source === "import_yotpo" && record.review_score) || record.rating;
    if (!/^[1-5](?:\.0+)?$/.test(rawScore ?? "")) return null;
    const scoreConflict =
      row.source === "import_yotpo" &&
      !!record.review_score &&
      !!record.rating &&
      (!/^[1-5](?:\.0+)?$/.test(record.rating) || Number(record.rating) !== row.rating);
    const ratingOnly = !row.body;
    if (ratingOnly) {
      // A missing text column may be the wrong export. Only accept an explicitly empty
      // field, a stable vendor ID, a date and an unambiguous subject.
      const hasBody =
        Object.hasOwn(record, "body") ||
        (row.source === "import_yotpo" && Object.hasOwn(record, "review_content"));
      const explicitStore = explicitStoreReview(row.source, record);
      if (
        !hasBody ||
        !row.sourceId ||
        !isSafeKey(row.sourceId) ||
        row.submittedAt.getTime() <= 0 ||
        (!row.productId && !explicitStore)
      )
        return null;
    }
    const status =
      row.source === "import_yotpo"
        ? statusValue(record, "review_status", "status")
        : row.source === "import_judgeme"
          ? statusValue(record, "status", "curated")
          : columnValue(record, "status");
    const hasPublishedFlag = row.source === "import_yotpo" && !!record.published;
    const visibilityUnconfirmed = hasPublishedFlag
      ? !!status && isUnconfirmedCsvImportStatus(status)
      : isUnconfirmedCsvImportStatus(status);
    const { productConflict, variant, variantConflict } = importMapping(
      row.source,
      record,
      row.subjectKind,
    );
    return importHolds(
      {
        ...row,
        ...(ratingOnly ? { ratingOnly: true } : {}),
        ...(variantConflict ? { variantConflict: true } : variant ? { variantId: variant } : {}),
        ...(productConflict ? { productConflict: true } : {}),
        ...(scoreConflict ? { scoreConflict: true } : {}),
      },
      record,
      visibilityUnconfirmed,
    );
  };
}

/** The status of a row and whether it confirms anything. See `normalizeCsvImportStatus`. */
function csvStatus(
  raw: string | undefined,
): Pick<NormalizedImportRow, "sourceStatus" | "visibilityUnconfirmed"> {
  return {
    sourceStatus: normalizeCsvImportStatus(raw),
    ...(isUnconfirmedCsvImportStatus(raw) ? { visibilityUnconfirmed: true as const } : {}),
  };
}

/**
 * The holds every CSV format applies from the record itself. A review with no confirmed status,
 * a disclosure column or a restrictive yes/no column stays offline until a person publishes it.
 * Typed affiliation and incentive evidence is kept. Unrecognized text can veto publication but
 * never becomes a label or an incentive grant.
 */
function importHolds(
  row: NormalizedImportRow,
  record: Readonly<Record<string, string>>,
  visibilityUnconfirmed: boolean,
): NormalizedImportRow {
  const { visibilityUnconfirmed: _, ...base } = row;
  const affiliation = record.affiliation?.trim().toLowerCase();
  const incentiveKind = record.incentive_kind?.trim().toLowerCase();
  const offered = row.sourceStatus === "published" || row.sourceStatus === "pending";
  const flagged = restrictiveFlagHold(record);
  return {
    ...base,
    ...(affiliation === "employee" || affiliation === "affiliated" ? { affiliation } : {}),
    ...(incentiveKind === "points" ||
    incentiveKind === "coupon" ||
    incentiveKind === "product" ||
    incentiveKind === "free_product"
      ? { incentiveKind }
      : {}),
    ...(visibilityUnconfirmed ? { visibilityUnconfirmed: true } : {}),
    ...(offered && flagged
      ? { sourceStatus: flagged }
      : offered && (visibilityUnconfirmed || hasImportDisclosure(record))
        ? { sourceStatus: "hidden" as const }
        : {}),
  };
}

/** A secondary format's reader with the record holds every format applies. */
export function withRecordHolds(normalize: CsvRecordNormalizer): CsvRecordNormalizer {
  return (record) => {
    const row = normalize(record);
    return row && importHolds(row, record, row.visibilityUnconfirmed === true);
  };
}

export interface VendorFields {
  readonly sourceId: string;
  readonly productId: string;
  readonly productHandle: string;
  readonly sku: string;
  readonly rating: string;
  readonly title: string;
  readonly body: string;
  readonly authorName: string;
  readonly authorEmail: string;
  readonly submittedAt: string;
  readonly verified: string;
  /** Undefined when the export has no status column. */
  readonly status: string | undefined;
  readonly replyBody: string;
  readonly replyDate: string;
  /** True only when the export's reply column itself says the reply is public. */
  readonly replyIsPublic?: boolean;
  readonly mediaUrls: readonly string[];
  /** The export has a text column and this row left it empty: a rating without words. */
  readonly bodyColumnEmpty?: boolean;
}

/** Shared shaping for vendor rows. Low-star rows are kept: only unparseable rows are dropped. */
export function toNormalizedRow(
  source: ImportSource,
  f: VendorFields,
  isStoreReview: boolean,
): NormalizedImportRow | null {
  const rating = clampRating(f.rating);
  if (rating === 0) return null;
  const isStore = isStoreReview || (!f.productId && !f.productHandle && !f.sku);
  const dates =
    source === "import_yotpo"
      ? {
          ...isoDate(f.submittedAt),
          replyDate: f.replyDate ? parseCsvTimestamp(f.replyDate) : null,
        }
      : Object.hasOwn(LEGACY_DAY_ORDER, source)
        ? legacyDates(source as keyof typeof LEGACY_DAY_ORDER, f.submittedAt, f.replyDate)
        : null;
  if (!dates) return null;
  // Yotpo rating-only rows are checked in `guarded`. Elsewhere a rating without words needs the
  // same evidence: an empty text column, a stable vendor ID, a readable date and a subject.
  const ratingOnly =
    !f.body &&
    source !== "import_yotpo" &&
    !!f.bodyColumnEmpty &&
    isSafeKey(f.sourceId) &&
    dates.submittedAt.getTime() > 0 &&
    (isStoreReview || !isStore);
  if (!f.body && source !== "import_yotpo" && !ratingOnly) return null;
  return {
    source,
    sourceId: f.sourceId || null,
    subjectKind: isStore ? "store" : "product",
    productId: isStore ? null : f.productId || null,
    productHandle: isStore ? null : f.productHandle || null,
    sku: isStore ? null : f.sku || null,
    title: f.title || null,
    body: f.body,
    rating,
    ...dates,
    authorName: f.authorName || null,
    authorEmail: f.authorEmail || null,
    ...csvStatus(f.status),
    replyBody: f.replyBody || null,
    replyIsPublic: f.replyBody && f.replyIsPublic === true ? true : undefined,
    imageUrls: f.mediaUrls,
    vendorVerifiedClaim: isTruthy(f.verified),
    ...(ratingOnly ? { ratingOnly: true } : {}),
  };
}

/** PowerReviews CSV export (`review_id`, `page_id`, `headline`, `comments`, `nickname`, ...). */
export const normalizePowerReviewsRecord: CsvRecordNormalizer = withRecordHolds((r) =>
  toNormalizedRow(
    "import_powerreviews",
    {
      sourceId: r.review_id || r.pr_review_id || "",
      productId: r.page_id || r.merchant_product_id || r.product_id || "",
      productHandle: r.product_handle || "",
      sku: r.sku || r.upc || "",
      rating: r.rating ?? "",
      title: r.headline || r.title || "",
      body: r.comments || r.body || "",
      bodyColumnEmpty:
        !(r.comments || r.body) && (Object.hasOwn(r, "comments") || Object.hasOwn(r, "body")),
      authorName: r.nickname || r.author_name || "",
      authorEmail: r.email || "",
      submittedAt: r.created_date || r.created_at || "",
      verified: r.is_verified_buyer || r.verified_buyer || "",
      status: columnValue(r, "status"),
      replyBody: r.merchant_response || "",
      replyDate: r.merchant_response_date || "",
      mediaUrls: parseUrls(r.media_urls),
    },
    false,
  ),
);

/**
 * Yotpo CSV export. Yotpo documents headers such as `Review Score` and `Reviewer Display Name`;
 * older exports have `review_score` and `display_name`.
 */
export const normalizeYotpoRecord: CsvRecordNormalizer = guarded((r) => {
  const productId = r.product_id || "";
  const published = columnValue(r, "published");
  const reviewStatus = statusValue(r, "review_status", "status");
  let status = reviewStatus ?? published;
  if (published) {
    // A pending review can publish at the deadline. A negative or unclear flag cannot.
    if (/^(?:true|t|yes|y|1)$/i.test(published)) status = reviewStatus || "published";
    else if (
      !reviewStatus ||
      ["pending", "published"].includes(normalizeCsvImportStatus(reviewStatus))
    )
      status = "hidden";
  }
  const row = toNormalizedRow(
    "import_yotpo",
    {
      sourceId: r.review_id || "",
      productId,
      productHandle: r.product_handle || "",
      sku: r.product_sku || r.sku || "",
      rating: r.review_score || r.rating || "",
      title: r.review_title || r.title || "",
      body: r.review_content || r.body || "",
      authorName: r.reviewer_display_name || r.display_name || r.author_name || "",
      authorEmail: r.reviewer_email || r.email || "",
      submittedAt: r.review_creation_date || r.date || r.created_at || "",
      verified: r.verified_buyer || String(/^verified[ _]buyer$/i.test(r.reviewer_type ?? "")),
      status,
      replyBody: r.comment_content || "",
      replyDate: r.comment_date || r.comment_created_at || "",
      mediaUrls: parseUrls(r.published_image_url || r.published_image_urls),
    },
    explicitStoreReview("import_yotpo", r),
  );
  return (
    row && {
      ...row,
      ...replyVisibility("yotpo", r),
      ...productNameField(row.subjectKind === "store", r.product_title || r.product_name),
      ...attributeField(columnAttributes(r, /^cf_+(.+)$/)),
      ...videoField(r.published_video_url || r.published_video_urls),
    }
  );
});

// Loox, Junip, Klaviyo Reviews and REVIEWS.io exports. They share `toNormalizedRow` and the
// record holds above, so every CSV format reads status, replies and disclosures the same way.

type CsvRecord = Readonly<Record<string, string>>;

interface VendorRow {
  readonly fields: VendorFields;
  readonly isStoreReview: boolean;
}

function pick(r: CsvRecord, ...keys: string[]): string {
  for (const key of keys) {
    const value = r[key];
    if (value) return value;
  }
  return "";
}

/** The review text, and whether the export has a text column that this row left empty. */
function bodyOf(r: CsvRecord, ...keys: string[]): Pick<VendorFields, "body" | "bodyColumnEmpty"> {
  const body = pick(r, ...keys);
  return { body, bodyColumnEmpty: !body && keys.some((key) => Object.hasOwn(r, key)) };
}

function urlsFromJson(text: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const urls: string[] = [];
  for (const item of parsed) {
    if (typeof item === "string") urls.push(item.trim());
    else if (item && typeof item === "object") {
      const { url, src } = item as { url?: unknown; src?: unknown };
      if (typeof url === "string") urls.push(url.trim());
      else if (typeof src === "string") urls.push(src.trim());
    }
  }
  return urls.filter((u) => u.length > 0);
}

function mediaUrls(r: CsvRecord, ...keys: string[]): string[] {
  const seen = new Set<string>();
  for (const key of keys) {
    const raw = (r[key] ?? "").trim();
    if (!raw) continue;
    const urls =
      (raw.startsWith("[") ? urlsFromJson(raw) : null) ??
      raw.split(/[\s,;|]+/).filter((u) => u.length > 0);
    for (const url of urls) seen.add(url);
  }
  return [...seen];
}

const STORE_REVIEW_TYPES = new Set(["store", "shop", "site", "company", "merchant"]);

function isStoreType(raw: string): boolean {
  return STORE_REVIEW_TYPES.has(raw.trim().toLowerCase());
}

function looxRow(r: CsvRecord): VendorRow {
  return {
    fields: {
      sourceId: pick(r, "id", "review_id"),
      productId: pick(r, "productid", "product_id"),
      productHandle: pick(r, "handle", "product_handle"),
      sku: pick(r, "sku"),
      rating: pick(r, "rating"),
      title: pick(r, "title"),
      ...bodyOf(r, "review", "body"),
      authorName: pick(r, "nickname", "author", "full_name"),
      authorEmail: pick(r, "email"),
      submittedAt: pick(r, "date", "created_at"),
      verified: pick(r, "verified_purchase", "verified"),
      status: statusValue(r, "status"),
      replyBody: pick(r, "reply"),
      replyDate: pick(r, "reply_date"),
      mediaUrls: mediaUrls(r, "img", "photo_url", "photo_urls"),
    },
    isStoreReview: false,
  };
}

function junipRow(r: CsvRecord): VendorRow {
  return {
    fields: {
      sourceId: pick(r, "id"),
      productId: pick(r, "product_id"),
      productHandle: pick(r, "product_handle"),
      sku: pick(r, "sku"),
      rating: pick(r, "rating"),
      title: pick(r, "title"),
      ...bodyOf(r, "body"),
      authorName: pick(r, "customer_name", "author_name"),
      authorEmail: pick(r, "customer_email", "author_email"),
      submittedAt: pick(r, "created_at"),
      verified: pick(r, "verified_buyer", "verified"),
      status: statusValue(r, "state", "status"),
      replyBody: pick(r, "reply", "merchant_reply"),
      replyDate: pick(r, "reply_created_at", "reply_date"),
      mediaUrls: mediaUrls(r, "photo_urls", "media_urls"),
    },
    isStoreReview: isStoreType(pick(r, "review_type", "type")),
  };
}

function klaviyoRow(r: CsvRecord): VendorRow {
  // `public_reply` names the reply Klaviyo showed on the site. A plain `reply` says nothing.
  const publicReply = pick(r, "public_reply");
  return {
    fields: {
      sourceId: pick(r, "id"),
      productId: pick(r, "product_id"),
      productHandle: pick(r, "product_handle"),
      sku: pick(r, "sku"),
      rating: pick(r, "rating"),
      title: pick(r, "title"),
      ...bodyOf(r, "content", "body"),
      authorName: pick(r, "author"),
      authorEmail: pick(r, "email"),
      submittedAt: pick(r, "created_at"),
      verified: pick(r, "verified"),
      status: statusValue(r, "state", "status"),
      replyBody: publicReply || pick(r, "reply"),
      replyDate: pick(r, "replied_at", "public_reply_created_at", "reply_date"),
      replyIsPublic: !!publicReply,
      mediaUrls: mediaUrls(r, "image_urls", "images", "media_urls"),
    },
    isStoreReview: isStoreType(pick(r, "review_type")),
  };
}

function reviewsIoRow(r: CsvRecord): VendorRow {
  const productReviewId = pick(r, "id", "product_review_id");
  const storeReviewId = pick(r, "store_review_id");
  return {
    fields: {
      sourceId: productReviewId || storeReviewId,
      productId: pick(r, "product_id"),
      productHandle: pick(r, "product_handle"),
      sku: pick(r, "sku"),
      rating: pick(r, "rating"),
      title: pick(r, "title"),
      ...bodyOf(r, "review", "comments", "body"),
      authorName: pick(r, "author", "reviewer_name", "name"),
      authorEmail: pick(r, "email", "reviewer_email"),
      submittedAt: pick(r, "date_created", "created_at", "date"),
      verified: pick(r, "verified_buyer", "verified"),
      status: statusValue(r, "status"),
      replyBody: pick(r, "reply", "company_reply"),
      replyDate: pick(r, "reply_date"),
      mediaUrls: mediaUrls(r, "images", "photo_urls"),
    },
    // A company-review export carries `store_review_id` and no product review ID.
    isStoreReview: isStoreType(pick(r, "review_type")) || (!productReviewId && !!storeReviewId),
  };
}

function recordNormalizer(
  source: ImportSource,
  toVendorRow: (r: CsvRecord) => VendorRow,
): CsvRecordNormalizer {
  return withRecordHolds((record) => {
    const { fields, isStoreReview } = toVendorRow(record);
    return toNormalizedRow(source, fields, isStoreReview);
  });
}

export const normalizeLooxRecord = recordNormalizer("import_loox", looxRow);
export const normalizeJunipRecord = recordNormalizer("import_junip", junipRow);
export const normalizeKlaviyoRecord = recordNormalizer("import_klaviyo", klaviyoRow);
export const normalizeReviewsIoRecord = recordNormalizer("import_reviewsio", reviewsIoRow);

/**
 * Product sampling (seeding) campaigns. Pure and browser-safe, so Studio validates with the exact
 * rules the API enforces.
 *
 * FTC 16 CFR 465.5: a campaign collects reviews for a free product. It can never ask for, require
 * or filter by a rating. The campaign shape has no such field, and any unknown key is refused, so
 * a `minRating` or `requirePositive` field cannot be added through the API.
 */
import { isSingleEmailAddress, normalizeEmail } from "./email-address.ts";
import {
  FREE_PRODUCT_DISCLOSURE_TEXT,
  isRatingGatedCopy,
  type DisclosureProblem,
} from "./incentive-disclosure.ts";
import { isSafeKey } from "./safe-key.ts";

export const CAMPAIGN_STATUSES = ["draft", "active", "completed", "cancelled"] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const RECIPIENT_STATUSES = [
  "enrolled",
  "shipped",
  "invited",
  "submitted",
  "opted_out",
] as const;
export type RecipientStatus = (typeof RECIPIENT_STATUSES)[number];

export const CAMPAIGN_TRANSITIONS: Readonly<Record<CampaignStatus, readonly CampaignStatus[]>> = {
  draft: ["active", "cancelled"],
  active: ["completed", "cancelled"],
  completed: [],
  cancelled: [],
};

/** A resubmission keeps the recipient `submitted`. */
export const RECIPIENT_TRANSITIONS: Readonly<Record<RecipientStatus, readonly RecipientStatus[]>> =
  {
    enrolled: ["shipped", "opted_out"],
    shipped: ["invited", "opted_out"],
    invited: ["submitted", "opted_out"],
    submitted: ["submitted"],
    opted_out: [],
  };

export const CAMPAIGN_ACTIONS = ["activate", "complete", "cancel"] as const;
export type CampaignAction = (typeof CAMPAIGN_ACTIONS)[number];

const ACTION_TARGET: Readonly<Record<CampaignAction, CampaignStatus>> = {
  activate: "active",
  complete: "completed",
  cancel: "cancelled",
};

export function isCampaignAction(value: unknown): value is CampaignAction {
  return typeof value === "string" && (CAMPAIGN_ACTIONS as readonly string[]).includes(value);
}

export function canCampaignTransition(from: CampaignStatus, to: CampaignStatus): boolean {
  return CAMPAIGN_TRANSITIONS[from].includes(to);
}

export function canRecipientTransition(from: RecipientStatus, to: RecipientStatus): boolean {
  return RECIPIENT_TRANSITIONS[from].includes(to);
}

/** The status the action leads to, or null when the campaign is not in a state that allows it. */
export function campaignTransition(
  from: CampaignStatus,
  action: CampaignAction,
): CampaignStatus | null {
  const to = ACTION_TARGET[action];
  return canCampaignTransition(from, to) ? to : null;
}

/** The campaign accepts new recipients while it is a draft or active. */
export function campaignAcceptsRecipients(status: CampaignStatus): boolean {
  return status === "draft" || status === "active";
}

/** A review link works while the campaign runs or after it completes, never after a cancel. */
export function campaignAcceptsSubmissions(status: CampaignStatus): boolean {
  return status === "active" || status === "completed";
}

export const MAX_RECIPIENTS_PER_BATCH = 500;
export const MAX_CAMPAIGN_PRODUCTS = 50;
export const MAX_CAMPAIGN_NAME_CHARS = 120;
export const MAX_PRODUCT_ID_CHARS = 128;
export const MAX_REFERENCE_CHARS = 128;
export const DEFAULT_INVITE_DELAY_DAYS = 7;
export const MAX_INVITE_DELAY_DAYS = 60;
export const SAMPLING_INVITE_MAX_ATTEMPTS = 5;
/** The address is erased this long after the last event on the recipient. */
export const SAMPLING_EMAIL_RETENTION_DAYS = 90;
/** The recipient row is deleted this long after enrollment. */
export const SAMPLING_ROW_RETENTION_DAYS = 365;

export { FREE_PRODUCT_DISCLOSURE_TEXT };

const CONTROL_CHARS = /\p{Cc}/u;

/**
 * The closed catalog of FTC 16 CFR 465.5 free-product disclosures a campaign may show. A campaign
 * picks one by id; free text is accepted only when it is one of these texts, so no unvetted prose
 * ever reaches a reviewer or a published review.
 */
export const SAMPLING_DISCLOSURE_PRESETS = {
  standard: FREE_PRODUCT_DISCLOSURE_TEXT,
  complimentary_sample:
    "Reviewer received a complimentary product sample in exchange for an honest review.",
  free_product_honest_review:
    "Reviewer received this product for free in exchange for an honest review.",
  free_product_shipping_paid:
    "Reviewer received a free product in exchange for an honest review (reviewer paid shipping only).",
} as const satisfies Readonly<Record<string, string>>;

export type SamplingDisclosurePresetId = keyof typeof SAMPLING_DISCLOSURE_PRESETS;
export type SamplingDisclosureText =
  (typeof SAMPLING_DISCLOSURE_PRESETS)[SamplingDisclosurePresetId];

export const SAMPLING_DISCLOSURE_PRESET_IDS = Object.keys(
  SAMPLING_DISCLOSURE_PRESETS,
) as readonly SamplingDisclosurePresetId[];

export function isSamplingDisclosurePresetId(value: unknown): value is SamplingDisclosurePresetId {
  return typeof value === "string" && Object.hasOwn(SAMPLING_DISCLOSURE_PRESETS, value);
}

/** Trim, one space between words, no trailing period, case-folded: the key a preset is matched by. */
function presetKey(text: string): string {
  return text.trim().replace(/\s+/g, " ").replace(/\.$/, "").toLowerCase();
}

const PRESET_BY_KEY: ReadonlyMap<string, SamplingDisclosurePresetId> = new Map(
  SAMPLING_DISCLOSURE_PRESET_IDS.map((id) => [presetKey(SAMPLING_DISCLOSURE_PRESETS[id]), id]),
);

/** The preset a disclosure text spells, or null for any other text. */
export function samplingDisclosurePresetFor(text: string): SamplingDisclosurePresetId | null {
  return PRESET_BY_KEY.get(presetKey(text)) ?? null;
}

export type SamplingDisclosureProblem =
  DisclosureProblem | "missing_free_product" | "unapproved_disclosure_template";

/**
 * The first problem with a campaign disclosure, or null when it is a vetted preset. Length, then
 * markup or control characters, come first, then copy that asks for or rewards a rating
 * (`rating_gated`). Any other text that is not a preset is `missing_free_product` when it never
 * names a free product, else `unapproved_disclosure_template`.
 */
export function validateSamplingDisclosureText(text: string): SamplingDisclosureProblem | null {
  if (text.trim().length < 8 || text.length > 240) return "length";
  if (CONTROL_CHARS.test(text) || /<\/?[a-z!]/i.test(text)) return "markup";
  if (samplingDisclosurePresetFor(text) !== null) return null;
  if (isRatingGatedCopy(text)) return "rating_gated";
  return FREE_PRODUCT_RE.test(text) ? "unapproved_disclosure_template" : "missing_free_product";
}

/** Kept for callers that predate the preset catalog; the same rule as `validateSamplingDisclosureText`. */
export const samplingDisclosureProblem = validateSamplingDisclosureText;

/** The canonical preset text for a stored or submitted disclosure, else the standard disclosure. */
export function normalizeSamplingDisclosure(
  text: string | null | undefined,
): SamplingDisclosureText {
  const id = typeof text === "string" ? samplingDisclosurePresetFor(text) : null;
  return SAMPLING_DISCLOSURE_PRESETS[id ?? "standard"];
}

/** Only picks the error code for text that is already refused; acceptance never reads these words. */
const FREE_PRODUCT_RE = /\b(?:free|complimentary|gifted|no\s+cost|no\s+charge)\b/i;

export interface CampaignInput {
  readonly name: string;
  readonly productIds: readonly string[];
  readonly disclosureText: string;
  readonly inviteDelayDays: number;
}

export interface SamplingValidationError {
  readonly code: "invalid_command" | "unknown_field";
  readonly field: string;
  readonly reason?: string;
  /** The zero-based row of a recipient batch. */
  readonly index?: number;
}

export type SamplingValidation<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: SamplingValidationError };

const fail = (
  field: string,
  reason?: string,
  code: SamplingValidationError["code"] = "invalid_command",
  index?: number,
): { readonly ok: false; readonly error: SamplingValidationError } => ({
  ok: false,
  error: {
    code,
    field,
    ...(reason ? { reason } : {}),
    ...(index !== undefined ? { index } : {}),
  },
});

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const CAMPAIGN_KEYS: ReadonlySet<string> = new Set([
  "name",
  "productIds",
  "disclosureText",
  "disclosurePreset",
  "shippingPaidByReviewer",
  "inviteDelayDays",
]);

/**
 * Sanitizes a campaign product identifier before displaying it to shoppers in sampling forms or
 * receipts, ensuring historical or untrusted identifiers carrying prose or rating solicitation
 * never appear to buyers.
 */
export function safeSamplingProductLabel(
  productId: string | null | undefined,
  fallback = "Your item",
): string {
  const clean = typeof productId === "string" ? productId.trim() : "";
  if (!clean || !isSafeKey(clean)) return fallback;
  if (isRatingGatedCopy(clean)) {
    return fallback;
  }
  return clean;
}

/** Sanitizes a sampling campaign name before exposing it on public form payloads. */
export function safeSamplingCampaignName(
  name: string | null | undefined,
  fallback = "Product sampling",
): string {
  const clean = typeof name === "string" ? name.replace(/[\p{Cc}\s]+/gu, " ").trim() : "";
  return clean && !isRatingGatedCopy(clean) ? clean : fallback;
}

function checkName(value: unknown): SamplingValidation<string> {
  if (typeof value !== "string") return fail("name", "required");
  const name = value.trim();
  if (name.length < 1 || name.length > MAX_CAMPAIGN_NAME_CHARS || CONTROL_CHARS.test(name)) {
    return fail("name", "length");
  }
  if (isRatingGatedCopy(name)) return fail("name", "rating_gated");
  return { ok: true, value: name };
}

function checkProductIds(value: unknown): SamplingValidation<readonly string[]> {
  if (!Array.isArray(value)) return fail("productIds", "required");
  if (value.length < 1 || value.length > MAX_CAMPAIGN_PRODUCTS) return fail("productIds", "count");
  const seen = new Set<string>();
  for (const item of value) {
    if (
      typeof item !== "string" ||
      item.trim() === "" ||
      item.length > MAX_PRODUCT_ID_CHARS ||
      CONTROL_CHARS.test(item) ||
      !isSafeKey(item) ||
      isRatingGatedCopy(item)
    ) {
      return fail("productIds", "invalid_product_id");
    }
    if (seen.has(item)) return fail("productIds", "duplicate");
    seen.add(item);
  }
  return { ok: true, value: [...seen] };
}

/**
 * Resolves the three ways a request names the disclosure (`disclosurePreset`, `disclosureText`,
 * `shippingPaidByReviewer`) to one vetted preset text, or undefined when the request names none.
 * When more than one is sent they must agree, so a request never stores text it did not mean.
 */
function checkDisclosure(
  raw: Record<string, unknown>,
): SamplingValidation<SamplingDisclosureText | undefined> {
  const { disclosurePreset, disclosureText, shippingPaidByReviewer } = raw;
  let preset: SamplingDisclosurePresetId | undefined;
  if (disclosurePreset !== undefined) {
    if (!isSamplingDisclosurePresetId(disclosurePreset)) {
      return fail("disclosurePreset", "unknown_preset");
    }
    preset = disclosurePreset;
  }
  if (disclosureText !== undefined) {
    if (typeof disclosureText !== "string") return fail("disclosureText", "required");
    const problem = validateSamplingDisclosureText(disclosureText);
    if (problem) return fail("disclosureText", problem);
    const spelled = samplingDisclosurePresetFor(disclosureText)!;
    if (preset !== undefined && preset !== spelled) {
      return fail("disclosureText", "conflicts_with_preset");
    }
    preset = spelled;
  }
  if (shippingPaidByReviewer !== undefined) {
    if (typeof shippingPaidByReviewer !== "boolean") {
      return fail("shippingPaidByReviewer", "not_a_boolean");
    }
    const shippingPreset = preset === "free_product_shipping_paid";
    if (preset === undefined) {
      preset = shippingPaidByReviewer ? "free_product_shipping_paid" : "standard";
    } else if (shippingPreset !== shippingPaidByReviewer) {
      return fail("shippingPaidByReviewer", "conflicts_with_preset");
    }
  }
  return {
    ok: true,
    value: preset === undefined ? undefined : SAMPLING_DISCLOSURE_PRESETS[preset],
  };
}

function checkDelay(value: unknown): SamplingValidation<number> {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_INVITE_DELAY_DAYS
  ) {
    return fail("inviteDelayDays", "range");
  }
  return { ok: true, value };
}

function unknownKey(raw: Record<string, unknown>): string | null {
  return Object.keys(raw).find((key) => !CAMPAIGN_KEYS.has(key)) ?? null;
}

/**
 * A new campaign. Every key outside `name`, `productIds`, `disclosureText`, `disclosurePreset`,
 * `shippingPaidByReviewer` and `inviteDelayDays` is refused with `unknown_field`, so no rating gate
 * can be stored. The stored disclosure is always a `SAMPLING_DISCLOSURE_PRESETS` text.
 */
export function validateCampaignInput(raw: unknown): SamplingValidation<CampaignInput> {
  if (!isPlainRecord(raw)) return fail("campaign", "not_an_object");
  const extra = unknownKey(raw);
  if (extra !== null) return fail(extra, undefined, "unknown_field");
  const name = checkName(raw.name);
  if (!name.ok) return name;
  const productIds = checkProductIds(raw.productIds);
  if (!productIds.ok) return productIds;
  const disclosure = checkDisclosure(raw);
  if (!disclosure.ok) return disclosure;
  const delay =
    raw.inviteDelayDays === undefined
      ? ({ ok: true, value: DEFAULT_INVITE_DELAY_DAYS } as const)
      : checkDelay(raw.inviteDelayDays);
  if (!delay.ok) return delay;
  return {
    ok: true,
    value: {
      name: name.value,
      productIds: productIds.value,
      disclosureText: disclosure.value ?? FREE_PRODUCT_DISCLOSURE_TEXT,
      inviteDelayDays: delay.value,
    },
  };
}

/** A partial edit. Same keys, same rules, and at least one key. */
export function validateCampaignPatch(raw: unknown): SamplingValidation<Partial<CampaignInput>> {
  if (!isPlainRecord(raw)) return fail("campaign", "not_an_object");
  const extra = unknownKey(raw);
  if (extra !== null) return fail(extra, undefined, "unknown_field");
  const patch: {
    name?: string;
    productIds?: readonly string[];
    disclosureText?: string;
    inviteDelayDays?: number;
  } = {};
  if (raw.name !== undefined) {
    const name = checkName(raw.name);
    if (!name.ok) return name;
    patch.name = name.value;
  }
  if (raw.productIds !== undefined) {
    const productIds = checkProductIds(raw.productIds);
    if (!productIds.ok) return productIds;
    patch.productIds = productIds.value;
  }
  const disclosure = checkDisclosure(raw);
  if (!disclosure.ok) return disclosure;
  if (disclosure.value !== undefined) patch.disclosureText = disclosure.value;
  if (raw.inviteDelayDays !== undefined) {
    const delay = checkDelay(raw.inviteDelayDays);
    if (!delay.ok) return delay;
    patch.inviteDelayDays = delay.value;
  }
  if (Object.keys(patch).length === 0) return fail("campaign", "empty_patch");
  return { ok: true, value: patch };
}

export interface RecipientRow {
  readonly email: string;
  readonly productId: string;
  readonly orderReference: string | null;
  readonly shipmentReference: string | null;
}

const RECIPIENT_KEYS: ReadonlySet<string> = new Set([
  "email",
  "productId",
  "orderReference",
  "shipmentReference",
]);

function checkReference(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.length > MAX_REFERENCE_CHARS ||
    CONTROL_CHARS.test(value)
  ) {
    return undefined;
  }
  return value.trim();
}

/**
 * One batch of 1 to 500 recipients. The first row for an address wins and later rows for it are
 * dropped and counted. Every product must belong to the campaign.
 */
export function validateRecipientBatch(
  raw: unknown,
  campaignProductIds: readonly string[],
): SamplingValidation<{
  readonly rows: readonly RecipientRow[];
  readonly duplicatesInBatch: number;
}> {
  if (!Array.isArray(raw)) return fail("recipients", "required");
  if (raw.length < 1) return fail("recipients", "empty");
  if (raw.length > MAX_RECIPIENTS_PER_BATCH) return fail("recipients", "too_many");
  const allowed = new Set(campaignProductIds);
  const seen = new Set<string>();
  const rows: RecipientRow[] = [];
  let duplicatesInBatch = 0;
  for (const [index, item] of raw.entries()) {
    if (!isPlainRecord(item)) return fail("recipients", "not_an_object", "invalid_command", index);
    const extra = Object.keys(item).find((key) => !RECIPIENT_KEYS.has(key));
    if (extra !== undefined) return fail(extra, undefined, "unknown_field", index);
    if (typeof item.email !== "string")
      return fail("email", "invalid_email", "invalid_command", index);
    const email = normalizeEmail(item.email);
    if (!isSingleEmailAddress(email))
      return fail("email", "invalid_email", "invalid_command", index);
    if (typeof item.productId !== "string" || !allowed.has(item.productId)) {
      return fail("productId", "not_in_campaign", "invalid_command", index);
    }
    if (!isSafeKey(item.productId) || isRatingGatedCopy(item.productId)) {
      return fail("productId", "invalid_product_id", "invalid_command", index);
    }
    const orderReference = checkReference(item.orderReference);
    if (orderReference === undefined) {
      return fail("orderReference", "invalid_reference", "invalid_command", index);
    }
    const shipmentReference = checkReference(item.shipmentReference);
    if (shipmentReference === undefined) {
      return fail("shipmentReference", "invalid_reference", "invalid_command", index);
    }
    if (seen.has(email)) {
      duplicatesInBatch++;
      continue;
    }
    seen.add(email);
    rows.push({ email, productId: item.productId, orderReference, shipmentReference });
  }
  return { ok: true, value: { rows, duplicatesInBatch } };
}

/** Parses pasted `email,productId,orderReference` lines (a header line is skipped). */
export function parseRecipientCsv(
  text: string,
): { readonly email: string; readonly productId: string; readonly orderReference?: string }[] {
  const out: { email: string; productId: string; orderReference?: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const [email = "", productId = "", orderReference = ""] = line
      .split(",")
      .map((cell) => cell.trim());
    if (out.length === 0 && /^email$/i.test(email)) continue;
    out.push({ email, productId, ...(orderReference ? { orderReference } : {}) });
  }
  return out;
}

/** Raw funnel counts for one campaign. */
export interface CampaignCounts {
  readonly enrolled: number;
  readonly shipped: number;
  readonly invited: number;
  readonly submitted: number;
  readonly optedOut: number;
}

export interface CampaignMetrics extends CampaignCounts {
  /** Submitted over invited, or null before anyone is invited. */
  readonly completionRate: number | null;
  /** The mean star rating of the submissions, or null with none. For display only. */
  readonly averageRating: number | null;
  /** The average is never an input to a decision. Nothing in a campaign reads it. */
  readonly averageRatingUse: "display_only";
}

export function campaignMetrics(
  counts: CampaignCounts,
  ratingSum: number,
  ratingCount: number,
): CampaignMetrics {
  return {
    ...counts,
    completionRate: counts.invited > 0 ? counts.submitted / counts.invited : null,
    averageRating: ratingCount > 0 ? Math.round((ratingSum / ratingCount) * 100) / 100 : null,
    averageRatingUse: "display_only",
  };
}

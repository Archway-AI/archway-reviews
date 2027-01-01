import { createHash } from "node:crypto";
import { isSafeKey } from "./content.ts";
import {
  DEFAULT_EMAIL_TEMPLATE,
  assembledEmailCopyIsRatingGated,
  emailCopyProblem,
  parseEmailTemplate,
  type EmailTemplateConfig,
} from "./email-template.ts";
import { isRatingGatedCopy } from "./incentive-disclosure.ts";
import {
  DEFAULT_SMS_SETTINGS,
  assembledSmsCopyIsRatingGated,
  parseSmsSettings,
  smsCopyProblem,
  type StoredSmsSettings,
} from "./sms-settings.ts";
import { parseWidgetTheme, type WidgetThemeConfig } from "./widget-theme.ts";
import { ReviewError } from "./errors.ts";
import { assertSafeJsonStructure, MAX_JSON_DEPTH } from "./json-structure.ts";
import { isLocale, SUPPORTED_LOCALES, type Locale } from "./locales.ts";
import {
  DEFAULT_PUBLISH_POLICY,
  findForbiddenSignals,
  isRecord,
  parsePublishPolicy,
  type PublishPolicyConfig,
} from "./policy.ts";
import {
  CHECKOUT_EXPERIMENT_ELIGIBLE_SLOTS,
  isCheckoutExperimentSlot,
} from "./checkout-cro-spec.ts";
import { isUuid } from "./uuid.ts";
import { trimTrailingSlashes } from "./base-url.ts";

export const REVIEWS_PROFILE_SCHEMA_VERSION = "archway.reviews.profile.v1" as const;

export const CHECKOUT_BLOCK_SLOTS = [
  "before_express_checkout",
  "after_order_summary",
  "before_pay_button",
  "thank_you_after_details",
  "order_status_after_details",
] as const;
export type CheckoutBlockSlot = (typeof CHECKOUT_BLOCK_SLOTS)[number];

export const BUILTIN_TRUST_ICONS = [
  "book",
  "shield-check",
  "truck",
  "sparkles",
  "star",
  "lock",
  "gift",
  "heart",
] as const;
export type BuiltinTrustIcon = (typeof BUILTIN_TRUST_ICONS)[number];

export const MAX_STATIC_CHECKOUT_BLOCKS = 10;

export type HexColor = `#${string}`;

export interface HostSecretSlotsConfig {
  readonly hostClientSecretSlot: string | null;
  readonly checkoutSigningSecretSlot: string | null;
  readonly revalidateSecretSlot: string | null;
}

export interface HostBindingConfig {
  readonly kind: "shopify" | "commerce";
  readonly shopDomain: string | null;
  readonly deployment: string | null;
  readonly storefrontBaseUrl: string | null;
  readonly secretSlots: HostSecretSlotsConfig;
}

export interface RequestPolicyConfig {
  readonly enabled: boolean;
  readonly delayBasis: "delivered" | "fulfilled";
  readonly delayDays: number;
  readonly fallbackDays: number;
  readonly reminders: number;
  readonly reminderDelayDays: number;
  readonly dedupWindowDays: number;
  readonly maxProductsPerRequest: number;
  readonly consentMode: "subscribed_only" | "existing_customer_optout";
  readonly excludedProductIds: readonly string[];
  readonly senderName: string | null;
  readonly senderDomain: string | null;
  readonly postalAddress: string | null;
  readonly senderAdapter: "capture" | "ses_tenant" | "resend" | "klaviyo_event" | "campaigns";
  /** Branded request email. Absent means `DEFAULT_EMAIL_TEMPLATE`, so older profiles are unchanged. */
  readonly emailTemplate?: EmailTemplateConfig;
  /** SMS requests. Absent means off (`DEFAULT_SMS_SETTINGS`), so older profiles are unchanged. */
  readonly sms?: StoredSmsSettings;
}

export interface WidgetsConfig {
  readonly defaultSort: "most_recent";
  readonly pageSize: number;
  readonly showVerifiedBadge: boolean;
  readonly showPhotos: boolean;
  readonly richSnippetsProductJsonLd: boolean;
  readonly richSnippetsStoreReviewsJsonLd: false;
  readonly metafieldSyncEnabled: boolean;
  /** Storefront widget look. Absent means `DEFAULT_WIDGET_THEME`, so older profiles are unchanged. */
  readonly theme?: WidgetThemeConfig;
  /**
   * Show shoppers cached AI translations of reviews in their language, and translate missing ones
   * in the background. Absent means off, so older profiles are unchanged.
   */
  readonly autoTranslate?: boolean;
  /** Storefront, hosted-form and email locale when the shopper's language is unknown. Absent means "en". */
  readonly defaultLocale?: Locale;
}

export interface RatingBannerBlockSpec {
  readonly type: "rating_banner";
  readonly verifiedOnly?: boolean;
  readonly scoreMode: "live";
  readonly minReviewsToShow: number;
  readonly countFormat: "exact" | "rounded_floor_plus";
  readonly countFloorStep?: number;
  readonly maxStars: 5;
  readonly starStyle: "trustpilot" | "stars";
  readonly starColor: HexColor;
  readonly labelTemplate: string;
  readonly backgroundColor: HexColor;
  readonly backgroundEndColor?: HexColor;
  readonly borderColor?: HexColor;
  readonly textColor?: HexColor;
}

export interface TrustGridItemSpec {
  readonly icon: BuiltinTrustIcon | { readonly url: string; readonly alt: string };
  readonly title: string;
  readonly subtitle: string;
}

export interface TrustGridBlockSpec {
  readonly type: "trust_grid";
  readonly heading?: string;
  readonly columns: 1 | 2;
  readonly items: readonly TrustGridItemSpec[];
}

export interface QuoteCardBlockSpec {
  readonly type: "quote_card";
  readonly heading?: string;
  readonly matchMode: "cart_product_first" | "store_top";
  readonly verifiedOnly: boolean;
  readonly minRating: 4 | 5;
  readonly maxBodyChars: number;
  readonly backgroundColor?: HexColor;
  readonly borderColor?: HexColor;
  readonly textColor?: HexColor;
}

export interface CalloutBannerBlockSpec {
  readonly type: "callout_banner";
  readonly tone: "info" | "success" | "warning" | "neutral";
  readonly title: string;
  readonly body: string;
}

export interface ControlHoldoutBlockSpec {
  readonly type: "control_holdout";
}

export type CheckoutCroBlockSpec =
  | RatingBannerBlockSpec
  | TrustGridBlockSpec
  | QuoteCardBlockSpec
  | CalloutBannerBlockSpec
  | ControlHoldoutBlockSpec;

export interface StaticCheckoutBlockEntry {
  readonly id: string;
  readonly slot: CheckoutBlockSlot;
  readonly order: number;
  readonly enabled: boolean;
  readonly block: CheckoutCroBlockSpec;
}

export interface ExperimentVariantBlockEntry {
  readonly id: string;
  readonly order: number;
  readonly block: CheckoutCroBlockSpec;
}

export interface CheckoutCroVariantConfig {
  readonly variantKey: string;
  readonly isHoldout?: boolean;
  readonly weight: number;
  readonly blocks: readonly ExperimentVariantBlockEntry[];
}

export interface CheckoutCroExperimentConfig {
  readonly experimentId: string;
  readonly name: string;
  readonly slot: CheckoutBlockSlot;
  readonly status: "draft" | "running" | "paused" | "concluded";
  readonly winnerVariantKey: string | null;
  readonly variants: readonly CheckoutCroVariantConfig[];
}

export interface CheckoutCroConfig {
  readonly blocks: readonly StaticCheckoutBlockEntry[];
  readonly experiments: readonly CheckoutCroExperimentConfig[];
}

export interface ReviewsProfileV1 {
  readonly schemaVersion: typeof REVIEWS_PROFILE_SCHEMA_VERSION;
  readonly host: HostBindingConfig;
  readonly publishPolicy: PublishPolicyConfig;
  readonly requestPolicy: RequestPolicyConfig;
  readonly widgets: WidgetsConfig;
  readonly checkoutCro: CheckoutCroConfig;
}

export interface ProfileExport {
  readonly tenantId: string;
  readonly version: number;
  readonly profile: ReviewsProfileV1;
}

export interface ProfileApproval {
  readonly tenantId: string;
  readonly baseVersion: number;
  readonly planHash: string;
}

export interface ProfileChange {
  readonly path: string;
  readonly op: "add" | "change" | "remove";
  readonly before: unknown;
  readonly after: unknown;
}

export interface ProfilePlan extends ProfileApproval {
  readonly changes: readonly ProfileChange[];
  readonly desired: ReviewsProfileV1;
}

export const DEFAULT_REQUEST_POLICY: RequestPolicyConfig = {
  enabled: false,
  delayBasis: "delivered",
  delayDays: 7,
  fallbackDays: 14,
  reminders: 1,
  reminderDelayDays: 7,
  dedupWindowDays: 7,
  maxProductsPerRequest: 7,
  consentMode: "subscribed_only",
  excludedProductIds: [],
  senderName: null,
  senderDomain: null,
  postalAddress: null,
  senderAdapter: "capture",
};

export const DEFAULT_WIDGETS_CONFIG: WidgetsConfig = {
  defaultSort: "most_recent",
  pageSize: 10,
  showVerifiedBadge: true,
  showPhotos: true,
  richSnippetsProductJsonLd: true,
  richSnippetsStoreReviewsJsonLd: false,
  metafieldSyncEnabled: false,
};

export const DEFAULT_CHECKOUT_CRO_CONFIG: CheckoutCroConfig = {
  blocks: [],
  experiments: [],
};

export const DEFAULT_HOST_BINDING: HostBindingConfig = {
  kind: "shopify",
  shopDomain: null,
  deployment: null,
  storefrontBaseUrl: null,
  secretSlots: {
    hostClientSecretSlot: null,
    checkoutSigningSecretSlot: null,
    revalidateSecretSlot: null,
  },
};

export const DEFAULT_REVIEWS_PROFILE: ReviewsProfileV1 = {
  schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
  host: DEFAULT_HOST_BINDING,
  publishPolicy: DEFAULT_PUBLISH_POLICY,
  requestPolicy: DEFAULT_REQUEST_POLICY,
  widgets: DEFAULT_WIDGETS_CONFIG,
  checkoutCro: DEFAULT_CHECKOUT_CRO_CONFIG,
};

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;
const SECRET_SLOT = /^[A-Z][A-Z0-9_]{1,63}$/;
const SLUG_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const DOMAIN_RE =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

const FORBIDDEN_SECRET_OR_PII_KEYS = new Set([
  "apikey",
  "api_key",
  "apisecret",
  "api_secret",
  "accesstoken",
  "access_token",
  "refreshtoken",
  "refresh_token",
  "webhooksecret",
  "webhook_secret",
  "signingsecret",
  "signing_secret",
  "clientsecret",
  "client_secret",
  "privatekey",
  "private_key",
  "password",
  "passwd",
  "passphrase",
  "bearer",
  "customeremail",
  "customer_email",
  "buyeremail",
  "buyer_email",
  "revieweremail",
  "reviewer_email",
  "customerphone",
  "customer_phone",
]);

const RAW_SECRET_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: "shpat_", re: /(?:^|[\s:=])shpat_[A-Za-z0-9_-]{8,}/ },
  { label: "shpca_", re: /(?:^|[\s:=])shpca_[A-Za-z0-9_-]{8,}/ },
  { label: "shpss_", re: /(?:^|[\s:=])shpss_[A-Za-z0-9_-]{8,}/ },
  { label: "shppa_", re: /(?:^|[\s:=])shppa_[A-Za-z0-9_-]{8,}/ },
  { label: "whsec_", re: /(?:^|[\s:=])whsec_[A-Za-z0-9+/=_-]{6,}/ },
  { label: "sk_live_", re: /(?:^|[\s:=])sk_live_[A-Za-z0-9_-]{6,}/ },
  { label: "sk_test_", re: /(?:^|[\s:=])sk_test_[A-Za-z0-9_-]{6,}/ },
  { label: "pk_live_", re: /(?:^|[\s:=])pk_live_[A-Za-z0-9_-]{6,}/ },
  { label: "re_", re: /(?:^|[\s:=])re_[A-Za-z0-9_-]{16,}/ },
  { label: "Bearer", re: /(?:^|\s)Bearer\s+\S+/ },
  { label: "PEM", re: /-----BEGIN [A-Z0-9 ]+-----/ },
];

function failInvalid(issues: readonly string[]): never {
  throw new ReviewError("profile_invalid", { issues });
}

const MAX_SECRET_FINDINGS = 100;

function assertSafeProfileJson(input: unknown): void {
  const safe = assertSafeJsonStructure(input);
  if (!safe.ok) failInvalid([safe.issue.message]);
}

function rawSecretLabel(text: string): string | undefined {
  return RAW_SECRET_PATTERNS.find((pattern) => pattern.re.test(text))?.label;
}

type ScanStep =
  | { readonly kind: "value"; readonly value: unknown; readonly path: string }
  | { readonly kind: "forbidden_key"; readonly path: string };

function scanSecretsAndPii(input: unknown): string[] {
  assertSafeProfileJson(input);
  const found: string[] = [];
  const stack: ScanStep[] = [{ kind: "value", value: input, path: "" }];
  while (stack.length > 0 && found.length < MAX_SECRET_FINDINGS) {
    const step = stack.pop()!;
    if (step.kind === "forbidden_key") {
      found.push(`${step.path} is not allowed in declarative profile JSON`);
      continue;
    }
    const { value, path } = step;
    if (typeof value === "string") {
      const label = rawSecretLabel(value);
      if (label) found.push(`${path || "value"} appears to contain a raw secret (${label})`);
    } else if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--)
        stack.push({ kind: "value", value: value[i], path: `${path}[${i}]` });
    } else if (isRecord(value)) {
      const entries = Object.entries(value);
      for (let i = entries.length - 1; i >= 0; i--) {
        const [key, item] = entries[i]!;
        const nextPath = path === "" ? key : `${path}.${key}`;
        stack.push({ kind: "value", value: item, path: nextPath });
        const normalized = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
        if (FORBIDDEN_SECRET_OR_PII_KEYS.has(normalized))
          stack.push({ kind: "forbidden_key", path: nextPath });
      }
    }
  }
  return found;
}

function rejectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  prefix: string,
  issues: string[],
): void {
  const allowSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowSet.has(key)) issues.push(`${prefix}unknown key: ${key}`);
  }
}

function checkIntRange(
  value: unknown,
  min: number,
  max: number,
  label: string,
  issues: string[],
): number {
  if (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max) {
    return value;
  }
  issues.push(`${label} must be an integer between ${min} and ${max}`);
  return min;
}

function checkHex(value: unknown, label: string, issues: string[]): HexColor {
  if (typeof value === "string" && HEX_COLOR.test(value)) {
    return value.toUpperCase() as HexColor;
  }
  issues.push(`${label} must be a #RRGGBB hex color`);
  return "#000000";
}

function checkOptionalHex(value: unknown, label: string, issues: string[]): HexColor | undefined {
  if (value === undefined) return undefined;
  return checkHex(value, label, issues);
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) return true;
  }
  return false;
}

function checkPlainText(
  value: unknown,
  minLen: number,
  maxLen: number,
  label: string,
  issues: string[],
): string {
  if (typeof value !== "string") {
    issues.push(`${label} must be a string`);
    return "";
  }
  const trimmed = value.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen) {
    issues.push(`${label} must be ${minLen}..${maxLen} characters`);
  }
  if (hasControlChars(trimmed)) {
    issues.push(`${label} contains control characters`);
  }
  if (
    trimmed.length <= maxLen &&
    label.startsWith("checkoutCro.") &&
    /[\w.%+-]+@[\w.-]+\.[a-z]{2,}/i.test(trimmed)
  ) {
    issues.push(`${label} must not contain an email address`);
  }
  return trimmed;
}

function checkHttpsUrl(
  value: unknown,
  label: string,
  issues: string[],
  kind: "storefront" | "asset",
): string {
  if (typeof value !== "string") {
    issues.push(`${label} must be an https:// URL`);
    return "";
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:") {
      issues.push(`${label} must use https://`);
      return "";
    }
    if (parsed.username || parsed.password) {
      issues.push(`${label} must not include userinfo`);
      return "";
    }
    if (kind === "asset") {
      if (value.includes("#") || /\p{Cc}/u.test(value)) {
        issues.push(`${label} must not include a fragment or control characters`);
        return "";
      }
      return parsed.origin + parsed.pathname + parsed.search;
    }
    return parsed.origin + trimTrailingSlashes(parsed.pathname);
  } catch {
    issues.push(`${label} must be a valid https:// URL`);
    return "";
  }
}

function checkNullableSlot(value: unknown, label: string, issues: string[]): string | null {
  if (value === null) return null;
  if (typeof value === "string" && SECRET_SLOT.test(value)) return value;
  issues.push(`${label} must be null or an uppercase secret slot name (e.g. MY_SECRET_SLOT)`);
  return null;
}

function parseHostBinding(
  raw: unknown,
  base: HostBindingConfig,
  issues: string[],
): HostBindingConfig {
  if (raw === undefined) return base;
  if (!isRecord(raw)) {
    issues.push("host must be an object");
    return base;
  }
  rejectUnknownKeys(
    raw,
    ["kind", "shopDomain", "deployment", "storefrontBaseUrl", "secretSlots"],
    "host.",
    issues,
  );
  const kind = raw.kind === undefined ? base.kind : raw.kind;
  if (kind !== "shopify" && kind !== "commerce") {
    issues.push("host.kind must be 'shopify' or 'commerce'");
  }
  let shopDomain = base.shopDomain;
  if (raw.shopDomain !== undefined) {
    if (raw.shopDomain === null) shopDomain = null;
    else if (typeof raw.shopDomain === "string" && DOMAIN_RE.test(raw.shopDomain.trim())) {
      shopDomain = raw.shopDomain.trim().toLowerCase();
    } else {
      issues.push("host.shopDomain must be null or a valid domain");
    }
  }
  let deployment = base.deployment;
  if (raw.deployment !== undefined) {
    if (raw.deployment === null) deployment = null;
    else if (typeof raw.deployment === "string" && SLUG_ID.test(raw.deployment)) {
      deployment = raw.deployment;
    } else {
      issues.push("host.deployment must be null or a safe slug");
    }
  }
  let storefrontBaseUrl = base.storefrontBaseUrl;
  if (raw.storefrontBaseUrl !== undefined) {
    if (raw.storefrontBaseUrl === null) storefrontBaseUrl = null;
    else
      storefrontBaseUrl = checkHttpsUrl(
        raw.storefrontBaseUrl,
        "host.storefrontBaseUrl",
        issues,
        "storefront",
      );
  }
  let secretSlots = base.secretSlots;
  if (raw.secretSlots !== undefined) {
    if (!isRecord(raw.secretSlots)) {
      issues.push("host.secretSlots must be an object");
    } else {
      rejectUnknownKeys(
        raw.secretSlots,
        ["hostClientSecretSlot", "checkoutSigningSecretSlot", "revalidateSecretSlot"],
        "host.secretSlots.",
        issues,
      );
      secretSlots = {
        hostClientSecretSlot:
          raw.secretSlots.hostClientSecretSlot === undefined
            ? base.secretSlots.hostClientSecretSlot
            : checkNullableSlot(
                raw.secretSlots.hostClientSecretSlot,
                "host.secretSlots.hostClientSecretSlot",
                issues,
              ),
        checkoutSigningSecretSlot:
          raw.secretSlots.checkoutSigningSecretSlot === undefined
            ? base.secretSlots.checkoutSigningSecretSlot
            : checkNullableSlot(
                raw.secretSlots.checkoutSigningSecretSlot,
                "host.secretSlots.checkoutSigningSecretSlot",
                issues,
              ),
        revalidateSecretSlot:
          raw.secretSlots.revalidateSecretSlot === undefined
            ? base.secretSlots.revalidateSecretSlot
            : checkNullableSlot(
                raw.secretSlots.revalidateSecretSlot,
                "host.secretSlots.revalidateSecretSlot",
                issues,
              ),
      };
    }
  }
  return {
    kind: kind === "commerce" ? "commerce" : "shopify",
    shopDomain,
    deployment,
    storefrontBaseUrl,
    secretSlots,
  };
}

export function parseRequestPolicy(
  raw: unknown,
  base: RequestPolicyConfig = DEFAULT_REQUEST_POLICY,
): RequestPolicyConfig {
  if (raw === undefined) return base;
  if (!isRecord(raw)) failInvalid(["requestPolicy must be an object"]);
  // Merchant contact details, product identifiers and email copy are literals, never eligibility
  // rules. Email copy has its own lint against rating-gated wording (`emailCopyProblem`).
  const forbidden = findForbiddenSignals(
    {
      ...raw,
      senderName: null,
      senderDomain: null,
      postalAddress: null,
      excludedProductIds: null,
      emailTemplate: null,
      sms: null,
    },
    "requestPolicy",
  );
  if (forbidden.length > 0) {
    throw new ReviewError("policy_names_forbidden_signal", { paths: forbidden });
  }
  const issues: string[] = [];
  rejectUnknownKeys(
    raw,
    [
      "enabled",
      "delayBasis",
      "delayDays",
      "fallbackDays",
      "reminders",
      "reminderDelayDays",
      "dedupWindowDays",
      "maxProductsPerRequest",
      "consentMode",
      "excludedProductIds",
      "senderName",
      "senderDomain",
      "postalAddress",
      "senderAdapter",
      "emailTemplate",
      "sms",
    ],
    "requestPolicy.",
    issues,
  );

  const enabled = raw.enabled === undefined ? base.enabled : raw.enabled;
  if (typeof enabled !== "boolean") issues.push("requestPolicy.enabled must be boolean");

  const delayBasis = raw.delayBasis === undefined ? base.delayBasis : raw.delayBasis;
  if (delayBasis !== "delivered" && delayBasis !== "fulfilled") {
    issues.push("requestPolicy.delayBasis must be 'delivered' or 'fulfilled'");
  }

  const delayDays =
    raw.delayDays === undefined
      ? base.delayDays
      : checkIntRange(raw.delayDays, 0, 365, "requestPolicy.delayDays", issues);
  const fallbackDays =
    raw.fallbackDays === undefined
      ? base.fallbackDays
      : checkIntRange(raw.fallbackDays, 0, 365, "requestPolicy.fallbackDays", issues);
  const reminders =
    raw.reminders === undefined
      ? base.reminders
      : checkIntRange(raw.reminders, 0, 2, "requestPolicy.reminders", issues);
  const reminderDelayDays =
    raw.reminderDelayDays === undefined
      ? base.reminderDelayDays
      : checkIntRange(raw.reminderDelayDays, 1, 90, "requestPolicy.reminderDelayDays", issues);
  const dedupWindowDays =
    raw.dedupWindowDays === undefined
      ? base.dedupWindowDays
      : checkIntRange(raw.dedupWindowDays, 1, 90, "requestPolicy.dedupWindowDays", issues);
  const maxProductsPerRequest =
    raw.maxProductsPerRequest === undefined
      ? base.maxProductsPerRequest
      : checkIntRange(
          raw.maxProductsPerRequest,
          1,
          7,
          "requestPolicy.maxProductsPerRequest",
          issues,
        );

  const consentMode = raw.consentMode === undefined ? base.consentMode : raw.consentMode;
  if (consentMode !== "subscribed_only" && consentMode !== "existing_customer_optout") {
    issues.push(
      "requestPolicy.consentMode must be 'subscribed_only' or 'existing_customer_optout'",
    );
  }

  let excludedProductIds = [...base.excludedProductIds];
  if (raw.excludedProductIds !== undefined) {
    if (!Array.isArray(raw.excludedProductIds)) {
      issues.push("requestPolicy.excludedProductIds must be an array of safe product keys");
    } else {
      const dedup = new Set<string>();
      for (const item of raw.excludedProductIds) {
        if (typeof item !== "string" || !isSafeKey(item)) {
          issues.push("requestPolicy.excludedProductIds contains an invalid product key");
        } else {
          dedup.add(item);
        }
      }
      excludedProductIds = [...dedup].toSorted();
    }
  } else {
    excludedProductIds = [...new Set(excludedProductIds)].toSorted();
  }

  let senderName = base.senderName;
  if (raw.senderName !== undefined) {
    senderName =
      raw.senderName === null
        ? null
        : checkPlainText(raw.senderName, 1, 100, "requestPolicy.senderName", issues);
    if (senderName !== null && isRatingGatedCopy(senderName)) {
      issues.push(
        "requestPolicy.senderName must be a neutral store or sender name and never ask for or reward a particular rating",
      );
    }
  }

  let senderDomain = base.senderDomain;
  if (raw.senderDomain !== undefined) {
    if (raw.senderDomain === null) senderDomain = null;
    else if (typeof raw.senderDomain === "string" && DOMAIN_RE.test(raw.senderDomain.trim())) {
      senderDomain = raw.senderDomain.trim().toLowerCase();
    } else {
      issues.push("requestPolicy.senderDomain must be null or a valid domain");
    }
  }

  let postalAddress = base.postalAddress;
  if (raw.postalAddress !== undefined) {
    postalAddress =
      raw.postalAddress === null
        ? null
        : checkPlainText(raw.postalAddress, 5, 240, "requestPolicy.postalAddress", issues);
    if (postalAddress !== null && isLegacyPostalPlaceholder(postalAddress)) {
      issues.push(
        "requestPolicy.postalAddress must be a real physical mailing address, not a placeholder",
      );
    } else if (postalAddress !== null && isRatingGatedCopy(postalAddress)) {
      issues.push(
        "requestPolicy.postalAddress must be a mailing address and never ask for or reward a particular rating",
      );
    }
  }

  const senderAdapter = raw.senderAdapter === undefined ? base.senderAdapter : raw.senderAdapter;
  if (
    senderAdapter !== "capture" &&
    senderAdapter !== "ses_tenant" &&
    senderAdapter !== "resend" &&
    senderAdapter !== "klaviyo_event" &&
    senderAdapter !== "campaigns"
  ) {
    issues.push(
      "requestPolicy.senderAdapter must be 'capture', 'ses_tenant', 'resend', 'klaviyo_event', or 'campaigns'",
    );
  }

  const emailTemplate = parseEmailTemplate(
    raw.emailTemplate,
    base.emailTemplate,
    "requestPolicy.emailTemplate",
    issues,
  );
  const sms = parseSmsSettings(raw.sms, base.sms, "requestPolicy.sms", issues);

  const composedTemplate = emailTemplate ?? DEFAULT_EMAIL_TEMPLATE;
  if (senderName !== null) {
    for (const field of EMAIL_TEXT_FIELDS) {
      const composed = composedTemplate[field].replace(/\{\{\s*storeName\s*\}\}/gi, senderName);
      if (isRatingGatedCopy(composed)) {
        issues.push(
          `requestPolicy.emailTemplate.${field} combines with requestPolicy.senderName to ask for or reward a particular rating`,
        );
      }
    }
    const smsTemplate = sms?.messageTemplate ?? DEFAULT_SMS_SETTINGS.messageTemplate;
    if (assembledSmsCopyIsRatingGated(smsTemplate, senderName)) {
      issues.push(
        "requestPolicy.sms.messageTemplate combines with requestPolicy.senderName to ask for or reward a particular rating",
      );
    }
  }
  if (assembledEmailCopyIsRatingGated(composedTemplate, senderName, null, null, postalAddress)) {
    issues.push(
      "requestPolicy.emailTemplate combines across fields to ask for or reward a particular rating",
    );
  }

  if (enabled === true) {
    if (!postalAddress || postalAddress.trim().length < 5) {
      issues.push("requestPolicy.postalAddress is required before enabling review requests");
    }
    if (!senderName || senderName.trim().length === 0) {
      issues.push("requestPolicy.senderName is required before enabling review requests");
    }
  }

  if (issues.length > 0) failInvalid(issues);

  return {
    enabled: enabled as boolean,
    delayBasis: delayBasis as RequestPolicyConfig["delayBasis"],
    delayDays,
    fallbackDays,
    reminders,
    reminderDelayDays,
    dedupWindowDays,
    maxProductsPerRequest,
    consentMode: consentMode as RequestPolicyConfig["consentMode"],
    excludedProductIds,
    senderName,
    senderDomain,
    postalAddress,
    senderAdapter: senderAdapter as RequestPolicyConfig["senderAdapter"],
    ...(emailTemplate ? { emailTemplate } : {}),
    ...(sms ? { sms } : {}),
  };
}

function parseWidgetsConfig(raw: unknown, base: WidgetsConfig, issues: string[]): WidgetsConfig {
  if (raw === undefined) return base;
  if (!isRecord(raw)) {
    issues.push("widgets must be an object");
    return base;
  }
  rejectUnknownKeys(
    raw,
    [
      "defaultSort",
      "pageSize",
      "showVerifiedBadge",
      "showPhotos",
      "richSnippetsProductJsonLd",
      "richSnippetsStoreReviewsJsonLd",
      "metafieldSyncEnabled",
      "theme",
      "autoTranslate",
      "defaultLocale",
    ],
    "widgets.",
    issues,
  );
  const defaultSort = raw.defaultSort === undefined ? base.defaultSort : raw.defaultSort;
  if (defaultSort !== "most_recent") {
    issues.push("widgets.defaultSort is locked to 'most_recent' (nothing ranks by rating)");
  }
  const pageSize =
    raw.pageSize === undefined
      ? base.pageSize
      : checkIntRange(raw.pageSize, 1, 50, "widgets.pageSize", issues);
  const showVerifiedBadge =
    raw.showVerifiedBadge === undefined ? base.showVerifiedBadge : raw.showVerifiedBadge;
  if (typeof showVerifiedBadge !== "boolean") {
    issues.push("widgets.showVerifiedBadge must be boolean");
  }
  const showPhotos = raw.showPhotos === undefined ? base.showPhotos : raw.showPhotos;
  if (typeof showPhotos !== "boolean") issues.push("widgets.showPhotos must be boolean");
  const richSnippetsProductJsonLd =
    raw.richSnippetsProductJsonLd === undefined
      ? base.richSnippetsProductJsonLd
      : raw.richSnippetsProductJsonLd;
  if (typeof richSnippetsProductJsonLd !== "boolean") {
    issues.push("widgets.richSnippetsProductJsonLd must be boolean");
  }
  const richSnippetsStoreReviewsJsonLd =
    raw.richSnippetsStoreReviewsJsonLd === undefined
      ? base.richSnippetsStoreReviewsJsonLd
      : raw.richSnippetsStoreReviewsJsonLd;
  if (richSnippetsStoreReviewsJsonLd !== false) {
    issues.push(
      "widgets.richSnippetsStoreReviewsJsonLd must be false (Google prohibits self-serving store star markup)",
    );
  }
  const metafieldSyncEnabled =
    raw.metafieldSyncEnabled === undefined ? base.metafieldSyncEnabled : raw.metafieldSyncEnabled;
  if (typeof metafieldSyncEnabled !== "boolean") {
    issues.push("widgets.metafieldSyncEnabled must be boolean");
  }
  const theme = parseWidgetTheme(raw.theme, base.theme, "widgets.theme", issues);
  const autoTranslate = raw.autoTranslate === undefined ? base.autoTranslate : raw.autoTranslate;
  if (autoTranslate !== undefined && typeof autoTranslate !== "boolean") {
    issues.push("widgets.autoTranslate must be boolean");
  }
  const defaultLocale = raw.defaultLocale === undefined ? base.defaultLocale : raw.defaultLocale;
  if (defaultLocale !== undefined && !isLocale(defaultLocale)) {
    issues.push(`widgets.defaultLocale must be one of ${SUPPORTED_LOCALES.join(", ")}`);
  }
  return {
    defaultSort: "most_recent",
    pageSize,
    showVerifiedBadge: Boolean(showVerifiedBadge),
    showPhotos: Boolean(showPhotos),
    richSnippetsProductJsonLd: Boolean(richSnippetsProductJsonLd),
    richSnippetsStoreReviewsJsonLd: false,
    metafieldSyncEnabled: Boolean(metafieldSyncEnabled),
    ...(theme ? { theme } : {}),
    ...(typeof autoTranslate === "boolean" ? { autoTranslate } : {}),
    ...(isLocale(defaultLocale) ? { defaultLocale } : {}),
  };
}

export function isRatingBannerLabel(template: string): boolean {
  if (!template.includes("{count}")) return false;
  const literal = template.replace(/\{(?:count|score)\}/g, "");
  return !/\p{N}/u.test(literal) && !/\p{N}/u.test(literal.normalize("NFKC"));
}

function parseBlockSpec(raw: unknown, prefix: string, issues: string[]): CheckoutCroBlockSpec {
  if (!isRecord(raw) || typeof raw.type !== "string") {
    issues.push(`${prefix} must be a typed block object`);
    return { type: "control_holdout" };
  }
  switch (raw.type) {
    case "control_holdout": {
      rejectUnknownKeys(raw, ["type"], `${prefix}.`, issues);
      return { type: "control_holdout" };
    }
    case "rating_banner": {
      rejectUnknownKeys(
        raw,
        [
          "type",
          "verifiedOnly",
          "scoreMode",
          "minReviewsToShow",
          "countFormat",
          "countFloorStep",
          "maxStars",
          "starStyle",
          "starColor",
          "labelTemplate",
          "backgroundColor",
          "backgroundEndColor",
          "borderColor",
          "textColor",
        ],
        `${prefix}.`,
        issues,
      );
      if (raw.verifiedOnly !== undefined && typeof raw.verifiedOnly !== "boolean") {
        issues.push(`${prefix}.verifiedOnly must be boolean`);
      }
      if (raw.scoreMode !== undefined && raw.scoreMode !== "live") {
        issues.push(`${prefix}.scoreMode must be 'live'`);
      }
      const minReviewsToShow =
        raw.minReviewsToShow === undefined
          ? 1
          : checkIntRange(raw.minReviewsToShow, 1, 100_000, `${prefix}.minReviewsToShow`, issues);
      const countFormat = raw.countFormat ?? "exact";
      if (countFormat !== "exact" && countFormat !== "rounded_floor_plus") {
        issues.push(`${prefix}.countFormat must be 'exact' or 'rounded_floor_plus'`);
      }
      const countFloorStep =
        raw.countFloorStep === undefined
          ? undefined
          : checkIntRange(raw.countFloorStep, 10, 100_000, `${prefix}.countFloorStep`, issues);
      if (raw.maxStars !== 5) issues.push(`${prefix}.maxStars must be 5`);
      if (raw.starStyle !== "trustpilot" && raw.starStyle !== "stars") {
        issues.push(`${prefix}.starStyle must be 'trustpilot' or 'stars'`);
      }
      const starColor = checkHex(raw.starColor, `${prefix}.starColor`, issues);
      const labelTemplate = checkPlainText(
        raw.labelTemplate,
        1,
        120,
        `${prefix}.labelTemplate`,
        issues,
      );
      if (!isRatingBannerLabel(labelTemplate)) {
        issues.push(`${prefix}.labelTemplate must contain {count} and no literal numerals`);
      }
      const backgroundColor = checkHex(raw.backgroundColor, `${prefix}.backgroundColor`, issues);
      const backgroundEndColor = checkOptionalHex(
        raw.backgroundEndColor,
        `${prefix}.backgroundEndColor`,
        issues,
      );
      const borderColor = checkOptionalHex(raw.borderColor, `${prefix}.borderColor`, issues);
      const textColor = checkOptionalHex(raw.textColor, `${prefix}.textColor`, issues);
      return {
        type: "rating_banner",
        ...(typeof raw.verifiedOnly === "boolean" ? { verifiedOnly: raw.verifiedOnly } : {}),
        scoreMode: "live",
        minReviewsToShow,
        countFormat: countFormat === "rounded_floor_plus" ? "rounded_floor_plus" : "exact",
        ...(countFloorStep !== undefined ? { countFloorStep } : {}),
        maxStars: 5,
        starStyle: raw.starStyle === "trustpilot" ? "trustpilot" : "stars",
        starColor,
        labelTemplate,
        backgroundColor,
        ...(backgroundEndColor !== undefined ? { backgroundEndColor } : {}),
        ...(borderColor !== undefined ? { borderColor } : {}),
        ...(textColor !== undefined ? { textColor } : {}),
      };
    }
    case "trust_grid": {
      rejectUnknownKeys(raw, ["type", "heading", "columns", "items"], `${prefix}.`, issues);
      if (raw.columns !== 1 && raw.columns !== 2) {
        issues.push(`${prefix}.columns must be 1 or 2`);
      }
      if (!Array.isArray(raw.items) || raw.items.length < 2 || raw.items.length > 6) {
        issues.push(`${prefix}.items must contain 2..6 items`);
        return { type: "trust_grid", columns: 2, items: [] };
      }
      const items: TrustGridItemSpec[] = raw.items.map((item, idx) => {
        const p = `${prefix}.items[${idx}]`;
        if (!isRecord(item)) {
          issues.push(`${p} must be an object`);
          return { icon: "star", title: "", subtitle: "" };
        }
        rejectUnknownKeys(item, ["icon", "title", "subtitle"], `${p}.`, issues);
        let icon: TrustGridItemSpec["icon"] = "star";
        if (
          typeof item.icon === "string" &&
          (BUILTIN_TRUST_ICONS as readonly string[]).includes(item.icon)
        ) {
          icon = item.icon as BuiltinTrustIcon;
        } else if (isRecord(item.icon)) {
          rejectUnknownKeys(item.icon, ["url", "alt"], `${p}.icon.`, issues);
          const url = checkHttpsUrl(item.icon.url, `${p}.icon.url`, issues, "asset");
          const alt = checkPlainText(item.icon.alt, 1, 60, `${p}.icon.alt`, issues);
          icon = { url, alt };
        } else {
          issues.push(`${p}.icon must be a builtin icon name or { url, alt }`);
        }
        return {
          icon,
          title: checkPlainText(item.title, 1, 60, `${p}.title`, issues),
          subtitle: checkPlainText(item.subtitle, 1, 120, `${p}.subtitle`, issues),
        };
      });
      return {
        type: "trust_grid",
        columns: raw.columns === 1 ? 1 : 2,
        ...(raw.heading === undefined
          ? {}
          : { heading: checkPlainText(raw.heading, 1, 80, `${prefix}.heading`, issues) }),
        items,
      };
    }
    case "quote_card": {
      rejectUnknownKeys(
        raw,
        [
          "type",
          "heading",
          "matchMode",
          "verifiedOnly",
          "minRating",
          "maxBodyChars",
          "backgroundColor",
          "borderColor",
          "textColor",
        ],
        `${prefix}.`,
        issues,
      );
      const heading =
        raw.heading === undefined
          ? undefined
          : checkPlainText(raw.heading, 1, 80, `${prefix}.heading`, issues);
      const matchMode = raw.matchMode ?? "cart_product_first";
      if (matchMode !== "cart_product_first" && matchMode !== "store_top") {
        issues.push(`${prefix}.matchMode must be 'cart_product_first' or 'store_top'`);
      }
      const verifiedOnly = raw.verifiedOnly ?? true;
      if (typeof verifiedOnly !== "boolean") {
        issues.push(`${prefix}.verifiedOnly must be boolean`);
      }
      const minRating = raw.minRating ?? 5;
      if (minRating !== 4 && minRating !== 5) {
        issues.push(`${prefix}.minRating must be 4 or 5`);
      }
      const maxBodyChars =
        raw.maxBodyChars === undefined
          ? 180
          : checkIntRange(raw.maxBodyChars, 40, 280, `${prefix}.maxBodyChars`, issues);
      const backgroundColor = checkOptionalHex(
        raw.backgroundColor,
        `${prefix}.backgroundColor`,
        issues,
      );
      const borderColor = checkOptionalHex(raw.borderColor, `${prefix}.borderColor`, issues);
      const textColor = checkOptionalHex(raw.textColor, `${prefix}.textColor`, issues);
      return {
        type: "quote_card",
        ...(heading !== undefined ? { heading } : {}),
        matchMode: matchMode === "store_top" ? "store_top" : "cart_product_first",
        verifiedOnly: Boolean(verifiedOnly),
        minRating: minRating === 4 ? 4 : 5,
        maxBodyChars,
        ...(backgroundColor !== undefined ? { backgroundColor } : {}),
        ...(borderColor !== undefined ? { borderColor } : {}),
        ...(textColor !== undefined ? { textColor } : {}),
      };
    }
    case "callout_banner": {
      rejectUnknownKeys(raw, ["type", "tone", "title", "body"], `${prefix}.`, issues);
      if (
        raw.tone !== "info" &&
        raw.tone !== "success" &&
        raw.tone !== "warning" &&
        raw.tone !== "neutral"
      ) {
        issues.push(`${prefix}.tone must be info, success, warning, or neutral`);
      }
      return {
        type: "callout_banner",
        tone:
          raw.tone === "info" || raw.tone === "success" || raw.tone === "warning"
            ? raw.tone
            : "neutral",
        title: checkPlainText(raw.title, 1, 80, `${prefix}.title`, issues),
        body: checkPlainText(raw.body, 1, 240, `${prefix}.body`, issues),
      };
    }
    default:
      issues.push(`${prefix}.type '${raw.type}' is unsupported`);
      return { type: "control_holdout" };
  }
}

function parseSlot(raw: unknown, label: string, issues: string[]): CheckoutBlockSlot {
  if (typeof raw === "string" && (CHECKOUT_BLOCK_SLOTS as readonly string[]).includes(raw)) {
    return raw as CheckoutBlockSlot;
  }
  issues.push(`${label} must be one of ${CHECKOUT_BLOCK_SLOTS.join(", ")}`);
  return "before_express_checkout";
}

function parseExperimentSlot(raw: unknown, label: string, issues: string[]): CheckoutBlockSlot {
  if (isCheckoutExperimentSlot(raw)) return raw;
  issues.push(`${label} must be one of ${CHECKOUT_EXPERIMENT_ELIGIBLE_SLOTS.join(", ")}`);
  return "before_express_checkout";
}

function parseCheckoutCro(
  raw: unknown,
  base: CheckoutCroConfig,
  issues: string[],
  parseBlock: typeof parseBlockSpec,
  /** Stored profiles may still hold an experiment on a slot that is no longer eligible. */
  keepStoredExperimentSlots: boolean,
): CheckoutCroConfig {
  if (raw === undefined) return base;
  if (!isRecord(raw)) {
    issues.push("checkoutCro must be an object");
    return base;
  }
  rejectUnknownKeys(raw, ["blocks", "experiments"], "checkoutCro.", issues);

  let blocks: StaticCheckoutBlockEntry[] = [...base.blocks];
  if (raw.blocks !== undefined) {
    if (!Array.isArray(raw.blocks)) {
      issues.push("checkoutCro.blocks must be an array");
    } else {
      if (raw.blocks.length > MAX_STATIC_CHECKOUT_BLOCKS) {
        issues.push(`checkoutCro.blocks supports at most ${MAX_STATIC_CHECKOUT_BLOCKS} blocks`);
      }
      const seenIds = new Set<string>();
      blocks = raw.blocks.map((entry, idx) => {
        const p = `checkoutCro.blocks[${idx}]`;
        if (!isRecord(entry)) {
          issues.push(`${p} must be an object`);
          return {
            id: `invalid-${idx}`,
            slot: "before_express_checkout" as const,
            order: idx,
            enabled: false,
            block: { type: "control_holdout" as const },
          };
        }
        rejectUnknownKeys(entry, ["id", "slot", "order", "enabled", "block"], `${p}.`, issues);
        const id =
          typeof entry.id === "string" && SLUG_ID.test(entry.id)
            ? entry.id
            : (issues.push(`${p}.id must be a safe slug`), `invalid-${idx}`);
        if (seenIds.has(id)) issues.push(`${p}.id '${id}' is duplicated`);
        seenIds.add(id);
        const slot = parseSlot(entry.slot, `${p}.slot`, issues);
        const order = checkIntRange(entry.order, 1, 100, `${p}.order`, issues);
        if (typeof entry.enabled !== "boolean") issues.push(`${p}.enabled must be boolean`);
        const block = parseBlock(entry.block, `${p}.block`, issues);
        return { id, slot, order, enabled: Boolean(entry.enabled), block };
      });
    }
  }
  blocks = blocks.toSorted(
    (a, b) => compareCodeUnits(a.slot, b.slot) || a.order - b.order || compareCodeUnits(a.id, b.id),
  );

  let experiments: CheckoutCroExperimentConfig[] = [...base.experiments];
  if (raw.experiments !== undefined) {
    if (!Array.isArray(raw.experiments)) {
      issues.push("checkoutCro.experiments must be an array");
    } else {
      const seenExp = new Set<string>();
      const runningSlots = new Set<CheckoutBlockSlot>();
      experiments = raw.experiments.map((entry, idx) => {
        const p = `checkoutCro.experiments[${idx}]`;
        if (!isRecord(entry)) {
          issues.push(`${p} must be an object`);
          return {
            experimentId: `invalid-${idx}`,
            name: "",
            slot: "before_express_checkout" as const,
            status: "draft" as const,
            winnerVariantKey: null,
            variants: [],
          };
        }
        rejectUnknownKeys(
          entry,
          ["experimentId", "name", "slot", "status", "winnerVariantKey", "variants"],
          `${p}.`,
          issues,
        );
        const experimentId =
          typeof entry.experimentId === "string" && SLUG_ID.test(entry.experimentId)
            ? entry.experimentId
            : (issues.push(`${p}.experimentId must be a safe slug`), `invalid-${idx}`);
        if (seenExp.has(experimentId)) {
          issues.push(`${p}.experimentId '${experimentId}' is duplicated`);
        }
        seenExp.add(experimentId);
        const name = checkPlainText(entry.name, 1, 120, `${p}.name`, issues);
        const slot = (keepStoredExperimentSlots ? parseSlot : parseExperimentSlot)(
          entry.slot,
          `${p}.slot`,
          issues,
        );
        const status = entry.status;
        if (
          status !== "draft" &&
          status !== "running" &&
          status !== "paused" &&
          status !== "concluded"
        ) {
          issues.push(`${p}.status must be draft, running, paused, or concluded`);
        }
        if (status === "running") {
          if (runningSlots.has(slot)) {
            issues.push(
              `checkoutCro.experiments may have at most one running experiment per slot (${slot})`,
            );
          }
          runningSlots.add(slot);
        }
        let variants: CheckoutCroVariantConfig[] = [];
        const variantKeys = new Set<string>();
        if (
          !Array.isArray(entry.variants) ||
          entry.variants.length < 1 ||
          entry.variants.length > 6
        ) {
          issues.push(`${p}.variants must contain 1..6 variants`);
        } else {
          let totalWeight = 0;
          variants = entry.variants.map((v, vIdx) => {
            const vp = `${p}.variants[${vIdx}]`;
            if (!isRecord(v)) {
              issues.push(`${vp} must be an object`);
              return { variantKey: `invalid-${vIdx}`, weight: 0, blocks: [] };
            }
            rejectUnknownKeys(v, ["variantKey", "weight", "blocks", "isHoldout"], `${vp}.`, issues);
            if (v.isHoldout !== undefined && typeof v.isHoldout !== "boolean") {
              issues.push(`${vp}.isHoldout must be boolean`);
            }
            const variantKey =
              typeof v.variantKey === "string" && SLUG_ID.test(v.variantKey)
                ? v.variantKey
                : (issues.push(`${vp}.variantKey must be a safe slug`), `invalid-${vIdx}`);
            if (variantKeys.has(variantKey)) {
              issues.push(`${vp}.variantKey '${variantKey}' is duplicated`);
            }
            variantKeys.add(variantKey);
            const weight = checkIntRange(v.weight, 1, 100, `${vp}.weight`, issues);
            totalWeight += weight;
            let vBlocks: ExperimentVariantBlockEntry[] = [];
            if (!Array.isArray(v.blocks) || v.blocks.length < 1 || v.blocks.length > 4) {
              issues.push(`${vp}.blocks must contain 1..4 blocks`);
            } else {
              const seenVBlockIds = new Set<string>();
              vBlocks = v.blocks
                .map((b, bIdx) => {
                  const bp = `${vp}.blocks[${bIdx}]`;
                  if (!isRecord(b)) {
                    issues.push(`${bp} must be an object`);
                    return {
                      id: `invalid-${bIdx}`,
                      order: bIdx + 1,
                      block: { type: "control_holdout" as const },
                    };
                  }
                  rejectUnknownKeys(b, ["id", "order", "block"], `${bp}.`, issues);
                  const id =
                    typeof b.id === "string" && SLUG_ID.test(b.id)
                      ? b.id
                      : (issues.push(`${bp}.id must be a safe slug`), `invalid-${bIdx}`);
                  if (seenVBlockIds.has(id)) issues.push(`${bp}.id '${id}' is duplicated`);
                  seenVBlockIds.add(id);
                  const order = checkIntRange(b.order, 1, 100, `${bp}.order`, issues);
                  const block = parseBlock(b.block, `${bp}.block`, issues);
                  return { id, order, block };
                })
                .toSorted((a, b) => a.order - b.order || compareCodeUnits(a.id, b.id));
            }
            return {
              variantKey,
              weight,
              blocks: vBlocks,
              ...(typeof v.isHoldout === "boolean" ? { isHoldout: v.isHoldout } : {}),
            };
          });
          if (totalWeight !== 100) {
            issues.push(`${p}.variants weights must sum to 100 (got ${totalWeight})`);
          }
          variants = variants.toSorted((a, b) => compareCodeUnits(a.variantKey, b.variantKey));
        }

        let winnerVariantKey: string | null = null;
        if (entry.winnerVariantKey !== undefined && entry.winnerVariantKey !== null) {
          if (
            typeof entry.winnerVariantKey !== "string" ||
            !variantKeys.has(entry.winnerVariantKey)
          ) {
            issues.push(`${p}.winnerVariantKey must match one of the experiment's variantKeys`);
          } else {
            winnerVariantKey = entry.winnerVariantKey;
          }
        }
        if (status === "concluded" && winnerVariantKey === null) {
          issues.push(`${p}.winnerVariantKey is required when status is 'concluded'`);
        }

        return {
          experimentId,
          name,
          slot,
          status:
            status === "running" || status === "paused" || status === "concluded"
              ? status
              : "draft",
          winnerVariantKey,
          variants,
        };
      });
    }
  }
  experiments = experiments.toSorted((a, b) => compareCodeUnits(a.experimentId, b.experimentId));

  return { blocks, experiments };
}

function parseProfileWithBlocks(
  raw: unknown,
  base: ReviewsProfileV1,
  parseBlock: typeof parseBlockSpec,
  keepStoredExperimentSlots = false,
): ReviewsProfileV1 {
  assertSafeProfileJson(raw);
  const secretFindings = scanSecretsAndPii(raw);
  if (secretFindings.length > 0) {
    throw new ReviewError("profile_contains_secret", { issues: secretFindings });
  }
  if (!isRecord(raw) || raw.schemaVersion !== REVIEWS_PROFILE_SCHEMA_VERSION) {
    failInvalid([`Expected schemaVersion '${REVIEWS_PROFILE_SCHEMA_VERSION}'`]);
  }
  const issues: string[] = [];
  rejectUnknownKeys(
    raw,
    ["schemaVersion", "host", "publishPolicy", "requestPolicy", "widgets", "checkoutCro"],
    "",
    issues,
  );

  // Validate publishPolicy (strictly FTC 16 CFR 465 rating/sentiment-blind).
  let publishPolicy = base.publishPolicy;
  if (raw.publishPolicy !== undefined) {
    if (!isRecord(raw.publishPolicy)) {
      issues.push("publishPolicy must be an object");
    } else {
      const merged = {
        ...base.publishPolicy,
        ...raw.publishPolicy,
        ...(isRecord(raw.publishPolicy.checks)
          ? { checks: { ...base.publishPolicy.checks, ...raw.publishPolicy.checks } }
          : {}),
      };
      const parsed = parsePublishPolicy(merged);
      if (!parsed.ok) throw new ReviewError(parsed.error.code, parsed.error);
      publishPolicy = parsed.value;
    }
  }

  // Validate requestPolicy (also strictly FTC rating/sentiment/refund/ticket-blind).
  const requestPolicy = parseRequestPolicy(raw.requestPolicy, base.requestPolicy);
  const host = parseHostBinding(raw.host, base.host, issues);
  const widgets = parseWidgetsConfig(raw.widgets, base.widgets, issues);
  const checkoutCro = parseCheckoutCro(
    raw.checkoutCro,
    base.checkoutCro,
    issues,
    parseBlock,
    keepStoredExperimentSlots,
  );

  if (issues.length > 0) failInvalid(issues);

  return {
    schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
    host,
    publishPolicy,
    requestPolicy,
    widgets,
    checkoutCro,
  };
}

export function parseProfile(
  raw: unknown,
  base: ReviewsProfileV1 = DEFAULT_REVIEWS_PROFILE,
): ReviewsProfileV1 {
  return parseProfileWithBlocks(raw, base, parseBlockSpec);
}

const EMAIL_TEXT_FIELDS = [
  "subjectTemplate",
  "reminderSubjectTemplate",
  "heading",
  "introBody",
  "ctaLabel",
] as const;

const LEGACY_POSTAL_PLACEHOLDERS = new Set([
  "address on file",
  "on file",
  "n/a",
  "n a",
  "na",
  "tbd",
  "tba",
  "none",
  "null",
  "unknown",
  "pending",
  "placeholder",
  "not set",
  "not provided",
  "not available",
  "not applicable",
  "coming soon",
  "store address",
  "company address",
  "business address",
  "mailing address",
  "postal address",
  "physical address",
  "your address",
  "your address here",
  "address here",
  "address pending",
  "address not provided",
  "address not set",
  "address not available",
  "address tbd",
  "address tba",
  "to be determined",
  "to be announced",
  "to be added",
  "todo",
  "fixme",
]);

/**
 * Pure placeholder vocabulary: when every non-numeric token in a postal address comes from this
 * set, the value is a placeholder even when digits appear (e.g. "Address: unknown 123",
 * "Not available 123", "Address: T-B-C 123"). Words that also occur in real/test street names
 * ("street", "example", "sample", "private", "hidden", "request") stay outside this set and are
 * only treated as placeholder vocabulary when the address has no digits at all.
 */
const STRICT_POSTAL_PLACEHOLDER_WORDS = new Set([
  "address",
  "postal",
  "mailing",
  "physical",
  "store",
  "shop",
  "company",
  "business",
  "merchant",
  "your",
  "our",
  "my",
  "the",
  "a",
  "here",
  "on",
  "upon",
  "by",
  "for",
  "file",
  "no",
  "without",
  "not",
  "provided",
  "supplied",
  "available",
  "unavailable",
  "applicable",
  "set",
  "specified",
  "unspecified",
  "configured",
  "entered",
  "given",
  "listed",
  "unlisted",
  "shared",
  "yet",
  "none",
  "nothing",
  "null",
  "unknown",
  "pending",
  "placeholder",
  "coming",
  "soon",
  "later",
  "follow",
  "forthcoming",
  "will",
  "tbd",
  "tba",
  "tbc",
  "to",
  "be",
  "determined",
  "announced",
  "added",
  "updated",
  "confirmed",
  "confirm",
  "n",
  "na",
  "todo",
  "fixme",
  "missing",
  "omitted",
  "redacted",
  "withheld",
  "withhold",
  "undisclosed",
  "unprovided",
  "blank",
  "empty",
  "ask",
  "contact",
  "email",
  "message",
  "us",
]);

/** Words that only form a placeholder when an entire numberless string consists solely of them. */
const POSTAL_PLACEHOLDER_WORDS = new Set([
  ...STRICT_POSTAL_PLACEHOLDER_WORDS,
  "street",
  "enter",
  "insert",
  "add",
  "put",
  "fill",
  "in",
  "replace",
  "with",
  "change",
  "me",
  "update",
  "required",
  "hidden",
  "masked",
  "private",
  "confidential",
  "request",
  "test",
  "sample",
  "dummy",
  "fake",
  "example",
  "default",
]);

/** Explicit placeholder phrases/markers that invalidate an address even when digits or punctuation appear (e.g. "Address TBD 123", "Address: T-B-C 123", "Address: unknown 123", "Not available 123"). */
const EXPLICIT_POSTAL_PLACEHOLDER_RE =
  /\b(?:tbd|tba|tbc|t\s*[.-]\s*b\s*[.-]\s*[dac]\.?|n\s*[/. -]\s*a\.?|todo|fixme|placeholder|coming\s+soon|forthcoming|to\s+be\s+(?:determined|announced|added|provided|supplied|confirmed|updated|shared|entered|configured)|not\s+(?:yet\s+)?(?:provided|supplied|available|applicable|set|specified|entered|configured|listed|given|confirmed|disclosed)|(?:no|without)\s+(?:(?:mailing|postal|physical|street|store|shop|business|company|merchant)\s+){0,2}address(?:\s+(?:on\s+file|provided|supplied|available|given|listed|set|specified|configured|entered|yet))?|(?:(?:mailing|postal|physical|street|store|shop|business|company|merchant)\s+)?address\s+(?:on\s+file|on\s+request|upon\s+request|by\s+request|pending|unknown|unavailable|missing|omitted|redacted|withheld|hidden|private|confidential|undisclosed|unlisted|masked|blank|empty|forthcoming|to\s+follow|to\s+be\s+(?:determined|announced|added|provided|supplied|confirmed|updated|shared)|not\s+(?:yet\s+)?(?:provided|supplied|available|applicable|set|specified|entered|configured|listed|given|confirmed|disclosed)|will\s+(?:follow|be\s+(?:provided|supplied|added|updated|confirmed|shared)))|(?:available|provided|supplied|given|shared)\s+(?:on|upon|by)\s+request|(?:contact|email|message|ask)(?:\s+us)?\s+for\s+(?:(?:our|the|a|mailing|postal|physical|street|store|business|company)\s+){0,2}address)\b/iu;

function isLegacyPostalPlaceholder(value: string): boolean {
  const normalized = value.normalize("NFKC");
  if (EXPLICIT_POSTAL_PLACEHOLDER_RE.test(normalized)) return true;
  const words = normalized
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  if (!words) return true;
  const canonicalWords = words.replace(/\bt\s+b\s+([dac])\b/g, "tb$1").replace(/\bn\s+a\b/g, "na");
  if (EXPLICIT_POSTAL_PLACEHOLDER_RE.test(canonicalWords)) return true;
  if (LEGACY_POSTAL_PLACEHOLDERS.has(canonicalWords)) return true;
  const compact = canonicalWords.replace(/\s+/g, "");
  if (compact === "na" || compact === "tbd" || compact === "tba" || compact === "tbc") return true;
  const tokens = canonicalWords.split(" ");
  const nonNumericTokens = tokens.filter((token) => !/^\p{N}+$/u.test(token));
  if (nonNumericTokens.length === 0) return true;
  if (nonNumericTokens.every((token) => STRICT_POSTAL_PLACEHOLDER_WORDS.has(token))) return true;
  if (
    !/\p{N}/u.test(canonicalWords) &&
    tokens.every((token) => POSTAL_PLACEHOLDER_WORDS.has(token))
  ) {
    return true;
  }
  return false;
}

function isInvalidStoredPostalAddress(value: unknown): boolean {
  if (typeof value !== "string") return true;
  const trimmed = value.trim();
  if (trimmed.length < 5 || trimmed.length > 240 || /\p{Cc}/u.test(trimmed)) return true;
  if (isLegacyPostalPlaceholder(trimmed)) return true;
  return isRatingGatedCopy(trimmed);
}

/**
 * Sanitizes rating-gated copy and malformed postal addresses inside an already-persisted historical
 * request policy so upgrading copy-guard rules never crashes storefront review reads or locks
 * operators out of profile export and remediation. Strict write validation (`parseProfile` /
 * `validateProfile`) never calls this.
 */
function sanitizeStoredRequestCopy(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  let next: Record<string, unknown> | null = null;
  let effectiveEnabled = raw.enabled === true;
  let effectivePostalAddress = typeof raw.postalAddress === "string" ? raw.postalAddress : null;
  if (
    (raw.postalAddress !== undefined &&
      raw.postalAddress !== null &&
      isInvalidStoredPostalAddress(raw.postalAddress)) ||
    (effectiveEnabled &&
      (effectivePostalAddress === null || isInvalidStoredPostalAddress(effectivePostalAddress)))
  ) {
    next ??= { ...raw };
    // Never invent a fake CAN-SPAM placeholder address; clear invalid values and pause requests.
    effectivePostalAddress = null;
    effectiveEnabled = false;
    next.postalAddress = null;
    next.enabled = false;
  }
  let effectiveSenderName = typeof raw.senderName === "string" ? raw.senderName : null;
  if (effectiveSenderName !== null && isRatingGatedCopy(effectiveSenderName)) {
    next ??= { ...raw };
    effectiveSenderName = effectiveEnabled ? "Store Reviews" : null;
    next.senderName = effectiveSenderName;
  }
  if (isRecord(raw.emailTemplate)) {
    let emailPatch: Record<string, unknown> | null = null;
    for (const field of EMAIL_TEXT_FIELDS) {
      const value = raw.emailTemplate[field];
      const composed =
        typeof value === "string" && effectiveSenderName
          ? value.replace(/\{\{\s*storeName\s*\}\}/gi, effectiveSenderName)
          : value;
      if (
        typeof value === "string" &&
        (emailCopyProblem(field, value) === "rating_gated" ||
          (typeof composed === "string" && isRatingGatedCopy(composed)))
      ) {
        emailPatch ??= { ...raw.emailTemplate };
        emailPatch[field] = DEFAULT_EMAIL_TEMPLATE[field];
      }
    }
    const candidateTemplate = emailPatch ?? raw.emailTemplate;
    const textOf = (field: (typeof EMAIL_TEXT_FIELDS)[number]): string =>
      typeof candidateTemplate[field] === "string"
        ? (candidateTemplate[field] as string)
        : DEFAULT_EMAIL_TEMPLATE[field];
    if (
      assembledEmailCopyIsRatingGated(
        {
          subjectTemplate: textOf("subjectTemplate"),
          reminderSubjectTemplate: textOf("reminderSubjectTemplate"),
          heading: textOf("heading"),
          introBody: textOf("introBody"),
          ctaLabel: textOf("ctaLabel"),
        },
        effectiveSenderName,
        null,
        null,
        effectivePostalAddress,
      )
    ) {
      emailPatch ??= { ...raw.emailTemplate };
      for (const field of EMAIL_TEXT_FIELDS) {
        emailPatch[field] = DEFAULT_EMAIL_TEMPLATE[field];
      }
      if (
        effectiveSenderName !== null &&
        assembledEmailCopyIsRatingGated(
          DEFAULT_EMAIL_TEMPLATE,
          effectiveSenderName,
          null,
          null,
          effectivePostalAddress,
        )
      ) {
        next ??= { ...raw };
        effectiveSenderName = effectiveEnabled ? "Store Reviews" : null;
        next.senderName = effectiveSenderName;
      }
    }
    if (emailPatch) {
      next ??= { ...raw };
      next.emailTemplate = emailPatch;
    }
  } else if (
    effectiveSenderName !== null &&
    assembledEmailCopyIsRatingGated(
      DEFAULT_EMAIL_TEMPLATE,
      effectiveSenderName,
      null,
      null,
      effectivePostalAddress,
    )
  ) {
    next ??= { ...raw };
    effectiveSenderName = effectiveEnabled ? "Store Reviews" : null;
    next.senderName = effectiveSenderName;
  }
  if (isRecord(raw.sms)) {
    const value = raw.sms.messageTemplate;
    if (
      typeof value === "string" &&
      (smsCopyProblem(value) === "rating_gated" ||
        assembledSmsCopyIsRatingGated(value, effectiveSenderName))
    ) {
      next ??= { ...raw };
      next.sms = { ...raw.sms, messageTemplate: DEFAULT_SMS_SETTINGS.messageTemplate };
    }
  }
  return next ?? raw;
}

export function storedRequestPolicyWasRepaired(raw: unknown): boolean {
  return sanitizeStoredRequestCopy(raw) !== raw;
}

export function normalizeStoredRequestPolicy(raw: RequestPolicyConfig): RequestPolicyConfig {
  return sanitizeStoredRequestCopy(raw) as RequestPolicyConfig;
}

export function normalizeStoredProfile(raw: unknown): ReviewsProfileV1 {
  const sanitized =
    isRecord(raw) && raw.requestPolicy !== undefined
      ? { ...raw, requestPolicy: sanitizeStoredRequestCopy(raw.requestPolicy) }
      : raw;
  return parseProfileWithBlocks(
    sanitized,
    DEFAULT_REVIEWS_PROFILE,
    (block, prefix, issues) => {
      if (!isRecord(block) || block.type !== "rating_banner") {
        return parseBlockSpec(block, prefix, issues);
      }
      const banner = { ...block };
      delete banner.fallbackScore;
      if (banner.scoreMode === "fixed") banner.scoreMode = "live";
      if (typeof banner.minReviewsToShow === "number" && banner.minReviewsToShow < 1) {
        banner.minReviewsToShow = 1;
      }
      if (typeof banner.labelTemplate !== "string" || !isRatingBannerLabel(banner.labelTemplate)) {
        banner.labelTemplate = "{count} reviews";
      }
      return parseBlockSpec(banner, prefix, issues);
    },
    true,
  );
}

export function validateProfile(raw: unknown): ReviewsProfileV1 {
  return parseProfile(raw, DEFAULT_REVIEWS_PROFILE);
}

function changedItems<T>(
  items: readonly T[],
  before: readonly T[],
  id: (item: T) => string,
): boolean {
  const prior = new Map(before.map((item) => [id(item), canonicalJson(item)]));
  return items.some((item) => prior.get(id(item)) !== canonicalJson(item));
}

/**
 * Whether moving from `current` to `desired` adds or changes live Checkout CRO: an enabled static
 * block, or an experiment that runs or names a winner. Turning CRO off needs no capability.
 */
export function changesLiveCheckoutCro(
  current: CheckoutCroConfig,
  desired: CheckoutCroConfig,
): boolean {
  return (
    changedItems(
      desired.blocks.filter((block) => block.enabled),
      current.blocks,
      (block) => block.id,
    ) ||
    changedItems(
      desired.experiments.filter(
        (experiment) => experiment.status === "running" || experiment.winnerVariantKey !== null,
      ),
      current.experiments,
      (experiment) => experiment.experimentId,
    )
  );
}

function canonicalJsonAt(value: unknown, depth: number): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (depth > MAX_JSON_DEPTH)
    failInvalid([`JSON document exceeds maximum nesting depth (${MAX_JSON_DEPTH})`]);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJsonAt(v, depth + 1)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .toSorted(([a], [b]) => compareCodeUnits(a, b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonAt(v, depth + 1)}`).join(",")}}`;
}

/**
 * Sorted-key JSON. Depth is capped so a hostile document cannot overflow the stack. Size is not:
 * the work is linear, untrusted input is size-checked before it gets here, and a stored config
 * can legitimately hold more than `MAX_JSON_NODES` values.
 */
export function canonicalJson(value: unknown): string {
  return canonicalJsonAt(value, 0);
}

export function profileSha256(profile: ReviewsProfileV1): string {
  return createHash("sha256").update(canonicalJson(profile)).digest("hex");
}

export function exportProfile(tenantId: string, version: number, profile: unknown): ProfileExport {
  if (
    typeof tenantId !== "string" ||
    !isUuid(tenantId) ||
    !Number.isSafeInteger(version) ||
    version < 1
  ) {
    failInvalid(["Expected a tenant UUID and positive version"]);
  }
  return {
    tenantId,
    version,
    profile: parseProfile(profile, DEFAULT_REVIEWS_PROFILE),
  };
}

export function parseProfileExport(raw: unknown): ProfileExport {
  if (
    !isRecord(raw) ||
    typeof raw.tenantId !== "string" ||
    typeof raw.version !== "number" ||
    Object.keys(raw).length !== 3
  ) {
    failInvalid(["Expected a profile export with tenantId, version, and profile"]);
  }
  return exportProfile(raw.tenantId, raw.version, raw.profile);
}

function collectDiffs(before: unknown, after: unknown, path: string, out: ProfileChange[]): void {
  if (canonicalJson(before) === canonicalJson(after)) return;
  if (isRecord(before) && isRecord(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].toSorted();
    for (const key of keys) {
      const childPath = path === "" ? key : `${path}.${key}`;
      const hasBefore = Object.hasOwn(before, key) && before[key] !== undefined;
      const hasAfter = Object.hasOwn(after, key) && after[key] !== undefined;
      if (!hasBefore && hasAfter) {
        out.push({ path: childPath, op: "add", before: undefined, after: after[key] });
      } else if (hasBefore && !hasAfter) {
        out.push({ path: childPath, op: "remove", before: before[key], after: undefined });
      } else {
        collectDiffs(before[key], after[key], childPath, out);
      }
    }
    return;
  }
  out.push({ path, op: "change", before, after });
}

export function diffProfile(current: ProfileExport, proposal: unknown): ProfilePlan {
  const desired = parseProfile(proposal, current.profile);
  const changes: ProfileChange[] = [];
  collectDiffs(current.profile, desired, "", changes);
  const planHash = createHash("sha256")
    .update(canonicalJson([current.tenantId, current.version, current.profile, desired]))
    .digest("hex");
  return {
    tenantId: current.tenantId,
    baseVersion: current.version,
    planHash,
    changes,
    desired,
  };
}

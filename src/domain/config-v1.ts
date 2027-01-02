import { createHash } from "node:crypto";
import { scanForRawSecrets } from "./config-kit/secrets.ts";
import { isSafeKey } from "./content.ts";
import { ReviewError } from "./errors.ts";
import { SUPPORTED_LOCALES, type Locale } from "./locales.ts";
import {
  assertConfigDocumentWithinLimits,
  assertSafeJsonStructure,
  MAX_CONFIG_DOCUMENT_BYTES,
  MAX_CONFIG_RESPONSE_BYTES,
  MAX_JSON_DEPTH,
  MAX_JSON_NODES,
} from "./json-structure.ts";
import {
  DEPLOYMENT_SLUG_PATTERN,
  ENV_SLOT_PATTERN,
  PLAN_HASH_PATTERN,
  REVISION_PATTERN,
  SECRET_REF_PATTERN,
  SHA256_HEX_PATTERN,
  parseExpectedRevisionValue,
  parseIdempotencyKeyValue,
  parsePlanHashValue,
} from "./config-preconditions.ts";
import { DEFAULT_EMAIL_TEMPLATE, assembledEmailCopyIsRatingGated } from "./email-template.ts";
import {
  INCENTIVE_REWARD_TYPES,
  renderStructuredIncentiveDisclosure,
  vettedIncentiveDisclosureFor,
  vettedIncentiveDisclosures,
  type IncentiveRewardType,
} from "./incentive-disclosure.ts";
import {
  needsAmountReconciliation,
  presentationDisclosureFacts,
  withinRewardCap,
  type AmountUnitScale,
} from "./incentive-program.ts";
import { assembledSmsCopyIsRatingGated } from "./sms-settings.ts";
import {
  DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
  MAX_FIXED_AMOUNT_OFF_CENTS,
  MAX_LOYALTY_POINTS,
  MAX_PERCENTAGE_OFF,
  validateIncentiveProgramInput,
  type IncentiveProgramInput,
  type RewardType,
} from "./incentives.ts";
import {
  MAX_WEBHOOK_ENDPOINTS_PER_TENANT,
  OUTBOUND_WEBHOOK_TOPICS,
  validateOutboundWebhookInput,
  type OutboundWebhookTopic,
} from "./outbound-webhooks.ts";
import {
  DEFAULT_PUBLISH_POLICY,
  findForbiddenSignals,
  isRecord,
  MAX_CUSTOM_PROFANITY_WORD_CHARS,
  MAX_CUSTOM_PROFANITY_WORDS,
  parsePublishPolicy,
  type PublishPolicyConfig,
  type PublishPolicyOptions,
} from "./policy.ts";
import {
  PRODUCT_GROUP_MEMBER_ROLES,
  PRODUCT_GROUP_SCOPES,
  parseProductGroupConfigMembers,
  parseProductGroupInput,
  type ProductGroupMemberRole,
  type ProductGroupScope,
} from "./product-groups.ts";
import {
  RETAIL_SYNDICATION_PARTNERS,
  SYNDICATION_TRANSPORTS,
  validateSyndicationTargetInput,
  type RetailSyndicationPartner,
  type SyndicationTransport,
} from "./retail-syndication-delivery.ts";
import {
  BUILTIN_TRUST_ICONS,
  CHECKOUT_BLOCK_SLOTS,
  DEFAULT_CHECKOUT_CRO_CONFIG,
  DEFAULT_HOST_BINDING,
  DEFAULT_REQUEST_POLICY,
  DEFAULT_REVIEWS_PROFILE,
  DEFAULT_WIDGETS_CONFIG,
  MAX_STATIC_CHECKOUT_BLOCKS,
  REVIEWS_PROFILE_SCHEMA_VERSION,
  canonicalJson,
  parseProfile,
  parseRequestPolicy,
  type CheckoutCroConfig,
  type HostBindingConfig,
  type RequestPolicyConfig,
  type ReviewsProfileV1,
  type WidgetsConfig,
} from "./reviews-profile.ts";
import { CHECKOUT_EXPERIMENT_ELIGIBLE_SLOTS } from "./checkout-cro-spec.ts";
import { EMAIL_TEXT_FIELDS, type EmailTemplateConfig } from "./email-template.ts";
import {
  SMS_DELAY_HOURS_MAX,
  SMS_PROVIDERS,
  SMS_TEMPLATE_MAX,
  SMS_TIME_ZONE_MAX,
  type StoredSmsSettings,
} from "./sms-settings.ts";
import {
  FLOATING_TAB_POSITIONS,
  WIDGET_COLOR_SCHEMES,
  WIDGET_FONT_FAMILIES,
  WIDGET_LAYOUTS,
  WIDGET_MAX_RADIUS_PX,
  WIDGET_STAR_STYLES,
  type WidgetThemeConfig,
} from "./widget-theme.ts";
import {
  HELPDESK_TRIGGERS,
  INTEGRATION_KINDS,
  INTEGRATION_SETTINGS_V1_KEYS,
  LOW_RATING_MAX_CHOICES,
  LOYALTY_PROVIDERS,
  NATIVE_API_LOYALTY_PROVIDERS,
  OPTIONAL_INTEGRATION_SETTINGS_V1,
  integrationSettingsFromV1,
  integrationSettingsToV1,
  isIntegrationKind,
  parseIntegrationSettings,
  type IntegrationKind,
} from "./ecosystem-integrations.ts";
import { FLAG_CHECKS } from "./screening.ts";
import { SYNDICATION_CHANNELS, type SyndicationChannel } from "./syndication-feed.ts";
import { validateHttpsMediaUrl } from "./ssrf.ts";
import { trimTrailingSlashes } from "./base-url.ts";

export const REVIEWS_CONFIG_SCHEMA_ID = "archway.reviews.config.v1" as const;
export const REVIEWS_CONFIG_SCHEMA_VERSION = "1" as const;
export const REVIEWS_CONFIG_SCHEMA_URI =
  "https://schemas.archwayai.com/config/archway.reviews.config.v1.json" as const;
export const LEGACY_PUBLISH_POLICY_ADAPTER =
  "archway.reviews.config.v1#legacy-publish-policy" as const;

export interface SecretRef {
  readonly $secretRef: string;
}

export {
  assertConfigDocumentWithinLimits,
  assertSafeJsonStructure,
  ENV_SLOT_PATTERN,
  MAX_CONFIG_DOCUMENT_BYTES,
  MAX_CONFIG_RESPONSE_BYTES,
  MAX_JSON_DEPTH,
  MAX_JSON_NODES,
  PLAN_HASH_PATTERN,
  REVISION_PATTERN,
  SECRET_REF_PATTERN,
  parseExpectedRevisionValue,
  parseIdempotencyKeyValue,
  parsePlanHashValue,
};
export const RESOURCE_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DOMAIN_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const PROTOTYPE_POLLUTION_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const INCENTIVE_RATING_GATE_TOKENS: ReadonlySet<string> = new Set([
  "rating",
  "ratings",
  "star",
  "stars",
  "sentiment",
  "positive",
  "negative",
  "threshold",
]);
const SECRET_QUERY_PARAM_FRAGMENTS = [
  "token",
  "secret",
  "key",
  "sig",
  "auth",
  "password",
  "passwd",
  "credential",
  "x-amz-",
  "x-goog-",
] as const;

const FORBIDDEN_SECRET_OR_PII_KEYS: ReadonlySet<string> = new Set([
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
  "credential",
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

const RAW_SECRET_RULES: ReadonlyArray<{ readonly rule: string; readonly pattern: RegExp }> = [
  {
    rule: "stripe_key",
    pattern: new RegExp(`\\b(?:${["sk", "rk", "pk"].join("|")})_(?:live|test)_[A-Za-z0-9]{10,}\\b`),
  },
  {
    rule: "shopify_token",
    pattern: new RegExp(
      `\\b(?:${["shpat", "shpca", "shppa", "shpss"].join("|")})_[A-Za-z0-9_-]{8,}`,
    ),
  },
  {
    rule: "webhook_signing_secret",
    pattern: new RegExp(`\\b${["wh", "sec"].join("")}_[A-Za-z0-9+/=_-]{8,}`),
  },
  {
    rule: "github_token",
    pattern: new RegExp(
      `\\b(?:${["ghp", "gho", "ghu", "ghs", "ghr"].join("|")})_[A-Za-z0-9]{16,}\\b`,
    ),
  },
  {
    rule: "github_fine_grained_token",
    pattern: new RegExp(`\\b${["github", "pat"].join("_")}_[A-Za-z0-9_]{16,}\\b`),
  },
  {
    rule: "aws_access_key",
    pattern: new RegExp(
      `\\b(?:${[["AK", "IA"].join(""), ["AS", "IA"].join("")].join("|")})[0-9A-Z]{16}\\b`,
    ),
  },
  {
    rule: "slack_token",
    pattern: new RegExp(`\\b${["xo", "x"].join("")}[baprs]-[A-Za-z0-9-]{10,}\\b`),
  },
  {
    rule: "resend_api_key",
    pattern: /(?:^|[\s:=])re_[A-Za-z0-9_-]{16,}/,
  },
  {
    rule: "jwt_token",
    pattern: /\.eyJ(?<=\beyJ[A-Za-z0-9_-]{8,}\.eyJ)[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  },
  {
    rule: "embedded_url_credentials",
    pattern: /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^/\s@:]{0,128}:[^/\s@]{1,256}@/i,
  },
  {
    rule: "auth_header_credential",
    pattern: /\bAuthorization\s*:\s*(?:Bearer|Basic)\s+[A-Za-z0-9+/_.-]{6,}=*/i,
  },
  {
    rule: "bearer_token",
    pattern:
      /\bBearer\s+(?=[A-Za-z0-9+/_.-]{12,}=*\b)(?=[A-Za-z0-9+/_.-]*[0-9_.-])[A-Za-z0-9+/_.-]+={0,2}\b/,
  },
  {
    rule: "basic_auth_credential",
    pattern:
      /\bBasic\s+(?:[A-Za-z0-9+/]{12,}={1,2}|(?=[A-Za-z0-9+/]{12,}\b)(?:(?=[A-Za-z0-9+/]*[0-9+/])|(?=[A-Za-z0-9+/]*[a-z][A-Z]))[A-Za-z0-9+/]+)\b/,
  },
  {
    rule: "pem_private_key",
    pattern: new RegExp(
      `${["---", "--", "BEG", "IN"].join("")} (?:[A-Z0-9 ]+ )?${["PRI", "VATE"].join("")} KEY-----`,
    ),
  },
  {
    rule: "archway_api_key",
    pattern: new RegExp(`\\b${"arch"}_(?:live|test|sk)_[A-Za-z0-9_-]{16,}\\b`),
  },
];

export interface HostSecretsConfigV1 {
  readonly host_client_secret: SecretRef | null;
  readonly checkout_signing_secret: SecretRef | null;
  readonly revalidate_secret: SecretRef | null;
}

export interface HostConfigV1 {
  readonly kind: "shopify" | "commerce";
  readonly shop_domain: string | null;
  readonly deployment: string | null;
  readonly storefront_base_url: string | null;
  readonly secrets: HostSecretsConfigV1;
}

export interface RequestPolicyConfigV1 {
  readonly enabled: boolean;
  readonly delay_basis: "delivered" | "fulfilled";
  readonly delay_days: number;
  readonly fallback_days: number;
  readonly reminders: number;
  readonly reminder_delay_days: number;
  readonly dedup_window_days: number;
  readonly max_products_per_request: number;
  readonly consent_mode: "subscribed_only" | "existing_customer_optout";
  readonly excluded_product_ids: readonly string[];
  readonly sender_name: string | null;
  readonly sender_domain: string | null;
  readonly postal_address: string | null;
  readonly sender_adapter: RequestPolicyConfig["senderAdapter"];
  readonly email_template?: EmailTemplateConfigV1;
  readonly sms?: SmsSettingsConfigV1;
}

export interface EmailTemplateConfigV1 {
  readonly subject_template: string;
  readonly reminder_subject_template: string;
  readonly heading: string;
  readonly intro_body: string;
  readonly cta_label: string;
  readonly logo_url: string | null;
  readonly accent_color: EmailTemplateConfig["accentColor"];
  readonly show_product_thumbnails: boolean;
  readonly show_quick_star_links: boolean;
}

/** Profile (camelCase) key to config (snake_case) key for `request_policy.email_template`. */
const EMAIL_TEMPLATE_V1_KEYS = {
  subjectTemplate: "subject_template",
  reminderSubjectTemplate: "reminder_subject_template",
  heading: "heading",
  introBody: "intro_body",
  ctaLabel: "cta_label",
  logoUrl: "logo_url",
  accentColor: "accent_color",
  showProductThumbnails: "show_product_thumbnails",
  showQuickStarLinks: "show_quick_star_links",
} as const satisfies Record<keyof EmailTemplateConfig, keyof EmailTemplateConfigV1>;

export function emailTemplateToV1(t: EmailTemplateConfig): EmailTemplateConfigV1 {
  return {
    subject_template: t.subjectTemplate,
    reminder_subject_template: t.reminderSubjectTemplate,
    heading: t.heading,
    intro_body: t.introBody,
    cta_label: t.ctaLabel,
    logo_url: t.logoUrl,
    accent_color: t.accentColor,
    show_product_thumbnails: t.showProductThumbnails,
    show_quick_star_links: t.showQuickStarLinks,
  };
}

export function emailTemplateFromV1(t: EmailTemplateConfigV1): EmailTemplateConfig {
  return {
    subjectTemplate: t.subject_template,
    reminderSubjectTemplate: t.reminder_subject_template,
    heading: t.heading,
    introBody: t.intro_body,
    ctaLabel: t.cta_label,
    logoUrl: t.logo_url,
    accentColor: t.accent_color,
    showProductThumbnails: t.show_product_thumbnails,
    showQuickStarLinks: t.show_quick_star_links,
  };
}

/**
 * Reports every key of `raw` that is not one of `v1Keys`' snake_case keys (a camelCase key too) and
 * renames only the known ones, so an unknown key never reaches the profile parser as a valid one.
 */
function v1KeysToProfile(
  raw: unknown,
  v1Keys: Readonly<Record<string, string>>,
  path: string,
  issues: ConfigValidationIssue[],
): unknown {
  if (!isPlainObject(raw)) return raw;
  const toCamel = new Map(Object.entries(v1Keys).map(([camel, snake]) => [snake, camel]));
  checkAllowedKeys(raw, new Set(toCamel.keys()), path, issues);
  return Object.fromEntries(
    Object.entries(raw).flatMap(([key, v]) => {
      const camel = toCamel.get(key);
      return camel ? [[camel, v]] : [];
    }),
  );
}

export interface SmsSettingsConfigV1 {
  readonly enabled: boolean;
  readonly provider: StoredSmsSettings["provider"];
  readonly sender_number: string | null;
  readonly quiet_hours_start: string;
  readonly quiet_hours_end: string;
  readonly time_zone: string;
  readonly message_template: string;
  readonly sms_delay_hours_after_email?: number;
}

/** Profile (camelCase) key to config (snake_case) key for `request_policy.sms`. */
const SMS_SETTINGS_V1_KEYS = {
  enabled: "enabled",
  provider: "provider",
  senderNumber: "sender_number",
  quietHoursStart: "quiet_hours_start",
  quietHoursEnd: "quiet_hours_end",
  timeZone: "time_zone",
  messageTemplate: "message_template",
  smsDelayHoursAfterEmail: "sms_delay_hours_after_email",
} as const satisfies Record<keyof StoredSmsSettings, keyof SmsSettingsConfigV1>;

export function smsSettingsToV1(s: StoredSmsSettings): SmsSettingsConfigV1 {
  return {
    enabled: s.enabled,
    provider: s.provider,
    sender_number: s.senderNumber,
    quiet_hours_start: s.quietHoursStart,
    quiet_hours_end: s.quietHoursEnd,
    time_zone: s.timeZone,
    message_template: s.messageTemplate,
    ...(s.smsDelayHoursAfterEmail === undefined
      ? {}
      : { sms_delay_hours_after_email: s.smsDelayHoursAfterEmail }),
  };
}

export function smsSettingsFromV1(s: SmsSettingsConfigV1): StoredSmsSettings {
  return {
    enabled: s.enabled,
    provider: s.provider,
    senderNumber: s.sender_number,
    quietHoursStart: s.quiet_hours_start,
    quietHoursEnd: s.quiet_hours_end,
    timeZone: s.time_zone,
    messageTemplate: s.message_template,
    ...(s.sms_delay_hours_after_email === undefined
      ? {}
      : { smsDelayHoursAfterEmail: s.sms_delay_hours_after_email }),
  };
}

export interface WidgetThemeConfigV1 {
  readonly accent_color: WidgetThemeConfig["accentColor"];
  readonly star_color: WidgetThemeConfig["starColor"];
  readonly star_style: WidgetThemeConfig["starStyle"];
  readonly layout: WidgetThemeConfig["layout"];
  readonly color_scheme: WidgetThemeConfig["colorScheme"];
  readonly font_family: WidgetThemeConfig["fontFamily"];
  readonly border_radius_px: number;
  readonly show_histogram: boolean;
  readonly show_ai_summary: boolean;
  readonly show_attributes: boolean;
  readonly show_qa: boolean;
  readonly show_media_strip: boolean;
  readonly floating_tab_enabled: boolean;
  readonly floating_tab_position: WidgetThemeConfig["floatingTabPosition"];
}

/** Profile (camelCase) key to config (snake_case) key for `widgets.theme`. */
const WIDGET_THEME_V1_KEYS = {
  accentColor: "accent_color",
  starColor: "star_color",
  starStyle: "star_style",
  layout: "layout",
  colorScheme: "color_scheme",
  fontFamily: "font_family",
  borderRadiusPx: "border_radius_px",
  showHistogram: "show_histogram",
  showAiSummary: "show_ai_summary",
  showAttributes: "show_attributes",
  showQa: "show_qa",
  showMediaStrip: "show_media_strip",
  floatingTabEnabled: "floating_tab_enabled",
  floatingTabPosition: "floating_tab_position",
} as const satisfies Record<keyof WidgetThemeConfig, keyof WidgetThemeConfigV1>;

export function widgetThemeToV1(t: WidgetThemeConfig): WidgetThemeConfigV1 {
  return {
    accent_color: t.accentColor,
    star_color: t.starColor,
    star_style: t.starStyle,
    layout: t.layout,
    color_scheme: t.colorScheme,
    font_family: t.fontFamily,
    border_radius_px: t.borderRadiusPx,
    show_histogram: t.showHistogram,
    show_ai_summary: t.showAiSummary,
    show_attributes: t.showAttributes,
    show_qa: t.showQa,
    show_media_strip: t.showMediaStrip,
    floating_tab_enabled: t.floatingTabEnabled,
    floating_tab_position: t.floatingTabPosition,
  };
}

export function widgetThemeFromV1(t: WidgetThemeConfigV1): WidgetThemeConfig {
  return {
    accentColor: t.accent_color,
    starColor: t.star_color,
    starStyle: t.star_style,
    layout: t.layout,
    colorScheme: t.color_scheme,
    fontFamily: t.font_family,
    borderRadiusPx: t.border_radius_px,
    showHistogram: t.show_histogram,
    showAiSummary: t.show_ai_summary,
    showAttributes: t.show_attributes,
    showQa: t.show_qa,
    showMediaStrip: t.show_media_strip,
    floatingTabEnabled: t.floating_tab_enabled,
    floatingTabPosition: t.floating_tab_position,
  };
}

export interface WidgetsConfigV1 {
  readonly default_sort: "most_recent";
  readonly page_size: number;
  readonly show_verified_badge: boolean;
  readonly show_photos: boolean;
  readonly rich_snippets_product_json_ld: boolean;
  readonly rich_snippets_store_reviews_json_ld: false;
  readonly metafield_sync_enabled: boolean;
  readonly theme?: WidgetThemeConfigV1;
  readonly auto_translate?: boolean;
  readonly default_locale?: Locale;
}

export interface IncentiveProgramConfigV1 {
  readonly enabled: boolean;
  readonly reward_type: RewardType;
  readonly reward_value: number;
  readonly currency_code: string | null;
  readonly min_order_cents: number | null;
  readonly code_prefix: string;
  readonly expires_in_days: number;
  readonly require_media: boolean;
  readonly disclosure_text: string;
  /**
   * Present only as `legacy_hundredths`, on a program whose amounts were saved in hundredths
   * before 0077 and read differently in the currency's minor units. A program without it is in
   * minor units, so every other program exports exactly as before.
   */
  readonly amount_unit_scale?: AmountUnitScale;
}

export interface ProductReviewGroupMemberConfigV1 {
  readonly product_id: string;
  readonly role: ProductGroupMemberRole;
}

export interface ProductReviewGroupConfigV1 {
  readonly group_key: string;
  readonly scope: ProductGroupScope;
  readonly title: string;
  readonly members: readonly ProductReviewGroupMemberConfigV1[];
}

export interface OutboundWebhookConfigV1 {
  readonly key: string;
  readonly url: string;
  readonly topics: readonly OutboundWebhookTopic[];
  readonly enabled: boolean;
  readonly signing_secret_ref: SecretRef;
}

export interface RetailSyndicationTargetConfigV1 {
  readonly partner: RetailSyndicationPartner;
  readonly channel: SyndicationChannel;
  readonly transport: SyndicationTransport;
  readonly endpoint_url: string;
  readonly partner_account_id: string | null;
  readonly auth_header_name: string;
  readonly auth_secret_ref: SecretRef | null;
  readonly enabled: boolean;
}

export interface EcosystemIntegrationConfigV1 {
  readonly kind: IntegrationKind;
  readonly enabled: boolean;
  /** snake_case keys of `INTEGRATION_SETTINGS_V1_KEYS[kind]`. */
  readonly settings: Readonly<Record<string, unknown>>;
  readonly credential_ref: SecretRef | null;
}

export interface ReviewsConfigResourcesV1 {
  readonly host: HostConfigV1;
  readonly publish_policy: PublishPolicyConfig & PublishPolicyOptions;
  readonly request_policy: RequestPolicyConfigV1;
  readonly widgets: WidgetsConfigV1;
  readonly checkout_cro: CheckoutCroConfig;
  readonly incentive_program: IncentiveProgramConfigV1;
  readonly product_review_groups: readonly ProductReviewGroupConfigV1[];
  readonly outbound_webhooks: readonly OutboundWebhookConfigV1[];
  readonly retail_syndication_targets: readonly RetailSyndicationTargetConfigV1[];
  readonly ecosystem_integrations: readonly EcosystemIntegrationConfigV1[];
}

export interface ReviewsConfigDocumentV1 {
  readonly schema: typeof REVIEWS_CONFIG_SCHEMA_ID;
  readonly schema_version: typeof REVIEWS_CONFIG_SCHEMA_VERSION;
  readonly content_sha256: string;
  readonly resources: ReviewsConfigResourcesV1;
}

export type ReviewsConfigResourceSection = keyof ReviewsConfigResourcesV1;

export const REVIEWS_CONFIG_RESOURCE_SECTIONS: readonly ReviewsConfigResourceSection[] = [
  "host",
  "publish_policy",
  "request_policy",
  "widgets",
  "checkout_cro",
  "incentive_program",
  "product_review_groups",
  "outbound_webhooks",
  "retail_syndication_targets",
  "ecosystem_integrations",
] as const;

export interface ConfigValidationIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export interface ReviewsConfigValidationResult {
  readonly valid: boolean;
  readonly adapted_from: string | null;
  readonly issues: readonly ConfigValidationIssue[];
  readonly warnings: readonly ConfigValidationIssue[];
  readonly canonical: ReviewsConfigDocumentV1 | null;
  readonly revision: string | null;
  readonly content_sha256: string | null;
  readonly specified_sections: readonly ReviewsConfigResourceSection[];
}

export type ConfigDiffAction = "create" | "update" | "delete" | "unchanged";

export interface ConfigDiffOperation {
  readonly resource: string;
  readonly action: ConfigDiffAction;
  readonly before: unknown;
  readonly after: unknown;
}

export interface ConfigDiffRisk {
  readonly level: "low" | "medium" | "high";
  readonly reasons: readonly string[];
}

export interface ConfigDiffSummary {
  readonly create: number;
  readonly update: number;
  readonly delete: number;
  readonly unchanged: number;
}

export interface ReviewsConfigDiffPlan {
  readonly schema: typeof REVIEWS_CONFIG_SCHEMA_ID;
  readonly schema_version: typeof REVIEWS_CONFIG_SCHEMA_VERSION;
  readonly adapted_from: string | null;
  readonly base_revision: string;
  readonly desired_revision: string;
  readonly plan_hash: string;
  readonly prune: boolean;
  readonly in_sync: boolean;
  readonly has_changes: boolean;
  readonly summary: ConfigDiffSummary;
  readonly risk: ConfigDiffRisk;
  readonly operations: readonly ConfigDiffOperation[];
  readonly unmanaged: readonly string[];
  readonly desired: ReviewsConfigDocumentV1;
  readonly effective_desired: ReviewsConfigDocumentV1;
  readonly specified_sections: readonly ReviewsConfigResourceSection[];
}

export const DEFAULT_INCENTIVE_PROGRAM_V1: IncentiveProgramConfigV1 = {
  enabled: false,
  reward_type: "percentage_off",
  reward_value: 10,
  currency_code: null,
  min_order_cents: null,
  code_prefix: "THANKS",
  expires_in_days: 30,
  require_media: false,
  disclosure_text: DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
};

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareIntegrationKinds(a: IntegrationKind, b: IntegrationKind): number {
  return INTEGRATION_KINDS.indexOf(a) - INTEGRATION_KINDS.indexOf(b);
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isSecretRefObject(value: unknown): value is SecretRef {
  return (
    isPlainObject(value) && Object.keys(value).length === 1 && typeof value.$secretRef === "string"
  );
}

export function isValidSecretRef(value: unknown): value is SecretRef {
  return (
    isSecretRefObject(value) &&
    SECRET_REF_PATTERN.test(value.$secretRef) &&
    !value.$secretRef.includes("..") &&
    scanStringForRawSecrets(value.$secretRef) === null
  );
}

export function stripUrlQueryAndFragment(rawUrl: string): string {
  const parsed = URL.parse(rawUrl);
  if (!parsed) return rawUrl;
  return `${parsed.origin}${parsed.pathname}`;
}

export function isSecretQueryParamName(paramKey: string): boolean {
  const lower = paramKey.toLowerCase();
  return SECRET_QUERY_PARAM_FRAGMENTS.some((frag) => lower.includes(frag));
}

export function findSecretQueryParam(url: URL): string | null {
  // One parameter at a time: Node reads a query of many names without values in quadratic time.
  for (const part of new Set(url.search.slice(1).split("&"))) {
    for (const paramKey of new URLSearchParams(part).keys()) {
      if (isSecretQueryParamName(paramKey)) return paramKey;
    }
  }
  return null;
}

export function scanStringForRawSecrets(value: string): string | null {
  for (const { rule, pattern } of RAW_SECRET_RULES) {
    if (pattern.test(value)) return rule;
  }
  return null;
}

export const REVIEWS_SECRET_REF_SCHEMES = [
  "env",
  "custody",
  "vault",
  "doppler",
  "connect",
] as const;

const MAX_SECRET_ISSUES = 100;

/** At most `MAX_SECRET_ISSUES` findings: each repeats its path, so the answer could outgrow the input. */
export function scanValueForRawSecrets(value: unknown, basePath = ""): ConfigValidationIssue[] {
  const safe = assertSafeJsonStructure(value);
  if (!safe.ok) return [safe.issue];
  const issues: ConfigValidationIssue[] = [];
  const seen = new Set<string>();
  const pushUnique = (issue: ConfigValidationIssue): void => {
    if (issues.length >= MAX_SECRET_ISSUES) return;
    const key = `${issue.path}\0${issue.code}`;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push(issue);
  };
  const visit = (node: unknown, path: string, depth: number): void => {
    if (depth > MAX_JSON_DEPTH) return;
    if (typeof node === "string") {
      const rule = scanStringForRawSecrets(node);
      if (rule) {
        pushUnique({
          path: path || "$",
          code: "RAW_SECRET_FORBIDDEN",
          message: `Raw secret material detected (${rule}); use a { "$secretRef": "env:..." } pointer instead`,
        });
      }
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        visit(node[i], path ? `${path}[${i}]` : `[${i}]`, depth + 1);
      }
      return;
    }
    if (isPlainObject(node)) {
      if (isSecretRefObject(node)) {
        const rule = scanStringForRawSecrets(node.$secretRef);
        if (rule) {
          pushUnique({
            path: path ? `${path}.$secretRef` : "$secretRef",
            code: "RAW_SECRET_FORBIDDEN",
            message: `Raw secret material detected inside $secretRef (${rule}); use a secret pointer such as env:VAR_NAME`,
          });
        }
        return;
      }
      for (const key of Object.keys(node).toSorted(compareCodeUnits)) {
        const nextPath = path ? `${path}.${key}` : key;
        const normalized = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
        if (FORBIDDEN_SECRET_OR_PII_KEYS.has(normalized)) {
          pushUnique({
            path: nextPath,
            code: "RAW_SECRET_FORBIDDEN",
            message:
              "Forbidden secret or PII field detected in declarative config JSON; use structured $secretRef pointers",
          });
        }
        visit(node[key], nextPath, depth + 1);
      }
    }
  };
  visit(value, basePath, 0);

  const kitFindings = scanForRawSecrets(value, {
    basePath,
    allowedSchemes: REVIEWS_SECRET_REF_SCHEMES,
    maxDepth: MAX_JSON_DEPTH,
    maxValues: MAX_JSON_NODES,
  });
  for (const finding of kitFindings) {
    if (
      finding.code === "RAW_SECRET_TOKEN" ||
      finding.code === "FORBIDDEN_SECRET_FIELD" ||
      finding.code === "NON_PLAIN_OBJECT"
    ) {
      pushUnique({
        path: finding.path,
        code: "RAW_SECRET_FORBIDDEN",
        message:
          "Raw secret material or forbidden secret field detected in declarative config JSON; use structured $secretRef pointers",
      });
    } else if (finding.code === "INVALID_SECRET_REF") {
      const isRawInRef = finding.rule === "raw_secret_in_ref";
      pushUnique({
        path: finding.path,
        code: isRawInRef ? "RAW_SECRET_FORBIDDEN" : "INVALID_SECRET_REF",
        message: isRawInRef
          ? "Raw secret material detected inside $secretRef; use a secret pointer such as env:VAR_NAME"
          : "Invalid $secretRef pointer format",
      });
    } else if (finding.code === "FORBIDDEN_KEY") {
      pushUnique({
        path: finding.path,
        code: "INVALID_PROTOTYPE_KEY",
        message: "Forbidden prototype-pollution key detected",
      });
    } else if (finding.code === "MAX_DEPTH_EXCEEDED" || finding.code === "MAX_VALUES_EXCEEDED") {
      pushUnique({
        path: finding.path,
        code: "STRUCTURE_LIMIT_EXCEEDED",
        message: "Configuration exceeds structural safety limits",
      });
    }
  }
  return issues;
}

export function computeConfigContentSha256(resources: ReviewsConfigResourcesV1): string {
  return sha256Hex(
    canonicalJson({
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources,
    }),
  );
}

export function revisionForConfigDocument(
  doc: Pick<ReviewsConfigDocumentV1, "content_sha256">,
): string {
  return `cfg_${doc.content_sha256.slice(0, 16)}`;
}

export function hostConfigFromProfile(
  host: HostBindingConfig,
  secretRefOverrides?: Partial<Record<keyof HostSecretsConfigV1, string | null>> | null,
): HostConfigV1 {
  const resolveRef = (
    overrideKey: keyof HostSecretsConfigV1,
    slot: string | null,
  ): SecretRef | null => {
    if (secretRefOverrides && Object.hasOwn(secretRefOverrides, overrideKey)) {
      const refStr = secretRefOverrides[overrideKey];
      return typeof refStr === "string" &&
        SECRET_REF_PATTERN.test(refStr) &&
        !refStr.includes("..") &&
        scanStringForRawSecrets(refStr) === null
        ? { $secretRef: refStr }
        : null;
    }
    return slot ? { $secretRef: `env:${slot}` } : null;
  };
  return {
    kind: host.kind,
    shop_domain: host.shopDomain,
    deployment: host.deployment,
    storefront_base_url: host.storefrontBaseUrl,
    secrets: {
      host_client_secret: resolveRef("host_client_secret", host.secretSlots.hostClientSecretSlot),
      checkout_signing_secret: resolveRef(
        "checkout_signing_secret",
        host.secretSlots.checkoutSigningSecretSlot,
      ),
      revalidate_secret: resolveRef("revalidate_secret", host.secretSlots.revalidateSecretSlot),
    },
  };
}

export function hostSecretRefToSlot(ref: SecretRef | null): string | null {
  if (!ref) return null;
  const match = ENV_SLOT_PATTERN.exec(ref.$secretRef);
  return match ? (match[1] ?? null) : null;
}

export function hostConfigToProfile(host: HostConfigV1): HostBindingConfig {
  return {
    kind: host.kind,
    shopDomain: host.shop_domain,
    deployment: host.deployment,
    storefrontBaseUrl: host.storefront_base_url,
    secretSlots: {
      hostClientSecretSlot: hostSecretRefToSlot(host.secrets.host_client_secret),
      checkoutSigningSecretSlot: hostSecretRefToSlot(host.secrets.checkout_signing_secret),
      revalidateSecretSlot: hostSecretRefToSlot(host.secrets.revalidate_secret),
    },
  };
}

export function requestPolicyFromProfile(rp: RequestPolicyConfig): RequestPolicyConfigV1 {
  return {
    enabled: rp.enabled,
    delay_basis: rp.delayBasis,
    delay_days: rp.delayDays,
    fallback_days: rp.fallbackDays,
    reminders: rp.reminders,
    reminder_delay_days: rp.reminderDelayDays,
    dedup_window_days: rp.dedupWindowDays,
    max_products_per_request: rp.maxProductsPerRequest,
    consent_mode: rp.consentMode,
    excluded_product_ids: [...new Set(rp.excludedProductIds)].toSorted(compareCodeUnits),
    sender_name: rp.senderName,
    sender_domain: rp.senderDomain,
    postal_address: rp.postalAddress,
    sender_adapter: rp.senderAdapter,
    ...(rp.emailTemplate ? { email_template: emailTemplateToV1(rp.emailTemplate) } : {}),
    ...(rp.sms ? { sms: smsSettingsToV1(rp.sms) } : {}),
  };
}

export function requestPolicyToProfile(rp: RequestPolicyConfigV1): RequestPolicyConfig {
  return {
    enabled: rp.enabled,
    delayBasis: rp.delay_basis,
    delayDays: rp.delay_days,
    fallbackDays: rp.fallback_days,
    reminders: rp.reminders,
    reminderDelayDays: rp.reminder_delay_days,
    dedupWindowDays: rp.dedup_window_days,
    maxProductsPerRequest: rp.max_products_per_request,
    consentMode: rp.consent_mode,
    excludedProductIds: [...new Set(rp.excluded_product_ids)].toSorted(compareCodeUnits),
    senderName: rp.sender_name,
    senderDomain: rp.sender_domain,
    postalAddress: rp.postal_address,
    senderAdapter: rp.sender_adapter,
    ...(rp.email_template ? { emailTemplate: emailTemplateFromV1(rp.email_template) } : {}),
    ...(rp.sms ? { sms: smsSettingsFromV1(rp.sms) } : {}),
  };
}

export function widgetsFromProfile(w: WidgetsConfig): WidgetsConfigV1 {
  return {
    default_sort: w.defaultSort,
    page_size: w.pageSize,
    show_verified_badge: w.showVerifiedBadge,
    show_photos: w.showPhotos,
    rich_snippets_product_json_ld: w.richSnippetsProductJsonLd,
    rich_snippets_store_reviews_json_ld: w.richSnippetsStoreReviewsJsonLd,
    metafield_sync_enabled: w.metafieldSyncEnabled,
    ...(w.theme ? { theme: widgetThemeToV1(w.theme) } : {}),
    ...(w.autoTranslate !== undefined ? { auto_translate: w.autoTranslate } : {}),
    ...(w.defaultLocale !== undefined ? { default_locale: w.defaultLocale } : {}),
  };
}

export function widgetsToProfile(w: WidgetsConfigV1): WidgetsConfig {
  return {
    defaultSort: w.default_sort,
    pageSize: w.page_size,
    showVerifiedBadge: w.show_verified_badge,
    showPhotos: w.show_photos,
    richSnippetsProductJsonLd: w.rich_snippets_product_json_ld,
    richSnippetsStoreReviewsJsonLd: w.rich_snippets_store_reviews_json_ld,
    metafieldSyncEnabled: w.metafield_sync_enabled,
    ...(w.theme ? { theme: widgetThemeFromV1(w.theme) } : {}),
    ...(w.auto_translate !== undefined ? { autoTranslate: w.auto_translate } : {}),
    ...(w.default_locale !== undefined ? { defaultLocale: w.default_locale } : {}),
  };
}

/**
 * The config section for a program. A stored reward above today's cap (100% off from an older
 * release) is exported at the cap, so the export validates and diffs clean against itself. A
 * program whose amounts still wait for reconciliation says so, so its export, hash and rollback
 * snapshot never match a program confirmed in minor units.
 */
export function incentiveProgramFromDomain(
  stored: IncentiveProgramInput & { readonly amountUnitScale?: AmountUnitScale },
): IncentiveProgramConfigV1 {
  const input = withinRewardCap(stored);
  return {
    enabled: input.enabled,
    reward_type: input.rewardType,
    reward_value: input.rewardValue,
    currency_code: input.currencyCode,
    min_order_cents: input.minOrderCents,
    code_prefix: input.codePrefix,
    expires_in_days: input.expiresInDays,
    require_media: input.requireMedia,
    disclosure_text: input.disclosureText,
    ...(needsAmountReconciliation(stored.amountUnitScale, stored.currencyCode)
      ? { amount_unit_scale: "legacy_hundredths" as const }
      : {}),
  };
}

export function incentiveProgramToDomain(input: IncentiveProgramConfigV1): IncentiveProgramInput {
  return {
    enabled: input.enabled,
    rewardType: input.reward_type,
    rewardValue: input.reward_value,
    currencyCode: input.currency_code,
    minOrderCents: input.min_order_cents,
    codePrefix: input.code_prefix,
    expiresInDays: input.expires_in_days,
    requireMedia: input.require_media,
    disclosureText: input.disclosure_text,
  };
}

export function defaultReviewsConfigResources(
  hostKind: "shopify" | "commerce" = "shopify",
): ReviewsConfigResourcesV1 {
  return {
    host: hostConfigFromProfile({ ...DEFAULT_HOST_BINDING, kind: hostKind }),
    publish_policy: DEFAULT_PUBLISH_POLICY,
    request_policy: requestPolicyFromProfile(DEFAULT_REQUEST_POLICY),
    widgets: widgetsFromProfile(DEFAULT_WIDGETS_CONFIG),
    checkout_cro: DEFAULT_CHECKOUT_CRO_CONFIG,
    incentive_program: DEFAULT_INCENTIVE_PROGRAM_V1,
    product_review_groups: [],
    outbound_webhooks: [],
    retail_syndication_targets: [],
    ecosystem_integrations: [],
  };
}

export function buildReviewsConfigDocument(
  resources: ReviewsConfigResourcesV1,
): ReviewsConfigDocumentV1 {
  const normalized: ReviewsConfigResourcesV1 = {
    host: resources.host,
    publish_policy: resources.publish_policy,
    request_policy: {
      ...resources.request_policy,
      excluded_product_ids: [...new Set(resources.request_policy.excluded_product_ids)].toSorted(
        compareCodeUnits,
      ),
    },
    widgets: resources.widgets,
    checkout_cro: resources.checkout_cro,
    incentive_program: resources.incentive_program,
    product_review_groups: [...resources.product_review_groups]
      .map((g) => ({
        group_key: g.group_key,
        scope: g.scope,
        title: g.title,
        members: [...g.members]
          .map((m) => ({ product_id: m.product_id, role: m.role }))
          .toSorted((a, b) => compareCodeUnits(a.product_id, b.product_id)),
      }))
      .toSorted((a, b) => compareCodeUnits(a.group_key, b.group_key)),
    outbound_webhooks: [...resources.outbound_webhooks]
      .map((w) => ({
        key: w.key,
        url: w.url,
        topics: [...new Set(w.topics)].toSorted(compareCodeUnits),
        enabled: w.enabled,
        signing_secret_ref: { $secretRef: w.signing_secret_ref.$secretRef },
      }))
      .toSorted((a, b) => compareCodeUnits(a.key, b.key)),
    retail_syndication_targets: [...resources.retail_syndication_targets]
      .map((t) => ({
        partner: t.partner,
        channel: t.channel,
        transport: t.transport,
        endpoint_url: t.endpoint_url,
        partner_account_id: t.partner_account_id,
        auth_header_name: t.auth_header_name,
        auth_secret_ref: t.auth_secret_ref ? { $secretRef: t.auth_secret_ref.$secretRef } : null,
        enabled: t.enabled,
      }))
      .toSorted((a, b) => compareCodeUnits(a.partner, b.partner)),
    ecosystem_integrations: [...resources.ecosystem_integrations]
      .map((e) => ({
        kind: e.kind,
        enabled: e.enabled,
        settings: { ...e.settings },
        credential_ref: e.credential_ref ? { $secretRef: e.credential_ref.$secretRef } : null,
      }))
      .toSorted((a, b) => compareIntegrationKinds(a.kind, b.kind)),
  };
  return {
    schema: REVIEWS_CONFIG_SCHEMA_ID,
    schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
    content_sha256: computeConfigContentSha256(normalized),
    resources: normalized,
  };
}

export function createDefaultReviewsConfigV1(
  hostKind: "shopify" | "commerce" = "shopify",
): ReviewsConfigDocumentV1 {
  return buildReviewsConfigDocument(defaultReviewsConfigResources(hostKind));
}

export function toReviewsProfileV1(doc: ReviewsConfigDocumentV1): ReviewsProfileV1 {
  return {
    schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
    host: hostConfigToProfile(doc.resources.host),
    publishPolicy: doc.resources.publish_policy,
    requestPolicy: requestPolicyToProfile(doc.resources.request_policy),
    widgets: widgetsToProfile(doc.resources.widgets),
    checkoutCro: doc.resources.checkout_cro,
  };
}

export function fromReviewsProfileV1(
  profile: ReviewsProfileV1,
  extras?: Partial<
    Pick<
      ReviewsConfigResourcesV1,
      | "incentive_program"
      | "product_review_groups"
      | "outbound_webhooks"
      | "retail_syndication_targets"
      | "ecosystem_integrations"
    >
  > & {
    readonly hostSecretRefs?: Partial<Record<keyof HostSecretsConfigV1, string | null>> | null;
  },
): ReviewsConfigDocumentV1 {
  return buildReviewsConfigDocument({
    host: hostConfigFromProfile(profile.host, extras?.hostSecretRefs),
    publish_policy: profile.publishPolicy,
    request_policy: requestPolicyFromProfile(profile.requestPolicy),
    widgets: widgetsFromProfile(profile.widgets),
    checkout_cro: profile.checkoutCro,
    incentive_program: extras?.incentive_program ?? DEFAULT_INCENTIVE_PROGRAM_V1,
    product_review_groups: extras?.product_review_groups ?? [],
    outbound_webhooks: extras?.outbound_webhooks ?? [],
    retail_syndication_targets: extras?.retail_syndication_targets ?? [],
    ecosystem_integrations: extras?.ecosystem_integrations ?? [],
  });
}

export function deriveWebhookConfigKey(url: string, used: Set<string>): string {
  let base = "webhook";
  try {
    const parsed = new URL(url);
    const raw = `${parsed.hostname}-${parsed.pathname}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
    if (raw && /^[a-z0-9]/.test(raw)) base = raw;
  } catch {
    base = "webhook";
  }
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    const tail = `-${suffix}`;
    candidate = `${base.slice(0, 64 - tail.length)}${tail}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

function assertNoPrototypePollution(value: unknown, path = "$", depth = 0): void {
  if (depth > MAX_JSON_DEPTH) {
    throw new Error(`JSON document exceeds maximum nesting depth (${MAX_JSON_DEPTH}) at ${path}`);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoPrototypePollution(value[i], `${path}[${i}]`, depth + 1);
    }
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const key of Object.keys(value)) {
      if (PROTOTYPE_POLLUTION_KEYS.has(key)) {
        throw new Error(`Prototype pollution key "${key}" is forbidden at ${path}`);
      }
      assertNoPrototypePollution(
        (value as Record<string, unknown>)[key],
        `${path}.${key}`,
        depth + 1,
      );
    }
  }
}

function deepMergeOverlayValue(base: unknown, overlay: unknown, depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) {
    throw new Error(`Overlay merge exceeds maximum nesting depth (${MAX_JSON_DEPTH})`);
  }
  if (overlay === undefined) return base;
  if (isSecretRefObject(overlay) || isSecretRefObject(base)) {
    return structuredClone(overlay);
  }
  if (Array.isArray(overlay)) {
    return structuredClone(overlay);
  }
  if (isPlainObject(base) && isPlainObject(overlay)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(base)) {
      out[key] = structuredClone(base[key]);
    }
    for (const key of Object.keys(overlay)) {
      if (PROTOTYPE_POLLUTION_KEYS.has(key)) {
        throw new Error(`Prototype pollution key "${key}" is forbidden in overlay`);
      }
      out[key] = deepMergeOverlayValue(out[key], overlay[key], depth + 1);
    }
    return out;
  }
  return structuredClone(overlay);
}

/**
 * Deep-merges a minimal environment overlay onto a base config document.
 * Plain objects merge recursively, `{ "$secretRef": "..." }` and arrays replace atomically,
 * prototype-pollution keys and excessive depth/node counts are rejected, and stale `content_sha256`
 * is cleared for recomputation.
 */
export function mergeReviewsConfigOverlay(
  base: Record<string, unknown> | ReviewsConfigDocumentV1,
  overlay: Record<string, unknown>,
): Record<string, unknown> {
  if (!isPlainObject(base)) {
    throw new Error("Base config must be a plain JSON object");
  }
  if (!isPlainObject(overlay)) {
    throw new Error("Overlay config must be a plain JSON object");
  }
  const baseSafe = assertSafeJsonStructure(base);
  if (!baseSafe.ok) throw new Error(baseSafe.issue.message);
  const overlaySafe = assertSafeJsonStructure(overlay);
  if (!overlaySafe.ok) throw new Error(overlaySafe.issue.message);
  assertNoPrototypePollution(base, "base");
  assertNoPrototypePollution(overlay, "overlay");
  const merged = deepMergeOverlayValue(base, overlay) as Record<string, unknown>;
  if ("content_sha256" in merged && !("content_sha256" in overlay)) {
    delete merged.content_sha256;
  }
  return merged;
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
  issues: ConfigValidationIssue[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      issues.push({
        path: prefix ? `${prefix}.${key}` : key,
        code: "UNKNOWN_KEY",
        message: `Unknown key "${key}" is not allowed`,
      });
    }
  }
}

function parseNullableSecretRef(
  value: unknown,
  path: string,
  issues: ConfigValidationIssue[],
): SecretRef | null {
  if (value === null) return null;
  if (isSecretRefObject(value)) {
    const rawRule = scanStringForRawSecrets(value.$secretRef);
    if (rawRule) {
      issues.push({
        path: `${path}.$secretRef`,
        code: "RAW_SECRET_FORBIDDEN",
        message: `Raw secret material detected (${rawRule}); use a $secretRef pointer`,
      });
      return null;
    }
    if (!SECRET_REF_PATTERN.test(value.$secretRef) || value.$secretRef.includes("..")) {
      issues.push({
        path: `${path}.$secretRef`,
        code: "INVALID_SECRET_REF",
        message: `${path}.$secretRef must match env:, custody:, vault:, doppler:, or connect: pointer syntax without '..'`,
      });
      return null;
    }
    return { $secretRef: value.$secretRef };
  }
  if (typeof value === "string") {
    const rawRule = scanStringForRawSecrets(value);
    issues.push({
      path,
      code: rawRule ? "RAW_SECRET_FORBIDDEN" : "INVALID_SECRET_REF",
      message: rawRule
        ? `Raw secret material detected (${rawRule}); use { "$secretRef": "env:..." }`
        : `${path} must be null or { "$secretRef": "env:..." }`,
    });
    return null;
  }
  issues.push({
    path,
    code: "INVALID_SECRET_REF",
    message: `${path} must be null or { "$secretRef": "env:..." }`,
  });
  return null;
}

function parseRequiredSecretRef(
  value: unknown,
  path: string,
  issues: ConfigValidationIssue[],
): SecretRef {
  if (value === null || value === undefined) {
    issues.push({
      path,
      code: "INVALID_SECRET_REF",
      message: `${path} is required and must be { "$secretRef": "env:..." }`,
    });
    return { $secretRef: "env:UNSET" };
  }
  return parseNullableSecretRef(value, path, issues) ?? { $secretRef: "env:UNSET" };
}

function checkHttpsUrl(value: unknown, path: string, issues: ConfigValidationIssue[]): string {
  if (typeof value !== "string" || value.trim() === "") {
    issues.push({ path, code: "INVALID_URL", message: `${path} must be an https:// URL` });
    return "";
  }
  const checked = validateHttpsMediaUrl(value.trim());
  if (!checked.ok) {
    issues.push({
      path,
      code: checked.reason === "credentials_in_url" ? "RAW_SECRET_FORBIDDEN" : "INVALID_URL",
      message: `${path} rejected (${checked.reason})`,
    });
    return "";
  }
  if (checked.url.hash) {
    issues.push({
      path,
      code: "INVALID_URL",
      message: `${path} must not include a URL fragment`,
    });
    return "";
  }
  if (checked.url.search) {
    const secretParam = findSecretQueryParam(checked.url);
    issues.push({
      path,
      code: secretParam ? "RAW_SECRET_FORBIDDEN" : "INVALID_URL",
      message: secretParam
        ? `${path} must not carry credentials in query parameter "${secretParam}"`
        : `${path} must not include a query string`,
    });
    return "";
  }
  return checked.url.origin + trimTrailingSlashes(checked.url.pathname);
}

function parseHostV1(
  raw: unknown,
  base: HostConfigV1,
  issues: ConfigValidationIssue[],
): HostConfigV1 {
  if (raw === undefined) return base;
  if (!isPlainObject(raw)) {
    issues.push({
      path: "resources.host",
      code: "INVALID_TYPE",
      message: "resources.host must be an object",
    });
    return base;
  }
  checkAllowedKeys(
    raw,
    new Set(["kind", "shop_domain", "deployment", "storefront_base_url", "secrets"]),
    "resources.host",
    issues,
  );
  const kind = raw.kind === undefined ? base.kind : raw.kind;
  if (kind !== "shopify" && kind !== "commerce") {
    issues.push({
      path: "resources.host.kind",
      code: "INVALID_HOST_KIND",
      message: 'resources.host.kind must be "shopify" or "commerce"',
    });
  }

  let shopDomain = base.shop_domain;
  if (raw.shop_domain !== undefined) {
    if (raw.shop_domain === null) {
      shopDomain = null;
    } else if (typeof raw.shop_domain === "string" && DOMAIN_PATTERN.test(raw.shop_domain.trim())) {
      shopDomain = raw.shop_domain.trim().toLowerCase();
    } else {
      issues.push({
        path: "resources.host.shop_domain",
        code: "INVALID_DOMAIN",
        message: "resources.host.shop_domain must be null or a valid domain",
      });
    }
  }

  let deployment = base.deployment;
  if (raw.deployment !== undefined) {
    if (raw.deployment === null) {
      deployment = null;
    } else if (typeof raw.deployment === "string" && DEPLOYMENT_SLUG_PATTERN.test(raw.deployment)) {
      deployment = raw.deployment;
    } else {
      issues.push({
        path: "resources.host.deployment",
        code: "INVALID_SLUG",
        message: "resources.host.deployment must be null or a safe slug",
      });
    }
  }

  let storefrontBaseUrl = base.storefront_base_url;
  if (raw.storefront_base_url !== undefined) {
    storefrontBaseUrl =
      raw.storefront_base_url === null
        ? null
        : checkHttpsUrl(raw.storefront_base_url, "resources.host.storefront_base_url", issues);
  }

  let secrets = base.secrets;
  if (raw.secrets !== undefined) {
    if (!isPlainObject(raw.secrets)) {
      issues.push({
        path: "resources.host.secrets",
        code: "INVALID_TYPE",
        message: "resources.host.secrets must be an object",
      });
    } else {
      checkAllowedKeys(
        raw.secrets,
        new Set(["host_client_secret", "checkout_signing_secret", "revalidate_secret"]),
        "resources.host.secrets",
        issues,
      );
      secrets = {
        host_client_secret:
          raw.secrets.host_client_secret === undefined
            ? base.secrets.host_client_secret
            : parseNullableSecretRef(
                raw.secrets.host_client_secret,
                "resources.host.secrets.host_client_secret",
                issues,
              ),
        checkout_signing_secret:
          raw.secrets.checkout_signing_secret === undefined
            ? base.secrets.checkout_signing_secret
            : parseNullableSecretRef(
                raw.secrets.checkout_signing_secret,
                "resources.host.secrets.checkout_signing_secret",
                issues,
              ),
        revalidate_secret:
          raw.secrets.revalidate_secret === undefined
            ? base.secrets.revalidate_secret
            : parseNullableSecretRef(
                raw.secrets.revalidate_secret,
                "resources.host.secrets.revalidate_secret",
                issues,
              ),
      };
    }
  }

  return {
    kind: kind === "commerce" ? "commerce" : "shopify",
    shop_domain: shopDomain,
    deployment,
    storefront_base_url: storefrontBaseUrl,
    secrets,
  };
}

function parsePublishPolicyV1(
  raw: unknown,
  base: PublishPolicyConfig & PublishPolicyOptions,
  issues: ConfigValidationIssue[],
): PublishPolicyConfig & PublishPolicyOptions {
  if (raw === undefined) return base;
  if (!isPlainObject(raw)) {
    issues.push({
      path: "resources.publish_policy",
      code: "INVALID_TYPE",
      message: "resources.publish_policy must be an object",
    });
    return base;
  }
  const forbidden = findForbiddenSignals(raw, "resources.publish_policy");
  if (forbidden.length > 0) {
    for (const p of forbidden) {
      issues.push({
        path: p,
        code: "FORBIDDEN_SIGNAL",
        message: `FTC 16 CFR 465 forbids moderation rules naming rating/sentiment signals (${p})`,
      });
    }
    return base;
  }
  checkAllowedKeys(
    raw,
    new Set([
      "checks",
      "auto_publish_clean",
      "auto_publish_verified_only",
      "auto_publish_clean_media",
      "custom_profanity_words",
      "decision_sla_hours",
      "deadline_days",
    ]),
    "resources.publish_policy",
    issues,
  );
  if (raw.checks !== undefined && !isPlainObject(raw.checks)) {
    issues.push({
      path: "resources.publish_policy.checks",
      code: "INVALID_TYPE",
      message: "resources.publish_policy.checks must be an object",
    });
    return base;
  }
  if (isPlainObject(raw.checks)) {
    checkAllowedKeys(raw.checks, new Set(FLAG_CHECKS), "resources.publish_policy.checks", issues);
  }
  const merged = {
    ...base,
    ...raw,
    ...(isPlainObject(raw.checks) ? { checks: { ...base.checks, ...raw.checks } } : {}),
  };
  const parsed = parsePublishPolicy(merged);
  if (!parsed.ok) {
    if (parsed.error.code === "policy_names_forbidden_signal") {
      for (const p of parsed.error.paths) {
        issues.push({
          path: `resources.publish_policy.${p}`,
          code: "FORBIDDEN_SIGNAL",
          message: `Forbidden moderation signal at ${p}`,
        });
      }
    } else {
      for (const msg of parsed.error.issues) {
        issues.push({
          path: "resources.publish_policy",
          code: "INVALID_PUBLISH_POLICY",
          message: msg,
        });
      }
    }
    return base;
  }
  return parsed.value;
}

const REQUEST_POLICY_SNAKE_TO_CAMEL: Readonly<Record<string, keyof RequestPolicyConfig>> = {
  enabled: "enabled",
  delay_basis: "delayBasis",
  delay_days: "delayDays",
  fallback_days: "fallbackDays",
  reminders: "reminders",
  reminder_delay_days: "reminderDelayDays",
  dedup_window_days: "dedupWindowDays",
  max_products_per_request: "maxProductsPerRequest",
  consent_mode: "consentMode",
  excluded_product_ids: "excludedProductIds",
  sender_name: "senderName",
  sender_domain: "senderDomain",
  postal_address: "postalAddress",
  sender_adapter: "senderAdapter",
  email_template: "emailTemplate",
  sms: "sms",
};

function parseRequestPolicyV1(
  raw: unknown,
  base: RequestPolicyConfigV1,
  issues: ConfigValidationIssue[],
): RequestPolicyConfigV1 {
  if (raw === undefined) return base;
  if (!isPlainObject(raw)) {
    issues.push({
      path: "resources.request_policy",
      code: "INVALID_TYPE",
      message: "resources.request_policy must be an object",
    });
    return base;
  }
  const REQUEST_POLICY_SAFE_TEXT_KEYS = new Set([
    "sender_name",
    "sender_domain",
    "postal_address",
    "excluded_product_ids",
    "email_template",
    "sms",
  ]);
  const forbidden = findForbiddenSignals(
    Object.fromEntries(
      Object.entries(raw).filter(([key]) => !REQUEST_POLICY_SAFE_TEXT_KEYS.has(key)),
    ),
    "resources.request_policy",
  );
  if (forbidden.length > 0) {
    for (const p of forbidden) {
      issues.push({
        path: p,
        code: "FORBIDDEN_SIGNAL",
        message: `FTC 16 CFR 465 forbids request rules naming rating/sentiment/refund signals (${p})`,
      });
    }
    return base;
  }
  checkAllowedKeys(
    raw,
    new Set(Object.keys(REQUEST_POLICY_SNAKE_TO_CAMEL)),
    "resources.request_policy",
    issues,
  );
  const camel: Record<string, unknown> = {};
  for (const [snake, camelKey] of Object.entries(REQUEST_POLICY_SNAKE_TO_CAMEL)) {
    if (Object.hasOwn(raw, snake) && raw[snake] !== undefined) {
      camel[camelKey] =
        camelKey === "emailTemplate"
          ? v1KeysToProfile(
              raw[snake],
              EMAIL_TEMPLATE_V1_KEYS,
              "resources.request_policy.email_template",
              issues,
            )
          : camelKey === "sms"
            ? v1KeysToProfile(
                raw[snake],
                SMS_SETTINGS_V1_KEYS,
                "resources.request_policy.sms",
                issues,
              )
            : raw[snake];
    }
  }
  try {
    const parsed = parseRequestPolicy(camel, requestPolicyToProfile(base));
    return requestPolicyFromProfile(parsed);
  } catch (error) {
    if (error instanceof ReviewError) {
      const detail = isRecord(error.detail) ? error.detail : undefined;
      if (error.code === "policy_names_forbidden_signal") {
        issues.push({
          path: "resources.request_policy",
          code: "FORBIDDEN_SIGNAL",
          message: "Request policy names forbidden rating/sentiment/refund signal",
        });
      } else if (Array.isArray(detail?.issues)) {
        for (const msg of detail.issues) {
          issues.push({
            path: "resources.request_policy",
            code: "INVALID_REQUEST_POLICY",
            message: String(msg),
          });
        }
      } else {
        issues.push({
          path: "resources.request_policy",
          code: "INVALID_REQUEST_POLICY",
          message: error.message,
        });
      }
      return base;
    }
    throw error;
  }
}

const WIDGETS_SNAKE_TO_CAMEL: Readonly<Record<string, keyof WidgetsConfig>> = {
  default_sort: "defaultSort",
  page_size: "pageSize",
  show_verified_badge: "showVerifiedBadge",
  show_photos: "showPhotos",
  rich_snippets_product_json_ld: "richSnippetsProductJsonLd",
  rich_snippets_store_reviews_json_ld: "richSnippetsStoreReviewsJsonLd",
  metafield_sync_enabled: "metafieldSyncEnabled",
  theme: "theme",
  auto_translate: "autoTranslate",
  default_locale: "defaultLocale",
};

function parseWidgetsV1(
  raw: unknown,
  base: WidgetsConfigV1,
  issues: ConfigValidationIssue[],
): WidgetsConfigV1 {
  if (raw === undefined) return base;
  if (!isPlainObject(raw)) {
    issues.push({
      path: "resources.widgets",
      code: "INVALID_TYPE",
      message: "resources.widgets must be an object",
    });
    return base;
  }
  checkAllowedKeys(raw, new Set(Object.keys(WIDGETS_SNAKE_TO_CAMEL)), "resources.widgets", issues);
  const camel: Record<string, unknown> = {};
  for (const [snake, camelKey] of Object.entries(WIDGETS_SNAKE_TO_CAMEL)) {
    if (Object.hasOwn(raw, snake) && raw[snake] !== undefined) {
      camel[camelKey] =
        camelKey === "theme"
          ? v1KeysToProfile(raw[snake], WIDGET_THEME_V1_KEYS, "resources.widgets.theme", issues)
          : raw[snake];
    }
  }
  try {
    const parsed = parseProfile(
      { schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION, widgets: camel },
      { ...DEFAULT_REVIEWS_PROFILE, widgets: widgetsToProfile(base) },
    );
    return widgetsFromProfile(parsed.widgets);
  } catch (error) {
    if (
      error instanceof ReviewError &&
      isRecord(error.detail) &&
      Array.isArray(error.detail.issues)
    ) {
      for (const msg of error.detail.issues) {
        issues.push({ path: "resources.widgets", code: "INVALID_WIDGETS", message: String(msg) });
      }
      return base;
    }
    throw error;
  }
}

function parseCheckoutCroV1(
  raw: unknown,
  base: CheckoutCroConfig,
  issues: ConfigValidationIssue[],
): CheckoutCroConfig {
  if (raw === undefined) return base;
  if (!isPlainObject(raw)) {
    issues.push({
      path: "resources.checkout_cro",
      code: "INVALID_TYPE",
      message: "resources.checkout_cro must be an object",
    });
    return base;
  }
  checkAllowedKeys(raw, new Set(["blocks", "experiments"]), "resources.checkout_cro", issues);
  try {
    const parsed = parseProfile(
      { schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION, checkoutCro: raw },
      { ...DEFAULT_REVIEWS_PROFILE, checkoutCro: base },
    );
    const verifyTrustGridIcons = (
      blocks: ReadonlyArray<{
        readonly block: {
          readonly type: string;
          readonly items?: readonly { readonly icon: unknown }[];
        };
      }>,
      prefix: string,
    ): void => {
      for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i]!.block;
        if (b.type !== "trust_grid" || !b.items) continue;
        for (let j = 0; j < b.items.length; j++) {
          const icon = b.items[j]!.icon;
          if (!isRecord(icon) || typeof icon.url !== "string") continue;
          const iconPath = `${prefix}[${i}].block.items[${j}].icon.url`;
          const checked = validateHttpsMediaUrl(icon.url);
          if (!checked.ok) {
            issues.push({
              path: iconPath,
              code:
                checked.reason === "credentials_in_url"
                  ? "RAW_SECRET_FORBIDDEN"
                  : "INVALID_CHECKOUT_CRO",
              message: `${iconPath} rejected (${checked.reason})`,
            });
            continue;
          }
          const secretParam = findSecretQueryParam(checked.url);
          if (secretParam) {
            issues.push({
              path: iconPath,
              code: "RAW_SECRET_FORBIDDEN",
              message: `${iconPath} must not carry credentials in query parameter "${secretParam}"`,
            });
          }
        }
      }
    };
    verifyTrustGridIcons(parsed.checkoutCro.blocks, "resources.checkout_cro.blocks");
    for (let eIdx = 0; eIdx < parsed.checkoutCro.experiments.length; eIdx++) {
      const exp = parsed.checkoutCro.experiments[eIdx]!;
      for (let vIdx = 0; vIdx < exp.variants.length; vIdx++) {
        verifyTrustGridIcons(
          exp.variants[vIdx]!.blocks,
          `resources.checkout_cro.experiments[${eIdx}].variants[${vIdx}].blocks`,
        );
      }
    }
    return parsed.checkoutCro;
  } catch (error) {
    if (error instanceof ReviewError) {
      const detail = isRecord(error.detail) ? error.detail : undefined;
      const code =
        error.code === "profile_contains_secret" ? "RAW_SECRET_FORBIDDEN" : "INVALID_CHECKOUT_CRO";
      if (Array.isArray(detail?.issues)) {
        for (const msg of detail.issues) {
          issues.push({ path: "resources.checkout_cro", code, message: String(msg) });
        }
      } else {
        issues.push({ path: "resources.checkout_cro", code, message: error.message });
      }
      return base;
    }
    throw error;
  }
}

const INCENTIVE_SNAKE_TO_CAMEL: Readonly<Record<string, keyof IncentiveProgramInput>> = {
  enabled: "enabled",
  reward_type: "rewardType",
  reward_value: "rewardValue",
  currency_code: "currencyCode",
  min_order_cents: "minOrderCents",
  code_prefix: "codePrefix",
  expires_in_days: "expiresInDays",
  require_media: "requireMedia",
  disclosure_text: "disclosureText",
};

function findIncentiveRatingGatePath(raw: unknown, prefix: string): string | null {
  const stack: Array<{ readonly node: unknown; readonly path: string; readonly depth: number }> = [
    { node: raw, path: prefix, depth: 0 },
  ];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.depth > MAX_JSON_DEPTH || typeof cur.node !== "object" || cur.node === null) continue;
    for (const [key, val] of Object.entries(cur.node)) {
      const nextPath = `${cur.path}.${key}`;
      const tokens = key
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
      if (tokens.some((token) => INCENTIVE_RATING_GATE_TOKENS.has(token))) {
        return nextPath;
      }
      stack.push({ node: val, path: nextPath, depth: cur.depth + 1 });
    }
  }
  return null;
}

function restatedIncentiveDisclosure(
  base: IncentiveProgramConfigV1,
  merged: Readonly<Record<string, unknown>>,
): unknown {
  if (!isIncentiveRewardType(merged.reward_type)) return base.disclosure_text;
  const stored = vettedIncentiveDisclosureFor(
    base.disclosure_text,
    presentationDisclosureFacts({
      rewardType: base.reward_type,
      rewardValue: base.reward_value,
      currencyCode: base.currency_code,
      minOrderCents: base.min_order_cents,
      requireMedia: base.require_media,
      ...(base.amount_unit_scale ? { amountUnitScale: base.amount_unit_scale } : {}),
    }),
  );
  if (!stored) return base.disclosure_text;
  // Turning on a media requirement moves the preset to `media_required`, stating the value, so
  // the disclosure always says a photo or video is asked for.
  const requireMedia = merged.require_media === true;
  const upgraded = requireMedia && stored.presetId !== "media_required";
  const facts = presentationDisclosureFacts({
    rewardType: merged.reward_type,
    rewardValue:
      (stored.statesValue || upgraded) && typeof merged.reward_value === "number"
        ? merged.reward_value
        : null,
    currencyCode: typeof merged.currency_code === "string" ? merged.currency_code : null,
    minOrderCents: typeof merged.min_order_cents === "number" ? merged.min_order_cents : null,
    requireMedia,
    ...(merged.amount_unit_scale === "legacy_hundredths"
      ? { amountUnitScale: "legacy_hundredths" as const }
      : {}),
  });
  return renderStructuredIncentiveDisclosure({ ...facts, presetId: stored.presetId });
}

/** The vetted texts a rejected section could use, quoted, so an agent can fix it in one step. */
function incentiveDisclosureExamples(merged: Readonly<Record<string, unknown>>): string {
  if (!isIncentiveRewardType(merged.reward_type)) return "see INCENTIVE_DISCLOSURE_PRESETS";
  return vettedIncentiveDisclosures({
    rewardType: merged.reward_type,
    rewardValue: typeof merged.reward_value === "number" ? merged.reward_value : null,
    currencyCode: typeof merged.currency_code === "string" ? merged.currency_code : null,
    minOrderCents: typeof merged.min_order_cents === "number" ? merged.min_order_cents : null,
    requireMedia: merged.require_media === true,
  })
    .map((entry) => JSON.stringify(entry.text))
    .join(" or ");
}

function isIncentiveRewardType(value: unknown): value is IncentiveRewardType {
  return (INCENTIVE_REWARD_TYPES as readonly unknown[]).includes(value);
}

function parseIncentiveProgramV1(
  raw: unknown,
  base: IncentiveProgramConfigV1,
  issues: ConfigValidationIssue[],
): IncentiveProgramConfigV1 {
  if (raw === undefined) return base;
  if (!isPlainObject(raw)) {
    issues.push({
      path: "resources.incentive_program",
      code: "INVALID_TYPE",
      message: "resources.incentive_program must be an object",
    });
    return base;
  }
  // Check FTC 16 CFR 465 rating/sentiment gates BEFORE unknown-key checks so rating-gated keys
  // always surface as FORBIDDEN_SIGNAL rather than UNKNOWN_KEY.
  const gatePath = findIncentiveRatingGatePath(raw, "resources.incentive_program");
  if (gatePath) {
    issues.push({
      path: gatePath,
      code: "FORBIDDEN_SIGNAL",
      message: "FTC 16 CFR 465 forbids rating- or sentiment-gated incentives",
    });
    return base;
  }
  const allowed = new Set([...Object.keys(INCENTIVE_SNAKE_TO_CAMEL), "amount_unit_scale"]);
  const beforeCount = issues.length;
  checkAllowedKeys(raw, allowed, "resources.incentive_program", issues);
  if (issues.length > beforeCount) return base;
  if (
    raw.amount_unit_scale !== undefined &&
    raw.amount_unit_scale !== "legacy_hundredths" &&
    raw.amount_unit_scale !== "iso4217_minor"
  ) {
    issues.push({
      path: "resources.incentive_program.amount_unit_scale",
      code: "INVALID_INCENTIVE_PROGRAM",
      message: 'incentive_program.amount_unit_scale must be "legacy_hundredths" or "iso4217_minor"',
    });
    return base;
  }

  const mergedSnake: Record<string, unknown> = {
    ...base,
    ...raw,
  };
  // A section that changes the reward but not the disclosure keeps the stored preset and wording,
  // restated for the new reward, so the vetted text never goes stale.
  if (raw.disclosure_text === undefined) {
    mergedSnake.disclosure_text = restatedIncentiveDisclosure(base, mergedSnake);
  }
  const camel: Record<string, unknown> = {};
  for (const [snake, camelKey] of Object.entries(INCENTIVE_SNAKE_TO_CAMEL)) {
    camel[camelKey] = mergedSnake[snake];
  }
  try {
    // A legacy section's disclosure states its hundredths in the currency's minor units.
    const validated = validateIncentiveProgramInput(
      camel,
      mergedSnake.amount_unit_scale === "legacy_hundredths"
        ? { amountUnitScale: "legacy_hundredths" }
        : {},
    );
    // A section that omits the unit keeps the current one, as it keeps every other term. Only an
    // amount off in a currency whose minor unit is not hundredths can still be in hundredths.
    const legacy =
      mergedSnake.amount_unit_scale === "legacy_hundredths" &&
      needsAmountReconciliation("legacy_hundredths", validated.currencyCode) &&
      validated.rewardType === "fixed_amount_off";
    if (raw.amount_unit_scale === "legacy_hundredths" && !legacy) {
      issues.push({
        path: "resources.incentive_program.amount_unit_scale",
        code: "INVALID_INCENTIVE_PROGRAM",
        message:
          "incentive_program.amount_unit_scale legacy_hundredths applies only to a fixed_amount_off in a currency whose minor unit is not hundredths",
      });
      return base;
    }
    return incentiveProgramFromDomain({
      ...validated,
      amountUnitScale: legacy ? "legacy_hundredths" : "iso4217_minor",
    });
  } catch (error) {
    if (error instanceof ReviewError) {
      const detail = isRecord(error.detail) ? error.detail : undefined;
      const reason = typeof detail?.reason === "string" ? detail.reason : undefined;
      const camelField = typeof detail?.field === "string" ? detail.field : undefined;
      const field = camelField
        ? (Object.entries(INCENTIVE_SNAKE_TO_CAMEL).find(([, c]) => c === camelField)?.[0] ??
          camelField)
        : undefined;
      // A partial section inherits the current terms, so switching to points must clear them.
      const mustBeNullForPoints =
        mergedSnake.reward_type === "loyalty_points" &&
        (field === "min_order_cents" || field === "currency_code");
      issues.push({
        path: field ? `resources.incentive_program.${field}` : "resources.incentive_program",
        code:
          reason === "rating_gated_incentive_forbidden"
            ? "FORBIDDEN_SIGNAL"
            : "INVALID_INCENTIVE_PROGRAM",
        message:
          reason === "rating_gated_incentive_forbidden"
            ? "FTC 16 CFR 465 forbids rating- or sentiment-gated incentives"
            : mustBeNullForPoints
              ? `incentive_program.${field} must be null for loyalty_points; send "${field}": null to clear the current value`
              : reason === "unapproved_disclosure_template"
                ? `incentive_program.disclosure_text must be a vetted disclosure for this reward: ${incentiveDisclosureExamples(mergedSnake)}`
                : reason === "media_requirement_undisclosed"
                  ? `incentive_program.disclosure_text must state the photo or video requirement: ${incentiveDisclosureExamples(mergedSnake)}`
                  : reason === "media_not_required"
                    ? `incentive_program.disclosure_text states a photo or video requirement that require_media does not set: ${incentiveDisclosureExamples(mergedSnake)}`
                    : `Invalid incentive_program field (${field ?? error.code})`,
      });
      return base;
    }
    throw error;
  }
}

function parseProductReviewGroupsV1(
  raw: unknown,
  base: readonly ProductReviewGroupConfigV1[],
  issues: ConfigValidationIssue[],
): readonly ProductReviewGroupConfigV1[] {
  if (raw === undefined) return base;
  if (!Array.isArray(raw)) {
    issues.push({
      path: "resources.product_review_groups",
      code: "INVALID_TYPE",
      message: "resources.product_review_groups must be an array",
    });
    return base;
  }
  const seenKeys = new Set<string>();
  const out: ProductReviewGroupConfigV1[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const p = `resources.product_review_groups[${i}]`;
    if (!isPlainObject(item)) {
      issues.push({ path: p, code: "INVALID_TYPE", message: `${p} must be an object` });
      continue;
    }
    const beforeCount = issues.length;
    checkAllowedKeys(item, new Set(["group_key", "scope", "title", "members"]), p, issues);
    if (issues.length > beforeCount) continue;

    let parsedGroup;
    try {
      parsedGroup = parseProductGroupInput({
        groupKey: item.group_key,
        scope: item.scope,
        title: item.title,
      });
    } catch (error) {
      issues.push({
        path: p,
        code: "INVALID_PRODUCT_GROUP",
        message: error instanceof Error ? error.message : "Invalid product review group",
      });
      continue;
    }

    if (seenKeys.has(parsedGroup.groupKey)) {
      issues.push({
        path: `${p}.group_key`,
        code: "DUPLICATE_KEY",
        message: `Duplicate product_review_groups group_key "${parsedGroup.groupKey}"`,
      });
      continue;
    }
    seenKeys.add(parsedGroup.groupKey);

    let members: ProductReviewGroupMemberConfigV1[] = [];
    if (item.members !== undefined) {
      if (!Array.isArray(item.members)) {
        issues.push({
          path: `${p}.members`,
          code: "INVALID_TYPE",
          message: `${p}.members must be an array`,
        });
        continue;
      }
      if (item.members.length > 0) {
        const camelMembers: Array<Record<string, unknown>> = [];
        let memberBad = false;
        for (let mIdx = 0; mIdx < item.members.length; mIdx++) {
          const m = item.members[mIdx];
          const mp = `${p}.members[${mIdx}]`;
          if (!isPlainObject(m)) {
            issues.push({ path: mp, code: "INVALID_TYPE", message: `${mp} must be an object` });
            memberBad = true;
            continue;
          }
          const pre = issues.length;
          checkAllowedKeys(m, new Set(["product_id", "role"]), mp, issues);
          if (issues.length > pre) {
            memberBad = true;
            continue;
          }
          camelMembers.push({
            productId: m.product_id,
            ...(m.role !== undefined ? { role: m.role } : {}),
          });
        }
        if (memberBad) continue;
        try {
          const parsedMembers = parseProductGroupConfigMembers(camelMembers);
          members = parsedMembers
            .map((m) => ({ product_id: m.productId, role: m.role }))
            .toSorted((a, b) => compareCodeUnits(a.product_id, b.product_id));
        } catch (error) {
          const detail =
            error instanceof ReviewError && isRecord(error.detail) ? error.detail : undefined;
          issues.push({
            path: `${p}.members`,
            code:
              detail?.problem === "duplicate_product" ? "DUPLICATE_KEY" : "INVALID_GROUP_MEMBER",
            message: error instanceof Error ? error.message : "Invalid product group members",
          });
          continue;
        }
      }
    }

    out.push({
      group_key: parsedGroup.groupKey,
      scope: parsedGroup.scope,
      title: parsedGroup.title,
      members,
    });
  }
  return out.toSorted((a, b) => compareCodeUnits(a.group_key, b.group_key));
}

function parseOutboundWebhooksV1(
  raw: unknown,
  base: readonly OutboundWebhookConfigV1[],
  issues: ConfigValidationIssue[],
): readonly OutboundWebhookConfigV1[] {
  if (raw === undefined) return base;
  if (!Array.isArray(raw)) {
    issues.push({
      path: "resources.outbound_webhooks",
      code: "INVALID_TYPE",
      message: "resources.outbound_webhooks must be an array",
    });
    return base;
  }
  if (raw.length > MAX_WEBHOOK_ENDPOINTS_PER_TENANT) {
    issues.push({
      path: "resources.outbound_webhooks",
      code: "ENDPOINT_LIMIT_EXCEEDED",
      message: `At most ${MAX_WEBHOOK_ENDPOINTS_PER_TENANT} outbound webhooks are allowed per tenant`,
    });
  }
  const seenKeys = new Set<string>();
  const out: OutboundWebhookConfigV1[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const p = `resources.outbound_webhooks[${i}]`;
    if (!isPlainObject(item)) {
      issues.push({ path: p, code: "INVALID_TYPE", message: `${p} must be an object` });
      continue;
    }
    const before = issues.length;
    checkAllowedKeys(
      item,
      new Set(["key", "url", "topics", "enabled", "signing_secret_ref"]),
      p,
      issues,
    );
    if (issues.length > before) continue;

    if (typeof item.key !== "string" || !RESOURCE_KEY_PATTERN.test(item.key)) {
      issues.push({
        path: `${p}.key`,
        code: "INVALID_RESOURCE_KEY",
        message: `${p}.key must match ^[a-z0-9][a-z0-9_-]{0,63}$`,
      });
      continue;
    }
    if (seenKeys.has(item.key)) {
      issues.push({
        path: `${p}.key`,
        code: "DUPLICATE_KEY",
        message: `Duplicate outbound_webhooks key "${item.key}"`,
      });
      continue;
    }
    seenKeys.add(item.key);

    const validated = validateOutboundWebhookInput({
      url: item.url,
      topics: item.topics,
      ...(item.enabled !== undefined ? { enabled: item.enabled } : {}),
    });
    if (!validated.ok) {
      issues.push({
        path: p,
        code: "INVALID_OUTBOUND_WEBHOOK",
        message: `Outbound webhook "${item.key}" invalid: ${validated.error}`,
      });
      continue;
    }
    const parsedWebhookUrl = new URL(validated.value.url);
    const webhookSecretParam = findSecretQueryParam(parsedWebhookUrl);
    if (webhookSecretParam) {
      issues.push({
        path: `${p}.url`,
        code: "RAW_SECRET_FORBIDDEN",
        message: `${p}.url must not carry credentials in query parameter "${webhookSecretParam}"; use signing_secret_ref`,
      });
    }
    const secretRef = parseRequiredSecretRef(
      item.signing_secret_ref,
      `${p}.signing_secret_ref`,
      issues,
    );
    out.push({
      key: item.key,
      url: validated.value.url,
      topics: [...new Set(validated.value.topics)].toSorted(compareCodeUnits),
      enabled: validated.value.enabled,
      signing_secret_ref: secretRef,
    });
  }
  return out.toSorted((a, b) => compareCodeUnits(a.key, b.key));
}

function parseRetailSyndicationTargetsV1(
  raw: unknown,
  base: readonly RetailSyndicationTargetConfigV1[],
  issues: ConfigValidationIssue[],
): readonly RetailSyndicationTargetConfigV1[] {
  if (raw === undefined) return base;
  if (!Array.isArray(raw)) {
    issues.push({
      path: "resources.retail_syndication_targets",
      code: "INVALID_TYPE",
      message: "resources.retail_syndication_targets must be an array",
    });
    return base;
  }
  const seenPartners = new Set<string>();
  const out: RetailSyndicationTargetConfigV1[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const p = `resources.retail_syndication_targets[${i}]`;
    if (!isPlainObject(item)) {
      issues.push({ path: p, code: "INVALID_TYPE", message: `${p} must be an object` });
      continue;
    }
    const before = issues.length;
    checkAllowedKeys(
      item,
      new Set([
        "partner",
        "channel",
        "transport",
        "endpoint_url",
        "partner_account_id",
        "auth_header_name",
        "auth_secret_ref",
        "enabled",
      ]),
      p,
      issues,
    );
    if (issues.length > before) continue;
    if (item.transport === "sftp_direct") {
      issues.push({
        path: `${p}.transport`,
        code: "INVALID_SYNDICATION_TARGET",
        message: `${p}.transport "sftp_direct" is managed through the admin API only, not config`,
      });
      continue;
    }

    const validated = validateSyndicationTargetInput({
      partner: item.partner,
      channel: item.channel,
      transport: item.transport,
      endpointUrl: item.endpoint_url,
      ...(item.partner_account_id !== undefined
        ? { partnerAccountId: item.partner_account_id }
        : {}),
      ...(item.auth_header_name !== undefined ? { authHeaderName: item.auth_header_name } : {}),
      ...(item.enabled !== undefined ? { enabled: item.enabled } : {}),
    });
    if (!validated.ok) {
      issues.push({
        path: p,
        code: "INVALID_SYNDICATION_TARGET",
        message: `Retail syndication target invalid: ${validated.error}`,
      });
      continue;
    }
    const endpointUrl = validated.value.endpointUrl;
    if (endpointUrl === null) {
      issues.push({
        path: `${p}.endpoint_url`,
        code: "INVALID_SYNDICATION_TARGET",
        message: "Retail syndication target invalid: invalid_endpoint_url",
      });
      continue;
    }
    if (seenPartners.has(validated.value.partner)) {
      issues.push({
        path: `${p}.partner`,
        code: "DUPLICATE_KEY",
        message: `Duplicate retail_syndication_targets partner "${validated.value.partner}"`,
      });
      continue;
    }
    seenPartners.add(validated.value.partner);

    // Reject query strings carrying secret-like parameters on syndication endpoint URLs.
    const parsedUrl = new URL(endpointUrl);
    const syndSecretParam = findSecretQueryParam(parsedUrl);
    if (syndSecretParam) {
      issues.push({
        path: `${p}.endpoint_url`,
        code: "RAW_SECRET_FORBIDDEN",
        message: `${p}.endpoint_url must not carry credentials in query parameter "${syndSecretParam}"; use auth_secret_ref`,
      });
    }

    const authSecretRef =
      item.auth_secret_ref === undefined
        ? null
        : parseNullableSecretRef(item.auth_secret_ref, `${p}.auth_secret_ref`, issues);

    out.push({
      partner: validated.value.partner,
      channel: validated.value.channel,
      transport: validated.value.transport,
      endpoint_url: endpointUrl,
      partner_account_id: validated.value.partnerAccountId,
      auth_header_name: validated.value.authHeaderName,
      auth_secret_ref: authSecretRef,
      enabled: validated.value.enabled,
    });
  }
  return out.toSorted((a, b) => compareCodeUnits(a.partner, b.partner));
}

/** `settings.endpointUrl` (thrown by `parseIntegrationSettings`) as its config v1 path. */
function integrationSettingsIssuePath(kind: IntegrationKind, field: unknown, p: string): string {
  if (typeof field !== "string" || !field.startsWith("settings.")) return `${p}.settings`;
  const camel = field.slice("settings.".length);
  const keys: Readonly<Record<string, string>> = INTEGRATION_SETTINGS_V1_KEYS[kind];
  return `${p}.settings.${keys[camel] ?? camel}`;
}

function parseEcosystemIntegrationsV1(
  raw: unknown,
  base: readonly EcosystemIntegrationConfigV1[],
  issues: ConfigValidationIssue[],
): readonly EcosystemIntegrationConfigV1[] {
  const section = "resources.ecosystem_integrations";
  if (raw === undefined) return base;
  if (!Array.isArray(raw)) {
    issues.push({ path: section, code: "INVALID_TYPE", message: `${section} must be an array` });
    return base;
  }
  if (raw.length > INTEGRATION_KINDS.length) {
    issues.push({
      path: section,
      code: "CONNECTOR_LIMIT_EXCEEDED",
      message: `At most ${INTEGRATION_KINDS.length} ecosystem integrations are allowed, one per kind`,
    });
    return base;
  }
  const seenKinds = new Set<IntegrationKind>();
  const out: EcosystemIntegrationConfigV1[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const p = `${section}[${i}]`;
    if (!isPlainObject(item)) {
      issues.push({ path: p, code: "INVALID_TYPE", message: `${p} must be an object` });
      continue;
    }
    const before = issues.length;
    checkAllowedKeys(item, new Set(["kind", "enabled", "settings", "credential_ref"]), p, issues);
    if (issues.length > before) continue;

    const kind = item.kind;
    if (!isIntegrationKind(kind)) {
      issues.push({
        path: `${p}.kind`,
        code: "INVALID_INTEGRATION_KIND",
        message: `${p}.kind must be one of ${INTEGRATION_KINDS.join(", ")}`,
      });
      continue;
    }
    if (seenKinds.has(kind)) {
      issues.push({
        path: `${p}.kind`,
        code: "DUPLICATE_KEY",
        message: `Duplicate ecosystem_integrations kind "${kind}"`,
      });
      continue;
    }
    seenKinds.add(kind);

    if (typeof item.enabled !== "boolean") {
      issues.push({
        path: `${p}.enabled`,
        code: "INVALID_TYPE",
        message: `${p}.enabled must be a boolean`,
      });
      continue;
    }
    // Settings keys are strictly the snake_case ones: a camelCase or mixed object is refused.
    if (isPlainObject(item.settings)) {
      const snakeKeys: readonly string[] = Object.values(INTEGRATION_SETTINGS_V1_KEYS[kind]);
      const beforeSettings = issues.length;
      checkAllowedKeys(item.settings, new Set(snakeKeys), `${p}.settings`, issues);
      if (issues.length > beforeSettings) continue;
    }
    let settings: Readonly<Record<string, unknown>>;
    try {
      const parsed = parseIntegrationSettings(kind, integrationSettingsFromV1(kind, item.settings));
      settings = integrationSettingsToV1(kind, parsed);
    } catch (error) {
      if (!(error instanceof ReviewError)) throw error;
      const field = isRecord(error.detail) ? error.detail.field : undefined;
      const path = integrationSettingsIssuePath(kind, field, p);
      issues.push({
        path,
        code: "INVALID_INTEGRATION_SETTINGS",
        message: `${path} is missing or invalid for the ${kind} integration`,
      });
      continue;
    }
    const credentialRef =
      item.credential_ref === undefined
        ? null
        : parseNullableSecretRef(item.credential_ref, `${p}.credential_ref`, issues);
    out.push({ kind, enabled: item.enabled, settings, credential_ref: credentialRef });
  }
  return out.toSorted((a, b) => compareIntegrationKinds(a.kind, b.kind));
}

function adaptLegacyInput(
  raw: unknown,
  base: ReviewsConfigResourcesV1,
  issues: ConfigValidationIssue[],
): {
  readonly adapted_from: string | null;
  readonly rawResources: Record<string, unknown> | null;
  readonly declaredSha256: unknown;
} {
  if (!isPlainObject(raw)) {
    issues.push({
      path: "$",
      code: "INVALID_TYPE",
      message: "Config document must be a JSON object",
    });
    return { adapted_from: null, rawResources: null, declaredSha256: undefined };
  }

  // Adapter 1: Legacy `archway.reviews.profile.v1`
  if (raw.schemaVersion === REVIEWS_PROFILE_SCHEMA_VERSION) {
    const baseProfile = toReviewsProfileV1(buildReviewsConfigDocument(base));
    let parsedProfile: ReviewsProfileV1;
    try {
      parsedProfile = parseProfile(raw, baseProfile);
    } catch (error) {
      if (error instanceof ReviewError) {
        const detail = isRecord(error.detail) ? error.detail : undefined;
        const code =
          error.code === "profile_contains_secret"
            ? "RAW_SECRET_FORBIDDEN"
            : error.code === "policy_names_forbidden_signal"
              ? "FORBIDDEN_SIGNAL"
              : "INVALID_LEGACY_PROFILE";
        if (Array.isArray(detail?.issues)) {
          for (const msg of detail.issues) {
            issues.push({ path: "$", code, message: String(msg) });
          }
        } else {
          issues.push({ path: "$", code, message: error.message });
        }
        return {
          adapted_from: REVIEWS_PROFILE_SCHEMA_VERSION,
          rawResources: null,
          declaredSha256: undefined,
        };
      }
      throw error;
    }
    const rawResources: Record<string, unknown> = {};
    if (raw.host !== undefined) {
      rawResources.host = hostConfigFromProfile(parsedProfile.host);
    }
    if (raw.publishPolicy !== undefined) {
      rawResources.publish_policy = parsedProfile.publishPolicy;
    }
    if (raw.requestPolicy !== undefined) {
      rawResources.request_policy = requestPolicyFromProfile(parsedProfile.requestPolicy);
    }
    if (raw.widgets !== undefined) {
      rawResources.widgets = widgetsFromProfile(parsedProfile.widgets);
    }
    if (raw.checkoutCro !== undefined) {
      rawResources.checkout_cro = parsedProfile.checkoutCro;
    }
    return {
      adapted_from: REVIEWS_PROFILE_SCHEMA_VERSION,
      rawResources,
      declaredSha256: undefined,
    };
  }

  // Adapter 2: Legacy `review-config.ts` `{ schema: "archway.reviews.config.v1", publish_policy: ... }`
  if (
    raw.schema === REVIEWS_CONFIG_SCHEMA_ID &&
    "publish_policy" in raw &&
    !("resources" in raw) &&
    !("schema_version" in raw)
  ) {
    checkAllowedKeys(raw, new Set(["schema", "publish_policy"]), "", issues);
    if (issues.length > 0) {
      return {
        adapted_from: LEGACY_PUBLISH_POLICY_ADAPTER,
        rawResources: null,
        declaredSha256: undefined,
      };
    }
    return {
      adapted_from: LEGACY_PUBLISH_POLICY_ADAPTER,
      rawResources: { publish_policy: raw.publish_policy },
      declaredSha256: undefined,
    };
  }

  // Canonical `archway.reviews.config.v1`
  checkAllowedKeys(
    raw,
    new Set(["schema", "schema_version", "content_sha256", "resources"]),
    "",
    issues,
  );
  if (raw.schema !== REVIEWS_CONFIG_SCHEMA_ID) {
    issues.push({
      path: "schema",
      code: "INVALID_SCHEMA",
      message: `Expected schema "${REVIEWS_CONFIG_SCHEMA_ID}"`,
    });
  }
  if (raw.schema_version !== REVIEWS_CONFIG_SCHEMA_VERSION) {
    issues.push({
      path: "schema_version",
      code: "INVALID_SCHEMA_VERSION",
      message: `Expected schema_version "${REVIEWS_CONFIG_SCHEMA_VERSION}"`,
    });
  }
  if (raw.content_sha256 !== undefined) {
    if (typeof raw.content_sha256 !== "string" || !SHA256_HEX_PATTERN.test(raw.content_sha256)) {
      issues.push({
        path: "content_sha256",
        code: "INVALID_CONTENT_SHA256",
        message: "content_sha256 must be a 64-character lowercase hex SHA-256 digest",
      });
    }
  }
  if (!isPlainObject(raw.resources)) {
    issues.push({
      path: "resources",
      code: "INVALID_TYPE",
      message: "resources must be an object",
    });
    return { adapted_from: null, rawResources: null, declaredSha256: raw.content_sha256 };
  }
  return {
    adapted_from: null,
    rawResources: raw.resources,
    declaredSha256: raw.content_sha256,
  };
}

/** No setting has free field names. Every issue below one repeats it, so a long name costs time. */
const MAX_FIELD_NAME_LENGTH = 256;

function assertSafeSettings(value: unknown) {
  return assertSafeJsonStructure(value, MAX_JSON_DEPTH, MAX_JSON_NODES, MAX_FIELD_NAME_LENGTH);
}

/** `next` without every value that equals the stored one. */
function withoutStored(next: unknown, stored: unknown): unknown {
  if (!isPlainObject(next) || !isPlainObject(stored) || isSecretRefObject(next)) {
    return canonicalJson(next) === canonicalJson(stored) ? undefined : next;
  }
  return Object.fromEntries(
    Object.entries(next).flatMap(([key, value]) => {
      const changed = withoutStored(value, stored[key]);
      return changed === undefined ? [] : [[key, changed]];
    }),
  );
}

export function validateReviewsConfigV1(
  raw: unknown,
  options: {
    readonly base?: ReviewsConfigResourcesV1;
    readonly overlay?: Record<string, unknown> | null;
  } = {},
): ReviewsConfigValidationResult {
  const base = options.base ?? defaultReviewsConfigResources("shopify");
  const issues: ConfigValidationIssue[] = [];
  const warnings: ConfigValidationIssue[] = [];

  let candidate: unknown = raw;
  const rawSafe = assertSafeSettings(raw);
  if (!rawSafe.ok) {
    issues.push(rawSafe.issue);
    return {
      valid: false,
      adapted_from: null,
      issues,
      warnings,
      canonical: null,
      revision: null,
      content_sha256: null,
      specified_sections: [],
    };
  }
  if (options.overlay !== undefined && options.overlay !== null) {
    const overlaySafe = assertSafeSettings(options.overlay);
    if (!overlaySafe.ok) {
      issues.push(overlaySafe.issue);
      return {
        valid: false,
        adapted_from: null,
        issues,
        warnings,
        canonical: null,
        revision: null,
        content_sha256: null,
        specified_sections: [],
      };
    }
    if (!isPlainObject(raw)) {
      issues.push({
        path: "$",
        code: "INVALID_TYPE",
        message: "Config document must be a JSON object",
      });
      return {
        valid: false,
        adapted_from: null,
        issues,
        warnings,
        canonical: null,
        revision: null,
        content_sha256: null,
        specified_sections: [],
      };
    }
    if (!isPlainObject(options.overlay)) {
      issues.push({
        path: "overlay",
        code: "INVALID_OVERLAY",
        message: "Overlay must be a plain JSON object",
      });
      return {
        valid: false,
        adapted_from: null,
        issues,
        warnings,
        canonical: null,
        revision: null,
        content_sha256: null,
        specified_sections: [],
      };
    }
    try {
      candidate = mergeReviewsConfigOverlay(raw, options.overlay);
    } catch (error) {
      issues.push({
        path: "overlay",
        code: "INVALID_OVERLAY",
        message: error instanceof Error ? error.message : "Failed to merge overlay",
      });
      return {
        valid: false,
        adapted_from: null,
        issues,
        warnings,
        canonical: null,
        revision: null,
        content_sha256: null,
        specified_sections: [],
      };
    }
    const mergedSafe = assertSafeJsonStructure(candidate);
    if (!mergedSafe.ok) {
      issues.push(mergedSafe.issue);
      return {
        valid: false,
        adapted_from: null,
        issues,
        warnings,
        canonical: null,
        revision: null,
        content_sha256: null,
        specified_sections: [],
      };
    }
  } else {
    try {
      assertNoPrototypePollution(candidate);
    } catch (error) {
      issues.push({
        path: "$",
        code: "INVALID_PROTOTYPE_KEY",
        message: error instanceof Error ? error.message : "Forbidden prototype key",
      });
      return {
        valid: false,
        adapted_from: null,
        issues,
        warnings,
        canonical: null,
        revision: null,
        content_sha256: null,
        specified_sections: [],
      };
    }
  }

  // Scan the raw document for plaintext secrets / forbidden secret/PII keys before any coercion.
  issues.push(...scanValueForRawSecrets(candidate));

  const adapted = adaptLegacyInput(candidate, base, issues);
  if (!adapted.rawResources) {
    return {
      valid: false,
      adapted_from: adapted.adapted_from,
      issues,
      warnings,
      canonical: null,
      revision: null,
      content_sha256: null,
      specified_sections: [],
    };
  }

  const rawResources = adapted.rawResources;
  checkAllowedKeys(
    rawResources,
    new Set<string>(REVIEWS_CONFIG_RESOURCE_SECTIONS),
    "resources",
    issues,
  );

  const specifiedSections: ReviewsConfigResourceSection[] = [];
  for (const section of REVIEWS_CONFIG_RESOURCE_SECTIONS) {
    if (Object.hasOwn(rawResources, section) && rawResources[section] !== undefined) {
      specifiedSections.push(section);
    }
  }

  const resources: ReviewsConfigResourcesV1 = {
    host: parseHostV1(rawResources.host, base.host, issues),
    publish_policy: parsePublishPolicyV1(rawResources.publish_policy, base.publish_policy, issues),
    request_policy: parseRequestPolicyV1(rawResources.request_policy, base.request_policy, issues),
    widgets: parseWidgetsV1(rawResources.widgets, base.widgets, issues),
    checkout_cro: parseCheckoutCroV1(rawResources.checkout_cro, base.checkout_cro, issues),
    incentive_program: parseIncentiveProgramV1(
      rawResources.incentive_program,
      base.incentive_program,
      issues,
    ),
    product_review_groups: parseProductReviewGroupsV1(
      rawResources.product_review_groups,
      base.product_review_groups,
      issues,
    ),
    outbound_webhooks: parseOutboundWebhooksV1(
      rawResources.outbound_webhooks,
      base.outbound_webhooks,
      issues,
    ),
    retail_syndication_targets: parseRetailSyndicationTargetsV1(
      rawResources.retail_syndication_targets,
      base.retail_syndication_targets,
      issues,
    ),
    ecosystem_integrations: parseEcosystemIntegrationsV1(
      rawResources.ecosystem_integrations,
      base.ecosystem_integrations,
      issues,
    ),
  };

  if (resources.incentive_program.enabled) {
    const disclosure = resources.incentive_program.disclosure_text;
    const reqProfile = requestPolicyToProfile(resources.request_policy);
    const emailTpl = reqProfile.emailTemplate ?? DEFAULT_EMAIL_TEMPLATE;
    if (
      assembledEmailCopyIsRatingGated(
        emailTpl,
        reqProfile.senderName,
        null,
        disclosure,
        reqProfile.postalAddress,
      )
    ) {
      issues.push({
        path: "resources.request_policy",
        code: "FORBIDDEN_SIGNAL",
        message:
          "Request email copy combines with incentive_program.disclosure_text to ask for or reward a particular rating",
      });
    }
    const smsTpl = reqProfile.sms?.messageTemplate;
    if (smsTpl && assembledSmsCopyIsRatingGated(smsTpl, reqProfile.senderName, disclosure)) {
      issues.push({
        path: "resources.request_policy.sms.message_template",
        code: "FORBIDDEN_SIGNAL",
        message:
          "SMS template combines with incentive_program.disclosure_text to ask for or reward a particular rating",
      });
    }
  }

  // Parsing trims, lowercases and drops control characters, which can join the parts of a key.
  if (issues.length === 0) {
    const sent = Object.fromEntries(specifiedSections.map((key) => [key, resources[key]]));
    issues.push(...scanValueForRawSecrets(withoutStored(sent, base), "resources"));
  }

  if (issues.length > 0) {
    return {
      valid: false,
      adapted_from: adapted.adapted_from,
      issues,
      warnings,
      canonical: null,
      revision: null,
      content_sha256: null,
      specified_sections: specifiedSections,
    };
  }

  const canonical = buildReviewsConfigDocument(resources);
  const canonicalSafe = assertConfigDocumentWithinLimits(canonical);
  if (!canonicalSafe.ok) {
    return {
      valid: false,
      adapted_from: adapted.adapted_from,
      issues: [canonicalSafe.issue],
      warnings,
      canonical: null,
      revision: null,
      content_sha256: null,
      specified_sections: specifiedSections,
    };
  }
  if (
    typeof adapted.declaredSha256 === "string" &&
    SHA256_HEX_PATTERN.test(adapted.declaredSha256) &&
    adapted.declaredSha256 !== canonical.content_sha256
  ) {
    warnings.push({
      path: "content_sha256",
      code: "CONTENT_SHA256_RECOMPUTED",
      message: "Declared content_sha256 differed from canonical resources and was recomputed",
    });
  }

  return {
    valid: true,
    adapted_from: adapted.adapted_from,
    issues: [],
    warnings,
    canonical,
    revision: revisionForConfigDocument(canonical),
    content_sha256: canonical.content_sha256,
    specified_sections: specifiedSections,
  };
}

export function canonicalizeReviewsConfigV1(
  raw: unknown,
  options: { readonly base?: ReviewsConfigResourcesV1 } = {},
): ReviewsConfigDocumentV1 {
  const checked = validateReviewsConfigV1(raw, options);
  if (!checked.valid || !checked.canonical) {
    const hasSecret = checked.issues.some((i) => i.code === "RAW_SECRET_FORBIDDEN");
    const hasForbiddenSignal = checked.issues.some((i) => i.code === "FORBIDDEN_SIGNAL");
    throw new ReviewError(
      hasSecret
        ? "profile_contains_secret"
        : hasForbiddenSignal
          ? "policy_names_forbidden_signal"
          : "profile_invalid",
      { issues: checked.issues },
    );
  }
  return checked.canonical;
}

function resourceMapForDoc(doc: ReviewsConfigDocumentV1): Map<string, unknown> {
  const r = doc.resources;
  const map = new Map<string, unknown>();
  map.set("host", r.host);
  map.set("publish_policy", r.publish_policy);
  map.set("request_policy", r.request_policy);
  map.set("widgets", r.widgets);
  map.set("checkout_cro", r.checkout_cro);
  map.set("incentive_program", r.incentive_program);
  for (const group of r.product_review_groups) {
    map.set(`product_review_groups:${group.group_key}`, group);
  }
  for (const webhook of r.outbound_webhooks) {
    map.set(`outbound_webhooks:${webhook.key}`, webhook);
  }
  for (const target of r.retail_syndication_targets) {
    map.set(`retail_syndication_targets:${target.partner}`, target);
  }
  for (const integration of r.ecosystem_integrations) {
    map.set(`ecosystem_integrations:${integration.kind}`, integration);
  }
  return map;
}

function buildEffectiveDesired(
  current: ReviewsConfigDocumentV1,
  desired: ReviewsConfigDocumentV1,
  specifiedSections: ReadonlySet<ReviewsConfigResourceSection>,
  prune: boolean,
): ReviewsConfigDocumentV1 {
  if (prune) return desired;

  const mergeByKey = <T>(
    curList: readonly T[],
    desList: readonly T[],
    keyOf: (item: T) => string,
    section: ReviewsConfigResourceSection,
  ): readonly T[] => {
    if (!specifiedSections.has(section)) return curList;
    const merged = new Map<string, T>();
    for (const item of curList) merged.set(keyOf(item), item);
    for (const item of desList) merged.set(keyOf(item), item);
    return [...merged.values()];
  };

  return buildReviewsConfigDocument({
    host: desired.resources.host,
    publish_policy: desired.resources.publish_policy,
    request_policy: desired.resources.request_policy,
    widgets: desired.resources.widgets,
    checkout_cro: desired.resources.checkout_cro,
    incentive_program: desired.resources.incentive_program,
    product_review_groups: mergeByKey(
      current.resources.product_review_groups,
      desired.resources.product_review_groups,
      (g) => g.group_key,
      "product_review_groups",
    ),
    outbound_webhooks: mergeByKey(
      current.resources.outbound_webhooks,
      desired.resources.outbound_webhooks,
      (w) => w.key,
      "outbound_webhooks",
    ),
    retail_syndication_targets: mergeByKey(
      current.resources.retail_syndication_targets,
      desired.resources.retail_syndication_targets,
      (t) => t.partner,
      "retail_syndication_targets",
    ),
    ecosystem_integrations: mergeByKey(
      current.resources.ecosystem_integrations,
      desired.resources.ecosystem_integrations,
      (e) => e.kind,
      "ecosystem_integrations",
    ),
  });
}

/** Who the `auto_publish` rule publishes for, as an index into `AUTO_PUBLISH_REACH`. */
const AUTO_PUBLISH_REACH = ["no buyer", "verified buyers", "every buyer"] as const;

function autoPublishReach(policy: PublishPolicyConfig & PublishPolicyOptions): 0 | 1 | 2 {
  if (policy.auto_publish_verified_only) return 1;
  return policy.auto_publish_clean ? 2 : 0;
}

/** A points award above this needs a second look; points have no currency to compare. */
const LARGE_LOYALTY_POINTS_REWARD = 10_000;

function assessDiffRisk(
  current: ReviewsConfigDocumentV1,
  effective: ReviewsConfigDocumentV1,
  operations: readonly ConfigDiffOperation[],
  prune: boolean,
): ConfigDiffRisk {
  const reasons: string[] = [];
  let level: "low" | "medium" | "high" = "low";
  const elevate = (next: "medium" | "high", reason: string): void => {
    reasons.push(reason);
    if (next === "high" || level === "low") level = next;
  };

  const deleteCount = operations.filter((op) => op.action === "delete").length;
  if (prune && deleteCount > 0) {
    elevate("high", `prune=true deletes ${deleteCount} unmanaged resource(s)`);
  } else if (prune) {
    elevate("medium", "prune=true requested");
  }

  const curPolicy = current.resources.publish_policy;
  const nextPolicy = effective.resources.publish_policy;
  for (const check of FLAG_CHECKS) {
    if (curPolicy.checks[check] && !nextPolicy.checks[check]) {
      elevate("high", `publish_policy disables moderation screening check "${check}"`);
    }
  }
  const curReach = autoPublishReach(curPolicy);
  const nextReach = autoPublishReach(nextPolicy);
  if (nextReach > curReach) {
    elevate(
      "high",
      `publish_policy widens auto-publishing from ${AUTO_PUBLISH_REACH[curReach]} to ${AUTO_PUBLISH_REACH[nextReach]} (clean reviews skip the human queue)`,
    );
  }
  if (!curPolicy.auto_publish_clean_media && nextPolicy.auto_publish_clean_media) {
    elevate(
      "high",
      "publish_policy enables auto_publish_clean_media (media on auto-published reviews skips the human queue)",
    );
  }
  const nextWords = new Set(nextPolicy.custom_profanity_words ?? []);
  if ((curPolicy.custom_profanity_words ?? []).some((word) => !nextWords.has(word))) {
    elevate("medium", "publish_policy removes custom_profanity_words from screening");
  }
  if (nextPolicy.deadline_days > curPolicy.deadline_days) {
    elevate(
      "high",
      `publish_policy extends deadline_days from ${curPolicy.deadline_days} to ${nextPolicy.deadline_days}`,
    );
  }

  if (
    canonicalJson(current.resources.checkout_cro) !==
    canonicalJson(effective.resources.checkout_cro)
  ) {
    elevate("medium", "checkout_cro blocks or experiments modified");
  }
  if (
    operations.some(
      (op) => op.resource.startsWith("outbound_webhooks:") && op.action !== "unchanged",
    )
  ) {
    elevate("medium", "outbound_webhooks endpoints modified");
  }
  if (
    operations.some(
      (op) => op.resource.startsWith("retail_syndication_targets:") && op.action !== "unchanged",
    )
  ) {
    elevate("medium", "retail_syndication_targets endpoints modified");
  }
  if (
    operations.some(
      (op) => op.resource.startsWith("ecosystem_integrations:") && op.action !== "unchanged",
    )
  ) {
    elevate("medium", "ecosystem_integrations connectors or credentials modified");
  }
  if (!current.resources.request_policy.enabled && effective.resources.request_policy.enabled) {
    elevate("medium", "request_policy enables automated review request delivery");
  }
  if (
    current.resources.request_policy.sender_adapter !==
    effective.resources.request_policy.sender_adapter
  ) {
    elevate(
      "medium",
      `request_policy.sender_adapter changed from ${current.resources.request_policy.sender_adapter} to ${effective.resources.request_policy.sender_adapter}`,
    );
  }
  if (
    !current.resources.incentive_program.enabled &&
    effective.resources.incentive_program.enabled
  ) {
    elevate("medium", "incentive_program enabled for review thank-you coupons");
  }
  if (canonicalJson(current.resources.host) !== canonicalJson(effective.resources.host)) {
    elevate("medium", "host binding or secret references changed");
  }

  const curIncentive = current.resources.incentive_program;
  const nextIncentive = effective.resources.incentive_program;
  if (nextIncentive.enabled) {
    if (
      curIncentive.enabled &&
      curIncentive.reward_type === nextIncentive.reward_type &&
      nextIncentive.reward_value > curIncentive.reward_value
    ) {
      elevate(
        "high",
        `incentive_program raises reward_value from ${curIncentive.reward_value} to ${nextIncentive.reward_value}`,
      );
    }
    const rewardTermsSet =
      !curIncentive.enabled ||
      curIncentive.reward_type !== nextIncentive.reward_type ||
      curIncentive.reward_value !== nextIncentive.reward_value ||
      curIncentive.currency_code !== nextIncentive.currency_code;
    if (
      rewardTermsSet &&
      ((nextIncentive.reward_type === "percentage_off" && nextIncentive.reward_value >= 50) ||
        (nextIncentive.reward_type === "fixed_amount_off" && nextIncentive.reward_value >= 50_000))
    ) {
      elevate(
        "high",
        `incentive_program offers a large ${nextIncentive.reward_type} reward (${nextIncentive.reward_value})`,
      );
    }
    if (
      rewardTermsSet &&
      nextIncentive.reward_type === "loyalty_points" &&
      nextIncentive.reward_value > LARGE_LOYALTY_POINTS_REWARD
    ) {
      elevate(
        "medium",
        `incentive_program awards a large loyalty_points reward (${nextIncentive.reward_value} points)`,
      );
    }
    if (curIncentive.require_media && !nextIncentive.require_media) {
      elevate("high", "incentive_program stops requiring media");
    }
    if (
      curIncentive.min_order_cents !== null &&
      (nextIncentive.min_order_cents === null ||
        nextIncentive.min_order_cents < curIncentive.min_order_cents)
    ) {
      elevate("high", "incentive_program lowers or clears min_order_cents");
    }
    if (
      nextIncentive.expires_in_days > 90 &&
      nextIncentive.expires_in_days > curIncentive.expires_in_days
    ) {
      elevate(
        "high",
        `incentive_program extends expires_in_days to ${nextIncentive.expires_in_days}`,
      );
    }
  }

  const curRequest = current.resources.request_policy;
  const nextRequest = effective.resources.request_policy;
  if (
    curRequest.consent_mode === "subscribed_only" &&
    nextRequest.consent_mode === "existing_customer_optout"
  ) {
    elevate("high", "request_policy weakens consent_mode to existing_customer_optout");
  }
  if (nextRequest.dedup_window_days < curRequest.dedup_window_days) {
    elevate(
      "high",
      `request_policy lowers dedup_window_days from ${curRequest.dedup_window_days} to ${nextRequest.dedup_window_days}`,
    );
  }
  if (curRequest.delay_days > 0 && nextRequest.delay_days === 0) {
    elevate("high", "request_policy lowers delay_days to 0");
  }

  if (nextPolicy.decision_sla_hours > curPolicy.decision_sla_hours) {
    elevate(
      "high",
      `publish_policy extends decision_sla_hours from ${curPolicy.decision_sla_hours} to ${nextPolicy.decision_sla_hours}`,
    );
  }

  const membersByGroup = (doc: ReviewsConfigDocumentV1) =>
    new Map(
      doc.resources.product_review_groups.map((group) => [
        group.group_key,
        canonicalJson(group.members.map((member) => member.product_id).toSorted(compareCodeUnits)),
      ]),
    );
  const curMembers = membersByGroup(current);
  const nextMembers = membersByGroup(effective);
  const empty = canonicalJson([]);
  const regrouped = [...new Set([...curMembers.keys(), ...nextMembers.keys()])].filter(
    (key) => (curMembers.get(key) ?? empty) !== (nextMembers.get(key) ?? empty),
  );
  if (regrouped.length > 0) {
    elevate(
      "high",
      `product_review_groups membership changes in ${regrouped.toSorted(compareCodeUnits).join(", ")}`,
    );
  }

  return { level, reasons };
}

export function diffReviewsConfigV1(
  current: ReviewsConfigDocumentV1,
  rawDesired: unknown,
  options: {
    readonly prune?: boolean;
    readonly overlay?: Record<string, unknown> | null;
    /** Binds the plan hash to one tenant, so an approval cannot be replayed on another. */
    readonly tenantId?: string;
  } = {},
): ReviewsConfigDiffPlan {
  const prune = options.prune === true;
  const validated = validateReviewsConfigV1(rawDesired, {
    base: current.resources,
    ...(options.overlay !== undefined ? { overlay: options.overlay } : {}),
  });
  if (!validated.valid || !validated.canonical) {
    const hasSecret = validated.issues.some((i) => i.code === "RAW_SECRET_FORBIDDEN");
    const hasForbiddenSignal = validated.issues.some((i) => i.code === "FORBIDDEN_SIGNAL");
    throw new ReviewError(
      hasSecret
        ? "profile_contains_secret"
        : hasForbiddenSignal
          ? "policy_names_forbidden_signal"
          : "profile_invalid",
      { issues: validated.issues },
    );
  }

  const desired = validated.canonical;
  const specifiedSet = new Set(validated.specified_sections);
  const effectiveDesired = buildEffectiveDesired(current, desired, specifiedSet, prune);
  const effectiveSafe = assertConfigDocumentWithinLimits(effectiveDesired);
  if (!effectiveSafe.ok) {
    throw new ReviewError("profile_invalid", { issues: [effectiveSafe.issue] });
  }
  if (effectiveDesired.resources.outbound_webhooks.length > MAX_WEBHOOK_ENDPOINTS_PER_TENANT) {
    throw new ReviewError("profile_invalid", {
      issues: [
        {
          path: "resources.outbound_webhooks",
          code: "ENDPOINT_LIMIT_EXCEEDED",
          message: `Merged outbound webhooks (${effectiveDesired.resources.outbound_webhooks.length}) would exceed the tenant limit of ${MAX_WEBHOOK_ENDPOINTS_PER_TENANT}; enable prune or remove unused webhooks`,
        },
      ],
    });
  }

  const curMap = resourceMapForDoc(current);
  const desMap = resourceMapForDoc(desired);
  const keys = [...new Set([...curMap.keys(), ...desMap.keys()])].toSorted(compareCodeUnits);

  const operations: ConfigDiffOperation[] = [];
  const unmanaged: string[] = [];
  let create = 0;
  let update = 0;
  let del = 0;
  let unchanged = 0;

  for (const resource of keys) {
    const hasCur = curMap.has(resource);
    const hasDes = desMap.has(resource);
    const before = hasCur ? curMap.get(resource) : null;
    const after = hasDes ? desMap.get(resource) : null;

    if (!hasCur && hasDes) {
      create += 1;
      operations.push({ resource, action: "create", before: null, after });
    } else if (hasCur && !hasDes) {
      if (prune) {
        del += 1;
        operations.push({ resource, action: "delete", before, after: null });
      } else {
        unmanaged.push(resource);
        unchanged += 1;
        operations.push({ resource, action: "unchanged", before, after: before });
      }
    } else if (canonicalJson(before) !== canonicalJson(after)) {
      update += 1;
      operations.push({ resource, action: "update", before, after });
    } else {
      unchanged += 1;
      operations.push({ resource, action: "unchanged", before, after });
    }
  }

  const base_revision = revisionForConfigDocument(current);
  const desired_revision = revisionForConfigDocument(effectiveDesired);
  const mutatingOps = operations.filter((op) => op.action !== "unchanged");
  const plan_hash = `sha256:${sha256Hex(
    canonicalJson({
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      ...(options.tenantId !== undefined ? { tenant_id: options.tenantId } : {}),
      base_revision,
      desired_revision,
      prune,
      operations: mutatingOps,
    }),
  )}`;

  const risk = assessDiffRisk(current, effectiveDesired, operations, prune);
  const has_changes = create + update + del > 0;

  return {
    schema: REVIEWS_CONFIG_SCHEMA_ID,
    schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
    adapted_from: validated.adapted_from,
    base_revision,
    desired_revision,
    plan_hash,
    prune,
    in_sync: !has_changes,
    has_changes,
    summary: { create, update, delete: del, unchanged },
    risk,
    operations,
    unmanaged,
    desired,
    effective_desired: effectiveDesired,
    specified_sections: validated.specified_sections,
  };
}

const SUBDOMAIN_SCHEMA = {
  type: "string",
  pattern: "^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$",
} as const;

/** JSON Schema of each snake_case settings field; one entry per key of `INTEGRATION_SETTINGS_V1_KEYS`. */
const INTEGRATION_SETTING_V1_SCHEMAS: Readonly<Record<string, Readonly<Record<string, unknown>>>> =
  {
    sync_profile_attributes: { type: "boolean" },
    trigger_on: { type: "string", enum: [...HELPDESK_TRIGGERS] },
    triggers: {
      type: "array",
      minItems: 1,
      uniqueItems: true,
      items: { type: "string", enum: [...HELPDESK_TRIGGERS] },
      description: "More triggers on top of trigger_on; a ticket opens when any of them matches.",
    },
    low_rating_max: {
      type: "integer",
      enum: [...LOW_RATING_MAX_CHOICES],
      description: "The top rating low_rating_published opens a ticket for. Omit for 2.",
    },
    endpoint_url: { type: "string", format: "uri", pattern: "^https://", maxLength: 2048 },
    account: SUBDOMAIN_SCHEMA,
    subdomain: SUBDOMAIN_SCHEMA,
    api_user_email: { type: "string", format: "email", maxLength: 254 },
    provider: { type: "string", enum: [...LOYALTY_PROVIDERS] },
  };

/** A loyalty connector for a provider with a native API may leave its webhook endpoint null. */
const NATIVE_LOYALTY_ENDPOINT_URL_SCHEMA = {
  ...INTEGRATION_SETTING_V1_SCHEMAS.endpoint_url,
  type: ["string", "null"],
  description: `May be null or left out only for providers ${NATIVE_API_LOYALTY_PROVIDERS.join(", ")}, whose native credential sends awards to the provider's own API.`,
};

export function getReviewsConfigJsonSchema() {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema" as const,
    $id: REVIEWS_CONFIG_SCHEMA_URI,
    title: "Archway Reviews Declarative Config (v1)",
    description:
      "Canonical Estate Config-as-Code document for Archway Reviews (archway.reviews.config.v1). Portable across environments with zero raw secrets, zero customer PII, and zero internal database UUIDs.",
    type: "object" as const,
    additionalProperties: false,
    required: ["schema", "schema_version", "resources"],
    properties: {
      schema: { const: REVIEWS_CONFIG_SCHEMA_ID },
      schema_version: { const: REVIEWS_CONFIG_SCHEMA_VERSION },
      content_sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
      resources: {
        type: "object" as const,
        additionalProperties: false,
        properties: {
          host: {
            type: "object",
            additionalProperties: false,
            properties: {
              kind: { type: "string", enum: ["shopify", "commerce"] },
              shop_domain: { type: ["string", "null"] },
              deployment: { type: ["string", "null"], pattern: DEPLOYMENT_SLUG_PATTERN.source },
              storefront_base_url: { type: ["string", "null"], format: "uri" },
              secrets: {
                type: "object",
                additionalProperties: false,
                properties: {
                  host_client_secret: { $ref: "#/$defs/NullableSecretRef" },
                  checkout_signing_secret: { $ref: "#/$defs/NullableSecretRef" },
                  revalidate_secret: { $ref: "#/$defs/NullableSecretRef" },
                },
              },
            },
          },
          publish_policy: {
            type: "object",
            additionalProperties: false,
            properties: {
              checks: {
                type: "object",
                additionalProperties: false,
                properties: {
                  profanity: { type: "boolean" },
                  personal_info: { type: "boolean" },
                  spam_links: { type: "boolean" },
                  duplicate: { type: "boolean" },
                },
              },
              auto_publish_clean: { type: "boolean" },
              auto_publish_verified_only: {
                type: "boolean",
                description:
                  "Auto-publish clean reviews from verified buyers only; other reviews wait for a person.",
              },
              auto_publish_clean_media: {
                type: "boolean",
                description:
                  "Media waiting on an auto-published review publishes with it unless it needs approval.",
              },
              custom_profanity_words: {
                type: "array",
                maxItems: MAX_CUSTOM_PROFANITY_WORDS,
                items: {
                  type: "string",
                  minLength: 1,
                  maxLength: MAX_CUSTOM_PROFANITY_WORD_CHARS,
                  pattern: "\\S",
                },
              },
              decision_sla_hours: { type: "integer", minimum: 1, maximum: 336 },
              deadline_days: { type: "integer", minimum: 1, maximum: 14 },
            },
          },
          request_policy: {
            type: "object",
            additionalProperties: false,
            properties: {
              enabled: { type: "boolean" },
              delay_basis: { type: "string", enum: ["delivered", "fulfilled"] },
              delay_days: { type: "integer", minimum: 0, maximum: 365 },
              fallback_days: { type: "integer", minimum: 0, maximum: 365 },
              reminders: { type: "integer", minimum: 0, maximum: 2 },
              reminder_delay_days: { type: "integer", minimum: 1, maximum: 90 },
              dedup_window_days: { type: "integer", minimum: 1, maximum: 90 },
              max_products_per_request: { type: "integer", minimum: 1, maximum: 7 },
              consent_mode: {
                type: "string",
                enum: ["subscribed_only", "existing_customer_optout"],
              },
              excluded_product_ids: {
                type: "array",
                items: { type: "string", minLength: 1, maxLength: 128 },
              },
              sender_name: { type: ["string", "null"], minLength: 1, maxLength: 100 },
              sender_domain: { type: ["string", "null"] },
              postal_address: { type: ["string", "null"], minLength: 5, maxLength: 240 },
              sender_adapter: {
                type: "string",
                enum: ["capture", "ses_tenant", "resend", "klaviyo_event", "campaigns"],
              },
              email_template: {
                type: ["object", "null"],
                additionalProperties: false,
                description:
                  "Branded review request email. Omit or set null for the defaults. Copy may use {{storeName}} and {{productTitle}} and must never ask for or reward a particular rating.",
                properties: {
                  subject_template: {
                    type: "string",
                    minLength: 1,
                    maxLength: EMAIL_TEXT_FIELDS.subjectTemplate.max,
                  },
                  reminder_subject_template: {
                    type: "string",
                    minLength: 1,
                    maxLength: EMAIL_TEXT_FIELDS.reminderSubjectTemplate.max,
                  },
                  heading: {
                    type: "string",
                    minLength: 1,
                    maxLength: EMAIL_TEXT_FIELDS.heading.max,
                  },
                  intro_body: {
                    type: "string",
                    minLength: 1,
                    maxLength: EMAIL_TEXT_FIELDS.introBody.max,
                  },
                  cta_label: {
                    type: "string",
                    minLength: 1,
                    maxLength: EMAIL_TEXT_FIELDS.ctaLabel.max,
                  },
                  logo_url: { type: ["string", "null"], format: "uri", pattern: "^https://" },
                  accent_color: { type: "string", pattern: "^#[0-9A-Fa-f]{6}$" },
                  show_product_thumbnails: { type: "boolean" },
                  show_quick_star_links: { type: "boolean" },
                },
              },
              sms: {
                type: ["object", "null"],
                additionalProperties: false,
                description:
                  "SMS review requests. Omit or set null for the defaults (off). Quiet hours must cover 21:00 through 08:00. The opt-out line is added automatically. Provider credentials come from environment variables, never from this config.",
                properties: {
                  enabled: { type: "boolean" },
                  provider: { type: "string", enum: [...SMS_PROVIDERS] },
                  sender_number: {
                    type: ["string", "null"],
                    pattern: "^\\+[1-9][0-9]{6,14}$",
                  },
                  quiet_hours_start: {
                    type: "string",
                    pattern: "^(1[89]|20):[0-5][0-9]$|^21:00$",
                  },
                  quiet_hours_end: {
                    type: "string",
                    pattern: "^0[89]:[0-5][0-9]$|^10:00$",
                  },
                  time_zone: { type: "string", minLength: 1, maxLength: SMS_TIME_ZONE_MAX },
                  message_template: {
                    type: "string",
                    minLength: 1,
                    maxLength: SMS_TEMPLATE_MAX,
                    description: "May use {{storeName}} and {{link}}. {{link}} is required.",
                  },
                  sms_delay_hours_after_email: {
                    type: "integer",
                    minimum: 0,
                    maximum: SMS_DELAY_HOURS_MAX,
                    description:
                      "Whole hours the first text waits after the order's first review request email. Omit for 0.",
                  },
                },
              },
            },
          },
          widgets: {
            type: "object",
            additionalProperties: false,
            properties: {
              default_sort: { const: "most_recent" },
              page_size: { type: "integer", minimum: 1, maximum: 50 },
              show_verified_badge: { type: "boolean" },
              show_photos: { type: "boolean" },
              rich_snippets_product_json_ld: { type: "boolean" },
              rich_snippets_store_reviews_json_ld: { const: false },
              metafield_sync_enabled: { type: "boolean" },
              theme: {
                type: ["object", "null"],
                additionalProperties: false,
                description:
                  "Storefront widget look. Omit or set null for the defaults. Colors are #RRGGBB.",
                properties: {
                  accent_color: { type: "string", pattern: "^#[0-9A-Fa-f]{6}$" },
                  star_color: { type: "string", pattern: "^#[0-9A-Fa-f]{6}$" },
                  star_style: { type: "string", enum: [...WIDGET_STAR_STYLES] },
                  layout: { type: "string", enum: [...WIDGET_LAYOUTS] },
                  color_scheme: { type: "string", enum: [...WIDGET_COLOR_SCHEMES] },
                  font_family: { type: "string", enum: [...WIDGET_FONT_FAMILIES] },
                  border_radius_px: {
                    type: "integer",
                    minimum: 0,
                    maximum: WIDGET_MAX_RADIUS_PX,
                  },
                  show_histogram: { type: "boolean" },
                  show_ai_summary: { type: "boolean" },
                  show_attributes: { type: "boolean" },
                  show_qa: { type: "boolean" },
                  show_media_strip: { type: "boolean" },
                  floating_tab_enabled: { type: "boolean" },
                  floating_tab_position: { type: "string", enum: [...FLOATING_TAB_POSITIONS] },
                },
              },
              auto_translate: { type: "boolean" },
              default_locale: { enum: [...SUPPORTED_LOCALES] },
            },
          },
          checkout_cro: {
            type: "object",
            additionalProperties: false,
            properties: {
              blocks: {
                type: "array",
                maxItems: MAX_STATIC_CHECKOUT_BLOCKS,
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["id", "slot", "order", "enabled", "block"],
                  properties: {
                    id: { type: "string", pattern: DEPLOYMENT_SLUG_PATTERN.source },
                    slot: { type: "string", enum: [...CHECKOUT_BLOCK_SLOTS] },
                    order: { type: "integer", minimum: 1, maximum: 100 },
                    enabled: { type: "boolean" },
                    block: { $ref: "#/$defs/CheckoutBlockSpec" },
                  },
                },
              },
              experiments: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["experimentId", "name", "slot", "status", "variants"],
                  properties: {
                    experimentId: { type: "string", pattern: DEPLOYMENT_SLUG_PATTERN.source },
                    name: { type: "string", minLength: 1, maxLength: 120 },
                    slot: { type: "string", enum: [...CHECKOUT_EXPERIMENT_ELIGIBLE_SLOTS] },
                    status: { type: "string", enum: ["draft", "running", "paused", "concluded"] },
                    winnerVariantKey: { type: ["string", "null"] },
                    variants: {
                      type: "array",
                      minItems: 1,
                      maxItems: 6,
                      items: {
                        type: "object",
                        additionalProperties: false,
                        required: ["variantKey", "weight", "blocks"],
                        properties: {
                          variantKey: { type: "string", pattern: DEPLOYMENT_SLUG_PATTERN.source },
                          isHoldout: { type: "boolean" },
                          weight: { type: "integer", minimum: 1, maximum: 100 },
                          blocks: {
                            type: "array",
                            minItems: 1,
                            maxItems: 4,
                            items: {
                              type: "object",
                              additionalProperties: false,
                              required: ["id", "order", "block"],
                              properties: {
                                id: { type: "string", pattern: DEPLOYMENT_SLUG_PATTERN.source },
                                order: { type: "integer", minimum: 1, maximum: 100 },
                                block: { $ref: "#/$defs/CheckoutBlockSpec" },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          incentive_program: {
            type: "object",
            additionalProperties: false,
            properties: {
              enabled: { type: "boolean" },
              reward_type: {
                type: "string",
                enum: ["percentage_off", "fixed_amount_off", "free_shipping", "loyalty_points"],
              },
              reward_value: { type: "integer", minimum: 0, maximum: MAX_LOYALTY_POINTS },
              currency_code: { type: ["string", "null"], pattern: "^[A-Z]{3}$" },
              min_order_cents: { type: ["integer", "null"], minimum: 0 },
              code_prefix: { type: "string", pattern: "^[A-Z0-9]{2,12}$" },
              expires_in_days: { type: "integer", minimum: 1, maximum: 365 },
              require_media: { type: "boolean" },
              disclosure_text: {
                type: "string",
                minLength: 8,
                maxLength: 240,
                description:
                  "Vetted FTC 16 CFR 465 catalog disclosure matching the configured reward facts (INCENTIVE_DISCLOSURE_PRESETS).",
              },
              amount_unit_scale: {
                type: "string",
                enum: ["legacy_hundredths", "iso4217_minor"],
                description:
                  "The unit reward_value and min_order_cents are in. An export states legacy_hundredths only for a fixed_amount_off saved in hundredths before 0077 in a currency whose minor unit is not hundredths; such a program issues nothing until a person confirms its amounts. Omitted means iso4217_minor.",
              },
            },
            allOf: [
              {
                if: {
                  required: ["reward_type"],
                  properties: { reward_type: { const: "percentage_off" } },
                },
                // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema keyword, not a Promise
                then: { properties: { reward_value: { maximum: MAX_PERCENTAGE_OFF } } },
              },
              {
                if: {
                  required: ["reward_type"],
                  properties: { reward_type: { const: "fixed_amount_off" } },
                },
                // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema keyword, not a Promise
                then: { properties: { reward_value: { maximum: MAX_FIXED_AMOUNT_OFF_CENTS } } },
              },
              {
                if: {
                  required: ["reward_type"],
                  properties: { reward_type: { const: "loyalty_points" } },
                },
                // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema keyword, not a Promise
                then: {
                  description:
                    "Points awarded through the loyalty integration. A partial incentive_program keeps the current currency_code and min_order_cents, so send both as null when switching to loyalty_points.",
                  properties: {
                    reward_value: { minimum: 1 },
                    currency_code: { type: "null" },
                    min_order_cents: { type: "null" },
                  },
                },
              },
            ],
          },
          product_review_groups: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["group_key", "scope", "title"],
              properties: {
                group_key: { type: "string", minLength: 1, maxLength: 128 },
                scope: { type: "string", enum: [...PRODUCT_GROUP_SCOPES] },
                title: { type: "string", minLength: 1, maxLength: 200 },
                members: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["product_id"],
                    properties: {
                      product_id: { type: "string", minLength: 1, maxLength: 128 },
                      role: { type: "string", enum: [...PRODUCT_GROUP_MEMBER_ROLES] },
                    },
                  },
                },
              },
            },
          },
          outbound_webhooks: {
            type: "array",
            maxItems: MAX_WEBHOOK_ENDPOINTS_PER_TENANT,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["key", "url", "topics", "signing_secret_ref"],
              properties: {
                key: { type: "string", pattern: RESOURCE_KEY_PATTERN.source },
                url: { type: "string", format: "uri", maxLength: 2048 },
                topics: {
                  type: "array",
                  minItems: 1,
                  uniqueItems: true,
                  items: { type: "string", enum: [...OUTBOUND_WEBHOOK_TOPICS] },
                },
                enabled: { type: "boolean" },
                signing_secret_ref: { $ref: "#/$defs/SecretRef" },
              },
            },
          },
          retail_syndication_targets: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["partner", "channel", "transport", "endpoint_url"],
              properties: {
                partner: { type: "string", enum: [...RETAIL_SYNDICATION_PARTNERS] },
                channel: { type: "string", enum: [...SYNDICATION_CHANNELS] },
                transport: {
                  type: "string",
                  enum: SYNDICATION_TRANSPORTS.filter((t) => t !== "sftp_direct"),
                },
                endpoint_url: { type: "string", format: "uri", maxLength: 2048 },
                partner_account_id: { type: ["string", "null"], maxLength: 200 },
                auth_header_name: { type: "string", pattern: "^[a-z0-9-]{1,64}$" },
                auth_secret_ref: { $ref: "#/$defs/NullableSecretRef" },
                enabled: { type: "boolean" },
              },
            },
          },
          ecosystem_integrations: {
            type: "array",
            maxItems: INTEGRATION_KINDS.length,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["kind", "enabled", "settings"],
              properties: {
                kind: { type: "string", enum: [...INTEGRATION_KINDS] },
                enabled: { type: "boolean" },
                settings: { type: "object" },
                credential_ref: { $ref: "#/$defs/NullableSecretRef" },
              },
              allOf: INTEGRATION_KINDS.map((kind) => {
                const keys: readonly string[] = Object.values(INTEGRATION_SETTINGS_V1_KEYS[kind]);
                const optional = OPTIONAL_INTEGRATION_SETTINGS_V1[kind];
                return {
                  if: { required: ["kind"], properties: { kind: { const: kind } } },
                  // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema keyword, not a Promise
                  then: {
                    properties: {
                      settings: {
                        type: "object",
                        additionalProperties: false,
                        required: keys.filter((key) => !optional.includes(key)),
                        properties: Object.fromEntries(
                          keys.map((key) => [
                            key,
                            kind === "loyalty" && key === "endpoint_url"
                              ? NATIVE_LOYALTY_ENDPOINT_URL_SCHEMA
                              : INTEGRATION_SETTING_V1_SCHEMAS[key],
                          ]),
                        ),
                      },
                    },
                  },
                };
              }),
            },
          },
        },
      },
    },
    $defs: {
      SecretRef: {
        type: "object",
        additionalProperties: false,
        required: ["$secretRef"],
        properties: {
          $secretRef: { type: "string", pattern: SECRET_REF_PATTERN.source },
        },
      },
      NullableSecretRef: {
        anyOf: [{ type: "null" }, { $ref: "#/$defs/SecretRef" }],
      },
      HexColor: {
        type: "string",
        pattern: "^#[0-9A-Fa-f]{6}$",
      },
      CheckoutBlockSpec: {
        oneOf: [
          {
            type: "object",
            additionalProperties: false,
            required: ["type"],
            properties: { type: { const: "control_holdout" } },
          },
          {
            type: "object",
            additionalProperties: false,
            required: [
              "type",
              "maxStars",
              "starStyle",
              "starColor",
              "labelTemplate",
              "backgroundColor",
            ],
            properties: {
              type: { const: "rating_banner" },
              verifiedOnly: { type: "boolean" },
              scoreMode: { const: "live" },
              minReviewsToShow: { type: "integer", minimum: 1, maximum: 100000 },
              countFormat: { type: "string", enum: ["exact", "rounded_floor_plus"] },
              countFloorStep: { type: "integer", minimum: 10 },
              maxStars: { const: 5 },
              starStyle: { type: "string", enum: ["trustpilot", "stars"] },
              starColor: { $ref: "#/$defs/HexColor" },
              labelTemplate: {
                type: "string",
                pattern: "^(?![\\s\\S]*\\p{N})[^0-9]*[{]count[}][^0-9]*$",
                maxLength: 120,
              },
              backgroundColor: { $ref: "#/$defs/HexColor" },
              backgroundEndColor: { $ref: "#/$defs/HexColor" },
              borderColor: { $ref: "#/$defs/HexColor" },
              textColor: { $ref: "#/$defs/HexColor" },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["type", "columns", "items"],
            properties: {
              type: { const: "trust_grid" },
              heading: { type: "string", minLength: 1, maxLength: 80 },
              columns: { type: "integer", enum: [1, 2] },
              items: {
                type: "array",
                minItems: 2,
                maxItems: 6,
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["icon", "title", "subtitle"],
                  properties: {
                    icon: {
                      oneOf: [
                        { type: "string", enum: [...BUILTIN_TRUST_ICONS] },
                        {
                          type: "object",
                          additionalProperties: false,
                          required: ["url", "alt"],
                          properties: {
                            url: { type: "string", format: "uri" },
                            alt: { type: "string", minLength: 1, maxLength: 60 },
                          },
                        },
                      ],
                    },
                    title: { type: "string", minLength: 1, maxLength: 60 },
                    subtitle: { type: "string", minLength: 1, maxLength: 120 },
                  },
                },
              },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["type"],
            properties: {
              type: { const: "quote_card" },
              heading: { type: "string", minLength: 1, maxLength: 80 },
              matchMode: { type: "string", enum: ["cart_product_first", "store_top"] },
              verifiedOnly: { type: "boolean" },
              minRating: { type: "integer", enum: [4, 5] },
              maxBodyChars: { type: "integer", minimum: 40, maximum: 280 },
              backgroundColor: { $ref: "#/$defs/HexColor" },
              borderColor: { $ref: "#/$defs/HexColor" },
              textColor: { $ref: "#/$defs/HexColor" },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["type", "tone", "title", "body"],
            properties: {
              type: { const: "callout_banner" },
              tone: { type: "string", enum: ["info", "success", "warning", "neutral"] },
              title: { type: "string", minLength: 1, maxLength: 80 },
              body: { type: "string", minLength: 1, maxLength: 240 },
            },
          },
        ],
      },
    },
  };
}

export { isSafeKey };

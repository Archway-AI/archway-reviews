// Browser-safe copy of the constants Studio needs from src/domain/ecosystem-integrations.ts.
// That module imports node:crypto (through email.ts), so the bundle cannot load it. Types come
// across with `import type`; test/w2c-integration-constants.test.ts keeps every value equal.
import type {
  HelpdeskKind,
  HelpdeskTrigger,
  IntegrationAction,
  IntegrationDeliveryStatus,
  IntegrationKind,
  IntegrationSettingsByKind,
  LoyaltyProvider,
} from "../../../src/domain/ecosystem-integrations.ts";
import { validateHttpsMediaUrl } from "../../../src/domain/ssrf.ts";

export type {
  ArchwayHelpdeskSettings,
  GorgiasSettings,
  HelpdeskKind,
  HelpdeskTrigger,
  IntegrationAction,
  IntegrationDeliveryStatus,
  IntegrationKind,
  IntegrationSettingsByKind,
  KlaviyoSettings,
  LoyaltyProvider,
  LoyaltySettings,
  ZendeskSettings,
} from "../../../src/domain/ecosystem-integrations.ts";

export const INTEGRATION_KINDS = [
  "klaviyo",
  "archway_helpdesk",
  "gorgias",
  "zendesk",
  "loyalty",
] as const satisfies readonly IntegrationKind[];

export const HELPDESK_KINDS = [
  "archway_helpdesk",
  "gorgias",
  "zendesk",
] as const satisfies readonly HelpdeskKind[];

export const HELPDESK_TRIGGERS = [
  "all_published",
  "low_rating_published",
  "new_question",
] as const satisfies readonly HelpdeskTrigger[];

export const LOYALTY_PROVIDERS = [
  "loyaltylion",
  "smile",
  "yotpo_loyalty",
  "archway_loyalty",
  "custom",
] as const satisfies readonly LoyaltyProvider[];

export const INTEGRATION_ACTIONS = [
  "klaviyo.event",
  "klaviyo.profile",
  "helpdesk.ticket",
  "loyalty.award",
] as const satisfies readonly IntegrationAction[];

export const INTEGRATION_DELIVERY_STATUSES = [
  "pending",
  "delivered",
  "skipped",
  "dead_letter",
] as const satisfies readonly IntegrationDeliveryStatus[];

export const FLOW_ACTION_HANDLES = [
  "send-review-request",
  "issue-review-incentive",
  "refresh-ai-summary",
] as const;
export type FlowActionHandle = (typeof FLOW_ACTION_HANDLES)[number];

export const FLOW_ACTION_RUN_STATUSES = ["running", "completed", "accepted", "rejected"] as const;

export const LOW_RATING_MAX = 2;
export const LOW_RATING_MAX_CHOICES = [1, 2, 3] as const;

export const HELPDESK_FTC_REMINDER =
  "FTC 16 CFR 465 reminder: Do not offer incentives to alter or remove reviews. Help the customer; the review stays as written.";

const HELPDESK_ROUTING_V1_KEYS = {
  triggerOn: "trigger_on",
  triggers: "triggers",
  lowRatingMax: "low_rating_max",
} as const;

/** Config v1 (snake_case) key of each settings field. */
export const INTEGRATION_SETTINGS_V1_KEYS = {
  klaviyo: { syncProfileAttributes: "sync_profile_attributes" },
  archway_helpdesk: { ...HELPDESK_ROUTING_V1_KEYS, endpointUrl: "endpoint_url" },
  gorgias: { ...HELPDESK_ROUTING_V1_KEYS, account: "account", apiUserEmail: "api_user_email" },
  zendesk: { ...HELPDESK_ROUTING_V1_KEYS, subdomain: "subdomain", apiUserEmail: "api_user_email" },
  loyalty: { provider: "provider", endpointUrl: "endpoint_url" },
} as const;

/** Loyalty providers with a native award API: their connector may leave the address empty. */
export const NATIVE_API_LOYALTY_PROVIDERS = [
  "smile",
  "loyaltylion",
] as const satisfies readonly LoyaltyProvider[];

export const INTEGRATION_CREDENTIAL_LABELS: Readonly<Record<IntegrationKind, string>> = {
  klaviyo: "Klaviyo private API key",
  archway_helpdesk: "Archway Helpdesk signing secret",
  gorgias: "Gorgias API key",
  zendesk: "Zendesk API token",
  loyalty: "Loyalty webhook signing secret",
};

export const MAX_INTEGRATION_CREDENTIAL_LENGTH = 4096;

const MAX_URL_LENGTH = 2048;
const SUBDOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ADDRESS_PART = String.raw`[^\s\p{Cc},;:<>()[\]\\"@]`;
const SINGLE_ADDRESS = new RegExp(`^${ADDRESS_PART}{1,64}@${ADDRESS_PART}{1,253}$`, "u");

/** Same rule as `isSingleEmailAddress` in src/domain/email.ts, which cannot load in the browser. */
export function isSingleEmailAddress(raw: string): boolean {
  if (!SINGLE_ADDRESS.test(raw)) return false;
  const domain = raw.slice(raw.indexOf("@") + 1);
  return domain.includes(".") && domain.split(".").every((label) => label !== "");
}

/** Settings keys that failed, each with a sentence for the form. */
export type IntegrationSettingsErrors = Readonly<Record<string, string>>;

export type IntegrationSettingsResult<K extends IntegrationKind> =
  | { readonly ok: true; readonly settings: IntegrationSettingsByKind[K] }
  | { readonly ok: false; readonly errors: IntegrationSettingsErrors };

function httpsUrlError(value: string): string | null {
  if (value === "") return "Enter the https address that should receive requests.";
  if (value.length > MAX_URL_LENGTH || value.trim() !== value)
    return "Use a full https:// address.";
  if (value.includes("?") || value.includes("#")) {
    return "Remove the part after ? or #. Requests are signed, so no token is needed.";
  }
  const checked = validateHttpsMediaUrl(value);
  if (!checked.ok || checked.url.hash) return "Use a full public https:// address.";
  return null;
}

function subdomainError(value: string, what: string): string | null {
  if (value === "") return `Enter your ${what}.`;
  return SUBDOMAIN_PATTERN.test(value.toLowerCase())
    ? null
    : `Use only letters, numbers and hyphens, like "acme".`;
}

function emailError(value: string): string | null {
  if (value === "") return "Enter the email of the API user.";
  return value.length <= 254 && isSingleEmailAddress(value.trim())
    ? null
    : "Enter one email address.";
}

/**
 * The browser twin of `parseIntegrationSettings`: the same accepted values, plus a message per
 * field. The server stays the authority; test/w2c-integration-constants.test.ts compares them.
 */
export function validateIntegrationSettings<K extends IntegrationKind>(
  kind: K,
  raw: Readonly<Record<string, unknown>>,
): IntegrationSettingsResult<K> {
  const text = (key: string): string => (typeof raw[key] === "string" ? (raw[key] as string) : "");
  const errors: Record<string, string> = {};
  const check = (key: string, message: string | null) => {
    if (message !== null) errors[key] = message;
  };
  const isTrigger = (value: unknown) => (HELPDESK_TRIGGERS as readonly unknown[]).includes(value);
  // `triggers` and `lowRatingMax` have no form field yet; they pass through so a save keeps them.
  const routing = () => {
    if (!isTrigger(raw.triggerOn)) errors.triggerOn = "Choose when tickets are created.";
    const { triggers, lowRatingMax } = raw;
    if (
      triggers !== undefined &&
      !(Array.isArray(triggers) && triggers.length > 0 && triggers.every(isTrigger))
    )
      errors.triggers = "Choose when tickets are created.";
    if (
      lowRatingMax !== undefined &&
      !(LOW_RATING_MAX_CHOICES as readonly unknown[]).includes(lowRatingMax)
    )
      errors.lowRatingMax = "Choose 1, 2 or 3.";
    return {
      triggerOn: raw.triggerOn,
      ...(Array.isArray(triggers)
        ? { triggers: HELPDESK_TRIGGERS.filter((trigger) => triggers.includes(trigger)) }
        : {}),
      ...(lowRatingMax !== undefined ? { lowRatingMax } : {}),
    };
  };
  let settings: unknown;
  switch (kind) {
    case "klaviyo":
      if (typeof raw.syncProfileAttributes !== "boolean") {
        errors.syncProfileAttributes = "Choose on or off.";
      }
      settings = { syncProfileAttributes: raw.syncProfileAttributes };
      break;
    case "archway_helpdesk":
      settings = { ...routing(), endpointUrl: text("endpointUrl") };
      check("endpointUrl", httpsUrlError(text("endpointUrl")));
      break;
    case "gorgias":
      check("account", subdomainError(text("account"), "Gorgias account name"));
      check("apiUserEmail", emailError(text("apiUserEmail")));
      settings = {
        ...routing(),
        account: text("account").toLowerCase(),
        apiUserEmail: text("apiUserEmail").trim(),
      };
      break;
    case "zendesk":
      check("subdomain", subdomainError(text("subdomain"), "Zendesk subdomain"));
      check("apiUserEmail", emailError(text("apiUserEmail")));
      settings = {
        ...routing(),
        subdomain: text("subdomain").toLowerCase(),
        apiUserEmail: text("apiUserEmail").trim(),
      };
      break;
    case "loyalty":
      if (!(LOYALTY_PROVIDERS as readonly unknown[]).includes(raw.provider)) {
        errors.provider = "Choose your loyalty provider.";
      }
      if (
        text("endpointUrl") === "" &&
        (NATIVE_API_LOYALTY_PROVIDERS as readonly unknown[]).includes(raw.provider)
      ) {
        settings = { provider: raw.provider, endpointUrl: null };
        break;
      }
      check("endpointUrl", httpsUrlError(text("endpointUrl")));
      settings = { provider: raw.provider, endpointUrl: text("endpointUrl") };
      break;
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, settings: settings as IntegrationSettingsByKind[K] };
}

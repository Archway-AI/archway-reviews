// Ecosystem integrations: Klaviyo profile and event sync, helpdesk ticket routing (Archway
// Helpdesk, Gorgias, Zendesk) and the loyalty points hook. Pure: no database, no HTTP.
//
// FTC 16 CFR 465. `planIntegrationDeliveries` is the only place that decides which connector
// hears which event. It runs after the review event committed, so it can never hold, delay or
// gate publication. A submitted (not yet published) review never reaches a helpdesk, and no
// Klaviyo event carries a star rating, so no downstream flow can favor happy reviewers.
import { isSingleEmailAddress } from "./email.ts";
import { ReviewError } from "./errors.ts";
import type { KeyPurpose } from "./keyring.ts";
import { isRecord } from "./policy.ts";
import { validateHttpsMediaUrl } from "./ssrf.ts";

export const INTEGRATION_KINDS = [
  "klaviyo",
  "archway_helpdesk",
  "gorgias",
  "zendesk",
  "loyalty",
] as const;
export type IntegrationKind = (typeof INTEGRATION_KINDS)[number];

export const HELPDESK_KINDS = ["archway_helpdesk", "gorgias", "zendesk"] as const;
export type HelpdeskKind = (typeof HELPDESK_KINDS)[number];

export const HELPDESK_TRIGGERS = ["all_published", "low_rating_published", "new_question"] as const;
export type HelpdeskTrigger = (typeof HELPDESK_TRIGGERS)[number];

export const LOYALTY_PROVIDERS = [
  "loyaltylion",
  "smile",
  "yotpo_loyalty",
  "archway_loyalty",
  "custom",
] as const;
export type LoyaltyProvider = (typeof LOYALTY_PROVIDERS)[number];

export const INTEGRATION_ACTIONS = [
  "klaviyo.event",
  "klaviyo.profile",
  "helpdesk.ticket",
  "loyalty.award",
] as const;
export type IntegrationAction = (typeof INTEGRATION_ACTIONS)[number];

export const INTEGRATION_DELIVERY_STATUSES = [
  "pending",
  "delivered",
  "skipped",
  "dead_letter",
] as const;
export type IntegrationDeliveryStatus = (typeof INTEGRATION_DELIVERY_STATUSES)[number];

/** Keyring purpose of every connector credential (AES-256-GCM via `encryptTenantText`). */
export const INTEGRATION_CREDENTIAL_PURPOSE: KeyPurpose = "integration_credential";

/** The ratings a connector may pick as the top of `low_rating_published`. */
export const LOW_RATING_MAX_CHOICES = [1, 2, 3] as const;
export type LowRatingMax = (typeof LOW_RATING_MAX_CHOICES)[number];

/** A published review at or below this rating counts for `low_rating_published` by default. */
export const LOW_RATING_MAX: LowRatingMax = 2;

/** The connector kinds whose deliveries use the question asker's sealed address. */
export const SUBJECT_EMAIL_KINDS: ReadonlySet<IntegrationKind> = new Set<IntegrationKind>([
  "klaviyo",
  ...HELPDESK_KINDS,
]);

/** Printed on every helpdesk ticket. */
export const HELPDESK_FTC_REMINDER =
  "FTC 16 CFR 465 reminder: Do not offer incentives to alter or remove reviews. Help the customer; the review stays as written.";

/** The Klaviyo metric name of each event Reviews pushes. */
export const KLAVIYO_METRICS = {
  "review.submitted": "Submitted Product Review",
  "review.published": "Published Product Review",
  "question.submitted": "Submitted Product Question",
} as const;
export type KlaviyoMetricEvent = keyof typeof KLAVIYO_METRICS;

export const MAX_INTEGRATION_CREDENTIAL_LENGTH = 4096;
const MAX_URL_LENGTH = 2048;
const SUBDOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface KlaviyoSettings {
  /** Upsert the reviewer's custom buyer attributes onto their Klaviyo profile. */
  readonly syncProfileAttributes: boolean;
}
/** What every helpdesk connector shares: when it opens a ticket. */
export interface HelpdeskRouting {
  readonly triggerOn: HelpdeskTrigger;
  /**
   * More triggers on top of `triggerOn`: a ticket opens when any trigger of the union matches.
   * Stored deduplicated in `HELPDESK_TRIGGERS` order.
   */
  readonly triggers?: readonly HelpdeskTrigger[];
  /** The top rating of `low_rating_published`. Absent means `LOW_RATING_MAX`. */
  readonly lowRatingMax?: LowRatingMax;
}
export interface ArchwayHelpdeskSettings extends HelpdeskRouting {
  readonly endpointUrl: string;
}
export interface GorgiasSettings extends HelpdeskRouting {
  /** The `acme` of `https://acme.gorgias.com`. */
  readonly account: string;
  readonly apiUserEmail: string;
}
export interface ZendeskSettings extends HelpdeskRouting {
  /** The `acme` of `https://acme.zendesk.com`. */
  readonly subdomain: string;
  readonly apiUserEmail: string;
}
export interface LoyaltySettings {
  readonly provider: LoyaltyProvider;
  /**
   * The signed-webhook endpoint. Null only for a provider in `NATIVE_LOYALTY_PROVIDERS`, whose
   * native credential envelope sends awards to the provider's own API.
   */
  readonly endpointUrl: string | null;
}

export interface IntegrationSettingsByKind {
  readonly klaviyo: KlaviyoSettings;
  readonly archway_helpdesk: ArchwayHelpdeskSettings;
  readonly gorgias: GorgiasSettings;
  readonly zendesk: ZendeskSettings;
  readonly loyalty: LoyaltySettings;
}
export type IntegrationSettings = IntegrationSettingsByKind[IntegrationKind];

/** A connector's shape without its credential: what the plan, the API and config share. */
export type IntegrationConnectorConfig = {
  readonly [K in IntegrationKind]: {
    readonly kind: K;
    readonly enabled: boolean;
    readonly settings: IntegrationSettingsByKind[K];
  };
}[IntegrationKind];

/**
 * Config v1 (snake_case) key of each settings field. One table drives both directions, so the
 * API, the database and `archway.reviews.config.v1` can never disagree on a field.
 */
const HELPDESK_ROUTING_V1_KEYS = {
  triggerOn: "trigger_on",
  triggers: "triggers",
  lowRatingMax: "low_rating_max",
} as const;
export const INTEGRATION_SETTINGS_V1_KEYS = {
  klaviyo: { syncProfileAttributes: "sync_profile_attributes" },
  archway_helpdesk: { ...HELPDESK_ROUTING_V1_KEYS, endpointUrl: "endpoint_url" },
  gorgias: { ...HELPDESK_ROUTING_V1_KEYS, account: "account", apiUserEmail: "api_user_email" },
  zendesk: { ...HELPDESK_ROUTING_V1_KEYS, subdomain: "subdomain", apiUserEmail: "api_user_email" },
  loyalty: { provider: "provider", endpointUrl: "endpoint_url" },
} as const satisfies {
  readonly [K in IntegrationKind]: {
    readonly [F in keyof Required<IntegrationSettingsByKind[K]>]: string;
  };
};

/**
 * Config v1 settings keys a connector may leave out. `endpoint_url` is optional only for a
 * loyalty provider with a native API; `parseIntegrationSettings` enforces that.
 */
export const OPTIONAL_INTEGRATION_SETTINGS_V1: Readonly<
  Record<IntegrationKind, readonly string[]>
> = {
  klaviyo: [],
  archway_helpdesk: ["triggers", "low_rating_max"],
  gorgias: ["triggers", "low_rating_max"],
  zendesk: ["triggers", "low_rating_max"],
  loyalty: ["endpoint_url"],
};

/** Loyalty providers with a native award API, so a connector may run without a webhook URL. */
export const NATIVE_API_LOYALTY_PROVIDERS = [
  "smile",
  "loyaltylion",
] as const satisfies readonly LoyaltyProvider[];
export type NativeApiLoyaltyProvider = (typeof NATIVE_API_LOYALTY_PROVIDERS)[number];

export function hasNativeLoyaltyApi(
  provider: LoyaltyProvider,
): provider is NativeApiLoyaltyProvider {
  return (NATIVE_API_LOYALTY_PROVIDERS as readonly string[]).includes(provider);
}

/** A sealed credential that starts with this holds JSON native API credentials, not a signing secret. */
export const NATIVE_CREDENTIAL_PREFIX = "archway-native:v1:";

/** The credential fields each native API needs before it can award points. */
const NATIVE_LOYALTY_CREDENTIAL_FIELDS: Readonly<
  Record<NativeApiLoyaltyProvider, readonly string[]>
> = {
  smile: ["apiKey"],
  loyaltylion: ["token", "secret"],
};

export type NativeLoyaltyCredential =
  | { readonly kind: "webhook" }
  | { readonly kind: "invalid" }
  | { readonly kind: "native"; readonly fields: Readonly<Record<string, string>> };

const SAFE_NATIVE_CREDENTIAL_VALUE = /^[\x21-\x7e]{1,512}$/;

/** A native envelope's fields, `invalid` for a malformed one, else a webhook signing secret. */
export function parseNativeLoyaltyCredential(raw: string): NativeLoyaltyCredential {
  if (!raw.startsWith(NATIVE_CREDENTIAL_PREFIX)) return { kind: "webhook" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(NATIVE_CREDENTIAL_PREFIX.length));
  } catch {
    return { kind: "invalid" };
  }
  if (!isRecord(parsed) || Array.isArray(parsed)) return { kind: "invalid" };
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string" || !SAFE_NATIVE_CREDENTIAL_VALUE.test(value)) {
      return { kind: "invalid" };
    }
    fields[key] = value;
  }
  return { kind: "native", fields };
}

export type LoyaltyDeliveryReadiness =
  | {
      readonly ready: true;
      readonly mode: "native";
      readonly provider: NativeApiLoyaltyProvider;
      readonly fields: Readonly<Record<string, string>>;
    }
  | {
      readonly ready: true;
      readonly mode: "webhook";
      readonly endpointUrl: string;
      readonly signingSecret: string;
    }
  | {
      readonly ready: false;
      readonly reason:
        | "credential_missing"
        | "credential_invalid"
        | "native_credential_invalid"
        | "endpoint_missing";
    };

/**
 * Whether a loyalty connector with `settings` and `rawCredential` can send an award. A native
 * envelope goes to the provider's own API and needs every field that API takes; any other
 * credential signs a webhook and needs an endpoint. Saving, offering, awarding and delivering
 * points all ask this, so none of them promises an award the others cannot send.
 */
export function assessLoyaltyDeliveryReadiness(
  settings: LoyaltySettings,
  rawCredential: string | null,
): LoyaltyDeliveryReadiness {
  if (rawCredential === null || rawCredential === "") {
    return { ready: false, reason: "credential_missing" };
  }
  const credential = parseNativeLoyaltyCredential(rawCredential);
  if (credential.kind === "invalid") return { ready: false, reason: "credential_invalid" };
  if (credential.kind === "native") {
    const { provider } = settings;
    if (
      !hasNativeLoyaltyApi(provider) ||
      !NATIVE_LOYALTY_CREDENTIAL_FIELDS[provider].every((field) => credential.fields[field])
    ) {
      return { ready: false, reason: "native_credential_invalid" };
    }
    return { ready: true, mode: "native", provider, fields: credential.fields };
  }
  // A row written outside `parseIntegrationSettings` may lack the key, so test for any value.
  if (!settings.endpointUrl) return { ready: false, reason: "endpoint_missing" };
  return {
    ready: true,
    mode: "webhook",
    endpointUrl: settings.endpointUrl,
    signingSecret: rawCredential,
  };
}

/** What the credential of each kind is, for messages and the Studio form. */
export const INTEGRATION_CREDENTIAL_LABELS: Readonly<Record<IntegrationKind, string>> = {
  klaviyo: "Klaviyo private API key",
  archway_helpdesk: "Archway Helpdesk signing secret",
  gorgias: "Gorgias API key",
  zendesk: "Zendesk API token",
  loyalty: "Loyalty webhook signing secret",
};

export function isIntegrationKind(value: unknown): value is IntegrationKind {
  return typeof value === "string" && (INTEGRATION_KINDS as readonly string[]).includes(value);
}

export function isHelpdeskKind(kind: IntegrationKind): kind is HelpdeskKind {
  return (HELPDESK_KINDS as readonly string[]).includes(kind);
}

function invalid(field: string): never {
  throw new ReviewError("invalid_command", { field });
}

function oneOf<T extends string>(values: readonly T[], value: unknown, field: string): T {
  if (typeof value !== "string" || !(values as readonly string[]).includes(value)) invalid(field);
  return value as T;
}

/**
 * A public https endpoint with no query string or fragment. Requests to it are signed, so it
 * needs no token in the URL, and the stored URL is shown in Studio and exported as config.
 */
function httpsUrl(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length > MAX_URL_LENGTH || value.trim() !== value) {
    invalid(field);
  }
  if (value.includes("?") || value.includes("#")) invalid(field);
  const checked = validateHttpsMediaUrl(value);
  if (!checked.ok || checked.url.hash || checked.url.search) invalid(field);
  return checked.url.href;
}

function subdomain(value: unknown, field: string): string {
  if (typeof value !== "string") invalid(field);
  const lowered = value.toLowerCase();
  if (!SUBDOMAIN_PATTERN.test(lowered)) invalid(field);
  return lowered;
}

function apiUserEmail(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length > 254 || !isSingleEmailAddress(value)) {
    invalid(field);
  }
  return value.trim();
}

function helpdeskRouting(raw: Record<string, unknown>): HelpdeskRouting {
  const triggerOn = oneOf(HELPDESK_TRIGGERS, raw.triggerOn, "settings.triggerOn");
  let triggers: HelpdeskTrigger[] | undefined;
  if (raw.triggers !== undefined) {
    if (!Array.isArray(raw.triggers) || raw.triggers.length === 0) invalid("settings.triggers");
    const picked = new Set(
      raw.triggers.map((value) => oneOf(HELPDESK_TRIGGERS, value, "settings.triggers")),
    );
    triggers = HELPDESK_TRIGGERS.filter((trigger) => picked.has(trigger));
  }
  let lowRatingMax: LowRatingMax | undefined;
  if (raw.lowRatingMax !== undefined) {
    lowRatingMax = LOW_RATING_MAX_CHOICES.find((choice) => choice === raw.lowRatingMax);
    if (lowRatingMax === undefined) invalid("settings.lowRatingMax");
  }
  return {
    triggerOn,
    ...(triggers ? { triggers } : {}),
    ...(lowRatingMax !== undefined ? { lowRatingMax } : {}),
  };
}

/** Every trigger a helpdesk connector answers to: `triggerOn` and `triggers` together. */
export function helpdeskTriggerSet(settings: HelpdeskRouting): ReadonlySet<HelpdeskTrigger> {
  return new Set([settings.triggerOn, ...(settings.triggers ?? [])]);
}

/**
 * Parses camelCase settings for `kind`. Unknown keys are refused, so a typo never silently
 * turns a field off. Throws `invalid_command` with the offending `field`.
 */
export function parseIntegrationSettings<K extends IntegrationKind>(
  kind: K,
  raw: unknown,
): IntegrationSettingsByKind[K] {
  if (!isRecord(raw)) invalid("settings");
  const allowed = new Set<string>(Object.keys(INTEGRATION_SETTINGS_V1_KEYS[kind]));
  for (const key of Object.keys(raw)) if (!allowed.has(key)) invalid(`settings.${key}`);
  const parsed = parseByKind(kind, raw);
  return parsed as IntegrationSettingsByKind[K];
}

function parseByKind(kind: IntegrationKind, raw: Record<string, unknown>): IntegrationSettings {
  switch (kind) {
    case "klaviyo": {
      if (typeof raw.syncProfileAttributes !== "boolean") {
        invalid("settings.syncProfileAttributes");
      }
      return { syncProfileAttributes: raw.syncProfileAttributes };
    }
    case "archway_helpdesk":
      return {
        ...helpdeskRouting(raw),
        endpointUrl: httpsUrl(raw.endpointUrl, "settings.endpointUrl"),
      };
    case "gorgias":
      return {
        ...helpdeskRouting(raw),
        account: subdomain(raw.account, "settings.account"),
        apiUserEmail: apiUserEmail(raw.apiUserEmail, "settings.apiUserEmail"),
      };
    case "zendesk":
      return {
        ...helpdeskRouting(raw),
        subdomain: subdomain(raw.subdomain, "settings.subdomain"),
        apiUserEmail: apiUserEmail(raw.apiUserEmail, "settings.apiUserEmail"),
      };
    case "loyalty": {
      const provider = oneOf(LOYALTY_PROVIDERS, raw.provider, "settings.provider");
      const nativeOnly =
        (raw.endpointUrl == null || raw.endpointUrl === "") && hasNativeLoyaltyApi(provider);
      return {
        provider,
        endpointUrl: nativeOnly ? null : httpsUrl(raw.endpointUrl, "settings.endpointUrl"),
      };
    }
  }
}

/** A credential is a single printable header-safe line. Never logged, never returned. */
export function isAcceptableIntegrationCredential(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MAX_INTEGRATION_CREDENTIAL_LENGTH) return false;
  if (value.trim() !== value) return false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

/** camelCase settings to their config v1 (snake_case) form. */
export function integrationSettingsToV1(
  kind: IntegrationKind,
  settings: IntegrationSettings,
): Record<string, unknown> {
  const keys: Readonly<Record<string, string>> = INTEGRATION_SETTINGS_V1_KEYS[kind];
  const values = settings as unknown as Readonly<Record<string, unknown>>;
  return Object.fromEntries(
    Object.entries(keys).flatMap(([camel, snake]) =>
      values[camel] === undefined ? [] : [[snake, values[camel]]],
    ),
  );
}

/**
 * Config v1 (snake_case) settings back to camelCase. Only the snake_case keys of
 * `INTEGRATION_SETTINGS_V1_KEYS[kind]` are accepted: any other key, a camelCase one included,
 * throws `invalid_command` with `settings.<key>`, so a camelCase or mixed object never passes.
 */
export function integrationSettingsFromV1(
  kind: IntegrationKind,
  raw: unknown,
): Record<string, unknown> | unknown {
  if (!isRecord(raw)) return raw;
  const keys: Readonly<Record<string, string>> = INTEGRATION_SETTINGS_V1_KEYS[kind];
  const camelOf = new Map(Object.entries(keys).map(([camel, snake]) => [snake, camel]));
  const settings: Record<string, unknown> = {};
  for (const [snake, value] of Object.entries(raw)) {
    const camel = camelOf.get(snake);
    if (camel === undefined) invalid(`settings.${snake}`);
    settings[camel] = value;
  }
  return settings;
}

// ---------------------------------------------------------------------------------------------
// Event routing
// ---------------------------------------------------------------------------------------------

/** The post-commit review and question events the integrations hear. */
export type IntegrationEvent =
  | {
      readonly kind: "review.submitted";
      readonly reviewId: string;
      readonly productId: string | null;
      readonly verifiedBuyer: boolean;
      readonly incentiveDisclosed: boolean;
    }
  | {
      readonly kind: "review.published";
      readonly reviewId: string;
      readonly decisionId: string;
      readonly productId: string | null;
      readonly verifiedBuyer: boolean;
      readonly incentiveDisclosed: boolean;
      readonly hasMedia: boolean;
      /**
       * The rating of the revision that is now public, read after publication committed. Only
       * the helpdesk `low_rating_published` route reads it, to open a support ticket.
       */
      readonly publishedRating: number | null;
    }
  | {
      readonly kind: "question.submitted";
      readonly questionId: string;
      readonly productId: string;
    };

export interface PlannedIntegrationDelivery {
  readonly connectorId: string;
  readonly connectorKind: IntegrationKind;
  readonly action: IntegrationAction;
  readonly eventId: string;
  /** References, counts and booleans only. Never text, a rating or an address. */
  readonly payload: Readonly<Record<string, string | number | boolean | null>>;
  readonly reviewId: string | null;
  readonly questionId: string | null;
}

export type PlannableConnector = IntegrationConnectorConfig & { readonly id: string };

function helpdeskHears(
  trigger: HelpdeskTrigger,
  event: IntegrationEvent,
  lowRatingMax: LowRatingMax,
): boolean {
  switch (trigger) {
    case "all_published":
      return event.kind === "review.published";
    case "low_rating_published":
      return (
        event.kind === "review.published" &&
        event.publishedRating !== null &&
        event.publishedRating <= lowRatingMax
      );
    case "new_question":
      return event.kind === "question.submitted";
  }
}

function subjectOf(event: IntegrationEvent) {
  return event.kind === "question.submitted"
    ? { reviewId: null, questionId: event.questionId, id: event.questionId }
    : { reviewId: event.reviewId, questionId: null, id: event.reviewId };
}

/**
 * Which deliveries one committed event queues. Pure and total: disabled connectors and the
 * loyalty hook (driven by incentive issuance, never by events) plan nothing.
 */
export function planIntegrationDeliveries(
  event: IntegrationEvent,
  connectors: readonly PlannableConnector[],
): PlannedIntegrationDelivery[] {
  const subject = subjectOf(event);
  const planned: PlannedIntegrationDelivery[] = [];
  for (const connector of connectors) {
    if (!connector.enabled) continue;
    const base = {
      connectorId: connector.id,
      connectorKind: connector.kind,
      reviewId: subject.reviewId,
      questionId: subject.questionId,
    };
    switch (connector.kind) {
      case "klaviyo": {
        planned.push({
          ...base,
          action: "klaviyo.event",
          eventId: `${event.kind}:${subject.id}`,
          payload: klaviyoEventFacts(event),
        });
        if (event.kind === "review.published" && connector.settings.syncProfileAttributes) {
          planned.push({
            ...base,
            action: "klaviyo.profile",
            eventId: `profile:${event.reviewId}`,
            payload: { productId: event.productId },
          });
        }
        break;
      }
      case "archway_helpdesk":
      case "gorgias":
      case "zendesk": {
        const routing: HelpdeskRouting = connector.settings;
        const lowRatingMax = routing.lowRatingMax ?? LOW_RATING_MAX;
        const triggers = [...helpdeskTriggerSet(routing)];
        if (triggers.some((trigger) => helpdeskHears(trigger, event, lowRatingMax))) {
          planned.push({
            ...base,
            action: "helpdesk.ticket",
            eventId: `ticket:${event.kind}:${subject.id}`,
            payload: { event: event.kind, productId: event.productId },
          });
        }
        break;
      }
      case "loyalty":
        break;
    }
  }
  return planned;
}

function klaviyoEventFacts(
  event: IntegrationEvent,
): Readonly<Record<string, string | boolean | null>> {
  const metric = KLAVIYO_METRICS[event.kind];
  switch (event.kind) {
    case "review.submitted":
      return {
        metric,
        productId: event.productId,
        verifiedBuyer: event.verifiedBuyer,
        incentiveDisclosed: event.incentiveDisclosed,
      };
    case "review.published":
      return {
        metric,
        productId: event.productId,
        verifiedBuyer: event.verifiedBuyer,
        incentiveDisclosed: event.incentiveDisclosed,
        hasMedia: event.hasMedia,
      };
    case "question.submitted":
      return { metric, productId: event.productId };
  }
}

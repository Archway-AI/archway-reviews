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

/** A published review at or below this rating counts for `low_rating_published`. */
export const LOW_RATING_MAX = 2;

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
export interface ArchwayHelpdeskSettings {
  readonly triggerOn: HelpdeskTrigger;
  readonly endpointUrl: string;
}
export interface GorgiasSettings {
  readonly triggerOn: HelpdeskTrigger;
  /** The `acme` of `https://acme.gorgias.com`. */
  readonly account: string;
  readonly apiUserEmail: string;
}
export interface ZendeskSettings {
  readonly triggerOn: HelpdeskTrigger;
  /** The `acme` of `https://acme.zendesk.com`. */
  readonly subdomain: string;
  readonly apiUserEmail: string;
}
export interface LoyaltySettings {
  readonly provider: LoyaltyProvider;
  readonly endpointUrl: string;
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
export const INTEGRATION_SETTINGS_V1_KEYS = {
  klaviyo: { syncProfileAttributes: "sync_profile_attributes" },
  archway_helpdesk: { triggerOn: "trigger_on", endpointUrl: "endpoint_url" },
  gorgias: { triggerOn: "trigger_on", account: "account", apiUserEmail: "api_user_email" },
  zendesk: { triggerOn: "trigger_on", subdomain: "subdomain", apiUserEmail: "api_user_email" },
  loyalty: { provider: "provider", endpointUrl: "endpoint_url" },
} as const satisfies {
  readonly [K in IntegrationKind]: { readonly [F in keyof IntegrationSettingsByKind[K]]: string };
};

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

/**
 * Parses camelCase settings for `kind`. Unknown keys are refused, so a typo never silently
 * turns a field off. Throws `invalid_command` with the offending `field`.
 */
export function parseIntegrationSettings<K extends IntegrationKind>(
  kind: K,
  raw: unknown,
): IntegrationSettingsByKind[K] {
  if (!isRecord(raw)) invalid("settings");
  const allowed = new Set(Object.keys(INTEGRATION_SETTINGS_V1_KEYS[kind]));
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
        triggerOn: oneOf(HELPDESK_TRIGGERS, raw.triggerOn, "settings.triggerOn"),
        endpointUrl: httpsUrl(raw.endpointUrl, "settings.endpointUrl"),
      };
    case "gorgias":
      return {
        triggerOn: oneOf(HELPDESK_TRIGGERS, raw.triggerOn, "settings.triggerOn"),
        account: subdomain(raw.account, "settings.account"),
        apiUserEmail: apiUserEmail(raw.apiUserEmail, "settings.apiUserEmail"),
      };
    case "zendesk":
      return {
        triggerOn: oneOf(HELPDESK_TRIGGERS, raw.triggerOn, "settings.triggerOn"),
        subdomain: subdomain(raw.subdomain, "settings.subdomain"),
        apiUserEmail: apiUserEmail(raw.apiUserEmail, "settings.apiUserEmail"),
      };
    case "loyalty":
      return {
        provider: oneOf(LOYALTY_PROVIDERS, raw.provider, "settings.provider"),
        endpointUrl: httpsUrl(raw.endpointUrl, "settings.endpointUrl"),
      };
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
  return Object.fromEntries(Object.entries(keys).map(([camel, snake]) => [snake, values[camel]]));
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

function helpdeskHears(trigger: HelpdeskTrigger, event: IntegrationEvent): boolean {
  switch (trigger) {
    case "all_published":
      return event.kind === "review.published";
    case "low_rating_published":
      return (
        event.kind === "review.published" &&
        event.publishedRating !== null &&
        event.publishedRating <= LOW_RATING_MAX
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
      case "zendesk":
        if (helpdeskHears(connector.settings.triggerOn, event)) {
          planned.push({
            ...base,
            action: "helpdesk.ticket",
            eventId: `ticket:${event.kind}:${subject.id}`,
            payload: { event: event.kind, productId: event.productId },
          });
        }
        break;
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

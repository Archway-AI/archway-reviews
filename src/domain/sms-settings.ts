/**
 * SMS review requests. Pure and browser-safe. No secret lives here: provider credentials come from
 * environment variables or the tenant's sealed credential row. The opt-out line is added by
 * `renderSmsRequestText` and is never editable.
 *
 * FTC 16 CFR 465: copy never asks for or rewards a particular rating. The quiet window keeps the
 * TCPA floor of no texts from 21:00 through 08:00 local time.
 */
import {
  STANDARD_VETTED_SOLICITATION_PRESET,
  VETTED_SOLICITATION_LOCALES,
  VETTED_SOLICITATION_PRESET_IDS,
  VETTED_SOLICITATION_TEMPLATES,
  isVettedSolicitationLocale,
} from "./email-template.ts";
import {
  isCatalogIncentiveDisclosure,
  isRatingGatedCopy,
  joinDisclosureBlock,
  joinVisibleFieldPair,
  normalizeIncentiveDisclosureForReward,
  renderFallbackIncentiveDisclosure,
  type IncentiveDisclosureFacts,
} from "./incentive-disclosure.ts";
import { DEFAULT_LOCALE, type Locale } from "./locales.ts";

export const SMS_PROVIDERS = ["capture", "twilio", "campaigns", "shadow_sink"] as const;

export interface SmsRequestSettings {
  readonly enabled: boolean;
  readonly provider: (typeof SMS_PROVIDERS)[number];
  /** E.164, or null. */
  readonly senderNumber: string | null;
  /** "HH:MM", 24 hour. */
  readonly quietHoursStart: string;
  /** "HH:MM", 24 hour. */
  readonly quietHoursEnd: string;
  /** IANA zone, for example "America/New_York" or "UTC". */
  readonly timeZone: string;
  readonly messageTemplate: string;
}

export const DEFAULT_SMS_SETTINGS: SmsRequestSettings = {
  enabled: false,
  provider: "capture",
  senderNumber: null,
  quietHoursStart: "21:00",
  quietHoursEnd: "09:00",
  timeZone: "UTC",
  messageTemplate: "{{storeName}}: how was your recent order? Share your honest review: {{link}}",
};

export const SMS_SETTINGS_KEYS: readonly (keyof SmsRequestSettings)[] = [
  "enabled",
  "provider",
  "senderNumber",
  "quietHoursStart",
  "quietHoursEnd",
  "timeZone",
  "messageTemplate",
];

/**
 * Settings beyond `SmsRequestSettings`, which Studio maps key for key. Config v1 carries them as
 * well. Each is optional when stored, so older rows parse to the same object.
 */
export interface StoredSmsSettings extends SmsRequestSettings {
  /** Whole hours a first text waits after the order's first email. Absent means 0. */
  readonly smsDelayHoursAfterEmail?: number;
}

export interface ResolvedSmsSettings extends SmsRequestSettings {
  readonly smsDelayHoursAfterEmail: number;
}

export const SMS_DELAY_HOURS_MAX = 168;
const STORED_SMS_SETTINGS_KEYS: readonly (keyof StoredSmsSettings)[] = [
  ...SMS_SETTINGS_KEYS,
  "smsDelayHoursAfterEmail",
];

export const SMS_PLACEHOLDERS = ["storeName", "link"] as const;
export const SMS_OPT_OUT_LINE = "Reply STOP to opt out.";
export const SMS_TEMPLATE_MAX = 320;
export const SMS_TIME_ZONE_MAX = 64;

const PLACEHOLDER = /\{\{\s*([A-Za-z]+)\s*\}\}/g;
const E164 = /^\+[1-9]\d{6,14}$/;
const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;

export type SmsCopyProblem =
  "length" | "control" | "markup" | "placeholder" | "missing_link" | "rating_gated";

export function smsCopyProblem(text: string): SmsCopyProblem | null {
  if (text.trim().length < 1 || text.trim().length > SMS_TEMPLATE_MAX) return "length";
  if (/\p{Cc}/u.test(text)) return "control";
  if (/<\/?[a-z!]/i.test(text)) return "markup";
  let hasLink = false;
  for (const match of text.matchAll(PLACEHOLDER)) {
    const name = match[1]!;
    if (!(SMS_PLACEHOLDERS as readonly string[]).includes(name)) return "placeholder";
    if (name === "link") hasLink = true;
  }
  if (!hasLink) return "missing_link";
  if (isRatingGatedCopy(text)) return "rating_gated";
  return null;
}

export const SMS_COPY_PROBLEM_MESSAGES: Readonly<Record<SmsCopyProblem, string>> = {
  length: `is empty or longer than ${SMS_TEMPLATE_MAX} characters`,
  control: "contains control characters",
  markup: "must be plain text without HTML",
  placeholder: "may use only {{storeName}} and {{link}}",
  missing_link: "must include {{link}}",
  rating_gated: "must invite honest reviews and never ask for or reward a particular rating",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function minutes(clock: string): number | null {
  const m = CLOCK.exec(clock);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/**
 * The quiet window must start between 18:00 and 21:00 so it covers 21:00 onward. With the end
 * range below it lasts at most 16 hours, so every zone allows at least 8 hours a day and the six
 * hours between US zones always leave a time allowed in all of them.
 */
function isValidQuietStart(value: unknown): value is string {
  const at = typeof value === "string" ? minutes(value) : null;
  return at !== null && at >= 18 * 60 && at <= 21 * 60;
}

/** The quiet window must end between 08:00 and 10:00 so it covers up to 08:00. */
function isValidQuietEnd(value: unknown): value is string {
  const at = typeof value === "string" ? minutes(value) : null;
  return at !== null && at >= 8 * 60 && at <= 10 * 60;
}

function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > SMS_TIME_ZONE_MAX) {
    return false;
  }
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone !== "";
  } catch {
    return false;
  }
}

function isSenderNumber(value: unknown): value is string {
  return typeof value === "string" && E164.test(value);
}

function isDelayHours(value: unknown): value is number {
  return (
    Number.isInteger(value) && (value as number) >= 0 && (value as number) <= SMS_DELAY_HOURS_MAX
  );
}

function isProvider(value: unknown): value is SmsRequestSettings["provider"] {
  return (SMS_PROVIDERS as readonly unknown[]).includes(value);
}

/**
 * Strict parse for the profile and config boundaries. `undefined` keeps `base`, `null` clears the
 * settings (SMS then stays off with the defaults), and a partial object merges onto `base`.
 */
export function parseSmsSettings(
  raw: unknown,
  base: StoredSmsSettings | undefined,
  label: string,
  issues: string[],
): StoredSmsSettings | undefined {
  if (raw === undefined) return base;
  if (raw === null) return undefined;
  if (!isRecord(raw)) {
    issues.push(`${label} must be an object or null`);
    return base;
  }
  for (const key of Object.keys(raw)) {
    if (!(STORED_SMS_SETTINGS_KEYS as readonly string[]).includes(key)) {
      issues.push(`${label}.unknown key: ${key}`);
    }
  }
  const from: StoredSmsSettings = base ?? DEFAULT_SMS_SETTINGS;
  const pick = (key: keyof StoredSmsSettings): unknown =>
    raw[key] === undefined ? from[key] : raw[key];

  let enabled = from.enabled;
  const rawEnabled = pick("enabled");
  if (typeof rawEnabled === "boolean") enabled = rawEnabled;
  else issues.push(`${label}.enabled must be boolean`);

  let provider = from.provider;
  const rawProvider = pick("provider");
  if (isProvider(rawProvider)) provider = rawProvider;
  else issues.push(`${label}.provider must be one of: ${SMS_PROVIDERS.join(", ")}`);

  let senderNumber = from.senderNumber;
  const rawSender = pick("senderNumber");
  if (rawSender === null) senderNumber = null;
  else if (isSenderNumber(rawSender)) senderNumber = rawSender;
  else issues.push(`${label}.senderNumber must be null or an E.164 number such as +15551234567`);

  let quietHoursStart = from.quietHoursStart;
  const rawStart = pick("quietHoursStart");
  if (isValidQuietStart(rawStart)) quietHoursStart = rawStart;
  else {
    issues.push(
      `${label}.quietHoursStart must be HH:MM from 18:00 to 21:00 so quiet hours cover 21:00 through 08:00 and last at most 16 hours`,
    );
  }

  let quietHoursEnd = from.quietHoursEnd;
  const rawEnd = pick("quietHoursEnd");
  if (isValidQuietEnd(rawEnd)) quietHoursEnd = rawEnd;
  else {
    issues.push(
      `${label}.quietHoursEnd must be HH:MM from 08:00 to 10:00 so quiet hours cover 21:00 through 08:00 and last at most 16 hours`,
    );
  }

  let timeZone = from.timeZone;
  const rawZone = pick("timeZone");
  if (isTimeZone(rawZone)) timeZone = rawZone;
  else
    issues.push(
      `${label}.timeZone must be an IANA time zone of at most ${SMS_TIME_ZONE_MAX} characters`,
    );

  let messageTemplate = from.messageTemplate;
  const rawTemplate = pick("messageTemplate");
  if (typeof rawTemplate !== "string") {
    issues.push(`${label}.messageTemplate must be a string`);
  } else {
    const problem = smsCopyProblem(rawTemplate);
    if (problem) issues.push(`${label}.messageTemplate ${SMS_COPY_PROBLEM_MESSAGES[problem]}`);
    messageTemplate = rawTemplate.trim();
  }

  let smsDelayHoursAfterEmail = from.smsDelayHoursAfterEmail;
  const rawDelay = pick("smsDelayHoursAfterEmail");
  if (rawDelay === undefined || isDelayHours(rawDelay)) smsDelayHoursAfterEmail = rawDelay;
  else {
    issues.push(
      `${label}.smsDelayHoursAfterEmail must be a whole number of hours from 0 to ${SMS_DELAY_HOURS_MAX}`,
    );
  }

  if (enabled && provider === "twilio" && senderNumber === null) {
    issues.push(`${label}.senderNumber is required when SMS is enabled with the twilio provider`);
  }

  return {
    enabled,
    provider,
    senderNumber,
    quietHoursStart,
    quietHoursEnd,
    timeZone,
    messageTemplate,
    ...(smsDelayHoursAfterEmail === undefined ? {} : { smsDelayHoursAfterEmail }),
  };
}

/**
 * Lenient read for stored JSON that skipped the strict parse: each invalid or missing field falls
 * back to its default. A settings object that would send from Twilio without a sender is disabled.
 */
export function resolveSmsSettings(raw: unknown): ResolvedSmsSettings {
  if (!isRecord(raw)) return { ...DEFAULT_SMS_SETTINGS, smsDelayHoursAfterEmail: 0 };
  const d = DEFAULT_SMS_SETTINGS;
  const provider = isProvider(raw.provider) ? raw.provider : d.provider;
  const senderNumber = isSenderNumber(raw.senderNumber) ? raw.senderNumber : null;
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : d.enabled;
  return {
    enabled: enabled && !(provider === "twilio" && senderNumber === null),
    provider,
    senderNumber,
    quietHoursStart: isValidQuietStart(raw.quietHoursStart)
      ? raw.quietHoursStart
      : d.quietHoursStart,
    quietHoursEnd: isValidQuietEnd(raw.quietHoursEnd) ? raw.quietHoursEnd : d.quietHoursEnd,
    timeZone: isTimeZone(raw.timeZone) ? raw.timeZone : d.timeZone,
    messageTemplate:
      typeof raw.messageTemplate === "string" && smsCopyProblem(raw.messageTemplate) === null
        ? raw.messageTemplate.trim()
        : d.messageTemplate,
    smsDelayHoursAfterEmail: isDelayHours(raw.smsDelayHoursAfterEmail)
      ? raw.smsDelayHoursAfterEmail
      : 0,
  };
}

function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\s]+/gu, " ").trim();
}

function fillSmsPlaceholders(tpl: string, vars: Readonly<Record<string, string>>): string {
  return tpl.replace(PLACEHOLDER, (whole, name: string) =>
    Object.hasOwn(vars, name) ? vars[name]! : whole,
  );
}

/**
 * Canonical customer-visible SMS copy check after placeholder substitution, covering the rendered
 * message body, optional store name, and optional appended incentive disclosure.
 */
export function assembledSmsCopyIsRatingGated(
  messageTemplate: string | null | undefined,
  storeName?: string | null,
  incentiveDisclosure?: string | null,
): boolean {
  const cleanStore = oneLine(storeName ?? "");
  const cleanDisclosure = oneLine(incentiveDisclosure ?? "");
  const cleanTemplate = messageTemplate?.trim() || "";
  const rendered = cleanTemplate
    ? fillSmsPlaceholders(cleanTemplate, {
        storeName: cleanStore || "our store",
        link: "https://reviews.example/v1/collect/t",
      })
    : "";
  const hasStoreInRendered = Boolean(
    cleanStore && (/\{\{\s*storeName\s*\}\}/.test(cleanTemplate) || rendered.includes(cleanStore)),
  );
  const storeAndBody =
    cleanStore && rendered && !hasStoreInRendered ? joinVisibleFieldPair(cleanStore, rendered) : "";
  const bodyAndDisclosure =
    rendered && cleanDisclosure ? joinDisclosureBlock(rendered, cleanDisclosure) : "";
  const storeBodyAndDisclosure =
    storeAndBody && cleanDisclosure ? joinDisclosureBlock(storeAndBody, cleanDisclosure) : "";
  const candidates = [
    rendered,
    cleanDisclosure,
    bodyAndDisclosure,
    storeAndBody,
    storeBodyAndDisclosure,
  ].filter(Boolean);
  return candidates.some((candidate) => isRatingGatedCopy(candidate));
}

export interface RenderSmsRequestInput {
  readonly template: string;
  readonly storeName: string;
  readonly link: string;
  /** The offered incentive program's FTC disclosure, the same text the email shows. */
  readonly incentiveDisclosure?: string | null;
  /** Optional reward type so any fallback disclosure matches the offered reward accurately. */
  readonly incentiveRewardType?: string | null;
  /**
   * The offered program's reward facts. When present they normalize the disclosure and shape any
   * fallback, so the reward value and the photo or video requirement survive it.
   */
  readonly incentiveFacts?: IncentiveDisclosureFacts | null;
  /** The store's language. With a reward, copy outside the vetted catalog is replaced in it. */
  readonly locale?: Locale | null;
}

let vettedSmsTemplates: ReadonlySet<string> | undefined;

/** The default SMS body or a vetted catalog preset in any language, compared trimmed. */
export function isVettedSmsTemplate(messageTemplate: string): boolean {
  vettedSmsTemplates ??= new Set([
    DEFAULT_SMS_SETTINGS.messageTemplate,
    ...VETTED_SOLICITATION_LOCALES.flatMap((locale) =>
      VETTED_SOLICITATION_PRESET_IDS.map(
        (presetId) => VETTED_SOLICITATION_TEMPLATES[locale][presetId].smsTemplate,
      ),
    ),
  ]);
  return vettedSmsTemplates.has(messageTemplate.trim());
}

/**
 * The SMS body a review request renders with. Without a reward the merchant's body stands (the
 * solicitation guard still screens it). With a reward, a vetted body is kept and any other is
 * replaced with the standard vetted preset for `locale`, or the default body for English and
 * locales outside the catalog, so no merchant prose reaches a buyer next to a reward.
 */
export function authoritativeSmsTemplateForOffer(
  messageTemplate: string,
  locale: string | null | undefined,
  hasIncentive: boolean,
): string {
  if (!hasIncentive || isVettedSmsTemplate(messageTemplate)) return messageTemplate;
  return isVettedSolicitationLocale(locale) && locale !== DEFAULT_LOCALE
    ? VETTED_SOLICITATION_TEMPLATES[locale][STANDARD_VETTED_SOLICITATION_PRESET].smsTemplate
    : DEFAULT_SMS_SETTINGS.messageTemplate;
}

/**
 * Fills `{{storeName}}` and `{{link}}`, then appends the incentive disclosure as its own block
 * (after a blank line) when a reward is offered, and the opt-out line. Neither comes from the
 * template, and with a reward the template itself must be vetted
 * (`authoritativeSmsTemplateForOffer`).
 */
export function renderSmsRequestText(input: RenderSmsRequestInput): string {
  const rawStoreName = oneLine(input.storeName);
  let values: Readonly<Record<string, string>> = {
    storeName: rawStoreName && !isRatingGatedCopy(rawStoreName) ? rawStoreName : "our store",
    link: input.link,
  };
  const facts = input.incentiveFacts ?? null;
  const rawDisclosure = oneLine(input.incentiveDisclosure ?? "");
  const offeredTemplate = authoritativeSmsTemplateForOffer(
    input.template,
    input.locale,
    rawDisclosure !== "" || facts !== null,
  );
  const template = isRatingGatedCopy(offeredTemplate)
    ? DEFAULT_SMS_SETTINGS.messageTemplate
    : offeredTemplate;
  let body = fillSmsPlaceholders(template, values);
  if (isRatingGatedCopy(body)) {
    body = fillSmsPlaceholders(DEFAULT_SMS_SETTINGS.messageTemplate, values);
    if (isRatingGatedCopy(body)) {
      body = fillSmsPlaceholders(DEFAULT_SMS_SETTINGS.messageTemplate, {
        storeName: "our store",
        link: input.link,
      });
    }
  }
  let disclosure = rawDisclosure
    ? normalizeIncentiveDisclosureForReward(rawDisclosure, facts ?? input.incentiveRewardType)
    : "";
  const replaceBody = () => {
    body = fillSmsPlaceholders(DEFAULT_SMS_SETTINGS.messageTemplate, values);
  };
  const replaceStore = () => {
    values = { storeName: "our store", link: input.link };
    replaceBody();
  };
  const replaceDisclosure = () => {
    disclosure = renderFallbackIncentiveDisclosure(facts, input.incentiveRewardType);
  };
  // A catalog disclosure states the reward and any media requirement, so a store name that
  // collides with it is replaced first; legacy prose is replaced together with the body.
  const steps = isCatalogIncentiveDisclosure(disclosure)
    ? [replaceBody, replaceStore, replaceDisclosure]
    : [
        () => {
          replaceBody();
          replaceDisclosure();
        },
        replaceStore,
      ];
  for (const step of disclosure ? steps : []) {
    if (!assembledSmsCopyIsRatingGated(body, values.storeName, disclosure)) break;
    step();
  }
  return `${body.trim()}\n${disclosure ? `\n${disclosure}\n` : ""}${SMS_OPT_OUT_LINE}`;
}

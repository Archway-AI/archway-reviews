import { describe, expect, it } from "vitest";
import {
  HELPDESK_FTC_REMINDER as SERVER_FTC_REMINDER,
  HELPDESK_KINDS as SERVER_HELPDESK_KINDS,
  HELPDESK_TRIGGERS as SERVER_HELPDESK_TRIGGERS,
  INTEGRATION_ACTIONS as SERVER_ACTIONS,
  INTEGRATION_CREDENTIAL_LABELS as SERVER_LABELS,
  INTEGRATION_DELIVERY_STATUSES as SERVER_STATUSES,
  INTEGRATION_KINDS as SERVER_KINDS,
  INTEGRATION_SETTINGS_V1_KEYS as SERVER_V1_KEYS,
  LOW_RATING_MAX as SERVER_LOW_RATING_MAX,
  LOW_RATING_MAX_CHOICES as SERVER_LOW_RATING_MAX_CHOICES,
  LOYALTY_PROVIDERS as SERVER_LOYALTY_PROVIDERS,
  NATIVE_API_LOYALTY_PROVIDERS as SERVER_NATIVE_API_LOYALTY_PROVIDERS,
  MAX_INTEGRATION_CREDENTIAL_LENGTH as SERVER_MAX_CREDENTIAL,
  parseIntegrationSettings,
  type IntegrationKind,
} from "../../../src/domain/ecosystem-integrations.ts";
import { isSingleEmailAddress as serverIsSingleEmailAddress } from "../../../src/domain/email.ts";
import {
  HELPDESK_FTC_REMINDER,
  HELPDESK_KINDS,
  HELPDESK_TRIGGERS,
  INTEGRATION_ACTIONS,
  INTEGRATION_CREDENTIAL_LABELS,
  INTEGRATION_DELIVERY_STATUSES,
  INTEGRATION_KINDS,
  INTEGRATION_SETTINGS_V1_KEYS,
  isSingleEmailAddress,
  LOW_RATING_MAX,
  LOW_RATING_MAX_CHOICES,
  LOYALTY_PROVIDERS,
  MAX_INTEGRATION_CREDENTIAL_LENGTH,
  NATIVE_API_LOYALTY_PROVIDERS,
  validateIntegrationSettings,
} from "../src/integrations.ts";

// The browser bundle cannot load src/domain/ecosystem-integrations.ts (it reaches node:crypto),
// so Studio keeps copies. These tests are what keeps the copies honest.
describe("W2-C Studio keeps the integration constants equal to the server", () => {
  it("has the same lists, labels, keys and limits", () => {
    expect([...INTEGRATION_KINDS]).toEqual([...SERVER_KINDS]);
    expect([...HELPDESK_KINDS]).toEqual([...SERVER_HELPDESK_KINDS]);
    expect([...HELPDESK_TRIGGERS]).toEqual([...SERVER_HELPDESK_TRIGGERS]);
    expect([...LOYALTY_PROVIDERS]).toEqual([...SERVER_LOYALTY_PROVIDERS]);
    expect([...INTEGRATION_ACTIONS]).toEqual([...SERVER_ACTIONS]);
    expect([...INTEGRATION_DELIVERY_STATUSES]).toEqual([...SERVER_STATUSES]);
    expect(INTEGRATION_SETTINGS_V1_KEYS).toEqual(SERVER_V1_KEYS);
    expect(INTEGRATION_CREDENTIAL_LABELS).toEqual(SERVER_LABELS);
    expect(HELPDESK_FTC_REMINDER).toBe(SERVER_FTC_REMINDER);
    expect(LOW_RATING_MAX).toBe(SERVER_LOW_RATING_MAX);
    expect([...LOW_RATING_MAX_CHOICES]).toEqual([...SERVER_LOW_RATING_MAX_CHOICES]);
    expect([...NATIVE_API_LOYALTY_PROVIDERS]).toEqual([...SERVER_NATIVE_API_LOYALTY_PROVIDERS]);
    expect(MAX_INTEGRATION_CREDENTIAL_LENGTH).toBe(SERVER_MAX_CREDENTIAL);
  });

  it("agrees with the server on which email addresses are one address", () => {
    for (const email of [
      "support@example.com",
      "a@b.co",
      "a b@example.com",
      "a@b",
      "a@b..c",
      "a@b.c, d@e.f",
      "Name <a@b.co>",
      "",
      "a@@b.co",
    ]) {
      expect(isSingleEmailAddress(email), email).toBe(serverIsSingleEmailAddress(email));
    }
  });
});

const CASES: readonly (readonly [IntegrationKind, Record<string, unknown>])[] = [
  ["klaviyo", { syncProfileAttributes: true }],
  ["klaviyo", { syncProfileAttributes: "yes" }],
  ["archway_helpdesk", { triggerOn: "all_published", endpointUrl: "https://help.example.com/t" }],
  ["archway_helpdesk", { triggerOn: "all_published", endpointUrl: "http://help.example.com/t" }],
  ["archway_helpdesk", { triggerOn: "all_published", endpointUrl: "https://u:p@help.example.com" }],
  ["archway_helpdesk", { triggerOn: "all_published", endpointUrl: "https://127.0.0.1/t" }],
  ["archway_helpdesk", { triggerOn: "all_published", endpointUrl: "https://help.example.com/#x" }],
  [
    "archway_helpdesk",
    { triggerOn: "all_published", endpointUrl: "https://help.example.com/t?token=abc" },
  ],
  ["archway_helpdesk", { triggerOn: "all_published", endpointUrl: "https://help.example.com/t?" }],
  ["archway_helpdesk", { triggerOn: "sometimes", endpointUrl: "https://help.example.com/t" }],
  ["gorgias", { triggerOn: "low_rating_published", account: "acme", apiUserEmail: "a@acme.com" }],
  [
    "gorgias",
    { triggerOn: "low_rating_published", account: "Acme Co", apiUserEmail: "a@acme.com" },
  ],
  ["gorgias", { triggerOn: "low_rating_published", account: "acme", apiUserEmail: "nope" }],
  ["zendesk", { triggerOn: "new_question", subdomain: "acme-help", apiUserEmail: "a@acme.com" }],
  ["zendesk", { triggerOn: "new_question", subdomain: "-acme", apiUserEmail: "a@acme.com" }],
  ["zendesk", { triggerOn: "new_question", subdomain: "", apiUserEmail: "a@acme.com" }],
  ["loyalty", { provider: "smile", endpointUrl: "https://points.example.com/award" }],
  ["loyalty", { provider: "points4u", endpointUrl: "https://points.example.com/award" }],
  ["loyalty", { provider: "custom", endpointUrl: "" }],
  ["loyalty", { provider: "smile", endpointUrl: "https://points.example.com/award?sig=1" }],
  ["loyalty", { provider: "smile", endpointUrl: "" }],
  ["loyalty", { provider: "loyaltylion", endpointUrl: null }],
  ["loyalty", { provider: "loyaltylion" }],
  ["loyalty", { provider: "yotpo_loyalty", endpointUrl: null }],
  [
    "zendesk",
    {
      triggerOn: "new_question",
      triggers: ["low_rating_published"],
      lowRatingMax: 3,
      subdomain: "acme",
      apiUserEmail: "a@acme.com",
    },
  ],
  [
    "gorgias",
    { triggerOn: "new_question", triggers: [], account: "acme", apiUserEmail: "a@acme.com" },
  ],
  [
    "archway_helpdesk",
    {
      triggerOn: "all_published",
      triggers: ["sometimes"],
      endpointUrl: "https://help.example.com/t",
    },
  ],
  [
    "archway_helpdesk",
    { triggerOn: "all_published", lowRatingMax: 4, endpointUrl: "https://help.example.com/t" },
  ],
];

describe("W2-C Studio settings validation matches the server", () => {
  it.each(CASES)("%s %j is accepted or refused like parseIntegrationSettings", (kind, raw) => {
    let serverAccepts = true;
    try {
      parseIntegrationSettings(kind, raw);
    } catch {
      serverAccepts = false;
    }
    expect(validateIntegrationSettings(kind, raw).ok).toBe(serverAccepts);
  });

  it("keeps routing set elsewhere and sends no address for a native-only loyalty connector", () => {
    const raw = {
      triggerOn: "new_question",
      triggers: ["new_question", "all_published"],
      lowRatingMax: 3,
      subdomain: "acme",
      apiUserEmail: "a@acme.com",
    };
    const studio = validateIntegrationSettings("zendesk", raw);
    expect(studio).toEqual({ ok: true, settings: parseIntegrationSettings("zendesk", raw) });
    expect(validateIntegrationSettings("loyalty", { provider: "smile", endpointUrl: "" })).toEqual({
      ok: true,
      settings: { provider: "smile", endpointUrl: null },
    });
  });

  it("returns a sentence for each failing field", () => {
    const result = validateIntegrationSettings("gorgias", {
      triggerOn: "all_published",
      account: "Bad Name",
      apiUserEmail: "nope",
    });
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(Object.keys(result.errors).toSorted()).toEqual(["account", "apiUserEmail"]);
  });
});

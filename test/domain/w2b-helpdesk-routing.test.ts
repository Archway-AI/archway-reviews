import { describe, expect, it } from "vitest";
import {
  HELPDESK_KINDS,
  SUBJECT_EMAIL_KINDS,
  helpdeskTriggerSet,
  integrationSettingsToV1,
  parseIntegrationSettings,
  planIntegrationDeliveries,
  type IntegrationEvent,
  type PlannableConnector,
  type ZendeskSettings,
} from "../../src/domain/ecosystem-integrations.ts";
import { ReviewError } from "../../src/domain/errors.ts";

const REVIEW = "11111111-1111-4111-8111-111111111111";
const QUESTION = "22222222-2222-4222-8222-222222222222";
const BASE = { triggerOn: "new_question", subdomain: "acme", apiUserEmail: "agent@acme.test" };

const zendesk = (settings: Record<string, unknown>): PlannableConnector => ({
  id: "c-zendesk",
  kind: "zendesk",
  enabled: true,
  settings: parseIntegrationSettings("zendesk", { ...BASE, ...settings }),
});

const published = (rating: number): IntegrationEvent => ({
  kind: "review.published",
  reviewId: REVIEW,
  decisionId: "d-1",
  productId: "prod-1",
  verifiedBuyer: true,
  incentiveDisclosed: false,
  hasMedia: false,
  publishedRating: rating,
});
const asked: IntegrationEvent = {
  kind: "question.submitted",
  questionId: QUESTION,
  productId: "p",
};

const ticketsFor = (connector: PlannableConnector, event: IntegrationEvent) =>
  planIntegrationDeliveries(event, [connector]).length;

const low = (lowRatingMax?: number) =>
  zendesk({
    triggerOn: "low_rating_published",
    ...(lowRatingMax ? { lowRatingMax } : {}),
  });
const routed = (connector: PlannableConnector) =>
  [1, 2, 3, 4, 5].filter((rating) => ticketsFor(connector, published(rating)) > 0);
function refusedField(raw: Record<string, unknown>): unknown {
  try {
    parseIntegrationSettings("zendesk", { ...BASE, ...raw });
  } catch (error) {
    return error instanceof ReviewError ? (error.detail as { field?: unknown }).field : error;
  }
  return null;
}

describe("W2-B helpdesk routing settings", () => {
  it("parses a stored single-trigger row unchanged", () => {
    const settings = parseIntegrationSettings("zendesk", BASE);
    expect(settings).toEqual(BASE);
    expect(integrationSettingsToV1("zendesk", settings)).toEqual({
      trigger_on: "new_question",
      subdomain: "acme",
      api_user_email: "agent@acme.test",
    });
  });

  it("stores triggers deduplicated in canonical order with a low-rating threshold", () => {
    const settings: ZendeskSettings = parseIntegrationSettings("zendesk", {
      ...BASE,
      triggers: ["new_question", "low_rating_published", "low_rating_published"],
      lowRatingMax: 3,
    });
    expect(settings).toEqual({
      ...BASE,
      triggers: ["low_rating_published", "new_question"],
      lowRatingMax: 3,
    });
    expect([...helpdeskTriggerSet(settings)].toSorted()).toEqual([
      "low_rating_published",
      "new_question",
    ]);
  });

  it("refuses an empty or unknown trigger list and a threshold outside 1 to 3", () => {
    expect(refusedField({ triggers: [] })).toBe("settings.triggers");
    expect(refusedField({ triggers: "new_question" })).toBe("settings.triggers");
    expect(refusedField({ triggers: ["all_reviews"] })).toBe("settings.triggers");
    for (const lowRatingMax of [0, 4, "2", 2.5, null]) {
      expect(refusedField({ lowRatingMax })).toBe("settings.lowRatingMax");
    }
  });

  it("keeps the new fields to helpdesk kinds", () => {
    expect(() =>
      parseIntegrationSettings("klaviyo", {
        syncProfileAttributes: true,
        triggers: ["new_question"],
      }),
    ).toThrow(ReviewError);
  });
});

describe("W2-B helpdesk planning", () => {
  it("opens a ticket when any trigger of triggerOn and triggers matches", () => {
    const connector = zendesk({ triggers: ["low_rating_published"] });
    expect(ticketsFor(connector, asked)).toBe(1);
    expect(ticketsFor(connector, published(2))).toBe(1);
    expect(ticketsFor(connector, published(4))).toBe(0);
  });

  it("plans one ticket when two triggers match the same event", () => {
    const connector = zendesk({ triggerOn: "all_published", triggers: ["low_rating_published"] });
    expect(ticketsFor(connector, published(1))).toBe(1);
  });

  it("keeps the low-rating threshold at 2 by default and honours the configured one", () => {
    expect(routed(low())).toEqual([1, 2]);
    expect(routed(low(1))).toEqual([1]);
    expect(routed(low(3))).toEqual([1, 2, 3]);
  });

  it("names every helpdesk kind and Klaviyo as needing the asker's address", () => {
    expect([...SUBJECT_EMAIL_KINDS].toSorted()).toEqual(["klaviyo", ...HELPDESK_KINDS].toSorted());
  });
});

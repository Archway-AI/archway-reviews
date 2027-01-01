import { describe, expect, it } from "vitest";
import {
  HELPDESK_FTC_REMINDER,
  HELPDESK_TRIGGERS,
  INTEGRATION_KINDS,
  INTEGRATION_SETTINGS_V1_KEYS,
  LOW_RATING_MAX,
  integrationSettingsFromV1,
  integrationSettingsToV1,
  isAcceptableIntegrationCredential,
  parseIntegrationSettings,
  planIntegrationDeliveries,
  type IntegrationEvent,
  type PlannableConnector,
} from "../../src/domain/ecosystem-integrations.ts";
import { ReviewError } from "../../src/domain/errors.ts";

const REVIEW = "11111111-1111-4111-8111-111111111111";
const QUESTION = "22222222-2222-4222-8222-222222222222";

const klaviyo: PlannableConnector = {
  id: "c-klaviyo",
  kind: "klaviyo",
  enabled: true,
  settings: { syncProfileAttributes: true },
};
const helpdesk = (
  kind: "archway_helpdesk" | "gorgias" | "zendesk",
  triggerOn: (typeof HELPDESK_TRIGGERS)[number],
): PlannableConnector =>
  kind === "archway_helpdesk"
    ? {
        id: `c-${kind}`,
        kind,
        enabled: true,
        settings: { triggerOn, endpointUrl: "https://help.example.com/tickets" },
      }
    : kind === "gorgias"
      ? {
          id: `c-${kind}`,
          kind,
          enabled: true,
          settings: { triggerOn, account: "acme", apiUserEmail: "cx@acme.example" },
        }
      : {
          id: `c-${kind}`,
          kind,
          enabled: true,
          settings: { triggerOn, subdomain: "acme", apiUserEmail: "cx@acme.example" },
        };
const loyalty: PlannableConnector = {
  id: "c-loyalty",
  kind: "loyalty",
  enabled: true,
  settings: { provider: "smile", endpointUrl: "https://loyalty.example.com/hook" },
};

const submitted: IntegrationEvent = {
  kind: "review.submitted",
  reviewId: REVIEW,
  productId: "p1",
  verifiedBuyer: true,
  incentiveDisclosed: false,
};
const published = (publishedRating: number | null): IntegrationEvent => ({
  kind: "review.published",
  reviewId: REVIEW,
  decisionId: "d1",
  productId: "p1",
  verifiedBuyer: true,
  incentiveDisclosed: false,
  hasMedia: true,
  publishedRating,
});
const question: IntegrationEvent = {
  kind: "question.submitted",
  questionId: QUESTION,
  productId: "p1",
};

describe("planIntegrationDeliveries: FTC 16 CFR 465 routing", () => {
  it("never routes a submitted, unpublished review to any helpdesk", () => {
    for (const kind of ["archway_helpdesk", "gorgias", "zendesk"] as const) {
      for (const trigger of HELPDESK_TRIGGERS) {
        expect(planIntegrationDeliveries(submitted, [helpdesk(kind, trigger)])).toEqual([]);
      }
    }
  });

  it("routes low-rating tickets only for published reviews at or below the threshold", () => {
    const connector = helpdesk("zendesk", "low_rating_published");
    for (let rating = 1; rating <= 5; rating++) {
      const planned = planIntegrationDeliveries(published(rating), [connector]);
      expect(planned.length).toBe(rating <= LOW_RATING_MAX ? 1 : 0);
    }
    expect(planIntegrationDeliveries(published(null), [connector])).toEqual([]);
  });

  it("routes every published review for all_published and every question for new_question", () => {
    expect(
      planIntegrationDeliveries(published(5), [helpdesk("gorgias", "all_published")]),
    ).toMatchObject([{ action: "helpdesk.ticket", eventId: `ticket:review.published:${REVIEW}` }]);
    expect(
      planIntegrationDeliveries(question, [helpdesk("archway_helpdesk", "new_question")]),
    ).toMatchObject([{ action: "helpdesk.ticket", questionId: QUESTION, reviewId: null }]);
    expect(
      planIntegrationDeliveries(published(1), [helpdesk("archway_helpdesk", "new_question")]),
    ).toEqual([]);
  });

  it("never puts a rating, text or address in any planned payload", () => {
    const all = [
      klaviyo,
      helpdesk("gorgias", "all_published"),
      helpdesk("zendesk", "low_rating_published"),
      helpdesk("archway_helpdesk", "new_question"),
      loyalty,
    ];
    for (const event of [submitted, published(1), published(5), question]) {
      for (const planned of planIntegrationDeliveries(event, all)) {
        const keys = Object.keys(planned.payload).map((k) => k.toLowerCase());
        expect(keys.some((k) => /rating|star|score|sentiment|body|text|email/.test(k))).toBe(false);
      }
    }
  });

  it("plans the same deliveries for a 1-star and a 5-star published review, apart from low-rating tickets", () => {
    const connectors = [klaviyo, helpdesk("gorgias", "all_published"), loyalty];
    expect(planIntegrationDeliveries(published(1), connectors)).toEqual(
      planIntegrationDeliveries(published(5), connectors),
    );
  });
});

describe("planIntegrationDeliveries: Klaviyo and loyalty", () => {
  it("pushes the three Klaviyo metrics and a profile upsert on publish", () => {
    expect(planIntegrationDeliveries(submitted, [klaviyo]).map((p) => p.payload.metric)).toEqual([
      "Submitted Product Review",
    ]);
    expect(planIntegrationDeliveries(published(4), [klaviyo])).toMatchObject([
      { action: "klaviyo.event", payload: { metric: "Published Product Review", hasMedia: true } },
      { action: "klaviyo.profile", eventId: `profile:${REVIEW}` },
    ]);
    expect(planIntegrationDeliveries(question, [klaviyo])).toMatchObject([
      { action: "klaviyo.event", payload: { metric: "Submitted Product Question" } },
    ]);
  });

  it("skips the profile upsert when attribute sync is off, and plans nothing for disabled connectors", () => {
    const noProfile = { ...klaviyo, settings: { syncProfileAttributes: false } };
    expect(planIntegrationDeliveries(published(4), [noProfile]).map((p) => p.action)).toEqual([
      "klaviyo.event",
    ]);
    expect(planIntegrationDeliveries(published(4), [{ ...klaviyo, enabled: false }])).toEqual([]);
  });

  it("never plans loyalty deliveries from review events: points come from incentive issuance", () => {
    for (const event of [submitted, published(1), published(5), question]) {
      expect(planIntegrationDeliveries(event, [loyalty])).toEqual([]);
    }
  });
});

function field(fn: () => unknown): string | null | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof ReviewError ? (error.detail as { field?: string }).field : null;
  }
  return undefined;
}

describe("parseIntegrationSettings", () => {
  it("accepts each kind's settings and round-trips them through config v1 keys", () => {
    const samples = {
      klaviyo: { syncProfileAttributes: true },
      archway_helpdesk: {
        triggerOn: "all_published",
        triggers: ["new_question"],
        lowRatingMax: 1,
        endpointUrl: "https://help.example.com/t",
      },
      gorgias: {
        triggerOn: "new_question",
        triggers: ["low_rating_published"],
        lowRatingMax: 3,
        account: "Acme",
        apiUserEmail: "cx@acme.example",
      },
      zendesk: {
        triggerOn: "low_rating_published",
        triggers: ["all_published", "new_question"],
        lowRatingMax: 2,
        subdomain: "acme",
        apiUserEmail: "cx@acme.example",
      },
      loyalty: { provider: "loyaltylion", endpointUrl: "https://loyalty.example.com/hook" },
    } as const;
    for (const kind of INTEGRATION_KINDS) {
      const parsed = parseIntegrationSettings(kind, samples[kind]);
      const v1 = integrationSettingsToV1(kind, parsed);
      expect(Object.keys(v1).toSorted()).toEqual(
        Object.values(INTEGRATION_SETTINGS_V1_KEYS[kind]).toSorted(),
      );
      expect(parseIntegrationSettings(kind, integrationSettingsFromV1(kind, v1))).toEqual(parsed);
    }
    expect(parseIntegrationSettings("gorgias", samples.gorgias).account).toBe("acme");
  });

  it("refuses unknown keys, private endpoints and hosts outside the vendor domain", () => {
    expect(
      field(() => parseIntegrationSettings("klaviyo", { syncProfileAttributes: true, x: 1 })),
    ).toBe("settings.x");
    for (const endpointUrl of [
      "http://help.example.com/t",
      "https://localhost/t",
      "https://user:pw@help.example.com/t",
      "https://metadata.google.internal/t",
    ]) {
      expect(
        field(() =>
          parseIntegrationSettings("archway_helpdesk", { triggerOn: "all_published", endpointUrl }),
        ),
      ).toBe("settings.endpointUrl");
    }
    expect(
      field(() =>
        parseIntegrationSettings("zendesk", {
          triggerOn: "all_published",
          subdomain: "evil.example.com/x",
          apiUserEmail: "cx@acme.example",
        }),
      ),
    ).toBe("settings.subdomain");
  });

  it("refuses a query string or a bare ? on a helpdesk or loyalty endpoint", () => {
    for (const endpointUrl of [
      "https://help.example.com/t?token=secret",
      "https://help.example.com/t?",
      "https://help.example.com/t?a=1#x",
    ]) {
      expect(
        field(() =>
          parseIntegrationSettings("archway_helpdesk", { triggerOn: "all_published", endpointUrl }),
        ),
        endpointUrl,
      ).toBe("settings.endpointUrl");
      expect(
        field(() => parseIntegrationSettings("loyalty", { provider: "custom", endpointUrl })),
        endpointUrl,
      ).toBe("settings.endpointUrl");
    }
  });

  it("reads config v1 settings by their snake_case keys only", () => {
    // camelCase keys, and a mix of snake_case and camelCase, are refused, never mapped.
    expect(
      field(() =>
        integrationSettingsFromV1("loyalty", {
          provider: "smile",
          endpointUrl: "https://loyalty.example.com/hook",
        }),
      ),
    ).toBe("settings.endpointUrl");
    expect(
      field(() =>
        integrationSettingsFromV1("archway_helpdesk", {
          trigger_on: "all_published",
          endpoint_url: "https://help.example.com/t",
          triggerOn: "new_question",
        }),
      ),
    ).toBe("settings.triggerOn");
    expect(field(() => integrationSettingsFromV1("klaviyo", { syncProfileAttributes: true }))).toBe(
      "settings.syncProfileAttributes",
    );
    expect(integrationSettingsFromV1("klaviyo", { sync_profile_attributes: false })).toEqual({
      syncProfileAttributes: false,
    });
  });

  it("accepts only single-line printable credentials", () => {
    expect(isAcceptableIntegrationCredential("pk_live_abc123")).toBe(true);
    expect(isAcceptableIntegrationCredential("")).toBe(false);
    expect(isAcceptableIntegrationCredential(" padded")).toBe(false);
    expect(isAcceptableIntegrationCredential("line\nbreak")).toBe(false);
    expect(isAcceptableIntegrationCredential("x".repeat(5000))).toBe(false);
  });

  it("states the FTC reminder printed on every ticket", () => {
    expect(HELPDESK_FTC_REMINDER).toContain("Do not offer incentives to alter or remove reviews");
  });
});

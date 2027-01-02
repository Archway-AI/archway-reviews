import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_REVIEWS_PROFILE,
  type CheckoutCroBlockSpec,
  type ProfileExport,
  type RequestPolicyConfig,
  type StaticCheckoutBlockEntry,
  type WidgetsConfig,
} from "../../../src/domain/reviews-profile.ts";
import type { ReviewsAdminClient } from "../src/client.ts";
import type { AdminIncentiveProgram } from "../src/client.ts";
import { StudioProvider, type StudioRuntime } from "../src/studio/runtime.tsx";
import type { StudioRouteId } from "../src/studio/routes.ts";
import { sampleStudioSession } from "../src/studio/session.ts";
import { ApplyApproval } from "../src/studio/ui.tsx";
import {
  CollectView,
  EQUAL_REWARD_NOTICE,
  RequestPolicyForm,
  validateIncentive,
} from "../src/studio/views/CollectView.tsx";
import {
  CroView,
  describeBlock,
  experimentLiftKey,
  groupBlocksBySlot,
} from "../src/studio/views/CroView.tsx";
import {
  formatValue,
  hasErrors,
  isHostname,
  validateRequestPolicy,
} from "../src/studio/views/profile-edit.tsx";
import { buildEmbedSnippets } from "../src/studio/views/install.tsx";
import { WidgetPreview, WidgetsView } from "../src/studio/views/WidgetsView.tsx";
import { setupStatus } from "./setup-fixture.ts";

const widgets: WidgetsConfig = { ...DEFAULT_REVIEWS_PROFILE.widgets };

function runtime(route: StudioRouteId, tab: string | null = null, focus = false): StudioRuntime {
  return {
    client: {} as ReviewsAdminClient,
    session: sampleStudioSession(),
    location: { route, tab, focus, embedded: false },
    navigate: () => {},
    setTab: () => {},
    setFocus: () => {},
    notify: () => {},
    confirmedSteps: new Set(),
    setStepConfirmed: () => {},
    revision: 0,
    invalidate: () => {},
  };
}

const count = (html: string, needle: string) => html.split(needle).length - 1;

const policy: RequestPolicyConfig = {
  ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
  senderName: "Fieldwork Goods",
  senderDomain: "mail.fieldworkgoods.example.com",
  postalAddress: "100 Prairie Way, Chicago, IL 60601",
};

function block(
  id: string,
  slot: StaticCheckoutBlockEntry["slot"],
  spec: CheckoutCroBlockSpec,
): StaticCheckoutBlockEntry {
  return { id, slot, order: 0, enabled: true, block: spec };
}

const exported = (overrides: Partial<ProfileExport["profile"]> = {}): ProfileExport => ({
  tenantId: "00000000-0000-4000-8000-000000000001",
  version: 3,
  profile: { ...DEFAULT_REVIEWS_PROFILE, ...overrides },
});

const setup = setupStatus({ host: { storefrontBaseUrl: null } });

describe("WidgetPreview", () => {
  it("hides the verified badge when it is switched off", () => {
    const on = renderToStaticMarkup(
      <WidgetPreview widgets={widgets} device="desktop" surface="reviews" />,
    );
    const off = renderToStaticMarkup(
      <WidgetPreview
        widgets={{ ...widgets, showVerifiedBadge: false }}
        device="desktop"
        surface="reviews"
      />,
    );
    expect(on).toContain("data-preview-verified");
    expect(off).not.toContain("data-preview-verified");
  });

  it("limits the shown reviews to the page size and keeps the critical review", () => {
    const html = renderToStaticMarkup(
      <WidgetPreview widgets={{ ...widgets, pageSize: 3 }} device="desktop" surface="reviews" />,
    );
    expect(count(html, "data-preview-review=")).toBe(3);
    expect(html).toContain('data-rating="2"');
    expect(html).toContain("Showing 3 of 6 reviews");
  });

  it("hides photos when switched off", () => {
    const withPhotos = renderToStaticMarkup(
      <WidgetPreview widgets={widgets} device="desktop" surface="reviews" />,
    );
    const without = renderToStaticMarkup(
      <WidgetPreview
        widgets={{ ...widgets, showPhotos: false }}
        device="desktop"
        surface="reviews"
      />,
    );
    expect(withPhotos).toContain("data-preview-photo");
    expect(without).not.toContain("data-preview-photo");
  });

  it("shows AI themes, buyer attributes and both device frames side by side", () => {
    const html = renderToStaticMarkup(
      <WidgetPreview widgets={widgets} device="side_by_side" surface="reviews" />,
    );
    expect(html).toContain("Handle gets warm");
    expect(html).toContain("True to size");
    expect(html).toContain('data-preview-frame="mobile"');
    expect(html).toContain('data-preview-frame="desktop"');
    expect(html).toContain("min-w-0");
  });
});

describe("WidgetsView", () => {
  const preload = new Map<string, unknown>([
    ["exportProfile", exported()],
    ["getSetupStatus", setup],
  ]);
  const displayHtml = renderToStaticMarkup(
    <StudioProvider runtime={runtime("widgets")} preload={preload}>
      <WidgetsView />
    </StudioProvider>,
  );
  const installHtml = renderToStaticMarkup(
    <StudioProvider runtime={runtime("widgets", "install")} preload={preload}>
      <WidgetsView />
    </StudioProvider>,
  );

  it("renders Display tab with compliance indicators, device switcher, focus mode, and no install clutter", () => {
    expect(displayHtml).toContain(
      "The newest reviews always come first, so every rating gets the same place.",
    );
    expect(displayHtml).toContain("Store-wide ratings stay out of search results.");
    expect(displayHtml).toContain("Focus mode");
    for (const label of ["Desktop", "Phone", "Side by side"]) expect(displayHtml).toContain(label);
    expect(displayHtml).toContain('aria-pressed="true"');
    expect(displayHtml).not.toContain("archway-order-reviews");
    expect(displayHtml).not.toContain("archway-star-badge");
  });

  it("offers an element menu in Look and keeps the ordering note below the display preview", () => {
    const look = renderToStaticMarkup(
      <StudioProvider runtime={runtime("widgets", "theme")} preload={preload}>
        <WidgetsView />
      </StudioProvider>,
    );
    expect(look).toContain('aria-label="Preview element"');
    expect(look).toContain("With sample reviews");
    expect(displayHtml).not.toContain("With sample reviews");
    expect(displayHtml.indexOf("The newest reviews")).toBeGreaterThan(
      displayHtml.indexOf("data-preview-frame"),
    );
  });

  it("renders Install tab with theme editor links, order status setup, and the Liquid embed for Shopify", () => {
    expect(installHtml).toContain("fieldwork-goods.myshopify.com/admin/themes/current/editor");
    expect(installHtml).toContain("archway-order-reviews");
    expect(installHtml).toContain("https://reviews.fieldworkgoods.example.com");
    expect(installHtml).not.toContain("/v1/customer-account/orders");
    expect(installHtml).not.toContain("{orderId}");
    expect(installHtml).toContain("api_base_url");
    expect(installHtml).toContain("pk_sample_fieldwork");
    expect(installHtml).toContain("&lt;archway-reviews");
    expect(installHtml).toContain("{{ product.id }}");
    expect(installHtml).not.toContain("hydrateReviewsWidgets");
    expect(installHtml).not.toContain("Focus mode");
  });

  it("opens the headless embed first on Archway Commerce stores", () => {
    const commerceSetup = setupStatus({ host: { kind: "commerce", storefrontBaseUrl: null } });
    const commerceHtml = renderToStaticMarkup(
      <StudioProvider
        runtime={runtime("widgets", "install")}
        preload={
          new Map<string, unknown>([
            ["exportProfile", exported()],
            ["getSetupStatus", commerceSetup],
          ])
        }
      >
        <WidgetsView />
      </StudioProvider>,
    );
    expect(commerceHtml).toContain("For developers");
    expect(commerceHtml.indexOf("Headless &amp; Archway Commerce")).toBeLessThan(
      commerceHtml.indexOf("Order status page"),
    );
  });

  it("keeps a hostile key inside its script string and strips trailing slashes from the origin", () => {
    const { html } = buildEmbedSnippets({
      publicKey: "pk_</script><b>",
      apiUrl: "https://reviews-api.example.com/",
      pageSize: 10,
      theme: "light",
      locale: "en",
    });
    expect(html).not.toContain("</script><b>");
    expect(html).toContain('publicKey: "pk_\\u003c/script>\\u003cb>"');
    expect(html).toContain('apiOrigin: "https://reviews-api.example.com",');
  });

  it("widens the preview column in focus mode", () => {
    const focused = renderToStaticMarkup(
      <StudioProvider runtime={runtime("widgets", null, true)} preload={preload}>
        <WidgetsView />
      </StudioProvider>,
    );
    expect(focused).toContain("lg:grid-cols-[minmax(0,3fr)_minmax(0,1fr)]");
  });
});

describe("approval prompt", () => {
  it("names the store, domain and timezone", () => {
    const html = renderToStaticMarkup(
      <StudioProvider runtime={runtime("widgets")}>
        <ApplyApproval summary="Apply" onApprove={() => {}} />
      </StudioProvider>,
    );
    expect(html).toContain("Fieldwork Goods");
    expect(html).toContain("fieldworkgoods.example.com");
    expect(html).toContain("America/Chicago");
    expect(html).toContain("Approve and apply");
  });
});

describe("request policy validation", () => {
  it("accepts a complete policy", () => {
    expect(hasErrors(validateRequestPolicy({ ...policy, enabled: true }))).toBe(false);
  });

  it("rejects a sender domain that is not a hostname", () => {
    expect(isHostname("https://mail.example.com/path")).toBe(false);
    expect(
      validateRequestPolicy({ ...policy, senderDomain: "not a domain" }).senderDomain,
    ).toBeTruthy();
  });

  it("requires a postal address when enabled", () => {
    const errors = validateRequestPolicy({ ...policy, enabled: true, postalAddress: null });
    expect(errors.postalAddress).toContain("CAN-SPAM");
    expect(
      validateRequestPolicy({ ...policy, enabled: false, postalAddress: null }).postalAddress,
    ).toBeUndefined();
  });

  it("keeps numbers in range", () => {
    const errors = validateRequestPolicy({
      ...policy,
      reminders: 5,
      maxProductsPerRequest: 0,
      delayDays: 1.5,
    });
    expect(Object.keys(errors).toSorted()).toEqual([
      "delayDays",
      "maxProductsPerRequest",
      "reminders",
    ]);
  });

  it("exposes Archway Campaigns as a sending method option and diff label", () => {
    const html = renderToStaticMarkup(
      <RequestPolicyForm
        draft={{ ...policy, senderAdapter: "campaigns" }}
        onChange={() => {}}
        errors={{}}
      />,
    );
    expect(html).toContain('data-slot="select-field"');
    for (const range of ["0 to 365 days", "1 to 90 days", "0 to 2 reminders", "1 to 7 products"])
      expect(html).toContain(range);
    expect(html).toContain("Archway Campaigns");
    for (const label of [
      "First email",
      "Reminder",
      "If delivery is never confirmed",
      "Ask the same person again",
      "Leave out these products",
    ])
      expect(html).toContain(">" + label + "<");
    expect(html.split("<details")[0]).toContain("Postal address");
    for (const label of ["Sending method", "Sender domain", "Count the delay from"])
      expect(html.split("<details")[0]).toContain(label);
    expect(formatValue("campaigns")).toBe("Archway Campaigns");
  });
});

describe("CollectView", () => {
  const program: AdminIncentiveProgram = {
    tenantId: "00000000-0000-4000-8000-000000000001",
    enabled: true,
    rewardType: "percentage_off",
    rewardValue: 10,
    currencyCode: null,
    minOrderCents: null,
    codePrefix: "THANKS",
    expiresInDays: 30,
    requireMedia: false,
    disclosureText:
      "Reviewer received a thank-you coupon after submitting an honest review (equal reward for all ratings).",
    updatedAt: new Date("2026-12-01T12:00:00Z"),
  };

  it("shows Sent, 30 days on the schedule using analytics instead of current status", () => {
    const html = renderToStaticMarkup(
      <StudioProvider
        runtime={runtime("collect", "requests")}
        preload={
          new Map<string, unknown>([
            ["exportProfile", exported()],
            ["getRequestHealth", { byState: { sent: 61 }, byExitReason: {} }],
            ["getAnalytics:30d", { requests: { sent: 1204, reviewed: 31 } }],
          ])
        }
      >
        <CollectView />
      </StudioProvider>,
    );
    expect(html).toContain("Sent, 30 days");
    expect(html).toContain(">1,204<");
    expect(html).toContain("2.6%");
  });

  it("shows the saved reward next to the schedule without editing it", () => {
    const html = renderToStaticMarkup(
      <StudioProvider
        runtime={runtime("collect", "requests")}
        preload={
          new Map<string, unknown>([
            ["exportProfile", exported()],
            ["getIncentiveProgram", program],
          ])
        }
      >
        <CollectView />
      </StudioProvider>,
    );
    expect(html).toContain("10% off");
    expect(html).toContain("When to ask");
  });
  it("shows the equal-reward notice and recent issuances", () => {
    const html = renderToStaticMarkup(
      <StudioProvider
        runtime={runtime("collect", "incentives")}
        preload={
          new Map<string, unknown>([
            ["getIncentiveProgram", program],
            [
              "listIncentiveIssuances",
              [
                {
                  id: "iss-1",
                  tenantId: program.tenantId,
                  reviewId: "rev-1",
                  rewardType: "percentage_off",
                  rewardValue: 10,
                  currencyCode: null,
                  couponCode: "THANKS-AB12CD",
                  externalDiscountId: null,
                  provider: "capture",
                  state: "issued",
                  issuedAt: new Date("2026-12-02T15:00:00Z"),
                  expiresAt: new Date("2027-01-01T15:00:00Z"),
                  revokedAt: null,
                  erasedAt: null,
                },
              ],
            ],
          ])
        }
      >
        <CollectView />
      </StudioProvider>,
    );
    expect(html).toContain(EQUAL_REWARD_NOTICE);
    expect(html).toContain("THANKS-AB12CD");
    expect(html).toMatch(
      /<details[^>]*><summary>.*Review ID.*<\/summary>Review .*rev-1.*<\/details>/s,
    );
    expect(html).toContain(">Ends<");
    expect(html).toContain("10% off");
  });

  it("rejects incentive copy that ties the reward to a rating", () => {
    const errors = validateIncentive({
      ...program,
      disclosureText: "Coupon for 5 star reviews only.",
    });
    expect(errors.disclosureText).toContain("same reward");
    expect(hasErrors(validateIncentive(program))).toBe(false);
  });

  it("R15 P2-08 rejects unsupported currency codes like ZZZ for fixed-amount rewards", () => {
    const unsupported = validateIncentive({
      ...program,
      rewardType: "fixed_amount_off",
      rewardValue: 500,
      currencyCode: "ZZZ",
    });
    expect(unsupported.currencyCode).toBeTruthy();

    const supported = validateIncentive({
      ...program,
      rewardType: "fixed_amount_off",
      rewardValue: 500,
      currencyCode: "USD",
    });
    expect(supported.currencyCode).toBeUndefined();
  });
});

describe("CroView", () => {
  const blocks = [
    block("b1", "before_express_checkout", {
      type: "callout_banner",
      tone: "info",
      title: "Free returns",
      body: "30 days",
    }),
    block("b2", "after_order_summary", {
      type: "trust_grid",
      columns: 2,
      items: [{ icon: "truck", title: "Fast shipping", subtitle: "2-4 days" }],
    }),
    block("b3", "before_pay_button", { type: "control_holdout" }),
    block("b4", "before_pay_button", {
      type: "callout_banner",
      tone: "success",
      title: "Secure payment",
      body: "Encrypted",
    }),
  ];

  it("groups static blocks under all five checkout slots", () => {
    const groups = groupBlocksBySlot(blocks);
    expect(groups.map((g) => [g.slot, g.blocks.length])).toEqual([
      ["before_express_checkout", 1],
      ["after_order_summary", 1],
      ["before_pay_button", 2],
      ["thank_you_after_details", 0],
      ["order_status_after_details", 0],
    ]);
    const html = renderToStaticMarkup(
      <StudioProvider
        runtime={runtime("cro", "blocks")}
        preload={
          new Map<string, unknown>([
            ["exportProfile", exported({ checkoutCro: { blocks, experiments: [] } })],
          ])
        }
      >
        <CroView />
      </StudioProvider>,
    );
    expect(count(html, "data-checkout-slot=")).toBe(5);
    expect(count(html, "data-checkout-block=")).toBe(4);
    expect(html).toContain("Above the pay button");
    expect(html).toContain("archway-checkout-social-proof");
    expect(html).toContain("https://reviews.fieldworkgoods.example.com");
    expect(html).not.toContain("/v1/checkout-blocks");
  });

  it.each([
    [{ minReviewsToShow: 1, countFormat: "exact" }, "120"],
    [{ minReviewsToShow: 1, countFormat: "rounded_floor_plus", countFloorStep: 100 }, "100+"],
    [{ minReviewsToShow: 2500, countFormat: "exact" }, "2,500"],
  ] as const)("shows a rating banner as shoppers read it (%o)", (settings, shown) => {
    const banner = {
      type: "rating_banner",
      labelTemplate: "Rated {score} from {count} reviews",
      ...settings,
    } as const;
    expect(describeBlock(banner as unknown as CheckoutCroBlockSpec).detail).toBe(
      `For example "Rated 4.8 from ${shown} reviews"`,
    );
  });

  it("says so honestly when there are no experiments", () => {
    const html = renderToStaticMarkup(
      <StudioProvider
        runtime={runtime("cro", "experiments")}
        preload={
          new Map<string, unknown>([
            ["exportProfile", exported({ checkoutCro: { blocks: [], experiments: [] } })],
          ])
        }
      >
        <CroView />
      </StudioProvider>,
    );
    expect(html).toContain("No experiments yet");
    expect(html).toContain("New experiment");
    expect(experimentLiftKey("exp-1")).toBe('getExperimentLift:"exp-1"');
  });
});

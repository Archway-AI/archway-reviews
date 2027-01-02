import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
  validateIncentiveProgramInput,
} from "../../../src/domain/incentive-program.ts";
import type { RetailSyndicationPartner } from "../../../src/domain/retail-syndication-delivery.ts";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type {
  AdminConfigApplyReceipt,
  AdminIncentiveProgramInput,
  ReviewsAdminClient,
} from "../src/client.ts";
import { StudioProvider, type StudioRuntime } from "../src/studio/runtime.tsx";
import { sampleStudioSession } from "../src/studio/session.ts";
import {
  CATALOG_RESOURCE_KEYS,
  CatalogView,
  FeedTokenRevealContent,
  TargetForm,
  buildTargetInput,
  editingAfterDisable,
  targetFormFor,
  type TargetFormState,
} from "../src/studio/views/CatalogView.tsx";
import { incentiveSubmission, validateIncentive } from "../src/studio/views/CollectView.tsx";
import { CustomerAccountCard } from "../src/studio/views/WidgetsView.tsx";
import {
  confirmationFor,
  planSelection,
  type PendingConfirmation,
} from "../src/studio/views/settings/BillingPanel.tsx";
import { DryRunResult, boundTo } from "../src/studio/views/settings/ConfigPanel.tsx";

function runtime(): StudioRuntime {
  return {
    client: new Proxy({}, { get: () => () => Promise.resolve(undefined) }) as ReviewsAdminClient,
    session: sampleStudioSession({ publicApiUrl: "https://reviews.example.com" }),
    location: { route: "catalog", tab: "syndication", focus: false, embedded: false },
    navigate: vi.fn(),
    setTab: vi.fn(),
    setFocus: vi.fn(),
    notify: vi.fn(),
    confirmedSteps: new Set(),
    setStepConfirmed: vi.fn(),
    revision: 0,
    invalidate: vi.fn(),
  };
}

const render = (node: ReactNode, preload: ReadonlyMap<string, unknown> = new Map()) =>
  renderToStaticMarkup(
    <StudioProvider runtime={runtime()} preload={preload}>
      {node}
    </StudioProvider>,
  );

function submitButton(initial: TargetFormState, blockedPartner: TargetFormBlock): string {
  const html = render(
    <TargetForm
      initial={initial}
      editing
      onDone={() => undefined}
      blockedPartner={blockedPartner}
    />,
  );
  return /<button[^>]*type="submit"[^>]*>/.exec(html)?.[0] ?? "";
}

type TargetFormBlock = RetailSyndicationPartner | null;

const COPY =
  "The previous link keeps working for 7 days while you update your channel, then expires automatically.";

describe("P2 #9 config results bind to the document that produced them", () => {
  it("shows a result only for the exact text that produced it", () => {
    const bound = { text: '{"a":1}', value: "validation" };
    expect(boundTo(bound, '{"a":1}')).toBe("validation");
    expect(boundTo(bound, '{"a":2}')).toBeNull();
    expect(boundTo(null, '{"a":1}')).toBeNull();
  });

  it("renders the dry run's own changes", () => {
    const receipt = {
      plan: {
        has_changes: true,
        plan_hash: "hash-dry",
        base_revision: "rev-9",
        unmanaged: [],
        risk: { level: "low", reasons: [] },
        operations: [
          { resource: "widget_settings", action: "update" },
          { resource: "request_settings", action: "unchanged" },
        ],
      },
    } as unknown as AdminConfigApplyReceipt;
    const html = render(<DryRunResult receipt={receipt} />);
    expect(html).toContain("Check without applying complete. Nothing was changed.");
    expect(html).toContain("widget settings</td><td>—</td><td>Change");
    expect(html).not.toContain("request settings");
    expect(html).toContain("hash-dry");
  });
});

describe("P2 #11 billing confirmation binds to the selected plan", () => {
  const confirmation: PendingConfirmation = {
    url: "https://admin.shopify.com/confirm/1",
    selection: planSelection("growth", "monthly", ""),
  };

  it("keeps the link for the exact plan it was created for", () => {
    expect(confirmationFor(confirmation, planSelection("growth", "monthly", ""))).toBe(
      confirmation.url,
    );
  });

  it.each([
    ["tier", planSelection("scale", "monthly", "")],
    ["interval", planSelection("growth", "annual", "")],
    ["trial", planSelection("growth", "monthly", "14")],
    ["enterprise", planSelection("enterprise", "monthly", "")],
  ])("drops the link when the %s changes", (_name, selection) => {
    expect(confirmationFor(confirmation, selection)).toBeNull();
  });

  it("has nothing to show before a request returns", () => {
    expect(confirmationFor(null, planSelection("growth", "monthly", ""))).toBeNull();
  });
});

describe("P2 #10 disabling coupons ignores a half-edited draft", () => {
  const SAVED: AdminIncentiveProgramInput = {
    enabled: true,
    rewardType: "fixed_amount_off",
    rewardValue: 500,
    currencyCode: "USD",
    minOrderCents: null,
    codePrefix: "THANKS",
    expiresInDays: 30,
    requireMedia: false,
    disclosureText: "Reviewer received a thank-you coupon (equal reward for 1-5 star reviews).",
  };

  it("submits the saved program switched off with a vetted disclosure, even when the draft or saved text is legacy", () => {
    const draft = { ...SAVED, enabled: false, rewardValue: 900, minOrderCents: 5_000_000_000 };
    const { blocking, payload } = incentiveSubmission(draft, SAVED);
    expect(blocking).toEqual({});
    expect(payload).toEqual({
      ...SAVED,
      enabled: false,
      disclosureText: DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
    });
    expect(() => validateIncentiveProgramInput(payload)).not.toThrow();
  });

  it.each([
    ["100% off", { rewardType: "percentage_off", rewardValue: 100, currencyCode: null }, 95],
    ["an amount off of 100001", { rewardValue: 100_001 }, 100_000],
    ["an amount off of 10000000", { rewardValue: 10_000_000 }, 100_000],
  ] as const)("turns off %s saved under an older cap within today's cap", (_, reward, capped) => {
    const saved: AdminIncentiveProgramInput = { ...SAVED, ...reward };
    const { blocking, payload } = incentiveSubmission({ ...saved, enabled: false }, saved);
    expect(blocking).toEqual({});
    expect(payload).toMatchObject({ enabled: false, rewardValue: capped });
    expect(validateIncentiveProgramInput(payload)).toMatchObject({
      enabled: false,
      rewardValue: capped,
    });
  });

  it("rejects a minimum order the API would refuse", () => {
    expect(validateIncentive({ ...SAVED, minOrderCents: 2_147_483_647 }).minOrderCents).toBe(
      undefined,
    );
    expect(validateIncentive({ ...SAVED, minOrderCents: 2_147_483_648 }).minOrderCents).toMatch(
      /Enter 0 or more/,
    );
  });
});

describe("P1 #4 delivery target edits", () => {
  const target = {
    id: "t-1",
    partner: "walmart",
    channel: "retail_syndication",
    transport: "https_push",
    endpointUrl: "https://walmart.example.com/reviews?redacted",
    partnerAccountId: null,
    authHeaderName: "Authorization",
    hasCredential: true,
    sftp: null,
    enabled: true,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-03-04T05:06:07.089Z"),
  } as const;

  it("sends the edited target's updatedAt as an ISO string", () => {
    const form = targetFormFor(target);
    expect(form.expectedUpdatedAt).toBe("2026-03-04T05:06:07.089Z");
    expect(buildTargetInput(form).expectedUpdatedAt).toBe("2026-03-04T05:06:07.089Z");
  });

  it("accepts an updatedAt that arrived over JSON as a string", () => {
    const form = targetFormFor({ ...target, updatedAt: "2026-03-04T05:06:07.089Z" as never });
    expect(form.expectedUpdatedAt).toBe("2026-03-04T05:06:07.089Z");
  });

  it("sends no lock when adding a new target", () => {
    const { expectedUpdatedAt: _lock, ...form }: TargetFormState = targetFormFor(target);
    expect(buildTargetInput(form)).not.toHaveProperty("expectedUpdatedAt");
  });

  it("closes an open edit for the partner being disabled and keeps others", () => {
    const editing = { nonce: 1, initial: targetFormFor(target) };
    expect(editingAfterDisable(editing, "walmart")).toBeNull();
    expect(editingAfterDisable(editing, "bazaarvoice" as never)).toBe(editing);
    expect(editingAfterDisable(null, "walmart")).toBeNull();
  });

  it("blocks Save while a Disable for the same partner is in flight", () => {
    const initial = targetFormFor(target);
    const submit = (blockedPartner: "walmart" | "other" | null) =>
      submitButton(initial, blockedPartner as never);
    const disabledAttr = /\sdisabled(=|\s|>)/;
    expect(submit("walmart")).toMatch(disabledAttr);
    expect(submit("other")).not.toMatch(disabledAttr);
    expect(submit(null)).not.toMatch(disabledAttr);
  });
});

describe("P2 #15 feed rotation copy", () => {
  it("says the previous link keeps working for 7 days in the reveal", () => {
    const html = render(<FeedTokenRevealContent channel="google_v2_4" url="https://x.test/f" />);
    expect(html).toContain(COPY);
    expect(html).not.toContain("stops working");
  });

  it("says the same on the feeds card", () => {
    const status = Object.fromEntries(
      ["google_v2_4", "meta_commerce", "tiktok_shop", "retail_syndication"].map((channel) => [
        channel,
        { configured: false, lastRotatedAt: null, publishedReviewCount: 0 },
      ]),
    );
    const html = render(
      <CatalogView />,
      new Map<string, unknown>([
        [CATALOG_RESOURCE_KEYS.productGroups, []],
        [CATALOG_RESOURCE_KEYS.incomingShares, []],
        [CATALOG_RESOURCE_KEYS.feedStatus, status],
        [CATALOG_RESOURCE_KEYS.syndicationTargets, []],
        [CATALOG_RESOURCE_KEYS.syndicationDeliveries, []],
        [
          CATALOG_RESOURCE_KEYS.gsrEligibility,
          { eligible: false, reviewCount12m: 0, averageRating: null, issues: [] },
        ],
      ]),
    );
    expect(html).toContain(COPY);
    expect(html).not.toContain("turns off the old one");
  });
});

describe("P2 #17 customer account setup gives the API base URL", () => {
  it("supplies only the base URL and names the api_base_url setting", () => {
    const html = render(<CustomerAccountCard publicApiUrl="https://reviews.example.com" />);
    expect(html).toContain("https://reviews.example.com");
    expect(html).toContain("api_base_url");
    expect(html).not.toContain("/v1/customer-account");
    expect(html).not.toContain("{orderId}");
  });
});

// @vitest-environment happy-dom
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  type AdminAttributionSummary,
  ReviewsAdminApiError,
  type ReviewsAdminClient,
} from "../src/client.ts";
import { currencyMinorUnits } from "../../../src/domain/attribution.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import {
  ATTRIBUTION_METHOD_COPY,
  AttributionCard,
  formatMoney,
  minorUnits,
  VIEW_ONLY_LABEL,
} from "../src/studio/views/AttributionCard.tsx";
import { OverviewView } from "../src/studio/views/OverviewView.tsx";
import { byText, click, deferred, mount, settle } from "./dom-harness.tsx";
import { setupStatus } from "./setup-fixture.ts";

const SUMMARY: AdminAttributionSummary = {
  days: 30,
  from: "2026-02-03",
  to: "2026-03-04",
  widgetViews: 4820,
  viewingSessions: 3110,
  interactingSessions: 742,
  interactions: { filterUses: 318, mediaOpens: 402, qaViews: 190, reviewClicks: 655 },
  interactionRate: 0.2386,
  influencedOrders: 64,
  viewOnlyOrders: 38,
  influencedRevenueCents: 523_400,
  currencyCode: "USD",
  influencedRevenueByCurrency: [{ currencyCode: "USD", cents: 523_400 }],
  influencedConversionRate: 0.0863,
  attributionWindowDays: 7,
  method: "interaction_within_7_days_engaged_line_items",
};

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

async function showCard(client: Partial<ReviewsAdminClient>) {
  const view = mount(<AttributionCard />, { client });
  mounted.push(view);
  await settle();
  return view;
}

/** The KPI tile with this label, or fail. */
function kpi(root: ParentNode, label: string): Element {
  const found = [...root.querySelectorAll("[data-kpi]")].find(
    (element) => element.querySelector("span")?.textContent === label,
  );
  if (!found) throw new Error(`No KPI tile labelled ${label}`);
  return found;
}

/** The text of the KPI tile with this label, or fail. */
function tile(root: ParentNode, label: string): string {
  return kpi(root, label).textContent ?? "";
}

/** The tile shows the canonical unavailable mark, a plain `-`, and no em dash. */
function expectUnavailable(root: ParentNode, label: string) {
  const element = kpi(root, label);
  expect(element.getAttribute("data-unavailable")).toBe("true");
  expect(element.textContent).toContain("-");
  expect(element.textContent).not.toContain("—");
}

const serving = (summary: AdminAttributionSummary) => ({
  getAttributionSummary: vi.fn(async () => summary),
});

describe("AttributionCard", () => {
  beforeEach(() => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 26));
    return () => clock.mockRestore();
  });

  it("loads 30 days and shows revenue, orders, rates and views", async () => {
    const client = serving(SUMMARY);
    const { container } = await showCard(client);

    expect(client.getAttributionSummary).toHaveBeenCalledOnce();
    expect(client.getAttributionSummary).toHaveBeenCalledWith({ days: 30 });
    expect(container.textContent).toContain("Review-influenced revenue");
    expect(tile(container, "Influenced revenue")).toContain("$5,234.00");
    expect(tile(container, "Influenced orders")).toContain("64");
    expect(tile(container, "Influenced conversion")).toContain("8.6%");
    expect(tile(container, "Interaction rate")).toContain("23.9%");
    expect(tile(container, "Interaction rate")).toContain("742 of 3,110 viewing sessions");
    expect(tile(container, "Widget views")).toContain("4,820");
    expect(container.textContent).toContain("3\u00a0Feb to 4\u00a0Mar");
  });

  it("shows view-only orders apart from influenced orders, with the method line", async () => {
    const { container } = await showCard(serving(SUMMARY));

    const label = byText(container, "dt", VIEW_ONLY_LABEL);
    expect(VIEW_ONLY_LABEL).toBe("View-only orders");
    expect(label.parentElement?.textContent).toContain("38 orders");
    expect(tile(container, "Influenced orders")).not.toContain("38");
    expect(ATTRIBUTION_METHOD_COPY).toBe(
      "Counts orders where the shopper used the reviews widget for a product they then bought, within 7 days. Revenue includes only those products' line items. View-only orders are not counted as influenced.",
    );
    expect(byText(container, "p", ATTRIBUTION_METHOD_COPY)).toBeTruthy();
  });

  it("uses the singular for one view-only order", async () => {
    const { container } = await showCard(serving({ ...SUMMARY, viewOnlyOrders: 1 }));
    const row = byText(container, "dt", VIEW_ONLY_LABEL).parentElement;
    expect(row?.textContent).toContain("1 order");
    expect(row?.textContent).not.toContain("1 orders");
  });

  it("shows a dash for a null rate and null revenue, never zero percent", async () => {
    const { container } = await showCard(
      serving({
        ...SUMMARY,
        widgetViews: 12,
        viewingSessions: 9,
        interactingSessions: 0,
        interactions: { filterUses: 0, mediaOpens: 0, qaViews: 0, reviewClicks: 0 },
        interactionRate: null,
        influencedOrders: 0,
        viewOnlyOrders: 0,
        influencedRevenueCents: null,
        currencyCode: null,
        influencedRevenueByCurrency: [],
        influencedConversionRate: null,
      }),
    );

    expectUnavailable(container, "Influenced revenue");
    expect(tile(container, "Influenced revenue")).toContain("No influenced orders yet");
    expectUnavailable(container, "Influenced conversion");
    expect(tile(container, "Influenced conversion")).toContain("0 orders from 0 engaged sessions");
    expectUnavailable(container, "Interaction rate");
    expect(tile(container, "Interaction rate")).toContain("0 of 9 viewing sessions");
    expect(tile(container, "Influenced orders")).toContain("0");
    expect(kpi(container, "Influenced orders").getAttribute("data-unavailable")).toBeNull();
    expect(container.textContent).not.toMatch(/(?<![\d.])0(\.0)?%/);
    expect(container.querySelector("ul")).toBeNull();
  });

  it("lists revenue per currency when there is no single currency", async () => {
    const { container } = await showCard(
      serving({
        ...SUMMARY,
        influencedRevenueCents: null,
        currencyCode: null,
        influencedRevenueByCurrency: [
          { currencyCode: "USD", cents: 100_000 },
          { currencyCode: "EUR", cents: 50_050 },
        ],
      }),
    );

    expectUnavailable(container, "Influenced revenue");
    expect(tile(container, "Influenced revenue")).toContain("Shown by currency below");
    const items = [...container.querySelectorAll("ul[aria-label] li")].map((li) => li.textContent);
    expect(items).toEqual(["USD: $1,000.00", "EUR: €500.50"]);
  });

  it("shows an empty state before any shopper has used the widget", async () => {
    const { container } = await showCard(
      serving({
        ...SUMMARY,
        widgetViews: 0,
        viewingSessions: 0,
        interactingSessions: 0,
        interactions: { filterUses: 0, mediaOpens: 0, qaViews: 0, reviewClicks: 0 },
        interactionRate: null,
        influencedOrders: 0,
        viewOnlyOrders: 0,
        influencedRevenueCents: null,
        currencyCode: null,
        influencedRevenueByCurrency: [],
        influencedConversionRate: null,
      }),
    );

    expect(container.textContent).toContain("No data yet");
    expect(container.querySelector("[data-kpi]")).toBeNull();
    expect(container.textContent).toContain(ATTRIBUTION_METHOD_COPY);
  });

  it("shows a loading state until the summary arrives", async () => {
    const pending = deferred<AdminAttributionSummary>();
    const { container } = await showCard({ getAttributionSummary: () => pending.promise });
    expect(byText(container, "div", /Loading review-influenced revenue/)).toBeTruthy();
    expect(container.querySelector("[data-kpi]")).toBeNull();

    pending.resolve(SUMMARY);
    await settle();
    expect(container.textContent).not.toContain("Loading");
    expect(tile(container, "Widget views")).toContain("4,820");
  });

  it("shows plain copy for a plan error and retries on request", async () => {
    const getAttributionSummary = vi
      .fn<ReviewsAdminClient["getAttributionSummary"]>()
      .mockRejectedValueOnce(new ReviewsAdminApiError(402, "plan_required", "no plan"))
      .mockResolvedValue(SUMMARY);
    const { container } = await showCard({ getAttributionSummary });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Not included in your plan",
    );
    expect(container.querySelector("[data-kpi]")).toBeNull();

    click(byText(container, "button", "Try again"));
    await settle();
    expect(getAttributionSummary).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(tile(container, "Influenced orders")).toContain("64");
  });

  it("shows the error state instead of crashing when the client lacks the method", async () => {
    const { container } = await showCard({});
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Couldn't reach the Reviews service",
    );
    expect(container.textContent).toContain("Review-influenced revenue");
  });

  it("renders the sample client's summary", async () => {
    const sample = createSampleReviewsAdminClient({ now: () => new Date("2026-06-15T12:00:00Z") });
    const { container } = await showCard(sample);
    expect(tile(container, "Influenced revenue")).toContain("$5,234.00");
    expect(container.textContent).toContain("17\u00a0May to 15\u00a0Jun");
  });
});

describe("formatMoney", () => {
  it("formats minor units with the currency's own decimals", () => {
    expect(formatMoney(523_400, "USD")).toBe("$5,234.00");
    expect(formatMoney(1500, "JPY")).toBe("¥1,500");
    expect(formatMoney(50_050, "EUR")).toBe("€500.50");
    expect(formatMoney(19_990, "KWD")).toBe("KWD 19.990");
    expect(formatMoney(150_000, "KRW")).toBe("₩150,000");
  });

  it("uses the same minor units as the server's currency table", () => {
    const codes = Intl.supportedValuesOf("currency");
    expect(codes.length).toBeGreaterThan(100);
    for (const code of codes) {
      expect([code, minorUnits(code)]).toEqual([code, currencyMinorUnits(code)]);
    }
    expect(formatMoney(100, "AFN")).toContain("1.00");
  });

  it("falls back to an amount and the code for an unknown currency", () => {
    expect(formatMoney(12_345, "NOPE")).toBe("123.45 NOPE");
  });
});

describe("Overview", () => {
  it("mounts the card below the attention card", async () => {
    const client = {
      ...serving(SUMMARY),
      getSetupStatus: async () => setupStatus(),
    };
    const view = mount(<OverviewView />, { client });
    mounted.push(view);
    await settle();

    const text = view.container.textContent ?? "";
    const moderation = text.indexOf("Needs you");
    const attribution = text.indexOf("Review-influenced revenue");
    expect(moderation).toBeGreaterThan(-1);
    expect(attribution).toBeGreaterThan(moderation);
    expect(client.getAttributionSummary).toHaveBeenCalledWith({ days: 30 });
  });
});

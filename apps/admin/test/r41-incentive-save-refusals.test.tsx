// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderStructuredIncentiveDisclosure } from "../../../src/domain/incentive-disclosure.ts";
import { ReviewsAdminApiError, type AdminIncentiveProgram } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { CollectView } from "../src/studio/views/CollectView.tsx";
import { byText, click, mount, runtimeFor, setValue, settle } from "./dom-harness.tsx";

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

const USD_FIVE_OFF: AdminIncentiveProgram = {
  tenantId: "shop",
  updatedAt: new Date("2026-01-01T00:00:00Z"),
  enabled: true,
  rewardType: "fixed_amount_off",
  rewardValue: 500,
  currencyCode: "USD",
  minOrderCents: null,
  codePrefix: "THANKS",
  expiresInDays: 30,
  requireMedia: false,
  disclosureText: renderStructuredIncentiveDisclosure({
    rewardType: "fixed_amount_off",
    rewardValue: 500,
    currencyCode: "USD",
    presetId: "standard",
  }),
};

/** Saves the program through the approval dialog and returns the alert the dialog shows. */
async function saveRefusedWith(detail: unknown): Promise<string | null | undefined> {
  const client = createSampleReviewsAdminClient();
  const runtime = runtimeFor(client);
  client.getIncentiveProgram = async () => USD_FIVE_OFF;
  vi.spyOn(client, "updateIncentiveProgram").mockRejectedValue(
    new ReviewsAdminApiError(400, "invalid_command", "refused", detail),
  );
  const view = mount(<CollectView />, {
    runtime: {
      ...runtime,
      location: { ...runtime.location, route: "collect", tab: "incentives" },
    },
    tenant: {
      state: "verified",
      store: { name: "Shop", domain: "shop.example", timezone: "UTC" },
      tenantId: "shop",
    },
  });
  mounted.push(view);
  await settle();
  // An unchanged program cannot be saved, so change the expiry first.
  const expiry = [...view.container.querySelectorAll("label")].find(
    (node) => node.textContent?.trim() === "Days until it ends",
  )!;
  setValue(view.container.querySelector<HTMLInputElement>(`#${CSS.escape(expiry.htmlFor)}`)!, "31");
  await settle();
  click(byText(view.container, "button", "Save"));
  await settle();
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  click(byText(dialog, "button", "Approve and apply"));
  await settle();
  return dialog.querySelector('[role="alert"]')?.textContent;
}

describe("a program the store cannot make coupons for", () => {
  it("names the shop currency when the amount off is in another one", async () => {
    expect(
      await saveRefusedWith({ reason: "discount_currency_mismatch", shopCurrency: "JPY" }),
    ).toBe("An amount off must be in your shop's currency, JPY.");
  });

  it("says the store cannot create discount codes when no coupon provider is connected", async () => {
    expect(await saveRefusedWith({ reason: "coupon_provider_unavailable" })).toBe(
      "This store can't create discount codes yet. Offer loyalty points, or connect a store that can.",
    );
  });

  it("keeps the general message for any other refusal", async () => {
    expect(await saveRefusedWith({ field: "codePrefix" })).toBe("Check the highlighted fields");
  });
});

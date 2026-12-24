// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_REVIEWS_PROFILE,
  type ProfileExport,
} from "../../../src/domain/reviews-profile.ts";
import { SUPPORTED_LOCALES } from "../../../src/domain/locales.ts";
import type { ReviewsAdminClient } from "../src/client.ts";
import { describeChange } from "../src/studio/views/profile-edit.tsx";
import { WidgetsView } from "../src/studio/views/WidgetsView.tsx";
import { byText, click, mount, runtimeFor, selectValue, settle } from "./dom-harness.tsx";
import { setupStatus } from "./setup-fixture.ts";

const exported: ProfileExport = {
  tenantId: "00000000-0000-4000-8000-000000000001",
  version: 3,
  profile: { ...DEFAULT_REVIEWS_PROFILE },
};

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

async function show(planProfile = vi.fn()) {
  const setup = setupStatus({ host: { storefrontBaseUrl: null } });
  const client = {
    planProfile,
    exportProfile: async () => exported,
    getSetupStatus: async () => setup,
  } as unknown as Partial<ReviewsAdminClient>;
  const view = mount(<WidgetsView />, {
    runtime: {
      ...runtimeFor(client),
      location: { route: "widgets", tab: null, focus: false, embedded: false },
    },
    preload: new Map<string, unknown>([
      ["exportProfile", exported],
      ["getSetupStatus", setup],
    ]),
  });
  mounted.push(view);
  await settle();
  return { ...view, planProfile };
}

function labelled<T extends HTMLElement>(root: ParentNode, label: string): T {
  const field = [...root.querySelectorAll("label")].find((l) => l.textContent?.trim() === label);
  const id = field?.getAttribute("for");
  const element = id ? document.getElementById(id) : null;
  if (!element) throw new Error(`No control labelled ${label}`);
  return element as T;
}

describe("Widgets settings: translation", () => {
  it("lists the 18 locales by English name and explains the toggle", async () => {
    const { container } = await show();
    const select = labelled<HTMLSelectElement>(container, "Default language");
    expect([...select.options].map((o) => o.value)).toEqual([...SUPPORTED_LOCALES]);
    expect(select.value).toBe("en");
    expect(select.options[1]?.textContent).toBe("Spanish (español)");
    expect(container.textContent).toContain("machine-translated with AI");
    expect(container.textContent).toContain("Needs an AI provider");
    expect(labelled(container, "Translate reviews for shoppers").getAttribute("aria-checked")).toBe(
      "false",
    );
  });

  it("leaves both fields absent from the proposal when the merchant touches neither", async () => {
    const { container, planProfile } = await show(vi.fn());
    // Another setting changes, so the review button is enabled.
    click(labelled(container, "Photos and video"));
    click(byText(container, "button", "Review changes"));
    await settle();
    const proposal = planProfile.mock.calls[0]?.[0] as { widgets: Record<string, unknown> };
    expect(proposal.widgets).not.toHaveProperty("autoTranslate");
    expect(proposal.widgets).not.toHaveProperty("defaultLocale");
  });

  it("writes autoTranslate and defaultLocale into the proposed widgets section", async () => {
    const { container, planProfile } = await show(vi.fn());
    click(labelled(container, "Translate reviews for shoppers"));
    selectValue(labelled<HTMLSelectElement>(container, "Default language"), "de");
    expect(labelled(container, "Translate reviews for shoppers").getAttribute("aria-checked")).toBe(
      "true",
    );
    click(byText(container, "button", "Review changes"));
    await settle();
    const proposal = planProfile.mock.calls[0]?.[0] as { widgets: Record<string, unknown> };
    expect(proposal.widgets).toMatchObject({
      autoTranslate: true,
      defaultLocale: "de",
      pageSize: DEFAULT_REVIEWS_PROFILE.widgets.pageSize,
    });
  });

  it("names the new settings in the change summary", () => {
    expect(
      describeChange({ path: "widgets.autoTranslate", op: "add", before: undefined, after: true }),
    ).toMatchObject({ label: "Translate reviews for shoppers", after: "On" });
    expect(
      describeChange({ path: "widgets.defaultLocale", op: "change", before: "en", after: "de" })
        .label,
    ).toBe("Default language");
  });
});

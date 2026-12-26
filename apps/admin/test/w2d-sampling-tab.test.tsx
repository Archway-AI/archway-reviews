// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { SamplingTab, disclosureProblemCopy } from "../src/studio/views/catalog/SamplingTab.tsx";
import { byText, click, mount, setValue, settle } from "./dom-harness.tsx";

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

function open() {
  const client = createSampleReviewsAdminClient({ now: () => new Date("2026-12-01T12:00:00Z") });
  const view = mount(<SamplingTab />, { client });
  mounted.push(view);
  return { client, view };
}

function field(root: ParentNode, label: string): HTMLInputElement | HTMLTextAreaElement {
  const found = [...root.querySelectorAll("label")].find((l) => l.textContent?.trim() === label);
  const id = found?.getAttribute("for");
  const element = id ? document.getElementById(id) : null;
  if (!(element instanceof HTMLInputElement) && !(element instanceof HTMLTextAreaElement)) {
    throw new Error(`No field labelled ${label}`);
  }
  return element;
}

describe("disclosure lint copy", () => {
  it("accepts the standard text and explains a gated or missing disclosure", () => {
    expect(
      disclosureProblemCopy("Received free product in exchange for an honest review"),
    ).toBeNull();
    expect(disclosureProblemCopy("Thanks for your time")).toMatch(/free/);
    expect(disclosureProblemCopy("Received free product. Please leave a 5 star review.")).toMatch(
      /positive|filtered/,
    );
  });
});

describe("sampling tab", () => {
  it("starts empty, creates a campaign and shows the funnel with a display-only average", async () => {
    const { client, view } = open();
    await settle();
    expect(view.container.textContent).toContain("No sampling campaigns yet.");

    setValue(field(view.container, "Campaign name"), "Spring seeding");
    setValue(field(view.container, "Product IDs"), "sku-walnut-tray");
    click(byText(view.container, "button", "Create campaign"));
    await settle();

    expect(await client.listSamplingCampaigns()).toHaveLength(1);
    expect(view.container.textContent).toContain("Spring seeding");
    expect(view.container.textContent).toContain("Average rating (display only)");
    expect(view.container.textContent).not.toContain("No sampling campaigns yet.");
    // KPI figures use tabular numbers, so columns of counts line up.
    const figures = view.container.querySelectorAll("[data-sampling-metrics] dd");
    expect(figures).toHaveLength(6);
    for (const dd of figures) expect(dd.classList.contains("tabular-nums")).toBe(true);
  });

  it("blocks a disclosure that asks for a positive review", async () => {
    const { view } = open();
    await settle();
    setValue(field(view.container, "Campaign name"), "Gated");
    setValue(field(view.container, "Product IDs"), "sku-walnut-tray");
    setValue(
      field(view.container, "Free product disclosure"),
      "Received free product. Please leave a 5 star review.",
    );
    expect(view.container.textContent).toMatch(/positive|filtered/);
    const create = byText<HTMLButtonElement>(view.container, "button", "Create campaign");
    expect(create.disabled).toBe(true);
  });

  it("activates a campaign, enrolls pasted recipients and marks one shipped", async () => {
    const { client, view } = open();
    await settle();
    setValue(field(view.container, "Campaign name"), "Roster");
    setValue(field(view.container, "Product IDs"), "sku-walnut-tray");
    click(byText(view.container, "button", "Create campaign"));
    await settle();

    click(byText(view.container, "button", "Activate"));
    await settle();
    click(byText(view.container, "button", "Recipients"));
    await settle();

    setValue(
      field(view.container, "Add recipients"),
      "email,productId,orderReference\na@example.com,sku-walnut-tray,o-1\nb@example.com,sku-walnut-tray",
    );
    click(byText(view.container, "button", "Add 2 recipients"));
    await settle();

    const [campaign] = await client.listSamplingCampaigns();
    const roster = await client.listSamplingRecipients(campaign!.id);
    expect(roster).toHaveLength(2);
    expect(campaign?.status).toBe("active");

    const box = view.container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (!box) throw new Error("no recipient checkbox");
    click(box);
    click(byText(view.container, "button", "Mark 1 shipped"));
    await settle();
    const after = await client.listSamplingRecipients(campaign!.id);
    expect(after.filter((r) => r.status === "shipped")).toHaveLength(1);
  });

  it("refuses more than 500 pasted rows before sending", async () => {
    const { client, view } = open();
    await settle();
    setValue(field(view.container, "Campaign name"), "Big");
    setValue(field(view.container, "Product IDs"), "sku-walnut-tray");
    click(byText(view.container, "button", "Create campaign"));
    await settle();
    click(byText(view.container, "button", "Recipients"));
    await settle();
    const lines = Array.from({ length: 501 }, (_, i) => `u${i}@example.com,sku-walnut-tray`).join(
      "\n",
    );
    setValue(field(view.container, "Add recipients"), lines);
    expect(view.container.textContent).toContain("Add at most 500 at a time.");
    expect(byText<HTMLButtonElement>(view.container, "button", "Add 501 recipients").disabled).toBe(
      true,
    );
    const [campaign] = await client.listSamplingCampaigns();
    expect(await client.listSamplingRecipients(campaign!.id)).toHaveLength(0);
  });
});

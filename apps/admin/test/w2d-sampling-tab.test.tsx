// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { SamplingTab, disclosureProblemCopy } from "../src/studio/views/catalog/SamplingTab.tsx";
import { byText, click, mount, setValue, settle } from "./dom-harness.tsx";

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;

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

function radio(root: ParentNode, label: string): HTMLInputElement {
  const found = [...root.querySelectorAll("label")].find((l) => l.textContent?.trim() === label);
  const input = found?.querySelector("input[type=radio]");
  if (!(input instanceof HTMLInputElement)) throw new Error(`No radio labelled ${label}`);
  return input;
}

const previews = () =>
  [...document.querySelectorAll("[data-disclosure-preview]")].map((p) => p.textContent);

describe("disclosure lint copy", () => {
  it("accepts vetted presets and explains missing, unapproved or gated disclosures", () => {
    expect(
      disclosureProblemCopy("Received free product in exchange for an honest review"),
    ).toBeNull();
    expect(disclosureProblemCopy("Thanks for your time")).toMatch(/free/);
    expect(disclosureProblemCopy("Received a free product from the team for testing.")).toMatch(
      /vetted FTC 16 CFR 465\.5/,
    );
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

    expect(document.querySelector("[role=dialog]")).toBeNull();
    click(byText(view.container, "button", "New campaign"));
    await settle();
    setValue(field(document, "Name"), "Spring seeding");
    setValue(field(document, "Product IDs"), "sku-walnut-tray");
    click(byText(document.body, "button", "Create campaign"));
    await settle();

    expect(await client.listSamplingCampaigns()).toHaveLength(1);
    expect(view.container.textContent).toContain("Spring seeding");
    expect(view.container.querySelector('table[aria-label="Campaigns"]')?.textContent).toContain(
      "Walnut serving tray",
    );
    expect(view.container.textContent).toContain("Average rating (display only)");
    expect(view.container.textContent).not.toContain("No sampling campaigns yet.");
    const table = view.container.querySelector('table[aria-label="Campaigns"]');
    for (const heading of ["Enrolled", "Sent", "Asked", "Reviewed", "Stopped"])
      expect(table?.textContent).toContain(heading);
  });

  it("locks campaign disclosures to the four vetted FTC presets with no free-text bypass", async () => {
    const { client, view } = open();
    await settle();
    expect(document.querySelector("[role=dialog]")).toBeNull();
    click(byText(view.container, "button", "New campaign"));
    await settle();
    expect(() => radio(document, "Custom")).toThrow();
    expect(() => field(document, "Disclosure text")).toThrow();
    click(radio(document, "Free product, shipping paid separately"));
    const shippingPaid =
      "Reviewer received a free product in exchange for an honest review (reviewer paid shipping only).";
    expect(previews()[0]).toContain(shippingPaid);
    setValue(field(document, "Name"), "Shipping paid");
    setValue(field(document, "Product IDs"), "sku-walnut-tray");
    click(byText(document.body, "button", "Create campaign"));
    await settle();
    const [campaign] = await client.listSamplingCampaigns();
    expect(campaign?.disclosureText).toBe(shippingPaid);
  });

  it("creates a campaign with the chosen FTC preset and previews what shoppers see", async () => {
    const { client, view } = open();
    await settle();
    click(byText(view.container, "button", "New campaign"));
    await settle();
    expect(previews()).toEqual([
      "Invitation email and sample formReceived free product in exchange for an honest review",
      "Badge on every review from this campaignReceived free product in exchange for an honest review",
    ]);
    expect(() => field(document, "Disclosure text")).toThrow();
    click(radio(document, "Complimentary sample"));
    const complimentary =
      "Reviewer received a complimentary product sample in exchange for an honest review.";
    expect(previews()[0]).toContain(complimentary);
    expect(previews()[1]).toContain("Received free product in exchange for an honest review");
    setValue(field(document, "Name"), "Preset");
    setValue(field(document, "Product IDs"), "sku-walnut-tray");
    click(byText(document.body, "button", "Create campaign"));
    await settle();
    const [campaign] = await client.listSamplingCampaigns();
    expect(campaign?.disclosureText).toBe(complimentary);
  });

  it("activates a campaign, enrolls pasted recipients and marks one shipped", async () => {
    const { client, view } = open();
    await settle();
    expect(document.querySelector("[role=dialog]")).toBeNull();
    click(byText(view.container, "button", "New campaign"));
    await settle();
    setValue(field(document, "Name"), "Roster");
    setValue(field(document, "Product IDs"), "sku-walnut-tray");
    click(byText(document.body, "button", "Create campaign"));
    await settle();

    click(byText(view.container, "button", "Activate"));
    await settle();
    click(byText(document.body, "button", "Add people"));
    await settle();

    setValue(field(document, "Recipients"), "a@example.com,sku-walnut-tray\nb@example.com");
    expect(document.body.textContent).toContain("Person 2");
    expect(byText<HTMLButtonElement>(document.body, "button", "Add 2 recipients").disabled).toBe(
      true,
    );
    setValue(
      field(document, "Recipients"),
      "email,productId,orderReference\na@example.com,sku-walnut-tray,o-1\nb@example.com,sku-walnut-tray",
    );
    click(byText(document.body, "button", "Add 2 recipients"));
    await settle();

    expect(document.body.textContent).toContain("2 added");
    expect(document.querySelector('[role="status"] strong')?.textContent).toContain("2 added");
    click(byText(document.body, "button", "Cancel"));
    await settle();
    const [campaign] = await client.listSamplingCampaigns();
    const roster = await client.listSamplingRecipients(campaign!.id);
    expect(roster).toHaveLength(2);
    const recipients = view.container.querySelector('table[aria-label="Recipients"]')!;
    expect(recipients.textContent).toContain("Person 1");
    expect(recipients.querySelector('[role="checkbox"]')).toBeNull();
    click(byText(view.container, "button", "Select people"));
    expect(recipients.querySelector('[role="checkbox"]')?.getAttribute("aria-label")).toBe(
      "Select Person 1",
    );
    expect(recipients.querySelector("details")?.textContent).toContain(roster[0]!.id);
    const figures = [
      ...view.container.querySelectorAll('table[aria-label="Campaigns"] tbody tr:first-child td'),
    ].slice(-5);
    expect(figures.map((cell) => cell.textContent?.replace(/^(Sent|Asked|Stopped)/, ""))).toEqual([
      "2",
      "0",
      "0",
      "0",
      "0",
    ]);
    for (const cell of figures) expect(cell.closest(".tabular-nums")).toBeTruthy();
    expect(view.container.textContent).toContain("Completion");
    expect(view.container.textContent).toContain("Stop asking");
    expect(campaign?.status).toBe("active");

    const box = view.container.querySelector<HTMLButtonElement>('[role="checkbox"]');
    if (!box) throw new Error("no recipient checkbox");
    click(box);
    click(byText(view.container, "button", "Mark 1 shipped"));
    await settle();
    expect(
      (await client.listSamplingRecipients(campaign!.id)).some((r) => r.status === "shipped"),
    ).toBe(false);
    expect(dialog().textContent).toContain("invitation");
    click(byText(dialog(), "button", "Mark shipped"));
    await settle();
    const after = await client.listSamplingRecipients(campaign!.id);
    expect(after.filter((r) => r.status === "shipped")).toHaveLength(1);
    click(byText(view.container, "button", "Stop asking"));
    expect(dialog().textContent).toContain("Future invitations stop for");
    click(byText(dialog(), "button", "Cancel"));
    expect(
      (await client.listSamplingRecipients(campaign!.id)).some((r) => r.status === "opted_out"),
    ).toBe(false);
    click(byText(view.container, "button", "Stop asking"));
    click(byText(dialog(), "button", "Stop asking"));
    await settle();
    expect(
      (await client.listSamplingRecipients(campaign!.id)).filter((r) => r.status === "opted_out"),
    ).toHaveLength(1);
  });

  it("refuses more than 500 pasted rows before sending", async () => {
    const { client, view } = open();
    await settle();
    expect(document.querySelector("[role=dialog]")).toBeNull();
    click(byText(view.container, "button", "New campaign"));
    await settle();
    setValue(field(document, "Name"), "Big");
    setValue(field(document, "Product IDs"), "sku-walnut-tray");
    click(byText(document.body, "button", "Create campaign"));
    await settle();
    click(byText(document.body, "button", "Add people"));
    await settle();
    const lines = Array.from({ length: 501 }, (_, i) => `u${i}@example.com,sku-walnut-tray`).join(
      "\n",
    );
    setValue(field(document, "Recipients"), lines);
    expect(document.body.textContent).toContain("Add at most 500 at a time.");
    expect(byText<HTMLButtonElement>(document.body, "button", "Add 501 recipients").disabled).toBe(
      true,
    );
    const [campaign] = await client.listSamplingCampaigns();
    expect(await client.listSamplingRecipients(campaign!.id)).toHaveLength(0);
  });
});

// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { ReviewsAdminApiError } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { ModerationPanel } from "../src/studio/views/settings/ModerationPanel.tsx";
import { byText, click, mount, settle, chooseOption, optionLabels } from "./dom-harness.tsx";

it("weights published shares by decisions and keeps the 90-day summary separate from the comparison", async () => {
  const client = createSampleReviewsAdminClient();
  const report = await client.getIntegrityReport();
  const read = vi.spyOn(client, "getIntegrityReport").mockResolvedValue({
    ...report,
    countsRedacted: false,
    low: { ...report.low, total: 30, decided: 30, publishedShare: 0.5 },
    high: { ...report.high, total: 70, decided: 70, publishedShare: 1 },
  });
  const view = mount(<ModerationPanel />, { client });
  try {
    await settle();
    expect(view.container.textContent).toContain("Last 90 days");
    expect(view.container.textContent).toContain("85%");
    click(byText(view.container, "button", "Open report"));
    await settle();
    expect(view.container.textContent).toContain("1 to 3 stars");
    const menus = view.container.querySelectorAll<HTMLButtonElement>('[role="combobox"]');
    expect(optionLabels(menus[0]!)).toEqual(
      Array.from({ length: 336 }, (_, i) => (i === 0 ? "1 hour" : i + 1 + " hours")),
    );
    expect(optionLabels(menus[1]!)).toEqual(
      Array.from({ length: 14 }, (_, i) => (i === 0 ? "1 day" : i + 1 + " days")),
    );
    chooseOption(menus[0]!, "336 hours");
    chooseOption(menus[1]!, "1 day");
    expect(menus[0]!.textContent).toContain("336 hours");
    expect(menus[1]!.textContent).toContain("1 day");
    chooseOption(menus[2]!, "Last 7 days");
    await settle();
    const range = read.mock.calls.at(-1)![0]!;
    expect(Date.parse(range.to!) - Date.parse(range.from!)).toBe(7 * 86400000);
    expect(view.container.textContent).toContain("Last 90 days");
  } finally {
    view.unmount();
  }
});

it("keeps denied fairness reads visible with the period menu", async () => {
  const client = createSampleReviewsAdminClient();
  client.getIntegrityReport = async () => {
    throw new ReviewsAdminApiError(403, "actor_not_allowed", "denied");
  };
  const view = mount(<ModerationPanel />, { client });
  try {
    await settle();
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain(
      "Ask a store admin about access",
    );
    expect(view.container.textContent).toContain("Last 30 days");
  } finally {
    view.unmount();
  }
});

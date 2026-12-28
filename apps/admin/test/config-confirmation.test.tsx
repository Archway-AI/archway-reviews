// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { ReviewsAdminApiError } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { ConfigPanel } from "../src/studio/views/settings/ConfigPanel.tsx";
import { byText, click, mount, setValue, settle } from "./dom-harness.tsx";

it("confirms the checked settings file and refuses to reapply a stale comparison", async () => {
  const applyConfigV1 = vi
    .fn()
    .mockRejectedValue(new ReviewsAdminApiError(409, "REVISION_CONFLICT", "stale"));
  const view = mount(<ConfigPanel />, {
    client: { ...createSampleReviewsAdminClient(), applyConfigV1 },
  });
  try {
    await settle();
    const area = view.container.querySelector("textarea")!;
    setValue(
      area,
      area.value.replace(/: (true|false)/, (v) => (v === ": true" ? ": false" : ": true")),
    );
    click(byText(view.container, "button", "Check"));
    await settle();
    expect(applyConfigV1).not.toHaveBeenCalled();
    click(byText(view.container, "button", "Save"));
    const panel = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(panel.textContent).toContain("Apply these settings?");
    expect(applyConfigV1).not.toHaveBeenCalled();
    click(byText(panel, "button", "Apply"));
    await settle();
    expect(applyConfigV1).toHaveBeenCalledTimes(1);
    expect(panel.textContent).toContain("Check the settings again");
    expect(panel.textContent).toContain("Reload");
    expect(view.runtime.notify).not.toHaveBeenCalled();
    expect(byText(panel, "button", "Apply").hasAttribute("disabled")).toBe(true);
  } finally {
    view.unmount();
  }
});

it("keeps a failed request delay check next to the editor until the text changes", async () => {
  const view = mount(<ConfigPanel />, { client: createSampleReviewsAdminClient() });
  try {
    await settle();
    const area = view.container.querySelector("textarea")!;
    const doc = JSON.parse(area.value);
    doc.resources.request_policy.delay_days = 400;
    setValue(area, JSON.stringify(doc));
    click(byText(view.container, "button", "Check"));
    await settle();
    expect(view.container.querySelector("[data-check-error]")?.textContent).toContain("365");
    expect(view.runtime.notify).not.toHaveBeenCalled();
    setValue(area, JSON.stringify({ ...doc, resources: {} }));
    expect(view.container.querySelector("[data-check-error]")).toBeNull();
  } finally {
    view.unmount();
  }
});

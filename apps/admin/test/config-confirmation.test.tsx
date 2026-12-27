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

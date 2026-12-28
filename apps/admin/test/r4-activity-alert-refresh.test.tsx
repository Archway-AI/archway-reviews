// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import type { ReviewsAdminClient } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import {
  ACTIVITY_RESOURCE_KEYS,
  activeAlertState,
  ActivityView,
} from "../src/studio/views/ActivityView.tsx";
import { byText, click, deferred, mount, settle } from "./dom-harness.tsx";

const sample = createSampleReviewsAdminClient({ now: () => new Date("2026-12-01T12:00:00Z") });

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

type Alerts = Awaited<ReturnType<ReviewsAdminClient["getModerationAlerts"]>>;

async function sampleAlert() {
  const [alert] = await sample.getModerationAlerts({ activeOnly: false });
  if (!alert) throw new Error("sample has no alerts");
  return alert;
}

async function openActivity(refresh: Promise<Alerts>) {
  const alert = await sampleAlert();
  const view = mount(<ActivityView />, {
    client: { ...sample, getModerationAlerts: async () => refresh },
    preload: new Map<string, unknown>([
      [ACTIVITY_RESOURCE_KEYS.alerts, [{ ...alert, active: false }]],
    ]),
  });
  mounted.push(view);
  await settle();
  return { ...view, alert };
}

describe("P2-6 Activity never shows a false Resolved while alerts refresh", () => {
  it("says Checking status while the refresh is in flight over a cached resolved alert", async () => {
    const gate = deferred<Alerts>();
    const { container, alert } = await openActivity(gate.promise);
    expect(container.textContent).toContain("Checking status");
    expect(container.textContent).not.toContain("Resolved");
    gate.resolve([{ ...alert, active: false }]);
    await settle();
    expect(container.textContent).toContain("Resolved");
    expect(container.textContent).not.toContain("Checking status");
  });

  it("shows the alert as needing a decision when the refresh says it is active", async () => {
    const gate = deferred<Alerts>();
    const { container, alert } = await openActivity(gate.promise);
    gate.resolve([{ ...alert, active: true }]);
    await settle();
    expect(container.textContent).toContain("Needs a decision");
    expect(container.textContent).not.toContain("Resolved");
  });

  it("says Status unavailable when the refresh fails over a cached resolved alert", async () => {
    const gate = deferred<Alerts>();
    const { container } = await openActivity(gate.promise);
    gate.reject(new Error("offline"));
    await settle();
    expect(container.textContent).toContain("Status unavailable");
    expect(container.textContent).not.toContain("Resolved");
  });
});

describe("P2-6 activeAlertState", () => {
  const ready = { status: "ready", refreshing: false, refreshError: null } as const;

  it("is loading while refreshing and unavailable after a failed refresh", () => {
    expect(activeAlertState({ ...ready, refreshing: true })).toBe("loading");
    expect(activeAlertState({ ...ready, refreshError: new Error("down") })).toBe("error");
    expect(activeAlertState({ status: "loading" })).toBe("loading");
    expect(activeAlertState({ status: "error" })).toBe("error");
    expect(activeAlertState({ status: "error", refreshing: true })).toBe("loading");
  });

  it("trusts each alert's flag only after a settled, error-free read", () => {
    expect(activeAlertState(ready)).toBe("ready");
  });
});

it("opens the failed retail attempt with its reason and response", async () => {
  const { container } = await openActivity(Promise.resolve([]));
  const row = byText(container, "tr", /Retail delivery failed/);
  click(byText(row, "button", "Open"));
  await settle();
  expect(row.textContent).toContain("Will try again");
  const panel = document.querySelector('[role="dialog"]');
  expect(panel?.textContent).toContain("Partner endpoint returned 502");
  expect(panel?.textContent).toContain("Last response: 502");
});

it("starts with six activities and focuses the first new row after Show more", async () => {
  const { container } = await openActivity(sample.getModerationAlerts({ activeOnly: false }));
  const rows = () => container.querySelectorAll("tbody tr").length;
  expect(rows()).toBe(6);
  for (const row of container.querySelectorAll("tbody tr")) {
    expect(row.querySelector("td:first-child span")?.classList.contains("whitespace-nowrap")).toBe(
      true,
    );
  }
  const more = byText(container, "button", "Show more");
  more.focus();
  click(more);
  await settle();
  expect(rows()).toBeGreaterThan(6);
  expect(document.activeElement).toBe(container.querySelectorAll("tbody tr")[6]);
});

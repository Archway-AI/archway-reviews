// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewsAdminApiError } from "../src/client.ts";
import type { ReviewsAdminClient } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { TenantContext } from "../src/studio/runtime.tsx";
import { ACTIVITY_RESOURCE_KEYS, ActivityView } from "../src/studio/views/ActivityView.tsx";
import { byText, click, deferred, mount, settle } from "./dom-harness.tsx";

const sample = createSampleReviewsAdminClient({ now: () => new Date("2026-12-01T12:00:00Z") });

type Alerts = Awaited<ReturnType<ReviewsAdminClient["getModerationAlerts"]>>;

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

async function sampleAlert() {
  const [alert] = await sample.getModerationAlerts({ activeOnly: false });
  if (!alert) throw new Error("sample has no alerts");
  return alert;
}

function open(
  getModerationAlerts: ReviewsAdminClient["getModerationAlerts"],
  preload?: ReadonlyMap<string, unknown>,
) {
  const view = mount(<ActivityView />, {
    client: { ...sample, getModerationAlerts },
    ...(preload ? { preload } : {}),
  });
  mounted.push(view);
  return view;
}

const alertRows = (container: HTMLElement) => [
  ...container.querySelectorAll<HTMLElement>('[data-activity-kind="alert"]'),
];
const statusCount = (container: HTMLElement, status: string) =>
  alertRows(container).filter((row) => row.textContent?.includes(status)).length;

const activityForTenant = (tenantId: string) => (
  <TenantContext
    value={{
      state: "verified",
      tenantId,
      store: { name: tenantId, domain: `${tenantId}.example.com`, timezone: null },
    }}
  >
    <ActivityView />
  </TenantContext>
);

describe("R7 P2-02 Activity reads alert status from one full-history query", () => {
  it("does not show another store's moderation history on a failed request", async () => {
    const getModerationAlerts = vi
      .fn()
      .mockResolvedValueOnce([await sampleAlert()])
      .mockRejectedValue(new Error("Offline"));
    const view = mount(activityForTenant("A"), { client: { ...sample, getModerationAlerts } });
    mounted.push(view);
    await settle();
    expect(alertRows(view.container)).toHaveLength(1);
    view.rerender(activityForTenant("B"));
    expect(alertRows(view.container)).toHaveLength(0);
    await settle();
    expect(getModerationAlerts).toHaveBeenCalledTimes(2);
    expect(alertRows(view.container)).toHaveLength(0);
  });
  it("labels every alert on a full 100-row page from its own active flag", async () => {
    const alert = await sampleAlert();
    const page: Alerts = Array.from({ length: 100 }, (_, index) => ({
      ...alert,
      id: `alert-${index}`,
      triggeredAt: new Date(Date.UTC(2026, 10, 30, 12, 0) - index * 60_000),
      active: index !== 0,
    }));
    const getModerationAlerts = vi.fn(async () => page);
    const { container } = open(getModerationAlerts);
    await settle();

    expect(getModerationAlerts.mock.calls).toEqual([[{ activeOnly: false }]]);
    for (let i = 0; i < Math.ceil(100 / 25); i++) click(byText(container, "button", "Show more"));
    expect(alertRows(container)).toHaveLength(100);
    expect(statusCount(container, "Needs a decision")).toBe(99);
    expect(statusCount(container, "Resolved")).toBe(1);
    expect(alertRows(container)[0]?.textContent).toContain("Resolved");
    expect(alertRows(container)[99]?.textContent).toContain("Needs a decision");
  });

  it("says Checking status while a retry refreshes cached alerts, then trusts the fresh flag", async () => {
    const alert = await sampleAlert();
    const replies = [deferred<Alerts>(), deferred<Alerts>()];
    const getModerationAlerts = vi.fn(
      () => (replies.shift() as { promise: Promise<Alerts> }).promise,
    );
    const pending = [...replies];
    const { container } = open(
      getModerationAlerts,
      new Map([[ACTIVITY_RESOURCE_KEYS.alerts, [{ ...alert, active: false }]]]),
    );
    await settle();
    expect(container.textContent).toContain("Checking status");
    expect(container.textContent).not.toContain("Resolved");

    pending[0]?.reject(new Error("offline"));
    await settle();
    expect(container.textContent).toContain("Status unavailable");
    expect(container.textContent).toContain("The status of moderation alerts could not load.");
    expect(container.textContent).not.toContain("Resolved");

    click(byText(container, "button", "Try again"));
    await settle();
    expect(container.textContent).toContain("Checking status");
    expect(container.textContent).not.toContain("Status unavailable");

    pending[1]?.resolve([{ ...alert, active: true }]);
    await settle();
    expect(container.textContent).toContain("Needs a decision");
    expect(container.textContent).not.toContain("Checking status");
    expect(container.textContent).not.toContain("Couldn't load");
    expect(getModerationAlerts.mock.calls).toEqual([
      [{ activeOnly: false }],
      [{ activeOnly: false }],
    ]);
  });

  it("recovers a failed first load with the same single query", async () => {
    const alert = await sampleAlert();
    const getModerationAlerts = vi
      .fn<ReviewsAdminClient["getModerationAlerts"]>()
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValueOnce([{ ...alert, active: false }]);
    const { container } = open(getModerationAlerts);
    await settle();
    expect(container.textContent).toContain("Review reminders could not load.");

    click(byText(container, "button", "Try again"));
    await settle();
    expect(container.textContent).toContain("Resolved");
    expect(container.textContent).not.toContain("Couldn't load");
    expect(getModerationAlerts.mock.calls).toEqual([
      [{ activeOnly: false }],
      [{ activeOnly: false }],
    ]);
  });
});

it("shows a permission refusal without offering to repeat the forbidden read", async () => {
  const { container } = open(async () => {
    throw new ReviewsAdminApiError(403, "forbidden", "Forbidden");
  });
  await settle();
  const alert = container.querySelector('[role="alert"]')!;
  expect(alert.textContent).toContain("could not load");
  expect(alert.querySelector("details")).toBeNull();
  expect(alert.textContent).not.toContain("Try again");
});

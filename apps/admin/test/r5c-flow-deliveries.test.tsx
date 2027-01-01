// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewsAdminApiError, type ActorRole } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { IntegrationsPanel } from "../src/studio/views/settings/IntegrationsPanel.tsx";
import { click, mount, runtimeFor, settle } from "./dom-harness.tsx";

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const NOW = new Date("2026-03-04T12:00:00.000Z");

async function open(role: ActorRole = "lead") {
  const client = createSampleReviewsAdminClient({ now: () => NOW });
  const realSetup = client.getSetupStatus.bind(client);
  vi.spyOn(client, "getSetupStatus").mockImplementation(async () => ({
    ...(await realSetup()),
    actorRole: role,
  }));
  const list = vi.spyOn(client, "listFlowDeliveries");
  const replay = vi.spyOn(client, "replayFlowDelivery");
  const runtime = runtimeFor(client);
  const view = mount(<IntegrationsPanel />, { runtime });
  mounted.push(view);
  await settle();
  await settle();
  return { client, list, replay, runtime, root: view.container };
}

const row = (root: ParentNode, id: string) =>
  root.querySelector<HTMLElement>(`[data-flow-delivery="${id}"]`);
const badge = (root: ParentNode, id: string) =>
  row(root, id)?.querySelector("[data-flow-delivery-status]")?.textContent;
const replayButton = (root: ParentNode, id: string) =>
  root.querySelector<HTMLButtonElement>(`[data-flow-delivery-replay="${id}"]`);

describe("Flow trigger deliveries", () => {
  it("lists each delivery with its trigger, attempts and last error", async () => {
    const { root } = await open();
    const failed = row(root, "fd-3")!;
    expect(failed.querySelector("code")?.textContent).toBe("review-published");
    expect(failed.textContent).toContain("Shopify answered 502");
    expect(failed.querySelectorAll("td")[2]?.textContent).toContain("2");
    expect(row(root, "fd-5")!.querySelectorAll("td")[2]?.textContent).toContain("6");
    expect(row(root, "fd-1")!.textContent).toContain("—");
  });

  it.each([
    ["fd-1", "delivered", "Delivered"],
    ["fd-2", "pending", "Pending"],
    ["fd-3", "failed", "Failed"],
    ["fd-4", "skipped_missing_fields", "Skipped: missing fields"],
    ["fd-5", "dead_letter", "Dead letter"],
  ])("badges %s as %s", async (id, status, label) => {
    const { root } = await open();
    expect(badge(root, id)).toBe(label);
    expect(
      row(root, id)!
        .querySelector("[data-flow-delivery-status]")!
        .getAttribute("data-flow-delivery-status"),
    ).toBe(status);
  });

  it("offers Replay only on failed and dead-lettered deliveries", async () => {
    const { root } = await open();
    expect(replayButton(root, "fd-3")).not.toBeNull();
    expect(replayButton(root, "fd-5")).not.toBeNull();
    for (const id of ["fd-1", "fd-2", "fd-4"]) expect(replayButton(root, id)).toBeNull();
  });

  it("replays the chosen delivery, says so, and reloads the list", async () => {
    const { root, list, replay, runtime } = await open();
    expect(list).toHaveBeenCalledTimes(1);
    click(replayButton(root, "fd-5")!);
    await settle();
    await settle();
    expect(replay).toHaveBeenCalledTimes(1);
    expect(replay).toHaveBeenCalledWith("fd-5");
    expect(runtime.notify).toHaveBeenCalledWith(
      expect.objectContaining({ tone: "ok", title: "Delivery queued to send again" }),
    );
    expect(list.mock.calls.length).toBeGreaterThan(1);
    expect(badge(root, "fd-5")).toBe("Pending");
    expect(replayButton(root, "fd-5")).toBeNull();
    expect(replayButton(root, "fd-3")).not.toBeNull();
  });

  it("shows the failure and keeps the row when a replay is refused", async () => {
    const { root, replay, runtime, list } = await open();
    replay.mockRejectedValueOnce(new ReviewsAdminApiError(409, "command_conflict", "no"));
    click(replayButton(root, "fd-3")!);
    await settle();
    await settle();
    expect(runtime.notify).toHaveBeenCalledWith(expect.objectContaining({ tone: "err" }));
    expect(list).toHaveBeenCalledTimes(1);
    expect(badge(root, "fd-3")).toBe("Failed");
  });

  it("disables Replay for a moderator and never calls the API", async () => {
    const { root, replay } = await open("moderator");
    const button = replayButton(root, "fd-3");
    expect(button?.disabled).toBe(true);
    expect(replayButton(root, "fd-5")?.disabled).toBe(true);
    click(button!);
    await settle();
    expect(replay).not.toHaveBeenCalled();
    expect(root.textContent).toContain("Store lead permission is required to replay a delivery");
  });

  it("enables Replay for a lead with no lead-only notice", async () => {
    const { root } = await open("lead");
    expect(replayButton(root, "fd-3")?.disabled).toBe(false);
    expect(root.textContent).not.toContain("required to replay a delivery");
  });
});

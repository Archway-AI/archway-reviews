// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ReviewsAdminApiError,
  type IntegrationDeliverySnapshot,
  type ReviewsAdminClient,
} from "../src/client.ts";
import { TenantContext, type TenantBinding } from "../src/studio/runtime.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { DeliverySnapshot } from "../src/studio/views/settings/DeliverySnapshot.tsx";
import { byText, click, deferred, mount, runtimeFor, settle } from "./dom-harness.tsx";

const sample = createSampleReviewsAdminClient();
const store = { name: "North", domain: "north.example", timezone: "America/Chicago" };
const verified: TenantBinding = { state: "verified", tenantId: "north", store };
const mounted: ReturnType<typeof mount>[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
  vi.restoreAllMocks();
});

function render(
  tenant: TenantBinding = verified,
  kind: IntegrationDeliverySnapshot["kind"] = "klaviyo",
) {
  return (
    <TenantContext value={tenant}>
      <DeliverySnapshot kind={kind} />
    </TenantContext>
  );
}

async function open(
  load: ReviewsAdminClient["exportIntegrationDeliveries"],
  tenant: TenantBinding = verified,
) {
  const runtime = runtimeFor({ exportIntegrationDeliveries: load });
  const view = mount(render(tenant), {
    runtime: { ...runtime, session: { ...runtime.session, mode: "live" } },
  });
  mounted.push(view);
  const files: Blob[] = [];
  vi.spyOn(URL, "createObjectURL").mockImplementation((file) => {
    files.push(file as Blob);
    return "blob:deliveries";
  });
  const names: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    names.push(this.download);
  });
  await settle();
  return {
    ...view,
    files,
    names,
    button: () => byText<HTMLButtonElement>(view.container, "button", "Export deliveries"),
  };
}

describe("Recent connector deliveries", () => {
  it("downloads only on request, in the selected scope, and labels a capped result", async () => {
    const snapshot = await sample.exportIntegrationDeliveries("klaviyo");
    const result = {
      ...snapshot,
      deliveries: Array.from({ length: 200 }, () => snapshot.deliveries[0]!),
      truncated: true,
    };
    const request = deferred<IntegrationDeliverySnapshot>();
    const load = vi.fn(() => request.promise);
    const view = await open(load);
    expect(load).not.toHaveBeenCalled();
    click(view.button());
    expect(view.button().disabled).toBe(true);
    click(view.button());
    expect(load).toHaveBeenCalledExactlyOnceWith("klaviyo");
    request.resolve(result);
    await settle();
    expect(view.names).toEqual(["connector-deliveries-klaviyo.json"]);
    expect(view.files[0]?.type).toBe("application/json");
    expect(await view.files[0]?.text()).toBe(JSON.stringify(result));
    expect(view.container.textContent).toContain("Older records are excluded");
    expect(view.button().disabled).toBe(false);
  });

  it.each(["filter", "tenant", "mismatch", "unmount"] as const)(
    "discards a response after a %s change",
    async (change) => {
      const request = deferred<IntegrationDeliverySnapshot>();
      const view = await open(() => request.promise);
      click(view.button());
      if (change === "filter") view.rerender(render(verified, null));
      if (change === "tenant") view.rerender(render({ ...verified, tenantId: "south" }));
      if (change === "mismatch")
        view.rerender(render({ ...verified, state: "mismatch", expectedDomain: "south.example" }));
      if (change === "unmount") view.rerender(null);
      view.rerender(render());
      request.resolve(await sample.exportIntegrationDeliveries("klaviyo"));
      await settle();
      expect(view.files).toHaveLength(0);
      expect(view.button().disabled).toBe(false);
    },
  );

  it("withholds the action until the live store matches, including for a sample binding", async () => {
    const load = vi.fn(sample.exportIntegrationDeliveries);
    const view = await open(load, { state: "verifying", store });
    expect(view.container.querySelector("button")).toBeNull();
    view.rerender(render({ state: "sample", store }));
    expect(view.container.querySelector("button")).toBeNull();
    view.rerender(render({ ...verified, state: "mismatch", expectedDomain: "south.example" }));
    expect(view.container.querySelector("button")).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  it("fails closed for a denied, mismatched or overbroad response then allows a clean retry", async () => {
    const result = await sample.exportIntegrationDeliveries("klaviyo");
    const load = vi
      .fn(sample.exportIntegrationDeliveries)
      .mockRejectedValueOnce(new ReviewsAdminApiError(403, "actor_not_allowed", "private denial"))
      .mockResolvedValueOnce({ ...result, kind: null })
      .mockResolvedValueOnce({
        ...result,
        deliveries: result.deliveries.map((row) => ({ ...row, lastError: "private message" })),
      });
    const view = await open(load);
    for (const message of ["Only a store lead", "Could not export", "Could not export"]) {
      click(view.button());
      await settle();
      expect(view.container.textContent).toContain(message);
      expect(view.container.textContent).not.toContain("private");
      expect(view.files).toHaveLength(0);
    }
    click(view.button());
    await settle();
    expect(view.files).toHaveLength(1);
  });
});

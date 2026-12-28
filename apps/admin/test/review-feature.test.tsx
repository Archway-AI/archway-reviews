// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AdminReviewFeature, ReviewsAdminApiError } from "../src/client.ts";
import { TenantContext, type TenantBinding } from "../src/studio/runtime.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { SAMPLE_STORE } from "../src/studio/session.ts";
import { ShellDisplayContext } from "../src/studio/ui.tsx";
import { ReviewDrawer } from "../src/studio/views/reviews/ReviewDrawer.tsx";
import { byText, click, deferred, mount, settle } from "./dom-harness.tsx";

const initial = { generation: "1", revision: 1, version: 0, featured: false };
const selected = { ...initial, version: 1, featured: true };
const verified: TenantBinding = { state: "verified", tenantId: "store-a", store: SAMPLE_STORE };
const panel = () => document.body.querySelector<HTMLElement>("[data-review-feature]");
const press = (name: string) => click(byText(panel()!, "button", name));
const status = () => panel()?.querySelector('[role="status"]')?.textContent;
const mounted: { unmount(): void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

async function openDrawer() {
  const sample = createSampleReviewsAdminClient();
  const { items } = await sample.listDecidedReviews({ limit: 100 });
  const item = items.find((r) => r.id === "rev-d-208")!;
  const other = items.find((r) => r.id === "rev-d-203")!;
  const getReviewFeature = vi.fn(sample.getReviewFeature);
  const setReviewFeature = vi.fn(sample.setReviewFeature);
  const reloadList = vi.fn();
  const draw = (
    target = item,
    tenant: TenantBinding = verified,
    shadowMode = false,
    listUnavailable = false,
  ) => (
    <TenantContext value={tenant}>
      <ShellDisplayContext value={{ storeName: tenant.store.name, shadowMode }}>
        <ReviewDrawer
          item={target}
          reloadList={reloadList}
          onClose={vi.fn()}
          listUnavailable={listUnavailable}
        />
      </ShellDisplayContext>
    </TenantContext>
  );
  const view = mount(draw(), { client: { ...sample, getReviewFeature, setReviewFeature } });
  mounted.push(view);
  await settle();
  return {
    item,
    other,
    getReviewFeature,
    setReviewFeature,
    reloadList,
    draw,
    rerender: view.rerender,
  };
}

describe("store selection in the decided drawer", () => {
  it("checks on demand, shows only the approved revision and requires a separate action", async () => {
    const { item, getReviewFeature, setReviewFeature } = await openDrawer();
    expect(getReviewFeature).not.toHaveBeenCalled();
    expect(panel()?.querySelectorAll("button")).toHaveLength(1);
    press("Check selection");
    press("Check selection");
    await settle();
    expect(getReviewFeature).toHaveBeenCalledExactlyOnceWith(item.id);
    expect(status()).toBe("Not selected by the store.");
    expect(panel()?.textContent).toContain("Published revision 1");
    expect(panel()?.textContent).toContain("Beautiful tray");
    expect(panel()?.textContent).toContain(item.body);
    expect(panel()?.textContent).not.toContain("Finish wore off");
    expect(setReviewFeature).not.toHaveBeenCalled();

    press("Feature this review");
    press("Feature this review");
    await settle();
    expect(setReviewFeature).toHaveBeenCalledExactlyOnceWith(item.id, {
      ...initial,
      featured: true,
    });
    expect(status()).toBe("Selected by the store.");
    press("Remove from selection");
    await settle();
    expect(setReviewFeature).toHaveBeenLastCalledWith(item.id, { ...selected, featured: false });
    expect(status()).toBe("Not selected by the store.");
    expect(getReviewFeature).toHaveBeenCalledOnce();
  });

  it("confirms a final removal and offers only a fresh read after the change limit", async () => {
    const { item, getReviewFeature, setReviewFeature } = await openDrawer();
    const last = { ...selected, version: 2_147_483_646 };
    const removed = { ...initial, version: 2_147_483_647 };
    getReviewFeature.mockResolvedValueOnce(last).mockResolvedValueOnce(removed);
    setReviewFeature.mockResolvedValueOnce(removed);
    press("Check selection");
    await settle();
    press("Remove from selection");
    await settle();
    expect(setReviewFeature).toHaveBeenCalledExactlyOnceWith(item.id, { ...last, featured: false });
    for (const reread of [false, true]) {
      if (reread) {
        press("Check selection");
        await settle();
      }
      expect(status()).toBe("Not selected by the store.");
      expect(panel()?.textContent).toContain("reached its change limit");
      expect(panel()?.querySelectorAll("button")).toHaveLength(1);
      expect(panel()?.querySelector('[role="alert"]')).toBeNull();
    }
  });

  it("hides the panel outside a verified, current, published drawer and during shadow mode", async () => {
    const { item, getReviewFeature, draw, rerender } = await openDrawer();
    for (const node of [
      draw({ ...item, state: "unpublished" }),
      draw({ ...item, state: "rejected" }),
      draw(item, { state: "verifying", store: SAMPLE_STORE }),
      draw(item, verified, true),
      draw(item, verified, false, true),
    ]) {
      rerender(node);
      await settle();
      expect(panel()).toBeNull();
    }
    expect(getReviewFeature).not.toHaveBeenCalled();
  });

  it("never enables a change on denial, old API, failed read or a different revision", async () => {
    const { getReviewFeature, setReviewFeature, reloadList } = await openDrawer();
    getReviewFeature
      .mockRejectedValueOnce(new ReviewsAdminApiError(403, "forbidden", "private details"))
      .mockRejectedValueOnce(new ReviewsAdminApiError(404, "not_found", "private details"))
      .mockRejectedValueOnce(new Error("private details"))
      .mockResolvedValueOnce({ ...initial, revision: 2 });
    for (const message of [
      "Only store leads",
      "unavailable",
      "couldn’t check",
      "revision changed",
    ]) {
      press("Check selection");
      await settle();
      expect(panel()?.querySelector('[role="alert"]')?.textContent).toContain(message);
      expect(panel()?.textContent).not.toContain("private details");
      expect(panel()?.querySelectorAll("button")).toHaveLength(1);
    }
    press("Refresh review");
    expect(reloadList).toHaveBeenCalledOnce();
    expect(setReviewFeature).not.toHaveBeenCalled();
  });

  it("requires a fresh read after a conflict, uncertain write or inconsistent acknowledgement", async () => {
    const { getReviewFeature, setReviewFeature } = await openDrawer();
    setReviewFeature
      .mockRejectedValueOnce(new ReviewsAdminApiError(409, "stale_revision", "private details"))
      .mockRejectedValueOnce(new Error("private details"))
      .mockResolvedValueOnce({ ...selected, generation: "2" })
      .mockResolvedValueOnce({ ...selected, version: 0 })
      .mockResolvedValueOnce({ ...selected, featured: false });
    for (let attempt = 1; attempt <= 5; attempt++) {
      press("Check selection");
      await settle();
      press("Feature this review");
      await settle();
      expect(panel()?.querySelector('[role="alert"]')?.textContent).toContain(
        attempt === 1 ? "selection changed" : "couldn’t confirm",
      );
      expect(panel()?.textContent).not.toContain("private details");
      expect(panel()?.querySelectorAll("button")).toHaveLength(1);
      expect(getReviewFeature).toHaveBeenCalledTimes(attempt);
      expect(setReviewFeature).toHaveBeenCalledTimes(attempt);
    }
    getReviewFeature.mockResolvedValueOnce(selected);
    press("Check selection");
    await settle();
    expect(status()).toBe("Selected by the store.");
    expect(setReviewFeature).toHaveBeenCalledTimes(5);
  });

  it("drops reads across stores and revisions and never updates another review after a late save", async () => {
    const { item, other, getReviewFeature, setReviewFeature, draw, rerender } = await openDrawer();
    const storeB = { ...verified, tenantId: "store-b" };
    for (const node of [draw(item, storeB), draw({ ...item, revisionN: 2 }, storeB)]) {
      const pending = deferred<AdminReviewFeature>();
      getReviewFeature.mockReturnValueOnce(pending.promise);
      press("Check selection");
      rerender(node);
      pending.resolve(selected);
      await settle();
      expect(panel()?.querySelectorAll("button")).toHaveLength(1);
      expect(panel()?.querySelector('[role="alert"]')).toBeNull();
      expect(status()).toBe("");
    }
    rerender(draw());
    await settle();
    const pending = deferred<AdminReviewFeature>();
    setReviewFeature.mockReturnValueOnce(pending.promise);
    press("Check selection");
    await settle();
    press("Feature this review");
    rerender(draw(other));
    await settle();
    press("Check selection");
    await settle();
    pending.resolve(selected);
    await settle();
    expect(panel()?.textContent).toContain(other.body);
    expect(status()).toBe("Not selected by the store.");
    expect(setReviewFeature).toHaveBeenCalledExactlyOnceWith(item.id, {
      ...initial,
      featured: true,
    });
  });
});

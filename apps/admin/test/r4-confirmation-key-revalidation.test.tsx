// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { ConfirmationKeyBridge } from "../src/studio/StudioApp.tsx";
import { StudioProvider, TenantContext, type TenantBinding } from "../src/studio/runtime.tsx";
import { runtimeFor } from "./dom-harness.tsx";

const store = { name: "Sample store", domain: "sample.example", timezone: "UTC" };

describe("confirmation key during setup revalidation", () => {
  it("keeps the verified tenant key while setup revalidates, then follows the new state", () => {
    const onKey = vi.fn();
    const root = createRoot(document.createElement("div"));
    const render = (tenant: TenantBinding) =>
      act(() =>
        root.render(
          <StudioProvider runtime={runtimeFor({})}>
            <TenantContext value={tenant}>
              <ConfirmationKeyBridge onKey={onKey} />
            </TenantContext>
          </StudioProvider>,
        ),
      );

    render({ state: "verified", store, tenantId: "t-1" });
    render({ state: "verifying", store });
    expect(onKey.mock.calls.map(([key]) => key)).toEqual(["t-1"]);

    render({ state: "verified", store, tenantId: "t-1" });
    expect(onKey.mock.calls.map(([key]) => key)).not.toContain(null);

    render({ state: "unverified", store, error: new Error("down") });
    expect(onKey).toHaveBeenLastCalledWith(null);
    act(() => root.unmount());
  });
});

// @vitest-environment happy-dom
import { Suspense } from "react";
import { expect, it, vi } from "vitest";
import { mount, settle } from "./dom-harness.tsx";
import { deferredView } from "../src/studio/views.ts";

it("waits until first render and reuses a loaded screen", async () => {
  const load = vi.fn(async () => () => <p>Screen ready</p>);
  const Screen = deferredView(load);
  expect(load).not.toHaveBeenCalled();
  const page = (
    <Suspense fallback="Loading">
      <Screen />
    </Suspense>
  );
  const view = mount(page);
  try {
    expect(view.container.textContent).toBe("Loading");
    await settle();
    expect(view.container.textContent).toBe("Screen ready");
    view.rerender(null);
    view.rerender(page);
    expect(view.container.textContent).toBe("Screen ready");
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    view.unmount();
  }
});

it("keeps the shell mounted and hides asset failure details", async () => {
  const Screen = deferredView(async () => {
    throw Error("private details");
  });
  const view = mount(
    <>
      <nav>Reviews</nav>
      <Suspense fallback="Loading">
        <Screen />
      </Suspense>
    </>,
  );
  const nav = view.container.querySelector("nav");
  try {
    await settle();
    expect(view.container.querySelector("nav")).toBe(nav);
    expect(view.container.querySelector("[role=alert]")?.textContent).toContain("reload");
    expect(view.container.textContent).not.toContain("private details");
  } finally {
    view.unmount();
  }
});

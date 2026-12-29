// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { ReviewsAdminApiError } from "../src/client.ts";
import { STUDIO_ROUTES } from "../src/studio/routes.ts";
import { RefreshBanner, useResource } from "../src/studio/runtime.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { viewLoaders } from "../src/studio/views.ts";
import { byText, click, deferred, mount, runtimeFor, settle } from "./dom-harness.tsx";

const pages = Object.values(STUDIO_ROUTES).flatMap(({ id, tabs }) =>
  (tabs.length ? tabs.map((t) => t.id) : [null]).map((tab) => ({ route: id, tab })),
);
for (const status of [403, 500, "slow"] as const) {
  it.each(pages)(status + " shows recovery or refusal on $route / $tab", async ({ route, tab }) => {
    const View = await viewLoaders[route]();
    vi.useFakeTimers();
    const client = new Proxy(createSampleReviewsAdminClient(), {
      get: () => async () => {
        if (status === "slow") return new Promise(() => {});
        throw new ReviewsAdminApiError(status, "error", "unavailable");
      },
    });
    const runtime = runtimeFor(client);
    const view = mount(
      <>
        <RefreshBanner />
        <View />
      </>,
      {
        runtime: { ...runtime, location: { ...runtime.location, route, tab } },
      },
    );
    try {
      await settle();
      act(() => {
        vi.advanceTimersByTime(6000);
      });
      if (status === 403 && route === "reviews" && (tab === "published" || tab === "queue")) {
        const refusal = view.container.querySelector<HTMLElement>('[role="alert"]');
        expect(refusal?.textContent).toContain("You do not have access to Reviews");
        expect(refusal?.textContent).toContain("Ask a store admin to check your Reviews access.");
        expect(byText(refusal!, "button", "Try again")).toBeTruthy();
      } else expect(view.container.querySelector("h1,h2")).toBeTruthy();
      expect(view.container.textContent).not.toMatch(/\b0 waiting|none yet|NaN/iu);
      if (status === 403 && route === "activity") {
        expect(view.container.textContent).toContain("You don't have permission for this");
        expect(view.container.textContent).not.toContain("Try again");
      } else expect(byText(view.container, "button", "Try again")).toBeTruthy();
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });
}

it.each([true, false])(
  "allows slow completion and ignores superseded reads (retry %s)",
  async (retry) => {
    vi.useFakeTimers();
    const first = deferred<string>();
    const load = vi.fn(async () => "New answer").mockReturnValueOnce(first.promise);
    function Result() {
      const r = useResource("result", load);
      return <p>{r.status === "ready" ? r.data : "Waiting"}</p>;
    }
    const view = mount(
      <>
        <RefreshBanner />
        <Result />
      </>,
    );
    try {
      await settle();
      act(() => {
        vi.advanceTimersByTime(6000);
      });
      expect(load).toHaveBeenCalledOnce();
      const button = byText(view.container, "button", "Try again");
      if (retry) click(button);
      await settle();
      first.resolve("Original answer");
      await settle();
      expect(view.container.textContent).toBe(retry ? "New answer" : "Original answer");
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  },
);

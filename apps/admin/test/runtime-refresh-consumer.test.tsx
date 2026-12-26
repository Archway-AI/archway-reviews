// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { RefreshBanner, useResource } from "../src/studio/runtime.tsx";
import { click, deferred, mount, settle } from "./dom-harness.tsx";

const mounted: ReturnType<typeof mount>[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

function Consumer(props: {
  readonly id: string;
  readonly resourceKey: string;
  readonly load: () => Promise<string>;
}) {
  const resource = useResource<string>(props.resourceKey, props.load);
  return (
    <div data-consumer={props.id} data-stale={String(resource.stale)}>
      <button type="button" data-reload={props.id} onClick={resource.reload}>
        reload
      </button>
    </div>
  );
}

describe("P2 #7 mounted consumer refresh-failure isolation (behavioral)", () => {
  it("keeps the refresh warning visible when one consumer succeeds while a sibling sharing the same resource key failed", async () => {
    const loadA = deferred<string>();
    const loadB = deferred<string>();
    let loadBNext: ReturnType<typeof deferred<string>> | null = null;

    const view = mount(
      <>
        <RefreshBanner />
        <Consumer id="a" resourceKey="shared-resource" load={() => loadA.promise} />
        <Consumer id="b" resourceKey="shared-resource" load={() => (loadBNext ?? loadB).promise} />
      </>,
      {
        preload: new Map<string, unknown>([["shared-resource", "cached-initial"]]),
      },
    );
    mounted.push(view);

    // Consumer B fails its refresh while cached data remains visible -> stale warning appears.
    loadB.reject(new Error("consumer-b-down"));
    await settle();
    expect(view.container.querySelector("[data-refresh-error]")).not.toBeNull();
    expect(view.container.querySelector('[data-consumer="b"]')?.getAttribute("data-stale")).toBe(
      "true",
    );

    // Consumer A succeeds on the exact same resource key -> MUST NOT clear Consumer B's failure.
    loadA.resolve("fresh-from-a");
    await settle();
    expect(view.container.querySelector('[data-consumer="a"]')?.getAttribute("data-stale")).toBe(
      "false",
    );
    expect(view.container.querySelector("[data-refresh-error]")).not.toBeNull();

    // Once Consumer B itself recovers, the shared refresh warning clears.
    loadBNext = deferred<string>();
    click(view.container.querySelector('[data-reload="b"]')!);
    loadBNext.resolve("fresh-from-b");
    await settle();
    expect(view.container.querySelector("[data-refresh-error]")).toBeNull();
  });
});

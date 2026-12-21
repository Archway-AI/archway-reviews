// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewsAdminClient } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { GroupCard, TargetForm } from "../src/studio/views/CatalogView.tsx";
import { deferred, mount, setValue } from "./dom-harness.tsx";

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
  document.body.replaceChildren();
});

function show(...args: Parameters<typeof mount>) {
  const view = mount(...args);
  mounted.push(view);
  return view;
}

function control<T extends HTMLElement>(root: ParentNode, label: string | RegExp): T {
  const field = [...root.querySelectorAll("label")].find((l) =>
    typeof label === "string" ? l.textContent?.trim() === label : label.test(l.textContent ?? ""),
  );
  const id = field?.getAttribute("for");
  const element = id ? document.getElementById(id) : null;
  if (!element) throw new Error(`No field labelled ${String(label)}`);
  return element as T;
}

const NOW = new Date("2026-12-01T12:00:00Z");
const TRAY = "sku-walnut-tray";
const MUG = "sku-ceramic-mug-12oz";

describe("R5-13 Add products keeps existing member roles", () => {
  it("adds a new SKU as member and leaves a primary member primary", async () => {
    const client = createSampleReviewsAdminClient({ now: () => NOW });
    const group = await client.upsertProductGroup({
      groupKey: "keep",
      scope: "bundle",
      title: "Keep",
      members: [{ productId: TRAY, role: "primary" }],
    });
    const addMember = vi.fn(client.addProductGroupMember.bind(client));
    const { container } = show(
      <GroupCard group={group} shares={[]} onShare={() => {}} onRevoked={() => {}} />,
      {
        client: { ...client, addProductGroupMember: addMember },
      },
    );

    setValue(control<HTMLInputElement>(container, /Add products/), `${TRAY}, ${MUG}`);
    const form = container.querySelector("form");
    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(addMember).toHaveBeenCalledWith("keep", {
      members: [
        { productId: TRAY, role: "member" },
        { productId: MUG, role: "member" },
      ],
      preserveExistingRoles: true,
    });
    const exported = await client.exportConfigV1();
    const saved = (
      exported.config.resources as unknown as {
        product_review_groups: {
          group_key: string;
          members: { product_id: string; role: string }[];
        }[];
      }
    ).product_review_groups.find((g) => g.group_key === "keep");
    expect(saved?.members).toEqual([
      { product_id: MUG, role: "member" },
      { product_id: TRAY, role: "primary" },
    ]);
  });
});

describe("R5-6 the Add target form is locked while a save or disable is pending", () => {
  const initial = {
    partner: "walmart" as const,
    channel: "retail_syndication" as const,
    transport: "https_push" as const,
    endpointUrl: "https://walmart.example.com/reviews",
    savedEndpointUrl: null,
    enabled: true,
    authHeaderName: "",
    partnerAccountId: "",
    credential: "",
  };
  const options = [
    { value: "walmart" as const, label: "Walmart" },
    { value: "target" as const, label: "Target" },
  ];

  it("keeps the partner and every field disabled until the pending save settles", async () => {
    const pending = deferred<unknown>();
    const upsert = vi.fn(() => pending.promise);
    const onDone = vi.fn();
    const { container } = show(
      <TargetForm initial={initial} editing={false} onDone={onDone} partnerOptions={options} />,
      { client: { upsertSyndicationTarget: upsert } as unknown as Partial<ReviewsAdminClient> },
    );
    const partner = control<HTMLSelectElement>(container, "Retail partner");
    expect(partner.disabled).toBe(false);

    await act(async () => {
      container
        .querySelector("form")
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(upsert).toHaveBeenCalledTimes(1);
    const fields = [...container.querySelectorAll("input, select")];
    expect(fields.length).toBeGreaterThanOrEqual(7);
    for (const field of fields) expect((field as HTMLInputElement).disabled).toBe(true);

    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ partner: "walmart" }));
    await act(async () => {
      container
        .querySelector("form")
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(upsert).toHaveBeenCalledTimes(1);

    await act(async () => pending.resolve({}));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("keeps the form disabled and refuses a submit while a disable is pending", async () => {
    const upsert = vi.fn();
    const { container } = show(
      <TargetForm
        initial={initial}
        editing={false}
        onDone={() => {}}
        partnerOptions={options}
        locked
      />,
      { client: { upsertSyndicationTarget: upsert } as unknown as Partial<ReviewsAdminClient> },
    );
    for (const field of container.querySelectorAll("input, select")) {
      expect((field as HTMLInputElement).disabled).toBe(true);
    }
    await act(async () => {
      container
        .querySelector("form")
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(upsert).not.toHaveBeenCalled();
  });
});

// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewsAdminClient } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { CatalogView, GroupCard, TargetForm } from "../src/studio/views/CatalogView.tsx";
import { runtimeFor, settle, click, byText, deferred, mount, setValue } from "./dom-harness.tsx";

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
it("keeps store IDs in details and names the incoming product before revoking", async () => {
  const client = createSampleReviewsAdminClient({ now: () => NOW });
  const [share] = await client.listIncomingShares();
  const runtime = runtimeFor(client);
  const { container } = show(<CatalogView />, {
    runtime: { ...runtime, location: { ...runtime.location, route: "catalog", tab: "groups" } },
  });
  await settle();
  const row = container.querySelector('[data-row-id="' + share!.id + '"]')!;
  expect(row.textContent).toContain("Another store");
  expect(container.textContent).not.toContain("Group to share");
  expect(row.querySelector("details")).toBeNull();
  expect([...row.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Accept"]);
  const more = byText(container, "summary", "More").closest("details")!;
  click(more.querySelector("summary")!);
  expect(more.textContent).toContain(share!.ownerTenantId);
  expect(more.textContent).toContain(share!.targetProductId);
  expect(more.textContent).toContain("Decline");
  const accepted = container.querySelectorAll("[data-row-id]");
  expect(
    [...accepted].some(
      (item) => item.textContent?.includes("Accepted") && item.textContent.includes("Stop"),
    ),
  ).toBe(true);
  click(byText(more, "button", "Decline"));
  const question = document.querySelector('[role="dialog"]')!.textContent;
  expect(question).toContain("Ceramic mug, 12 oz");
  expect(question).toContain("Offer 1");
  expect(question).not.toContain(share!.targetProductId);
  expect(question).not.toContain(share!.ownerTenantId);
});
it.each([true, false])(
  "distinguishes simultaneous offers with store names available: %s",
  async (named) => {
    const client = createSampleReviewsAdminClient({ now: () => NOW });
    const [group] = await client.listProductGroups();
    const [share] = await client.listIncomingShares();
    const shares = ["North", "South"].map((name) => ({
      ...share!,
      id: name,
      targetStoreName: named ? name : undefined,
      targetTenantId: "tenant-" + name,
    }));
    const { container } = show(
      <GroupCard group={group!} shares={shares} onShare={() => {}} onRevoked={() => {}} />,
      { client },
    );
    await settle();
    expect(byText(container, "h3", "Share with another store")).toBeTruthy();
    expect(byText(container, "button", "Send offer").closest("details:not([open])")).toBeNull();
    expect(byText(container, "h3", "Outgoing shares").closest("details:not([open])")).toBeNull();
    expect(byText(container, "button", "Send offer")).toBeTruthy();
    expect(container.textContent).toContain("Outgoing shares");
    const buttons = [...container.querySelectorAll("button")].filter(
      (b) => b.textContent === "Revoke",
    );
    click(buttons[1]!);
    const question = document.querySelector('[role="dialog"]')!.textContent;
    expect(question).toContain(named ? "South" : "Store 2");
    expect(question).toContain("Offer 2");
    expect(question).not.toContain("tenant-South");
    expect(question).toContain(group!.title);
  },
);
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
        client: {
          ...client,
          addProductGroupMember: addMember,
          listProducts: async () => [{ productId: TRAY, name: "Walnut tray", reviewCount: 1 }],
        },
      },
    );

    await act(async () => {});
    expect(container.textContent).toContain("Walnut tray");
    expect(container.querySelector('[aria-label="Remove Walnut tray from Keep"]')).toBeTruthy();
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

  it("asks before disabling an active partner in the editor", () => {
    const disable = vi.fn();
    const { container } = show(
      <TargetForm initial={initial} editing onDisable={disable} onDone={() => {}} />,
    );
    click(byText(container, "button", "Disable"));
    expect(disable).not.toHaveBeenCalled();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain(
      "Future deliveries to this partner stop. The delivery history stays.",
    );
    click(byText(dialog, "button", "Disable partner"));
    expect(disable).toHaveBeenCalledOnce();
  });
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

it("saves group details without replacing members or changing the key", async () => {
  const client = createSampleReviewsAdminClient({ now: () => NOW });
  const group = await client.upsertProductGroup({
    groupKey: "stable",
    title: "Before",
    scope: "bundle",
    members: [{ productId: TRAY, role: "primary" }],
  });
  const upsertProductGroup = vi.fn(client.upsertProductGroup.bind(client));
  const { container } = show(
    <GroupCard group={group} shares={[]} onShare={() => {}} onRevoked={() => {}} />,
    { client: { ...client, upsertProductGroup } },
  );
  await settle();
  setValue(control<HTMLInputElement>(container, "Group name"), "After");
  click(byText(container, "button", "Save group"));
  await settle();
  expect(upsertProductGroup).toHaveBeenCalledWith({
    groupKey: "stable",
    scope: "bundle",
    title: "After",
  });
});

describe("deleting a product group", () => {
  async function openGroup(client: ReviewsAdminClient, groupId: string) {
    const runtime = runtimeFor(client);
    const view = show(<CatalogView />, {
      runtime: { ...runtime, location: { ...runtime.location, route: "catalog", tab: "groups" } },
    });
    await settle();
    click(view.container.querySelector(`[data-row-id="${groupId}"] button`)!);
    await settle();
    return { ...view, runtime };
  }

  it("asks first, then deletes the group by key and drops it from the list", async () => {
    const client = createSampleReviewsAdminClient({ now: () => NOW });
    const [group] = await client.listProductGroups();
    const deleteGroup = vi.spyOn(client, "deleteGroup");
    const { runtime } = await openGroup(client, group!.id);

    click(byText(document.body, "button", "Delete group"));
    await settle();
    const confirm = [...document.querySelectorAll('[role="dialog"]')].find((d) =>
      d.textContent?.includes(`Delete ${group!.title}?`),
    ) as HTMLElement;
    expect(confirm.textContent).toContain("The products and their reviews stay.");
    expect(deleteGroup).not.toHaveBeenCalled();

    click(byText(confirm, "button", "Delete group"));
    await settle();
    expect(deleteGroup).toHaveBeenCalledWith(group!.groupKey);
    expect(runtime.notify).toHaveBeenCalledWith({ tone: "ok", title: "Group deleted" });
    expect(runtime.invalidate).toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("Delete group");
    expect((await client.listProductGroups()).map((g) => g.id)).not.toContain(group!.id);
  });

  it("keeps the group when the merchant cancels", async () => {
    const client = createSampleReviewsAdminClient({ now: () => NOW });
    const [group] = await client.listProductGroups();
    const deleteGroup = vi.spyOn(client, "deleteGroup");
    await openGroup(client, group!.id);

    click(byText(document.body, "button", "Delete group"));
    await settle();
    const confirm = [...document.querySelectorAll('[role="dialog"]')].find((d) =>
      d.textContent?.includes(`Delete ${group!.title}?`),
    ) as HTMLElement;
    click(byText(confirm, "button", "Cancel"));
    await settle();
    expect(deleteGroup).not.toHaveBeenCalled();
    expect((await client.listProductGroups()).map((g) => g.id)).toContain(group!.id);
  });
});

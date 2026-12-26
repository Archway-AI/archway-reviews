import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SyndicationTargetView } from "../../../src/service/retail-syndication-delivery.ts";
import {
  createReviewsAdminClient,
  ReviewsAdminApiError,
  type ReviewsAdminClient,
} from "../src/client.ts";
import { StudioProvider, describeError, type StudioRuntime } from "../src/studio/runtime.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { sampleStudioSession } from "../src/studio/session.ts";
import {
  INITIAL_TARGET_EDITOR,
  TargetForm,
  TargetRow,
  buildGroupInput,
  targetEditorBusy,
  targetEditorReducer,
  targetFormFor,
  type TargetEditorAction,
  type TargetEditorState,
} from "../src/studio/views/CatalogView.tsx";

const TARGET_WIRE = {
  id: "t1",
  partner: "walmart",
  channel: "retail_syndication",
  transport: "https_push",
  endpointUrl: "https://partner.example/hook",
  partnerAccountId: null,
  authHeaderName: "authorization",
  hasCredential: false,
  sftp: null,
  enabled: true,
  createdAt: "2026-06-15T12:00:00.000Z",
  updatedAt: "2026-06-15T12:00:00.000Z",
};
const GROUP_WIRE = {
  id: "g1",
  groupKey: "season/winter",
  scope: "bundle",
  title: "Winter",
  productIds: [],
  createdAt: "2026-06-15T12:00:00.000Z",
  updatedAt: "2026-06-15T12:00:00.000Z",
};

function runtime(): StudioRuntime {
  return {
    client: new Proxy({}, { get: () => () => Promise.resolve(undefined) }) as ReviewsAdminClient,
    session: sampleStudioSession({ publicApiUrl: "https://reviews.example.com" }),
    location: { route: "catalog", tab: "syndication", focus: false, embedded: false },
    navigate: vi.fn(),
    setTab: vi.fn(),
    setFocus: vi.fn(),
    notify: vi.fn(),
    confirmedSteps: new Set(),
    setStepConfirmed: vi.fn(),
    revision: 0,
    invalidate: vi.fn(),
  };
}

const render = (node: ReactNode) =>
  renderToStaticMarkup(<StudioProvider runtime={runtime()}>{node}</StudioProvider>);

const walmart: SyndicationTargetView = {
  id: "t-walmart",
  partner: "walmart",
  channel: "retail_syndication",
  transport: "https_push",
  endpointUrl: "https://walmart.example.com/reviews",
  partnerAccountId: null,
  authHeaderName: "Authorization",
  hasCredential: true,
  sftp: null,
  enabled: true,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-03-04T05:06:07.089Z"),
};
const target: SyndicationTargetView = {
  ...walmart,
  id: "t-target",
  partner: "target",
};

function run(...actions: readonly TargetEditorAction[]): TargetEditorState {
  return actions.reduce(targetEditorReducer, INITIAL_TARGET_EDITOR);
}

const disabledAttr = /\sdisabled(=|\s|>)/;
const buttonLabelled = (html: string, label: string) =>
  new RegExp(`<button[^>]*>${label}</button>`).exec(html)?.[0] ?? "";

const renderRow = (busy: boolean) =>
  render(
    <ul>
      <TargetRow
        target={walmart}
        busy={busy}
        disableDisabled={false}
        onEdit={() => undefined}
        onDisable={() => undefined}
      />
    </ul>,
  );

const renderAddForm = (locked: boolean) => {
  const { expectedUpdatedAt: _revision, ...initial } = targetFormFor(walmart);
  return render(
    <TargetForm initial={initial} editing={false} onDone={() => undefined} locked={locked} />,
  );
};

const submitTag = (html: string) => /<button[^>]*type="submit"[^>]*>/.exec(html)?.[0] ?? "";

describe("P2-8 target editors", () => {
  it("a finished save for partner A cannot discard a newer edit opened for partner B", () => {
    const editingA = run({ type: "edit", initial: targetFormFor(walmart) });
    const nonceOfA = editingA.editing?.nonce ?? -1;
    const afterSave = targetEditorReducer(
      targetEditorReducer(editingA, { type: "saving", partner: "walmart", active: true }),
      { type: "saving", partner: "walmart", active: false },
    );
    const editingB = targetEditorReducer(afterSave, {
      type: "edit",
      initial: targetFormFor(target),
    });
    expect(editingB.editing?.initial.partner).toBe("target");

    const settled = targetEditorReducer(editingB, { type: "finish", nonce: nonceOfA });
    expect(settled).toBe(editingB);
    expect(settled.editing?.initial.partner).toBe("target");
  });

  it("a save closes its own editor and a later finish for the same editor is ignored", () => {
    const editingA = run({ type: "edit", initial: targetFormFor(walmart) });
    const nonce = editingA.editing?.nonce ?? -1;
    const closed = targetEditorReducer(editingA, { type: "finish", nonce });
    expect(closed.editing).toBeNull();
    expect(targetEditorReducer(closed, { type: "finish", nonce })).toBe(closed);
  });

  it("a save that finishes after Cancel does not reset the Add form that replaced the editor", () => {
    const editingA = run({ type: "edit", initial: targetFormFor(walmart) });
    const nonceOfA = editingA.editing?.nonce ?? -1;
    const cancelled = targetEditorReducer(editingA, { type: "finish", nonce: nonceOfA });
    expect(targetEditorReducer(cancelled, { type: "finish", nonce: nonceOfA })).toBe(cancelled);
    expect(cancelled.nonce).not.toBe(nonceOfA);
  });

  it("refuses to switch editors while a save or a disable is pending", () => {
    const saving = run(
      { type: "edit", initial: targetFormFor(walmart) },
      { type: "saving", partner: "walmart", active: true },
    );
    expect(targetEditorBusy(saving)).toBe(true);
    expect(targetEditorReducer(saving, { type: "edit", initial: targetFormFor(target) })).toBe(
      saving,
    );

    const disabling = run({ type: "disableStart", partner: "walmart" });
    expect(targetEditorBusy(disabling)).toBe(true);
    expect(targetEditorReducer(disabling, { type: "edit", initial: targetFormFor(target) })).toBe(
      disabling,
    );

    const idle = targetEditorReducer(disabling, { type: "disableEnd" });
    expect(targetEditorBusy(idle)).toBe(false);
    expect(
      targetEditorReducer(idle, { type: "edit", initial: targetFormFor(target) }).editing?.initial
        .partner,
    ).toBe("target");
  });

  it("starting a disable closes the editor for that partner only", () => {
    const editingTarget = run({ type: "edit", initial: targetFormFor(target) });
    const other = targetEditorReducer(editingTarget, { type: "disableStart", partner: "walmart" });
    expect(other.editing).toBe(editingTarget.editing);
    expect(other.nonce).toBe(editingTarget.nonce);
    const same = targetEditorReducer(editingTarget, { type: "disableStart", partner: "target" });
    expect(same.editing).toBeNull();
    expect(same.nonce).not.toBe(editingTarget.nonce);
  });

  it("disables Edit and Disable on every row while a save or disable is pending", () => {
    expect(buttonLabelled(renderRow(true), "Edit")).toMatch(disabledAttr);
    expect(buttonLabelled(renderRow(true), "Disable")).toMatch(disabledAttr);
    expect(buttonLabelled(renderRow(false), "Edit")).not.toMatch(disabledAttr);
    expect(buttonLabelled(renderRow(false), "Disable")).not.toMatch(disabledAttr);
  });

  it("disables the Add target submit while another save or disable is pending", () => {
    expect(submitTag(renderAddForm(true))).toMatch(disabledAttr);
    expect(submitTag(renderAddForm(false))).not.toMatch(disabledAttr);
  });

  it("disables the partner select and every field while another save or disable is pending", () => {
    const locked = controls(renderAddForm(true));
    expect(locked.length).toBeGreaterThanOrEqual(7);
    for (const control of locked) expect(control).toMatch(disabledAttr);
    for (const control of controls(renderAddForm(false))) expect(control).not.toMatch(disabledAttr);
  });
});

function controls(html: string): string[] {
  return [...html.matchAll(/<(?:input|select)\b[^>]*>/g)].map((match) => match[0]);
}

describe("P2-10 creating a product group", () => {
  it("the Create group form asks for create-only", () => {
    expect(
      buildGroupInput({
        groupKey: "season/winter",
        scope: "bundle",
        title: " Winter ",
        members: "sku-a, sku-b",
      }),
    ).toEqual({
      groupKey: "season/winter",
      scope: "bundle",
      title: "Winter",
      createOnly: true,
      members: [
        { productId: "sku-a", role: "member" },
        { productId: "sku-b", role: "member" },
      ],
    });
    expect(
      buildGroupInput({ groupKey: "k", scope: "bundle", title: "T", members: "" }),
    ).toMatchObject({ createOnly: true });
  });

  it("the live client sends createOnly in the POST body", async () => {
    const seen: { method: string | undefined; body: unknown }[] = [];
    const client = createReviewsAdminClient({
      baseUrl: "https://reviews.example.org",
      fetchImpl: async (_url, init) => {
        seen.push({ method: init?.method, body: JSON.parse(String(init?.body)) });
        return new Response(JSON.stringify(GROUP_WIRE), { status: 200 });
      },
    });
    await client.upsertProductGroup({
      groupKey: "season/winter",
      scope: "bundle",
      title: "Winter",
      createOnly: true,
    });
    expect(seen[0]).toMatchObject({
      method: "POST",
      body: { groupKey: "season/winter", createOnly: true },
    });
  });

  it("sample mode answers 409 group_already_exists and leaves the existing group untouched", async () => {
    const client = createSampleReviewsAdminClient({ now: () => new Date("2026-06-15T12:00:00Z") });
    const original = await client.upsertProductGroup({
      groupKey: "season/winter",
      scope: "bundle",
      title: "Winter",
      members: [{ productId: "sku-walnut-tray", role: "primary" }],
      createOnly: true,
    });
    const before = await client.listProductGroups();

    const error = await client
      .upsertProductGroup({
        groupKey: "season/winter",
        scope: "sku_family",
        title: "Overwritten",
        members: [{ productId: "sku-ceramic-mug-12oz", role: "member" }],
        createOnly: true,
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(ReviewsAdminApiError);
    expect((error as ReviewsAdminApiError).status).toBe(409);
    expect((error as ReviewsAdminApiError).code).toBe("group_already_exists");

    expect(await client.listProductGroups()).toEqual(before);
    const kept = (await client.listProductGroups()).find((g) => g.id === original.id);
    expect(kept).toMatchObject({
      title: "Winter",
      scope: "bundle",
      productIds: ["sku-walnut-tray"],
    });
  });

  it("sample mode upsert without createOnly still updates an existing group", async () => {
    const client = createSampleReviewsAdminClient();
    await client.upsertProductGroup({
      groupKey: "season/winter",
      scope: "bundle",
      title: "Winter",
    });
    const updated = await client.upsertProductGroup({
      groupKey: "season/winter",
      scope: "sku_family",
      title: "Winter 2",
    });
    expect(updated).toMatchObject({ title: "Winter 2", scope: "sku_family" });
  });

  it("explains a taken group key in merchant words", () => {
    const copy = describeError(
      new ReviewsAdminApiError(409, "group_already_exists", "Group already exists"),
    );
    expect(copy.title).toBe("That group key is already in use");
    expect(copy.description).toContain("Choose a different key");
    expect(copy.title).not.toMatch(/changed since/i);
  });

  it("says that nothing was saved while another change holds the reviews", () => {
    const copy = describeError(new ReviewsAdminApiError(503, "busy", "busy"));
    expect(copy.title).toBe("Another change is still being saved");
    expect(copy.description).toContain("Nothing was changed.");
    expect(`${copy.title} ${copy.description}`).not.toMatch(/problem|error|503/i);
  });
});

describe("P2-1 disable carries expectedUpdatedAt", () => {
  it("posts expectedUpdatedAt in the disable body the route reads", async () => {
    const seen: { url: string; method: string | undefined; body: unknown }[] = [];
    const client = createReviewsAdminClient({
      baseUrl: "https://reviews.example.org",
      fetchImpl: async (url, init) => {
        seen.push({
          url: String(url),
          method: init?.method,
          body: JSON.parse(String(init?.body)),
        });
        return new Response(JSON.stringify({ target: TARGET_WIRE }), { status: 200 });
      },
    });
    await client.disableSyndicationTarget("t/1", "2026-03-04T05:06:07.089Z");
    expect(seen).toEqual([
      {
        url: "https://reviews.example.org/v1/admin/syndication/targets/t%2F1/disable",
        method: "POST",
        body: { expectedUpdatedAt: "2026-03-04T05:06:07.089Z" },
      },
    ]);
  });
});

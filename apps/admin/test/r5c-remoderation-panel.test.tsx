// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AdminSetupStatus,
  createReviewsAdminClient,
  type RemoderationItem,
  type RemoderationResolveResult,
  ReviewsAdminApiError,
  type ReviewsAdminClient,
} from "../src/client.ts";
import { RemoderationPanel } from "../src/studio/views/importing/RemoderationPanel.tsx";
import { byText, click, mount, runtimeFor, settle } from "./dom-harness.tsx";
import { setupStatus } from "./setup-fixture.ts";

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const TENANT = {
  state: "sample",
  store: { name: "Fieldwork Goods", domain: "fieldworkgoods.example.com", timezone: "UTC" },
} as const;

const SUPERSEDED =
  "This conflict was updated by a newer import or review edit — refreshed to the latest version";
const STALE =
  "This review changed after the import opened this conflict — refreshed to the latest version. Keep existing and Hold offline still work. Accept incoming stays blocked so the newer change is not overwritten.";

const BASE: RemoderationItem = {
  id: "rm-1",
  reviewId: "rev-1",
  importBatchId: "batch-2",
  productId: "sku-kettle",
  authorName: "Priya S.",
  conflictKind: "multiple",
  currentState: "published",
  sourceStatusBefore: "published",
  sourceStatusAfter: "published",
  currentTitle: "Boils fast",
  currentBody: "Heats quickly.",
  incomingTitle: "Boils fast",
  incomingBody: "Heats quickly. Lid broke.",
  incomingRatingChanged: false,
  currentReplyBody: null,
  incomingReplyBody: null,
  incomingReplyPublic: null,
  createdAt: new Date("2026-12-30T15:00:00.000Z"),
};

const item = (id: string, over: Partial<RemoderationItem> = {}): RemoderationItem => ({
  ...BASE,
  id,
  reviewId: `rev-${id}`,
  ...over,
});

function panel(
  items: readonly RemoderationItem[],
  client: Partial<ReviewsAdminClient> = {},
  listRemoderation = vi.fn(async () => ({ items, totalOpen: items.length })),
) {
  const runtime = {
    ...runtimeFor({
      getSetupStatus: async () =>
        setupStatus({ actorRole: "lead" } as Parameters<typeof setupStatus>[0]) as AdminSetupStatus,
      listRemoderation,
      ...client,
    }),
    location: { route: "settings", tab: "setup", focus: false, embedded: false },
  } as ReturnType<typeof runtimeFor>;
  const view = mount(<RemoderationPanel />, { runtime, tenant: TENANT });
  mounted.push(view);
  return { ...view, runtime, listRemoderation };
}

const card = (root: ParentNode, id: string) =>
  root.querySelector<HTMLElement>(`[data-remoderation-item="${id}"]`)!;

const result = (
  resolution: RemoderationResolveResult["resolution"],
  reviewState: string,
): RemoderationResolveResult => ({
  ok: true,
  id: "rm-1",
  reviewId: "rev-rm-1",
  resolution,
  reviewState,
});

const notices = (runtime: ReturnType<typeof runtimeFor>) =>
  (runtime.notify as ReturnType<typeof vi.fn>).mock.calls.map(
    ([notice]) => notice as { tone: string; title: string },
  );

const conflict = (reason: string) =>
  new ReviewsAdminApiError(409, "command_conflict", "conflict", { reason });

const statusNotice = (root: ParentNode) =>
  root.querySelector<HTMLElement>('[role="status"][data-remoderation-superseded]');

describe("Overlap conflicts: revision sent with a resolution", () => {
  it("sends the revision the item carries when resolving one conflict", async () => {
    const resolveRemoderation = vi.fn(async () => result("accept_incoming", "published"));
    const view = panel([item("rm-1", { expectedReviewRevision: 7 })], { resolveRemoderation });
    await settle();
    await act(async () =>
      byText(card(view.container, "rm-1"), "button", "Accept incoming").click(),
    );
    expect(resolveRemoderation).toHaveBeenCalledTimes(1);
    expect(resolveRemoderation).toHaveBeenCalledWith("rm-1", "accept_incoming", {
      expectedReviewRevision: 7,
    });
  });

  it("sends a revision of zero rather than dropping it", async () => {
    const resolveRemoderation = vi.fn(async () => result("keep_existing", "published"));
    const view = panel([item("rm-1", { expectedReviewRevision: 0 })], { resolveRemoderation });
    await settle();
    await act(async () => byText(card(view.container, "rm-1"), "button", "Keep existing").click());
    expect(resolveRemoderation).toHaveBeenCalledWith("rm-1", "keep_existing", {
      expectedReviewRevision: 0,
    });
  });

  it("sends no options at all when the item has no revision", async () => {
    const resolveRemoderation = vi.fn(async () => result("hold_offline", "unpublished"));
    const view = panel([item("rm-1"), item("rm-2", { expectedReviewRevision: null })], {
      resolveRemoderation,
    });
    await settle();
    await act(async () => byText(card(view.container, "rm-1"), "button", "Hold offline").click());
    await act(async () => byText(card(view.container, "rm-2"), "button", "Hold offline").click());
    expect(resolveRemoderation.mock.calls).toEqual([
      ["rm-1", "hold_offline"],
      ["rm-2", "hold_offline"],
    ]);
  });

  it("sends revisions in bulk only for the chosen items that have one", async () => {
    const bulkResolveRemoderation = vi.fn(async () => ({ ok: true as const, resolved: 2 }));
    const view = panel(
      [
        item("rm-1", { expectedReviewRevision: 4 }),
        item("rm-2"),
        item("rm-3", { expectedReviewRevision: 9 }),
      ],
      { bulkResolveRemoderation },
    );
    await settle();
    const boxes = [...view.container.querySelectorAll('article [role="checkbox"]')];
    click(boxes[0]!);
    click(boxes[1]!);
    await act(async () => byText(view.container, "button", "Accept incoming for selected").click());
    expect(bulkResolveRemoderation).toHaveBeenCalledWith(["rm-1", "rm-2"], "accept_incoming", {
      expectedReviewRevisions: { "rm-1": 4 },
    });
  });

  it("omits the bulk revisions entirely when no chosen item has one", async () => {
    const bulkResolveRemoderation = vi.fn(async () => ({ ok: true as const, resolved: 2 }));
    const view = panel([item("rm-1"), item("rm-2", { expectedReviewRevision: 3 })], {
      bulkResolveRemoderation,
    });
    await settle();
    click([...view.container.querySelectorAll('article [role="checkbox"]')][0]!);
    await act(async () => byText(view.container, "button", "Hold offline for selected").click());
    expect(bulkResolveRemoderation.mock.calls).toEqual([[["rm-1"], "hold_offline"]]);
  });
});

describe("Overlap conflicts: success copy follows the outcome", () => {
  it.each([
    ["keep_existing", "published", "Kept the existing review."],
    ["keep_existing", "pending", "Kept the existing review."],
    ["accept_incoming", "pending", "Moved review to the moderation queue from the export."],
    ["accept_incoming", "unpublished", "Held review offline."],
    ["hold_offline", "unpublished", "Held review offline."],
    ["accept_incoming", "published", "Updated the live review from the export."],
    ["accept_incoming", "rejected", "Review is now: Rejected."],
  ] as const)("%s ending in %s says %j", async (resolution, reviewState, expected) => {
    const action = {
      keep_existing: "Keep existing",
      accept_incoming: "Accept incoming",
      hold_offline: "Hold offline",
    }[resolution];
    const view = panel([item("rm-1")], {
      resolveRemoderation: vi.fn(async () => result(resolution, reviewState)),
    });
    await settle();
    await act(async () => byText(card(view.container, "rm-1"), "button", action).click());
    expect(notices(view.runtime)).toEqual([{ tone: "ok", title: expected }]);
  });

  it("never claims a review stayed live when it went to moderation", async () => {
    const view = panel([item("rm-1")], {
      resolveRemoderation: vi.fn(async () => result("accept_incoming", "pending")),
    });
    await settle();
    await act(async () =>
      byText(card(view.container, "rm-1"), "button", "Accept incoming").click(),
    );
    const [notice] = notices(view.runtime);
    expect(notice?.title).not.toMatch(/live|Took the version/i);
  });
});

const badges = (view: { container: HTMLElement }) =>
  [...card(view.container, "rm-1").querySelectorAll("[data-disclosure-badge]")].map(
    (badge) => badge.textContent,
  );

const note = (view: { container: HTMLElement }) =>
  card(view.container, "rm-1")
    .querySelector('[data-compare="Reply"] [data-side="incoming"]')
    ?.textContent?.replace("Thanks.", "");

const withReply = (over: Partial<RemoderationItem>) =>
  item("rm-1", { incomingReplyBody: "Thanks.", ...over });

describe("Overlap conflicts: superseded by a newer import or edit", () => {
  it.each([
    ["remoderation_superseded", SUPERSEDED],
    ["stale_revision", STALE],
  ])(
    "shows an inline notice, reloads the list and clears the selection on %s",
    async (reason, copy) => {
      const resolveRemoderation = vi.fn(async () => {
        throw conflict(reason);
      });
      const view = panel([item("rm-1", { expectedReviewRevision: 2 }), item("rm-2")], {
        resolveRemoderation,
      });
      await settle();
      click(card(view.container, "rm-2").querySelector('[role="checkbox"]')!);
      expect(view.container.textContent).toContain("1 selected");
      expect(view.listRemoderation).toHaveBeenCalledTimes(1);
      await act(async () =>
        byText(card(view.container, "rm-1"), "button", "Accept incoming").click(),
      );
      await settle();
      const notice = statusNotice(view.container);
      expect(notice?.textContent).toContain(copy);
      expect(notice?.querySelector("svg")).not.toBeNull();
      expect(view.listRemoderation).toHaveBeenCalledTimes(2);
      expect(view.container.textContent).not.toContain("1 selected");
      expect(view.container.textContent).toContain("Select all on this page");
      expect(notices(view.runtime)).toEqual([]);
    },
  );

  it("handles a superseded bulk resolve the same way", async () => {
    const bulkResolveRemoderation = vi.fn(async () => {
      throw conflict("stale_revision");
    });
    const view = panel([item("rm-1", { expectedReviewRevision: 2 }), item("rm-2")], {
      bulkResolveRemoderation,
    });
    await settle();
    click(view.container.querySelector('[data-remoderation-bulk] [role="checkbox"]')!);
    await act(async () => byText(view.container, "button", "Keep existing for selected").click());
    await settle();
    expect(statusNotice(view.container)?.textContent).toContain(STALE);
    expect(view.listRemoderation).toHaveBeenCalledTimes(2);
    expect(view.container.textContent).not.toContain("2 selected");
    expect(notices(view.runtime)).toEqual([]);
  });

  it("keeps the notice until dismissed", async () => {
    const view = panel([item("rm-1")], {
      resolveRemoderation: vi.fn(async () => {
        throw conflict("remoderation_superseded");
      }),
    });
    await settle();
    await act(async () => byText(card(view.container, "rm-1"), "button", "Hold offline").click());
    await settle();
    expect(statusNotice(view.container)).not.toBeNull();
    click(byText(view.container, "button", "Dismiss"));
    expect(statusNotice(view.container)).toBeNull();
  });

  it("clears the notice after the next successful action", async () => {
    const resolveRemoderation = vi
      .fn<ReviewsAdminClient["resolveRemoderation"]>()
      .mockRejectedValueOnce(conflict("stale_revision"))
      .mockResolvedValueOnce(result("keep_existing", "published"));
    const view = panel([item("rm-1")], { resolveRemoderation });
    await settle();
    await act(async () => byText(card(view.container, "rm-1"), "button", "Keep existing").click());
    await settle();
    expect(statusNotice(view.container)).not.toBeNull();
    await act(async () => byText(card(view.container, "rm-1"), "button", "Keep existing").click());
    await settle();
    expect(statusNotice(view.container)).toBeNull();
    expect(notices(view.runtime)).toEqual([{ tone: "ok", title: "Kept the existing review." }]);
  });

  it.each([
    ["a plain 500", new ReviewsAdminApiError(500, "internal_error", "boom")],
    ["a 409 with another reason", conflict("already_resolved")],
    [
      "a 409 with another code",
      new ReviewsAdminApiError(409, "duplicate", "dup", { reason: "stale_revision" }),
    ],
    ["a 409 with no detail", new ReviewsAdminApiError(409, "command_conflict", "conflict")],
    [
      "a stale_revision code that is not a 409",
      new ReviewsAdminApiError(400, "stale_revision", "x"),
    ],
    ["a non-API error", new Error("offline")],
  ])("shows the generic error and no notice for %s", async (_name, error) => {
    const view = panel([item("rm-1")], {
      resolveRemoderation: vi.fn(async () => {
        throw error;
      }),
    });
    await settle();
    await act(async () => byText(card(view.container, "rm-1"), "button", "Hold offline").click());
    await settle();
    expect(statusNotice(view.container)).toBeNull();
    expect(view.container.textContent).not.toContain(SUPERSEDED);
    expect(view.container.textContent).not.toContain(STALE);
    expect(view.listRemoderation).toHaveBeenCalledTimes(1);
    expect(notices(view.runtime)).toHaveLength(1);
    expect(notices(view.runtime)[0]?.tone).toBe("err");
  });

  it("shows the generic error for a failed bulk resolve", async () => {
    const view = panel([item("rm-1")], {
      bulkResolveRemoderation: vi.fn(async () => {
        throw new ReviewsAdminApiError(500, "internal_error", "boom");
      }),
    });
    await settle();
    click(view.container.querySelector('[data-remoderation-bulk] [role="checkbox"]')!);
    await act(async () => byText(view.container, "button", "Hold offline for selected").click());
    await settle();
    expect(statusNotice(view.container)).toBeNull();
    expect(notices(view.runtime)[0]?.tone).toBe("err");
  });
});

/** The listing as the API sends it, before the client parses it. */
const wire = (over: Record<string, unknown> = {}) => ({
  ...BASE,
  reviewId: "rev-1",
  createdAt: BASE.createdAt.toISOString(),
  ...over,
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/**
 * A real client over a fake API. The first listing shows the conflict as the import opened it,
 * every later one shows it after a newer review edit moved the live revision from 2 to 5.
 * Accepting the export is refused the way the API refuses a stale pin: 409 `stale_revision`.
 */
function staleApi() {
  const lists: number[] = [];
  const resolves: { id: string; body: Record<string, unknown> }[] = [];
  const bulk: Record<string, unknown>[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (url.pathname === "/v1/admin/remoderation") {
      lists.push(lists.length);
      const listed =
        lists.length === 1
          ? wire({ expectedReviewRevision: 2, currentReviewRevision: 2 })
          : wire({ expectedReviewRevision: 2, currentReviewRevision: 5 });
      return json(200, { items: [listed], totalOpen: 1 });
    }
    if (url.pathname === "/v1/admin/remoderation/bulk-resolve") {
      bulk.push(body);
      const revisions = (body.expectedReviewRevisions ?? {}) as Record<string, number>;
      if (Object.values(revisions).some((revision) => revision !== 5))
        return json(409, { error: "stale_revision" });
      return json(200, { ok: true, resolved: 1, results: [] });
    }
    const id = decodeURIComponent(url.pathname.split("/")[4] ?? "");
    resolves.push({ id, body });
    const pinned = body.resolution === "accept_incoming" ? 2 : body.expectedReviewRevision;
    if (body.expectedReviewRevision !== 5 || pinned !== 5)
      return json(409, { error: "stale_revision" });
    return json(200, {
      ok: true,
      id,
      reviewId: "rev-1",
      resolution: body.resolution,
      reviewState: body.resolution === "hold_offline" ? "unpublished" : "published",
    });
  });
  const real = createReviewsAdminClient({ baseUrl: "https://reviews.example.test", fetchImpl });
  return {
    lists,
    resolves,
    bulk,
    client: {
      listRemoderation: real.listRemoderation,
      resolveRemoderation: real.resolveRemoderation,
      bulkResolveRemoderation: real.bulkResolveRemoderation,
    },
  };
}

function stalePanel() {
  const api = staleApi();
  const view = panel([], api.client, vi.fn(api.client.listRemoderation));
  return { ...view, api };
}

describe("Overlap conflicts: a stale revision from the real API", () => {
  it("shows the stale notice and reloads on 409 stale_revision with no detail", async () => {
    const view = stalePanel();
    await settle();
    await act(async () => byText(card(view.container, "rm-1"), "button", "Keep existing").click());
    await settle();
    expect(view.api.resolves).toEqual([
      { id: "rm-1", body: { resolution: "keep_existing", expectedReviewRevision: 2 } },
    ]);
    expect(statusNotice(view.container)?.textContent).toContain(STALE);
    expect(statusNotice(view.container)?.dataset.remoderationSuperseded).toBe("stale");
    expect(view.api.lists).toHaveLength(2);
    expect(notices(view.runtime)).toEqual([]);
  });

  it.each([
    ["Keep existing", "keep_existing", "Kept the existing review."],
    ["Hold offline", "hold_offline", "Held review offline."],
  ])(
    "after the reload, %s succeeds pinned to the live revision",
    async (label, resolution, copy) => {
      const view = stalePanel();
      await settle();
      await act(async () =>
        byText(card(view.container, "rm-1"), "button", "Accept incoming").click(),
      );
      await settle();
      expect(statusNotice(view.container)?.textContent).toContain(STALE);
      await act(async () => byText(card(view.container, "rm-1"), "button", label).click());
      await settle();
      expect(view.api.resolves.at(-1)).toEqual({
        id: "rm-1",
        body: { resolution, expectedReviewRevision: 5 },
      });
      expect(statusNotice(view.container)).toBeNull();
      expect(notices(view.runtime)).toEqual([{ tone: "ok", title: copy }]);
    },
  );

  it("after the reload, Accept incoming stays pinned to the import's revision and refused", async () => {
    const view = stalePanel();
    await settle();
    await act(async () => byText(card(view.container, "rm-1"), "button", "Hold offline").click());
    await settle();
    expect(view.api.lists).toHaveLength(2);
    await act(async () =>
      byText(card(view.container, "rm-1"), "button", "Accept incoming").click(),
    );
    await settle();
    expect(view.api.resolves.at(-1)).toEqual({
      id: "rm-1",
      body: { resolution: "accept_incoming", expectedReviewRevision: 2 },
    });
    expect(statusNotice(view.container)?.textContent).toContain(STALE);
    expect(view.api.lists).toHaveLength(3);
    expect(notices(view.runtime)).toEqual([]);
  });

  it("pins each bulk resolution the same way", async () => {
    const view = stalePanel();
    await settle();
    await act(async () => byText(card(view.container, "rm-1"), "button", "Keep existing").click());
    await settle();
    const selectAll = () =>
      click(view.container.querySelector('[data-remoderation-bulk] [role="checkbox"]')!);
    selectAll();
    await act(async () => byText(view.container, "button", "Accept incoming for selected").click());
    await settle();
    expect(statusNotice(view.container)?.textContent).toContain(STALE);
    selectAll();
    await act(async () => byText(view.container, "button", "Hold offline for selected").click());
    await settle();
    expect(view.api.bulk).toEqual([
      { ids: ["rm-1"], resolution: "accept_incoming", expectedReviewRevisions: { "rm-1": 2 } },
      { ids: ["rm-1"], resolution: "hold_offline", expectedReviewRevisions: { "rm-1": 5 } },
    ]);
    expect(notices(view.runtime)).toEqual([{ tone: "ok", title: "1 conflict resolved" }]);
  });

  it("falls back to the import's revision for Keep existing on an API without the live one", async () => {
    const resolveRemoderation = vi.fn(async () => result("keep_existing", "published"));
    const view = panel([item("rm-1", { expectedReviewRevision: 4 })], { resolveRemoderation });
    await settle();
    await act(async () => byText(card(view.container, "rm-1"), "button", "Keep existing").click());
    expect(resolveRemoderation).toHaveBeenCalledWith("rm-1", "keep_existing", {
      expectedReviewRevision: 4,
    });
  });
});

/**
 * A real client over a fake API whose review sits at live revision 3. It accepts a resolution only
 * when the pin matches the live revision, the way the API refuses a stale pin.
 */
function pinnedApi(listed: Record<string, unknown>) {
  const lists: number[] = [];
  const resolves: { id: string; body: Record<string, unknown> }[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/admin/remoderation") {
      lists.push(lists.length);
      return json(200, { items: [wire(listed)], totalOpen: 1 });
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const id = decodeURIComponent(url.pathname.split("/")[4] ?? "");
    resolves.push({ id, body });
    if (body.expectedReviewRevision !== 3) return json(409, { error: "stale_revision" });
    return json(200, {
      ok: true,
      id,
      reviewId: "rev-1",
      resolution: body.resolution,
      reviewState: "published",
    });
  });
  const real = createReviewsAdminClient({ baseUrl: "https://reviews.example.test", fetchImpl });
  const client = {
    listRemoderation: real.listRemoderation,
    resolveRemoderation: real.resolveRemoderation,
  };
  return { lists, resolves, view: panel([], client, vi.fn(client.listRemoderation)) };
}

describe("Overlap conflicts: Accept incoming on a legacy conflict with no opening revision", () => {
  it("pins a legacy conflict to the live revision and succeeds", async () => {
    const api = pinnedApi({ expectedReviewRevision: null, currentReviewRevision: 3 });
    await settle();
    await act(async () =>
      byText(card(api.view.container, "rm-1"), "button", "Accept incoming").click(),
    );
    await settle();
    expect(api.resolves).toEqual([
      { id: "rm-1", body: { resolution: "accept_incoming", expectedReviewRevision: 3 } },
    ]);
    expect(statusNotice(api.view.container)).toBeNull();
    expect(notices(api.view.runtime)).toEqual([
      { tone: "ok", title: "Updated the live review from the export." },
    ]);
  });

  it("still pins a genuinely stale conflict to the import's revision and reloads on 409", async () => {
    const api = pinnedApi({ expectedReviewRevision: 1, currentReviewRevision: 3 });
    await settle();
    await act(async () =>
      byText(card(api.view.container, "rm-1"), "button", "Accept incoming").click(),
    );
    await settle();
    expect(api.resolves).toEqual([
      { id: "rm-1", body: { resolution: "accept_incoming", expectedReviewRevision: 1 } },
    ]);
    expect(statusNotice(api.view.container)?.textContent).toContain(STALE);
    expect(api.lists).toHaveLength(2);
    expect(notices(api.view.runtime)).toEqual([]);
  });

  it.each([
    ["Keep existing", "keep_existing"],
    ["Hold offline", "hold_offline"],
  ])("pins %s on a legacy conflict to the live revision", async (label, resolution) => {
    const api = pinnedApi({ expectedReviewRevision: null, currentReviewRevision: 3 });
    await settle();
    await act(async () => byText(card(api.view.container, "rm-1"), "button", label).click());
    await settle();
    expect(api.resolves).toEqual([{ id: "rm-1", body: { resolution, expectedReviewRevision: 3 } }]);
  });
});

describe("Overlap conflicts: disclosure changes on the card", () => {
  it("names a disclosed incentive by kind", async () => {
    const view = panel([
      item("rm-1", {
        incomingDisclosureChanged: true,
        currentIncentiveDisclosed: false,
        incomingIncentiveDisclosed: true,
        incomingIncentiveKind: "free_product",
        currentAffiliation: "none",
        incomingAffiliation: "none",
      }),
    ]);
    await settle();
    expect(badges(view)).toEqual(["Incentive: free product"]);
  });

  it("says disclosed when the incentive has no kind", async () => {
    const view = panel([
      item("rm-1", {
        incomingDisclosureChanged: true,
        currentIncentiveDisclosed: false,
        incomingIncentiveDisclosed: true,
        incomingIncentiveKind: null,
      }),
    ]);
    await settle();
    expect(badges(view)).toEqual(["Incentive: disclosed"]);
  });

  it("says removed when the export drops a disclosed incentive", async () => {
    const view = panel([
      item("rm-1", {
        incomingDisclosureChanged: true,
        currentIncentiveDisclosed: true,
        incomingIncentiveDisclosed: false,
      }),
    ]);
    await settle();
    expect(badges(view)).toEqual(["Incentive: removed"]);
  });

  it.each(["employee", "affiliated"] as const)(
    "names the %s affiliation and nothing else when only that changed",
    async (incomingAffiliation) => {
      const view = panel([
        item("rm-1", {
          incomingDisclosureChanged: true,
          currentIncentiveDisclosed: false,
          incomingIncentiveDisclosed: false,
          currentAffiliation: "none",
          incomingAffiliation,
        }),
      ]);
      await settle();
      expect(badges(view)).toEqual([`Affiliation: ${incomingAffiliation}`]);
    },
  );

  it("says none when the affiliation was removed", async () => {
    const view = panel([
      item("rm-1", {
        incomingDisclosureChanged: true,
        currentAffiliation: "employee",
        incomingAffiliation: "none",
      }),
    ]);
    await settle();
    expect(badges(view)).toEqual(["Affiliation: none"]);
  });

  it("shows both parts when both changed", async () => {
    const view = panel([
      item("rm-1", {
        incomingDisclosureChanged: true,
        currentIncentiveDisclosed: false,
        incomingIncentiveDisclosed: true,
        incomingIncentiveKind: "discount_code",
        currentAffiliation: "none",
        incomingAffiliation: "affiliated",
      }),
    ]);
    await settle();
    expect(badges(view)).toEqual(["Incentive: discount code", "Affiliation: affiliated"]);
  });

  it("shows no badge for a part that did not change", async () => {
    const view = panel([
      item("rm-1", {
        incomingDisclosureChanged: true,
        currentIncentiveDisclosed: true,
        incomingIncentiveDisclosed: true,
        incomingIncentiveKind: "free_product",
        currentAffiliation: "employee",
        incomingAffiliation: "employee",
      }),
    ]);
    await settle();
    expect(badges(view)).not.toContain("Affiliation: employee");
    expect(badges(view)).not.toContain("Incentive: free product");
  });

  it("names the new kind when a disclosed incentive changes kind", async () => {
    const view = panel([
      item("rm-1", {
        incomingDisclosureChanged: true,
        currentIncentiveDisclosed: true,
        incomingIncentiveDisclosed: true,
        incomingIncentiveKind: "free_product",
        currentAffiliation: "none",
        incomingAffiliation: "none",
      }),
    ]);
    await settle();
    expect(badges(view)).toEqual(["Incentive changed to free product"]);
  });

  it("shows both badges when incentive kind and affiliation both change", async () => {
    const view = panel([
      item("rm-1", {
        incomingDisclosureChanged: true,
        currentIncentiveDisclosed: true,
        incomingIncentiveDisclosed: true,
        incomingIncentiveKind: "free_product",
        currentAffiliation: "none",
        incomingAffiliation: "employee",
      }),
    ]);
    await settle();
    expect(badges(view)).toEqual(["Incentive changed to free product", "Affiliation: employee"]);
  });

  it("warns when a pending buyer edit awaits moderation and shows inline notice on 409", async () => {
    const resolveRemoderation = vi.fn(async () => {
      throw new ReviewsAdminApiError(409, "command_conflict", "pending edit", {
        reason: "pending_edit_requires_decision",
      });
    });
    const view = panel(
      [
        item("rm-1", {
          conflictKind: "rating",
          incomingRatingChanged: true,
          pendingEditAwaitingModeration: true,
        }),
      ],
      { resolveRemoderation },
    );
    await settle();
    expect(
      card(view.container, "rm-1").querySelector("[data-pending-edit-warning]")?.textContent,
    ).toContain("buyer edit is waiting in the moderation queue");
    click(byText(card(view.container, "rm-1"), "button", "Accept incoming"));
    await settle();
    expect(
      view.container.querySelector('[data-remoderation-superseded="pending_edit"]')?.textContent,
    ).toContain("pending buyer edit waiting in the moderation queue");
  });

  it("falls back to a generic badge when the change has no kind to name", async () => {
    const view = panel([
      item("rm-1", {
        incomingDisclosureChanged: true,
        currentIncentiveDisclosed: true,
        incomingIncentiveDisclosed: true,
        incomingIncentiveKind: null,
      }),
    ]);
    await settle();
    expect(badges(view)).toEqual(["Disclosure changed"]);
  });

  it("shows no disclosure badges when the flag is not set, even with disclosure fields", async () => {
    const view = panel([
      item("rm-1", {
        incomingDisclosureChanged: false,
        currentIncentiveDisclosed: false,
        incomingIncentiveDisclosed: true,
        incomingIncentiveKind: "free_product",
        incomingAffiliation: "employee",
      }),
      item("rm-2"),
    ]);
    await settle();
    expect(badges(view)).toEqual([]);
    expect(card(view.container, "rm-2").querySelector("[data-disclosure-badge]")).toBeNull();
  });
});

describe("Overlap conflicts: reply visibility", () => {
  it.each([
    ["public", "Public reply"],
    ["private", "Private reply"],
    ["email_only", "Private reply"],
    ["unspecified", "Visibility unspecified — will stay private"],
    [null, "Visibility unspecified — will stay private"],
  ] as const)("shows %s as %j", async (incomingReplyPermission, expected) => {
    const view = panel([withReply({ incomingReplyPermission })]);
    await settle();
    expect(note(view)).toBe(expected);
  });

  it("says a reply public at source stays private when the storefront will not show it", async () => {
    const view = panel([
      withReply({ incomingReplyPermission: "public", incomingReplyPublic: false }),
    ]);
    await settle();
    expect(note(view)).toBe("Public at source — will stay private on storefront");
    expect(note(view)).not.toBe("Public reply");
  });

  it("says Public reply only when the storefront will show it too", async () => {
    const view = panel([
      withReply({ incomingReplyPermission: "public", incomingReplyPublic: true }),
    ]);
    await settle();
    expect(note(view)).toBe("Public reply");
  });

  it("prefers the permission over the older public flag", async () => {
    const view = panel([
      withReply({ incomingReplyPermission: "private", incomingReplyPublic: true }),
    ]);
    await settle();
    expect(note(view)).toBe("Private reply");
  });

  it.each([
    [true, "Public reply"],
    [false, "Private reply"],
    [null, "Visibility unspecified — will stay private"],
  ] as const)("falls back to the public flag %s from an older API", async (flag, expected) => {
    const view = panel([withReply({ incomingReplyPublic: flag })]);
    await settle();
    expect(note(view)).toBe(expected);
  });

  it("shows no visibility line when the export has no reply", async () => {
    const view = panel([item("rm-1", { incomingReplyPermission: "public" })]);
    await settle();
    expect(card(view.container, "rm-1").textContent).not.toMatch(
      /reply(?! )|Visibility unspecified/,
    );
    expect(card(view.container, "rm-1").textContent).not.toContain("Public reply");
  });
});

describe("Overlap conflicts: rating-blind", () => {
  it("never shows a star value on a card with every new field set", async () => {
    const view = panel([
      item("rm-1", {
        incomingRatingChanged: true,
        expectedReviewRevision: 3,
        incomingReplyBody: "Thanks.",
        incomingReplyPermission: "public",
        incomingDisclosureChanged: true,
        currentIncentiveDisclosed: false,
        incomingIncentiveDisclosed: true,
        incomingIncentiveKind: "free_product",
        incomingAffiliation: "employee",
      }),
    ]);
    await settle();
    const text = card(view.container, "rm-1").textContent ?? "";
    expect(text).toContain("Star rating changed in vendor export");
    expect(text).not.toMatch(/★|☆|\b[1-5](\.\d)?\s*(out of 5|\/\s*5|stars?)\b/i);
  });
});

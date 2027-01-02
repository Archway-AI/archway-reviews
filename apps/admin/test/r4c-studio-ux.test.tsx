// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ImportReport } from "../../../src/service/importers.ts";
import {
  type AdminSetupStatus,
  createReviewsAdminClient,
  isAdminSetupStatus,
  type RemoderationItem,
  ReviewsAdminApiError,
  type ReviewsAdminClient,
} from "../src/client.ts";
import { hostHealth, setupProgress } from "../src/studio/setup.ts";
import { CatalogView } from "../src/studio/views/CatalogView.tsx";
import { describeImport, ImportResult } from "../src/studio/views/importing/ImportResult.tsx";
import { RemoderationPanel } from "../src/studio/views/importing/RemoderationPanel.tsx";
import { ReviewsView } from "../src/studio/views/ReviewsView.tsx";
import { SetupPanel } from "../src/studio/views/settings/SetupPanel.tsx";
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

function show(
  node: React.ReactNode,
  client: Partial<ReviewsAdminClient>,
  location: { route: string; tab: string | null } = { route: "settings", tab: "setup" },
) {
  const runtime = {
    ...runtimeFor(client),
    location: { ...location, focus: false, embedded: false },
  } as ReturnType<typeof runtimeFor>;
  const view = mount(node, { runtime, tenant: TENANT });
  mounted.push(view);
  return { ...view, runtime };
}

type HostOverrides = Partial<AdminSetupStatus["host"]>;
const status = (
  over: Omit<Partial<AdminSetupStatus>, "host"> & { host?: HostOverrides } = {},
): AdminSetupStatus => setupStatus(over as Parameters<typeof setupStatus>[0]) as AdminSetupStatus;

const unauthorized = (error: string | null = "invalid_subject_token") =>
  status({
    host: { installed: true, authorized: false, connected: false, tokenExchangeError: error },
  });

const checkbox = (root: ParentNode, attr: string) =>
  root.querySelector<HTMLElement>(`[${attr}]`) ??
  root.querySelector<HTMLElement>(`[${attr}] [role="checkbox"]`)!;

describe("host health", () => {
  it("is connected only when installed, authorized and no exchange failed", () => {
    expect(hostHealth(status().host).connection).toBe("connected");
    expect(hostHealth(unauthorized().host)).toMatchObject({
      connection: "needs_reconnect",
      installed: true,
      authorized: false,
      error: "invalid_subject_token",
    });
    expect(
      hostHealth(
        status({ host: { installed: true, authorized: true, tokenExchangeError: "x" } }).host,
      ).connection,
    ).toBe("needs_reconnect");
    expect(
      hostHealth(status({ host: { installed: false, authorized: false, connected: false } }).host)
        .connection,
    ).toBe("not_installed");
  });

  it("reads an older API's connected flag as installed and authorized", () => {
    expect(hostHealth(status({ host: { connected: false } }).host)).toMatchObject({
      connection: "not_installed",
      installed: false,
      scopesGranted: null,
    });
  });

  it("never says Connected to the store when authorization failed", () => {
    const step = setupProgress(unauthorized(), new Set(), null).steps.find(
      (s) => s.id === "connect",
    );
    expect(step?.done).toBe(false);
    expect(step?.description).not.toContain("Connected to");
    expect(step?.description).toContain("Reconnect Shopify");
  });
});

describe("Setup: installed, authorized, scopes and sync", () => {
  it("shows separate status badges and the operator role", async () => {
    const view = show(<SetupPanel />, {
      getSetupStatus: async () =>
        status({
          actorRole: "lead",
          host: {
            installed: true,
            authorized: true,
            scopesGranted: ["read_orders", "write_products"],
          },
        }),
    });
    await settle();
    const text = view.container.textContent ?? "";
    expect(view.container.querySelector("[data-host-connection]")?.textContent).toBe("Connected");
    expect(text).toContain("Installed");
    expect(text).toContain("Authorized");
    expect(view.container.querySelector("[data-host-scopes]")?.textContent).toBe(
      "read_orderswrite_products",
    );
    expect(text).toContain("Metafield sync");
    expect(view.container.querySelector("[data-actor-role]")?.textContent).toBe(
      "Signed in as store lead",
    );
  });

  it("warns and offers a working Reconnect Shopify when authorization failed", async () => {
    const reconnectHost = vi.fn(async () => ({ ok: true as const, setup: status() }));
    const view = show(<SetupPanel />, {
      getSetupStatus: async () => unauthorized(),
      reconnectHost,
    });
    await settle();
    const text = view.container.textContent ?? "";
    expect(view.container.querySelector("[data-host-connection]")?.textContent).toBe(
      "Needs reconnect",
    );
    expect(text).not.toContain("Connected to");
    const alert = view.container.querySelector("[data-host-reconnect]")!;
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("Authorization failed");
    expect(alert.textContent).toContain("invalid_subject_token");
    await act(async () => byText(alert as HTMLElement, "button", "Reconnect Shopify").click());
    await settle();
    expect(reconnectHost).toHaveBeenCalledTimes(1);
  });

  it("explains a failed reconnect inline", async () => {
    const reconnectHost = vi.fn(async () => {
      throw new ReviewsAdminApiError(502, "token_exchange_failed", "x");
    });
    const view = show(<SetupPanel />, {
      getSetupStatus: async () => unauthorized(null),
      reconnectHost,
    });
    await settle();
    await act(async () => byText(view.container, "button", "Reconnect Shopify").click());
    await settle();
    expect(view.container.querySelector("[data-host-reconnect]")?.textContent).toContain(
      "Reconnect did not work",
    );
  });
});

const migrating = (over: Partial<AdminSetupStatus> = {}) =>
  status({
    metafieldSync: {
      enabled: false,
      syncedProducts: 0,
      pendingProducts: 0,
      failedProducts: 0,
      lastSyncedAt: null,
    },
    ...over,
  });

describe("Migration cutover", () => {
  it("explains migration mode and activates only after the confirmation", async () => {
    const activateCutover = vi.fn(async () => ({
      ok: true as const,
      metafieldSyncEnabled: true,
      requestsEnabled: true,
      productsQueued: 42,
    }));
    const view = show(<SetupPanel />, {
      getSetupStatus: async () => migrating({ actorRole: "lead" }),
      activateCutover,
    });
    await settle();
    const text = view.container.textContent ?? "";
    expect(text).toContain("Migration mode is active");
    expect(text).toContain("rehearsal imports will not overwrite");
    const activate = () =>
      byText<HTMLButtonElement>(view.container, "button", "Activate live cutover");
    expect(activate().disabled).toBe(true);
    click(checkbox(view.container, "data-cutover-confirm"));
    expect(activate().disabled).toBe(false);
    await act(async () => activate().click());
    await settle();
    expect(activateCutover).toHaveBeenCalledWith({
      confirmIncumbentDisabled: true,
      enableMetafieldSync: true,
    });
    expect(view.container.querySelector("[data-cutover-result]")?.textContent).toContain(
      "42 products are queued for rating sync",
    );
  });

  it("can turn on review requests in the same step when they are off", async () => {
    const activateCutover = vi.fn(async () => ({
      ok: true as const,
      metafieldSyncEnabled: true,
      requestsEnabled: true,
      productsQueued: 1,
    }));
    const base = migrating();
    const view = show(<SetupPanel />, {
      getSetupStatus: async () => ({ ...base, requests: { ...base.requests, enabled: false } }),
      activateCutover,
    });
    await settle();
    click(checkbox(view.container, "data-cutover-confirm"));
    click(checkbox(view.container, "data-cutover-requests"));
    await act(async () => byText(view.container, "button", "Activate live cutover").click());
    await settle();
    expect(activateCutover).toHaveBeenCalledWith({
      confirmIncumbentDisabled: true,
      enableMetafieldSync: true,
      enableRequests: true,
    });
  });

  it("stays locked for a moderator with an explanation", async () => {
    const view = show(<SetupPanel />, {
      getSetupStatus: async () => migrating({ actorRole: "moderator" }),
    });
    await settle();
    expect(
      byText<HTMLButtonElement>(view.container, "button", "Activate live cutover").disabled,
    ).toBe(true);
    expect(view.container.textContent).toContain("Store lead permission is required");
  });

  it("is absent once rating sync is on", async () => {
    const view = show(<SetupPanel />, { getSetupStatus: async () => status() });
    await settle();
    expect(view.container.textContent).not.toContain("Migration cutover");
  });
});

const ITEM: RemoderationItem = {
  id: "rm-1",
  reviewId: "rev-1",
  importBatchId: "batch-2",
  productId: "sku-kettle",
  authorName: "Priya S.",
  conflictKind: "multiple",
  currentState: "published",
  sourceStatusBefore: "published",
  sourceStatusAfter: "unpublished",
  currentTitle: "Boils fast",
  currentBody: "Heats quickly.",
  incomingTitle: "Boils fast",
  incomingBody: "Heats quickly. Lid broke.",
  incomingRatingChanged: true,
  currentReplyBody: null,
  incomingReplyBody: "Sorry about the lid.",
  incomingReplyPublic: null,
  createdAt: new Date("2026-12-30T15:00:00.000Z"),
};

const panel = (client: Partial<ReviewsAdminClient>, role: "lead" | "moderator" = "lead") =>
  show(<RemoderationPanel />, {
    getSetupStatus: async () => status({ actorRole: role }),
    listRemoderation: async () => ({
      items: [ITEM, { ...ITEM, id: "rm-2", incomingRatingChanged: false }],
      totalOpen: 2,
    }),
    ...client,
  });

describe("Overlap conflicts panel", () => {
  it("compares current and incoming side by side without any star rating", async () => {
    const view = panel({});
    await settle();
    const card = view.container.querySelector('[data-remoderation-item="rm-1"]')!;
    expect(card.textContent).toContain("sku-kettle");
    expect(card.textContent).toContain("Priya S.");
    expect(card.querySelector("[data-conflict-kind]")?.textContent).toBe("Several changes");
    const text = card.querySelector('[data-compare="Text"]')!;
    expect(text.hasAttribute("data-differs")).toBe(true);
    expect(text.querySelector('[data-side="current"]')?.textContent).toBe("Heats quickly.");
    expect(text.querySelector('[data-side="incoming"]')?.textContent).toBe(
      "Heats quickly. Lid broke.",
    );
    expect(card.querySelector('[data-compare="Title"]')?.hasAttribute("data-differs")).toBe(false);
    expect(card.querySelector('[data-compare="Visibility"]')?.textContent).toContain("Hidden");
    expect(card.querySelector('[data-compare="Reply"]')?.textContent).toContain(
      "Sorry about the lid.",
    );
    expect(card.querySelector("[data-rating-changed]")?.textContent).toBe(
      "Star rating changed in vendor export",
    );
    expect(
      view.container.querySelector('[data-remoderation-item="rm-2"] [data-rating-changed]'),
    ).toBeNull();
    expect(view.container.textContent).not.toMatch(/★|[1-5] stars?/);
  });

  it("resolves one conflict with the chosen action", async () => {
    const resolveRemoderation = vi.fn(async () => ({
      ok: true as const,
      id: "rm-1",
      reviewId: "rev-1",
      resolution: "hold_offline" as const,
      reviewState: "unpublished",
    }));
    const view = panel({ resolveRemoderation });
    await settle();
    const card = view.container.querySelector<HTMLElement>('[data-remoderation-item="rm-1"]')!;
    await act(async () => byText(card, "button", "Hold offline").click());
    expect(resolveRemoderation).toHaveBeenCalledWith("rm-1", "hold_offline");
  });

  it("resolves the selected conflicts in bulk", async () => {
    const bulkResolveRemoderation = vi.fn(async () => ({ ok: true as const, resolved: 2 }));
    const view = panel({ bulkResolveRemoderation });
    await settle();
    const bulk = view.container.querySelector<HTMLElement>("[data-remoderation-bulk]")!;
    expect(byText<HTMLButtonElement>(bulk, "button", "Keep existing for selected").disabled).toBe(
      true,
    );
    click(bulk.querySelector('[role="checkbox"]')!);
    expect(bulk.textContent).toContain("2 selected");
    await act(async () => byText(bulk, "button", "Accept incoming for selected").click());
    expect(bulkResolveRemoderation).toHaveBeenCalledWith(["rm-1", "rm-2"], "accept_incoming");
  });

  it("locks every action for a moderator", async () => {
    const view = panel({}, "moderator");
    await settle();
    const actions = [...view.container.querySelectorAll<HTMLButtonElement>("article button")];
    expect(actions.length).toBeGreaterThan(0);
    expect(actions.every((button) => button.disabled)).toBe(true);
    expect(view.container.textContent).toContain("Store lead permission is required");
  });

  it("points Reviews at the conflicts when some are open", async () => {
    const view = show(
      <ReviewsView />,
      {
        getSetupStatus: async () =>
          status({ counts: { ...status().counts, openRemoderationItems: 3 } }),
        listDecidedReviews: async () => ({ items: [], total: 0, limit: 25, offset: 0 }),
      },
      { route: "reviews", tab: "published" },
    );
    await settle();
    const banner = view.container.querySelector<HTMLElement>("[data-overlap-banner]")!;
    expect(banner.textContent).toContain("3 imported reviews differ");
    click(byText(banner, "button", "Resolve overlap conflicts"));
    expect(view.runtime.navigate).toHaveBeenCalledWith("catalog", { tab: "importers" });
  });
});

function report(counts: Partial<ImportReport["counts"]> = {}): ImportReport {
  return {
    batchId: "batch-1",
    source: "import_judgeme",
    counts: {
      total: 2,
      created: 2,
      publishedOnImport: 2,
      queuedForModeration: 0,
      merged: 0,
      remoderationOpened: 0,
      tombstoneSkipped: 0,
      unmapped: 0,
      conflicts: 0,
      ...counts,
    },
    unmapped: [],
    conflicts: [],
    rejectedMediaUrls: [],
  };
}

describe("Import result with overlap conflicts", () => {
  const overlap = {
    ...report({ created: 0, publishedOnImport: 0, merged: 2, remoderationOpened: 2 }),
    pictures: null,
  };

  it("does not say there was nothing new to import", () => {
    const copy = describeImport(overlap, "Judge.me", 2);
    expect(copy.title).toBe("2 overlap conflicts to resolve");
    expect(copy.notes.join(" ")).toContain("2 reviews differ between this file and Archway");
  });

  it("links to the conflicts panel", async () => {
    const onResolveConflicts = vi.fn();
    const view = show(
      <ImportResult
        report={overlap}
        format="judgeme"
        rowsInFile={2}
        onSeePublished={() => {}}
        onSeeQueue={() => {}}
        onAgain={() => {}}
        onResolveConflicts={onResolveConflicts}
      />,
      {},
    );
    click(byText(view.container, "button", "Resolve 2 overlap conflicts"));
    expect(onResolveConflicts).toHaveBeenCalledTimes(1);
  });
});

const JUDGEME =
  "title,body,rating,review_date,source,curated,reviewer_name,reviewer_email,product_id,product_handle,reply,picture_urls\n" +
  "Nice,Good kettle,5,2026-11-01,web,ok,Ann,ann@example.com,p1,kettle,Thanks!,\n";

function openImport(client: Partial<ReviewsAdminClient>) {
  return show(
    <CatalogView />,
    { listImports: async () => [], copyImportPictures: async () => NO_PICTURES, ...client },
    { route: "catalog", tab: "importers" },
  );
}
const NO_PICTURES = { next: null, added: 0, refused: 0, failed: 0 };

async function addFile(root: HTMLElement, file: File) {
  const input = root.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  for (let i = 0; i < 5; i++) await settle();
}

describe("Import form: public replies and role", () => {
  it("leaves the public-reply confirmation off unless the person ticks it", async () => {
    const runImport = vi.fn(async (_input: unknown) => report());
    const view = openImport({ runImport });
    await settle();
    await addFile(view.container, new File([JUDGEME], "judgeme.csv"));
    const box = checkbox(view.container, "data-confirm-public-replies");
    expect(box.getAttribute("aria-checked")).toBe("false");
    await act(async () => byText(view.container, "button", "Run import").click());
    await settle();
    expect(runImport.mock.calls[0]?.[0]).not.toHaveProperty("confirmPublicReplies");
  });

  it("sends confirmPublicReplies when ticked", async () => {
    const runImport = vi.fn(async (_input: unknown) => report());
    const view = openImport({ runImport });
    await settle();
    await addFile(view.container, new File([JUDGEME], "judgeme.csv"));
    click(checkbox(view.container, "data-confirm-public-replies"));
    await act(async () => byText(view.container, "button", "Run import").click());
    await settle();
    expect(runImport.mock.calls[0]?.[0]).toMatchObject({ confirmPublicReplies: true });
  });

  it("locks Run import for a moderator before any file is chosen", async () => {
    const view = openImport({
      getSetupStatus: async () => status({ actorRole: "moderator" }),
    });
    await settle();
    expect(view.container.textContent).toContain(
      "Store lead permission is required to import or backfill",
    );
    expect(view.container.querySelector("[data-actor-role]")?.textContent).toBe(
      "Signed in as moderator",
    );
    await addFile(view.container, new File([JUDGEME], "judgeme.csv"));
    expect(byText<HTMLButtonElement>(view.container, "button", "Run import").disabled).toBe(true);
  });

  it("shows the overlap conflicts panel on the Import tab when some are open", async () => {
    const view = openImport({
      getSetupStatus: async () =>
        status({ counts: { ...status().counts, openRemoderationItems: 1 } }),
      listRemoderation: async () => ({ items: [ITEM], totalOpen: 1 }),
    });
    await settle();
    await settle();
    expect(view.container.querySelector("#overlap-conflicts")).not.toBeNull();
    expect(view.container.querySelector('[data-remoderation-item="rm-1"]')).not.toBeNull();
  });
});

describe("Import form: a CSV over 20 MB", () => {
  it("streams every row in parts of at most 4 MiB without a 20 MB wall", async () => {
    const header =
      "title,body,rating,review_date,source,curated,reviewer_name,reviewer_email,product_id,product_handle,reply,picture_urls\n";
    const body = `"${"Pours well and keeps heat. ".repeat(12)}\nSecond line, ünïcode ✓"`;
    const lines: string[] = [header];
    let size = header.length;
    let rows = 0;
    while (size < 21 * 1024 * 1024) {
      const line = `Title ${rows},${body},5,2026-11-01,web,ok,Ann,a${rows}@example.com,p${rows % 50},h,,\n`;
      lines.push(line);
      size += line.length;
      rows++;
    }
    const file = new File(lines, "judgeme-export.csv");
    expect(file.size).toBeGreaterThan(20 * 1024 * 1024);

    const parts: { readonly bytes: number; readonly offset: number; readonly rows: number }[] = [];
    const runImport = vi.fn(
      async (input: { payload: string; part?: { offset: number; rows: number } }) => {
        parts.push({
          bytes: new TextEncoder().encode(input.payload).length,
          offset: input.part?.offset ?? -1,
          rows: input.part?.rows ?? -1,
        });
        expect(input.payload.startsWith(header)).toBe(true);
        return report({
          total: input.part?.rows ?? 0,
          created: input.part?.rows ?? 0,
          publishedOnImport: input.part?.rows ?? 0,
        });
      },
    );
    const view = openImport({ runImport: runImport as unknown as ReviewsAdminClient["runImport"] });
    await settle();
    await addFile(view.container, file);
    expect(view.container.textContent).not.toContain("larger than");
    expect(view.container.textContent).toContain(`${rows.toLocaleString("en-US")} rows`);
    expect(view.container.querySelector("[data-import-large]")).not.toBeNull();

    await act(async () => byText(view.container, "button", "Run import").click());
    for (let i = 0; i < 40 && parts.reduce((n, p) => n + p.rows, 0) < rows; i++) await settle();

    expect(parts.length).toBeGreaterThan(5);
    expect(parts.every((part) => part.bytes <= 4 * 1024 * 1024 && part.rows <= 2_000)).toBe(true);
    let next = 0;
    for (const part of parts) {
      expect(part.offset).toBe(next);
      next += part.rows;
    }
    expect(next).toBe(rows);
  }, 60_000);
});

function harness(payload: unknown, code = 200) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  const client = createReviewsAdminClient({
    baseUrl: "https://reviews.test",
    fetchImpl: async (input, init) => {
      calls.push({
        method: init?.method ?? "GET",
        url: String(input),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return new Response(JSON.stringify(payload), { status: code });
    },
  });
  return { calls, client };
}
const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

describe("client contract", () => {
  it("reconnects, activates cutover and pages the remoderation queue", async () => {
    const setup = harness({ ok: true, setup: wire(unauthorized()) });
    await expect(setup.client.reconnectHost()).resolves.toMatchObject({ ok: true });
    expect(setup.calls[0]).toMatchObject({
      method: "POST",
      url: "https://reviews.test/v1/admin/setup/reconnect",
    });

    const cut = harness({
      ok: true,
      metafieldSyncEnabled: true,
      requestsEnabled: false,
      productsQueued: 7,
    });
    await cut.client.activateCutover({ confirmIncumbentDisabled: true, enableMetafieldSync: true });
    expect(cut.calls[0]).toEqual({
      method: "POST",
      url: "https://reviews.test/v1/admin/setup/activate-cutover",
      body: { confirmIncumbentDisabled: true, enableMetafieldSync: true },
    });

    const list = harness({ items: [wire(ITEM)], totalOpen: 1 });
    await expect(list.client.listRemoderation()).resolves.toEqual({ items: [ITEM], totalOpen: 1 });
    expect(list.calls[0]?.url).toBe("https://reviews.test/v1/admin/remoderation?limit=50&offset=0");
  });

  it("rejects a remoderation item whose rating-changed flag is not a boolean", async () => {
    const bad = { ...(wire(ITEM) as object), incomingRatingChanged: "yes" };
    await expect(
      harness({ items: [bad], totalOpen: 1 }).client.listRemoderation(),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("resolves one and many conflicts", async () => {
    const one = harness({
      ok: true,
      id: "rm 1",
      reviewId: "r",
      resolution: "keep_existing",
      reviewState: "published",
    });
    await one.client.resolveRemoderation("rm 1", "keep_existing");
    expect(one.calls[0]).toEqual({
      method: "POST",
      url: "https://reviews.test/v1/admin/remoderation/rm%201/resolve",
      body: { resolution: "keep_existing" },
    });
    await expect(
      harness({
        ok: true,
        id: "other",
        reviewId: "r",
        resolution: "keep_existing",
        reviewState: "x",
      }).client.resolveRemoderation("rm-1", "keep_existing"),
    ).rejects.toMatchObject({ code: "invalid_response" });

    const many = harness({ ok: true, resolved: 2 });
    await many.client.bulkResolveRemoderation(["a", "b"], "hold_offline");
    expect(many.calls[0]?.body).toEqual({ ids: ["a", "b"], resolution: "hold_offline" });
  });

  it("passes confirmPublicReplies on preview and import, and maxOrders on backfill", async () => {
    const preview = harness({ id: "p", rows: [] });
    await preview.client.previewImport({
      format: "judgeme",
      payload: "x",
      confirmPublicReplies: true,
    });
    expect(preview.calls[0]?.body).toMatchObject({ confirmPublicReplies: true });

    const backfill = harness({
      ordersScanned: 50,
      ordersStored: 50,
      requestsScheduled: 0,
      nextCursor: null,
      truncatedOrders: 3,
    });
    await expect(
      backfill.client.runOrderBackfill({ mode: "evidence_only", maxOrders: 50 }),
    ).resolves.toMatchObject({ truncatedOrders: 3 });
    expect(backfill.calls[0]?.body).toEqual({ mode: "evidence_only", maxOrders: 50 });
  });

  it("accepts the new setup fields and refuses an unknown role", () => {
    const full = wire(
      status({
        actorRole: "moderator",
        host: {
          installed: true,
          authorized: false,
          scopesGranted: ["read_orders"],
          tokenExchangeError: null,
        },
        counts: { ...status().counts, openRemoderationItems: 4 },
      }),
    ) as Record<string, unknown>;
    const revived = {
      ...full,
      metafieldSync: { ...(full.metafieldSync as object), lastSyncedAt: null },
    };
    expect(isAdminSetupStatus(revived)).toBe(true);
    expect(isAdminSetupStatus({ ...revived, actorRole: "owner" })).toBe(false);
  });
});

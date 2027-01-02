// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AdminDataRequestExportSummary,
  type OrderBackfillResult,
  ReviewsAdminApiError,
  type ReviewsAdminClient,
} from "../src/client.ts";
import { BackfillCard } from "../src/studio/views/settings/BackfillCard.tsx";
import { PrivacyPanel } from "../src/studio/views/settings/PrivacyPanel.tsx";
import { SetupPanel } from "../src/studio/views/settings/SetupPanel.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { byText, click, deferred, mount, runtimeFor, setValue, settle } from "./dom-harness.tsx";
import { setupStatus } from "./setup-fixture.ts";

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const SAMPLE_TENANT = {
  state: "sample",
  store: { name: "Fieldwork Goods", domain: "fieldworkgoods.example.com", timezone: "UTC" },
} as const;

function show(node: React.ReactNode, client: Partial<ReviewsAdminClient>) {
  const view = mount(node, { runtime: runtimeFor(client), tenant: SAMPLE_TENANT });
  mounted.push(view);
  return view;
}

function exportItem(n: number, daysAgo: number): AdminDataRequestExportSummary {
  return {
    id: `export-${n}`,
    shopifyDataRequestId: `90${n}`,
    reviewCount: n,
    questionCount: 1,
    samplingCount: 2,
    createdAt: new Date(Date.UTC(2026, 5, 20 - daysAgo)),
    expiresAt: new Date(Date.UTC(2026, 6, 20 - daysAgo)),
  };
}

const forbidden = () => new ReviewsAdminApiError(403, "actor_not_allowed", "no");

describe("Privacy requests panel", () => {
  it("lists exports newest first with a count badge and their counts", async () => {
    const client = {
      listDataRequestExports: vi.fn(async () => ({
        exports: [exportItem(1, 5), exportItem(2, 1)],
        nextCursor: null,
      })),
    };
    const view = show(<PrivacyPanel />, client);
    await settle();
    const rows = [...view.container.querySelectorAll("[data-data-request]")];
    expect(rows.map((row) => row.getAttribute("data-data-request"))).toEqual([
      "export-2",
      "export-1",
    ]);
    expect(rows[0]?.textContent).toContain("2 reviews");
    expect(rows[0]?.textContent).toContain("1 question");
    expect(rows[0]?.textContent).toContain("2 samples");
    expect(rows[0]?.textContent).toMatch(/Created\s+\d+\s+Jun/);
    expect(rows[0]?.textContent).toMatch(/Expires\s+\d+\s+Jul/);
    expect(view.container.textContent).toContain("Customer data requests2");
    expect([...view.container.querySelectorAll("button")].map((b) => b.textContent)).not.toContain(
      "Load more",
    );
  });

  it("explains an empty list", async () => {
    const view = show(<PrivacyPanel />, {
      listDataRequestExports: async () => ({ exports: [], nextCursor: null }),
    });
    await settle();
    expect(view.container.textContent).toContain("when Shopify sends a customer data request");
    expect(view.container.textContent).toContain("expires");
  });

  it("appends the next page when Load more is pressed", async () => {
    const list = vi
      .fn<ReviewsAdminClient["listDataRequestExports"]>()
      .mockResolvedValueOnce({ exports: [exportItem(1, 1)], nextCursor: "c2" })
      .mockResolvedValueOnce({ exports: [exportItem(2, 2)], nextCursor: null });
    const view = show(<PrivacyPanel />, { listDataRequestExports: list });
    await settle();
    click(byText(view.container, "button", "Load more"));
    await settle();
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: "c2" }));
    expect(view.container.querySelectorAll("[data-data-request]")).toHaveLength(2);
    expect(view.container.textContent).toContain("Customer data requests2");
    expect([...view.container.querySelectorAll("button")].map((b) => b.textContent)).not.toContain(
      "Load more",
    );
  });

  it("saves the export text exactly as the API sent it", async () => {
    const body = '{\n  "reviews":[ ],  "note":"kept as sent"\n}';
    const getDataRequestExport = vi.fn(async () => body);
    const blobs: Blob[] = [];
    vi.stubGlobal("URL", {
      createObjectURL: (blob: Blob) => (blobs.push(blob), "blob:test"),
      revokeObjectURL: vi.fn(),
    });
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      names.push(this.download);
    });
    const view = show(<PrivacyPanel />, {
      listDataRequestExports: async () => ({ exports: [exportItem(1, 1)], nextCursor: null }),
      getDataRequestExport,
    });
    await settle();
    click(byText(view.container, "button", "Download JSON"));
    await settle();
    expect(getDataRequestExport).toHaveBeenCalledWith("export-1");
    expect(blobs).toHaveLength(1);
    expect(blobs[0]?.type).toBe("application/json");
    expect(await blobs[0]?.text()).toBe(body);
    expect(names).toEqual(["data-request-901.json"]);
  });

  it("tells a non-lead that only a store lead can see the list", async () => {
    const view = show(<PrivacyPanel />, {
      listDataRequestExports: async () => {
        throw forbidden();
      },
    });
    await settle();
    expect(view.container.textContent).toContain("Only a store lead can see privacy requests");
  });

  it("tells a non-lead who tries a download that only a store lead can", async () => {
    const view = show(<PrivacyPanel />, {
      listDataRequestExports: async () => ({ exports: [exportItem(1, 1)], nextCursor: null }),
      getDataRequestExport: async () => {
        throw forbidden();
      },
    });
    await settle();
    click(byText(view.container, "button", "Download JSON"));
    await settle();
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain(
      "Only a store lead",
    );
  });
});

function result(over: Partial<OrderBackfillResult> = {}): OrderBackfillResult {
  return {
    ordersScanned: 250,
    ordersStored: 200,
    requestsScheduled: 0,
    nextCursor: null,
    ...over,
  };
}

function backfill(run: ReviewsAdminClient["runOrderBackfill"]) {
  return show(<BackfillCard />, { runOrderBackfill: vi.fn(run) });
}

const runButton = (root: HTMLElement) => byText<HTMLButtonElement>(root, "button", "Run backfill");
const chooseInvite = (root: HTMLElement) =>
  click(byText(root, "button, [role=radio]", "Invite recent buyers"));
const counters = (root: HTMLElement) =>
  [...root.querySelectorAll("dd")].map((dd) => dd.textContent);
const daysInput = (root: HTMLElement) =>
  root.querySelector<HTMLInputElement>('input[type="number"]');

/** Runs one batch that reports more orders, stops after it, and leaves the card paused. */
async function pausedCard() {
  const first = deferred<OrderBackfillResult>();
  const view = backfill(() => first.promise);
  chooseInvite(view.container);
  click(runButton(view.container));
  await settle();
  click(byText(view.container, "button", "Stop"));
  first.resolve(result({ nextCursor: "n1" }));
  await settle();
  expect(view.container.textContent).toContain("Continue next batch");
  return view;
}

describe("Backfill past orders card", () => {
  it("sends no lookbackDays for Keep Verified Buyer badges and shows no days field", async () => {
    const run = vi.fn(async () => result());
    const view = show(<BackfillCard />, { runOrderBackfill: run });
    expect(daysInput(view.container)).toBeNull();
    click(runButton(view.container));
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]).toEqual([{ mode: "evidence_only", maxOrders: 50 }]);
    expect(view.container.textContent).toContain("Done");
  });

  it("sends lookbackDays for Invite recent buyers", async () => {
    const run = vi.fn(async () => result({ requestsScheduled: 12 }));
    const view = show(<BackfillCard />, { runOrderBackfill: run });
    chooseInvite(view.container);
    expect(daysInput(view.container)?.value).toBe("90");
    setValue(daysInput(view.container)!, "30");
    click(runButton(view.container));
    await settle();
    expect(run.mock.calls[0]).toEqual([
      { mode: "schedule_requests", lookbackDays: 30, maxOrders: 50 },
    ]);
    expect(view.container.textContent).toContain("12");
  });

  it("shows progress while reading orders", async () => {
    let finish!: (value: OrderBackfillResult) => void;
    const view = backfill(() => new Promise((resolve) => (finish = resolve)));
    click(runButton(view.container));
    await settle();
    expect(view.container.textContent).toContain("Reading orders… Batch 1");
    expect(() => runButton(view.container)).toThrow();
    finish(result());
    await settle();
    expect(view.container.textContent).not.toContain("Reading orders…");
  });

  it("reads every batch from one click, sums the counters and stops at a null cursor", async () => {
    const run = vi
      .fn<ReviewsAdminClient["runOrderBackfill"]>()
      .mockResolvedValueOnce(
        result({ ordersScanned: 250, ordersStored: 200, requestsScheduled: 10, nextCursor: "n1" }),
      )
      .mockResolvedValueOnce(
        result({ ordersScanned: 84, ordersStored: 70, requestsScheduled: 5, nextCursor: null }),
      );
    const view = show(<BackfillCard />, { runOrderBackfill: run });
    chooseInvite(view.container);
    click(runButton(view.container));
    await settle();
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0]).toEqual([
      { mode: "schedule_requests", lookbackDays: 90, maxOrders: 50 },
    ]);
    expect(run.mock.calls[1]).toEqual([
      { mode: "schedule_requests", lookbackDays: 90, maxOrders: 50, cursor: "n1" },
    ]);
    expect(counters(view.container)).toEqual(["334", "270", "15"]);
    expect(view.container.textContent).toContain("Done.");
    const buttons = [...view.container.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).not.toContain("Continue next batch");
    expect(buttons).not.toContain("Stop");
  });

  it("shows live totals and the batch number while the next batch is pending", async () => {
    const second = deferred<OrderBackfillResult>();
    const run = vi
      .fn<ReviewsAdminClient["runOrderBackfill"]>()
      .mockResolvedValueOnce(
        result({ ordersScanned: 50, ordersStored: 40, requestsScheduled: 3, nextCursor: "n1" }),
      )
      .mockReturnValueOnce(second.promise);
    const view = show(<BackfillCard />, { runOrderBackfill: run });
    click(runButton(view.container));
    await settle();
    expect(view.container.textContent).toContain("Reading orders… Batch 2");
    expect(counters(view.container)).toEqual(["50", "40", "3"]);
    second.resolve(result({ ordersScanned: 7, ordersStored: 5, nextCursor: null }));
    await settle();
    expect(counters(view.container)).toEqual(["57", "45", "3"]);
    expect(view.container.textContent).not.toContain("Reading orders…");
  });

  it("finishes the current batch on Stop, pauses, and continues from the saved cursor", async () => {
    const first = deferred<OrderBackfillResult>();
    const run = vi
      .fn<ReviewsAdminClient["runOrderBackfill"]>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(result({ ordersScanned: 9, ordersStored: 9, nextCursor: null }));
    const view = show(<BackfillCard />, { runOrderBackfill: run });
    click(runButton(view.container));
    await settle();
    click(byText(view.container, "button", "Stop"));
    first.resolve(result({ ordersScanned: 50, ordersStored: 40, nextCursor: "n1" }));
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).toContain("Paused");
    expect(counters(view.container)).toEqual(["50", "40", "0"]);
    expect(byText(view.container, "button", "Start over")).toBeTruthy();
    click(byText(view.container, "button", "Continue next batch"));
    await settle();
    expect(run.mock.calls[1]).toEqual([{ mode: "evidence_only", maxOrders: 50, cursor: "n1" }]);
    expect(counters(view.container)).toEqual(["59", "49", "0"]);
    expect(view.container.textContent).toContain("Done.");
  });

  it("starts over from the first batch with empty totals", async () => {
    const run = vi
      .fn<ReviewsAdminClient["runOrderBackfill"]>()
      .mockResolvedValueOnce(result({ ordersScanned: 50, nextCursor: "n1" }))
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(result({ ordersScanned: 5, ordersStored: 1, nextCursor: null }));
    const view = show(<BackfillCard />, { runOrderBackfill: run });
    click(runButton(view.container));
    await settle();
    click(byText(view.container, "button", "Start over"));
    await settle();
    expect(run.mock.calls[2]).toEqual([{ mode: "evidence_only", maxOrders: 50 }]);
    expect(counters(view.container)).toEqual(["5", "1", "0"]);
  });

  it("stops updating after the card unmounts mid-run", async () => {
    const first = deferred<OrderBackfillResult>();
    const run = vi
      .fn<ReviewsAdminClient["runOrderBackfill"]>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(result({ nextCursor: null }));
    const view = show(<BackfillCard />, { runOrderBackfill: run });
    click(runButton(view.container));
    await settle();
    view.unmount();
    first.resolve(result({ nextCursor: "n1" }));
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("shows how many orders were not read when Shopify returned part of the window", async () => {
    const run = vi
      .fn<ReviewsAdminClient["runOrderBackfill"]>()
      .mockResolvedValueOnce(result({ truncatedOrders: 1000, nextCursor: "n1" }))
      .mockResolvedValueOnce(result({ truncatedOrders: 204, nextCursor: null }));
    const view = show(<BackfillCard />, { runOrderBackfill: run });
    click(runButton(view.container));
    await settle();
    expect(view.container.textContent).toContain("1,204 orders not read");
    expect(view.container.textContent).toContain("Shopify returned fewer orders");
  });

  it("shows no not-read badge when nothing was cut", async () => {
    const view = backfill(async () => result({ truncatedOrders: 0 }));
    click(runButton(view.container));
    await settle();
    expect(view.container.textContent).not.toContain("not read");
  });

  it("explains a truncated window", async () => {
    const view = backfill(async () => result({ windowTruncated: true }));
    click(runButton(view.container));
    await settle();
    expect(view.container.textContent).toContain("Shopify returned only part of the window");
  });

  it("disables Run and explains when the days are out of range", () => {
    const view = backfill(async () => result());
    chooseInvite(view.container);
    for (const bad of ["0", "366", "", "2.5"]) {
      setValue(daysInput(view.container)!, bad);
      expect(runButton(view.container).disabled).toBe(true);
      expect(view.container.querySelector('[role="alert"]')?.textContent).toContain("1 to 365");
    }
    setValue(daysInput(view.container)!, "365");
    expect(runButton(view.container).disabled).toBe(false);
  });

  it("resets the run when the days change", async () => {
    const view = await pausedCard();
    setValue(daysInput(view.container)!, "60");
    expect(view.container.textContent).not.toContain("Continue next batch");
    expect(view.container.textContent).not.toContain("Orders read");
  });

  it("resets the run when the mode changes", async () => {
    const view = await pausedCard();
    click(byText(view.container, "button, [role=radio]", "Keep Verified Buyer badges"));
    expect(view.container.textContent).not.toContain("Continue next batch");
    expect(view.container.textContent).not.toContain("Orders read");
  });

  it("says only a store lead can run it on 403", async () => {
    const view = backfill(async () => {
      throw forbidden();
    });
    click(runButton(view.container));
    await settle();
    expect(view.container.textContent).toContain("Only a store lead can backfill orders");
  });

  it("says it needs a connected Shopify store on 404", async () => {
    const view = backfill(async () => {
      throw new ReviewsAdminApiError(404, "not_found", "missing");
    });
    click(runButton(view.container));
    await settle();
    expect(view.container.textContent).toContain("Backfill needs a connected Shopify store");
  });

  it("keeps the totals when a batch fails and retries it from the same cursor", async () => {
    const run = vi
      .fn<ReviewsAdminClient["runOrderBackfill"]>()
      .mockResolvedValueOnce(result({ ordersScanned: 250, nextCursor: "n1" }))
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(result({ ordersScanned: 10, nextCursor: null }));
    const view = show(<BackfillCard />, { runOrderBackfill: run });
    click(runButton(view.container));
    await settle();
    expect(run).toHaveBeenCalledTimes(2);
    expect(view.container.querySelector("dd")?.textContent).toBe("250");
    click(byText(view.container, "button", "Try this batch again"));
    await settle();
    expect(run.mock.calls[2]).toEqual([{ mode: "evidence_only", maxOrders: 50, cursor: "n1" }]);
    expect(view.container.querySelector("dd")?.textContent).toBe("260");
  });
});

function withRole(actorRole: "lead" | "moderator" | undefined) {
  const run = vi.fn<ReviewsAdminClient["runOrderBackfill"]>(async () => result());
  const view = show(<BackfillCard />, {
    runOrderBackfill: run,
    getSetupStatus: async () => setupStatus(actorRole ? { actorRole } : {}),
  });
  return { run, view };
}

describe("Backfill card roles", () => {
  it("locks every control and explains why for a moderator before they try", async () => {
    const { run, view } = withRole("moderator");
    await settle();
    expect(view.container.querySelector("[data-lead-only]")).not.toBeNull();
    expect(view.container.querySelector("[data-actor-role]")?.textContent).toContain("moderator");
    expect(runButton(view.container).disabled).toBe(true);
    click(runButton(view.container));
    await settle();
    expect(run).not.toHaveBeenCalled();
    click(byText(view.container, "button, [role=radio]", "Invite recent buyers"));
    expect(daysInput(view.container)).toBeNull();
  });

  it.each([["lead" as const], [undefined]])("keeps the controls on for role %s", async (role) => {
    const { run, view } = withRole(role);
    await settle();
    expect(view.container.querySelector("[data-lead-only]")).toBeNull();
    expect(runButton(view.container).disabled).toBe(false);
    click(runButton(view.container));
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
    if (role)
      expect(view.container.querySelector("[data-actor-role]")?.textContent).toContain("lead");
  });
});

describe("Setup tab", () => {
  it.each([
    ["shopify", true],
    ["commerce", false],
  ] as const)("shows Backfill past orders on a %s store: %s", async (kind, shown) => {
    const sample = createSampleReviewsAdminClient();
    const setup = await sample.getSetupStatus();
    const client = {
      ...sample,
      getSetupStatus: async () => ({
        ...setup,
        host: { ...setup.host, kind } as typeof setup.host,
      }),
    };
    const view = show(<SetupPanel />, client);
    await settle();
    expect(view.container.textContent?.includes("Backfill past orders")).toBe(shown);
  });
});

it("offers Try again when a store lead's access is refused", async () => {
  const listDataRequestExports = vi
    .fn()
    .mockRejectedValueOnce(forbidden())
    .mockResolvedValue({ exports: [], nextCursor: null });
  const view = show(<PrivacyPanel />, { listDataRequestExports });
  await settle();
  click(byText(view.container, "button", "Try again"));
  await settle();
  expect(listDataRequestExports).toHaveBeenCalledTimes(2);
  expect(view.container.textContent).toContain("No exports right now");
});

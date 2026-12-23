// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ImportReport } from "../../../src/service/importers.ts";
import { ReviewsAdminApiError } from "../src/client.ts";
import { describeError } from "../src/studio/runtime.tsx";
import { buildActivityEntries, describeActivityEntry } from "../src/studio/views/ActivityView.tsx";
import { CatalogView } from "../src/studio/views/CatalogView.tsx";
import { describeImport } from "../src/studio/views/importing/ImportResult.tsx";
import {
  countCsvRows,
  importParts,
  joinImportParts,
  splitCsv,
} from "../src/studio/views/importing/parts.ts";
import { byText, deferred, mount, runtimeFor, settle } from "./dom-harness.tsx";

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
  document.body.replaceChildren();
});

const OKENDO =
  "body,dateCreated,isVerifiedBuyer,rating\nGood,2026-11-01,true,5\nFine,2026-11-02,true,4\n";

const ALREADY_IN = new ReviewsAdminApiError(409, "command_conflict", "x", {
  reason: "import_batch_already_completed",
});

function report(counts: Partial<ImportReport["counts"]> = {}): ImportReport {
  return {
    batchId: "batch-1",
    source: "import_okendo",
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

function open(runImport: (input: unknown) => Promise<ImportReport>) {
  const runtime = {
    ...runtimeFor({ runImport }),
    location: { route: "catalog", tab: "importers", focus: false, embedded: false },
  } as const;
  const view = mount(<CatalogView />, { runtime });
  mounted.push(view);
  return { root: view.container, runtime };
}

async function addFile(root: HTMLElement, text: string, name = "reviews.csv") {
  const input = root.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: [new File([text], name)] });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
}

const pickByLetter = (root: HTMLElement, key: string) =>
  act(async () => {
    root
      .querySelector('[data-slot="select-trigger"]')!
      .dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });

const click = (root: HTMLElement, text: string) =>
  act(async () => byText(root, "button", text).click());

describe("the import screen", () => {
  it("shows progress, then what came in, then a blank form", async () => {
    const pending = deferred<ImportReport>();
    const runImport = vi.fn(() => pending.promise);
    const { root, runtime } = open(runImport);
    await addFile(root, OKENDO);
    expect(root.textContent).toContain("2 rows");
    expect(root.querySelector('[data-slot="select-trigger"]')?.textContent).toContain("Okendo CSV");

    await click(root, "Run import");
    expect(runImport).toHaveBeenCalledWith({ format: "okendo", payload: OKENDO });
    expect(root.querySelector('[role="status"]')?.textContent).toContain(
      "Importing 2 rows from Okendo",
    );
    expect(root.textContent).not.toContain("Run import");

    await act(async () => pending.resolve(report()));
    const title = byText(root, "h2", "2 reviews imported from Okendo");
    expect(document.activeElement).toBe(title);
    expect(root.textContent).toContain("All of them are published.");
    await click(root, "See published reviews");
    expect(runtime.navigate).toHaveBeenCalledWith("reviews", { tab: "published" });

    await click(root, "Import another file");
    expect(root.textContent).toContain("Choose an app export");
    expect(root.textContent).toContain("Drop a CSV or XML file, or browse");
    expect(root.textContent).not.toContain("reviews.csv");
  });

  it("keeps the file when nothing was found in it, so it can be tried with another app", async () => {
    const { root } = open(async () => report({ total: 0, created: 0, publishedOnImport: 0 }));
    await addFile(root, OKENDO);
    await click(root, "Run import");
    expect(byText(root, '[role="alert"]', /No reviews were found/)).toBeTruthy();
    expect(root.textContent).toContain("reviews.csv");
  });

  it("does not run a file under an app it does not come from until the person decides", async () => {
    const runImport = vi.fn(async () => report());
    const { root } = open(runImport);
    await addFile(root, OKENDO);
    await pickByLetter(root, "j");
    expect(root.querySelector("[data-import-mismatch]")?.textContent).toContain(
      "This looks like a file from Okendo, not Junip.",
    );
    expect(byText<HTMLButtonElement>(root, "button", "Run import").disabled).toBe(true);

    await click(root, "Keep Junip");
    expect(byText<HTMLButtonElement>(root, "button", "Run import").disabled).toBe(false);

    await addFile(root, OKENDO, "again.csv");
    await click(root, "Use Okendo");
    await click(root, "Run import");
    expect(runImport).toHaveBeenCalledWith({ format: "okendo", payload: OKENDO });
  });

  it("sends a long file in parts, shows how far it is and goes on after a stop", async () => {
    const long = `body,rating\n${"Good,5\n".repeat(4_500)}`;
    const second = deferred<ImportReport>();
    const send = vi
      .fn<(input: unknown) => Promise<ImportReport>>()
      .mockResolvedValueOnce(report({ total: 2000, created: 2000, publishedOnImport: 2000 }))
      .mockReturnValueOnce(second.promise);
    const { root } = open(send);
    await addFile(root, long);
    await pickByLetter(root, "j");
    await click(root, "Run import");
    expect(root.textContent).toContain("2,000 of 4,500 done");
    await act(async () => second.reject(new ReviewsAdminApiError(504, "http_error", "x")));
    expect(byText(root, '[role="alert"]', /stopped after 2,000 of 4,500 rows/)).toBeTruthy();

    send
      .mockRejectedValueOnce(ALREADY_IN)
      .mockResolvedValueOnce(report({ total: 2000, created: 2000, publishedOnImport: 2000 }))
      .mockResolvedValueOnce(report({ total: 500, created: 500, publishedOnImport: 500 }));
    await click(root, "Run import");
    expect(byText(root, "h2", /2,500 reviews imported from Judge.me/)).toBeTruthy();
    expect(root.textContent).toContain("2,000 rows repeat a review that is already here");
  });

  it("splits between records and repeats the header", () => {
    expect(splitCsv("a,b\n1,2\n", 2)).toEqual([{ payload: "a,b\n1,2\n", rows: 1 }]);
    expect(splitCsv('\n a,b\r\n1,"x\ny"\r\n\r\n3,4\r\n5,6', 2)).toEqual([
      { payload: '\n a,b\r\n1,"x\ny"\r\n\r\n3,4\r', rows: 2 },
      { payload: "\n a,b\r\n5,6", rows: 1 },
    ]);
  });

  it("numbers left-out rows across the whole file", async () => {
    const row = { rowIndex: 1, reason: "product_unmatched" };
    const sum = await importParts(
      [
        { payload: "1", rows: 3 },
        { payload: "2", rows: 3 },
      ],
      async () => ({ ...report({ total: 3, created: 2, unmapped: 1 }), unmapped: [row] }),
      () => {},
    );
    expect(sum.counts).toMatchObject({ total: 6, created: 4, unmapped: 2 });
    expect(sum.unmapped.map((r) => r.rowIndex)).toEqual([1, 4]);
  });

  it("counts records, not lines", () => {
    expect(countCsvRows('body,rating\r\n"two\nlines, ""quoted""",5\r\n\r\nplain,4')).toBe(2);
    expect(countCsvRows("body,rating\n")).toBe(0);
    expect(countCsvRows("")).toBe(0);
  });

  it("says what was left out and hides what did not happen", () => {
    const some = describeImport(
      report({
        total: 2460,
        created: 2454,
        publishedOnImport: 2454,
        merged: 6,
        mediaNotImported: 182,
      }),
      "Judge.me",
      2461,
    );
    expect(some.title).toBe("2,454 reviews imported from Judge.me");
    expect(some.notes).toEqual([
      "6 rows repeat a review that is already here, so they were not added again.",
      "182 pictures were not copied. Reviews cannot bring pictures over yet.",
      "1 row holds no review we could read, so it was left out.",
    ]);
    expect(describeImport(report(), "Okendo", 2).notes).toEqual([]);
    expect(
      describeImport(report({ created: 0, publishedOnImport: 0, merged: 2 }), "Okendo", 2),
    ).toMatchObject({ title: "Nothing new to import" });
    expect(
      describeImport(report({ publishedOnImport: 0, queuedForModeration: 2 }), "Okendo", 2).summary,
    ).toBe("They wait for your decision before going live.");
  });

  it("explains a file that was imported before", () => {
    expect(describeError(ALREADY_IN).title).toBe("This file is already imported");
  });

  it("lists imports in the activity log", () => {
    const at = new Date("2026-12-23T18:00:00Z");
    const batch = { batchId: "b", source: "import_okendo", startedAt: at, finishedAt: at } as const;
    const copy = (status: "completed" | "failed" | "running", counts = report().counts) =>
      describeActivityEntry(
        buildActivityEntries([], [], [], "ready", [
          { ...batch, status, counts: status === "completed" ? counts : null },
        ])[0]!,
      );
    expect(copy("completed")).toMatchObject({
      title: "2 reviews imported from Okendo",
      status: "Done",
    });
    expect(copy("failed")).toMatchObject({ title: "Import from Okendo failed", tone: "err" });
    expect(copy("running")).toMatchObject({ status: "Not finished" });

    const done = { ...batch, status: "completed", counts: report().counts } as const;
    const minutesAgo = (n: number) => new Date(at.getTime() - n * 60_000);
    const earlier = { ...done, startedAt: minutesAgo(9), finishedAt: minutesAgo(8) };
    const parts = joinImportParts([done, { ...done, batchId: "a" }, earlier]);
    expect(parts.map((entry) => entry.counts?.created)).toEqual([4, 2]);
  });
});

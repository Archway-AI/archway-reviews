// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ImportPicturesReport, ImportReport } from "../../../src/service/importers.ts";
import { ReviewsAdminApiError, type ReviewsAdminClient } from "../src/client.ts";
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
import { copyPictures } from "../src/studio/views/importing/pictures.ts";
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

const STILL_RUNNING = new ReviewsAdminApiError(409, "command_conflict", "x", {
  reason: "import_batch_already_running",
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

const withoutPictures = (counts?: Partial<ImportReport["counts"]>) => ({
  ...report(counts),
  pictures: null,
});

const olderServer = () => Promise.reject(new ReviewsAdminApiError(404, "not_found", "x"));

const NO_PICTURES = { next: null, added: 0, refused: 0, failed: 0 };

function open(
  runImport: (input: unknown) => Promise<ImportReport>,
  copyImportPictures: ReviewsAdminClient["copyImportPictures"] = async () => NO_PICTURES,
) {
  const runtime = {
    ...runtimeFor({ runImport, copyImportPictures, listImports: async () => [] }),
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

const listed = (...imports: Parameters<typeof joinImportParts>[0]) =>
  buildActivityEntries([], [], [], "ready", imports)
    .map(describeActivityEntry)
    .map(({ status, title, detail }) => [status, title, detail]);

describe("the import screen", () => {
  it("keeps the last report alongside the next file without running it", async () => {
    const run = vi.fn(async () => report());
    const { root } = open(run);
    await addFile(root, OKENDO);
    await click(root, "Run import");
    await addFile(root, OKENDO);
    expect(root.querySelector("[data-import-result]")?.textContent).toContain("Published");
    expect(root.textContent).toContain("Change file");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("checks Yotpo data on the device before sending anything", async () => {
    const run = vi.fn(async () => report());
    const { root } = open(run);
    await addFile(
      root,
      "Review ID,Review Score,Review Content,Product ID,Review Status\na,1,example,123,hidden",
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    const preview = root.querySelector('[aria-label="File preview"]');
    expect(preview?.textContent).toContain("Held back1");
    expect(preview?.textContent).toContain("24 hours");
    expect(preview?.textContent).not.toContain("example");
    expect(run).not.toHaveBeenCalled();
  });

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
    const title = byText(root, "h2", "Last import");
    expect(document.activeElement).toBe(title);
    expect(root.textContent).toContain("Drop a CSV or XML file, or browse");
    await click(root, "Import history in Activity");
    expect(runtime.navigate).toHaveBeenCalledWith("activity");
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
    expect(root.textContent).not.toContain("The import stopped");
    expect(root.textContent).toContain("reviews.csv");
    await pickByLetter(root, "j");
    expect(root.textContent).not.toContain("No reviews were found");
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
    expect(root.textContent).toContain(
      "This run skipped 2,000 rows in previously completed parts.",
    );
    expect(root.textContent).toContain("Check Activity for earlier counts and warnings.");
    expect(root.textContent).not.toMatch(/rows repeat|already here|no review we could read/);
  });

  it("splits between records and repeats the header", () => {
    expect(splitCsv("a,b\n1,2\n", 2)).toEqual([{ payload: "a,b\n1,2\n", rows: 1 }]);
    expect(splitCsv('\n a,b\r\n1,"x\ny"\r\n\r\n3,4\r\n5,6', 2)).toEqual([
      {
        payload: '\n a,b\r\n1,"x\ny"\r\n\r\n3,4\r',
        rows: 2,
        part: { offset: 0, rows: 2, of: 3 },
      },
      { payload: "\n a,b\r\n5,6", rows: 1, part: { offset: 2, rows: 1, of: 3 } },
    ]);
    const long = splitCsv("a\nééé\nb\nc\ndddddddddd\ne\n", 100, 9);
    expect(long.map((part) => part.payload)).toEqual([
      "a\nééé\nb\n",
      "a\nc\n",
      "a\ndddddddddd\n",
      "a\ne\n",
    ]);
  });

  it("adds the parts up and keeps the row numbers of the server", async () => {
    const sum = await importParts(
      [
        { payload: "1", rows: 3, part: { offset: 0, rows: 3, of: 6 } },
        { payload: "2", rows: 3, part: { offset: 3, rows: 3, of: 6 } },
      ],
      async ({ part }) => ({
        ...report({ total: 3, created: 2, unmapped: 1 }),
        unmapped: [{ rowIndex: part!.offset + 1, reason: "product_unmatched" }],
      }),
      () => {},
    );
    expect(sum.counts).toMatchObject({ total: 6, created: 4, unmapped: 2 });
    expect(sum.unmapped.map((r) => r.rowIndex)).toEqual([1, 4]);
  });

  it("keeps prior completions outside current counts, warnings and unread rows", async () => {
    const parts = [
      { payload: "first", rows: 2 },
      { payload: "prior", rows: 7 },
      { payload: "last", rows: 2 },
    ];
    const progress: number[] = [];
    const sum = await importParts(
      parts,
      async ({ payload }) => {
        if (payload === "prior") throw ALREADY_IN;
        if (payload === "first")
          return report({ total: 1, created: 0, publishedOnImport: 0, merged: 1, conflicts: 1 });
        return report();
      },
      (n) => progress.push(n),
    );
    expect(progress).toEqual([2, 9, 11]);
    expect(sum).toMatchObject({
      previouslyCompletedRows: 7,
      counts: { total: 3, created: 2, merged: 1, conflicts: 1 },
    });
    const copy = describeImport({ ...sum, pictures: null }, "Okendo", 11);
    expect(copy.summary).toContain("1 merged row where different Okendo review IDs");
    expect(copy.summary).toContain("This run skipped 7 rows in previously completed parts.");
    expect(copy.notes).toEqual(["1 row holds no review we could read, so it was left out."]);
    await expect(
      importParts(
        parts,
        () => Promise.reject(ALREADY_IN),
        () => {},
      ),
    ).rejects.toBe(ALREADY_IN);
  });

  it("waits for a part the server still works on", async () => {
    vi.useFakeTimers();
    try {
      const send = vi
        .fn<() => Promise<ImportReport>>()
        .mockRejectedValueOnce(STILL_RUNNING)
        .mockRejectedValueOnce(STILL_RUNNING)
        .mockRejectedValueOnce(ALREADY_IN)
        .mockResolvedValueOnce(report());
      const sum = importParts(
        [
          { payload: "1", rows: 2 },
          { payload: "2", rows: 2 },
        ],
        send,
        () => {},
      );
      await vi.runAllTimersAsync();
      expect(await sum).toMatchObject({
        previouslyCompletedRows: 2,
        counts: { total: 2, created: 2, merged: 0 },
      });

      const stuck = importParts(
        [{ payload: "1", rows: 2 }],
        async () => Promise.reject(STILL_RUNNING),
        () => {},
      );
      const refused = expect(stuck).rejects.toBe(STILL_RUNNING);
      await vi.runAllTimersAsync();
      await refused;
      expect(describeError(STILL_RUNNING).title).toBe("This file is still being imported");
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes on while the person looks at another page", async () => {
    const pending = deferred<ImportReport>();
    const first = open(() => pending.promise);
    await addFile(first.root, OKENDO);
    await click(first.root, "Run import");
    const leave = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(true);
    mounted.pop()!.unmount();

    const back = mount(<CatalogView />, { runtime: first.runtime });
    expect(back.container.textContent).toContain("Importing 2 rows from Okendo");
    back.unmount();
    await act(async () => pending.resolve(report()));
    expect(first.runtime.notify).toHaveBeenCalledWith(
      expect.objectContaining({ tone: "ok", title: "2 reviews imported from Okendo" }),
    );
    const afterwards = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(afterwards);
    expect(afterwards.defaultPrevented).toBe(false);

    const result = mount(<CatalogView />, { runtime: first.runtime });
    expect(byText(result.container, "h2", "Last import")).toBeTruthy();
    result.unmount();
    const fresh = mount(<CatalogView />, { runtime: first.runtime });
    mounted.push(fresh);
    expect(fresh.container.textContent).toContain("Drop a CSV or XML file, or browse");
  });

  it("tells the person once, on the page they are on", async () => {
    const pending = deferred<ImportReport>();
    const first = open(() => pending.promise);
    await addFile(first.root, OKENDO);
    await click(first.root, "Run import");
    mounted.pop()!.unmount();
    mounted.push(mount(<CatalogView />, { runtime: first.runtime }));
    await act(async () => pending.resolve(report()));
    expect(first.runtime.notify).not.toHaveBeenCalled();

    const nothing = deferred<ImportReport>();
    const other = open(() => nothing.promise);
    await addFile(other.root, OKENDO);
    await click(other.root, "Run import");
    mounted.splice(0).forEach((view) => view.unmount());
    await act(async () => nothing.resolve(report({ total: 0, created: 0, publishedOnImport: 0 })));
    expect(other.runtime.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        description: "Open Import under Catalog & feeds to see the reasons.",
      }),
    );
  });

  it("sends nothing more after the person signs out", async () => {
    vi.useFakeTimers();
    try {
      const run = new AbortController();
      const send = vi.fn(async () => report());
      const parts = [
        { payload: "1", rows: 2 },
        { payload: "2", rows: 2 },
      ];
      await expect(importParts(parts, send, () => run.abort(), run.signal)).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(1);

      const later = new AbortController();
      const busy = vi.fn(async () => Promise.reject(STILL_RUNNING));
      const waiting = expect(importParts(parts, busy, () => {}, later.signal)).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(100);
      later.abort();
      await waiting;
      expect(busy).toHaveBeenCalledTimes(1);

      const last = new AbortController();
      const leaves = vi.fn(async () => {
        last.abort();
        return report();
      });
      const onDone = vi.fn();
      await expect(
        importParts([{ payload: "1", rows: 2 }], leaves, onDone, last.signal),
      ).rejects.toThrow();
      expect(onDone).not.toHaveBeenCalled();

      const gone = new AbortController();
      const refused = vi.fn(async () => {
        gone.abort();
        throw STILL_RUNNING;
      });
      // No time passes here, so this hangs if the wait starts after the person has left.
      await expect(importParts(parts, refused, onDone, gone.signal)).rejects.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not say an import stopped when all of the file is in", async () => {
    const { root } = open(() => Promise.reject(ALREADY_IN));
    await addFile(root, OKENDO);
    await click(root, "Run import");
    await settle();
    expect(root.textContent).not.toContain("The import stopped");
  });

  it("sends a file that holds only a very long header line as it is", () => {
    const text = `${"a,".repeat(20)}b\n`;
    expect(splitCsv(text, 2, 10)).toEqual([{ payload: text, rows: 0 }]);
  });

  it("counts records, not lines", () => {
    expect(countCsvRows('body,rating\r\n"two\nlines, ""quoted""",5\r\n\r\nplain,4')).toBe(2);
    expect(countCsvRows("body,rating\n")).toBe(0);
    expect(countCsvRows("")).toBe(0);
  });

  it("warns when different source IDs merged into the same review", async () => {
    const result = report({
      created: 1,
      publishedOnImport: 0,
      queuedForModeration: 1,
      merged: 1,
      conflicts: 1,
    });
    const { root } = open(async () => ({
      ...result,
      conflicts: [{ rowIndex: 1, reason: "shared_source_review" }],
    }));
    await addFile(root, OKENDO);
    await click(root, "Run import");
    const panel = root.querySelector("[data-import-result]");
    expect(panel?.textContent).toContain("1 merged row");
    expect(panel?.textContent).toContain("different Okendo review IDs");
    expect(panel?.textContent).toContain("Check the source file");
    expect(panel?.textContent).toContain("Decide on 1 review");
    expect(
      [...panel!.querySelectorAll("button")]
        .find((b) => b.textContent === "Decide on 1 review")
        ?.closest("details"),
    ).toBeNull();
    expect(root.querySelector('[data-import-table="conflicts"]')?.textContent).toContain(
      "Different review IDs from this app point to the same review.",
    );
    expect(panel?.textContent).not.toMatch(
      /row repeats|already here|shared_source_review|Good|Fine/,
    );
    const rerun = describeImport(
      withoutPictures({ created: 0, publishedOnImport: 0, merged: 2, conflicts: 2 }),
      "Okendo",
      2,
    );
    expect(rerun.title).not.toBe("Nothing new to import");
    expect(rerun.summary).toContain("2 merged rows");
    expect(rerun.summary).not.toContain("already here");
  });

  it("says what was left out and hides what did not happen", () => {
    const some = describeImport(
      withoutPictures({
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
      "182 pictures were not copied. Only a CSV file brings pictures over.",
      "1 row holds no review we could read, so it was left out.",
    ]);
    expect(describeImport(withoutPictures(), "Okendo", 2).notes).toEqual([]);
    expect(
      describeImport(withoutPictures({ created: 0, publishedOnImport: 0, merged: 2 }), "Okendo", 2),
    ).toMatchObject({ title: "Nothing new to import" });
    expect(
      describeImport(withoutPictures({ publishedOnImport: 0, queuedForModeration: 2 }), "Okendo", 2)
        .summary,
    ).toBe("They wait for your decision.");
  });

  it("copies the pictures after the reviews and shows how far it is", async () => {
    const rest = deferred<ImportPicturesReport>();
    const copy = vi
      .fn<ReviewsAdminClient["copyImportPictures"]>()
      .mockResolvedValueOnce({ next: 1, added: 3, refused: 0, failed: 0 })
      .mockReturnValueOnce(rest.promise);
    const { root, runtime } = open(async () => report({ mediaNotImported: 6 }), copy);
    await addFile(root, OKENDO);
    await click(root, "Run import");
    expect(copy).not.toHaveBeenCalled();
    await click(root, "Copy pictures");
    expect(root.querySelector('[role="status"]')?.textContent).toContain(
      "Copying pictures from Okendo1 of 2 rows checked, 3 pictures copiedThe reviews are in.",
    );
    expect(copy.mock.calls.map(([{ from }]) => from)).toEqual([0, 1]);
    await act(async () => rest.resolve({ next: null, added: 1, refused: 1, failed: 1 }));
    expect(byText(root, "h2", "Last import")).toBeTruthy();
    expect(
      [...root.querySelectorAll("[data-import-notes] li")].map((li) => li.textContent),
    ).toEqual([
      "Check reuse permission for each new picture before choosing Approve media.",
      "4 pictures were copied.",
      "Okendo refused 1 picture.",
      "1 picture could not be copied. Check the link, the review status and the limit of 5 pictures per review.",
    ]);
    await click(root, "Review pending media");
    expect(runtime.navigate).toHaveBeenCalledWith("reviews", { tab: "queue" });
  });

  it("reports unsupported copying without invented totals or retry", async () => {
    const { root } = open(
      () => Promise.reject(ALREADY_IN),
      async () => {
        throw new ReviewsAdminApiError(404, "not_found", "missing");
      },
    );
    await addFile(root, OKENDO);
    await click(root, "Run import");
    await click(root, "Copy pictures");
    expect(root.textContent).toContain("server needs its next release");
    expect(root.textContent).not.toMatch(
      /Copy pictures|Skipped by the provider|Could not be copied/,
    );
  });
  it("adds the missing pictures of a file whose reviews are here already", async () => {
    const copy = vi
      .fn<ReviewsAdminClient["copyImportPictures"]>()
      .mockResolvedValueOnce({ ...NO_PICTURES, added: 2 });
    const { root, runtime } = open(() => Promise.reject(ALREADY_IN), copy);
    await addFile(root, OKENDO);
    await click(root, "Run import");
    await click(root, "Copy pictures");
    expect(byText(root, "h2", "2 pictures added from Okendo")).toBeTruthy();
    expect(root.textContent).toContain("New pictures are waiting for approval.");
    expect(root.textContent).toContain("This run skipped 2 rows in previously completed parts.");
    expect(root.textContent).not.toContain("already here");
    expect(root.querySelector("[data-import-notes]")?.textContent).toContain(
      "Check reuse permission for each new picture before choosing Approve media.",
    );

    await click(root, "Import another file");
    await addFile(root, OKENDO);
    copy
      .mockResolvedValueOnce({ ...NO_PICTURES, next: 1, unverifiedRows: 1 })
      .mockResolvedValueOnce({ ...NO_PICTURES, unverifiedRows: 1 });
    await click(root, "Run import");
    await click(root, "Copy pictures");
    expect(root.textContent).toContain(
      "2 rows reached the requested count or the copy limit. Compare the files before assuming they match.",
    );

    await click(root, "Import another file");
    await addFile(root, OKENDO);
    copy
      .mockResolvedValueOnce({ ...NO_PICTURES, next: 1, withheldRows: 1 })
      .mockResolvedValueOnce({ ...NO_PICTURES, withheldRows: 1 });
    await click(root, "Run import");
    await click(root, "Copy pictures");
    expect(root.textContent).toContain(
      "Pictures from 2 rows were withheld. Check source visibility before copying to a published review.",
    );

    await click(root, "Import another file");
    await addFile(root, OKENDO);
    copy.mockResolvedValueOnce(NO_PICTURES);
    await click(root, "Run import");
    await click(root, "Copy pictures");
    expect(runtime.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "This file is already imported" }),
    );
  });

  it("does not claim every picture when a link was blocked", () => {
    const copied = {
      ...withoutPictures({ created: 0, publishedOnImport: 0, merged: 1 }),
      pictures: { added: 1, refused: 0, failed: 0, ended: "done" },
    } as const;
    expect(describeImport(copied, "Okendo", 1).summary).toContain(
      "New pictures are waiting for approval.",
    );
    expect(
      describeImport({ ...copied, rejectedMediaUrls: ["http://a.example/1.jpg"] }, "Okendo", 1)
        .summary,
    ).toContain("New pictures are waiting for approval.");
  });

  it("says why a second run of the same file brought no pictures, or only some", async () => {
    const copy = vi.fn<ReviewsAdminClient["copyImportPictures"]>();
    const { root } = open(() => Promise.reject(ALREADY_IN), copy);
    const notes = () =>
      [...root.querySelectorAll("[data-import-notes] li")].map((li) => li.textContent);
    const runAgain = async () => {
      await addFile(root, OKENDO);
      await click(root, "Run import");
      await click(root, "Copy pictures");
      await settle();
    };

    copy.mockImplementationOnce(olderServer);
    await runAgain();
    expect(byText(root, "h2", "Check the earlier import")).toBeTruthy();
    expect(root.textContent).toContain("Check Activity for earlier counts and warnings.");
    expect(root.textContent).not.toContain("already here");
    expect(notes()).toEqual([
      "If this file holds pictures, they were not copied. The server needs its next release for that.",
    ]);
    expect(byText(root, "button", "See waiting reviews")).toBeTruthy();

    await click(root, "Import another file");
    copy.mockResolvedValueOnce({ ...NO_PICTURES, added: 1, failed: 1 });
    await runAgain();
    expect(root.textContent).toContain("New pictures are waiting for approval.");
  });

  it("stops asking for pictures when the other app hands over none", async () => {
    const refuse = vi.fn(async (_: unknown, from: number) => ({
      next: from + 5,
      added: 0,
      refused: 12,
      failed: 0,
    }));
    const signal = new AbortController().signal;
    expect(await copyPictures(OKENDO, refuse, () => {}, signal)).toMatchObject({
      ended: "refused",
    });
    expect(refuse).toHaveBeenCalledTimes(2);
    expect(await copyPictures(OKENDO, olderServer, () => {}, signal)).toMatchObject({
      ended: "unsupported",
    });
  });

  it("stops when the server does not get ahead", async () => {
    const stuck = vi.fn(async () => ({ next: 0, added: 1, refused: 0, failed: 0 }));
    const signal = new AbortController().signal;
    expect(await copyPictures(OKENDO, stuck, () => {}, signal)).toMatchObject({ ended: "stopped" });
    expect(stuck).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["answers", async () => NO_PICTURES],
    ["fails", olderServer],
  ])("does not finish when the person signs out while the last request %s", async (_, answer) => {
    const run = new AbortController();
    const send = async () => {
      run.abort();
      return answer();
    };
    await expect(copyPictures(OKENDO, send, () => {}, run.signal)).rejects.toThrow();
  });

  it("explains a file that was imported before", () => {
    expect(describeError(ALREADY_IN).title).toBe("This file is already imported");
    expect(describeError(ALREADY_IN).description).toContain(
      "Check Activity for earlier counts and warnings.",
    );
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
      title: "Import from Okendo: 2 reviews",
      status: "Done",
    });
    expect(
      copy("completed", report({ total: 8, unmapped: 4, tombstoneSkipped: 2 }).counts).detail,
    ).toContain("6 rows left out");
    const shared = report({ created: 1, publishedOnImport: 1, merged: 1, conflicts: 1 });
    expect(copy("completed", shared.counts).detail).toContain(
      "1 merged row where different Okendo review IDs",
    );
    expect(copy("failed")).toMatchObject({ title: "Import from Okendo failed", tone: "err" });
    expect(copy("running")).toMatchObject({ status: "Not finished" });

    expect(
      describeActivityEntry(
        buildActivityEntries([], [], [], "ready", [
          { ...batch, status: "completed", counts: report({ total: 0, created: 0 }).counts },
        ])[0]!,
      ),
    ).toMatchObject({
      status: "Nothing imported",
      detail: "No reviews were found in the file.",
    });
  });

  it("lists the parts of one file as one import and says when some are missing", () => {
    const at = new Date("2026-12-23T18:00:00Z");
    const piece = (
      offset: number,
      status: "completed" | "failed" | "running" = "completed",
      of = 5,
      fileId: string | undefined = `${of}`.padStart(64, "0"),
    ) =>
      ({
        batchId: `${of}-${offset}-${status}`,
        source: "import_okendo",
        status,
        counts: status === "completed" ? report().counts : null,
        part: { offset, rows: Math.min(2, of - offset), of, ...(fileId ? { fileId } : {}) },
        startedAt: at,
        finishedAt: at,
      }) as const;
    const whole = { ...piece(0), part: null };

    expect(listed(piece(4), piece(2), piece(2, "failed"), piece(0))).toEqual([
      ["Done", "Import from Okendo: 6 reviews", "All of them are published."],
    ]);
    expect(listed(piece(4), piece(2))).toEqual([
      [
        "Done",
        "Import from Okendo: 4 reviews",
        "Rows 3 to 5 of the file. All of them are published.",
      ],
    ]);
    const useless = report({ created: 0, publishedOnImport: 0, unmapped: 1 }).counts;
    expect(listed({ ...piece(4), counts: useless })).toEqual([
      [
        "Nothing imported",
        "No reviews were imported from Okendo",
        "Row 5 of the file. Nothing there could be used.",
      ],
    ]);
    expect(listed(piece(2, "failed"), piece(0))).toEqual([
      [
        "Not finished",
        "Import from Okendo: 2 reviews",
        "2 of 5 rows are in. Run the same file again to add the rest.",
      ],
    ]);
    expect(listed(piece(2, "running"), piece(0))).toEqual([
      ["Not finished", "Import from Okendo started", "2 of 5 rows are in."],
    ]);
    const first = {
      ...piece(0),
      counts: report({ created: 1, publishedOnImport: 1, merged: 1, conflicts: 1 }).counts,
    };
    const combined = listed(piece(4), piece(2), first)[0]!;
    expect(combined[2]).toContain("1 merged row where different Okendo review IDs");
    expect(combined[2]).not.toContain("previously completed");
    expect(listed(piece(4), piece(2), whole, piece(0)).map(([status]) => status)).toEqual([
      "Done",
      "Done",
    ]);
    expect(listed(whole, whole)).toHaveLength(2);
    expect(listed(piece(0), piece(4), piece(2), piece(0))).toHaveLength(2);
    expect(listed(piece(2, "completed", 9), piece(0))).toHaveLength(2);
  });
});

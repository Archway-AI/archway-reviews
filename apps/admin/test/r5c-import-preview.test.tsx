// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileCheck } from "../src/studio/views/importing/FileCheck.tsx";
import { checkFile, routeReviews } from "../src/studio/views/importing/file-check.ts";
import { ImportResult, reconciliationFor } from "../src/studio/views/importing/ImportResult.tsx";
import type { ImportOutcome } from "../src/studio/views/importing/job.ts";
import {
  findCompletedPart,
  findCompletedPartByHash,
  hashCsvFile,
  importParts,
  joinImportParts,
  PART_ROWS,
  partBatchHash,
  splitCsv,
} from "../src/studio/views/importing/parts.ts";
import { type AdminImportHistoryEntry, ReviewsAdminApiError } from "../src/client.ts";
import type {
  ImportPart,
  ImportReport,
  ReconciliationReport,
} from "../../../src/service/importers.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { ActivityView } from "../src/studio/views/ActivityView.tsx";
import { CatalogView } from "../src/studio/views/CatalogView.tsx";
import { byText, click, mount, runtimeFor, settle } from "./dom-harness.tsx";

/** Fields a newer import engine adds to the preview summary. Empty stands for an older engine. */
const engine = vi.hoisted(() => ({ extra: {} as Record<string, unknown> }));
vi.mock("../../../src/domain/csv-preview-shared.ts", async (original) => {
  const module = await original<typeof import("../../../src/domain/csv-preview-shared.ts")>();
  return {
    ...module,
    previewCsvExport: async (...args: Parameters<typeof module.previewCsvExport>) => ({
      ...(await module.previewCsvExport(...args)),
      ...engine.extra,
    }),
  };
});

const mounted: ReturnType<typeof mount>[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
  engine.extra = {};
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const signal = new AbortController().signal;

const YOTPO = [
  "Review ID,Review Score,Review Content,Product ID,Review Status,Comment Content,Comment Public",
  "a,5,Great,11,published,,",
  "b,4,Fine,11,hidden,,",
  "c,3,Okay,11,published,Thanks for the note,true",
  "d,2,Slow,11,published,We will sue you,true",
  "e,5,Good,11,published,Kept private,false",
].join("\n");

describe("the file check, live engine", () => {
  it("splits pending from held and reports zero pending when none are pending", async () => {
    const r = await checkFile("yotpo", YOTPO, signal);
    expect(r).toMatchObject({ ready: 5, published: 4, held: 1, pending: 0 });
  });

  it("finds the reply the import will refuse, with its row and reason, and leaves it out of ready", async () => {
    const r = await checkFile("yotpo", YOTPO, signal);
    expect(r.repliesDiscarded).toBe(1);
    // Zero-based among the data rows: the reply on the fourth data row.
    expect(r.repliesDiscardedExamples).toEqual([{ rowIndex: 3, reason: "reply_lint" }]);
    expect(r.publicReplies).toBe(1);
    expect(r.privateReplies).toBe(1);
  });

  it("renders the routing, naming the data row of the discarded reply", async () => {
    vi.useFakeTimers();
    const view = mount(<FileCheck source="yotpo" text={YOTPO} />);
    mounted.push(view);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    const text = view.container.textContent ?? "";
    expect(text).toContain("Published4");
    expect(text).toContain("Pending0");
    expect(text).toContain("Held back1");
    expect(text).toContain("Replies ready (public)1");
    expect(text).toContain("Replies ready (private)1");
    expect(text).toContain("Replies discarded1");
    expect(text).toContain("Data row 4 (reply lint)");
  });
});

describe("the file check, newer engine", () => {
  it("splits held back into pending and held", () => {
    const summary = {
      publishedReviews: 3,
      heldBackReviews: 3,
      pendingReviews: 2,
      heldReviews: 1,
      replies: { total: 4, public: 3, restricted: 1 },
      repliesDiscarded: 2,
      repliesDiscardedExamples: [{ rowIndex: 0, reason: "reply_too_long" }],
    } as unknown as Parameters<typeof routeReviews>[0];
    expect(routeReviews(summary)).toMatchObject({
      published: 3,
      pending: 2,
      held: 1,
      repliesPublic: 3,
      repliesPrivate: 1,
      repliesDiscarded: 2,
      repliesDiscardedExamples: [{ rowIndex: 0, reason: "reply_too_long" }],
    });
  });

  it("takes pending out of held back when the engine counts only pending", () => {
    const summary = {
      publishedReviews: 1,
      heldBackReviews: 4,
      pendingReviews: 3,
      replies: { total: 0, public: 0, restricted: 0 },
    } as unknown as Parameters<typeof routeReviews>[0];
    expect(routeReviews(summary)).toMatchObject({ pending: 3, held: 1 });
  });

  it("shows pending, held and the engine's discarded rows, not the ones found here", async () => {
    engine.extra = {
      pendingReviews: 2,
      heldReviews: 1,
      repliesDiscarded: 3,
      repliesDiscardedExamples: [
        { rowIndex: 0, reason: "reply_too_long" },
        { rowIndex: 6, reason: "unreadable_characters" },
      ],
    };
    const r = await checkFile("yotpo", YOTPO, signal);
    expect(r).toMatchObject({ pending: 2, held: 1, repliesDiscarded: 3 });
    // The engine already excludes discarded replies from `summary.replies.public`.
    expect(r.publicReplies).toBe(1);
    vi.useFakeTimers();
    const view = mount(<FileCheck source="yotpo" text={YOTPO} />);
    mounted.push(view);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    const text = view.container.textContent ?? "";
    expect(text).toContain("Pending2");
    expect(text).toContain("Held back1");
    expect(text).toContain("Replies discarded3");
    expect(text).toContain("Data row 1 (reply too long), Data row 7 (unreadable characters)…");
    expect(text).not.toContain("breaks reply rules");
  });

  it("shows the count alone when the engine lists no rows and none can be found", async () => {
    engine.extra = { repliesDiscarded: { total: 2, rows: [] } };
    vi.useFakeTimers();
    const view = mount(
      <FileCheck
        source="yotpo"
        text={"Review ID,Review Score,Review Content,Product ID\na,5,Great,11"}
      />,
    );
    mounted.push(view);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    const text = view.container.textContent ?? "";
    expect(text).toContain("Replies discarded2");
    expect(text).toContain("2 replies · Row numbers are not available.");
  });
});

const outcome = (over: Record<string, unknown> & { counts?: object } = {}): ImportOutcome =>
  ({
    batchId: "batch/42",
    source: "import_yotpo",
    counts: {
      total: 10,
      created: 7,
      publishedOnImport: 4,
      queuedForModeration: 3,
      merged: 2,
      remoderationOpened: 1,
      tombstoneSkipped: 0,
      unmapped: 1,
      conflicts: 0,
      mediaNotImported: 5,
      conflictsOpened: 1,
      videosNotImported: 2,
      repliesDropped: 3,
      ...over.counts,
    },
    unmapped: [{ rowIndex: 8, reason: "product_unmatched" }],
    conflicts: [],
    rejectedMediaUrls: ["http://bad.example/x.jpg"],
    pictures: null,
    ...over,
  }) as unknown as ImportOutcome;

function showResult(report: ImportOutcome, rowsInFile: number | null = 10) {
  const view = mount(
    <ImportResult
      report={report}
      format="yotpo"
      rowsInFile={rowsInFile}
      onSeePublished={() => {}}
      onSeeQueue={() => {}}
      onAgain={() => {}}
    />,
  );
  mounted.push(view);
  return view;
}

function rows(root: HTMLElement): Record<string, string> {
  const pairs = [...root.querySelectorAll("[data-import-result] dl > div")].map(
    (row) =>
      [
        row.querySelector("dt")?.textContent ?? "",
        row.querySelector("dd")?.textContent ?? "",
      ] as const,
  );
  return Object.fromEntries(pairs);
}

function capture() {
  const blobs: Blob[] = [];
  const names: string[] = [];
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    blobs.push(blob as Blob);
    return "blob:report";
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    names.push(this.download);
  });
  return { blobs, names };
}

describe("the import result", () => {
  it("lists where every row went, including what a newer server reports", () => {
    const view = showResult(outcome());
    expect(rows(view.container)).toMatchObject({
      "Rows in the file": "10",
      Published: "4",
      "Waiting for a decision": "3",
      "Already here": "2",
      "Overlap conflicts": "1",
      "Replies dropped": "3",
      "Pictures not copied": "5",
      "Videos not copied": "2",
      "Left out": "1",
    });
  });

  it("leaves out what an older server does not report", () => {
    const view = showResult(
      outcome({
        counts: {
          remoderationOpened: 0,
          mediaNotImported: 0,
          conflictsOpened: undefined,
          videosNotImported: undefined,
          repliesDropped: undefined,
        },
      }),
    );
    const shown = rows(view.container);
    expect(shown).not.toHaveProperty("Replies dropped");
    expect(shown).not.toHaveProperty("Videos not copied");
    expect(shown).not.toHaveProperty("Pictures not copied");
  });

  it("downloads a report built from the counts when the server sends none", async () => {
    const { blobs, names } = capture();
    const view = showResult(outcome());
    const before = Date.now();
    click(byText(view.container, "button", "Download reconciliation report (JSON)"));
    expect(names).toEqual(["reconciliation-batch-42.json"]);
    expect(blobs[0]?.type).toBe("application/json");
    const json = JSON.parse(await blobs[0]!.text());
    expect(json).toMatchObject({
      batchId: "batch/42",
      source: "import_yotpo",
      rowsInFile: 10,
      counts: {
        total: 10,
        created: 7,
        repliesDropped: 3,
        videosNotImported: 2,
        mediaNotImported: 5,
      },
      unmapped: [{ rowIndex: 8, reason: "product_unmatched" }],
      conflicts: [],
      rejectedMediaUrls: ["http://bad.example/x.jpg"],
    });
    expect(Date.parse(json.generatedAt)).toBeGreaterThanOrEqual(before);
    expect(new Date(json.generatedAt).toISOString()).toBe(json.generatedAt);
  });

  it("downloads the server's own report unchanged when it sends one", async () => {
    const { blobs } = capture();
    const sent = {
      version: 1,
      sourceRows: 10,
      reviews: { published: 4, pending: 3 },
      note: "from the server",
    };
    const view = showResult(outcome({ reconciliationReport: sent }));
    click(byText(view.container, "button", "Download reconciliation report (JSON)"));
    expect(JSON.parse(await blobs[0]!.text())).toEqual(sent);
  });

  it("ignores a reconciliation report that is not an object", () => {
    const report = outcome({ reconciliationReport: "oops" });
    expect(reconciliationFor(report, "yotpo", 10, new Date(0))).toMatchObject({
      batchId: "batch/42",
      generatedAt: "1970-01-01T00:00:00.000Z",
    });
  });

  it("offers no download for a run that only copied pictures", () => {
    const view = showResult(outcome({ batchId: null }));
    expect(view.container.textContent).not.toContain("Download reconciliation report");
  });
});

/** A Yotpo file of `rows` data rows. */
const yotpoRows = (dataRows: number) =>
  [
    "Review ID,Review Score,Review Content,Product ID,Review Status,Comment Content,Comment Public",
    ...Array.from({ length: dataRows }, (_, i) => `r${i},5,Fine,11,published,,`),
  ].join("\n");

/** What the server sends for each part. Row numbers already count from the start of the file. */
const FIRST_PART: ReconciliationReport = {
  sourceRows: 2000,
  acceptedRows: 1990,
  created: 1980,
  merged: 10,
  duplicates: 1,
  remoderationOpened: 2,
  published: 1900,
  pending: 50,
  held: 30,
  starsBefore: [1, 2, 3, 4, 10],
  starsAfter: [5, 6, 7, 8, 1910],
  verifiedClaimed: 100,
  verifiedConfirmed: 90,
  verifiedUnmatched: 10,
  repliesPublic: 40,
  repliesPrivate: 5,
  repliesDiscarded: {
    total: 2,
    rows: [
      { rowIndex: 10, reason: "reply_lint" },
      { rowIndex: 1999, reason: "reply_too_long" },
    ],
  },
  mediaLinksFound: 7,
  disclosuresHeld: 3,
  unmappedCount: 10,
};
const SECOND_PART: ReconciliationReport = {
  sourceRows: 1,
  acceptedRows: 1,
  created: 1,
  merged: 0,
  duplicates: 0,
  remoderationOpened: 0,
  published: 0,
  pending: 0,
  held: 1,
  starsBefore: [5, 6, 7, 8, 1910],
  starsAfter: [5, 6, 7, 8, 1910],
  verifiedClaimed: 1,
  verifiedConfirmed: 0,
  verifiedUnmatched: 1,
  repliesPublic: 0,
  repliesPrivate: 0,
  repliesDiscarded: { total: 1, rows: [{ rowIndex: 2000, reason: "reply_lint" }] },
  mediaLinksFound: 0,
  disclosuresHeld: 1,
  unmappedCount: 0,
};

/** The whole file: every count summed, stars from the first part's before to the last part's after. */
const WHOLE_FILE = {
  sourceRows: 2001,
  acceptedRows: 1991,
  created: 1981,
  merged: 10,
  duplicates: 1,
  remoderationOpened: 2,
  published: 1900,
  pending: 50,
  held: 31,
  starsBefore: [1, 2, 3, 4, 10],
  starsAfter: [5, 6, 7, 8, 1910],
  verifiedClaimed: 101,
  verifiedConfirmed: 90,
  verifiedUnmatched: 11,
  repliesPublic: 40,
  repliesPrivate: 5,
  repliesDiscarded: {
    total: 3,
    rows: [
      { rowIndex: 10, reason: "reply_lint" },
      { rowIndex: 1999, reason: "reply_too_long" },
      { rowIndex: 2000, reason: "reply_lint" },
    ],
  },
  mediaLinksFound: 7,
  disclosuresHeld: 4,
  unmappedCount: 10,
  batchIds: ["batch-a", "batch-b"],
  partCount: 2,
};

const partReport = (
  batchId: string,
  total: number,
  reconciliationReport?: ReconciliationReport,
): ImportReport =>
  ({
    batchId,
    source: "import_yotpo",
    counts: {
      total,
      created: total,
      publishedOnImport: total,
      queuedForModeration: 0,
      merged: 0,
      remoderationOpened: 0,
      tombstoneSkipped: 0,
      unmapped: 0,
      conflicts: 0,
      mediaNotImported: 0,
    },
    unmapped: [],
    conflicts: [],
    rejectedMediaUrls: [],
    ...(reconciliationReport ? { reconciliationReport } : {}),
  }) as ImportReport;

/** Imports a 2,001-row file the way the Studio does: two parts, one request each. */
async function importTwoParts(second: ReconciliationReport | null = SECOND_PART) {
  const parts = splitCsv(yotpoRows(PART_ROWS + 1));
  expect(parts.map((part) => part.part)).toEqual([
    { offset: 0, rows: 2000, of: 2001 },
    { offset: 2000, rows: 1, of: 2001 },
  ]);
  return importParts(
    parts,
    async ({ part }) =>
      part?.offset === 0
        ? partReport("batch-a", 2000, FIRST_PART)
        : partReport("batch-b", 1, second ?? undefined),
    () => {},
  );
}

describe("the reconciliation report of a file in parts", () => {
  it("keeps every field of a 2,001-row import, with file totals and file row numbers", async () => {
    const file = await importTwoParts();
    expect(file.reconciliationReport).toEqual(WHOLE_FILE);
    expect(file.batchId).toBe("batch-a, batch-b");
    expect(file.counts.total).toBe(2001);
  });

  it("downloads the whole file's report, not the last part's", async () => {
    const file = await importTwoParts();
    const { blobs } = capture();
    const view = showResult({ ...file, pictures: null }, 2001);
    click(byText(view.container, "button", "Download reconciliation report (JSON)"));
    expect(JSON.parse(await blobs[0]!.text())).toEqual(WHOLE_FILE);
  });

  it("marks a one-part import with its batch too", async () => {
    const threeRowReport: ReconciliationReport = {
      ...FIRST_PART,
      sourceRows: 3,
      acceptedRows: 3,
      created: 3,
      merged: 0,
      unmappedCount: 0,
    };
    const file = await importParts(
      splitCsv(yotpoRows(3)),
      async () => partReport("batch-one", 3, threeRowReport),
      () => {},
    );
    expect(file.reconciliationReport).toEqual({
      ...threeRowReport,
      batchIds: ["batch-one"],
      partCount: 1,
    });
    const { blobs } = capture();
    const view = showResult({ ...file, pictures: null }, 3);
    click(byText(view.container, "button", "Download reconciliation report (JSON)"));
    expect(JSON.parse(await blobs[0]!.text())).toEqual({
      ...threeRowReport,
      batchIds: ["batch-one"],
      partCount: 1,
    });
  });

  it("says which rows an earlier run completed", async () => {
    const earlier = new ReviewsAdminApiError(409, "command_conflict", "done before", {
      reason: "import_batch_already_completed",
    });
    const file = await importParts(
      splitCsv(yotpoRows(PART_ROWS + 1)),
      async ({ part }) => {
        if (part?.offset === 0) throw earlier;
        return partReport("batch-b", 1, SECOND_PART);
      },
      () => {},
    );
    expect(file.previouslyCompletedRows).toBe(2000);
    expect(file.reconciliationReport).toEqual({
      ...SECOND_PART,
      batchIds: ["batch-b"],
      partCount: 1,
      incomplete: true,
      previouslyCompletedRows: 2000,
    });
    // Missing earlier report withholds the immediate download button too (matching Activity).
    const view = showResult({ ...file, pictures: null }, 2001);
    expect(view.container.textContent).not.toContain("Download reconciliation report");
  });

  it("builds the report from the counts when a part came back without one", async () => {
    const file = await importTwoParts(null);
    expect(file.reconciliationReport).toBeUndefined();
    const json = reconciliationFor({ ...file, pictures: null }, "yotpo", 2001, new Date(0));
    expect(json).toMatchObject({ batchId: "batch-a, batch-b", rowsInFile: 2001 });
    expect(json).not.toHaveProperty("repliesDiscarded");
  });
});

const ALREADY_IN = new ReviewsAdminApiError(409, "command_conflict", "done before", {
  reason: "import_batch_already_completed",
});

const FILE_ID_ONE = "1".repeat(64);
const FIRST_HALF: ImportPart = { offset: 0, rows: 2000, of: 2001, fileId: FILE_ID_ONE };
const LAST_ROW: ImportPart = { offset: 2000, rows: 1, of: 2001, fileId: FILE_ID_ONE };

const completed = (
  batchId: string,
  part: ImportPart,
  minute: number,
  reconciliationReport: ReconciliationReport | null,
): AdminImportHistoryEntry => ({
  batchId,
  source: "import_yotpo",
  status: "completed",
  counts: partReport(batchId, part.rows).counts,
  part,
  startedAt: new Date(Date.UTC(2026, 11, 30, 10, minute)),
  finishedAt: new Date(Date.UTC(2026, 11, 30, 10, minute, 30)),
  reconciliationReport,
});

/** The stored batch of the file's first 2,000 rows, from the run that was interrupted. */
const PART_ONE = completed("batch-a", FIRST_HALF, 0, FIRST_PART);
/** The import history once both parts are in. Newest first, as the API lists it. */
const BOTH_PARTS = [completed("batch-b", LAST_ROW, 5, SECOND_PART), PART_ONE];

const fromHistory = (history: readonly AdminImportHistoryEntry[]) => async (part: ImportPart) =>
  findCompletedPart(history, "import_yotpo", part);

/** Imports the 2,001-row file against a server that already holds the parts in `done`. */
function importAgain(done: readonly number[], history: readonly AdminImportHistoryEntry[]) {
  return importParts(
    splitCsv(yotpoRows(PART_ROWS + 1)),
    async ({ part }) => {
      if (done.includes(part!.offset)) throw ALREADY_IN;
      return part!.offset === 0
        ? partReport("batch-a", 2000, FIRST_PART)
        : partReport("batch-b", 1, SECOND_PART);
    },
    () => {},
    undefined,
    fromHistory(history),
  );
}

/** The JSON a person gets from the import result's download button. */
async function downloadedFromResult(report: ImportOutcome, rowsInFile: number | null = 2001) {
  const { blobs, names } = capture();
  const view = showResult(report, rowsInFile);
  click(byText(view.container, "button", "Download reconciliation report (JSON)"));
  return { json: JSON.parse(await blobs[0]!.text()) as unknown, name: names[0] };
}

describe("a 2,001-row file in two parts has one report, however it went up", () => {
  it("fresh: both parts run now", async () => {
    const file = await importTwoParts();
    expect(file.reconciliationReport).toEqual(WHOLE_FILE);
    expect((await downloadedFromResult({ ...file, pictures: null })).json).toEqual(WHOLE_FILE);
  });

  it("resumed: part 1 completed on the interrupted run, part 2 runs now", async () => {
    const file = await importAgain([0], [PART_ONE]);
    expect(file.batchId).toBe("batch-a, batch-b");
    expect(file.previouslyCompletedRows).toBe(2000);
    expect(file.reconciliationReport).toEqual(WHOLE_FILE);
    const downloaded = await downloadedFromResult({ ...file, pictures: null });
    expect(downloaded.name).toBe("reconciliation-batch-a-batch-b.json");
    expect(downloaded.json).toEqual(WHOLE_FILE);
  });

  it("duplicate retry: every part completed before", async () => {
    const file = await importAgain([0, 2000], BOTH_PARTS);
    expect(file.batchId).toBe("batch-a, batch-b");
    expect(file.previouslyCompletedRows).toBe(2001);
    expect(file.counts.total).toBe(0);
    expect(file.reconciliationReport).toEqual(WHOLE_FILE);
    expect((await downloadedFromResult({ ...file, pictures: null })).json).toEqual(WHOLE_FILE);
  });

  it("historical: the grouped import in the history", () => {
    const [grouped, ...rest] = joinImportParts(BOTH_PARTS);
    expect(rest).toEqual([]);
    expect(grouped?.batchId).toBe("batch-a, batch-b");
    expect(grouped?.reconciliationReport).toEqual(WHOLE_FILE);
  });

  it("historical: downloads the whole file's report from Activity", async () => {
    const sample = createSampleReviewsAdminClient({ now: () => new Date("2026-12-31T12:00:00Z") });
    const view = mount(<ActivityView />, {
      client: {
        ...sample,
        getModerationAlerts: async () => [],
        listWebhookDeliveries: async () => [],
        listSyndicationDeliveries: async () => [],
        listImports: async () => BOTH_PARTS,
      },
    });
    mounted.push(view);
    await settle();
    const row = byText(view.container, "tr", /Import from Yotpo/);
    click(byText(row, "button", "Open"));
    await settle();
    const { blobs, names } = capture();
    const panel = document.querySelector<HTMLElement>('[role="dialog"]')!;
    click(byText(panel, "button", "Download reconciliation report (JSON)"));
    expect(names).toEqual(["reconciliation-batch-a-batch-b.json"]);
    expect(JSON.parse(await blobs[0]!.text())).toEqual(WHOLE_FILE);
  });

  it("resumed from the Studio import screen, reading the history for the done part", async () => {
    const csv = yotpoRows(PART_ROWS + 1);
    const fileId = await hashCsvFile(csv);
    const runImport = vi.fn(async (input: { readonly part?: ImportPart }) => {
      if (input.part?.offset === 0) throw ALREADY_IN;
      return partReport("batch-b", 1, SECOND_PART);
    });
    const listImports = vi.fn(async () => [{ ...PART_ONE, part: { ...FIRST_HALF, fileId } }]);
    const runtime = {
      ...runtimeFor({ runImport, listImports, copyImportPictures: async () => NO_PICTURES }),
      location: { route: "catalog", tab: "importers", focus: false, embedded: false },
    } as const;
    const view = mount(<CatalogView />, { runtime });
    mounted.push(view);
    const input = view.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [new File([csv], "reviews.csv")],
    });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    await act(async () => byText(view.container, "button", "Run import").click());
    await settle();
    expect(runImport).toHaveBeenCalledTimes(2);
    const { blobs } = capture();
    click(byText(view.container, "button", "Download reconciliation report (JSON)"));
    expect(JSON.parse(await blobs[0]!.text())).toEqual(WHOLE_FILE);
  });
});

describe("a part done before whose report cannot be found", () => {
  it("says how many rows the report leaves out when the stored batch has none", async () => {
    const file = await importAgain([0], [completed("batch-a", FIRST_HALF, 0, null)]);
    expect(file.reconciliationReport).toEqual({
      ...SECOND_PART,
      batchIds: ["batch-b"],
      partCount: 1,
      incomplete: true,
      previouslyCompletedRows: 2000,
    });
    const view = showResult({ ...file, pictures: null }, 2001);
    expect(view.container.textContent).not.toContain("Download reconciliation report");
  });

  it("refuses a duplicate retry as before when the history lacks a part", async () => {
    await expect(importAgain([0, 2000], [PART_ONE])).rejects.toBe(ALREADY_IN);
  });

  it("groups history parts without a report as a file with no report", () => {
    const [grouped] = joinImportParts([
      completed("batch-b", LAST_ROW, 5, SECOND_PART),
      completed("batch-a", FIRST_HALF, 0, null),
    ]);
    expect(grouped?.batchId).toBe("batch-a, batch-b");
    expect(grouped?.reconciliationReport).toBeNull();
  });

  it.each([
    ["another app", { source: "import_okendo" as const }],
    ["another file length", { part: { offset: 0, rows: 2000, of: 2002 } }],
    ["a failed run", { status: "failed" as const }],
  ])("does not take a batch from %s", (_name, over) => {
    expect(findCompletedPart([{ ...PART_ONE, ...over }], "import_yotpo", FIRST_HALF)).toBeNull();
  });

  it("matches a completed part by exact fileHash and refuses another same-length file", async () => {
    const [firstPart] = splitCsv(yotpoRows(PART_ROWS + 1));
    const expectedHash = await partBatchHash("yotpo", firstPart!.payload);
    expect(expectedHash).toMatch(/^[0-9a-f]{64}$/);
    const otherFileBatch: AdminImportHistoryEntry = {
      ...PART_ONE,
      batchId: "batch-other-file",
      fileHash: "0".repeat(64),
    };
    const exactBatch: AdminImportHistoryEntry = {
      ...PART_ONE,
      batchId: "batch-exact",
      fileHash: expectedHash!,
    };
    expect(
      findCompletedPart([otherFileBatch, exactBatch], "import_yotpo", FIRST_HALF, expectedHash),
    ).toBe(exactBatch);
    expect(
      findCompletedPart([otherFileBatch], "import_yotpo", FIRST_HALF, expectedHash),
    ).toBeNull();
    expect(findCompletedPart([PART_ONE], "import_yotpo", FIRST_HALF, expectedHash)).toBe(PART_ONE);
  });

  it("keeps interleaved same-length files separate when fileId is present", () => {
    const fileA = "a".repeat(64);
    const fileB = "b".repeat(64);
    const reportWith = (rows: number, created: number): ReconciliationReport => ({
      ...FIRST_PART,
      sourceRows: rows,
      acceptedRows: rows,
      created,
      merged: rows - created,
    });
    const partA1 = completed(
      "a1",
      { offset: 0, rows: 2000, of: 2001, fileId: fileA },
      1,
      reportWith(2000, 2000),
    );
    const partB1 = completed(
      "b1",
      { offset: 0, rows: 2000, of: 2001, fileId: fileB },
      2,
      reportWith(2000, 0),
    );
    const partA2 = completed(
      "a2",
      { offset: 2000, rows: 1, of: 2001, fileId: fileA },
      3,
      reportWith(1, 1),
    );
    const partB2 = completed(
      "b2",
      { offset: 2000, rows: 1, of: 2001, fileId: fileB },
      4,
      reportWith(1, 0),
    );
    // Newest first, interleaved A and B.
    const grouped = joinImportParts([partB2, partA2, partB1, partA1]);
    expect(grouped).toHaveLength(2);
    const groupB = grouped.find((g) => g.batchId === "b1, b2");
    const groupA = grouped.find((g) => g.batchId === "a1, a2");
    expect(groupA?.reconciliationReport).toMatchObject({
      sourceRows: 2001,
      created: 2001,
      batchIds: ["a1", "a2"],
      partCount: 2,
    });
    expect(groupB?.reconciliationReport).toMatchObject({
      sourceRows: 2001,
      created: 0,
      batchIds: ["b1", "b2"],
      partCount: 2,
    });
  });

  it("keeps legacy pre-fileId interleaved and cutoff batches separate without fabricated combined counts or reports", () => {
    const reportWith = (rows: number, created: number): ReconciliationReport => ({
      ...FIRST_PART,
      sourceRows: rows,
      acceptedRows: rows,
      created,
      merged: rows - created,
    });
    const partA1 = completed("a1", { offset: 0, rows: 2000, of: 2001 }, 1, reportWith(2000, 2000));
    const partB1 = completed("b1", { offset: 0, rows: 2000, of: 2001 }, 2, reportWith(2000, 0));
    const partA2 = completed("a2", { offset: 2000, rows: 1, of: 2001 }, 3, reportWith(1, 1));
    const partB2 = completed("b2", { offset: 2000, rows: 1, of: 2001 }, 4, reportWith(1, 0));
    // Interleaved legacy batches never cross-join: all 4 stay separate with null downloadable report.
    const interleaved = joinImportParts([partB2, partA2, partB1, partA1]);
    expect(interleaved).toHaveLength(4);
    expect(interleaved.map((g) => g.batchId)).toEqual(["b2", "a2", "b1", "a1"]);
    expect(interleaved.every((g) => g.reconciliationReport === null)).toBe(true);

    // Crossing the 50-group cutoff (B1 evicted, only A1 and B2 visible): A1 and B2 NEVER merge!
    const afterCutoff = joinImportParts([partB2, partA1]);
    expect(afterCutoff).toHaveLength(2);
    expect(afterCutoff.map((g) => g.batchId)).toEqual(["b2", "a1"]);
    expect(afterCutoff.every((g) => g.reconciliationReport === null)).toBe(true);
  });

  it("joins all 51 parts of a 100,001-row file and fails closed if any part is missing or sourceRows mismatches", () => {
    const fileId = "c".repeat(64);
    const all51: AdminImportHistoryEntry[] = [];
    for (let i = 50; i >= 0; i--) {
      const rows = i === 50 ? 1 : 2000;
      all51.push(
        completed(`b-${i}`, { offset: i * 2000, rows, of: 100001, fileId }, i, {
          ...SECOND_PART,
          sourceRows: rows,
          acceptedRows: rows,
          created: rows,
        }),
      );
    }
    const [complete] = joinImportParts(all51);
    expect(complete?.reconciliationReport).toMatchObject({
      sourceRows: 100001,
      created: 100001,
      partCount: 51,
    });
    expect(complete?.reconciliationReport?.batchIds).toHaveLength(51);

    // Truncated to 50 of 51 parts: fails closed instead of offering a 98,001-row report.
    const [truncated] = joinImportParts(all51.slice(0, 50));
    expect(truncated?.reconciliationReport).toBeNull();

    // Missing source row inside part report (sourceRows 100000 !== part.of 100001): fails closed.
    const droppedRow = all51.map((entry, idx) =>
      idx === 0
        ? {
            ...entry,
            reconciliationReport: { ...entry.reconciliationReport!, sourceRows: 0 },
          }
        : entry,
    );
    const [mismatch] = joinImportParts(droppedRow);
    expect(mismatch?.reconciliationReport).toBeNull();
  });

  it("hashes raw BOM file bytes consistently and recovers an identical chunk across overlapping fileIds by exact fileHash", async () => {
    const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("a,b\n1,2\n")]);
    const blob = new Blob([bomBytes]);
    const directBlobHash = await hashCsvFile(blob);
    const largeCsvHash = await hashCsvFile({ file: blob, rows: 1, head: "a,b\n1,2\n" });
    expect(directBlobHash).toBe(largeCsvHash);

    const [firstPart] = splitCsv(yotpoRows(PART_ROWS + 1));
    const chunkHash = await partBatchHash("yotpo", firstPart!.payload);
    const earlierChunk: AdminImportHistoryEntry = {
      ...PART_ONE,
      batchId: "batch-earlier-file",
      fileHash: chunkHash!,
      part: { offset: 0, rows: 2000, of: 2001, fileId: "a".repeat(64) },
    };
    expect(findCompletedPartByHash([earlierChunk], "import_yotpo", chunkHash)).toBe(earlierChunk);
    expect(findCompletedPartByHash([earlierChunk], "import_yotpo", "0".repeat(64))).toBeNull();
  });

  it("withholds immediate download when a recovered pre-fix part omits source rows and ignores all-empty CSV rows like the server", async () => {
    const partialOldPart = completed("batch-old", FIRST_HALF, 0, {
      ...FIRST_PART,
      sourceRows: 1999,
      acceptedRows: 1999,
      created: 1999,
      merged: 0,
      unmappedCount: 0,
    });
    const file = await importAgain([0], [partialOldPart]);
    expect(file.reconciliationReport).toBeUndefined();
    expect(file.previouslyCompletedRows).toBe(2000);
    const view = showResult({ ...file, pictures: null }, 2001);
    expect(view.container.textContent).not.toContain("Download reconciliation report");

    // Even if an incomplete server reconciliationReport is passed directly to reconciliationFor,
    // it is rejected instead of returned as an apparently complete 2,000-row report.
    const tampered = {
      ...file,
      pictures: null,
      reconciliationReport: { ...WHOLE_FILE, sourceRows: 2000 },
    } as unknown as ImportOutcome;
    const fallback = reconciliationFor(tampered, "yotpo", 2001, new Date(0));
    expect(fallback).not.toHaveProperty("sourceRows");
    expect(fallback).toMatchObject({
      rowsInFile: 2001,
      previouslyCompletedRows: 2000,
      incomplete: true,
      missingCoverageRows: 2000,
    });

    // A reconciliation object missing `sourceRows` is also rejected for CSV files.
    const noSourceRows = reconciliationFor(
      {
        ...file,
        pictures: null,
        reconciliationReport: { partCount: 2 },
      } as unknown as ImportOutcome,
      "yotpo",
      2001,
      new Date(0),
    );
    expect(noSourceRows).toMatchObject({ incomplete: true, missingCoverageRows: 2000 });

    // Scanner matches server csvRecords / streamCsvRecords (`cell.trim() !== ""`) on every edge case:
    // all-empty commas, quoted newline-only, and NBSP-only rows are ignored; a quoted literal comma is kept.
    const edgeCsv = [
      "Review ID,Review Score,Review Content,Product ID,Review Status,Comment Content,Comment Public",
      "r0,5,Fine,11,published,,",
      ",,,,,,",
      '  , "" , , , , ,',
      '"\n",,,,,,',
      '"\u00a0",,,,,,',
      '",",,,,,',
    ].join("\n");
    const parts = splitCsv(edgeCsv);
    expect(parts).toHaveLength(1);
    expect(parts[0]?.rows).toBe(2);

    // Activity validates per-part sourceRows BEFORE joining (opposite errors cannot cancel out)
    // and groups explicit-fileId parts by offset even when Part 1 was retried after Part 2.
    const fileX = "d".repeat(64);
    const badPart1 = completed("x1", { offset: 0, rows: 2000, of: 2001, fileId: fileX }, 1, {
      ...FIRST_PART,
      sourceRows: 1999,
    });
    const badPart2 = completed("x2", { offset: 2000, rows: 1, of: 2001, fileId: fileX }, 2, {
      ...SECOND_PART,
      sourceRows: 2,
    });
    const [cancelled] = joinImportParts([badPart2, badPart1]);
    expect(cancelled?.reconciliationReport).toBeNull();

    // Retry chronology: Part 1 retried AFTER Part 2 (so Part 1 appears first in newest-first history).
    const fileY = "e".repeat(64);
    const retriedPart1 = completed(
      "y1-retry",
      { offset: 0, rows: 2000, of: 2001, fileId: fileY },
      10,
      FIRST_PART,
    );
    const earlierPart2 = completed(
      "y2",
      { offset: 2000, rows: 1, of: 2001, fileId: fileY },
      5,
      SECOND_PART,
    );
    const [reordered] = joinImportParts([retriedPart1, earlierPart2]);
    expect(reordered?.batchId).toBe("y1-retry, y2");
    expect(reordered?.reconciliationReport).toMatchObject({
      sourceRows: 2001,
      partCount: 2,
      batchIds: ["y1-retry", "y2"],
    });
  });

  it("withholds immediate download and marks fallback incomplete when fresh parts report mismatched or missing sourceRows", async () => {
    // Fresh parts return 1999 + 2 (cancelling out to 2001 total!) against 2000 + 1 expected.
    const badFresh = await importParts(
      splitCsv(yotpoRows(PART_ROWS + 1)),
      async ({ part }) =>
        part?.offset === 0
          ? partReport("bad-a", 2000, { ...FIRST_PART, sourceRows: 1999 })
          : partReport("bad-b", 1, { ...SECOND_PART, sourceRows: 2 }),
      () => {},
    );
    expect(badFresh.reconciliationReport).toBeUndefined();
    expect(badFresh.reconciliationIncomplete).toBe(true);
    expect(badFresh.reconciliationMissingRows).toBe(2001);
    const badView = showResult({ ...badFresh, pictures: null }, 2001);
    expect(badView.container.textContent).not.toContain("Download reconciliation report");
    expect(
      reconciliationFor({ ...badFresh, pictures: null }, "yotpo", 2001, new Date(0)),
    ).toMatchObject({
      incomplete: true,
      missingCoverageRows: 2001,
    });

    // Mixed fresh parts: Part 1 returns a valid server report, Part 2 returns null/omitted.
    const mixedFresh = await importTwoParts(null);
    expect(mixedFresh.reconciliationReport).toBeUndefined();
    expect(mixedFresh.reconciliationIncomplete).toBe(true);
    expect(mixedFresh.reconciliationMissingRows).toBe(1);
    const mixedView = showResult({ ...mixedFresh, pictures: null }, 2001);
    expect(mixedView.container.textContent).not.toContain("Download reconciliation report");
    expect(
      reconciliationFor({ ...mixedFresh, pictures: null }, "yotpo", 2001, new Date(0)),
    ).toMatchObject({
      incomplete: true,
      missingCoverageRows: 1,
    });

    // Fresh part explicitly marked incomplete: true (even when sourceRows matches part.rows!)
    // must still withhold download and mark reconciliationFor incomplete: true.
    const flaggedFresh = await importParts(
      splitCsv(yotpoRows(PART_ROWS + 1)),
      async ({ part }) =>
        part?.offset === 0
          ? partReport("flag-a", 2000, {
              ...FIRST_PART,
              incomplete: true,
            } as unknown as ReconciliationReport)
          : partReport("flag-b", 1, SECOND_PART),
      () => {},
    );
    expect(flaggedFresh.reconciliationReport).toBeUndefined();
    expect(flaggedFresh.reconciliationIncomplete).toBe(true);
    expect(flaggedFresh.reconciliationMissingRows).toBe(2000);
    const flaggedView = showResult({ ...flaggedFresh, pictures: null }, 2001);
    expect(flaggedView.container.textContent).not.toContain("Download reconciliation report");
    expect(
      reconciliationFor({ ...flaggedFresh, pictures: null }, "yotpo", 2001, new Date(0)),
    ).toMatchObject({
      incomplete: true,
      missingCoverageRows: 2000,
    });

    // Multipart count aggregation preserves repliesDropped, videosNotImported and conflictsOpened.
    const withWarnings = await importParts(
      splitCsv(yotpoRows(PART_ROWS + 1)),
      async ({ part }) => {
        const base =
          part?.offset === 0
            ? partReport("warn-a", 2000, FIRST_PART)
            : partReport("warn-b", 1, SECOND_PART);
        return {
          ...base,
          counts: {
            ...base.counts,
            repliesDropped: 1,
            videosNotImported: 1,
            conflictsOpened: 1,
          } as ImportReport["counts"],
        };
      },
      () => {},
    );
    expect(withWarnings.counts).toMatchObject({
      repliesDropped: 2,
      videosNotImported: 2,
      conflictsOpened: 2,
    });
    const warnView = showResult({ ...withWarnings, pictures: null }, 2001);
    expect(rows(warnView.container)).toMatchObject({
      "Replies dropped": "2",
      "Videos not copied": "2",
    });

    // Complete stored Part 1 (2,000 rows recovered) + incomplete fresh Part 2 (1 row) ->
    // download hidden and missingCoverageRows is 1 (not 2,000).
    const resumedBadPart2 = await importParts(
      splitCsv(yotpoRows(PART_ROWS + 1)),
      async ({ part }) => {
        if (part?.offset === 0) throw ALREADY_IN;
        return partReport("fresh-b", 1, {
          ...SECOND_PART,
          incomplete: true,
        } as unknown as ReconciliationReport);
      },
      () => {},
      undefined,
      fromHistory([PART_ONE]),
    );
    expect(resumedBadPart2.reconciliationIncomplete).toBe(true);
    expect(resumedBadPart2.reconciliationMissingRows).toBe(1);
    expect(
      reconciliationFor({ ...resumedBadPart2, pictures: null }, "yotpo", 2001, new Date(0)),
    ).toMatchObject({
      incomplete: true,
      missingCoverageRows: 1,
    });

    // Directly attached incomplete report with matching counts still hides download and reports
    // nonzero missingCoverageRows.
    const directIncomplete = {
      ...outcome({
        counts: { total: 10 },
        reconciliationReport: { ...SECOND_PART, sourceRows: 10, incomplete: true },
      }),
    } as unknown as ImportOutcome;
    const directView = showResult(directIncomplete, 10);
    expect(directView.container.textContent).not.toContain("Download reconciliation report");
    expect(reconciliationFor(directIncomplete, "yotpo", 10, new Date(0))).toMatchObject({
      incomplete: true,
      missingCoverageRows: 10,
    });

    // Single-part Activity batch with an explicitly incomplete stored report withholds download.
    const singleIncomplete: AdminImportHistoryEntry = {
      batchId: "single-inc",
      source: "import_yotpo",
      status: "completed",
      counts: partReport("single-inc", 10).counts,
      startedAt: new Date(Date.UTC(2026, 11, 30, 10, 0)),
      finishedAt: new Date(Date.UTC(2026, 11, 30, 10, 1)),
      reconciliationReport: {
        ...SECOND_PART,
        sourceRows: 10,
        incomplete: true,
      } as unknown as ReconciliationReport,
    };
    const [singleJoined] = joinImportParts([singleIncomplete]);
    expect(singleJoined?.reconciliationReport).toBeNull();

    // Single-part Activity batch rejects short, excess, string, negative, and missing sourceRows,
    // as well as zero/missing totals that disagree with sourceRows.
    for (const [countsTotal, badSourceRows] of [
      [10, 1],
      [10, 11],
      [10, "1"],
      [10, undefined],
      [0, 11],
      [0, -1],
      [null, 10],
      [null, -1],
    ] as const) {
      const { sourceRows: _drop, ...withoutSourceRows } = SECOND_PART;
      const singleBad: AdminImportHistoryEntry = {
        batchId: `single-bad-${String(countsTotal)}-${String(badSourceRows)}`,
        source: "import_yotpo",
        status: "completed",
        counts: countsTotal === null ? null : partReport("single-bad", countsTotal).counts,
        startedAt: new Date(Date.UTC(2026, 11, 30, 10, 0)),
        finishedAt: new Date(Date.UTC(2026, 11, 30, 10, 1)),
        reconciliationReport: (badSourceRows === undefined
          ? withoutSourceRows
          : {
              ...SECOND_PART,
              sourceRows: badSourceRows,
            }) as unknown as ReconciliationReport,
      };
      const [badJoined] = joinImportParts([singleBad]);
      expect(
        badJoined?.reconciliationReport,
        `${String(countsTotal)}/${String(badSourceRows)}`,
      ).toBeNull();
    }
  });
});

const NO_PICTURES = { next: null, added: 0, refused: 0, failed: 0 };

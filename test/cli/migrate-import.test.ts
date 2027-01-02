import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_EXIT_CODES, IMPORT_PART_ROWS } from "../../src/cli/reviews-cli.ts";
import { runCliProcess } from "./cli-process.ts";

const TOKEN = "tok-migrate-import-never-printed-0123";
/** Each sample export holds 10 records under its header. */
const SAMPLES = ["yotpo", "judgeme", "okendo"].map((vendor) => `examples/sample-${vendor}.csv`);
const YOTPO = SAMPLES[0]!;

interface SentPart {
  readonly offset: number;
  readonly rows: number;
}

const closers: Array<() => Promise<void>> = [];
const dirs: string[] = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A loopback import API that answers each request from the part it sent (whole file: none). */
async function importApi(answer: (part: SentPart | undefined) => unknown) {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const { part } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { part?: SentPart };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(answer(part)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const migrate = (file: string, url: string, ...flags: string[]) =>
  runCliProcess(["migrate", "import", file, "--url", url, "--json", ...flags], {
    env: { REVIEWS_ADMIN_TOKEN: TOKEN },
  });

const expectUnexpectedResponse = (result: { exitCode: number; stdout: string }) => {
  expect(result.exitCode).toBe(CLI_EXIT_CODES.VALIDATION_OR_AUDIT);
  expect(JSON.parse(result.stdout).error.code).toBe("UNEXPECTED_RESPONSE");
};

/** A preview row under number `row`, as `planCsv` in `src/service/importers.ts` shapes it. */
const previewRow = (row: number) => ({
  row,
  action: "create",
  reason: "new",
  productId: "p",
  rating: 5,
  privateReply: false,
  sourceVariantId: null,
});

/** The server numbers a part's rows `offset + 1` to `offset + rows`. */
const rowsOf = (part: SentPart | undefined, records: number) => {
  const offset = part?.offset ?? 0;
  return Array.from({ length: part?.rows ?? records }, (_, i) => offset + i + 1);
};

/** A receipt for a part counting `extra` rows more than it sent. */
const receipt = (part: SentPart | undefined, extra: number) => ({
  batchId: `b${part?.offset}`,
  counts: { total: part!.rows + extra, created: part!.rows + extra },
});

/** A Yotpo export of `rows` records. */
function longYotpo(rows: number): string {
  const header =
    "Review ID,Product ID,Product Title,Product Handle,Review Score,Review Title,Review Content,Review Creation Date,Reviewer Display Name,Reviewer Email,Reviewer Type,Review Status,Published,Published Image URL,Comment Content,Comment Date,Comment Public,cf_Age Range,cf_Skin Concern";
  const lines = Array.from(
    { length: rows },
    (_, i) =>
      `ytp-${i},8101,Serum,serum,5,Row ${i},Fits well,2026-01-05 08:12:00 UTC,Leila H,leila@example.com,Verified Buyer,Published,true,,,,,25-34,Dryness`,
  );
  const dir = mkdtempSync(join(tmpdir(), "archway-migrate-import-"));
  dirs.push(dir);
  const path = join(dir, "export.csv");
  writeFileSync(path, `${header}\n${lines.join("\n")}\n`);
  return path;
}

describe("migrate import receipts", () => {
  it.each([
    // More rows than the 10 records sent.
    { total: 999, created: 999 },
    { total: 11 },
    // Every new review is published or queued, so the two add up to `created`.
    { total: 10, created: 10, publishedOnImport: 0, queuedForModeration: 0 },
    { total: 10, created: 10, publishedOnImport: 6, queuedForModeration: 3 },
    { total: 10, created: 5, merged: 5, publishedOnImport: 4, queuedForModeration: 0 },
    // An omitted outcome still needs its own rows: published reviews were created and
    // conflicts or re-moderation come from merged rows, so no row can count twice.
    { total: 10, merged: 10, publishedOnImport: 10 },
    { total: 10, created: 10, conflicts: 10 },
    { total: 10, created: 6, merged: 5 },
    { total: 10, tombstoneSkipped: 6, publishedOnImport: 5 },
    { total: 10, unmapped: 6, remoderationOpened: 5 },
  ])("refuses a receipt the 10-record Yotpo sample cannot produce: %j", async (counts) => {
    const url = await importApi(() => ({ batchId: "ok", counts }));
    expectUnexpectedResponse(await migrate(YOTPO, url));
  });

  it.each(
    SAMPLES.flatMap((file) =>
      [
        // What `importCsvStream` returns for the whole sample.
        {
          total: 10,
          created: 8,
          publishedOnImport: 6,
          queuedForModeration: 2,
          merged: 1,
          remoderationOpened: 1,
          conflictsOpened: 1,
          tombstoneSkipped: 0,
          unmapped: 1,
          conflicts: 0,
          mediaNotImported: 25,
          videosNotImported: 3,
          repliesDropped: 2,
        },
        { total: 10, created: 10 },
        { total: 10, created: 10, publishedOnImport: 7 },
        { total: 9, queuedForModeration: 9 },
        { total: 10, publishedOnImport: 10 },
        {
          total: 10,
          created: 6,
          merged: 4,
          publishedOnImport: 5,
          queuedForModeration: 1,
          conflicts: 2,
        },
      ].map((counts) => [file, counts] as const),
    ),
  )("accepts from %s a receipt whose counts add up: %j", async (file, counts) => {
    const url = await importApi(() => ({ batchId: "ok", counts }));
    const result = await migrate(file, url);
    expect(result.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(result.stdout).counts).toEqual(counts);
  });

  it("bounds each part's receipt by the records that part sent", async () => {
    const file = longYotpo(IMPORT_PART_ROWS + 10);
    const fits = await migrate(file, await importApi((part) => receipt(part, 0)));
    expect(fits.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(fits.stdout).counts).toEqual({
      total: IMPORT_PART_ROWS + 10,
      created: IMPORT_PART_ROWS + 10,
    });

    const over = await migrate(
      file,
      await importApi((part) => receipt(part, part!.offset === 0 ? 0 : 1)),
    );
    expectUnexpectedResponse(over);
    expect(JSON.parse(over.stdout).error.details).toMatchObject({ parts: 2, parts_sent: 1 });
  });
});

describe("migrate import --dry-run previews", () => {
  const ALL_TEN = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

  it.each([
    [[987654]],
    [[11]],
    [[0]],
    [[10, 11]],
    [[1, 987654]],
    [[...ALL_TEN.slice(1), 11]],
    [[0, ...ALL_TEN.slice(1)]],
    [[...ALL_TEN.slice(1), 9]],
  ])("refuses preview rows %j outside the 10-record Yotpo sample", async (rows) => {
    const url = await importApi(() => ({ id: "ok", rows: rows.map(previewRow) }));
    expectUnexpectedResponse(await migrate(YOTPO, url, "--dry-run"));
  });

  it.each([[[]], [[1]], [[10]], [ALL_TEN.slice(1)], [ALL_TEN.slice(0, -1)]])(
    "refuses preview rows %j that leave out records of the 10-record Yotpo sample",
    async (rows) => {
      const url = await importApi(() => ({ id: "ok", rows: rows.map(previewRow) }));
      expectUnexpectedResponse(await migrate(YOTPO, url, "--dry-run"));
    },
  );

  it.each([[ALL_TEN], [ALL_TEN.toReversed()]])(
    "accepts preview rows %j covering the 10-record Yotpo sample",
    async (rows) => {
      const url = await importApi(() => ({ id: "ok", rows: rows.map(previewRow) }));
      const result = await migrate(YOTPO, url, "--dry-run");
      expect(result.exitCode).toBe(CLI_EXIT_CODES.OK);
      expect(JSON.parse(result.stdout).counts).toEqual({ rows: 10, create: 10 });
    },
  );

  it("accepts each part's rows under the numbers the server gives them", async () => {
    const file = longYotpo(IMPORT_PART_ROWS + 10);
    const url = await importApi((part) => ({ id: "ok", rows: rowsOf(part, 0).map(previewRow) }));
    const result = await migrate(file, url, "--dry-run");
    expect(result.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(result.stdout).counts).toEqual({
      rows: IMPORT_PART_ROWS + 10,
      create: IMPORT_PART_ROWS + 10,
    });
  });

  it.each([
    [
      "numbered from 1, as if it were the whole file",
      (rows: number[]) => rows.map((r) => r - IMPORT_PART_ROWS),
    ],
    ["one past its last record", (rows: number[]) => [...rows.slice(1), rows.at(-1)! + 1]],
    ["one before its first record", (rows: number[]) => [rows[0]! - 1, ...rows.slice(1)]],
    ["missing its first record", (rows: number[]) => rows.slice(1)],
    ["missing its last record", (rows: number[]) => rows.slice(0, -1)],
  ])("refuses a second part whose rows are %s", async (_label, shift) => {
    const file = longYotpo(IMPORT_PART_ROWS + 10);
    const url = await importApi((part) => {
      const rows = rowsOf(part, 0);
      return { id: "ok", rows: (part!.offset === 0 ? rows : shift(rows)).map(previewRow) };
    });
    const result = await migrate(file, url, "--dry-run");
    expectUnexpectedResponse(result);
    expect(JSON.parse(result.stdout).error.details).toMatchObject({ parts: 2, parts_sent: 1 });
  });
});

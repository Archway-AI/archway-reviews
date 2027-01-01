import { describe, expect, it, vi } from "vitest";
import type { ImportReport } from "../../../src/service/importers.ts";
import {
  countCsvRows,
  countCsvRowsInBlob,
  importParts,
  readCsvHead,
  splitCsv,
  streamCsvParts,
  type FilePart,
} from "../src/studio/views/importing/parts.ts";

const collect = async (parts: AsyncIterable<FilePart>): Promise<FilePart[]> => {
  const out: FilePart[] = [];
  for await (const part of parts) out.push(part);
  return out;
};

const bytesOf = (text: string) => new TextEncoder().encode(text).length;

const blobOf = (text: string) => new Blob([text]);

const TRICKY: readonly string[] = [
  "",
  "\n",
  "a,b",
  "a,b\n",
  "a,b\n1,2",
  "a,b\n1,2\n",
  "a,b\r\n1,2\r\n3,4\r\n",
  "a,b\r\n1,2\r\n3,4",
  '\n a,b\r\n1,"x\ny"\r\n\r\n3,4\r\n5,6',
  'a,b\n1,"line one\r\nline two ""quoted"""\n2,"é"\n3,z\n',
  "﻿a,b\n1,2\n3,4\n",
  "a,b\n \n   \n1,2\n\n\n3,4\n   ",
  "a\nééé\nb\nc\ndddddddddd\ne\n",
  "título,texto\n1,日本語のレビュー\n2,emoji \u{1F600}\u{1F680}\n3,ok\n4,\u{1F600}",
  'a\n"unterminated\nstill quoted\n',
  "a,b\n1,2\r3,4\r\r5,6\n",
];

describe("streamCsvParts", () => {
  const sizes = [1, 2, 3, 100];
  const byteLimits = [1, 9, 20, 64, 1_000_000];
  const chunks = [1, 2, 3, 7, 64, 1024];

  it("yields what splitCsv returns and counts what countCsvRows counts", async () => {
    for (const text of TRICKY) {
      const blob = blobOf(text);
      const whole = await blob.text();
      const of = countCsvRows(whole);
      expect(await countCsvRowsInBlob(blob), JSON.stringify(text)).toBe(of);
      for (const size of sizes)
        for (const bytes of byteLimits)
          for (const chunkBytes of chunks) {
            const streamed = await collect(streamCsvParts(blob, of, { size, bytes, chunkBytes }));
            expect(
              streamed,
              `${JSON.stringify(text)} size=${size} bytes=${bytes} chunk=${chunkBytes}`,
            ).toEqual(splitCsv(whole, size, bytes));
          }
    }
  });

  it("uses the defaults of splitCsv", async () => {
    const text = `a,b\n${"1,2\n".repeat(4_500)}`;
    const streamed = await collect(streamCsvParts(blobOf(text), 4_500));
    expect(streamed).toEqual(splitCsv(text));
    expect(streamed).toHaveLength(3);
  });

  it("throws when aborted between chunks", async () => {
    const controller = new AbortController();
    const parts = streamCsvParts(blobOf("a\n1\n2\n3\n"), 3, {
      size: 1,
      chunkBytes: 2,
      signal: controller.signal,
    });
    await parts.next();
    controller.abort();
    await expect(collect(parts)).rejects.toThrow();
    controller.abort();
    await expect(countCsvRowsInBlob(blobOf("a\n1\n"), controller.signal)).rejects.toThrow();
  });
});

describe("readCsvHead", () => {
  const CSV = 'h1,h2\n1,"a\nb"\r\n2,é日本\n\n3,"x ""y"" z"\n4,last';

  it("cuts on a record boundary, as late as the limit allows", async () => {
    const blob = blobOf(CSV);
    const p0 = "h1,h2\n";
    const p1 = `${p0}1,"a\nb"\r`;
    const p2 = `${p1}\n2,é日本\n`;
    const p3 = `${p2}\n3,"x ""y"" z"\n`;
    const prefixes = [p0, p1, p2, p3, CSV];
    for (let max = 0; max <= bytesOf(CSV) + 2; max++) {
      const fits = prefixes.filter((prefix) => bytesOf(prefix) <= max);
      expect(await readCsvHead(blob, max), `max=${max}`).toBe(fits.at(-1) ?? p0);
    }
  });

  it("returns the header alone, the whole file, or nothing", async () => {
    const blob = blobOf(CSV);
    expect(await readCsvHead(blob, 1)).toBe("h1,h2\n");
    expect(await readCsvHead(blob, 1_000_000)).toBe(CSV);
    expect(await readCsvHead(blobOf(""))).toBe("");
  });

  it("never cuts a quoted field or a character", async () => {
    const quoted = `h\n"${"é\n".repeat(400)}"\nx\n`;
    const head = await readCsvHead(blobOf(quoted), 300);
    expect(head).toBe("h\n");
    const big = `h\n${'"日本\n語",1\n'.repeat(200_000)}`;
    const cut = await readCsvHead(blobOf(big), 1024 * 1024);
    expect(new TextEncoder().encode(cut).length).toBeLessThanOrEqual(1024 * 1024);
    expect(cut.endsWith('語",1\n')).toBe(true);
    expect(cut).not.toContain("�");
    expect(countCsvRows(cut)).toBeGreaterThan(50_000);
  });

  it("keeps a header longer than the limit", async () => {
    const header = `${"h".repeat(500)}\n`;
    expect(await readCsvHead(blobOf(`${header}1\n2\n`), 10)).toBe(header);
  });
});

const REPORT: ImportReport = {
  batchId: "b",
  source: "judgeme",
  counts: {
    total: 0,
    created: 0,
    publishedOnImport: 0,
    queuedForModeration: 0,
    merged: 0,
    remoderationOpened: 0,
    tombstoneSkipped: 0,
    unmapped: 0,
    conflicts: 0,
  },
  unmapped: [],
  conflicts: [],
  rejectedMediaUrls: [],
} as unknown as ImportReport;

describe("a file over 20 MiB", () => {
  it("splits into small parts that importParts visits once", async () => {
    const header = "id,title,body,rating\n";
    const bodyText = "Gut, aber äußerst laut. 日本語のレビュー. ";
    const rowsText: string[] = [];
    let size = header.length;
    let n = 0;
    while (size < 21 * 1024 * 1024) {
      const body =
        n % 7 === 0
          ? `"${bodyText.repeat(8)}\nsecond line, with ""quotes""\r\nthird"`
          : bodyText.repeat(6).replace(/,/g, ";");
      const row = `${n},Review ${n},${body},${(n % 5) + 1}\n`;
      rowsText.push(row);
      size += row.length;
      n++;
    }
    const file = new File([header, ...rowsText], "reviews.csv", { type: "text/csv" });
    expect(file.size).toBeGreaterThan(20 * 1024 * 1024);

    const total = await countCsvRowsInBlob(file);
    expect(total).toBe(n);

    const encoder = new TextEncoder();
    const parts: FilePart[] = [];
    const send = vi.fn(async (part: FilePart) => {
      parts.push(part);
      return REPORT;
    });
    const progress: number[] = [];
    await importParts(streamCsvParts(file, total), send, (done) => progress.push(done));

    expect(send).toHaveBeenCalledTimes(parts.length);
    expect(parts.length).toBeGreaterThan(5);
    let offset = 0;
    let rows = 0;
    for (const part of parts) {
      expect(encoder.encode(part.payload).length).toBeLessThanOrEqual(4 * 1024 * 1024);
      expect(part.rows).toBeLessThanOrEqual(2_000);
      expect(part.payload.startsWith(header)).toBe(true);
      expect(countCsvRows(part.payload)).toBe(part.rows);
      expect(part.part).toEqual({ offset, rows: part.rows, of: total });
      offset += part.rows;
      rows += part.rows;
    }
    expect(rows).toBe(total);
    expect(progress.at(-1)).toBe(total);
    expect(progress).toEqual(
      parts.map((_, i) => parts.slice(0, i + 1).reduce((a, p) => a + p.rows, 0)),
    );
  }, 30_000);
});

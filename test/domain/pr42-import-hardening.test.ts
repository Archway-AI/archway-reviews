import { describe, expect, it } from "vitest";
import { csvRecords } from "../../src/domain/import-key.ts";
import { streamCsvRecords } from "../../src/domain/streaming-import.ts";

async function streamRows(csv: string, maxTotalBytes: number): Promise<number> {
  let rows = 0;
  for await (const _ of streamCsvRecords([csv], { maxTotalBytes })) rows++;
  return rows;
}

const tooLarge = expect.objectContaining({ detail: { reason: "csv_total_too_large" } });

describe.each([
  ["UTF-8 BOM", "﻿a,b\n1,2\n"],
  ["CRLF", "a,b\r\n1,2\r\n3,4\r\n"],
  ["doubled quotes", 'a,b\n"he said ""hi""",2\n'],
  ["multibyte text", "a,b\ncafé 🥄,2\n"],
])("total byte limit with %s", (_name, csv) => {
  const size = Buffer.byteLength(csv, "utf8");

  it("csvRecords accepts at the limit and rejects one byte over", () => {
    expect([...csvRecords(csv, { maxTotalBytes: size })].length).toBeGreaterThan(0);
    expect(() => [...csvRecords(csv, { maxTotalBytes: size - 1 })]).toThrow(tooLarge);
  });

  it("csvRecords rejects before yielding any row", () => {
    const rows = csvRecords(csv, { maxTotalBytes: size - 1 });
    expect(() => rows.next()).toThrow(tooLarge);
  });

  it("streaming import accepts at the limit and rejects one byte over", async () => {
    expect(await streamRows(csv, size)).toBe([...csvRecords(csv)].length);
    await expect(streamRows(csv, size - 1)).rejects.toMatchObject({
      detail: { reason: "csv_total_too_large" },
    });
  });
});

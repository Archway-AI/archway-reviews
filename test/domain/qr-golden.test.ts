import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { encodeQr } from "../../src/domain/qr.ts";

interface GoldenCase {
  readonly version: number;
  readonly mask: number;
  readonly text: string;
  readonly rows: readonly string[];
}

const golden = JSON.parse(readFileSync(join(import.meta.dirname, "qr-golden.json"), "utf8")) as {
  readonly cases: readonly GoldenCase[];
};

function toBits(hexRow: string, size: number): string {
  return BigInt(`0x${hexRow}`).toString(2).padStart(size, "0");
}

describe("QR encoder against an independent encoder", () => {
  it.each(golden.cases)("matches segno module for module at version $version", (c) => {
    const qr = encodeQr(c.text);
    expect(qr.version).toBe(c.version);
    const ours = qr.modules.map((row) => row.map((dark) => (dark ? "1" : "0")).join(""));
    expect(ours).toEqual(c.rows.map((row) => toBits(row, qr.size)));
  });
});

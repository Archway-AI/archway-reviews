import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "reviews-csv-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const csv =
  "Review ID,Review Content,Review Score,Review Status\nprivate-id,private-text,4,published";
const file = join(dir, "data.csv");
writeFileSync(file, csv);
const first = join(dir, "first.json");
const last = join(dir, "last.json");
const info = {
  store: "store:demo",
  account: "account:demo",
  host: "shopify",
  sha256: createHash("sha256").update(csv).digest("hex"),
  rows: 1,
  from: "2026-12-01T00:00:00Z",
  through: "2026-12-02T00:00:00Z",
};
for (const legacy of [false, true]) {
  const args = legacy
    ? ["scripts/compare-yotpo-exports.ts"]
    : ["scripts/compare-review-exports.ts", "--ledger"];
  const before = legacy ? info : { ...info, vendor: "yotpo" };
  function run(status: number, stdout: "pipe" | number = "pipe") {
    const result = spawnSync(process.execPath, [...args, first, file, last, file], {
      stdio: ["ignore", stdout, "pipe"],
      encoding: "utf8",
      timeout: 10000,
    });
    expect(result.status, result.stderr).toBe(status);
    if (status === 2 && stdout === "pipe") expect(result.stdout).toBe("");
    for (const value of [dir, info.account, "private-id", "private-text"])
      expect(result.stderr).not.toContain(value);
  }
  it("requires unambiguous CSV comparison receipts for " + args[0], () => {
    const base = JSON.stringify(before);
    writeFileSync(first, base);
    writeFileSync(last, JSON.stringify({ ...before, through: "2026-12-03T00:00:00Z" }));
    run(0);
    for (const field of [
      '"account":"another"',
      String.raw`"\u0072ows":4`,
      '"host":"commerce"',
      '"sha256":null',
    ]) {
      writeFileSync(first, "{" + field + "," + base.slice(1));
      run(2);
    }
    writeFileSync(first, base.padEnd(4097, " "));
    run(2);
  });
  it("requires writable CSV comparison output for " + args[0], () => {
    writeFileSync(first, JSON.stringify(before));
    writeFileSync(last, JSON.stringify({ ...before, through: "2026-12-03T00:00:00Z" }));
    const fd = openSync(file, "r");
    try {
      run(2, fd);
    } finally {
      closeSync(fd);
    }
  });
}

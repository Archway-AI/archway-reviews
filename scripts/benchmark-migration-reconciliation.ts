import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { reconcileRatings, type RatingSnapshot } from "../src/domain/migration-reconciliation.ts";

// Compare the existing caller with a fresh Rust process per reconciliation, including transfer.
// No production fallback. No file arguments or customer data.
const dir = mkdtempSync(join(tmpdir(), "reviews-rating-bench-"));
const exe = join(dir, "ratings");
const source = fileURLToPath(new URL("benchmark-migration-reconciliation.rs", import.meta.url));
const n = 31;
const warmups = 5;

function encode(rows: RatingSnapshot[]) {
  return rows.map((row) => row.scope + "/" + row.id + "\t" + row.stars.join("\t")).join("\n");
}

function run(left: RatingSnapshot[], right: RatingSnapshot[]) {
  const input = encode(left) + "\n\n" + encode(right);
  return spawnSync(exe, [], { input, encoding: "utf8", timeout: 10000, maxBuffer: 4194304 });
}

function fixture(count: number) {
  const left = Array.from({ length: count }, (_, i): RatingSnapshot => ({
    scope: count === 7 ? "product" : i === 0 ? "store" : i % 5 === 0 ? "group" : "product",
    id: i === 0 && count !== 7 ? "site" : String(i + 1),
    stars: [i % 7, 0, 2, 5, 1],
  }));
  const right = structuredClone(left).toReversed();
  if (count > 7) {
    // One absent subject on each side plus count changes in opposite directions.
    right[0]!.id = "new";
    for (let i = 1; i < right.length; i += 17) right[i]!.stars = [1, 0, 0, 5, 3];
  }
  return { left, right };
}

function report(metric: string, values: number[], subjects: number) {
  const sorted = values.toSorted((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1];
  console.info(
    JSON.stringify({
      metric,
      subjects,
      n: values.length,
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
      p99Ms: percentile(0.99),
      rawMs: values,
    }),
  );
}

function measure(count: number) {
  const { left, right } = fixture(count);
  const expected = reconcileRatings(left, right);
  assert.equal(expected.matched, count === 7);
  const native: number[] = [],
    child: number[] = [],
    ts: number[] = [];
  function baseline() {
    const start = performance.now();
    const result = reconcileRatings(left, right);
    ts.push(performance.now() - start);
    assert.deepEqual(result, expected);
  }
  function candidate() {
    const start = performance.now();
    const result = run(left, right);
    if (result.status !== 0) throw result.error ?? new Error("Rust benchmark failed");
    const output: unknown = JSON.parse(result.stdout);
    child.push(performance.now() - start);
    const nanos = Number(result.stderr);
    assert.ok(Number.isFinite(nanos) && nanos > 0);
    native.push(nanos / 1_000_000);
    assert.deepEqual(output, expected);
  }
  const startCpu = process.cpuUsage();
  for (let i = -warmups; i < n; i++) {
    if (i % 2) {
      candidate();
      baseline();
    } else {
      baseline();
      candidate();
    }
  }
  const { user, system } = process.cpuUsage(startCpu);
  console.info(
    JSON.stringify({
      subjects: count,
      combinedNodeCpuMs: (user + system) / 1000,
      nodePeakKiB: process.resourceUsage().maxRSS,
      differences: expected.differences.length,
      matchedPairs: n + warmups,
      bytes: Buffer.byteLength(encode(left) + "\n\n" + encode(right)),
    }),
  );
  report("typescript", ts.slice(warmups), count);
  report("rustParseCompareFormat", native.slice(warmups), count);
  report("rustChildEndToEnd", child.slice(warmups), count);
}

try {
  console.info(
    JSON.stringify({
      node: process.version,
      rustc: execFileSync("rustc", ["--version"], { encoding: "utf8" }).trim(),
      warmups,
      n,
    }),
  );
  execFileSync("rustc", ["--edition=2024", "-O", source, "-o", exe], { timeout: 60000 });
  const row = fixture(1).left[0]!;
  for (const invalid of [
    [],
    [row, row],
    [{ ...row, id: "bad id" }],
    [{ ...row, stars: [1, -1, 0, 0, 0] }],
  ]) {
    assert.throws(() => reconcileRatings(invalid, [row]));
    assert.equal(run(invalid, [row]).status, 2);
  }
  const startup: number[] = [];
  for (let i = -warmups; i < n; i++) {
    const start = performance.now();
    execFileSync(exe, ["--startup"], { timeout: 10000 });
    if (i >= 0) startup.push(performance.now() - start);
  }
  report("rustChildStartup", startup, 0);
  for (const count of [7, 1000, 10000]) measure(count);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

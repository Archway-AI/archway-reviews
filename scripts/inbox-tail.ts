/** Read local Vitest output from test/store/inbox-benchmark.test.ts. No database access. */
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

function samples(input: unknown, statements: number) {
  assert(Array.isArray(input) && input.length >= 100, "Need 100 or more paired observations");
  const result = input
    .map((values: unknown) => {
      assert(
        Array.isArray(values) && values.length === 3 + statements,
        "Unexpected statement count",
      );
      assert(
        values.every((n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0),
        "Invalid duration",
      );
      const [pair, total, entry, count, details, ...rest] = values as [
        number,
        number,
        number,
        number,
        number,
        ...number[],
      ];
      const otherSql = rest.reduce((sum, x) => sum + x, 0);
      const remaining = total - entry - count - details - otherSql;
      assert(remaining >= -0.001, "Phases exceed elapsed time");
      return { pair, total, entry, count, details, otherSql, remaining: Math.max(0, remaining) };
    })
    .toSorted((a, b) => a.pair - b.pair);
  assert(
    result.every(({ pair }, i) => pair === i),
    "Missing or duplicated pair",
  );
  return result;
}

type Observations = ReturnType<typeof samples>;
type Batch = {
  tenant: number;
  limit: number;
  concurrent: boolean;
  baseline?: Observations;
  candidate?: Observations;
};

function summary(rows: Observations) {
  const sorted = rows.toSorted((a, b) => a.total - b.total);
  const rank = (p: number) => sorted[Math.ceil(p * rows.length) - 1]!;
  const tail = rank(0.99);
  return { p50: rank(0.5).total, p95: rank(0.95).total, p99: tail.total, max: rank(1).total, tail };
}

function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function compareInbox(lines: readonly string[]) {
  const batches = new Map<string, Batch>();
  for (const line of lines) {
    if (!line.startsWith("{") || !line.includes('"rawMs"')) continue;
    const { tenant, limit, concurrent, side, rawMs } = JSON.parse(line) as Record<string, unknown>;
    assert(
      (tenant === 0 || tenant === 1) &&
        (limit === 25 || limit === 100) &&
        typeof concurrent === "boolean",
      "Unknown workload",
    );
    assert(side === "baseline" || side === "candidate", "Unknown side");
    const key = JSON.stringify([tenant, limit, concurrent]);
    const batch: Batch = batches.get(key) ?? { tenant, limit, concurrent };
    assert(!batch[side], "Duplicate workload");
    batch[side] = samples(rawMs, side === "baseline" ? 6 : 3);
    batches.set(key, batch);
  }
  assert(batches.size > 0, "No inbox observations");
  return [...batches.values()].map(({ baseline, candidate, tenant, limit, concurrent }) => {
    assert(
      baseline && candidate && baseline.length === candidate.length,
      "Missing paired workload",
    );
    const delta = candidate.map((row, i) => row.total - baseline[i]!.total);
    const report = summary(candidate);
    return {
      tenant,
      limit,
      concurrent,
      n: delta.length,
      faster: delta.filter((ms) => ms < 0).length,
      pairedMedianMs: median(delta),
      // Odd pairs run the candidate first.
      first: median(delta.filter((_, i) => i % 2 === 1)),
      second: median(delta.filter((_, i) => i % 2 === 0)),
      baseline: summary(baseline),
      candidate: report,
      pairedBaselineMs: baseline[report.tail.pair]!.total,
    };
  });
}

/** Only a complete run can be used for the cross-workload release report. */
export function completeReport(lines: readonly string[]) {
  const headers = lines.filter(
    (line) => line.startsWith("{") && line.includes('"sizes"') && line.includes('"repeats"'),
  );
  assert.equal(headers.length, 1, "Expected one benchmark header");
  const { sizes, repeats } = JSON.parse(headers[0]!) as Record<string, unknown>;
  assert.deepEqual(sizes, [10000, 40000], "Unexpected fixture sizes");
  const report = compareInbox(lines);
  // Duplicate keys are rejected during parsing. The large tenant is only in the concurrent pair.
  assert(
    report.length === 6 &&
      report.every((row) => row.n === repeats && (row.tenant === 0 || row.concurrent)),
    "Incomplete benchmark",
  );
  return report;
}

if (import.meta.main) {
  const lines = readFileSync(0, "utf8").split(/\r?\n/);
  console.log(JSON.stringify(completeReport(lines), null, 2));
}

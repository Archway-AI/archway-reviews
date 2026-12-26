/** Paired, in-process comparison. No database, network, merchant records or model calls. */
import assert from "node:assert/strict";
import {
  compareFit,
  FIT_LIMIT,
  FIT_PERIOD,
  fitWindow,
  merchantFitReport,
  type FitReview,
} from "../src/domain/fit-evidence.ts";

const end = Date.parse("2026-10-28T00:00:00Z");
const trials = 100;
const controls = [
  "The width was perfect.",
  "It runs wide.",
  "I thought these might run narrow.",
  "Runs narrow for order 1234.",
  "The packaging was narrow.",
  "They are not narrow.",
  "Comfortable after work.",
];
function sample(count: number, period: string): FitReview[] {
  return Array.from({ length: count }, (_, i) => ({
    id: period + "-" + i,
    revision: 1,
    variantId: "variant-" + Math.floor(i / 10),
    body: i % 10 < 3 ? "Runs narrow. The toe box was narrow." : controls[(i % 10) - 3]!,
  }));
}
interface Trace {
  wallMs: number[];
  cpuUs: number;
}
function measure(trace: Trace, run: () => unknown) {
  const initialCpu = process.cpuUsage();
  const t = performance.now();
  run();
  trace.wallMs.push(performance.now() - t);
  const cpu = process.cpuUsage(initialCpu);
  trace.cpuUs += cpu.user + cpu.system;
}
function summarize(trace: Trace) {
  const ms = trace.wallMs.toSorted((a, b) => a - b);
  const percentile = (p: number) => Number(ms[Math.ceil(p * trials) - 1]!.toFixed(3));
  return {
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
    p99Ms: percentile(0.99),
    reportsPerSecond: Math.round((trials * 1000) / ms.reduce((a, b) => a + b)),
    meanCpuUs: Math.round(trace.cpuUs / trials),
  };
}
for (const count of [10, 100, FIT_LIMIT, FIT_LIMIT + 1]) {
  const recent = sample(count, "recent"),
    previous = sample(count, "previous");
  const product = () => compareFit(fitWindow(recent, end), fitWindow(previous, end - FIT_PERIOD));
  const merchant = () => merchantFitReport(recent, previous, end);
  const { recurringVariants, ...base } = merchant();
  assert.deepEqual(base, product());
  const expected =
    count > FIT_LIMIT
      ? undefined
      : Array.from({ length: count / 10 }, (_, i) => ({
          variantId: "variant-" + i,
          current: { sampled: 10, narrow: 3 },
          previous: { sampled: 10, narrow: 3 },
        }));
  assert.deepEqual(recurringVariants, expected);
  for (let i = 0; i < 10; i++) {
    product();
    merchant();
  }
  const original: Trace = { wallMs: [], cpuUs: 0 },
    grouped: Trace = { wallMs: [], cpuUs: 0 };
  const initial = process.memoryUsage();
  for (let i = 0; i < trials; i++) {
    if (i % 2 === 0) {
      measure(original, product);
      measure(grouped, merchant);
    } else {
      measure(grouped, merchant);
      measure(original, product);
    }
  }
  console.log(
    JSON.stringify({
      node: process.version,
      trials,
      rowsPerWindow: count,
      variants: recurringVariants?.length ?? null,
      product: summarize(original),
      merchant: summarize(grouped),
      addedJsonBytes:
        Buffer.byteLength(JSON.stringify(merchant())) - Buffer.byteLength(JSON.stringify(base)),
      heapDeltaBytes: process.memoryUsage().heapUsed - initial.heapUsed,
      processPeakRssKiB: process.resourceUsage().maxRSS,
    }),
  );
}

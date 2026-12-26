// repo-run node scripts/fit-evidence-benchmark.ts
// Compare commits with the same script and test/support/fit-labels.ts in both worktrees.
// The two windows each contain 500 short reviews. Timings exclude the database and HTTP.
// Every non-null label expects the exact original quote. Count unsupported and missed
// opposing signals separately, even if the same quote yields a correct signal too.
// One local process, no model calls or database I/O. The labels are synthetic, not a holdout.
import {
  compareFit,
  FIT_LIMIT,
  FIT_PERIOD,
  fitExcerpts,
  fitWindow,
} from "../src/domain/fit-evidence.ts";
import { widthLabels } from "../test/support/fit-labels.ts";
import { fitReviewCases } from "../test/support/fit-review-cases.ts";

const matchingReviews = fitReviewCases.filter(([body, expected]) => {
  const found = fitExcerpts(body);
  return found.size === expected.length && expected.every((signal) => found.has(signal));
}).length;

let correct = 0;
let supported = 0;
let unsupported = 0;
let missedOpposing = 0;
for (const [body, signal] of widthLabels) {
  const found = fitExcerpts(body);
  const matched = signal !== null && found.get(signal) === body;
  if (matched) supported++;
  if (signal === null ? found.size === 0 : matched && found.size === 1) correct++;
  unsupported += found.size - Number(matched);
  if (!matched && (signal === "wide" || signal === "standard")) missedOpposing++;
}

const rows = Array.from({ length: FIT_LIMIT * 2 }, (_, i) => ({
  id: String(i),
  revision: 1,
  body: widthLabels[i % widthLabels.length]![0],
}));
const current = rows.slice(0, FIT_LIMIT);
const previous = rows.slice(FIT_LIMIT);
const measure = () =>
  compareFit(fitWindow(current, FIT_PERIOD * 2), fitWindow(previous, FIT_PERIOD));
for (let i = 0; i < 10; i++) measure();
const cpu = process.cpuUsage();
const start = performance.now();
const elapsed = Array.from({ length: 100 }, () => {
  const now = performance.now();
  measure();
  return performance.now() - now;
}).toSorted((a, b) => a - b);
const wallMs = performance.now() - start;
const { user, system } = process.cpuUsage(cpu);
console.log(
  JSON.stringify({
    labels: widthLabels.length,
    correct,
    supported,
    unsupported,
    missedOpposing,
    additionalReviewCases: fitReviewCases.length,
    matchingReviews,
    rowsPerComparison: rows.length,
    comparisons: elapsed.length,
    wallMs,
    p50Ms: elapsed[49],
    p95Ms: elapsed[94],
    p99Ms: elapsed[98],
    reviewsPerSecond: Math.round((rows.length * elapsed.length * 1000) / wallMs),
    nodeCpuMs: (user + system) / 1000,
    nodePeakRssKiB: process.resourceUsage().maxRSS,
  }),
);

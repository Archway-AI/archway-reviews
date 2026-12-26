import { strict as assert } from "node:assert";
import { loadavg } from "node:os";
import { fitExcerpts, FIT_PERIOD, merchantFitReport } from "../src/domain/fit-evidence.ts";
import { spanishWidthLabels, spanishCompoundLabels } from "../test/support/fit-spanish-labels.ts";

const labels = [
  ...spanishWidthLabels.map(([body, signal]) => [body, signal ? [signal] : []] as const),
  ...spanishCompoundLabels,
];
let correct = 0,
  unsupported = 0,
  missed = 0;
for (const [body, signals] of labels) {
  const matches = fitExcerpts(body, "es");
  const hits = signals.filter((signal) => matches.get(signal) === body).length;
  correct += Number(matches.size === hits && signals.length === hits);
  unsupported += matches.size - hits;
  missed += signals.length - hits;
}
console.log(JSON.stringify({ labels: labels.length, correct, unsupported, missed }));
assert.equal(correct, labels.length);
for (const size of [10, 100, 500]) {
  const reviews = Array.from({ length: size * 2 }, (_, i) => ({
    id: String(i),
    revision: 1,
    variantId: "blue",
    body: labels[i % labels.length]![0],
  }));
  const current = reviews.slice(0, size),
    previous = reviews.slice(size);
  const compare = () => merchantFitReport(current, previous, FIT_PERIOD * 2, "es");
  const expected = compare();
  assert.equal(expected.language, "es");
  for (const [sample, window] of [
    [current, expected.current],
    [previous, expected.previous],
  ] as const) {
    assert.equal(window.sampled, size);
    for (const direction of ["narrow", "wide", "standard"] as const) {
      assert.equal(
        window.mentions[direction],
        sample.filter((r) => labels[Number(r.id) % labels.length]![1].includes(direction)).length,
      );
    }
  }
  for (let i = 0; i < 10; i++) compare();
  const cpu = process.cpuUsage();
  const start = performance.now();
  const samples = Array.from({ length: 100 }, () => {
    const t = performance.now();
    const result = compare();
    const ms = performance.now() - t;
    assert.deepEqual(result, expected);
    return ms;
  }).toSorted((a, b) => a - b);
  const wallMs = performance.now() - start;
  const { user, system } = process.cpuUsage(cpu);
  console.log(
    JSON.stringify({
      size,
      comparisons: samples.length,
      wallMs,
      cpuMs: (user + system) / 1000,
      p50: samples[49],
      p95: samples[94],
      p99: samples[98],
      max: samples[99],
      peakRssKiB: process.resourceUsage().maxRSS,
      load: loadavg()[0],
      node: process.version,
    }),
  );
}

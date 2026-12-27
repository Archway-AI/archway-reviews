import type { CollectionService } from "../../src/service/collection.ts";

/** Call after an untimed warm-up. Never log the signed link or any form content. */
export async function benchmarkHostedForm(
  collection: CollectionService,
  token: string,
  fixture: { host: "commerce" | "shopify"; lines: number; storedRows: number; definitions: number },
) {
  if (process.env.REVIEWS_VARIANT_QUESTION_BENCH !== "1") return;
  const elapsedMs: number[] = [];
  const cpu = process.cpuUsage();
  for (let sample = 0; sample < 100; sample++) {
    const start = performance.now();
    await collection.loadFormByToken(token);
    elapsedMs.push(performance.now() - start);
  }
  const { user, system } = process.cpuUsage(cpu);
  elapsedMs.sort((a, b) => a - b);
  console.info(
    JSON.stringify({
      ...fixture,
      samples: elapsedMs.length,
      p50: elapsedMs[49],
      p95: elapsedMs[94],
      p99: elapsedMs[98],
      max: elapsedMs.at(-1),
      nodeCpuMs: (user + system) / 1000,
      rssBytes: process.memoryUsage().rss,
      formsPerSecond: (1000 * elapsedMs.length) / elapsedMs.reduce((a, b) => a + b, 0),
    }),
  );
}

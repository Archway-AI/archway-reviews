import cluster from "node:cluster";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { startHttpCluster } from "../../src/runtime/http-cluster.ts";

const dir = mkdtempSync(join(tmpdir(), "reviews-cluster-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const worker = join(dir, "worker.mjs");
writeFileSync(
  worker,
  `import { createServer } from "node:http";
const role = process.env.ROLE;
if (role === "listen-then-exit") {
  createServer().listen(0, () => setTimeout(() => process.exit(3), 50));
} else if (role === "never-listen") {
  setInterval(() => {}, 1_000);
  process.on("SIGTERM", () => process.exit(0));
}
`,
);

describe("HTTP cluster startup", () => {
  it("rejects and stops the other workers when a worker exits after it listened but before all listen", async () => {
    const started = startHttpCluster({
      workers: 2,
      exec: worker,
      envFor: (index) => ({
        ...process.env,
        ROLE: index === 1 ? "listen-then-exit" : "never-listen",
      }),
    });
    await expect(started).rejects.toThrow("HTTP worker 1 exited before every worker listened");
    expect(Object.keys(cluster.workers ?? {})).toEqual([]);
  }, 10_000);
});

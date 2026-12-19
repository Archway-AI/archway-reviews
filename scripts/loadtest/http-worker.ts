import cluster from "node:cluster";
import { performance } from "node:perf_hooks";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { createPrimaryRateLimit } from "../../src/runtime/http-cluster.ts";
import { createNodeReviewsServer } from "../../src/runtime/server.ts";
import {
  composeLoadtestApp,
  createAppPool,
  installOutboundGuard,
  type HttpWorkerMessage,
  type OutboundSink,
} from "./bootstrap.ts";

const VITALS_INTERVAL_MS = 1_000;

function report(message: HttpWorkerMessage): void {
  process.send?.(message);
}

const outbound: OutboundSink = (event) => report({ type: "loadtest.outbound", event });

function reportVitals(): void {
  report({
    type: "loadtest.vitals",
    loop: performance.eventLoopUtilization(),
    rssBytes: process.memoryUsage().rss,
  });
}

async function serve(): Promise<void> {
  const config = parseRuntimeConfig(process.env);
  installOutboundGuard(outbound);
  const pool = createAppPool(config, outbound);
  const { deps } = composeLoadtestApp(pool, config, outbound, createPrimaryRateLimit());
  const http = createNodeReviewsServer(deps);
  await http.start();
  const vitals = setInterval(reportVitals, VITALS_INTERVAL_MS);
  process.once("SIGTERM", () => {
    clearInterval(vitals);
    reportVitals();
    void http
      .close()
      .then(() => pool.end())
      .finally(() => cluster.worker?.disconnect());
  });
}

serve().catch((error: unknown) => {
  console.error("Loadtest HTTP worker failed to start", error);
  process.exitCode = 1;
  cluster.worker?.disconnect();
});

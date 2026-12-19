import { field, isObject, type LatencySummary, type Mode, type SuiteResult } from "./support.ts";

export interface LoadtestReport {
  readonly ok: boolean;
  readonly mode: Mode;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly node: string;
  readonly postgres: string;
  readonly migrationsApplied: number;
  readonly databaseRole: string;
  readonly poolMax: number;
  readonly httpWorkers: number;
  readonly checks: { readonly passed: number; readonly failed: number };
  readonly harnessErrors: readonly string[];
  readonly suites: readonly SuiteResult[];
}

function latencyLine(label: string, value: unknown): string {
  if (!isObject(value)) return `  ${label.padEnd(30)} no samples`;
  const latency = value as unknown as LatencySummary;
  return `  ${label.padEnd(30)} n=${String(latency.count).padStart(7)}  p50 ${String(latency.p50).padStart(8)}  p95 ${String(latency.p95).padStart(8)}  p99 ${String(latency.p99).padStart(8)}  max ${String(latency.max).padStart(8)} ms`;
}

function soakLines(suite: SuiteResult): string[] {
  const { metrics } = suite;
  const lines: string[] = [];
  const dataset = field(metrics, "dataset");
  lines.push(
    `  dataset: ${String(field(dataset, "tenants"))} tenants, ${String(field(dataset, "publishedReviews"))} published reviews, seeded in ${String(field(dataset, "seedMs"))} ms (bulk insert ${String(field(dataset, "bulkInsertMs"))} ms)`,
  );
  const explain = field(metrics, "explain");
  if (Array.isArray(explain)) {
    lines.push("  EXPLAIN (ANALYZE, BUFFERS) under SET ROLE reviews_app:");
    for (const query of explain) {
      lines.push(
        `    ${String(field(query, "name")).padEnd(58)} exec ${String(field(query, "executionMs")).padStart(8)} ms  plan ${String(field(query, "planningMs")).padStart(7)} ms  hit ${String(field(query, "sharedHitBlocks")).padStart(6)}  read ${String(field(query, "sharedReadBlocks")).padStart(4)}  seq scans ${JSON.stringify(field(query, "executedSeqScans"))}`,
      );
    }
  }
  const baseline = field(metrics, "baseline");
  lines.push(
    `  baseline: ${String(field(baseline, "virtualClients"))} clients for ${String(field(baseline, "seconds"))} s, ${String(field(baseline, "requestsPerSecond"))} req/s`,
    latencyLine("baseline checkout CRO", field(baseline, "cro")),
    latencyLine("baseline PDP", field(baseline, "pdp")),
  );
  const soak = field(metrics, "soak");
  lines.push(
    `  soak: ${String(field(soak, "virtualClients"))} clients for ${String(field(soak, "seconds"))} s, ${String(field(soak, "totalRequests"))} requests, ${String(field(soak, "requestsPerSecond"))} req/s, statuses ${JSON.stringify(field(soak, "statuses", "byStatus"))}`,
  );
  const classes = field(soak, "classes");
  for (const name of ["pdp", "cro", "croWarm", "croCold", "qaAndCollection", "admin", "all"]) {
    lines.push(latencyLine(`class ${name}`, field(classes, name)));
  }
  const perGroup = field(soak, "perGroup");
  if (isObject(perGroup)) {
    for (const [name, value] of Object.entries(perGroup)) {
      lines.push(latencyLine(name, field(value, "latency")));
    }
  }
  const imports = field(metrics, "imports", "outcomes");
  if (Array.isArray(imports)) {
    for (const entry of imports) {
      lines.push(
        `  import ${String(field(entry, "format"))}: ${String(field(entry, "created"))} rows in ${String(field(entry, "seconds"))} s (${String(field(entry, "rowsPerSecond"))} rows/s)`,
      );
    }
  }
  lines.push(
    latencyLine("CRO during imports", field(metrics, "imports", "duringImport", "cro")),
    latencyLine("PDP during imports", field(metrics, "imports", "duringImport", "pdp")),
    `  memory: RSS first third ${String(field(metrics, "memory", "rssFirstThirdMb"))} MB, last third ${String(field(metrics, "memory", "rssLastThirdMb"))} MB; heapUsed ${String(field(metrics, "memory", "heapFirstThirdMb"))} -> ${String(field(metrics, "memory", "heapLastThirdMb"))} MB`,
    `  postgres: ${JSON.stringify(field(metrics, "postgres"))}  pool: ${JSON.stringify(field(metrics, "pool"))}`,
    `  server event loop utilization ${String(field(metrics, "serverEventLoopUtilization"))} (per process ${JSON.stringify(field(metrics, "serverEventLoopUtilizationPerProcess"))}), worker ticks ${String(field(metrics, "worker", "ticks"))}`,
    `  host: ${String(field(metrics, "host", "logicalCpus"))} logical CPUs, load average ${JSON.stringify(field(metrics, "host", "loadAverageAtStart"))} -> ${JSON.stringify(field(metrics, "host", "loadAverageAtEnd"))}`,
  );
  return lines;
}

export function renderSummary(report: LoadtestReport): string {
  const lines = [
    `Archway Reviews load test: ${report.ok ? "PASS" : "FAIL"} (${report.mode} mode, ${Math.round(report.durationMs / 1000)} s)`,
    `PostgreSQL ${report.postgres}, Node ${report.node}, ${report.migrationsApplied} migrations, server role ${report.databaseRole}, pool max ${report.poolMax}, HTTP workers ${report.httpWorkers}`,
    `Checks: ${report.checks.passed} passed, ${report.checks.failed} failed`,
  ];
  for (const error of report.harnessErrors) lines.push(`  FAIL ${error}`);
  for (const suite of report.suites) {
    const failed = suite.checks.filter((check) => !check.ok);
    lines.push(
      "",
      `${suite.title}: ${suite.checks.length - failed.length}/${suite.checks.length} checks passed in ${Math.round(suite.durationMs / 1000)} s`,
    );
    if (suite.id === "soak") lines.push(...soakLines(suite));
    for (const check of failed) lines.push(`  FAIL ${check.name}: ${check.detail}`);
  }
  return lines.join("\n");
}

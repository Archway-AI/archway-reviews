import { writeFileSync } from "node:fs";
import {
  bootEnvironment,
  createThrowawayDatabase,
  type Database,
  type Environment,
} from "./loadtest/bootstrap.ts";
import { CleanupStack, type CleanupFailure } from "./loadtest/cleanup.ts";
import { renderSummary, type LoadtestReport } from "./loadtest/report.ts";
import { seedDataset, type Dataset } from "./loadtest/seed.ts";
import { runBlackboxSuite } from "./loadtest/suite-blackbox.ts";
import { runIsolationSuite } from "./loadtest/suite-isolation.ts";
import { runProductionSuite } from "./loadtest/suite-production.ts";
import { runSoakSuite } from "./loadtest/suite-soak.ts";
import {
  parseCliOptions,
  UsageError,
  type CliOptions,
  type SuiteId,
  type SuiteResult,
} from "./loadtest/support.ts";

const USAGE = `Usage: node scripts/loadtest.ts --database-url=postgres://superuser@host:port/postgres
  [--mode=full|quick] [--json-out=<path>] [--suites=1,2,3,4] [--soak-seconds=<n>]
  [--workers=<1..32>] [--clients=<4..256, a multiple of 4>]`;

const SUITE_TITLES: Readonly<Record<SuiteId, string>> = {
  soak: "Suite 1: sustained mixed HTTP + worker load and soak",
  isolation: "Suite 2: multi-tenant RLS isolation, races and crash recovery",
  blackbox: "Suite 3: live black-box HTTP adversarial verification",
  production: "Suite 4: production boot, SIGTERM drain and supply-chain audit",
};

function runSuite(
  id: SuiteId,
  environment: Environment,
  dataset: Dataset,
  options: CliOptions,
): Promise<SuiteResult> {
  switch (id) {
    case "soak":
      return runSoakSuite(environment, dataset, options.mode, options.soakSeconds, options.clients);
    case "isolation":
      return runIsolationSuite(environment, dataset, options.mode);
    case "blackbox":
      return runBlackboxSuite(environment, dataset);
    case "production":
      return runProductionSuite(environment, dataset);
  }
}

interface SuiteRun {
  readonly database: Database;
  readonly poolMax: number;
  readonly suites: readonly SuiteResult[];
}

async function runSuites(options: CliOptions, cleanup: CleanupStack): Promise<SuiteRun> {
  const database = await createThrowawayDatabase(options.databaseUrl, cleanup);
  const environment = await bootEnvironment(database, cleanup, options.workers);
  const dataset = await seedDataset(environment, options.mode);
  const suites: SuiteResult[] = [];
  for (const id of options.suites) {
    const suiteStarted = performance.now();
    try {
      suites.push(await runSuite(id, environment, dataset, options));
    } catch (error) {
      suites.push({
        id,
        title: SUITE_TITLES[id],
        durationMs: Math.round(performance.now() - suiteStarted),
        metrics: {},
        checks: [
          {
            name: "Suite ran to completion",
            ok: false,
            detail: error instanceof Error ? (error.stack ?? error.message) : String(error),
          },
        ],
      });
    }
  }
  return { database, poolMax: environment.poolMax, suites };
}

const describeCleanupFailure = (failure: CleanupFailure) =>
  `Cleanup failed for ${failure.resource}: ${failure.message}`;

async function main(): Promise<number> {
  const options = parseCliOptions(process.argv.slice(2), process.env);
  const startedAt = new Date();
  const cleanup = new CleanupStack();
  const interrupted = (signal: NodeJS.Signals) => {
    void cleanup.unwind().then((failures) => {
      for (const failure of failures) console.error(describeCleanupFailure(failure));
      process.exit(signal === "SIGINT" ? 130 : 143);
    });
  };
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);

  let run: SuiteRun | undefined;
  let cleanupFailures: readonly CleanupFailure[] = [];
  try {
    run = await runSuites(options, cleanup);
  } finally {
    cleanupFailures = await cleanup.unwind();
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
    if (!run) for (const failure of cleanupFailures) console.error(describeCleanupFailure(failure));
  }

  const { database, poolMax, suites } = run;
  const failed = suites.reduce(
    (sum, suite) => sum + suite.checks.filter((check) => !check.ok).length,
    0,
  );
  const total = suites.reduce((sum, suite) => sum + suite.checks.length, 0);
  const harnessErrors = [...cleanupFailures.map(describeCleanupFailure), ...database.poolErrors];
  const finishedAt = new Date();
  const report: LoadtestReport = {
    ok: total > 0 && failed === 0 && harnessErrors.length === 0,
    mode: options.mode,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    node: process.version,
    postgres: database.serverVersion,
    migrationsApplied: database.migrationsApplied,
    databaseRole: `${database.appRole} (throwaway LOGIN member of reviews_app, NOSUPERUSER, NOBYPASSRLS, REQUIRE_STRICT_DB_ROLE=true)`,
    poolMax,
    httpWorkers: options.workers,
    checks: { passed: total - failed, failed },
    harnessErrors,
    suites,
  };
  if (options.jsonOut) writeFileSync(options.jsonOut, `${JSON.stringify(report, null, 2)}\n`);
  console.log(renderSummary(report));
  return report.ok ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    if (error instanceof UsageError) console.error(`${error.message}\n${USAGE}`);
    else console.error(error);
    process.exitCode = 2;
  },
);

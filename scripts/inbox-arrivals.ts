/** Compare complete local runs of test/store/inbox-arrivals.test.ts, mode 1. */
import { readFileSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../src/domain/policy.ts";

const baseline = "402ddd3b66b5e27dd889b0a5afa505b0116fe569";
const workloads = [
  { perSecond: 20, delayMs: 0 },
  { perSecond: 80, delayMs: 0 },
  { perSecond: 40, delayMs: 2 },
] as const;
const tasks = ["first", "large", "deep"] as const;
const sides = ["baseline", "candidate"] as const;
type Task = (typeof tasks)[number];
type Side = (typeof sides)[number];
type Workload = (typeof workloads)[number];
type Read = { index: number; task: Task; total: number; lag: number; pool: number; sql: number };
type Block = {
  rows: Read[];
  peak: number;
  peakQueue: number;
  polls: number;
  lockSamples: number;
  elapsedMs: number;
  nodeCpuMs: number;
  maxRssKiB: number;
  tempByteDelta: number;
  load: number;
};
const rounds = 4;
const perTask = 30;
const capPerStore = 4;

function storeFor(task: Task) {
  return task === "large" ? "large" : "small";
}

function scheduledTask(index: number, round: number) {
  return tasks[(index + round) % tasks.length]!;
}

const offers = perTask * tasks.length;
// One core log plus up to seven repeats. The full suite normally writes under 1 MiB.
const fileLimit = 8 * 1024 * 1024;
const runLimit = 8;

function requireEvidence(valid: unknown): asserts valid {
  if (!valid) throw new Error("Invalid or incomplete scheduled inbox benchmark");
}

function duration(value: unknown): number {
  requireEvidence(typeof value === "number" && Number.isFinite(value) && value >= 0);
  return value;
}

function count(value: unknown, ceiling = Number.MAX_SAFE_INTEGER): number {
  const n = duration(value);
  requireEvidence(Number.isSafeInteger(n) && n <= ceiling);
  return n;
}

function sum(values: number[]) {
  return values.reduce((a, b) => a + b, 0);
}

function latency(samples: number[]) {
  if (!samples.length) return null;
  const sorted = samples.toSorted((a, b) => a - b);
  const rank = (percent: number) => sorted[Math.ceil((percent * sorted.length) / 100) - 1]!;
  return {
    p50: rank(50),
    p95: rank(95),
    p99: samples.length >= 100 ? rank(99) : null,
    max: sorted.at(-1)!,
  };
}

function service(rows: Read[], offered: number) {
  const completed = rows.map((row) => row.total).toSorted((a, b) => a - b);
  const within = (ms: number) => completed.filter((x) => x <= ms).length;
  // A refusal ranks after every completion. Never report an admitted-only tail as an offered one.
  return {
    offered,
    within50Ms: within(50),
    within100Ms: within(100),
    within250Ms: within(250),
    p99Ms: offered >= 100 ? (completed[Math.ceil((offered * 99) / 100) - 1] ?? null) : null,
  };
}

// The harness admits in schedule order. A read is active at least until
// its measured end, even if the completion callback releases its slot later.
function checkConcurrency(rows: Read[], perSecond: number, peak: number) {
  const active = { small: [] as number[], large: [] as number[] };
  let previous = 0;
  for (const row of rows) {
    const target = (1000 * row.index) / perSecond;
    const start = target + row.lag;
    requireEvidence(start + 0.001 >= previous);
    previous = start;
    active.small = active.small.filter((end) => end > start + 0.001);
    active.large = active.large.filter((end) => end > start + 0.001);
    const tenant = active[storeFor(row.task)];
    tenant.push(target + row.total);
    requireEvidence(
      tenant.length <= capPerStore && active.small.length + active.large.length <= peak,
    );
  }
}

function readBlock(
  record: Record<string, unknown>,
  round: number,
  side: Side,
  perSecond: number,
): Block {
  const { rows, refused } = record;
  requireEvidence(
    record.round === round &&
      Array.isArray(rows) &&
      Array.isArray(refused) &&
      rows.length + refused.length === offers,
  );
  const seen = new Set<number>();
  function identify(row: Record<string, unknown>) {
    const index = count(row.index, offers - 1);
    const task = scheduledTask(index, round);
    requireEvidence(row.task === task && !seen.has(index));
    seen.add(index);
    return { index, task };
  }
  const elapsedMs = duration(record.elapsedMs);
  requireEvidence(elapsedMs >= (1000 * (offers - 1)) / perSecond);
  const completed = rows.map((row: unknown) => {
    requireEvidence(isRecord(row));
    const { index, task } = identify(row);
    const total = duration(row.total),
      lag = duration(row.lag),
      pool = duration(row.pool);
    requireEvidence(
      Array.isArray(row.phases) && row.phases.length === (side === "baseline" ? 6 : 3),
    );
    const sql = sum(row.phases.map(duration));
    requireEvidence(lag + pool + sql <= total + 0.001);
    requireEvidence((1000 * index) / perSecond + total <= elapsedMs + 0.001);
    return { index, task, total, lag, pool, sql };
  });
  for (const row of refused) {
    requireEvidence(isRecord(row));
    const { index, task } = identify(row);
    // No release timestamps are logged. Require measured reads to support a
    // full store at the earliest possible refusal, allowing for clock precision.
    const overlapping = completed.filter(
      (read) =>
        read.index < index &&
        storeFor(read.task) === storeFor(task) &&
        read.total + 0.001 >= (1000 * (index - read.index)) / perSecond,
    );
    requireEvidence(overlapping.length >= capPerStore);
  }
  const peak = count(record.peak, capPerStore * 2);
  requireEvidence(peak >= (refused.length ? capPerStore : 1));
  completed.sort((a, b) => a.index - b.index);
  checkConcurrency(completed, perSecond, peak);
  const polls = count(record.polls);
  requireEvidence(
    Math.abs(duration(record.completedPerSecond) - (completed.length * 1000) / elapsedMs) <
      0.000001,
  );
  requireEvidence(Array.isArray(record.load) && record.load.length === 3);
  return {
    rows: completed,
    elapsedMs,
    polls,
    peak,
    peakQueue: count(record.peakQueue, Math.min(4, peak)),
    lockSamples: count(record.lockSamples, polls),
    maxRssKiB: count(record.maxRssKiB),
    nodeCpuMs: duration(record.nodeCpuMs),
    tempByteDelta: count(record.tempByteDelta),
    load: duration(record.load[0]),
  };
}

function checkSummary(summary: Record<string, unknown>, blocks: Block[], task: Task) {
  const rows = blocks.flatMap((b) => b.rows.filter((row) => row.task === task));
  const offered = rounds * perTask;
  requireEvidence(
    summary.task === task &&
      summary.admitted === rows.length &&
      summary.refused === offered - rows.length &&
      isDeepStrictEqual(summary.service, service(rows, offered)) &&
      isDeepStrictEqual(summary.scheduled, latency(rows.map((row) => row.total))) &&
      isDeepStrictEqual(summary.lag, latency(rows.map((row) => row.lag))) &&
      isDeepStrictEqual(summary.pool, latency(rows.map((row) => row.pool))),
  );
}

function emptyPairs() {
  return { offered: 0, both: 0, baselineOnly: 0, candidateOnly: 0, neither: 0 };
}

function slotsWithin100Ms(block: Block) {
  return new Set(block.rows.filter((row) => row.total <= 100).map((row) => row.index));
}

// Every index is accounted for by readBlock, including slots refused on both sides.
function pairRound(baselineBlock: Block, candidateBlock: Block, round: number) {
  const stores = { small: emptyPairs(), large: emptyPairs() };
  const six = slotsWithin100Ms(baselineBlock);
  const three = slotsWithin100Ms(candidateBlock);
  for (let index = 0; index < offers; index++) {
    const task = scheduledTask(index, round);
    const store = stores[storeFor(task)];
    store.offered++;
    if (six.has(index) && three.has(index)) store.both++;
    else if (six.has(index)) store.baselineOnly++;
    else if (three.has(index)) store.candidateOnly++;
    else store.neither++;
  }
  return { round, firstReader: sides[round % 2]!, ...stores };
}

function pairedTotals(pairs: ReturnType<typeof pairRound>[], store: "small" | "large") {
  return {
    offered: sum(pairs.map((pair) => pair[store].offered)),
    both: sum(pairs.map((pair) => pair[store].both)),
    baselineOnly: sum(pairs.map((pair) => pair[store].baselineOnly)),
    candidateOnly: sum(pairs.map((pair) => pair[store].candidateOnly)),
    neither: sum(pairs.map((pair) => pair[store].neither)),
  };
}

function readRun(input: string) {
  requireEvidence(Buffer.byteLength(input) <= fileLimit);
  const lines = input.match(/^[ \t]*\{[ \t]*"arrivals"[ \t]*:.*$/gm) ?? [];
  const perScenario = rounds * sides.length + tasks.length * sides.length;
  requireEvidence(lines.length === 1 + workloads.length * perScenario);
  let position = 0;
  function next(kind: string, workload?: Workload, side?: Side) {
    let record: unknown;
    try {
      record = JSON.parse(lines[position++]!);
    } catch {
      // Native parser errors can contain fragments of the input.
      throw new Error("Malformed scheduled inbox record");
    }
    requireEvidence(isRecord(record) && record.arrivals === kind);
    if (workload)
      requireEvidence(
        record.perSecond === workload.perSecond &&
          record.delayMs === workload.delayMs &&
          record.side === side,
      );
    return record;
  }
  const config = next("config");
  requireEvidence(
    config.baseline === baseline &&
      config.baselineStatements === 6 &&
      config.candidate !== baseline &&
      typeof config.candidate === "string" &&
      /^[a-f0-9]{40}$/.test(config.candidate) &&
      typeof config.node === "string" &&
      /^v\d+\.\d+\.\d+$/.test(config.node),
  );
  const scenarios = workloads.map((workload) => {
    const blocks: Record<Side, Block[]> = { baseline: [], candidate: [] };
    for (let round = 0; round < rounds; round++) {
      for (const side of round % 2 ? sides.toReversed() : sides) {
        blocks[side].push(
          readBlock(next("block", workload, side), round, side, workload.perSecond),
        );
      }
    }
    for (const side of sides) {
      for (const task of tasks) checkSummary(next("summary", workload, side), blocks[side], task);
    }
    const pairedRounds = blocks.baseline.map((block, round) =>
      pairRound(block, blocks.candidate[round]!, round),
    );
    return { ...blocks, pairedRounds };
  });
  return { candidate: config.candidate, node: config.node, scenarios };
}

function summarize(byRun: Block[][]) {
  const blocks = byRun.flat();
  function group(...names: Task[]) {
    const perRound = perTask * names.length;
    const offered = blocks.length * perRound;
    const grouped = byRun.map((run) =>
      run.map((block) => block.rows.filter((row) => names.includes(row.task))),
    );
    const selected = grouped.flat(2);
    const runsBelow99PctCompletion = grouped.filter(
      (run) => sum(run.map((rows) => rows.length)) * 100 < rounds * perRound * 99,
    ).length;
    const met = grouped.flat().map((rows) => rows.filter((row) => row.total <= 100).length);
    const { p99Ms, ...deadlines } = service(selected, offered);
    return {
      ...deadlines,
      refused: offered - selected.length,
      runsBelow99PctCompletion,
      worstRound100Ms: { met: Math.min(...met), offered: perRound },
      offeredP99Ms: p99Ms,
      completedMs: latency(selected.map((row) => row.total)),
      lagMs: latency(selected.map((row) => row.lag)),
      poolMs: latency(selected.map((row) => row.pool)),
      statementMs: latency(selected.map((row) => row.sql)),
    };
  }
  const elapsedMs = sum(blocks.map((b) => b.elapsedMs));
  return {
    groups: {
      all: group(...tasks),
      small: group("first", "deep"),
      large: group("large"),
      first: group("first"),
      deep: group("deep"),
    },
    elapsedMs,
    completedPerSecond: (sum(blocks.map((b) => b.rows.length)) * 1000) / elapsedMs,
    peak: Math.max(...blocks.map((b) => b.peak)),
    peakQueue: Math.max(...blocks.map((b) => b.peakQueue)),
    polls: sum(blocks.map((b) => b.polls)),
    lockSamples: sum(blocks.map((b) => b.lockSamples)),
    nodeCpuMs: sum(blocks.map((b) => b.nodeCpuMs)),
    maxRssKiB: Math.max(...blocks.map((b) => b.maxRssKiB)),
    tempByteDelta: sum(blocks.map((b) => b.tempByteDelta)),
    load1m: {
      min: Math.min(...blocks.map((b) => b.load)),
      max: Math.max(...blocks.map((b) => b.load)),
    },
  };
}

function aggregate(runs: ReturnType<typeof readRun>[]) {
  return {
    scenarios: workloads.map((workload, i) => {
      const scenarios = runs.map((run) => run.scenarios[i]!);
      const pairs = scenarios.flatMap((scenario) => scenario.pairedRounds);
      return {
        ...workload,
        baseline: summarize(scenarios.map((scenario) => scenario.baseline)),
        candidate: summarize(scenarios.map((scenario) => scenario.candidate)),
        paired100Ms: { small: pairedTotals(pairs, "small"), large: pairedTotals(pairs, "large") },
      };
    }),
  };
}

export function arrivalReport(inputs: readonly string[]) {
  requireEvidence(inputs.length > 0 && inputs.length <= runLimit);
  const runs = inputs.map(readRun);
  const { candidate, node } = runs[0]!;
  const observations = runs.map((run) =>
    run.scenarios.flatMap((pair) => sides.flatMap((side) => pair[side].map((block) => block.rows))),
  );
  for (const [index, run] of runs.entries()) {
    requireEvidence(run.candidate === candidate && run.node === node);
    requireEvidence(
      !observations.slice(0, index).some((prior) => isDeepStrictEqual(observations[index], prior)),
    );
  }
  return {
    baseline,
    candidate,
    node,
    runs: runs.map((run) => ({
      scenarios: aggregate([run]).scenarios.map((scenario, i) => ({
        ...scenario,
        pairedRounds: run.scenarios[i]!.pairedRounds,
      })),
    })),
    combined: aggregate(runs),
  };
}

if (import.meta.main) {
  try {
    const paths = process.argv.slice(2);
    requireEvidence(paths.length > 0 && paths.length <= runLimit);
    const logs = paths.map((path) => {
      const info = statSync(path);
      requireEvidence(info.isFile() && info.size <= fileLimit);
      return readFileSync(path, "utf8");
    });
    console.log(JSON.stringify(arrivalReport(logs), null, 2));
  } catch {
    console.error(
      "Expected one to eight complete, distinct scheduled inbox logs for the same build and Node version.",
    );
    process.exitCode = 1;
  }
}

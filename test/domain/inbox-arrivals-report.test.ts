import { describe, expect, it } from "vitest";
import { arrivalReport } from "../../scripts/inbox-arrivals.ts";

const tasks = ["first", "large", "deep"] as const;
const sides = ["baseline", "candidate"] as const;
const header = {
  arrivals: "config",
  baseline: "402ddd3b66b5e27dd889b0a5afa505b0116fe569",
  baselineStatements: 6,
  candidate: "a".repeat(40),
  node: "v24.24.0",
};

type Offer = { index: number; task: (typeof tasks)[number] };
type Read = Offer & { lag: number; pool: number; total: number; phases: number[] };

function arrivalBlock(
  perSecond: number,
  round: number,
  side: (typeof sides)[number],
  burst: boolean,
) {
  const delayMs = perSecond === 40 ? 2 : 0;
  const count = side === "baseline" ? 6 : 3;
  const rows: Read[] = [];
  const refused: Offer[] = [];
  for (let index = 0; index < 90; index++) {
    const offer = { index, task: tasks[(index + round) % 3]! };
    // Four slow reads hold the small tenant's slots. Its next four offers are
    // refused while the large tenant queues two reads that finish at 100 ms.
    // Repeat the burst on the baseline so its per-task samples fall below 100.
    let slot = -1;
    if (perSecond === 80) {
      if (side === "baseline") slot = ((index + round) % 18) - 3;
      else if (burst && round === 0) slot = index - 78;
    }
    if ([6, 8, 9, 11].includes(slot)) {
      refused.push(offer);
      continue;
    }
    const slow = [0, 2, 3, 5].includes(slot);
    const pool = slot === 7 ? 62.5 : slot === 10 ? 50 : 0.5;
    const total = slow ? 150 : pool > 1 ? 100 : 10 + delayMs * count;
    const phases = Array.from({ length: count }, () => delayMs + 1);
    if (slow) phases[0] = 130;
    rows.push({ ...offer, lag: 0.5, pool, total, phases });
  }
  const finish = (r: Read) => (1000 * r.index) / perSecond + r.total;
  rows.sort((a, b) => finish(a) - finish(b));
  const elapsedMs = finish(rows.at(-1)!) + 1;
  return {
    arrivals: "block",
    perSecond,
    delayMs,
    round,
    side,
    rows,
    refused,
    peak: refused.length ? 6 : 1,
    peakQueue: refused.length ? 2 : 0,
    polls: Math.floor(elapsedMs / 40),
    lockSamples: 0,
    elapsedMs,
    completedPerSecond: (rows.length * 1000) / elapsedMs,
    tempByteDelta: 0,
    nodeCpuMs: 20,
    maxRssKiB: 65536,
    load: [1, 2, 3],
  };
}

// Count back from the upper end to derive the harness ranks independently.
function latency(values: number[]) {
  const descending = values.toSorted((a, b) => b - a);
  const n = values.length;
  return {
    p50: descending[Math.floor(n / 2)]!,
    p95: descending[Math.floor(n / 20)]!,
    p99: n >= 100 ? descending[Math.floor(n / 100)]! : null,
    max: descending[0]!,
  };
}

function scenario(perSecond: number, burst: boolean) {
  const blocks = [0, 1, 2, 3].flatMap((round) =>
    (round % 2 ? sides.toReversed() : sides).map((side) =>
      arrivalBlock(perSecond, round, side, burst),
    ),
  );
  const summaries = sides.flatMap((side) =>
    tasks.map((task) => {
      const reads = blocks
        .filter((b) => b.side === side)
        .flatMap((b) => b.rows.filter((r) => r.task === task));
      const times = reads.map((r) => r.total).toSorted((a, b) => a - b);
      const within = (ms: number) => times.filter((t) => t <= ms).length;
      return {
        arrivals: "summary",
        perSecond,
        delayMs: perSecond === 40 ? 2 : 0,
        side,
        task,
        admitted: times.length,
        refused: 120 - times.length,
        service: {
          offered: 120,
          within50Ms: within(50),
          within100Ms: within(100),
          within250Ms: within(250),
          p99Ms: times[118] ?? null,
        },
        scheduled: latency(times),
        lag: latency(reads.map((r) => r.lag)),
        pool: latency(reads.map((r) => r.pool)),
      };
    }),
  );
  return { blocks, summaries };
}

function capture(burst = true) {
  const scenarios = [20, 80, 40].map((rate) => scenario(rate, burst));
  return { config: { ...header }, scenarios };
}

type Write = { index: number; lag: number; busy?: true; total?: number; version?: number };

function captureWrites(burst = true) {
  const { config, scenarios } = capture(burst);
  let version = 1;
  return {
    config: { ...config, writer: "large-note-every-10" },
    scenarios: scenarios.map(({ blocks, summaries }) => ({
      summaries,
      blocks: blocks.map((block) => {
        const slow =
          burst && block.perSecond === 80 && block.round === 0 && block.side === "candidate";
        // The first write holds the writer past slot 10 at 125 ms. The last
        // finishes at 1,225 ms, after the reader's 1,201 ms block.
        const slots = Array.from({ length: 9 }, (_, position): Write => {
          const index = position * 10;
          if (slow && index === 10) return { index, lag: 0.25, busy: true };
          const total = slow && index === 0 ? 145 : slow && index === 80 ? 225 : 5;
          return { index, lag: 0.25, total, version: ++version };
        });
        return { ...block, writes: { slots, drainedAtMs: slow ? 1225 : block.elapsedMs } };
      }),
    })),
  };
}

function log({ config, scenarios } = capture()) {
  const records = [
    config,
    ...scenarios.flatMap(({ blocks, summaries }) => [...blocks, ...summaries]),
  ];
  return [
    " RUN  v5.0.5",
    '{"unrelated":"other test output"}',
    ...records.map((r) => JSON.stringify(r)),
    " Tests 3 passed (3)",
  ].join("\n");
}

describe("scheduled inbox arrivals", () => {
  it("keeps busy writes and their drain time separate from read admission and deadlines", () => {
    const input = captureWrites();
    const report = arrivalReport([log(input), log(captureWrites(false))]);
    const pure = arrivalReport([log()]);
    const run = report.runs[0]!.scenarios[1]!;
    expect(pure).not.toHaveProperty("writer");
    expect(pure.runs[0]!.scenarios[1]!.candidate).not.toHaveProperty("writes");
    expect(report.writer).toBe("large-note-every-10");
    expect(run.candidate.groups).toEqual(pure.runs[0]!.scenarios[1]!.candidate.groups);
    expect(run.candidate.groups.all.refused).toBe(4);
    expect(run.candidate.completedPerSecond).toBeCloseTo(356000 / run.candidate.elapsedMs);
    expect(run.pairedRounds[0]!.writerBusy).toEqual({ baseline: 0, candidate: 1 });
    expect(run.baseline.writes).toMatchObject({ offered: 36, committed: 36, busy: 0 });
    expect(run.candidate.writes).toMatchObject({
      offered: 36,
      committed: 35,
      busy: 1,
      within50Ms: 33,
      within100Ms: 33,
      within250Ms: 35,
      drainMs: 24,
      offeredP99Ms: null,
      completedMs: { p50: 5, p95: 145, p99: null, max: 225 },
    });
    expect(run.candidate.writes!.committedPerSecond).toBeCloseTo(
      35000 / (run.candidate.elapsedMs + 24),
    );
    expect(report.combined.scenarios[1]!.candidate.writes).toMatchObject({
      offered: 72,
      committed: 71,
      busy: 1,
      drainMs: 24,
      completedMs: { p50: 5, p95: 5, p99: null, max: 225 },
    });
  });

  it("suppresses the write tail when most offers meet a busy writer", () => {
    const input = captureWrites(false);
    let version = 1;
    for (const { blocks } of input.scenarios) {
      for (const block of blocks) {
        for (const slot of block.writes.slots) {
          if (block.perSecond === 20 && slot.index > 0) {
            delete slot.total;
            delete slot.version;
            slot.busy = true;
          } else {
            slot.version = ++version;
            if (block.perSecond === 20) slot.total = 4200;
          }
        }
      }
    }
    expect(arrivalReport([log(input)]).combined.scenarios[0]!.candidate.writes).toMatchObject({
      offered: 36,
      committed: 4,
      busy: 32,
      within250Ms: 0,
      completedMs: { p50: 4200, p95: null, p99: null, max: 4200 },
    });
  });

  it("rejects mixed and pure pooling and omits raw writer fields from errors", () => {
    const mixed = captureWrites();
    expect(() => arrivalReport([log(mixed), log(capture(false))])).toThrow();
    Object.assign(mixed.scenarios[0]!.blocks[0]!.writes.slots[0]!, { note: "private marker" });
    const check = () => arrivalReport([log(mixed)]);
    expect(check).toThrow();
    expect(check).not.toThrow(/private marker/);
  });

  const invalidWrites: Record<string, (data: ReturnType<typeof captureWrites>) => void> = {
    "missing writer mode": ({ config }) => Object.assign(config, { writer: undefined }),
    "unrecognized writer": ({ config }) => (config.writer = "other"),
    "missing write block": ({ scenarios }) =>
      Object.assign(scenarios[0]!.blocks[0]!, { writes: undefined }),
    "incomplete offers": ({ scenarios }) => scenarios[0]!.blocks[0]!.writes.slots.pop(),
    "wrong cadence": ({ scenarios }) => (scenarios[0]!.blocks[0]!.writes.slots[2]!.index = 21),
    "offer after its read": ({ scenarios }) => (scenarios[0]!.blocks[0]!.writes.slots[0]!.lag = 1),
    "refusal after a same-store slot had already cleared": ({ scenarios }) => {
      // Slot 50 is refused at or after its write offer. Read 39 ends at 637.5 ms,
      // before the delayed offer at 637.75 ms, so only three slots are supported.
      const offer = scenarios[1]!.blocks[0]!.writes.slots[5]!;
      offer.lag = 12.75;
      offer.total = 14;
    },
    "commit before offer": ({ scenarios }) => (scenarios[0]!.blocks[0]!.writes.slots[0]!.total = 0),
    "busy while idle": ({ scenarios }) => (scenarios[1]!.blocks[1]!.writes.slots[0]!.total = 100),
    "overlapping commits": ({ scenarios }) =>
      (scenarios[0]!.blocks[0]!.writes.slots[0]!.total = 600),
    "skipped version": ({ scenarios }) => (scenarios[0]!.blocks[0]!.writes.slots[0]!.version = 3),
    "version reset at reader switch": ({ scenarios }) =>
      (scenarios[0]!.blocks[1]!.writes.slots[0]!.version = 2),
    "commit after drain": ({ scenarios }) => (scenarios[1]!.blocks[1]!.writes.drainedAtMs = 1210),
    "drain before reads finish": ({ scenarios }) =>
      (scenarios[0]!.blocks[0]!.writes.drainedAtMs = 4100),
  };
  it.each(Object.entries(invalidWrites))("rejects invalid write evidence for %s", (_, corrupt) => {
    const input = captureWrites();
    corrupt(input);
    expect(() => arrivalReport([log(input)])).toThrow();
  });

  it("uses the preceding admission as a lower bound for a refusal without writes", () => {
    const input = capture();
    const { blocks, summaries } = input.scenarios[1]!;
    const prior = blocks[0]!.rows.find((r) => r.index === 49)!;
    const summary = summaries.find((s) => s.side === "baseline" && s.task === prior.task)!;
    // Only the maximum lag changes across 120 large-store reads. At 637.5 ms
    // the fourth small-store slot might still be full. At 637.75 ms it cannot be.
    prior.lag = 25;
    summary.lag.max = prior.lag;
    expect(() => arrivalReport([log(input)])).not.toThrow();
    prior.lag = 25.25;
    summary.lag.max = prior.lag;
    expect(() => arrivalReport([log(input)])).toThrow();
  });

  it("pairs deadlines by store and scheduled slot even when completions and refusals differ", () => {
    const report = arrivalReport([log(), log(capture(false))]);
    const busy = report.combined.scenarios[1]!;
    expect(busy.paired100Ms.small).toEqual({
      offered: 480,
      both: 158,
      baselineOnly: 2,
      candidateOnly: 314,
      neither: 6,
    });
    // The large store includes reads at exactly 100 ms. They all met the deadline.
    expect(busy.paired100Ms.large).toEqual({
      offered: 240,
      both: 240,
      baselineOnly: 0,
      candidateOnly: 0,
      neither: 0,
    });
    const pairs = report.runs[0]!.scenarios[1]!.pairedRounds;
    expect(pairs).toHaveLength(4);
    expect(pairs.map((pair) => pair.firstReader)).toEqual([
      "baseline",
      "candidate",
      "baseline",
      "candidate",
    ]);
    // Six slots missed on both sides, including two simultaneous refusals.
    expect(pairs[0]).toEqual({
      round: 0,
      firstReader: "baseline",
      small: { offered: 60, both: 18, baselineOnly: 2, candidateOnly: 34, neither: 6 },
      large: { offered: 30, both: 30, baselineOnly: 0, candidateOnly: 0, neither: 0 },
    });
    expect(pairs[1]!.small).toEqual({
      offered: 60,
      both: 20,
      baselineOnly: 0,
      candidateOnly: 40,
      neither: 0,
    });
    expect(report.runs[1]!.scenarios[1]!.pairedRounds[0]!.small).toEqual(pairs[1]!.small);
    expect(report.runs[0]!.scenarios[0]!.paired100Ms.small.both).toBe(240);
    expect(busy.candidate.groups.small).toMatchObject({
      runsBelow99PctCompletion: 1,
      worstRound100Ms: { met: 52, offered: 60 },
    });
    expect(busy.candidate.groups.large).toMatchObject({
      runsBelow99PctCompletion: 0,
      worstRound100Ms: { met: 30, offered: 30 },
    });
    expect(busy.baseline.groups.small.runsBelow99PctCompletion).toBe(2);
    // A pooled offered p99 may exist even when a constituent run missed the completion threshold.
    expect(busy.candidate.groups.all).toMatchObject({
      offeredP99Ms: 150,
      runsBelow99PctCompletion: 1,
    });
  });

  it("keeps a missed run visible and pools individual observations, including refusals", () => {
    const report = arrivalReport([log(), log(capture(false))]);
    expect(report).toMatchObject({
      baseline: header.baseline,
      candidate: header.candidate,
      node: header.node,
    });
    expect(report.runs).toHaveLength(2);
    const busy = report.runs[0]!.scenarios.find((s) => s.perSecond === 80)!;
    expect(busy.candidate.groups).toMatchObject({
      all: {
        offered: 360,
        refused: 4,
        within100Ms: 352,
        completedMs: { p50: 10, p95: 10, p99: 150, max: 150 },
        offeredP99Ms: null,
      },
      small: { offered: 240, refused: 4, within100Ms: 232, offeredP99Ms: null },
      first: { offered: 120, refused: 2, within100Ms: 116 },
      deep: { offered: 120, refused: 2, within100Ms: 116 },
      large: { offered: 120, refused: 0, within100Ms: 120, offeredP99Ms: 100 },
    });
    expect(busy.baseline.groups.first).toMatchObject({
      offered: 120,
      refused: 40,
      completedMs: { p99: null },
      offeredP99Ms: null,
    });
    const combined = report.combined.scenarios;
    expect(combined).toHaveLength(3);
    // One block took 1,201 ms. Each of the other seven took 1,123.5 ms.
    const pooled = combined.find((s) => s.perSecond === 80)!.candidate;
    expect(pooled).toMatchObject({
      elapsedMs: 9065.5,
      peak: 6,
      peakQueue: 2,
      nodeCpuMs: 160,
      maxRssKiB: 65536,
      polls: 226,
      groups: {
        all: {
          offered: 720,
          refused: 4,
          within100Ms: 712,
          completedMs: { p99: 10, max: 150 },
          offeredP99Ms: 150,
          statementMs: { p99: 3, max: 132 },
        },
      },
    });
    expect(pooled.completedPerSecond).toBeCloseTo(716000 / 9065.5);
    expect(combined.find((s) => s.perSecond === 40)).toMatchObject({
      delayMs: 2,
      candidate: { groups: { all: { offered: 720, completedMs: { max: 16 } } } },
    });
    expect(combined.find((s) => s.perSecond === 20)!.baseline.groups.all.refused).toBe(0);
  });

  it("requires distinct captures of the same reader revisions, mode and runtime", () => {
    const input = log();
    expect(() => arrivalReport([])).toThrow();
    expect(() => arrivalReport([input, input])).toThrow();
    expect(() => arrivalReport([input, "different test output\n" + input])).toThrow();
    const replay = capture();
    const replayed = replay.scenarios[1]!.blocks[1]!;
    replayed.rows = replayed.rows.toSorted((a, b) => a.index - b.index);
    expect(log(replay)).not.toEqual(input);
    expect(() => arrivalReport([input, log(replay)])).toThrow();
    for (const metadata of [{ nodeCpuMs: 21 }, { load: [2, 2, 3] }]) {
      const duplicate = capture();
      Object.assign(duplicate.scenarios[1]!.blocks[1]!, metadata);
      expect(() => arrivalReport([input, log(duplicate)])).toThrow();
    }
    const sameReader = capture();
    sameReader.config.candidate = header.baseline;
    expect(() => arrivalReport([log(sameReader)])).toThrow();
    for (const change of [
      { candidate: "b".repeat(40) },
      { baseline: "c".repeat(40) },
      { baselineStatements: 3 },
      { node: "v24.23.0" },
    ]) {
      const other = capture(false);
      Object.assign(other.config, change);
      expect(() => arrivalReport([input, log(other)])).toThrow();
    }
  });

  it("rejects truncated, malformed and repeated evidence without echoing raw log data", () => {
    const lines = log().split("\n");
    const invalid = '{"arrivals":"block",synthetic-private-marker}';
    expect(() => arrivalReport([lines.slice(3).join("\n")])).toThrow();
    expect(() => arrivalReport([lines.toSpliced(2, 0, lines[2]!).join("\n")])).toThrow();
    expect(() => arrivalReport([lines.slice(0, -2).join("\n")])).toThrow();
    expect(() => arrivalReport([lines.toSpliced(3, 0, lines[3]!).join("\n")])).toThrow();
    const malformed = () => arrivalReport([lines.toSpliced(3, 1, invalid).join("\n")]);
    expect(malformed).toThrow();
    expect(malformed).not.toThrow(/synthetic/);
  });

  const invalid: Record<string, (data: ReturnType<typeof scenario>) => void> = {
    "missing round": ({ blocks }) => blocks.splice(2, 2),
    "wrong reader order": ({ blocks }) => {
      [blocks[0], blocks[1]] = [blocks[1]!, blocks[0]!];
    },
    "wrong delay": ({ blocks }) => (blocks[0]!.delayMs = 2),
    "repeated round": ({ blocks }) => (blocks[2]!.round = 0),
    "duplicate slot": ({ blocks }) => (blocks[1]!.refused[0]!.index = 87),
    "wrong task rotation": ({ blocks }) => {
      // Exchange two identical timings. Counts and summary ranks still agree.
      const rows = blocks[1]!.rows;
      [rows[0]!.task, rows[1]!.task] = [rows[1]!.task, rows[0]!.task];
    },
    "wrong phase count": ({ blocks }) => blocks[1]!.rows[0]!.phases.pop(),
    "negative phase": ({ blocks }) => (blocks[1]!.rows[0]!.phases[0] = -1),
    "non-numeric phase": ({ blocks }) => (blocks[1]!.rows[0]!.phases[0] = NaN),
    "phases exceeding total": ({ blocks }) => (blocks[1]!.rows[0]!.phases[0] = 10),
    "pool cap exceeded": ({ blocks }) => (blocks[1]!.peakQueue = 5),
    "refusal without four slots": ({ blocks }) => (blocks[1]!.peak = 2),
    "peak below simultaneous reads": ({ blocks }) => (blocks[1]!.peak = 5),
    "tenant caps exceeded": ({ blocks }) => (blocks[1]!.peak = 9),
    "refusal before the tenant could fill its slots": ({ blocks }) => {
      const block = blocks[1]!;
      block.rows.find((row) => row.index === 78)!.index = 84;
      block.rows.find((row) => row.index === 3)!.index = 78;
      block.refused.find((row) => row.index === 84)!.index = 3;
    },
    "refusal after the previous reads have all finished": ({ blocks }) => {
      const block = blocks[1]!;
      // Preserve task totals and ranks, but place a refusal at 225 ms.
      // The last preceding small-store read finishes at 222.5 ms.
      block.rows.find((row) => row.index === 78)!.index = 84;
      block.rows.find((row) => row.index === 18)!.index = 78;
      block.refused.find((row) => row.index === 84)!.index = 18;
      const finish = (row: Read) => (1000 * row.index) / block.perSecond + row.total;
      block.rows.sort((a, b) => finish(a) - finish(b));
      block.elapsedMs = finish(block.rows.at(-1)!) + 1;
      block.completedPerSecond = (block.rows.length * 1000) / block.elapsedMs;
    },
    "five simultaneous reads by one tenant": ({ blocks }) => {
      const block = blocks[1]!;
      // Move one short first-page read into the burst without changing any ranks.
      block.rows.find((row) => row.index === 60)!.index = 84;
      block.refused.find((row) => row.index === 84)!.index = 60;
    },
    "zero peak with completed reads": ({ blocks }) => (blocks[2]!.peak = 0),
    "more queued than active": ({ blocks }) => (blocks[2]!.peakQueue = 2),
    "elapsed time shorter than a scheduled completion": ({ blocks }) => {
      const busy = blocks[1]!;
      // Scheduled offers have finished at 1,112.5 ms. A queued read ends at 1,200 ms.
      busy.elapsedMs = 1199;
      busy.completedPerSecond = (busy.rows.length * 1000) / busy.elapsedMs;
    },
    "incorrect throughput": ({ blocks }) => (blocks[1]!.completedPerSecond = 80),
    "missing summary": ({ summaries }) => summaries.pop(),
    "wrong refusals": ({ summaries }) => summaries[3]!.refused++,
    "wrong offered p99": ({ summaries }) => (summaries[3]!.service.p99Ms = 10),
    "wrong deadline count": ({ summaries }) => summaries[4]!.service.within100Ms--,
    "wrong latency": ({ summaries }) => summaries[0]!.scheduled.p50++,
    "wrong pool time": ({ summaries }) => summaries[5]!.pool.max++,
    "wrong lag": ({ summaries }) => summaries[4]!.lag.p95++,
  };
  it.each(Object.entries(invalid))("rejects %s", (_, corrupt) => {
    const input = capture();
    corrupt(input.scenarios[1]!);
    expect(() => arrivalReport([log(input)])).toThrow();
  });
});

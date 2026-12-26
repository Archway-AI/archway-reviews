import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { compareYotpoExports } from "../../scripts/compare-yotpo-exports.ts";

const header = "Review ID,Product ID,Review Score,Review Content,Review Status,Published\n";
const first =
  header +
  "secret-id,12,5,private words,published,true\n2,12,5,text,published,true\n3,12,4,same,published,true\n4,12,5,original,published,true\n5,12,3,missing,published,true";
const last =
  header +
  '3,12,4,same,published,true\n2,12,5,text,published,false\nsecret-id,12,5,"edited, text",published,true\n4,12,,,deleted,false\n6,12,1,new,hidden,false';

function receipt(csv: string, later: boolean) {
  return {
    store: "demo",
    host: "shopify",
    account: "yotpo-1",
    rows: 5,
    from: later ? "2026-11-02T01:00:00Z" : "2026-10-01T00:00:00Z",
    through: later ? "2026-11-04T01:00:00Z" : "2026-11-03T01:00:00Z",
    sha256: createHash("sha256").update(csv).digest("hex"),
  };
}
function compare(csv = last, patch: Record<string, unknown> = {}) {
  return compareYotpoExports(
    receipt(first, false),
    [Buffer.from(first)],
    { ...receipt(csv, true), ...patch },
    [Buffer.from(csv.slice(0, 12)), Buffer.from(csv.slice(12))],
  );
}
it("separates edits, suppressed publication, literal deletion labels and unobserved records without echoing customer fields", async () => {
  const report = await compare();
  expect(report).toMatchObject({
    overlapHours: 24,
    baselineRows: 5,
    finalRows: 5,
    onlyInBaseline: 1,
    onlyInFinal: 1,
    changed: 3,
    unchanged: 1,
    publishedToHeld: 2,
    deletionLabels: 1,
    needsReview: true,
  });
  expect(report.examples).toContainEqual({ before: 1, after: 3, reason: "changed" });
  expect(report.examples).toContainEqual({ before: 5, after: null, reason: "onlyInBaseline" });
  expect(JSON.stringify(report)).not.toMatch(/secret-id|private words|edited|yotpo-1|demo/);
});
it("ignores reordering and distinguishes a standing hold from a deletion", async () => {
  const all = first.split("\n");
  expect(await compare([all[0], ...all.slice(1).toReversed()].join("\n"))).toMatchObject({
    unchanged: 5,
    changed: 0,
    needsReview: false,
  });
  expect(await compare(first.replace("text,published,true", "text,hidden,false"))).toMatchObject({
    deletionLabels: 0,
    publishedToHeld: 1,
    changed: 1,
  });
});
it("flags unresolved visibility even on identical inputs", async () => {
  const csv = first.replace("text,published,true", "text,,");
  expect(
    await compareYotpoExports(receipt(csv, false), [Buffer.from(csv)], receipt(csv, true), [
      Buffer.from(csv),
    ]),
  ).toMatchObject({ unchanged: 5, needsReview: true });
});
it.each([
  { store: "other" },
  { account: "other" },
  { host: "commerce" },
  { rows: 6 },
  { sha256: "a".repeat(64) },
  { through: "2026-11-03T00:59:59Z" },
  { from: "2026-11-02T01:00:01Z" },
  { through: "2026-11-31T01:00:00Z" },
  { through: "2026-11-04" },
])("refuses incompatible scope, sequence, bounds or file evidence %j", async (patch) => {
  await expect(compare(last, patch)).rejects.toThrow();
});
it.each([
  last.replace("secret-id", "2"),
  last.replace("secret-id", ""),
  last.replace("Review ID", "Other"),
  last.replace("Product ID", "Review ID"),
  last.replace("3,12,4", "3,12"),
  last.replace("3,12,4", "3,12,4.5"),
])("refuses ambiguous identity or malformed CSV %#", async (csv) => {
  await expect(compare(csv)).rejects.toThrow();
});

it.each([",unknown", "published,uncertain", "published,false", "hidden,true", "unrecognized,true"])(
  "requires a decision for ambiguous visibility %s",
  async (flags) => {
    const csv = first.replace("text,published,true", "text," + flags);
    expect(
      await compareYotpoExports(receipt(csv, false), [Buffer.from(csv)], receipt(csv, true), [
        Buffer.from(csv),
      ]),
    ).toMatchObject({ unchanged: 5, needsReview: true, unresolvedRows: 2 });
  },
);

it("streams two bounded exports and limits the examples without truncating totals", async () => {
  const profile = process.env.REVIEWS_OVERLAP_BENCH === "1";
  const rows = profile ? 100001 : 100;
  function* csv(final: boolean) {
    yield Buffer.from(header);
    for (let offset = 0; offset < rows; offset += 500) {
      const lines = [];
      for (let i = offset; i < Math.min(rows, offset + 500); i++) {
        const held = final && i % 2 === 0;
        lines.push(
          `long-identifier-${i},12,4,商品レビュー 基本的な感想,${held ? "hidden,false" : "published,true"}\n`,
        );
      }
      yield Buffer.from(lines.join(""));
    }
  }
  function describeFile(final: boolean) {
    const hash = createHash("sha256");
    for (const chunk of csv(final)) hash.update(chunk);
    return { ...receipt("", final), rows, sha256: hash.digest("hex") };
  }
  const before = describeFile(false),
    after = describeFile(true);
  const cpu = process.cpuUsage();
  const start = performance.now();
  const result = await compareYotpoExports(before, csv(false), after, csv(true));
  const elapsed = performance.now() - start;
  const used = process.cpuUsage(cpu);
  expect(result).toMatchObject({
    unchanged: Math.floor(rows / 2),
    changed: Math.ceil(rows / 2),
    publishedToHeld: Math.ceil(rows / 2),
    unresolvedRows: 0,
    needsReview: true,
  });
  expect(result.examples).toHaveLength(25);
  if (profile)
    console.info(
      JSON.stringify({
        rowsPerFile: rows,
        ms: Math.round(elapsed),
        rowsPerSecond: Math.round((2 * rows * 1000) / elapsed),
        nodeCpuMs: Math.round((used.user + used.system) / 1000),
        peakKiB: process.resourceUsage().maxRSS,
      }),
    );
});

function withColumn(name: string, value: string) {
  return first
    .split("\n")
    .map((line, index) => line + "," + (index ? value : name))
    .join("\n");
}

it("refuses unsupported tombstones even when the review itself looks published", async () => {
  for (const csv of [
    withColumn("is_deleted", "true"),
    withColumn("deleted_at", "2026-10-10"),
    withColumn("is_deleted", "maybe"),
    withColumn("x".repeat(129), "z"),
  ])
    await expect(compare(csv)).rejects.toThrow();
  const csv = withColumn("is_deleted", "false");
  expect(
    await compareYotpoExports(receipt(csv, false), [Buffer.from(csv)], receipt(csv, true), [
      Buffer.from(csv),
    ]),
  ).toMatchObject({ unchanged: 5, needsReview: false, coverageVerified: false });
});

it("ignores column order while detecting a changed field name, a move to a public state and disjoint files", async () => {
  const reshaped = first
    .split("\n")
    .map((line) => line.split(",").toReversed().join(","))
    .join("\n");
  expect(await compare(reshaped)).toMatchObject({ unchanged: 5, needsReview: false });
  expect(await compare(first.replace("Product ID", "Product Handle"))).toMatchObject({
    changed: 5,
    needsReview: true,
  });
  const hidden = first.replace("text,published,true", "text,hidden,false");
  expect(
    await compareYotpoExports(receipt(hidden, false), [Buffer.from(hidden)], receipt(first, true), [
      Buffer.from(first),
    ]),
  ).toMatchObject({ heldToPublished: 1, needsReview: true });
  expect(await compare(first.replaceAll("\n", "\ndisjoint-review-"))).toMatchObject({
    onlyInBaseline: 5,
    onlyInFinal: 5,
    changed: 0,
    unchanged: 0,
    needsReview: true,
  });
});

it.each([
  [true, 0],
  [false, 2],
] as const)(
  "checks raw publication flags before applying disclosure holds (Published=%s)",
  async (flag, unresolvedRows) => {
    const csv = withColumn("Incentivized", "true").replace(
      "text,published,true",
      "text,published," + String(flag),
    );
    expect(
      await compareYotpoExports(receipt(csv, false), [Buffer.from(csv)], receipt(csv, true), [
        Buffer.from(csv),
      ]),
    ).toMatchObject({ unchanged: 5, unresolvedRows, needsReview: !flag });
  },
);

it("flags inconsistent label spelling without inventing a change to the normalized status", async () => {
  const before = withColumn("Status", "published");
  const after = before.replace("text,published,true,published", "text,published,true,approved");
  for (const [a, b] of [
    [before, after],
    [after, before],
  ] as const) {
    expect(
      await compareYotpoExports(receipt(a, false), [Buffer.from(a)], receipt(b, true), [
        Buffer.from(b),
      ]),
    ).toMatchObject({
      changed: 1,
      unchanged: 4,
      unresolvedRows: 1,
      needsReview: true,
      publishedToHeld: 0,
      heldToPublished: 0,
    });
  }
});

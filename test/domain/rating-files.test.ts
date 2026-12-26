import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "reviews-snapshots-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const row = { scope: "product", id: "42", stars: [1, 0, 1, 0, 0] };
const group = { ...row, scope: "group" };
const list = [
  { scope: "product", id: "42" },
  { scope: "group", id: "42" },
];
function file(name: string, rows: unknown) {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(rows));
  return path;
}
const a = file("a", [row]);
const b = file("b", [group]);
const catalog = file("subjects", list);

function compare(args: string[], code: number) {
  const result = spawnSync(process.execPath, ["scripts/reconcile-ratings.ts", ...args], {
    encoding: "utf8",
    timeout: 10000,
  });
  expect(result.status, result.stderr).toBe(code);
  if (process.env.REVIEWS_TEST_NATIVE_RATINGS === "1") {
    const rust = spawnSync("tools/reviews-ratings/target/release/reviews-ratings", args, {
      encoding: "utf8",
      timeout: 10000,
    });
    expect(rust.error).toBeUndefined();
    expect(rust.status).toBe(code);
    expect(rust.stdout).toBe(result.stdout);
    expect(rust.stderr).toBe(result.stderr);
  }
  if (code === 2) {
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain(dir);
  } else {
    expect(result.stderr).toBe("");
    return JSON.parse(result.stdout) as unknown;
  }
}

it("keeps the old two-file format and catches an omission from both files with an independent inventory", () => {
  expect(compare([a, a], 0)).toEqual({ matched: true, subjects: 1, differences: [] });
  expect(compare([a, a, "--inventory", catalog], 1)).toEqual({
    matched: false,
    subjects: 1,
    differences: [],
    inventory: { subjects: 2, missingFromBoth: ["group/42"], unexpected: [] },
  });
});
it("compares disjoint parts by scope even when partitioning differs", () => {
  const all = file("all", [group, row]);
  expect(compare([a, all, "--inventory", catalog, "--source-part", b], 0)).toEqual({
    matched: true,
    subjects: 2,
    differences: [],
    inventory: { subjects: 2, missingFromBoth: [], unexpected: [] },
  });
  const other = file("other", [{ scope: "store", id: "site" }]);
  expect(
    compare([b, a, "--inventory", other, "--source-part", a, "--candidate-part", b], 1),
  ).toMatchObject({
    matched: false,
    inventory: { missingFromBoth: ["store/site"], unexpected: ["group/42", "product/42"] },
  });
});
it("rejects invalid inventory, overlap and incomplete arguments before printing any result", () => {
  const bad = file("duplicate", [list[0], list[0]]);
  for (const args of [
    [a, a, "--inventory", bad],
    [a, a, "--inventory", a],
    [a, a, "--inventory", catalog, "--candidate-part", a],
    [a, a, "--source-part", b],
    [a, a, "--inventory", catalog, "--source-part"],
    [a, a, "--inventory", catalog, "--inventory", catalog],
    [a, a, "--inventory", catalog, "--source-part", file("late", [])],
  ])
    compare(args, 2);
});

it("checks every bucket and refuses malformed rows, including at the end of a file", () => {
  const changed = file("counts", [{ ...row, stars: [0, 2, 0, 0, 0] }]);
  expect(compare([a, changed], 1)).toMatchObject({
    matched: false,
    differences: [{ subject: "product/42", reason: "rating_delta", byStar: [-1, 2, -1, 0, 0] }],
  });
  const max = file("max", [
    { ...row, id: "a".repeat(128), stars: [Number.MAX_SAFE_INTEGER, 0, 0, 0, 0] },
  ]);
  compare([max, max], 0);
  for (const bad of [
    group,
    [row.scope, row.id, row.stars],
    { ...row, id: "" },
    { ...row, id: "a".repeat(129) },
    { ...row, id: "a b" },
    { ...row, scope: "other" },
    { ...row, extra: null },
    { ...row, stars: [0, 1, 2, 3, 1.5] },
    { ...row, stars: [0, 1, 2, 3, "4"] },
    { ...row, stars: [0, 1, 2, 3, Number.MAX_SAFE_INTEGER + 1] },
  ])
    compare([a, file("invalid", [group, bad])], 2);
  const invalid = join(dir, "trailing");
  writeFileSync(invalid, JSON.stringify([row]) + "[]");
  compare([a, invalid], 2);
  compare([a, join(dir, "missing")], 2);
});

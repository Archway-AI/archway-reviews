import { spawnSync } from "node:child_process";
import { appendFileSync, closeSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { ratingFiles, writePinned } from "../support/rating-files.ts";

const { dir, file, pinnedFile, readOnlyOutput, compare } = ratingFiles(afterAll);
const row = { scope: "product", id: "42", stars: [1, 0, 1, 0, 0] };
const group = { ...row, scope: "group" };
const list = [
  { scope: "product", id: "42" },
  { scope: "group", id: "42" },
];
const { path: a, sha256: aHash } = pinnedFile("a", [row]);
const { path: b, sha256: bHash } = pinnedFile("b", [group]);
const { path: catalog, sha256: catalogHash } = pinnedFile("subjects", list);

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
it("rejects repeated catalog entries whether observed on both, one or neither side", () => {
  const absent = { scope: "store", id: "site" };
  for (const [left, right, repeated] of [
    [a, a, list[0]],
    [a, b, list[0]],
    [a, b, list[1]],
    [a, a, absent],
  ] as const) {
    const duplicate = file("repeat", [repeated, { scope: "store", id: "other" }, repeated]);
    compare([left, right, "--inventory", duplicate], 2);
  }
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

it.skipIf(process.env.REVIEWS_TEST_NATIVE_RATINGS !== "1")(
  "enforces the native and inventory limits without narrowing the original two-file command",
  () => {
    const path = join(dir, "boundary");
    const rows = Array.from({ length: 300_000 }, (_, i) =>
      JSON.stringify({ ...row, id: String(i) }),
    ).join(",");
    function run(engine: "node" | "rust", inventory: boolean, status: number) {
      const args = [path, path, ...(inventory ? ["--inventory", catalog] : [])];
      const rust = engine === "rust";
      const result = spawnSync(
        rust ? "tools/reviews-ratings/target/release/reviews-ratings" : process.execPath,
        rust ? args : ["scripts/reconcile-ratings.ts", ...args],
        { encoding: "utf8", timeout: 60_000 },
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(status);
      if (status === 2) {
        expect(result.stdout).toBe("");
        expect(result.stderr).not.toContain(dir);
      } else
        expect(JSON.parse(result.stdout)).toEqual({
          matched: true,
          subjects: rust ? 300_000 : 300_001,
          differences: [],
        });
    }
    writeFileSync(path, "[" + rows + "]");
    run("rust", false, 0);
    writeFileSync(path, "[" + rows + "," + JSON.stringify(group) + "]");
    run("rust", false, 2);
    run("node", false, 0);
    run("rust", true, 2);
    run("node", true, 2);
  },
  120_000,
);

it("never certifies a comparison when stdout cannot accept the report", () => {
  const fd = readOnlyOutput();
  try {
    const commands = [[process.execPath, "scripts/reconcile-ratings.ts"]];
    if (process.env.REVIEWS_TEST_NATIVE_RATINGS === "1")
      commands.push(["tools/reviews-ratings/target/release/reviews-ratings"]);
    for (const [tool, ...args] of commands) {
      const result = spawnSync(tool!, [...args, a, a], {
        stdio: ["ignore", fd, "pipe"],
        encoding: "utf8",
        timeout: 10000,
      });
      expect(result.status, tool + ": " + result.stderr).toBe(2);
      expect(result.stderr).not.toContain(dir);
    }
  } finally {
    closeSync(fd);
  }
});

it.skipIf(process.env.REVIEWS_TEST_NATIVE_RATINGS !== "1")(
  "bounds the inventory and total size and part count of disjoint exports",
  () => {
    const rows = Array.from({ length: 65 }, (_, i) => ({ ...row, id: String(i) }));
    const parts = rows.map((item, i) => file("part" + i, [item]));
    for (const count of [64, 65]) {
      const selected = rows.slice(0, count);
      const expectedCatalog = file(
        "expected",
        selected.map(({ scope, id }) => ({ scope, id })),
      );
      const pages = selected.map(({ scope, id }, i) => file("catalog" + i, [{ scope, id }]));
      const all = file("all", selected);
      compare(
        [
          all,
          all,
          "--inventory",
          pages[0]!,
          ...pages.slice(1).flatMap((page) => ["--inventory-part", page]),
        ],
        count === 64 ? 0 : 2,
      );
      const more = parts.slice(1, count).flatMap((path) => ["--candidate-part", path]);
      compare([all, parts[0]!, "--inventory", expectedCatalog, ...more], count === 64 ? 0 : 2);
    }
    const oversized = join(dir, "oversized");
    const inventory = Array.from({ length: 300_001 }, (_, i) =>
      JSON.stringify({ scope: "product", id: String(i) }),
    );
    writeFileSync(oversized, "[" + inventory.join(",") + "]");
    compare([a, a, "--inventory", oversized], 2);
    writeFileSync(oversized, "[" + inventory.slice(0, -1).join(",") + "]");
    compare(
      [a, a, "--inventory", oversized, "--inventory-part", file("last-subject", [list[1]])],
      2,
    );
    const paddedCatalog = join(dir, "padded-catalog");
    writeFileSync(paddedCatalog, JSON.stringify([list[0]]).padEnd(64 * 1024 * 1024, " "));
    compare(
      [a, a, "--inventory", paddedCatalog, "--inventory-part", file("extra-catalog", [list[1]])],
      2,
    );
    const large = join(dir, "padded");
    writeFileSync(large, JSON.stringify([row]).padEnd(64 * 1024 * 1024, " "));
    const single = file("single", [list[0]]);
    compare([a, large, "--inventory", single], 0);
    compare([a, large, "--inventory", catalog, "--candidate-part", b], 2);
    appendFileSync(large, " ");
    compare([a, large, "--inventory", single], 2);
  },
  120_000,
);

function approvedFiles() {
  const { path: all, sha256: allHash } = pinnedFile("complete", [row, group]);
  const receipt = {
    schema: "archway.reviews.rating-files.v1",
    vendor: "judgeme",
    account: "private-account",
    tenantId: "019b65a7-a1d9-74a1-b33d-aa81f04e4200",
    lifecycleGeneration: "4",
    store: "approved-store.example",
    host: "shopify",
    cutoffUnixMs: 1798300000000,
    inventory: catalogHash,
    source: [aHash, bHash],
    candidate: [allHash],
  };
  const { path: manifest, sha256: pin } = pinnedFile("approved", receipt);
  const args = [a, all, "--inventory", catalog, "--receipt", manifest, pin, "--source-part", b];
  return { manifest, pin, receipt, args, candidate: all };
}

it("checks every part count before opening any data file", () => {
  const { args, candidate, manifest, receipt } = approvedFiles();
  // Observe actual file opens in a separate CLI process. Keep tracing off its output streams.
  const observer = join(dir, "open-trace.cjs");
  writeFileSync(
    observer,
    `
    const fs = require("node:fs");
    const open = fs.openSync;
    const inputs = new Set(process.argv.slice(2));
    fs.openSync = (path, ...options) => {
      if (inputs.has(path)) fs.writeSync(3, path + "\\0");
      return open(path, ...options);
    };
    require("node:module").syncBuiltinESMExports();
  `,
  );
  function opened(inputs: string[], status: number) {
    const result = spawnSync(
      process.execPath,
      ["--require", observer, "scripts/reconcile-ratings.ts", ...inputs],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe", "pipe"], timeout: 10_000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(status);
    if (status === 2) expect(result.stdout).toBe("");
    return result.output[3]!.split("\0").filter(Boolean).toSorted();
  }
  expect(opened(args, 0)).toEqual([manifest, a, b, candidate, catalog].toSorted());
  for (const incomplete of [
    args.slice(0, -2),
    [...args, "--candidate-part", b],
    [...args, "--inventory-part", catalog],
  ]) {
    expect(opened(incomplete, 2)).toEqual([manifest]);
    compare(incomplete, 2);
  }
  // A second page can be missing from the command while its receipt is complete.
  const first = pinnedFile("catalog-first", [list[0]]);
  const last = pinnedFile("catalog-last", [list[1]]);
  const paged = pinnedFile("approved-paged", {
    ...receipt,
    schema: "archway.reviews.rating-files.v2",
    inventory: [first.sha256, last.sha256],
    source: receipt.candidate,
    candidate: [aHash, bHash],
  });
  const prefix = [candidate, a, "--inventory", first.path, "--receipt", paged.path, paged.sha256];
  const ratings = ["--candidate-part", b];
  const inventory = ["--inventory-part", last.path];
  compare([...prefix, ...ratings, ...inventory], 0);
  for (const included of [ratings, inventory]) {
    const missing = [...prefix, ...included];
    expect(opened(missing, 2)).toEqual([paged.path]);
    compare(missing, 2);
  }
  const excess = [a, candidate, "--inventory", catalog];
  for (let i = 0; i < 64; i++) excess.push("--candidate-part", b);
  expect(opened(excess, 2)).toEqual([]);
  compare(excess, 2);
});

it("binds ordered inventory pages independently from both observed partitions", () => {
  const { receipt, args } = approvedFiles();
  const { path: first, sha256: firstHash } = pinnedFile("catalog-a", [list[1]]);
  const { path: last, sha256: lastHash } = pinnedFile("catalog-b", [list[0]]);
  const schema = "archway.reviews.rating-files.v2";
  const inventory = [firstHash, lastHash];
  const { path: manifest, sha256: pin } = pinnedFile("approved-pages", {
    ...receipt,
    schema,
    inventory,
  });
  const inputs = [...args.with(3, first).with(5, manifest).with(6, pin), "--inventory-part", last];
  expect(compare(inputs, 0)).toEqual({
    matched: true,
    subjects: 2,
    differences: [],
    inventory: { subjects: 2, missingFromBoth: [], unexpected: [] },
    receiptSha256: pin,
  });
  const lastPart = inputs.length - 1;
  for (const changed of [
    inputs.slice(0, -2),
    inputs.with(3, last).with(lastPart, first),
    [...inputs, "--inventory-part", catalog],
    inputs.with(lastPart, catalog),
    [...args, "--inventory-part", last],
  ])
    compare(changed, 2);
  for (const bad of [
    { inventory },
    { schema },
    { schema, inventory: [] },
    { schema, inventory: [inventory[0], "bad"] },
  ]) {
    const replacement = writePinned(manifest, JSON.stringify({ ...receipt, ...bad }));
    compare(inputs.with(6, replacement.sha256), 2);
  }
});

it("preserves omissions and rejects duplicate subjects across inventory pages", () => {
  const missing = file("missing", [{ scope: "store", id: "closed" }]);
  const first = file("first", [list[0]]);
  const inputs = [a, a, "--inventory", first, "--inventory-part", missing];
  expect(compare(inputs, 1)).toEqual({
    matched: false,
    subjects: 1,
    differences: [],
    inventory: { subjects: 2, missingFromBoth: ["store/closed"], unexpected: [] },
  });
  for (const extra of [first, missing, file("empty", []), a])
    compare([...inputs, "--inventory-part", extra], 2);
});

it("binds the ordered files and inventory to the independently reviewed rating receipt", () => {
  const { pin, args, receipt, manifest } = approvedFiles();
  expect(compare(args, 0)).toEqual({
    matched: true,
    subjects: 2,
    differences: [],
    inventory: { subjects: 2, missingFromBoth: [], unexpected: [] },
    receiptSha256: pin,
  });
  for (const scope of [
    { vendor: "okendo", host: "commerce" },
    { vendor: "yotpo", host: "shopify" },
  ]) {
    const { sha256: replacement } = writePinned(
      manifest,
      JSON.stringify({ ...receipt, ...scope, candidate: [aHash] }),
    );
    const delta = compare(args.with(1, a).with(6, replacement), 1);
    expect(delta).toMatchObject({
      matched: false,
      receiptSha256: replacement,
      differences: [{ subject: "group/42", reason: "missing_in_candidate", byStar: null }],
    });
    expect(JSON.stringify(delta)).not.toContain(receipt.account);
  }
});

it("requires a new receipt and approval before reporting a changed candidate at the same path", () => {
  const { args, candidate, receipt, manifest } = approvedFiles();
  const changed = writePinned(
    candidate,
    JSON.stringify([{ ...row, stars: [0, 1, 1, 0, 0] }, group]),
  );
  compare(args, 2);
  const updated = writePinned(
    manifest,
    JSON.stringify({ ...receipt, candidate: [changed.sha256] }),
  );
  compare(args, 2);
  expect(compare(args.with(6, updated.sha256), 1)).toMatchObject({
    matched: false,
    receiptSha256: updated.sha256,
    differences: [{ subject: "product/42", reason: "rating_delta", byStar: [-1, 1, 0, 0, 0] }],
  });
});

it("rejects moved scope, reserialized counts, swapped parts and unapproved inventory", () => {
  const { manifest, receipt, args, pin } = approvedFiles();
  const alternate = join(dir, "same-values");
  writeFileSync(alternate, JSON.stringify([row], null, 2));
  for (const altered of [
    args.with(0, alternate),
    args.with(0, b).with(8, a),
    args.with(1, file("reverse", [group, row])),
    args.with(3, file("other-inventory", list.toReversed())),
    args.slice(0, 7),
    args.slice(0, 6),
    args.with(6, "bad"),
    [...args, "--candidate-part", b],
    [...args, "--receipt", manifest, pin],
  ])
    compare(altered, 2);
  for (const changed of [
    { account: "other" },
    { store: "second.example" },
    { lifecycleGeneration: "5" },
    { cutoffUnixMs: receipt.cutoffUnixMs + 1 },
  ]) {
    writeFileSync(manifest, JSON.stringify({ ...receipt, ...changed }));
    compare(args, 2);
  }
});

it("accepts only positive PostgreSQL bigint installation generations in newly pinned receipts", () => {
  const { manifest, receipt, args } = approvedFiles();
  for (const lifecycleGeneration of ["1", "9223372036854775807"]) {
    const pin = writePinned(manifest, JSON.stringify({ ...receipt, lifecycleGeneration }));
    expect(compare(args.with(6, pin.sha256), 0)).toMatchObject({
      matched: true,
      receiptSha256: pin.sha256,
    });
  }
  for (const lifecycleGeneration of ["0", "01", "9223372036854775808", "9999999999999999999"]) {
    const pin = writePinned(manifest, JSON.stringify({ ...receipt, lifecycleGeneration }));
    compare(args.with(6, pin.sha256), 2);
  }
});

it("requires a bounded complete rating receipt even with a matching approval digest", () => {
  const { manifest, receipt, args } = approvedFiles();
  for (const bad of [
    { vendor: "other" },
    { host: "staging" },
    { tenantId: "missing" },
    { account: "" },
    { store: "invalid store" },
    { schema: "old" },
    { cutoffUnixMs: 0 },
    { cutoffUnixMs: 1.25 },
    { source: receipt.source[0] },
    { candidate: [] },
    { extra: true },
    { inventory: null },
  ]) {
    const replacement = writePinned(manifest, JSON.stringify({ ...receipt, ...bad }));
    compare(args.with(6, replacement.sha256), 2);
  }
  const padded = writePinned(manifest, JSON.stringify(receipt).padEnd(16385, " "));
  compare(args.with(6, padded.sha256), 2);
});

it("retains every one-sided subject and detects duplicates after a match", () => {
  const candidateOnly = { ...row, id: "new" };
  const unchanged = { ...row, id: "kept" };
  const changed = { ...row, stars: [0, 1, 0, 1, 0] };
  const left = file("mixed-source", [unchanged, row, group]);
  const right = file("mixed-target", [candidateOnly, changed, unchanged]);
  const inventory = file("mixed-inventory", [...list, { scope: "product", id: "absent" }]);
  expect(compare([left, right, "--inventory", inventory], 1)).toEqual({
    matched: false,
    subjects: 4,
    differences: [
      { subject: "group/42", reason: "missing_in_candidate", byStar: null },
      { subject: "product/42", reason: "rating_delta", byStar: [-1, 1, -1, 1, 0] },
      { subject: "product/new", reason: "only_in_candidate", byStar: null },
    ],
    inventory: {
      subjects: 3,
      missingFromBoth: ["product/absent"],
      unexpected: ["product/kept", "product/new"],
    },
  });
  for (const twice of [unchanged, changed, candidateOnly]) {
    compare([left, right, "--inventory", inventory, "--candidate-part", file("again", [twice])], 2);
  }
});

it("accepts escaped keys and exact JSON numbers but requires objects and complete buckets", () => {
  const escaped = join(dir, "escaped");
  writeFileSync(
    escaped,
    String.raw`[{"id":"4\u0032","stars":[1e0,-0,1.0,0,0],"sc\u006fpe":"product"}]`,
  );
  compare([a, escaped], 0);
  for (const fields of [
    [row.scope, row.id],
    { ...list[0], stars: null },
    { ...list[0], stars: [] },
    { ...list[0], unexpected: true },
  ])
    compare([a, a, "--inventory", file("bad-catalog", [fields])], 2);
  for (const stars of [null, false, {}, [1, 0, 1, 0], [1, 0, 1, 0, 0, 0], [1, false, 1, 0, 0]])
    compare([a, file("bad-counts", [{ ...row, stars }])], 2);
});

it("rejects ambiguous receipt fields even if the approved bytes include both values", () => {
  const { manifest, receipt, args } = approvedFiles();
  for (const field of [
    '"account":"different"',
    String.raw`"acc\u006funt":"different"`,
    '"source":[]',
    '"host":"commerce"',
  ]) {
    const duplicate = writePinned(manifest, "{" + field + "," + JSON.stringify(receipt).slice(1));
    compare(args.with(6, duplicate.sha256), 2);
  }
  const array = writePinned(manifest, JSON.stringify(Object.values(receipt)));
  compare(args.with(6, array.sha256), 2);
  const valid = { ...receipt, account: "merchant:42", store: "store:demo" };
  const formatted = writePinned(manifest, JSON.stringify(valid, null, 2));
  compare(args.with(6, formatted.sha256), 0);
});

it("rejects ambiguous fields inside the approved pages even when the final value matches", () => {
  const { manifest, receipt, args } = approvedFiles();
  const pages = {
    source: pinnedFile("repeat-source", [group]),
    candidate: pinnedFile("repeat-candidate", [row, group]),
    inventory: pinnedFile("repeat-inventory", list),
  };
  const inputs = args
    .with(8, pages.source.path)
    .with(1, pages.candidate.path)
    .with(3, pages.inventory.path);
  function check(status: number, { source, candidate, inventory } = pages) {
    const { sha256 } = writePinned(
      manifest,
      JSON.stringify({
        ...receipt,
        source: [aHash, source.sha256],
        candidate: [candidate.sha256],
        inventory: inventory.sha256,
      }),
    );
    compare(inputs.with(6, sha256), status);
  }
  check(0);
  for (const [key, rows, shadow] of [
    ["source", [group], '"stars":[0,0,0,0,9]'],
    ["candidate", [row, group], String.raw`"\u0069d":"other"`],
    ["inventory", list, '"scope":"store"'],
    ["inventory", list, '"id":"42"'],
  ] as const) {
    const original = JSON.stringify(rows);
    const { path } = pages[key];
    const altered = writePinned(path, original.replace("{", "{" + shadow + ","));
    check(2, { ...pages, [key]: altered });
    writeFileSync(path, original);
  }
  check(0);
});

it("requires integer buckets before rounding, including in approved receipts", () => {
  const candidate = join(dir, "precise");
  const write = (first: string, second: string) =>
    writeFileSync(candidate, `[{"scope":"product","id":"42","stars":[${first},${second},1,0,0]}]`);
  for (const [first, second] of [
    ["1.00000000000000001", "0"],
    ["1", "-1e-400"],
    ["1", "1e-400"],
    ["9007199254740990.1", "0"],
    ["100000000000000001e-17", "0"],
  ] as const) {
    write(first, second);
    compare([candidate, candidate], 2);
  }
  for (const value of ["1.00000", "1e+0", "1000000000000000000e-18", "0.0100E2"]) {
    write(value, "-0.0e-900");
    compare([a, candidate], 0);
  }
  const { receipt, manifest, args } = approvedFiles();
  const raw = JSON.stringify(receipt);
  for (const [stamp, status] of [
    ["1798300000000.00001", 2],
    ["17983000000000e-1", 0],
  ] as const) {
    const replacement = writePinned(manifest, raw.replace(String(receipt.cutoffUnixMs), stamp));
    compare(args.with(6, replacement.sha256), status);
  }
});

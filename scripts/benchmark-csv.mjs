import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { cpus, loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepare, work } from "./benchmark-csv-wasm.mjs";

const [, , baselineRoot, size = "20000", samples = "9"] = process.argv;
const rows = Number(size),
  rounds = Number(samples);
assert.ok(
  baselineRoot &&
    Number.isSafeInteger(rows) &&
    rows > 0 &&
    rows <= 100001 &&
    Number.isSafeInteger(rounds) &&
    rounds >= 1,
  "Usage: node scripts/benchmark-csv.mjs BASELINE_CHECKOUT [ROWS] [ROUNDS]",
);
const digest = (data) => createHash("sha256").update(data).digest("hex");
const source = fileURLToPath(new URL("./benchmark-csv.rs", import.meta.url));
const wasmPath = join(mkdtempSync(join(tmpdir(), "reviews-csv-")), "csv.wasm");
execFileSync("rustc", [
  "--edition=2024",
  "--crate-type=cdylib",
  "--target=wasm32-unknown-unknown",
  "-O",
  "-C",
  "panic=abort",
  "-C",
  "strip=symbols",
  source,
  "-o",
  wasmPath,
]);
const bytes = readFileSync(wasmPath);
await prepare(bytes);
const parsers = {
  baseline: pathToFileURL(resolve(baselineRoot, "src/domain/streaming-import.ts")),
  typescript: new URL("../src/domain/streaming-import.ts", import.meta.url),
  wasm: new URL("./benchmark-csv-wasm.mjs", import.meta.url),
};
const studio = new URL("../apps/admin/src/studio/views/importing/file-check.ts", import.meta.url);
console.info(
  JSON.stringify({
    machine: cpus()[0].model,
    cores: cpus().length,
    load: loadavg(),
    node: process.version,
    rustc: execFileSync("rustc", ["--version"], { encoding: "utf8" }).trim(),
    wasm: digest(bytes),
    source: digest(readFileSync(source)),
    studio: digest(readFileSync(studio)),
    parsers: Object.fromEntries(
      Object.entries(parsers).map(([name, url]) => [name, digest(readFileSync(url))]),
    ),
    rows,
    rounds,
  }),
);

// Keep the file check, vendor mappings and yields identical. Swap only its parser.
async function caller(name) {
  const url = new URL(studio);
  url.searchParams.set("parser", name);
  let redirected = 0;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === url.href && specifier.endsWith("/domain/streaming-import.ts")) {
        redirected++;
        return next(parsers[name].href, context);
      }
      return next(specifier, context);
    },
  });
  try {
    const { checkFile } = await import(url.href);
    assert.equal(redirected, 1);
    return checkFile;
  } finally {
    hooks.deregister();
  }
}
const names = Object.keys(parsers);
const checks = {};
for (const name of names) checks[name] = await caller(name);
const invalid = [
  ['a,A\n"unfinished', "csv_duplicate_columns"],
  ['a,b\n1\n"closed"x', "csv_column_count"],
  ["a,b\n1", "csv_column_count"],
  ["a,A\n1,2", "csv_duplicate_columns"],
  ['a\n"unterminated', "csv_invalid_quotes"],
  ['a\n"closed"x', "csv_invalid_quotes"],
  [",".repeat(256), "csv_too_many_columns"],
  ["h\n" + "🍵".repeat(32769), "csv_field_too_large"],
  [
    Array(9)
      .fill("x".repeat(128 * 1024))
      .join(","),
    "csv_row_too_large",
  ],
  ["h\n" + ("x".repeat(128 * 1024) + "\n").repeat(160), "csv_total_too_large"],
];
for (const check of Object.values(checks)) {
  for (const [text, reason] of invalid) {
    await assert.rejects(check("okendo", text, new AbortController().signal), {
      code: "invalid_content",
      detail: { reason },
    });
  }
}
for (const url of Object.values(parsers)) {
  const { streamCsvRecords } = await import(url.href);
  for (const length of [3, 16_378, 16_384]) {
    const value = "a".repeat(length);
    const emitted = [];
    await assert.rejects(
      async () => {
        for await (const row of streamCsvRecords(["a\n" + value + '\n"unfinished'], {
          strictColumns: true,
          maxTotalBytes: 20 * 1024 * 1024,
        }))
          emitted.push(row.record);
      },
      { code: "invalid_content", detail: { reason: "csv_invalid_quotes" } },
    );
    assert.deepEqual(emitted, [{ a: value }]);
  }
}
console.info(JSON.stringify({ rejectionsPerEngine: invalid.length, partialRowsPerEngine: 3 }));
const vendorHeaders = {
  yotpo:
    "Review ID,Product ID,Review Score,Review Content,Review Creation Date,Reviewer Display Name,Review Status,Comment Content,Comment Public,Gifted",
  judgeme:
    "id,product_id,rating,body,review_date,reviewer_name,curated,reply,reply_is_public,gifted",
  okendo: "reviewId,productId,rating,body,dateCreated,name,status,reply,replyIsPublic,gifted",
};
function fixture(header) {
  const lines = ["\uFEFF" + header];
  for (let i = 0; i < rows; i++) {
    const body =
      i % 23 === 0
        ? ""
        : i % 4 === 0
          ? '"Très bien, 茶 🍵.\r\nThe ""red"" one."'
          : "The lid still fits after " + i + " washes.";
    const reply = i % 7 === 0;
    lines.push(
      [
        i + 1,
        (i % 109) + 1,
        (i % 5) + 1,
        body,
        "2026-12-18",
        "Mia",
        i % 11 ? "approved" : "hidden",
        reply ? "Thank you" : "",
        reply ? String(i % 2 === 0) : "",
        i % 13 ? "" : "yes",
      ].join(","),
    );
  }
  return lines.join("\r\n");
}
async function contents(name, text) {
  const { streamCsvRecords } = await import(parsers[name].href);
  const hash = createHash("sha256");
  let seen = 0;
  for await (const { headers, rowIndex, record } of streamCsvRecords([text], {
    strictColumns: true,
    maxTotalBytes: 20 * 1024 * 1024,
  })) {
    assert.equal(rowIndex, seen++);
    if (!rowIndex) hash.update(JSON.stringify(headers));
    hash.update(JSON.stringify(record) + "\n");
  }
  assert.equal(seen, rows);
  return hash.digest("hex");
}

for (const [vendor, header] of Object.entries(vendorHeaders)) {
  const text = fixture(header);
  const expected = await checks.baseline(vendor, text, new AbortController().signal);
  assert.equal(expected.total, rows);
  assert.equal(expected.published + expected.held, rows);
  const records = await contents("baseline", text);
  for (const other of ["typescript", "wasm"]) assert.equal(await contents(other, text), records);
  console.info(
    JSON.stringify({
      vendor,
      bytes: Buffer.byteLength(text),
      fixture: digest(text),
      records,
      expected,
    }),
  );
  for (let round = -2; round < rounds; round++) {
    for (let j = 0; j < names.length; j++) {
      const name = names[(round + names.length + j) % names.length];
      const signal = new AbortController().signal;
      const before = { ...work };
      const cpu = process.cpuUsage();
      const start = performance.now();
      const actual = await checks[name](vendor, text, signal);
      const elapsedMs = performance.now() - start;
      const { user, system } = process.cpuUsage(cpu);
      assert.deepEqual(actual, expected);
      assert.equal(work.units - before.units, name === "wasm" ? text.length : 0);
      assert.equal(work.rows - before.rows, name === "wasm" ? rows : 0);
      console.info(
        JSON.stringify({
          vendor,
          name,
          round,
          elapsedMs,
          cpuMs: (user + system) / 1000,
          processPeakKiB: process.resourceUsage().maxRSS,
          wasmCalls: work.blocks - before.blocks,
          rows: actual.total,
        }),
      );
    }
  }
}

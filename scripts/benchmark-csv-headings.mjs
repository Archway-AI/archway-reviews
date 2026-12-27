import assert from "node:assert/strict";
import { cpus, loadavg } from "node:os";
import { checkFile } from "../apps/admin/src/studio/views/importing/file-check.ts";

const rows = Number(process.argv[2] ?? 20_000);
const rounds = Number(process.argv[3] ?? 5);
assert(Number.isSafeInteger(rows) && rows >= 10 && rows <= 100_001);
assert(Number.isSafeInteger(rounds) && rounds >= 5 && rounds <= 100);
const native = {
  yotpo: "Review ID,Product ID,Review Score,Review Content,Review Status,Review Creation Date",
  judgeme: "id,product_id,rating,body,status,review_date",
  okendo: "reviewId,productId,rating,body,status,dateCreated",
};
const spanish =
  "ID de la reseña,ID del producto,Puntuación de la reseña,Contenido de la reseña,Estado de la reseña,Fecha de la reseña";
const data = Array.from(
  { length: rows },
  (_, i) =>
    `\r\nr${i},42,${(i % 5) + 1},"Talla,\nnormal",${i % 7 ? "published" : "oculta"},2026-01-02`,
).join("");
const signal = new AbortController().signal;
console.log(
  JSON.stringify({ node: process.version, cpu: cpus()[0].model, load: loadavg(), rows, rounds }),
);
for (const [vendor, header] of Object.entries(native)) {
  const files = { native: header + data, spanish: spanish + data };
  const expected = await checkFile(vendor, files.native, signal);
  assert.equal(expected.product, rows);
  assert.equal(expected.published, rows - Math.ceil(rows / 7));
  assert.equal(expected.issues.visibility.count, Math.ceil(rows / 7));
  assert.deepEqual(await checkFile(vendor, files.spanish, signal), expected);
  for (let round = 0; round < rounds; round++) {
    for (const format of round % 2 ? ["spanish", "native"] : ["native", "spanish"]) {
      const start = process.cpuUsage();
      const from = performance.now();
      const report = await checkFile(vendor, files[format], signal);
      const ms = performance.now() - from;
      const { user, system } = process.cpuUsage(start);
      assert.deepEqual(report, expected);
      console.log(
        JSON.stringify({
          vendor,
          round,
          format,
          ms,
          cpuMs: (user + system) / 1000,
          peakRssKiB: process.resourceUsage().maxRSS,
          rowsPerSecond: (rows * 1000) / ms,
          bytes: Buffer.byteLength(files[format]),
          published: report.published,
          held: report.held,
        }),
      );
    }
  }
}

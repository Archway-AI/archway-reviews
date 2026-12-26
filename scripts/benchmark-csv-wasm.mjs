// Benchmark only. One complete Studio string per call and no concurrent consumers.
import { ReviewError } from "../src/domain/errors.ts";
import { csvColumn } from "../src/domain/csv-vendors.ts";

const BLOCK = 16_384;
let wasm;
const reasons = [
  "csv_total_too_large",
  "csv_row_too_large",
  "csv_invalid_quotes",
  "csv_too_many_columns",
  "csv_field_too_large",
];

export const work = { blocks: 0, units: 0, rows: 0 };

export async function prepare(bytes) {
  wasm = (await WebAssembly.instantiate(bytes)).instance.exports;
}

function* delimiters(text) {
  const input = new Uint16Array(wasm.memory.buffer, wasm.input(), BLOCK);
  const offsets = new Uint16Array(wasm.memory.buffer, wasm.offsets(), BLOCK);
  for (let start = 0; start < text.length; start += BLOCK) {
    const length = Math.min(BLOCK, text.length - start);
    for (let i = 0; i < length; i++) input[i] = text.charCodeAt(start + i);
    const result = wasm.scan(length, start === 0, start + length === text.length);
    const count = result < 0 ? wasm.emitted() : result;
    work.blocks++;
    if (result >= 0) work.units += length;
    for (let j = 0; j < count; j++) yield start + offsets[j];
    if (result < 0) throw new ReviewError("invalid_content", { reason: reasons[-result - 1] });
  }
  yield text.length;
}

export async function* streamCsvRecords(chunks, { strictColumns, maxTotalBytes }) {
  if (
    !strictColumns ||
    maxTotalBytes !== 20 * 1024 * 1024 ||
    !Array.isArray(chunks) ||
    chunks.length !== 1 ||
    typeof chunks[0] !== "string"
  )
    throw Error("Expected one prevalidated fixture string");
  const text = chunks[0].toWellFormed();
  let start = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let cells = [];
  let headers;
  let template;
  let rowIndex = 0;
  for (const end of delimiters(text)) {
    if (end < start) continue;
    let field = text.slice(start, end);
    if (field.startsWith('"')) field = field.slice(1, -1).replaceAll('""', '"');
    cells.push(field.trim());
    start = end + 1;
    if (text[end] === ",") continue;
    if (text[end] === "\r" && text[start] === "\n") start++;
    const values = cells;
    cells = [];
    if (!values.some(Boolean)) continue;
    if (!headers) {
      headers = Object.freeze(values.map(csvColumn));
      if (new Set(headers).size !== headers.length)
        throw new ReviewError("invalid_content", { reason: "csv_duplicate_columns" });
      template = Object.fromEntries(headers.map((name) => [name, ""]));
      continue;
    }
    if (values.length !== headers.length)
      throw new ReviewError("invalid_content", { reason: "csv_column_count" });
    const record = { ...template };
    for (let i = 0; i < headers.length; i++) record[headers[i]] = values[i];
    work.rows++;
    yield { headers, rowIndex: rowIndex++, record };
  }
}

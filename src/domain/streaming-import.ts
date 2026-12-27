import { ReviewError } from "./errors.ts";
import { csvColumn, type ImportSource } from "./csv-vendors.ts";
import { importColumns } from "./csv-headings.ts";

const MAX_CSV_COLUMNS = 256;
const MAX_CSV_FIELD_BYTES = 128 * 1024;
const MAX_CSV_ROW_BYTES = 1024 * 1024;
const DEFAULT_CSV_TOTAL_BYTES = 16 * 1024 * 1024;
const DECODE_SLICE_SIZE = 16 * 1024;

export interface StreamingCsvOptions {
  readonly source?: ImportSource;
  /** Studio can report ambiguous data before import without changing legacy parsing. */
  readonly strictColumns?: boolean;
  readonly maxColumns?: number;
  readonly maxFieldBytes?: number;
  readonly maxRowBytes?: number;
  readonly maxTotalBytes?: number;
}

export interface CsvRecord {
  /** Normalized source names, before any vendor-specific aliases in record. */
  readonly headers: readonly string[];
  /** Zero-based among nonblank data rows. */
  readonly rowIndex: number;
  readonly record: Record<string, string>;
}

type CsvChunks = AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>;
type FieldState = "unquoted" | "quoted" | "after_quote";

function invalidCsv(reason: string): ReviewError {
  return new ReviewError("invalid_content", { reason });
}

function csvLimit(value: number | undefined, ceiling: number, name: string, minimum = 1): number {
  const limit = value ?? ceiling;
  if (!Number.isSafeInteger(limit) || limit < minimum || limit > ceiling) {
    throw new RangeError(`Invalid ${name}`);
  }
  return limit;
}

async function* csvByteSlices(chunks: CsvChunks): AsyncGenerator<Uint8Array> {
  const encoder = new TextEncoder();
  let highSurrogate = "";
  for await (const chunk of chunks) {
    if (chunk.length === 0) continue;
    if (typeof chunk === "string") {
      for (let offset = 0; offset < chunk.length; offset += DECODE_SLICE_SIZE) {
        const text = highSurrogate + chunk.slice(offset, offset + DECODE_SLICE_SIZE);
        const last = text.charCodeAt(text.length - 1);
        highSurrogate = last >= 0xd800 && last <= 0xdbff ? text.slice(-1) : "";
        const complete = highSurrogate ? text.slice(0, -1) : text;
        if (complete) yield encoder.encode(complete);
      }
    } else {
      if (highSurrogate) {
        yield encoder.encode(highSurrogate);
        highSurrogate = "";
      }
      for (let offset = 0; offset < chunk.length; offset += DECODE_SLICE_SIZE) {
        yield chunk.subarray(offset, offset + DECODE_SLICE_SIZE);
      }
    }
  }
  if (highSurrogate) yield encoder.encode(highSurrogate);
}

/** Snapshot a one-shot upload for two identical parser passes. Keep the original BOM. */
export async function replayableCsv(chunks: CsvChunks): Promise<string> {
  if (Array.isArray(chunks) && chunks.length === 1 && typeof chunks[0] === "string") {
    const text = chunks[0];
    if (
      text.length > DEFAULT_CSV_TOTAL_BYTES ||
      (text.length * 3 > DEFAULT_CSV_TOTAL_BYTES &&
        new TextEncoder().encode(text).byteLength > DEFAULT_CSV_TOTAL_BYTES)
    )
      throw invalidCsv("csv_total_too_large");
    return text;
  }
  let data = new Uint8Array(DECODE_SLICE_SIZE);
  let size = 0;
  for await (const bytes of csvByteSlices(chunks)) {
    const required = size + bytes.length;
    if (required > DEFAULT_CSV_TOTAL_BYTES) throw invalidCsv("csv_total_too_large");
    if (required > data.length) {
      const next = new Uint8Array(
        Math.min(DEFAULT_CSV_TOTAL_BYTES, Math.max(required, data.length * 2)),
      );
      next.set(data);
      data = next;
    }
    data.set(bytes, size);
    size = required;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      data.subarray(0, size),
    );
  } catch {
    throw invalidCsv("csv_invalid_utf8");
  }
}

async function* decodeCsv(chunks: CsvChunks, maxTotalBytes: number): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let totalBytes = 0;

  function decode(bytes?: Uint8Array): string {
    try {
      return decoder.decode(bytes, { stream: bytes !== undefined });
    } catch {
      throw invalidCsv("csv_invalid_utf8");
    }
  }

  for await (const bytes of csvByteSlices(chunks)) {
    totalBytes += bytes.byteLength;
    if (totalBytes > maxTotalBytes) throw invalidCsv("csv_total_too_large");
    const text = decode(bytes);
    if (text) yield text;
  }
  const trailing = decode();
  if (trailing) yield trailing;
}

/**
 * Parses CSV incrementally. Header and cell normalization match the importers' csvRecords.
 * Field bytes count the decoded value before trimming. Row bytes include CSV syntax and embedded
 * line breaks. The initial BOM and record separators count only toward the total byte limit.
 */
export async function* streamCsvRecords(
  chunks: CsvChunks,
  options: StreamingCsvOptions = {},
): AsyncGenerator<CsvRecord> {
  const maxColumns = csvLimit(options.maxColumns, MAX_CSV_COLUMNS, "maxColumns");
  const maxFieldBytes = csvLimit(options.maxFieldBytes, MAX_CSV_FIELD_BYTES, "maxFieldBytes");
  const maxRowBytes = csvLimit(options.maxRowBytes, MAX_CSV_ROW_BYTES, "maxRowBytes");
  const maxTotalBytes = csvLimit(
    options.maxTotalBytes ?? DEFAULT_CSV_TOTAL_BYTES,
    Number.MAX_SAFE_INTEGER,
    "maxTotalBytes",
    0,
  );

  let headers: readonly string[] | undefined;
  let columns: readonly string[] = [];
  let strictRows = false;
  let template: Record<string, string> = {};
  let rowIndex = 0;
  let cells: string[] = [];
  let field = "";
  let fieldBytes = 0;
  let rowBytes = 0;
  let state: FieldState = "unquoted";
  let skipLineFeed = false;

  function finishField(): void {
    cells.push(field.trim());
    field = "";
    fieldBytes = 0;
    state = "unquoted";
  }

  function finishRow(): CsvRecord | undefined {
    if (state === "quoted") throw invalidCsv("csv_invalid_quotes");
    finishField();
    const values = cells;
    cells = [];
    rowBytes = 0;
    if (!values.some((value) => value !== "")) return;
    if (!headers) {
      headers = Object.freeze(values.map(csvColumn));
      ({ columns, strictRows } = importColumns(headers, options.source, options.strictColumns));
      // Install own data properties once, including names like __proto__.
      template = Object.fromEntries(columns.map((name) => [name, ""]));
      return;
    }
    if (strictRows && values.length !== headers.length) {
      throw invalidCsv("csv_column_count");
    }
    const record = { ...template };
    for (let i = 0; i < columns.length; i++) record[columns[i]!] = values[i] ?? "";
    return { headers, rowIndex: rowIndex++, record };
  }

  function countFieldBytes(byteCount: number): void {
    fieldBytes += byteCount;
    if (fieldBytes > maxFieldBytes) throw invalidCsv("csv_field_too_large");
  }

  function* read(text: string): Generator<CsvRecord> {
    let index = 0;
    let segmentStart = 0;
    while (index < text.length) {
      const start = index;
      const char = text[index]!;
      const code = text.codePointAt(index)!;
      index += code <= 0xffff ? 1 : 2;
      if (skipLineFeed) {
        skipLineFeed = false;
        if (char === "\n") {
          segmentStart = index;
          continue;
        }
      }

      const rowEnd = state !== "quoted" && (char === "\r" || char === "\n");
      const byteCount = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
      if (!rowEnd) rowBytes += byteCount;
      if (rowBytes > maxRowBytes) throw invalidCsv("csv_row_too_large");

      if (char !== '"' && (state === "quoted" || (char !== "," && !rowEnd))) {
        if (state === "after_quote") throw invalidCsv("csv_invalid_quotes");
        countFieldBytes(byteCount);
        continue;
      }

      field += text.slice(segmentStart, start);
      segmentStart = index;
      if (rowEnd) {
        skipLineFeed = char === "\r";
        const row = finishRow();
        if (row) yield row;
        continue;
      }
      if (char === ",") {
        if (cells.length + 1 >= maxColumns) throw invalidCsv("csv_too_many_columns");
        finishField();
        continue;
      }
      if (state === "quoted") {
        state = "after_quote";
        continue;
      }
      if (state === "after_quote") {
        countFieldBytes(1);
        field += '"';
      } else if (fieldBytes > 0) {
        throw invalidCsv("csv_invalid_quotes");
      }
      state = "quoted";
    }
    field += text.slice(segmentStart);
  }

  for await (const text of decodeCsv(chunks, maxTotalBytes)) {
    for (const row of read(text)) yield row;
  }
  const last = finishRow();
  if (last) yield last;
}

export async function* streamCsvRecordBatches(
  chunks: CsvChunks,
  batchSize: number,
  options?: StreamingCsvOptions,
): AsyncGenerator<CsvRecord[]> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new RangeError("Invalid batchSize");

  let batch: CsvRecord[] = [];
  for await (const row of streamCsvRecords(chunks, options)) {
    batch.push(row);
    if (batch.length === batchSize) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length > 0) yield batch;
}

/** Groups rows into batches closed at `batchSize` rows or once `sizeOf` totals `maxBatchBytes`. */
export async function* batchByCountAndBytes<T>(
  rows: AsyncIterable<T>,
  batchSize: number,
  maxBatchBytes: number,
  sizeOf: (row: T) => number,
): AsyncGenerator<T[]> {
  let batch: T[] = [];
  let bytes = 0;
  for await (const row of rows) {
    batch.push(row);
    bytes += sizeOf(row);
    if (batch.length >= batchSize || bytes >= maxBatchBytes) {
      yield batch;
      batch = [];
      bytes = 0;
    }
  }
  if (batch.length > 0) yield batch;
}

import { createHmac } from "node:crypto";
import { queryObjects } from "node:v8";
import { describe, expect, it } from "vitest";
import { ReviewError } from "../../src/domain/errors.ts";
import { csvRecords } from "../../src/domain/import-key.ts";
import {
  batchByCountAndBytes,
  replayableCsv,
  streamCsvRecordBatches,
  streamCsvRecords,
  type StreamingCsvOptions,
} from "../../src/domain/streaming-import.ts";
import {
  MAX_VIDEO_DURATION_MS,
  muxMp4Url,
  parseCloudflareStreamDownloads,
  parseCloudflareStreamWebhook,
  parseMuxAssetMp4,
  parseMuxWebhook,
  signCloudflareStreamWebhook,
  signMuxWebhook,
  validateCloudflareStreamConfig,
  validateMuxConfig,
  verifyCloudflareStreamWebhookSignature,
  verifyMuxWebhookSignature,
} from "../../src/domain/video-processing.ts";

const now = 1_766_000_000;
const signingKey = "test-webhook-key";
const rawBody = Buffer.from(' {"title":"Crème brûlée 🥄"}\n', "utf8");

describe.each([
  {
    provider: "Cloudflare Stream",
    sign: signCloudflareStreamWebhook,
    verify: verifyCloudflareStreamWebhookSignature,
    timestampKey: "time",
    digestKey: "sig1",
  },
  {
    provider: "Mux",
    sign: signMuxWebhook,
    verify: verifyMuxWebhookSignature,
    timestampKey: "t",
    digestKey: "v1",
  },
])("$provider signature", ({ sign, verify, timestampKey, digestKey }) => {
  it("authenticates the original bytes within 300 seconds in either direction", () => {
    const digest = createHmac("sha256", signingKey).update(`${now}.`).update(rawBody).digest("hex");
    const signature = `${timestampKey}=${now},${digestKey}=${digest}`;
    expect(sign(rawBody, signingKey, now)).toBe(signature);
    expect(verify(rawBody, signature, signingKey, now)).toBe(true);
    expect(verify(rawBody, signature, signingKey, now - 300)).toBe(true);
    expect(verify(rawBody, signature, signingKey, now + 300)).toBe(true);
    expect(verify(rawBody, signature, signingKey, now - 301)).toBe(false);
    expect(verify(rawBody, signature, signingKey, now + 301)).toBe(false);
  });

  it("rejects changed bodies, bad digests, and malformed or ambiguous headers", () => {
    const signed = sign(rawBody, signingKey, now);
    expect(verify(rawBody.subarray(1), signed, signingKey, now)).toBe(false);
    const changed = signed.slice(0, -1) + (signed.endsWith("0") ? "1" : "0");
    expect(verify(rawBody, changed, signingKey, now)).toBe(false);
    for (const invalid of [
      null,
      `${signed},${timestampKey}=${now}`,
      `${timestampKey}=${now},${digestKey}=${"g".repeat(64)}`,
      `${timestampKey}=${now}e0,${digestKey}=${"0".repeat(64)}`,
      `${timestampKey}=${now},${digestKey}=aa`,
      `${digestKey}=${"0".repeat(64)}`,
    ]) {
      expect(verify(rawBody, invalid, signingKey, now)).toBe(false);
    }
  });
});

const streamReady = {
  uid: "asset_cf",
  readyToStream: true,
  status: { state: "ready" },
  playback: { hls: "https://watch.example.com/video/manifest.m3u8" },
  thumbnail: "https://images.example.com/video/thumbnail.jpg",
  duration: 6.125,
};

const muxAsset = (files: unknown[]) => ({
  id: "asset_mux",
  playback_ids: [{ id: "pb", policy: "public" }],
  static_renditions: { files },
});

describe("video webhooks and config", () => {
  it("normalizes Cloudflare Stream ready, processing, and failed callbacks", () => {
    expect(parseCloudflareStreamWebhook(streamReady)).toEqual({
      provider: "cloudflare_stream",
      externalAssetId: "asset_cf",
      status: "ready",
      playbackUrl: streamReady.playback.hls,
      posterUrl: streamReady.thumbnail,
      durationMs: 6125,
      mp4Url: null,
      errorCode: null,
    });
    expect(
      parseCloudflareStreamWebhook({
        uid: "asset_cf",
        status: { state: "inprogress" },
        readyToStream: false,
      }),
    ).toMatchObject({ status: "processing", playbackUrl: null, durationMs: null });
    expect(
      parseCloudflareStreamWebhook({
        uid: "asset_cf",
        status: { state: "error", errorReasonCode: "ERR_MALFORMED_VIDEO" },
      }),
    ).toMatchObject({ status: "failed", errorCode: "ERR_MALFORMED_VIDEO" });
  });

  it("normalizes Mux calls using the public playback ID and bounds duration", () => {
    const muxReady = {
      type: "video.asset.ready",
      data: {
        id: "asset_mux",
        duration: MAX_VIDEO_DURATION_MS / 1000,
        playback_ids: [
          { id: "signed_id", policy: "signed" },
          { id: "playback_id", policy: "public" },
        ],
      },
    };
    expect(parseMuxWebhook(muxReady)).toEqual({
      provider: "mux",
      externalAssetId: "asset_mux",
      status: "ready",
      playbackUrl: "https://stream.mux.com/playback_id.m3u8",
      posterUrl: "https://image.mux.com/playback_id/thumbnail.jpg",
      durationMs: MAX_VIDEO_DURATION_MS,
      mp4Url: null,
      errorCode: null,
    });
    expect(
      parseMuxWebhook({ ...muxReady, data: { ...muxReady.data, duration: 600.001 } }),
    ).toMatchObject({
      status: "failed",
      playbackUrl: null,
      posterUrl: null,
      errorCode: "duration_out_of_range",
      durationMs: null,
    });
    expect(
      parseMuxWebhook({ type: "video.asset.created", data: { id: "asset_mux" } }),
    ).toMatchObject({ status: "processing" });
    expect(
      parseMuxWebhook({
        type: "video.asset.errored",
        data: { id: "asset_mux", errors: { type: "invalid_input" } },
      }),
    ).toMatchObject({ status: "failed", errorCode: "invalid_input" });
    expect(
      parseMuxWebhook({
        ...muxReady,
        data: { ...muxReady.data, playback_ids: [{ id: "../../private", policy: "public" }] },
      }),
    ).toBeNull();
    expect(parseMuxWebhook({ type: "video.upload.created", data: { id: "upload" } })).toBeNull();
  });

  it("reads the progressive MP4 Cloudflare Stream and Mux report", () => {
    const download = "https://customer-abc.cloudflarestream.com/asset_cf/downloads/default.mp4";
    expect(
      parseCloudflareStreamWebhook({
        ...streamReady,
        downloads: { default: { status: "ready", url: download } },
      }),
    ).toMatchObject({ status: "ready", mp4Url: download });
    expect(
      parseCloudflareStreamWebhook({
        ...streamReady,
        downloads: { default: { status: "inprogress", url: download } },
      }),
    ).toMatchObject({ status: "ready", mp4Url: null });
    expect(
      parseCloudflareStreamWebhook({
        ...streamReady,
        downloads: { default: { status: "ready", url: "https://10.0.0.1/x.mp4" } },
      }),
    ).toMatchObject({ mp4Url: null });

    expect(parseCloudflareStreamDownloads({})).toEqual({ status: "missing" });
    expect(parseCloudflareStreamDownloads({ default: { status: "inprogress" } })).toEqual({
      status: "preparing",
    });
    expect(parseCloudflareStreamDownloads({ default: { status: "error" } })).toEqual({
      status: "failed",
    });
    expect(parseCloudflareStreamDownloads({ default: { status: "ready", url: download } })).toEqual(
      { status: "ready", url: download },
    );

    expect(parseMuxAssetMp4(muxAsset([]))).toEqual({ status: "missing" });
    expect(
      parseMuxAssetMp4(muxAsset([{ name: "highest.mp4", ext: "mp4", status: "preparing" }])),
    ).toEqual({ status: "preparing" });
    expect(
      parseMuxAssetMp4(
        muxAsset([
          { name: "audio.m4a", ext: "m4a", status: "ready" },
          { name: "720p.mp4", ext: "mp4", status: "ready" },
          { name: "highest.mp4", ext: "mp4", status: "ready" },
        ]),
      ),
    ).toEqual({ status: "ready", url: "https://stream.mux.com/pb/highest.mp4" });
    expect(
      parseMuxAssetMp4(muxAsset([{ name: "highest.mp4", ext: "mp4", status: "errored" }])),
    ).toEqual({ status: "failed" });
    // Legacy mp4_support: files carry no status of their own.
    expect(
      parseMuxAssetMp4({
        ...muxAsset([{ name: "high.mp4", ext: "mp4" }]),
        static_renditions: { status: "ready", files: [{ name: "high.mp4", ext: "mp4" }] },
      }),
    ).toEqual({ status: "ready", url: "https://stream.mux.com/pb/high.mp4" });
    expect(
      parseMuxWebhook({
        type: "video.asset.ready",
        data: {
          ...muxAsset([{ name: "highest.mp4", ext: "mp4", status: "ready" }]),
          duration: 3,
        },
      }),
    ).toMatchObject({ status: "ready", mp4Url: "https://stream.mux.com/pb/highest.mp4" });

    expect(
      parseMuxWebhook({
        type: "video.asset.static_rendition.ready",
        data: { asset_id: "asset_mux", name: "highest.mp4", ext: "mp4", status: "ready" },
      }),
    ).toEqual({
      provider: "mux",
      externalAssetId: "asset_mux",
      status: "mp4_ready",
      fileName: "highest.mp4",
    });
    for (const data of [
      { asset_id: "asset_mux", name: "audio.m4a", ext: "m4a", status: "ready" },
      { asset_id: "asset_mux", name: "highest.mp4", ext: "mp4", status: "preparing" },
      { asset_id: "asset_mux", name: "../../x.mp4", ext: "mp4", status: "ready" },
      { asset_id: "../x", name: "highest.mp4", ext: "mp4", status: "ready" },
    ]) {
      expect(parseMuxWebhook({ type: "video.asset.static_rendition.ready", data })).toBeNull();
    }

    expect(muxMp4Url("https://stream.mux.com/pb.m3u8", "highest.mp4")).toBe(
      "https://stream.mux.com/pb/highest.mp4",
    );
    expect(muxMp4Url("https://evil.example/pb.m3u8", "highest.mp4")).toBeNull();
    expect(muxMp4Url("https://stream.mux.com/pb.m3u8", "../a.mp4")).toBeNull();
  });

  it.each([
    "http://watch.example.com/video",
    "https://10.1.2.3/video",
    "https://192.168.0.1/video",
    "https://172.31.0.1/video",
    "https://169.254.169.254/latest",
    "https://127.1/video",
    "https://[::1]/video",
    "https://metadata.google.internal/video",
    "https://user@watch.example.com/video",
    "https://@watch.example.com/video",
    "https://watch.example.com/a b",
    "https://watch.example.com/a\tb",
  ])("rejects an unsafe URL in either Cloudflare Stream URL field (%s)", (url) => {
    expect(parseCloudflareStreamWebhook({ ...streamReady, playback: { hls: url } })).toBeNull();
    expect(parseCloudflareStreamWebhook({ ...streamReady, thumbnail: url })).toBeNull();
  });

  it("limits endpoint overrides and redacts invalid credential values", () => {
    const cloudflare = { accountId: "a".repeat(32), apiToken: "synthetic-cf-token" };
    const mux = {
      tokenId: "281e7086-9425-42b7-87ab-d1717d383a90",
      tokenSecret: "synthetic-mux-key",
    };
    expect(validateCloudflareStreamConfig(cloudflare)).toEqual(cloudflare);
    expect(validateMuxConfig({ ...mux, endpoint: "http://127.0.0.1:4001/api" }).endpoint).toBe(
      "http://127.0.0.1:4001/api",
    );
    expect(() => validateCloudflareStreamConfig({ ...cloudflare, accountId: "../" })).toThrow(
      /^Invalid Cloudflare Stream credentials$/,
    );
    expect(() => validateMuxConfig({ ...mux, tokenSecret: "invalid token value" })).toThrow(
      /^Invalid Mux credentials$/,
    );
    expect(() => validateMuxConfig({ ...mux, endpoint: "http://example.com/api" })).toThrow(
      /^Invalid Mux endpoint$/,
    );
    expect(() =>
      validateCloudflareStreamConfig({ ...cloudflare, endpoint: "https://192.168.1.2" }),
    ).toThrow(/^Invalid Cloudflare Stream endpoint$/);
  });
});

async function collect(
  chunks: Parameters<typeof streamCsvRecords>[0],
  options?: StreamingCsvOptions,
) {
  const rows = [];
  for await (const row of streamCsvRecords(chunks, options)) rows.push(row);
  return rows;
}

function retainedHeap() {
  // queryObjects runs a full collection without requiring a Node startup flag.
  queryObjects(ReviewError, { format: "count" });
  return process.memoryUsage().heapUsed;
}

describe("streaming CSV", () => {
  it("preserves split Unicode and copies reused bytes for replay without lifting the upload cap", async () => {
    const csv = "\uFEFFid,body\n1,🥄" + "é".repeat(19_000);
    const split = csv.indexOf("🥄") + 1;
    expect(await replayableCsv([csv.slice(0, split), csv.slice(split)])).toBe(csv);
    async function* reused() {
      const data = Buffer.from(csv);
      const part = Buffer.alloc(111);
      for (let i = 0; i < data.length; i += part.length) {
        const n = data.copy(part, 0, i, i + part.length);
        yield part.subarray(0, n);
      }
    }
    expect(await replayableCsv(reused())).toBe(csv);
    await expect(replayableCsv([Uint8Array.of(0xff)])).rejects.toMatchObject({
      detail: { reason: "csv_invalid_utf8" },
    });
    await expect(replayableCsv(["雪".repeat(6 * 1024 * 1024)])).rejects.toMatchObject({
      detail: { reason: "csv_total_too_large" },
    });
    const mib = new Uint8Array(1024 * 1024);
    await expect(replayableCsv(Array.from({ length: 17 }, () => mib))).rejects.toMatchObject({
      detail: { reason: "csv_total_too_large" },
    });
  });

  it("parses BOM, multiline/escaped values, and UTF-8 across 7-byte chunks", async () => {
    const csv = Buffer.from(
      '\uFEFF ID ,Body,Rating\r\n1,"A🥄 café\r\n""Nice, mug""",5\n\n2,雪,4\r3,Works',
    );
    const chunkSize = 7;
    expect((csv.indexOf("🥄") % chunkSize) + Buffer.byteLength("🥄")).toBeGreaterThan(chunkSize);
    async function* chunks() {
      for (let offset = 0; offset < csv.length; offset += chunkSize) {
        yield csv.subarray(offset, offset + chunkSize);
      }
    }
    const rows = await collect(chunks());
    expect(rows).toEqual([
      {
        headers: ["id", "body", "rating"],
        rowIndex: 0,
        record: { id: "1", body: 'A🥄 café\r\n"Nice, mug"', rating: "5" },
      },
      {
        headers: ["id", "body", "rating"],
        rowIndex: 1,
        record: { id: "2", body: "雪", rating: "4" },
      },
      {
        headers: ["id", "body", "rating"],
        rowIndex: 2,
        record: { id: "3", body: "Works", rating: "" },
      },
    ]);
    expect(rows[0]?.headers).toBe(rows[2]?.headers);
  });

  it("handles quotes, CRLF, and UTF-16 surrogate pairs split across text chunks", async () => {
    const text = 'id,body\r\n1,"😀 ""hello"""\r\n2,done';
    const rows = await collect(text.split(""));
    expect(rows.map(({ record }) => record.body)).toEqual(['😀 "hello"', "done"]);
    const batches = [];
    for await (const batch of streamCsvRecordBatches(text.split(""), 3)) batches.push(batch);
    expect(batches).toEqual([rows]);
    await expect(collect(['id,body\n1,"unterminated'])).rejects.toMatchObject({
      detail: { reason: "csv_invalid_quotes" },
    });
  });

  it("uses the same normalized header names without interpreting object keys", async () => {
    const [row] = await collect(["__proto__,constructor\nx,y"]);
    expect(Object.hasOwn(row!.record, "__proto__")).toBe(true);
    expect(row!.record["__proto__"]).toBe("x");
    expect(row!.record["constructor"]).toBe("y");
  });

  it("keeps independent rows with repeated and special headers across a short record", async () => {
    const csv = "ID,Body,__proto__,body,constructor,1\n1,first,x,last,c,y\n2,second";
    const [full, short] = await collect([csv]);
    expect(Object.keys(full!.record)).toEqual(["1", "id", "body", "__proto__", "constructor"]);
    expect(Object.values(full!.record)).toEqual(["y", "1", "last", "x", "c"]);
    expect(Object.values(short!.record)).toEqual(["", "2", "", "", ""]);
    expect(Object.getPrototypeOf(short!.record)).toBe(Object.prototype);
    await expect(collect([csv], { strictColumns: true })).rejects.toMatchObject({
      detail: { reason: "csv_duplicate_columns" },
    });
  });

  it("counts a non-BMP field as four bytes even across the text slice boundary", async () => {
    const padding = "a".repeat(16 * 1024 - 3);
    const csv = "h\n" + padding + "🍵";
    const maxFieldBytes = padding.length + 4;
    expect((await collect([csv], { maxFieldBytes }))[0]!.record.h).toBe(padding + "🍵");
    await expect(collect([csv], { maxFieldBytes: maxFieldBytes - 1 })).rejects.toMatchObject({
      detail: { reason: "csv_field_too_large" },
    });
  });

  it("enforces the default column, field-byte, and row-byte caps", async () => {
    const field = "é".repeat(64 * 1024);
    const headers = Array.from({ length: 256 }, (_, index) => `h${index}`).join(",");
    expect(await collect([headers, "\n1"])).toHaveLength(1);
    await expect(collect([headers, ",extra\n1"])).rejects.toMatchObject({
      detail: { reason: "csv_too_many_columns" },
    });
    expect((await collect(["h\n", field]))[0]?.record.h).toBe(field);
    await expect(collect(["h\n", field, "x"])).rejects.toMatchObject({
      detail: { reason: "csv_field_too_large" },
    });
    await expect(collect(["h\n", Array(8).fill(field).join(",")])).rejects.toMatchObject({
      detail: { reason: "csv_row_too_large" },
    });
  });

  describe.each([
    ["ASCII", "x,"],
    ["escaped quotes", '"a""b",'],
    ["2-byte UTF-8", "é,"],
    ["3-byte UTF-8", "雪,"],
    ["4-byte UTF-8", "😀,"],
    ["quoted line break", '"a\r\nb",'],
  ])("row-byte boundary with %s", (_label, lead) => {
    const maxRowBytes = 1024 * 1024;
    const columns = 16;
    const header = Array.from({ length: columns }, (_, index) => `h${index}`).join(",");
    const rowOf = (bytes: number) => {
      const fill = bytes - Buffer.byteLength(lead) - (columns - 2);
      const each = Math.floor(fill / (columns - 1));
      const cells = Array.from({ length: columns - 1 }, (_, index) =>
        "x".repeat(index === 0 ? fill - each * (columns - 2) : each),
      );
      const row = lead + cells.join(",");
      expect(Buffer.byteLength(row)).toBe(bytes);
      return row;
    };

    it.each([
      ["LF", "\n"],
      ["CRLF", "\r\n"],
    ])("counts every row byte except the %s terminator in both parsers", async (_name, eol) => {
      const exact = `${header}${eol}${rowOf(maxRowBytes)}${eol}${rowOf(maxRowBytes)}${eol}`;
      expect([...csvRecords(exact)]).toHaveLength(2);
      expect(await collect([exact])).toHaveLength(2);

      const over = `${header}${eol}${rowOf(maxRowBytes + 1)}${eol}`;
      expect(() => [...csvRecords(over)]).toThrow(
        expect.objectContaining({ detail: { reason: "csv_row_too_large" } }),
      );
      await expect(collect([over])).rejects.toMatchObject({
        detail: { reason: "csv_row_too_large" },
      });
    });
  });

  it("leaves a leading BOM out of the header row's bytes in both parsers", async () => {
    const maxRowBytes = 1024 * 1024;
    const columns = 16;
    const headerOf = (bytes: number) => {
      const each = Math.floor((bytes - columns) / (columns - 1));
      const last = bytes - columns - each * (columns - 2);
      return [
        "a",
        ...Array.from({ length: columns - 2 }, () => "h".repeat(each)),
        "h".repeat(last),
      ].join(",");
    };
    const exact = `\uFEFF${headerOf(maxRowBytes)}\n1,2\n`;
    expect(Buffer.byteLength(exact)).toBe(3 + maxRowBytes + 5);
    expect([...csvRecords(exact)].map((row) => row.a)).toEqual(["1"]);
    expect((await collect([exact])).map((row) => row.record.a)).toEqual(["1"]);

    const over = `\uFEFF${headerOf(maxRowBytes + 1)}\n1,2\n`;
    expect(() => [...csvRecords(over)]).toThrow(
      expect.objectContaining({ detail: { reason: "csv_row_too_large" } }),
    );
    await expect(collect([over])).rejects.toMatchObject({
      detail: { reason: "csv_row_too_large" },
    });
  });

  it("enforces a total raw-byte budget with the BOM and separators included", async () => {
    const input = Buffer.from("\uFEFFh\r\né\r\n");
    expect(await collect([input], { maxTotalBytes: input.length })).toHaveLength(1);
    await expect(collect([input], { maxTotalBytes: input.length - 1 })).rejects.toMatchObject({
      detail: { reason: "csv_total_too_large" },
    });
  });

  it("caps the total at 16 MiB unless the caller raises it", async () => {
    const row = `${"x".repeat(1023)}\n`;
    const overDefault = ["h\n", ...Array.from({ length: 16 * 1024 }, () => row)];
    await expect(collect(overDefault)).rejects.toMatchObject({
      detail: { reason: "csv_total_too_large" },
    });
    expect(await collect(overDefault, { maxTotalBytes: 17 * 1024 * 1024 })).toHaveLength(16 * 1024);
  });

  it("streams 100,000 reviews in 500-row batches with bounded heap growth", async () => {
    const totalRows = 100_000;
    const chunkSize = 16 * 1024;
    const body = "I use this every weekday and the lid has held up after washing. ".repeat(4);
    let inputBytes = 0;
    let emittedInputRows = 0;

    function* chunks() {
      let chunk = Buffer.alloc(chunkSize);
      const header = "id,product_id,rating,author,title,body\r\n";
      let offset = chunk.write(header);
      for (let row = 0; row < totalRows; row++) {
        emittedInputRows++;
        const encoded = Buffer.from(
          `${row},product-${row % 100},5,Reviewer ${row},Everyday travel mug,"${body}"\r\n`,
        );
        const copied = encoded.copy(chunk, offset);
        offset += copied;
        if (offset === chunkSize) {
          inputBytes += chunk.length;
          yield chunk;
          chunk = Buffer.alloc(chunkSize);
          offset = encoded.copy(chunk, 0, copied);
        }
      }
      if (offset > 0) {
        inputBytes += offset;
        yield chunk.subarray(0, offset);
      }
    }

    let count = 0;
    let batches = 0;
    let badBatches = 0;
    let badRows = 0;
    let rowsReadAtFirstBatch = 0;
    const heapBefore = retainedHeap();
    let peakHeap = heapBefore;
    let peakRetainedHeap = heapBefore;
    let samplingMs = 0;
    const started = performance.now();
    for await (const batch of streamCsvRecordBatches(chunks(), 500, {
      maxTotalBytes: 64 * 1024 * 1024,
    })) {
      if (batches++ === 0) rowsReadAtFirstBatch = emittedInputRows;
      if (batch.length !== 500) badBatches++;
      for (const { rowIndex, record } of batch) {
        if (rowIndex !== count || Number(record.id) !== count || record.rating !== "5") badRows++;
        count++;
      }
      peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
      if (count % 25_000 === 0) {
        const sampleStarted = performance.now();
        peakRetainedHeap = Math.max(peakRetainedHeap, retainedHeap());
        samplingMs += performance.now() - sampleStarted;
      }
    }
    const elapsedMs = performance.now() - started - samplingMs;
    const rowsPerSecond = Math.round((count * 1000) / elapsedMs);
    const peakHeapDeltaBytes = peakHeap - heapBefore;
    const peakRetainedHeapDeltaBytes = peakRetainedHeap - heapBefore;

    console.info(
      JSON.stringify({
        count,
        batches,
        inputBytes,
        elapsedMs,
        rowsPerSecond,
        heapBefore,
        peakHeap,
        peakHeapDeltaBytes,
        peakRetainedHeap,
        peakRetainedHeapDeltaBytes,
      }),
    );
    expect(rowsReadAtFirstBatch).toBeLessThan(totalRows);
    expect({ count, batches, badBatches, badRows }).toEqual({
      count: totalRows,
      batches: 200,
      badBatches: 0,
      badRows: 0,
    });
    expect(rowsPerSecond).toBeGreaterThan(10_000);
    expect(peakRetainedHeapDeltaBytes).toBeLessThan(8 * 1024 * 1024);
  }, 30_000);
});

async function* from<T>(items: readonly T[]) {
  yield* items;
}

async function batchSizes(sizes: readonly number[], batchSize: number, maxBytes: number) {
  const out: number[][] = [];
  for await (const batch of batchByCountAndBytes(from(sizes), batchSize, maxBytes, (n) => n)) {
    out.push(batch);
  }
  return out;
}

describe("batchByCountAndBytes", () => {
  it("closes a batch at the row count or the byte budget, whichever comes first", async () => {
    expect(await batchSizes([1, 1, 1, 1, 1], 2, 100)).toEqual([[1, 1], [1, 1], [1]]);
    expect(await batchSizes([40, 40, 40, 10, 10], 500, 100)).toEqual([
      [40, 40, 40],
      [10, 10],
    ]);
    expect(await batchSizes([250, 1], 500, 100)).toEqual([[250], [1]]);
    expect(await batchSizes([], 2, 100)).toEqual([]);
  });
});

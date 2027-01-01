import { describe, expect, it } from "vitest";
import { inspectAndSanitizeImage, inspectVideoUpload } from "../../src/domain/media-upload.ts";

const KIB = 1024;
const u32be = (n: number) =>
  Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);

function ftyp(): Buffer {
  const b = Buffer.alloc(16);
  b.writeUInt32BE(16, 0);
  b.write("ftypisom", 4, "latin1");
  return b;
}

/** Valid ftyp header, then a simulated compressed mdat payload of `size` bytes. */
function bigVideo(size: number, mutate?: (payload: Buffer) => void): Buffer {
  const payload = Buffer.alloc(size, 0x5a);
  mutate?.(payload);
  return Buffer.concat([ftyp(), payload]);
}

describe("video foreign signature scan covers header and trailer windows only", () => {
  const deep = 256 * KIB;

  it.each(["PK\x03\x04", "PK\x05\x06", "\x7fELF", "%PDF-1.4", "<html>", "<script>"])(
    "accepts %j buried deep inside a large mdat payload",
    (marker) => {
      const video = bigVideo(600 * KIB, (p) => p.write(marker, deep, "latin1"));
      expect(inspectVideoUpload(video).ok).toBe(true);
    },
  );

  it("accepts a 20 MiB video with a benign PK run in the middle", () => {
    const video = bigVideo(20 * 1024 * KIB, (p) =>
      p.write("PK\x03\x04", 10 * 1024 * KIB, "latin1"),
    );
    expect(inspectVideoUpload(video).ok).toBe(true);
  });

  it.each(["PK\x03\x04", "\x7fELF", "%PDF-", "<svg/>"])(
    "rejects %j inside the first 64 KiB of a large file",
    (marker) => {
      const video = bigVideo(600 * KIB, (p) => p.write(marker, 60 * KIB, "latin1"));
      expect(inspectVideoUpload(video).ok).toBe(false);
    },
  );

  it.each(["PK\x03\x04", "\x7fELF", "%PDF-", "<html>"])(
    "rejects %j inside the last 64 KiB of a large file",
    (marker) => {
      const video = bigVideo(600 * KIB, (p) => p.write(marker, p.length - 1 * KIB, "latin1"));
      expect(inspectVideoUpload(video).ok).toBe(false);
    },
  );

  it("rejects a marker at the very end of a large file", () => {
    const video = Buffer.concat([bigVideo(600 * KIB), Buffer.from("PK\x03\x04")]);
    expect(inspectVideoUpload(video).ok).toBe(false);
  });
});

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const chunk = (type: string, data: Buffer) =>
  Buffer.concat([u32be(data.length), Buffer.from(type, "latin1"), data, Buffer.alloc(4)]);
const ihdr = (w = 3, h = 4) => Buffer.concat([u32be(w), u32be(h), Buffer.from([8, 2, 0, 0, 0])]);
const idat = () => chunk("IDAT", Buffer.from([1, 2, 3, 4]));
const iend = () => chunk("IEND", Buffer.alloc(0));
const png = (...chunks: Buffer[]) => Buffer.concat([SIG, ...chunks]);

describe("PNG structural validation", () => {
  it("accepts a minimal PNG and reports its dimensions", () => {
    const result = inspectAndSanitizeImage(png(chunk("IHDR", ihdr()), idat(), iend()));
    expect(result).toMatchObject({ ok: true, mimeType: "image/png", width: 3, height: 4 });
  });

  it.each([
    [
      "IHDR is not the first chunk",
      () => png(chunk("tEXt", Buffer.from("a\0b")), chunk("IHDR", ihdr()), idat(), iend()),
    ],
    [
      "IHDR length is not 13",
      () => png(chunk("IHDR", Buffer.concat([ihdr(), Buffer.from([0])])), idat(), iend()),
    ],
    ["IHDR is shorter than 13", () => png(chunk("IHDR", ihdr().subarray(0, 8)), idat(), iend())],
    ["width is zero", () => png(chunk("IHDR", ihdr(0, 4)), idat(), iend())],
    ["height is zero", () => png(chunk("IHDR", ihdr(3, 0)), idat(), iend())],
    ["there is no IDAT", () => png(chunk("IHDR", ihdr()), iend())],
    ["IHDR appears twice", () => png(chunk("IHDR", ihdr()), chunk("IHDR", ihdr()), idat(), iend())],
    ["IEND is missing", () => png(chunk("IHDR", ihdr()), idat())],
    [
      "the chunk table is truncated",
      () => png(chunk("IHDR", ihdr()), idat(), iend()).subarray(0, 40),
    ],
    [
      "a chunk length overruns the file",
      () =>
        png(
          chunk("IHDR", ihdr()),
          Buffer.concat([u32be(9999), Buffer.from("IDAT"), Buffer.alloc(8)]),
          iend(),
        ),
    ],
  ])("rejects a PNG when %s", (_name, make) => {
    expect(inspectAndSanitizeImage(make())).toEqual({ ok: false, error: "corrupt_image" });
  });
});

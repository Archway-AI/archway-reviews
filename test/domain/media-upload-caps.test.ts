import { describe, expect, it } from "vitest";
import { inspectAndSanitizeImage } from "../../src/domain/media-upload.ts";

const JPEG_BODY = [
  0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x0a, 0x00, 0x0a, 0x01, 0x01, 0x11, 0x00, 0xff, 0xda, 0x00,
  0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xab, 0xff, 0xd9,
];

function jpegWithMarkers(markers: number): Uint8Array {
  return new Uint8Array([
    0xff,
    0xd8,
    ...Array.from({ length: markers }, () => [0xff, 0x01]).flat(),
    ...JPEG_BODY,
  ]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  return Buffer.concat([len, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
}

function webpChunk(fourcc: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(fourcc, 0, "ascii");
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data]);
}

describe("image sanitizer segment caps", () => {
  it("refuses a JPEG marker flood and passes a legitimate marker count through unchanged", () => {
    expect(inspectAndSanitizeImage(jpegWithMarkers(5000))).toEqual({
      ok: false,
      error: "corrupt_image",
    });
    const input = jpegWithMarkers(100);
    const ok = inspectAndSanitizeImage(input);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(Array.from(ok.sanitizedBytes)).toEqual(Array.from(input));
  });

  it("refuses a PNG chunk flood", () => {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(24, 0);
    ihdr.writeUInt32BE(18, 4);
    const flood = Array.from({ length: 5000 }, () => pngChunk("tEXt", Buffer.alloc(0)));
    const png = Buffer.concat([
      sig,
      pngChunk("IHDR", ihdr),
      ...flood,
      pngChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(inspectAndSanitizeImage(new Uint8Array(png))).toEqual({
      ok: false,
      error: "corrupt_image",
    });
  });

  it("refuses a WebP chunk flood", () => {
    const body = Buffer.concat([
      Buffer.from("WEBP", "ascii"),
      webpChunk("VP8X", Buffer.alloc(18)),
      ...Array.from({ length: 5000 }, () => webpChunk("EXIF", Buffer.alloc(0))),
    ]);
    const riff = Buffer.alloc(8);
    riff.write("RIFF", 0, "ascii");
    riff.writeUInt32LE(body.length, 4);
    expect(inspectAndSanitizeImage(new Uint8Array(Buffer.concat([riff, body])))).toEqual({
      ok: false,
      error: "corrupt_image",
    });
  });
});

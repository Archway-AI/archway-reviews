import { describe, expect, it } from "vitest";
import { inspectAndSanitizeImage } from "../../src/domain/media-upload.ts";

const u32be = (n: number) =>
  Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const u32le = (n: number) =>
  Buffer.from([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]);

const seg = (marker: number, payload: Buffer) =>
  Buffer.concat([
    Buffer.from([0xff, marker, (payload.length + 2) >> 8, (payload.length + 2) & 255]),
    payload,
  ]);

function jpeg(): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe1, Buffer.from("Exif\0\0GPS-SECRET")),
    seg(0xfe, Buffer.from("comment-secret")),
    seg(0xc0, Buffer.from([8, 0, 3, 0, 4, 1, 1, 0x11, 0])),
    seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])),
    Buffer.from([1, 2, 3, 0xff, 0xd9]),
    Buffer.from("trailing-secret"),
  ]);
}

function png(): Buffer {
  const chunk = (type: string, data: Buffer) =>
    Buffer.concat([u32be(data.length), Buffer.from(type), data, Buffer.alloc(4)]);
  const ihdr = Buffer.concat([u32be(3), u32be(4), Buffer.from([8, 2, 0, 0, 0])]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("tEXt", Buffer.from("Comment\0png-secret")),
    chunk("eXIf", Buffer.from("exif-secret")),
    chunk("IDAT", Buffer.from([1, 2, 3, 4])),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function webp(): Buffer {
  const chunk = (fourcc: string, data: Buffer) =>
    Buffer.concat([
      Buffer.from(fourcc),
      u32le(data.length),
      data,
      data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0),
    ]);
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x2c | 0x10; // ICCP, EXIF, XMP and alpha
  vp8x.writeUIntLE(2, 4, 3); // width - 1
  vp8x.writeUIntLE(3, 7, 3); // height - 1
  const body = Buffer.concat([
    Buffer.from("WEBP"),
    chunk("VP8X", vp8x),
    chunk("ICCP", Buffer.from("icc-secret!")),
    chunk("VP8L", Buffer.from([0x2f, 1, 2, 3, 4, 5, 6])),
    chunk("EXIF", Buffer.from("exif-secret")),
    chunk("XMP ", Buffer.from("xmp-secret")),
  ]);
  return Buffer.concat([Buffer.from("RIFF"), u32le(body.length), body]);
}

describe.each([
  ["JPEG", jpeg, "image/jpeg", ["GPS-SECRET", "comment-secret", "trailing-secret"]],
  ["PNG", png, "image/png", ["png-secret", "exif-secret"]],
  ["WebP", webp, "image/webp", ["icc-secret!", "exif-secret", "xmp-secret"]],
] as const)("%s sanitizer", (_name, make, mimeType, secrets) => {
  it("strips metadata, leaves the input untouched and returns a view of one input-sized buffer", () => {
    const input = make();
    const before = Buffer.from(input);
    const result = inspectAndSanitizeImage(input);
    if (!result.ok) throw new Error(result.error);

    expect(result.mimeType).toBe(mimeType);
    expect(result.strippedMetadata).toBe(true);
    const out = Buffer.from(result.sanitizedBytes);
    for (const secret of secrets) expect(out.includes(secret)).toBe(false);
    expect(input.equals(before)).toBe(true);

    const bytes = result.sanitizedBytes;
    expect(bytes.byteLength).toBeLessThan(input.byteLength);
    expect(bytes.byteOffset).toBe(0);
    expect(bytes.buffer.byteLength).toBe(input.byteLength);
    expect(bytes.buffer).not.toBe(input.buffer);
  });
});

describe("WebP sanitizer output", () => {
  it("clears the metadata flags in place and fixes the RIFF size", () => {
    const result = inspectAndSanitizeImage(webp());
    if (!result.ok) throw new Error(result.error);
    const out = Buffer.from(result.sanitizedBytes);
    expect(out[20]! & 0x2c).toBe(0);
    expect(out[20]! & 0x10).toBe(0x10);
    expect(out.readUInt32LE(4)).toBe(out.length - 8);
    expect(result.width).toBe(3);
    expect(result.height).toBe(4);
  });
});

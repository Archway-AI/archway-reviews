import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { endOfEntropyData } from "../../src/domain/jpeg-marker.ts";
import { inspectAndSanitizeImage } from "../../src/domain/media-upload.ts";

it("classifies every byte following FF in each SIMD lane and returns the first marker", () => {
  const bytes = new Uint8Array(48);
  for (let lane = 0; lane < 16; lane++) {
    for (let code = 0; code < 256; code++) {
      bytes.fill(0x31);
      bytes.set([0xff, code, 0xe1, 0xff, 0xd9], lane);
      // Fill introduces APP1 at +1. Stuffing and RST0..7 leave EOI at +3.
      const ignored = code === 0 || (code >= 0xd0 && code <= 0xd7);
      const expected = lane + (code === 0xff ? 1 : ignored ? 3 : 0);
      expect(endOfEntropyData(bytes, 0), `lane ${lane}, code ${code}`).toBe(expected);
    }
  }
});

// The scanner overlaps the last byte of each 4, 16, then 64 KiB read.
const seams = [15, 4095, 20478, 86013, 151548];

it.each(seams)("resolves split markers near entropy offset %i in a sliced upload", (seam) => {
  const start = 7;
  const bytes = new Uint8Array(start + seam + 64).subarray(5);
  for (const at of [start + seam - 1, start + seam, start + seam + 1]) {
    bytes.fill(0x21);
    bytes.set([0xff, 0xd9], 0);
    bytes.set([0xff, 0x00, 0xff, 0xd0, 0xff, 0xd7, 0xff, 0xff, 0xfe, 0xff, 0xd9], at);
    expect(endOfEntropyData(bytes, start)).toBe(at + 7);
    bytes[at + 1] = 0xe1;
    expect(endOfEntropyData(bytes, start)).toBe(at);
    bytes[at + 1] = 0xd7;
    expect(endOfEntropyData(bytes, start)).toBe(at + 7);
    bytes[at + 1] = 0xff;
    expect(endOfEntropyData(bytes, start)).toBe(at + 7);
  }
});

it("never completes a truncated marker with a byte beyond the view", () => {
  for (const size of [0, 1, 15, 16, 17, 4096, 20479, 86014]) {
    const bytes = new Uint8Array(size + 1).fill(0xff);
    bytes[size] = 0xd9;
    expect(endOfEntropyData(bytes.subarray(0, size), 0)).toBe(-1);
  }
});

// Synthetic progressive frame, 17 by 9 pixels, with separate DC and AC scans.
const frame = Buffer.from([0xff, 0xd8, 0xff, 0xc2, 0, 11, 8, 0, 9, 0, 17, 1, 1, 0x11, 0]);
const dc = Buffer.from([0xff, 0xda, 0, 8, 1, 1, 0, 0, 0, 0]);
const ac = Buffer.from([0xff, 0xda, 0, 8, 1, 1, 0, 1, 63, 0]);
const eoi = Buffer.from([0xff, 0xd9]);

it("erases metadata at scan boundaries and hashes only the preserved JPEG bytes", () => {
  const first = Buffer.alloc(86013, 0x41);
  first.set([0xff, 0], 4095);
  first.set([0xff, 0xd7], 20478);
  const second = Buffer.alloc(15, 0x42);
  const exif = Buffer.from([0xff, 0xe1, 0, 13, ...Buffer.from("Exif\0\0GPS"), 0xff, 0xd9]);
  const comment = Buffer.from([0xff, 0xfe, 0, 9, ...Buffer.from("private")]);
  const trailer = Buffer.from("private trailer");
  const upload = Buffer.concat([frame, dc, first, exif, ac, second, comment, eoi, trailer]);
  const expected = Buffer.concat([frame, dc, first, ac, second, eoi]);
  const result = inspectAndSanitizeImage(upload);
  if (!result.ok) throw new Error(result.error);
  expect(result).toMatchObject({
    mimeType: "image/jpeg",
    extension: "jpg",
    width: 17,
    height: 9,
    strippedMetadata: true,
    sha256: createHash("sha256").update(expected).digest("hex"),
  });
  expect(expected.equals(result.sanitizedBytes)).toBe(true);
});

it("rejects an incomplete second scan even after a complete first scan", () => {
  const prefix = Buffer.concat([frame, dc, Buffer.from([0x55]), ac, Buffer.alloc(4095, 0x33)]);
  for (const tail of [
    [0xff],
    [0xff, 0],
    [0xff, 0xd7],
    [0xff, 0xff],
    [0xff, 0xe1, 0, 8, 0xff, 0xd9],
  ]) {
    const upload = Buffer.concat([prefix, Buffer.from(tail)]);
    expect(inspectAndSanitizeImage(upload)).toEqual({ ok: false, error: "corrupt_image" });
  }
});

import { createHash } from "node:crypto";
import { endOfEntropyData } from "./jpeg-marker.ts";

/** Max 10 MB per image and 5 images per review (§5.6). */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGES_PER_REVIEW = 5;

export type AllowedImageMime = "image/jpeg" | "image/png" | "image/webp";

export type SanitizeImageResult =
  | {
      readonly ok: true;
      readonly mimeType: AllowedImageMime;
      readonly extension: "jpg" | "png" | "webp";
      readonly width: number | null;
      readonly height: number | null;
      readonly sanitizedBytes: Uint8Array;
      readonly strippedMetadata: boolean;
      readonly sha256: string;
    }
  | {
      readonly ok: false;
      readonly error: "empty_file" | "file_too_large" | "unsupported_media_type" | "corrupt_image";
    };

export const MAX_IMAGE_SEGMENTS = 4096;

/** Output never exceeds input for any sanitizer, so one input-sized buffer bounds all copying. */
class BoundedOutput {
  readonly buffer: Uint8Array;
  length = 0;
  constructor(capacity: number) {
    this.buffer = new Uint8Array(capacity);
  }
  write(chunk: Uint8Array): void {
    this.buffer.set(chunk, this.length);
    this.length += chunk.byteLength;
  }
  writeMarker(marker: number): void {
    this.buffer[this.length++] = 0xff;
    this.buffer[this.length++] = marker;
  }
  finish(): Uint8Array {
    return this.buffer.subarray(0, this.length);
  }
}

function isJpeg(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

function isPng(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

function isWebp(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 16 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

function sanitizeJpeg(bytes: Uint8Array): SanitizeImageResult {
  const out = new BoundedOutput(bytes.length);
  out.write(bytes.subarray(0, 2)); // SOI
  let segments = 0;
  let pos = 2;
  let width: number | null = null;
  let height: number | null = null;
  let strippedMetadata = false;
  let sawEoi = false;
  let sawSos = false;

  while (pos < bytes.length) {
    if (bytes[pos] !== 0xff) return { ok: false, error: "corrupt_image" };
    while (pos < bytes.length && bytes[pos] === 0xff) pos++;
    if (pos >= bytes.length) break;
    const marker = bytes[pos++]!;
    if (++segments > MAX_IMAGE_SEGMENTS) return { ok: false, error: "corrupt_image" };

    // EOI: stop here and discard anything appended after it (polyglot payloads, trailing data).
    if (marker === 0xd9) {
      out.writeMarker(0xd9);
      sawEoi = true;
      if (pos < bytes.length) strippedMetadata = true;
      break;
    }
    // Standalone restart / TEM markers have no length field
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      out.writeMarker(marker);
      continue;
    }
    if (pos + 2 > bytes.length) return { ok: false, error: "corrupt_image" };
    const segLen = (bytes[pos]! << 8) | bytes[pos + 1]!;
    if (segLen < 2 || pos + segLen > bytes.length) return { ok: false, error: "corrupt_image" };

    // SOS: copy the scan header and its entropy-coded data, then resume marker parsing so
    // metadata segments between progressive scans are still stripped.
    if (marker === 0xda) {
      const dataStart = pos + segLen;
      const dataEnd = endOfEntropyData(bytes, dataStart);
      if (dataEnd < 0) return { ok: false, error: "corrupt_image" };
      sawSos = true;
      out.writeMarker(marker);
      out.write(bytes.subarray(pos, dataEnd));
      pos = dataEnd;
      continue;
    }

    // SOF0 / SOF1 / SOF2 frame dimensions
    if ((marker === 0xc0 || marker === 0xc1 || marker === 0xc2) && segLen >= 7) {
      height = (bytes[pos + 3]! << 8) | bytes[pos + 4]!;
      width = (bytes[pos + 5]! << 8) | bytes[pos + 6]!;
    }

    // Strip APP0 (unless strictly minimal 16-byte JFIF\0 header with no thumbnail), APP1..APP15, and COM comments.
    const isMinimalJfifApp0 =
      marker === 0xe0 &&
      segLen === 16 &&
      bytes[pos + 2] === 0x4a && // J
      bytes[pos + 3] === 0x46 && // F
      bytes[pos + 4] === 0x49 && // I
      bytes[pos + 5] === 0x46 && // F
      bytes[pos + 6] === 0x00;
    const isMetadataSegment =
      (marker === 0xe0 && !isMinimalJfifApp0) ||
      (marker >= 0xe1 && marker <= 0xef) ||
      marker === 0xfe;
    if (isMetadataSegment) {
      strippedMetadata = true;
    } else {
      out.writeMarker(marker);
      out.write(bytes.subarray(pos, pos + segLen));
    }
    pos += segLen;
  }

  if (!sawEoi || !sawSos || width === null || height === null || width <= 0 || height <= 0) {
    return { ok: false, error: "corrupt_image" };
  }

  const sanitized = out.finish();

  return {
    ok: true,
    mimeType: "image/jpeg",
    extension: "jpg",
    width,
    height,
    sanitizedBytes: sanitized,
    strippedMetadata,
    sha256: createHash("sha256").update(sanitized).digest("hex"),
  };
}

const PNG_KEEP_CHUNKS = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND", "gAMA", "sRGB", "cHRM"]);

function sanitizePng(bytes: Uint8Array): SanitizeImageResult {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new BoundedOutput(bytes.length);
  out.write(bytes.subarray(0, 8));
  let chunkCount = 0;
  let pos = 8;
  let width = 0;
  let height = 0;
  let strippedMetadata = false;
  let sawIend = false;
  let sawIdat = false;

  while (pos + 12 <= bytes.length) {
    if (++chunkCount > MAX_IMAGE_SEGMENTS) return { ok: false, error: "corrupt_image" };
    const length = view.getUint32(pos, false);
    const type = String.fromCharCode(
      bytes[pos + 4]!,
      bytes[pos + 5]!,
      bytes[pos + 6]!,
      bytes[pos + 7]!,
    );
    const chunkTotal = 12 + length;
    if (pos + chunkTotal > bytes.length) return { ok: false, error: "corrupt_image" };

    if (chunkCount === 1) {
      // IHDR must come first, be exactly 13 bytes, and carry non-zero dimensions.
      if (type !== "IHDR" || length !== 13) return { ok: false, error: "corrupt_image" };
      width = view.getUint32(pos + 8, false);
      height = view.getUint32(pos + 12, false);
      if (width === 0 || height === 0) return { ok: false, error: "corrupt_image" };
    } else if (type === "IHDR") {
      return { ok: false, error: "corrupt_image" };
    }
    if (type === "IDAT") sawIdat = true;

    if (PNG_KEEP_CHUNKS.has(type)) {
      out.write(bytes.subarray(pos, pos + chunkTotal));
    } else {
      strippedMetadata = true;
    }

    pos += chunkTotal;
    if (type === "IEND") {
      sawIend = true;
      break;
    }
  }

  if (!sawIend || !sawIdat) return { ok: false, error: "corrupt_image" };

  const sanitized = out.finish();

  return {
    ok: true,
    mimeType: "image/png",
    extension: "png",
    width,
    height,
    sanitizedBytes: sanitized,
    strippedMetadata,
    sha256: createHash("sha256").update(sanitized).digest("hex"),
  };
}

const WEBP_KEEP_CHUNKS = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF"]);
const WEBP_IMAGE_CHUNKS = new Set(["VP8 ", "VP8L", "ANMF"]);

function sanitizeWebp(bytes: Uint8Array): SanitizeImageResult {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new BoundedOutput(bytes.length);
  out.write(bytes.subarray(0, 12));
  let chunkCount = 0;
  let pos = 12;
  let width: number | null = null;
  let height: number | null = null;
  let strippedMetadata = false;
  let sawImageChunk = false;

  while (pos + 8 <= bytes.length) {
    if (++chunkCount > MAX_IMAGE_SEGMENTS) return { ok: false, error: "corrupt_image" };
    const fourcc = String.fromCharCode(
      bytes[pos]!,
      bytes[pos + 1]!,
      bytes[pos + 2]!,
      bytes[pos + 3]!,
    );
    const chunkSize = view.getUint32(pos + 4, true);
    const padded = chunkSize + (chunkSize % 2);
    if (pos + 8 + chunkSize > bytes.length) return { ok: false, error: "corrupt_image" };

    if (!WEBP_KEEP_CHUNKS.has(fourcc)) {
      strippedMetadata = true;
    } else {
      if (WEBP_IMAGE_CHUNKS.has(fourcc)) sawImageChunk = true;
      const sliceEnd = Math.min(bytes.length, pos + 8 + padded);
      const dest = out.length;
      out.write(bytes.subarray(pos, sliceEnd));
      if (fourcc === "VP8X" && chunkSize >= 10) {
        // Clear ICCP (bit 5), EXIF (bit 3) and XMP (bit 2) flags in VP8X header byte
        out.buffer[dest + 8] = bytes[pos + 8]! & ~0x2c;
        width = 1 + (bytes[pos + 12]! | (bytes[pos + 13]! << 8) | (bytes[pos + 14]! << 16));
        height = 1 + (bytes[pos + 15]! | (bytes[pos + 16]! << 8) | (bytes[pos + 17]! << 16));
      } else if (fourcc === "VP8 " && chunkSize >= 10 && width === null) {
        const w = view.getUint16(pos + 14, true) & 0x3fff;
        const h = view.getUint16(pos + 16, true) & 0x3fff;
        if (w > 0 && h > 0) {
          width = w;
          height = h;
        }
      } else if (fourcc === "VP8L" && chunkSize >= 5 && bytes[pos + 8] === 0x2f && width === null) {
        const bits = view.getUint32(pos + 9, true);
        width = 1 + (bits & 0x3fff);
        height = 1 + ((bits >>> 14) & 0x3fff);
      }
    }
    pos += 8 + padded;
  }

  if (
    pos !== bytes.length ||
    !sawImageChunk ||
    width === null ||
    height === null ||
    width <= 0 ||
    height <= 0
  ) {
    return { ok: false, error: "corrupt_image" };
  }

  const sanitized = out.finish();
  new DataView(sanitized.buffer, sanitized.byteOffset).setUint32(4, sanitized.byteLength - 8, true);

  return {
    ok: true,
    mimeType: "image/webp",
    extension: "webp",
    width,
    height,
    sanitizedBytes: sanitized,
    strippedMetadata,
    sha256: createHash("sha256").update(sanitized).digest("hex"),
  };
}

/**
 * Validates image bytes strictly by magic-byte content sniffing (never file extension or header),
 * enforces the 10 MB limit, extracts dimensions, and strips EXIF/GPS/XMP/comment metadata.
 */
export function inspectAndSanitizeImage(bytes: Uint8Array): SanitizeImageResult {
  if (bytes.byteLength === 0) return { ok: false, error: "empty_file" };
  if (bytes.byteLength > MAX_IMAGE_BYTES) return { ok: false, error: "file_too_large" };
  if (isJpeg(bytes)) return sanitizeJpeg(bytes);
  if (isPng(bytes)) return sanitizePng(bytes);
  if (isWebp(bytes)) return sanitizeWebp(bytes);
  return { ok: false, error: "unsupported_media_type" };
}

export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
export const MAX_VIDEOS_PER_REVIEW = 1;
export type AllowedVideoMime = "video/mp4" | "video/webm" | "video/quicktime";
export type AllowedMediaMime = AllowedImageMime | AllowedVideoMime;

type VideoContainer = {
  readonly mimeType: AllowedVideoMime;
  readonly extension: "mp4" | "webm" | "mov";
};

export type InspectVideoResult =
  | (VideoContainer & { readonly ok: true; readonly byteLength: number; readonly sha256: string })
  | {
      readonly ok: false;
      readonly error: "empty_file" | "file_too_large" | "unsupported_media_type" | "corrupt_video";
    };

const mp4Brands = new Set(["isom", "iso2", "mp41", "mp42", "avc1", "M4V ", "M4A ", "MSNV", "dash"]);

function sniffVideo(bytes: Buffer): VideoContainer | "unsupported_media_type" | "corrupt_video" {
  if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x1a45dfa3) {
    return bytes.subarray(4, 64).includes("webm")
      ? { mimeType: "video/webm", extension: "webm" }
      : "unsupported_media_type";
  }
  if (bytes.toString("latin1", 4, 8) !== "ftyp") return "unsupported_media_type";
  const size = bytes.readUInt32BE(0);
  if (bytes.length < 16 || size < 12 || size > bytes.length) return "corrupt_video";
  const brand = bytes.toString("latin1", 8, 12);
  if (brand === "qt  ") return { mimeType: "video/quicktime", extension: "mov" };
  if (mp4Brands.has(brand)) return { mimeType: "video/mp4", extension: "mp4" };
  return "unsupported_media_type";
}

// Polyglot payloads live in container headers and trailers. The compressed media payload in
// between is high-entropy, so scanning it would reject valid video on chance byte runs.
const FOREIGN_SCAN_WINDOW = 64 * 1024;
const FOREIGN_MARKER_PATTERN =
  /<(?:!doctype|html|head|body|script|style|svg|math|iframe|object|embed|img|link|\?xml)\b/i;
const FOREIGN_MARKERS = ["PK\x03\x04", "PK\x05\x06", "PK\x07\x08", "\x7fELF", "%PDF-"];

function windowHasForeignSignature(bytes: Buffer, start: number, end: number): boolean {
  const text = bytes.toString("latin1", start, end);
  return FOREIGN_MARKER_PATTERN.test(text) || FOREIGN_MARKERS.some((m) => text.includes(m));
}

function hasForeignSignature(bytes: Buffer): boolean {
  // Small files: the two windows overlap, so scan the whole file once.
  if (bytes.length <= FOREIGN_SCAN_WINDOW * 2)
    return windowHasForeignSignature(bytes, 0, bytes.length);
  return (
    windowHasForeignSignature(bytes, 0, FOREIGN_SCAN_WINDOW) ||
    windowHasForeignSignature(bytes, bytes.length - FOREIGN_SCAN_WINDOW, bytes.length)
  );
}

export function inspectVideoUpload(
  bytes: Uint8Array,
  maxBytes = MAX_VIDEO_BYTES,
): InspectVideoResult {
  if (bytes.byteLength === 0) return { ok: false, error: "empty_file" };
  if (bytes.byteLength > maxBytes) return { ok: false, error: "file_too_large" };
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const container = sniffVideo(view);
  if (typeof container === "string") return { ok: false, error: container };
  if (hasForeignSignature(view)) return { ok: false, error: "corrupt_video" };
  return {
    ok: true,
    ...container,
    byteLength: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

export function detectMediaKind(bytes: Uint8Array): "image" | "video" | "unknown" {
  if (isJpeg(bytes) || isPng(bytes) || isWebp(bytes)) return "image";
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return typeof sniffVideo(view) === "string" ? "unknown" : "video";
}

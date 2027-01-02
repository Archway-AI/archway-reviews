import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  mintCollectionLinkToken,
  verifyCollectionLinkToken,
} from "../../src/domain/collection-link.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { inspectAndSanitizeImage, MAX_IMAGE_BYTES } from "../../src/domain/media-upload.ts";

const keyring = derivedKeyring(
  {
    k1: new Uint8Array(32).fill(11),
    k2: new Uint8Array(32).fill(22),
  },
  "k2",
);
const TENANT_ID = "22222222-2222-4222-8222-222222222222";

/** Minimal valid JPEG with an APP1 EXIF GPS segment and a SOF0 16x12 header. */
function makeJpegWithExifGps(): Uint8Array {
  const soi = [0xff, 0xd8];
  const exifPayload = Buffer.from("Exif\0\0GPSLatitude=30.2672,-97.7431", "utf8");
  const app1Len = exifPayload.length + 2;
  const app1 = [0xff, 0xe1, (app1Len >> 8) & 0xff, app1Len & 0xff, ...exifPayload];
  // SOF0: precision=8, height=12, width=16, components=1
  const sof0 = [0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x0c, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00];
  // SOS + minimal entropy byte + EOI
  const sos = [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xab, 0xff, 0xd9];
  return new Uint8Array([...soi, ...app1, ...sof0, ...sos]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  return Buffer.concat([len, typeBuf, data, crc]);
}

/** Minimal valid PNG with IHDR (24x18), an eXIf chunk containing GPS text, IDAT, and IEND. */
function makePngWithExif(): Uint8Array {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(24, 0);
  ihdr.writeUInt32BE(18, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const exif = pngChunk("eXIf", Buffer.from("GPS_SECRET_COORD_42", "utf8"));
  const textChunk = pngChunk("tEXt", Buffer.from("Author\0SecretName", "utf8"));
  const idat = pngChunk(
    "IDAT",
    Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]),
  );
  const iend = pngChunk("IEND", Buffer.alloc(0));
  return new Uint8Array(Buffer.concat([sig, pngChunk("IHDR", ihdr), exif, textChunk, idat, iend]));
}

describe("Collection signed link & image upload sanitization", () => {
  it("mints and verifies 60-day HMAC collection links and refuses tampered, expired, or wrong-tenant tokens", () => {
    const nowSec = 1_797_000_000;
    const token = mintCollectionLinkToken(
      keyring,
      { tenantId: TENANT_ID, requestId: "req-1", orderId: "ord-1" },
      nowSec,
    );

    const valid = verifyCollectionLinkToken(keyring, token, nowSec + 86_400);
    expect(valid).toEqual({
      ok: true,
      tenantId: TENANT_ID,
      requestId: "req-1",
      orderId: "ord-1",
      keyId: "k2",
    });

    // Expired after 60 days
    expect(verifyCollectionLinkToken(keyring, token, nowSec + 60 * 86_400 + 1)).toEqual({
      ok: false,
      error: "expired_token",
    });

    // Tampered token refused
    const tampered = token.slice(0, -4) + "AAAA";
    expect(verifyCollectionLinkToken(keyring, tampered, nowSec + 10)).toMatchObject({ ok: false });

    // Wrong keyring refused
    const otherKeyring = derivedKeyring({ k2: new Uint8Array(32).fill(99) }, "k2");
    expect(verifyCollectionLinkToken(otherKeyring, token, nowSec + 10)).toEqual({
      ok: false,
      error: "invalid_signature",
    });
  });

  it("carries the SMS channel of a texted link and refuses a signed link with any other channel", () => {
    const nowSec = 1_797_000_000;
    const params = { tenantId: TENANT_ID, requestId: "req-1", orderId: "ord-1" };
    const texted = mintCollectionLinkToken(keyring, { ...params, channel: "sms" }, nowSec);
    expect(verifyCollectionLinkToken(keyring, texted, nowSec + 10)).toMatchObject({
      ok: true,
      channel: "sms",
    });

    const body = JSON.parse(Buffer.from(texted.split(".")[0]!, "base64url").toString("utf8"));
    const forged = Buffer.from(JSON.stringify({ ...body, ch: "email" })).toString("base64url");
    const key = keyring.tenantKey(TENANT_ID, "k2", "collection_link");
    const signed = `${forged}.${createHmac("sha256", key).update(forged).digest("base64url")}`;
    expect(verifyCollectionLinkToken(keyring, signed, nowSec + 10)).toEqual({
      ok: false,
      error: "invalid_claims",
    });
  });

  it("sniffs JPEG/PNG/WebP by magic bytes, refuses renamed PDFs and oversized files, and strips EXIF/GPS", () => {
    // Renamed PDF -> refused!
    const fakeJpg = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
    expect(inspectAndSanitizeImage(fakeJpg)).toMatchObject({
      ok: false,
      error: "unsupported_media_type",
    });

    // Oversized -> refused!
    const tooBig = new Uint8Array(MAX_IMAGE_BYTES + 1);
    tooBig.set([0xff, 0xd8, 0xff, 0xe0]);
    expect(inspectAndSanitizeImage(tooBig)).toMatchObject({
      ok: false,
      error: "file_too_large",
    });

    // JPEG with EXIF GPS -> accepted, dimensions extracted, GPS completely stripped!
    const jpegRes = inspectAndSanitizeImage(makeJpegWithExifGps());
    expect(jpegRes.ok).toBe(true);
    if (jpegRes.ok) {
      expect(jpegRes.mimeType).toBe("image/jpeg");
      expect(jpegRes.width).toBe(16);
      expect(jpegRes.height).toBe(12);
      expect(jpegRes.strippedMetadata).toBe(true);
      expect(Buffer.from(jpegRes.sanitizedBytes).toString("utf8")).not.toContain("GPSLatitude");
      expect(Buffer.from(jpegRes.sanitizedBytes).toString("utf8")).not.toContain("Exif");
    }

    // PNG with eXIf + tEXt -> accepted, dimensions extracted, metadata chunks stripped!
    const pngRes = inspectAndSanitizeImage(makePngWithExif());
    expect(pngRes.ok).toBe(true);
    if (pngRes.ok) {
      expect(pngRes.mimeType).toBe("image/png");
      expect(pngRes.width).toBe(24);
      expect(pngRes.height).toBe(18);
      expect(pngRes.strippedMetadata).toBe(true);
      expect(Buffer.from(pngRes.sanitizedBytes).toString("utf8")).not.toContain("GPS_SECRET");
      expect(Buffer.from(pngRes.sanitizedBytes).toString("utf8")).not.toContain("SecretName");
    }
  });

  it("[5.4] scans past every SOS to the real EOI, strips APP1/COM between progressive scans, and drops trailing bytes", () => {
    const sof2 = [0xff, 0xc2, 0x00, 0x0b, 0x08, 0x00, 0x0c, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00];
    const sosHeader = [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00];
    // Entropy data with a byte-stuffed FF00 and an in-scan RST0 marker that must be preserved.
    const scan1 = [0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56];
    const exifPayload = Buffer.from("Exif\0\0GPSLatitude=51.5007,-0.1246", "utf8");
    const app1Len = exifPayload.length + 2;
    const app1 = [0xff, 0xe1, (app1Len >> 8) & 0xff, app1Len & 0xff, ...exifPayload];
    const comment = Buffer.from("SecretCommentBetweenScans", "utf8");
    const com = [0xff, 0xfe, 0x00, comment.length + 2, ...comment];
    const scan2 = [0x78, 0x9a];
    const trailer = Buffer.from("TRAILING_POLYGLOT_<script>", "utf8");
    const jpeg = new Uint8Array([
      0xff,
      0xd8,
      ...sof2,
      ...sosHeader,
      ...scan1,
      ...app1,
      ...com,
      ...sosHeader,
      ...scan2,
      0xff,
      0xd9,
      ...trailer,
    ]);

    const res = inspectAndSanitizeImage(jpeg);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const text = Buffer.from(res.sanitizedBytes).toString("latin1");
    expect(text).not.toContain("GPSLatitude");
    expect(text).not.toContain("Exif");
    expect(text).not.toContain("SecretCommentBetweenScans");
    expect(text).not.toContain("TRAILING_POLYGLOT");
    expect(res.strippedMetadata).toBe(true);
    expect(res.width).toBe(16);
    expect(res.height).toBe(12);
    expect(Array.from(res.sanitizedBytes)).toEqual([
      0xff,
      0xd8,
      ...sof2,
      ...sosHeader,
      ...scan1,
      ...sosHeader,
      ...scan2,
      0xff,
      0xd9,
    ]);

    // A scan that never reaches EOI is refused rather than copied verbatim.
    expect(
      inspectAndSanitizeImage(jpeg.subarray(0, 2 + sof2.length + sosHeader.length + 3)),
    ).toEqual({ ok: false, error: "corrupt_image" });
  });
});

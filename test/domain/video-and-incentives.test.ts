import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ReviewError } from "../../src/domain/errors.ts";
import {
  DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
  generateCouponCode,
  validateIncentiveProgramInput,
} from "../../src/domain/incentives.ts";
import {
  detectMediaKind,
  inspectVideoUpload,
  MAX_VIDEO_BYTES,
  MAX_VIDEOS_PER_REVIEW,
} from "../../src/domain/media-upload.ts";

function bmff(brand = "isom", size = 16) {
  const bytes = Buffer.alloc(16);
  bytes.writeUInt32BE(size);
  bytes.write("ftyp" + brand, 4, "latin1");
  return bytes;
}

const ebml = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

describe("video upload inspection", () => {
  it.each(["isom", "iso2", "mp41", "mp42", "avc1", "M4V ", "M4A ", "MSNV", "dash", "qt  "])(
    "recognizes %s and hashes only the submitted slice",
    (brand) => {
      const bytes = Buffer.concat([Buffer.alloc(3), bmff(brand), Buffer.alloc(7)]).subarray(3, 19);
      expect(detectMediaKind(bytes)).toBe("video");
      expect(inspectVideoUpload(bytes, 16)).toEqual({
        ok: true,
        mimeType: brand === "qt  " ? "video/quicktime" : "video/mp4",
        extension: brand === "qt  " ? "mov" : "mp4",
        byteLength: 16,
        sha256: createHash("sha256").update(bmff(brand)).digest("hex"),
      });
    },
  );

  it("requires a complete WebM identifier within the first 64 bytes", () => {
    const webm = Buffer.concat([ebml, Buffer.alloc(56), Buffer.from("webm")]);
    expect(detectMediaKind(webm)).toBe("video");
    expect(inspectVideoUpload(webm)).toMatchObject({
      ok: true,
      mimeType: "video/webm",
      extension: "webm",
    });
    for (const data of [
      Buffer.concat([ebml, Buffer.alloc(57), Buffer.from("webm")]),
      Buffer.concat([ebml, Buffer.from("matroska")]),
      Buffer.from("webm"),
    ]) {
      expect(inspectVideoUpload(data).ok).toBe(false);
      expect(detectMediaKind(data)).toBe("unknown");
    }
  });

  it("enforces the upload limits before sniffing", () => {
    expect(MAX_VIDEO_BYTES).toBe(50 * 1024 * 1024);
    expect(MAX_VIDEOS_PER_REVIEW).toBe(1);
    expect(inspectVideoUpload(Buffer.alloc(0))).toEqual({ ok: false, error: "empty_file" });
    expect(inspectVideoUpload(Buffer.alloc(17), 16)).toEqual({
      ok: false,
      error: "file_too_large",
    });
    expect(inspectVideoUpload(new Uint8Array(MAX_VIDEO_BYTES + 1))).toEqual({
      ok: false,
      error: "file_too_large",
    });
  });

  it("rejects truncated or impossible boxes and unsupported brands", () => {
    for (const bytes of [
      bmff("isom", 11),
      bmff("isom", 17),
      bmff("isom", 0xffffffff),
      bmff("isom", 12).subarray(0, 15),
    ]) {
      expect(inspectVideoUpload(bytes)).toEqual({ ok: false, error: "corrupt_video" });
    }
    expect(inspectVideoUpload(bmff("isom", 12)).ok).toBe(true);
    expect(inspectVideoUpload(bmff("heic"))).toEqual({
      ok: false,
      error: "unsupported_media_type",
    });
  });

  it.each(["<html>", "<ScRiPt>", "<svg/>", "PK\x03\x04", "\x7fELF", "%PDF-1.4"])(
    "refuses embedded or leading foreign signature %j",
    (marker) => {
      const foreign = Buffer.from(marker);
      expect(inspectVideoUpload(Buffer.concat([foreign, bmff()])).ok).toBe(false);
      for (const video of [bmff(), Buffer.concat([ebml, Buffer.from("webm")])]) {
        const data = Buffer.concat([video, Buffer.alloc(65534 - video.length), foreign]);
        expect(inspectVideoUpload(data).ok).toBe(false);
      }
    },
  );

  it("distinguishes images from video", () => {
    for (const bytes of [
      Buffer.from("ffd8ffe0", "hex"),
      Buffer.from("89504e470d0a1a0a" + "00".repeat(16), "hex"),
      Buffer.from("RIFF....WEBPVP8 "),
    ]) {
      expect(detectMediaKind(bytes)).toBe("image");
      expect(inspectVideoUpload(bytes).ok).toBe(false);
    }
    expect(detectMediaKind(Buffer.from("ftypisom"))).toBe("unknown");
  });
});

const program = {
  enabled: true,
  rewardType: "percentage_off",
  rewardValue: 10,
  codePrefix: "THANKS",
  expiresInDays: 30,
  requireMedia: false,
  disclosureText: DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
};

describe("incentive programs", () => {
  it.each([
    "minRating",
    "min_rating",
    "positiveOnly",
    "positive_only",
    "ratingThreshold",
    "rating_threshold",
    "requirePositive",
    "require_positive",
    "sentiment",
    "minStars",
    "min_stars",
  ])("rejects %s regardless of nesting or value", (key) => {
    for (const payload of [
      { ...program, [key]: false },
      { rules: [{ nested: { [key]: null } }] },
    ]) {
      expect(() => validateIncentiveProgramInput(payload)).toThrowError(
        new ReviewError("invalid_command", { reason: "rating_gated_incentive_forbidden" }),
      );
    }
  });
  it("normalizes absent optional fields and validates all three reward types", () => {
    expect(validateIncentiveProgramInput(program)).toEqual({
      ...program,
      minOrderCents: null,
      currencyCode: null,
    });
    for (const input of [
      { rewardType: "free_shipping", rewardValue: 0 },
      { rewardType: "fixed_amount_off", rewardValue: 100_000, currencyCode: "USD" },
      {
        rewardType: "percentage_off",
        rewardValue: 95,
        minOrderCents: 0,
        expiresInDays: 365,
        requireMedia: true,
      },
    ]) {
      expect(validateIncentiveProgramInput({ ...program, ...input })).toMatchObject(input);
    }
  });
  it.each([
    { enabled: 1 },
    { rewardType: "other" },
    { rewardValue: 0 },
    { rewardValue: 96 },
    { rewardValue: 100 },
    { rewardValue: 1.5 },
    { currencyCode: "USD" },
    { rewardType: "fixed_amount_off" },
    { rewardType: "fixed_amount_off", currencyCode: "usd" },
    { rewardType: "fixed_amount_off", currencyCode: "ZZZ" },
    { rewardType: "fixed_amount_off", currencyCode: "USD", rewardValue: 100_001 },
    { rewardType: "free_shipping", rewardValue: 1 },
    { requireMedia: "yes" },
    { minOrderCents: -1 },
    { minOrderCents: 2.5 },
    { expiresInDays: 0 },
    { expiresInDays: 366 },
    { codePrefix: "A" },
    { codePrefix: "a-b" },
    { codePrefix: "A".repeat(13) },
    { disclosureText: "short" },
    { disclosureText: " ".repeat(8) },
    { disclosureText: "x".repeat(241) },
    { disclosureText: "Thanks\nfor reviewing" },
    { disclosureText: "<b>Thank you</b>" },
  ])("rejects invalid terms %j", (input) => {
    expect(() => validateIncentiveProgramInput({ ...program, ...input })).toThrowError(ReviewError);
  });
  it("generates independent coupon codes with an unambiguous suffix", () => {
    const codes = Array.from({ length: 8 }, () => generateCouponCode("SAVE10"));
    for (const code of codes)
      expect(code).toMatch(/^SAVE10-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
    expect(new Set(codes).size).toBeGreaterThan(1);
  });
});

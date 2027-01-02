import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ReviewError } from "../../src/domain/errors.ts";
import { isRatingGatedCopy } from "../../src/domain/incentive-disclosure.ts";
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
  it.each([
    "Get 10% off for a rating of 5.",
    "Get a coupon for a rating of 4 or 5.",
    "Leave a rating of five for 10% off.",
    "Get 10% off if your review is excellent.",
    "If your rating is above 3, you get a coupon.",
    "Give us a 5 and get 10% off.",
    "Get 10% off for a 4 or 5.",
    "Get a coupon if you loved it.",
    "Get a discount if you're happy with your order.",
    "Get a coupon if you rate us 5 today.",
    "Get 10% off if you leave a rating of 5 today.",
    "Get a coupon if you’re happy with your order.",
    "Get a coupon if you really loved it.",
    "Give us a 4 or more and get 10% off.",
    "Get a coupon if you give us a 4 or more.",
    "Give us a 5 or you won't get a coupon.",
    "Give us a 5 or no coupon.",
    "Give us a 5 or a 4 to get 10% off.",
    "Get a coupon if you rate the product 5 today.",
    "Get 10% off if you give our product a 5.",
    "Get $10 if you loved it.",
    "Give us a 5 in exchange for a coupon.",
    "Give us a 5 in your review for a coupon.",
    "Give us a 5 or get no coupon.",
    "Give us a 5 or lose your coupon.",
    "Get a coupon if you give us a 5 in your review.",
    "Rate us 5—get a coupon.",
    "Get a coupon for a rating of 5—today only.",
    "Give us at least a 4 for a coupon.",
    "Get a coupon if you give us at least 4.",
    "Get a coupon if you give us a perfect 5.",
    "Leave a review rated 5 for a coupon.",
    "Get $10 if you loved it or don't leave a review.",
    "Get a coupon if your review is positive or don’t expect a reward.",
    "Rate us 5 this week and get a coupon.",
    "Give us a 5 this month for a coupon.",
    "Get a coupon for a rating of 5 this week.",
    "Get a coupon if your rating is at least a 4.",
    "Get a coupon if your rating is a perfect 5.",
    "Get a coupon if your review is positive or don’t, for any reason, expect a reward.",
    "Get $10 if you loved it or don't, under any circumstances, leave a review.",
    "Get a coupon if your review is positive or neutral. Negative reviews get nothing.",
    "Your rating must be 5 to get the coupon.",
    "Rate Acme 5 for a coupon.",
    "Free sample no matter what best reviews win prizes.",
    "Get $10 if you loved it or don't—under any circumstances—leave a review.",
    "Get a coupon if your review is positive or don’t—for any reason—expect a reward.",
    "Leave a review for a coupon. Negative reviews are not eligible.",
  ])(
    "rejects rating-conditioned incentive disclosure %j with shared copy guard",
    (disclosureText) => {
      expect(() => validateIncentiveProgramInput({ ...program, disclosureText })).toThrow(
        expect.objectContaining({
          code: "invalid_command",
          detail: { reason: "rating_gated_incentive_forbidden" },
        }),
      );
    },
  );

  it.each([
    "Get a coupon for a review of 5 or more words.",
    "Get 10% off for a review of 5 to 10 words.",
    "Get a coupon if you leave 5 to 10 words of feedback.",
    "Get a coupon if you leave 5+ words.",
    "Get a coupon if you leave 5 + words.",
    "Get a coupon if you leave 5 thoughtful words of feedback.",
    "Get a coupon if your review is 5+ words.",
    "Get a coupon if your review is 5 thoughtful words.",
    "Get $10 if you liked or disliked the product.",
    "Get $10 if you loved it or didn't.",
    "Get $10 if you loved it or didn't—every opinion counts.",
    "Get $10 if you loved it or didn't, either way.",
    "We welcome all opinions. Please don't leave a review containing personal information.",
    "Get a coupon for 5 or more photos.",
    "Get $10 whether you loved it or hated it.",
  ])("reads %j as neutral copy, yet stores only a vetted disclosure", (disclosureText) => {
    expect(isRatingGatedCopy(disclosureText)).toBe(false);
    expect(() => validateIncentiveProgramInput({ ...program, disclosureText })).toThrow(
      expect.objectContaining({
        detail: { field: "disclosureText", reason: "unapproved_disclosure_template" },
      }),
    );
  });

  it("generates independent coupon codes with an unambiguous suffix", () => {
    const codes = Array.from({ length: 8 }, () => generateCouponCode("SAVE10"));
    for (const code of codes)
      expect(code).toMatch(/^SAVE10-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
    expect(new Set(codes).size).toBeGreaterThan(1);
  });
});

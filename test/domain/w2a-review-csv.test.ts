import { describe, expect, it } from "vitest";
import {
  REVIEW_CSV_HEADER,
  reviewCsvLine,
  type ReviewCsvRecord,
} from "../../src/domain/review-export.ts";

const base: ReviewCsvRecord = {
  reviewId: "3f0c8a64-8d0e-4a51-9b38-2b0f9f1f2a11",
  productId: "mug",
  productTitle: "Blue mug",
  state: "published",
  rating: 4,
  verifiedBuyer: true,
  authorDisplayName: "Sam",
  title: "Warm",
  body: "Keeps tea warm.",
  submittedAt: new Date("2026-11-01T10:00:00.000Z"),
  publishedAt: new Date("2026-11-02T08:30:00.000Z"),
  replyBody: null,
  replyPostedAt: null,
  helpfulYes: 3,
  helpfulNo: 0,
  mediaUrls: [],
};

/** A minimal RFC 4180 reader, so each test checks what a spreadsheet would load. */
function parse(csv: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i]!;
    if (quoted && c === '"' && csv[i + 1] === '"') {
      field += '"';
      i++;
    } else if (quoted) {
      if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') {
      quoted = true;
    } else if (c === ",") {
      record.push(field);
      field = "";
    } else if (c === "\r" && csv[i + 1] === "\n") {
      record.push(field);
      records.push(record);
      record = [];
      field = "";
      i++;
    } else {
      field += c;
    }
  }
  expect(field).toBe("");
  expect(record).toEqual([]);
  return records;
}

describe("W2-A review CSV formatting", () => {
  it("writes the header in the agreed column order and one CRLF record per review", () => {
    const [header, row] = parse(REVIEW_CSV_HEADER + reviewCsvLine(base));
    expect(header).toEqual([
      "review_id",
      "product_id",
      "product_title",
      "state",
      "rating",
      "verified_buyer",
      "author_display_name",
      "title",
      "body",
      "submitted_at",
      "published_at",
      "reply_body",
      "reply_posted_at",
      "helpful_yes",
      "helpful_no",
      "media_urls",
    ]);
    expect(row).toEqual([
      base.reviewId,
      "mug",
      "Blue mug",
      "published",
      "4",
      "true",
      "Sam",
      "Warm",
      "Keeps tea warm.",
      "2026-11-01T10:00:00.000Z",
      "2026-11-02T08:30:00.000Z",
      "",
      "",
      "3",
      "0",
      "",
    ]);
  });

  it("quotes commas, quotes, CR and LF and doubles inner quotes", () => {
    const line = reviewCsvLine({
      ...base,
      title: 'He said "fine", then left',
      body: "line one\nline two\r\nline three\rend",
      authorDisplayName: "plain",
    });
    expect(line).toContain('"He said ""fine"", then left"');
    expect(line).toContain('"line one\nline two\r\nline three\rend"');
    expect(line.endsWith("\r\n")).toBe(true);
    const [row] = parse(line);
    expect(row![7]).toBe('He said "fine", then left');
    expect(row![8]).toBe("line one\nline two\r\nline three\rend");
    expect(row![6]).toBe("plain");
  });

  it("neutralizes every text cell a spreadsheet would run as a formula", () => {
    for (const start of ["=", "+", "-", "@", "\t", "\r"]) {
      const text = `${start}HYPERLINK("https://evil.example","x")`;
      const [row] = parse(
        reviewCsvLine({
          ...base,
          title: text,
          body: text,
          authorDisplayName: text,
          productTitle: text,
          replyBody: text,
          replyPostedAt: new Date("2026-11-03T00:00:00.000Z"),
        }),
      );
      for (const index of [2, 6, 7, 8, 11]) expect(row![index]).toBe(`'${text}`);
    }
    const [plain] = parse(reviewCsvLine({ ...base, body: "a = b, mid-text is fine" }));
    expect(plain![8]).toBe("a = b, mid-text is fine");
  });

  it("joins media URLs with a space and leaves absent values empty", () => {
    const [row] = parse(
      reviewCsvLine({
        ...base,
        productId: null,
        productTitle: null,
        authorDisplayName: null,
        title: null,
        publishedAt: null,
        verifiedBuyer: false,
        mediaUrls: ["https://r.example/v1/k/media/a", "https://r.example/v1/k/media/b"],
      }),
    );
    expect(row![1]).toBe("");
    expect(row![2]).toBe("");
    expect(row![5]).toBe("false");
    expect(row![10]).toBe("");
    expect(row![15]).toBe("https://r.example/v1/k/media/a https://r.example/v1/k/media/b");
  });
});

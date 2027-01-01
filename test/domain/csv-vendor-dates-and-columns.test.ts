import { describe, expect, it } from "vitest";
import {
  normalizeJudgemeRecord,
  normalizeOkendoRecord,
  normalizeYotpoRecord,
} from "../../src/domain/csv-vendors.ts";

describe("vendor dates and columns", () => {
  it("marks a date cell that is present but unreadable, and leaves an empty one alone", () => {
    const judgeme = { rating: "5", body: "Good", id: "j1", product_id: "1" };
    const okendo = { rating: "5", body: "Good", productid: "1" };
    const yotpo = { review_score: "5", review_content: "Good", product_id: "1" };

    expect(normalizeJudgemeRecord({ ...judgeme, review_date: "someday" })?.invalidDate).toBe(true);
    expect(normalizeOkendoRecord({ ...okendo, datecreated: "someday" })?.invalidDate).toBe(true);
    expect(normalizeYotpoRecord({ ...yotpo, review_creation_date: "someday" })?.invalidDate).toBe(
      true,
    );

    expect(normalizeJudgemeRecord({ ...judgeme, review_date: "2026-03-01" })?.invalidDate).toBe(
      undefined,
    );
    expect(normalizeJudgemeRecord({ ...judgeme, review_date: "" })?.invalidDate).toBe(undefined);
  });

  it("reads an Okendo reviewer's address from any of its column names", () => {
    const base = { rating: "5", body: "Good", productid: "1" };
    expect(normalizeOkendoRecord({ ...base, revieweremail: "a@example.org" })?.authorEmail).toBe(
      "a@example.org",
    );
    expect(normalizeOkendoRecord({ ...base, reviewer_email: "b@example.org" })?.authorEmail).toBe(
      "b@example.org",
    );
    expect(
      normalizeOkendoRecord({
        ...base,
        email: "c@example.org",
        reviewer_email: "b@example.org",
      })?.authorEmail,
    ).toBe("c@example.org");
  });

  it("reads Okendo pictures written as a JSON list", () => {
    const row = normalizeOkendoRecord({
      rating: "5",
      body: "Good",
      productid: "1",
      imageurls: '["https://a.example.com/1.jpg", {"url": "https://a.example.com/2.jpg"}]',
    });
    expect(row?.imageUrls).toEqual(["https://a.example.com/1.jpg", "https://a.example.com/2.jpg"]);
  });
});

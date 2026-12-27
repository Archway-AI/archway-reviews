import { expect, it } from "vitest";
import { parseJudgemeCsv, parseOkendoCsv, parseYotpoCsv } from "../../src/domain/import-key.ts";

it.each([
  ["2026-02-28 UTC", "2026-02-28T00:00:00.000Z"],
  ["2026-02-28Z", "2026-02-28T00:00:00.000Z"],
  ["2026-02-28 15:30:45 GMT", "2026-02-28T15:30:45.000Z"],
  ["2026-02-28 GMT-04", "2026-02-28T04:00:00.000Z"],
  ["2026-02-28 15:30:45 GMT+01:00", "2026-02-28T14:30:45.000Z"],
  ["2026-02-28 15:30:45  utc", "2026-02-28T15:30:45.000Z"],
  ["2024-02-29", "2024-02-29T00:00:00.000Z"],
  ["2024-02-29 15:20", "2024-02-29T15:20:00.000Z"],
  ["2024-02-29 15:20:30 UTC", "2024-02-29T15:20:30.000Z"],
  ["2024-02-29T15:20:30.8Z", "2024-02-29T15:20:30.800Z"],
  ["2024-02-29T23:50:55.987654-00:30", "2024-03-01T00:20:55.987Z"],
  ["2024-03-01 05:20:30 +0545", "2024-02-29T23:35:30.000Z"],
] as const)("keeps the UTC instant of a review and a reply dated %s", (source, utc) => {
  const rows = parseOkendoCsv(
    `rating,body,status,dateCreated,reply,replyDateCreated\n1,Loose lid,approved,${source},Thanks,${source}`,
  );
  expect(rows).toMatchObject([{ submittedAt: new Date(utc), replyDate: new Date(utc) }]);
  expect(
    parseYotpoCsv(
      `Review ID,Product ID,Review Score,Review Content,Review Creation Date,Published\n7,9,5,,${source},true`,
    ),
  ).toMatchObject([{ submittedAt: new Date(utc), ratingOnly: true }]);
});

it.each([
  "2026-02-29",
  "2026-02-29 UTC",
  "2026-02-29Z",
  "2026-02-29 15:30:45 GMT",
  "2026-02-28 15:30:45 GMT+01:60",
  "2026-02-28 GMT-24",
  "2026-02-28Z+01",
  "2026-04-31T11:20:00.500Z",
  "2024-02-29T24:00:00Z",
  "2026-03-01T10:00:00+01:60",
  "2026-03-01T10:00:00+24",
  "2026-03-01-01",
  "02/03/2026",
  "123",
])("never uses %s as a date for a rating-only review or a reply", (date) => {
  expect(
    parseYotpoCsv(
      `Review ID,Product ID,Review Score,Review Content,Review Creation Date,Published\n7,9,5,,${date},true`,
    ),
  ).toEqual([]);
  expect(
    parseJudgemeCsv(
      `id,product_id,rating,body,review_date,reply,reply_date,curated\n7,9,1,Loose lid,${date},Thanks,${date},ok`,
    ),
  ).toMatchObject([{ submittedAt: new Date(0), replyDate: null }]);
});

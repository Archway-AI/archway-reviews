import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { CLI_EXIT_CODES } from "../../src/cli/reviews-cli.ts";

const BIN = fileURLToPath(new URL("../../src/cli/reviews-cli-main.ts", import.meta.url));

const example = (name: string) =>
  fileURLToPath(new URL(`../../examples/sample-${name}.csv`, import.meta.url));

const dir = mkdtempSync(join(tmpdir(), "archway-migrate-preview-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let files = 0;
function csvFile(text: string): string {
  const path = join(dir, `export-${++files}.csv`);
  writeFileSync(path, text);
  return path;
}

// The real binary with only PATH set: no DATABASE_URL, API URL or log sink, so none is needed.
function preview(...argv: string[]) {
  const run = spawnSync(process.execPath, [BIN, "migrate", "preview", ...argv], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  return { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
}

async function previewJson(...argv: string[]) {
  const result = preview(...argv, "--json");
  expect(result.exitCode, result.stdout).toBe(CLI_EXIT_CODES.OK);
  return JSON.parse(result.stdout);
}

const NEXT = "Import into your running instance via Studio -> Import or POST /v1/admin/imports";

const SAMPLES = {
  judgeme: {
    formatLabel: "Judge.me",
    totalRows: 10,
    readyReviews: 10,
    publishedReviews: 9,
    heldBackReviews: 1,
    skippedRows: 0,
    invalidDates: 0,
    stars: { 5: 4, 4: 3, 3: 1, 2: 1, 1: 1 },
    verifiedBuyerClaims: 9,
    photos: 5,
    videos: 0,
    replies: { total: 4, public: 4, restricted: 0 },
    customAttributes: [],
  },
  okendo: {
    formatLabel: "Okendo",
    totalRows: 10,
    readyReviews: 10,
    publishedReviews: 9,
    heldBackReviews: 1,
    skippedRows: 0,
    invalidDates: 0,
    stars: { 5: 3, 4: 3, 3: 2, 2: 1, 1: 1 },
    verifiedBuyerClaims: 10,
    photos: 4,
    videos: 0,
    replies: { total: 3, public: 3, restricted: 0 },
    customAttributes: [
      { key: "recommended", label: "Would recommend", reviews: 10 },
      { key: "fit", label: "Fit", reviews: 3 },
      { key: "scent_strength", label: "Scent strength", reviews: 3 },
      { key: "skin_type", label: "Skin type", reviews: 3 },
    ],
  },
  yotpo: {
    formatLabel: "Yotpo",
    totalRows: 10,
    readyReviews: 10,
    publishedReviews: 9,
    heldBackReviews: 1,
    skippedRows: 0,
    invalidDates: 0,
    stars: { 5: 4, 4: 3, 3: 1, 2: 1, 1: 1 },
    verifiedBuyerClaims: 9,
    photos: 5,
    videos: 0,
    replies: { total: 4, public: 4, restricted: 0 },
    customAttributes: [
      { key: "age_range", label: "Age range", reviews: 9 },
      { key: "skin_concern", label: "Skin concern", reviews: 3 },
    ],
  },
} as const;

describe("migrate preview on the bundled sample exports", () => {
  it.each(Object.entries(SAMPLES))("counts %s with the format detected", async (format, counts) => {
    expect(await previewJson(example(format))).toEqual({
      schema_version: "1",
      file: `sample-${format}.csv`,
      format,
      formatDetected: true,
      productReviews: counts.readyReviews,
      storeReviews: 0,
      skippedByReason: {},
      skippedExamples: [],
      next: NEXT,
      ...counts,
    });
  });

  it.each(Object.keys(SAMPLES))(
    "gives %s the same counts with an explicit --format",
    async (format) => {
      const detected = await previewJson(example(format));
      const explicit = await previewJson(example(format), "--format", format);
      expect(explicit).toEqual({ ...detected, formatDetected: false });
    },
  );

  it("prints a terminal summary with star bars and the next step", async () => {
    const result = preview(example("okendo"));
    expect(result.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(result.stderr).toBe("");
    const lines = result.stdout.split("\n");
    expect(lines).toContain("  File                    sample-okendo.csv");
    expect(lines).toContain("  Format                  Okendo (okendo, detected from the header)");
    expect(lines).toContain("  CSV rows                10");
    expect(lines).toContain("  Ready to import         10 (9 marked published, 1 held back)");
    expect(lines).toContain("  Skipped                 0");
    expect(lines).toContain("  Invalid dates           0");
    expect(lines).toContain(`  5★  ${"#".repeat(30)}  3`);
    expect(lines).toContain(`  3★  ${"#".repeat(20)}${".".repeat(10)}  2`);
    expect(lines).toContain(`  1★  ${"#".repeat(10)}${".".repeat(20)}  1`);
    expect(lines).toContain("  Verified buyer claims   10");
    expect(lines).toContain("  Photos found            4");
    expect(lines).toContain("  Videos found            0");
    expect(lines).toContain("  Merchant replies        3 (3 public, 0 held back)");
    expect(lines).toContain(
      "  Custom attributes       Would recommend (10), Fit (3), Scent strength (3), Skin type (3)",
    );
    expect(lines).toContain(`Next: ${NEXT}`);
  });

  it("shows a file read with the wrong --format as skipped rows, not reviews", async () => {
    const result = await previewJson(example("yotpo"), "--format", "judgeme");
    expect(result).toMatchObject({
      format: "judgeme",
      readyReviews: 0,
      skippedRows: 10,
      skippedByReason: { invalid_rating: 10 },
    });
    expect(result.skippedExamples).toHaveLength(5);
  });
});

describe("migrate preview on malformed rows", () => {
  const header =
    "id,title,body,rating,review_date,curated,reviewer_name,reviewer_email,product_id,product_handle,reply,reply_is_public,video_url";
  const good = "jm-1,Good,Nice mug,5,2026-01-02 10:00:00 UTC,ok,Ann,ann@example.com,1,mug";

  it("skips bad dates, bad scores and incomplete rows, and names each one's row", async () => {
    const file = csvFile(
      [
        header,
        `${good},Thanks Ann,false,https://example.com/v/ann.mp4`,
        "jm-2,Bad date,Nice mug,4,31/31/2026,ok,Bo,bo@example.com,1,mug,,,",
        "jm-3,Half star,Nice mug,4.5,2026-01-02 10:00:00 UTC,ok,Cy,cy@example.com,1,mug,,,",
        "jm-4,No score,Nice mug,,2026-01-02 10:00:00 UTC,ok,Di,di@example.com,1,mug,,,",
        ",No text,,3,2026-01-02 10:00:00 UTC,ok,Ed,ed@example.com,1,mug,,,",
        "jm-6,Another date,Nice mug,2,yesterday,ok,Flo,flo@example.com,1,mug,,,",
        "jm-7,Six stars,Nice mug,6,2026-01-02 10:00:00 UTC,ok,Gus,gus@example.com,1,mug,,,",
        "jm-8,Good too,Nice mug,4,2026-01-03 10:00:00 UTC,spam,Hal,hal@example.com,1,mug,,,",
      ].join("\n"),
    );
    expect(await previewJson(file)).toMatchObject({
      format: "judgeme",
      totalRows: 8,
      readyReviews: 2,
      publishedReviews: 1,
      heldBackReviews: 1,
      skippedRows: 6,
      invalidDates: 2,
      skippedByReason: { invalid_date: 2, invalid_rating: 3, incomplete_review: 1 },
      skippedExamples: [
        { row: 3, reason: "invalid_date" },
        { row: 4, reason: "invalid_rating" },
        { row: 5, reason: "invalid_rating" },
        { row: 6, reason: "incomplete_review" },
        { row: 7, reason: "invalid_date" },
      ],
      stars: { 5: 1, 4: 1, 3: 0, 2: 0, 1: 0 },
      videos: 1,
      replies: { total: 1, public: 0, restricted: 1 },
    });

    const text = preview(file).stdout;
    expect(text).toContain("    row 3: invalid_date\n");
    expect(text).toContain("    and 1 more\n");
    expect(text).toContain("  Invalid dates           2\n");
  });

  it.each([
    ["an unknown header", "foo,bar\n1,2\n", "UNKNOWN_FORMAT", "Could not tell which app"],
    [
      "a header two apps share",
      "picture_urls,datecreated,rating,body\nx,2026-01-01,5,hi\n",
      "AMBIGUOUS_FORMAT",
      "more than one app (judgeme, okendo)",
    ],
  ])("refuses to guess the format of %s", async (_name, csv, code, message) => {
    const file = csvFile(csv);
    const json = preview(file, "--json");
    expect(json.exitCode).toBe(CLI_EXIT_CODES.DRIFT_OR_USAGE);
    const { error } = JSON.parse(json.stdout);
    expect(error.code).toBe(code);
    expect(error.message).toContain(message);
    expect(error.message).toContain(
      "judgeme, okendo, yotpo, loox, junip, klaviyo, reviewsio, trustpilot, powerreviews_csv",
    );

    const human = preview(file);
    expect(human).toEqual({
      exitCode: CLI_EXIT_CODES.DRIFT_OR_USAGE,
      stdout: "",
      stderr: `${error.message}\n`,
    });
  });

  it.each([
    [
      "stray quotes",
      `${header}\njm-1,A,b"c,5,2026-01-01,ok,,,1,mug,,,\n`,
      "INVALID_CSV",
      "csv_invalid_quotes",
    ],
    ["a header and no rows", `${header}\n`, "EMPTY_FILE", "no review rows"],
    ["an empty file", "", "EMPTY_FILE", "no review rows"],
  ])("fails cleanly on %s", async (_name, csv, code, message) => {
    const result = preview(csvFile(csv), "--format", "judgeme", "--json");
    expect(result.exitCode).toBe(CLI_EXIT_CODES.VALIDATION_OR_AUDIT);
    const { error } = JSON.parse(result.stdout);
    expect(error.code).toBe(code);
    expect(error.message).toContain(message);
  });

  it("rejects a missing file, an unknown --format and a missing path", async () => {
    const missing = preview(join(dir, "absent.csv"), "--json");
    expect(missing.exitCode).toBe(CLI_EXIT_CODES.NOT_FOUND);
    expect(JSON.parse(missing.stdout).error.code).toBe("FILE_NOT_FOUND");

    const format = preview(example("yotpo"), "--format", "stamped");
    expect(format.exitCode).toBe(CLI_EXIT_CODES.DRIFT_OR_USAGE);
    expect(format.stderr).toContain("Unknown --format stamped");

    const usage = preview();
    expect(usage.exitCode).toBe(CLI_EXIT_CODES.DRIFT_OR_USAGE);
    expect(usage.stderr).toContain("Usage: archway-reviews migrate preview <export.csv>");
  });
});

describe("migrate preview detects every supported export", () => {
  it.each([
    [
      "loox",
      "id,status,rating,email,img,nickname,review,productid,date\nlx-1,published,5,a@example.com,https://example.com/a.jpg,Ann,Great,1,2026-03-04",
    ],
    [
      "junip",
      "id,state,rating,customer_name,customer_email,body,product_id,created_at\njp-1,published,5,Ann,a@example.com,Great,1,2026-03-04",
    ],
    [
      "klaviyo",
      "id,status,rating,author,email,content,product_id,created_at,public_reply\nkl-1,published,5,Ann,a@example.com,Great,1,2026-03-04,",
    ],
    [
      "reviewsio",
      "product_review_id,status,rating,author,email,review,product_id,date_created\nrv-1,published,5,Ann,a@example.com,Great,1,2026-03-04",
    ],
    [
      "trustpilot",
      "review_id,status,stars,text,consumer_name,consumer_email,created_at\ntp-1,published,5,Great,Ann,a@example.com,2026-03-04",
    ],
    [
      "powerreviews_csv",
      "review_id,status,page_id,rating,headline,comments,nickname,created_date\npr-1,published,1,5,Nice,Great,Ann,2026-03-04",
    ],
  ])("reads a %s export", async (format, csv) => {
    expect(await previewJson(csvFile(csv))).toMatchObject({
      format,
      formatDetected: true,
      totalRows: 1,
      readyReviews: 1,
      stars: { 5: 1 },
    });
  });
});

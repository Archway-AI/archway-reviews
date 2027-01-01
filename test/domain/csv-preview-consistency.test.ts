// The CLI preview, Studio's browser file check and the server preview read one CSV the same way:
// the same ready and skipped counts, the same skip reasons, and the same refusal of a file whose
// rows do not match its header.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkFile } from "../../apps/admin/src/studio/views/importing/file-check.ts";
import { previewMigration } from "../../src/cli/migrate-preview.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService, type CsvImportFormat } from "../../src/service/importers.ts";
import { createWorld, type World } from "../support/world.ts";

type Flagship = "yotpo" | "judgeme" | "okendo";

const SAMPLES: Record<Flagship, string> = {
  yotpo: readFileSync(new URL("../../examples/sample-yotpo.csv", import.meta.url), "utf8"),
  judgeme: readFileSync(new URL("../../examples/sample-judgeme.csv", import.meta.url), "utf8"),
  okendo: readFileSync(new URL("../../examples/sample-okendo.csv", import.meta.url), "utf8"),
};
const sample = (name: Flagship) => SAMPLES[name];

const IMPORT_FORMAT: Record<Flagship, CsvImportFormat> = {
  yotpo: "yotpo_csv",
  judgeme: "judgeme_csv",
  okendo: "okendo_csv",
};

/** Header, then rows: a clean one, a bad date, a half star, no score, an unknown status. */
const SYNTHETIC: Record<Flagship, { header: string; rows: string[]; status: string }> = {
  yotpo: {
    header:
      "Review ID,Product ID,Review Score,Review Content,Review Creation Date,Comment Content,Review Status",
    status: "Review Status",
    rows: [
      "y1,101,5,Great kettle.,2026-01-02 10:00:00 UTC,Thanks for writing.,Published",
      "y2,101,4,Bad date.,31/31/2026,,Published",
      "y3,101,4.5,Half star.,2026-01-02 10:00:00 UTC,,Published",
      "y4,101,,No score.,2026-01-02 10:00:00 UTC,,Published",
      "y5,101,3,Unknown status.,2026-01-02 10:00:00 UTC,,mystery_state",
    ],
  },
  judgeme: {
    header: "id,product_id,rating,body,review_date,reply,status",
    status: "status",
    rows: [
      "j1,101,5,Great kettle.,2026-01-02 10:00:00 UTC,Thanks for writing.,published",
      "j2,101,4,Bad date.,31/31/2026,,published",
      "j3,101,4.5,Half star.,2026-01-02 10:00:00 UTC,,published",
      "j4,101,,No score.,2026-01-02 10:00:00 UTC,,published",
      "j5,101,3,Unknown status.,2026-01-02 10:00:00 UTC,,mystery_state",
    ],
  },
  okendo: {
    header: "reviewId,productId,rating,body,dateCreated,reply,attribute_Fit,isRecommended,status",
    status: "status",
    rows: [
      "o1,shopify-101,5,Great kettle.,2026-01-02T10:00:00.000Z,Thanks for writing.,True to size,true,approved",
      "o2,shopify-101,4,Bad date.,31/31/2026,,,,approved",
      "o3,shopify-101,4.5,Half star.,2026-01-02T10:00:00.000Z,,,,approved",
      "o4,shopify-101,,No score.,2026-01-02T10:00:00.000Z,,,,approved",
      "o5,shopify-101,3,Unknown status.,2026-01-02T10:00:00.000Z,,Runs small,false,mystery_state",
    ],
  },
};

const synthetic = (format: Flagship) =>
  [SYNTHETIC[format].header, ...SYNTHETIC[format].rows].join("\n");

/** The same file without its status column, the last one. */
const withoutStatus = (format: Flagship) =>
  synthetic(format)
    .split("\n")
    .map((line) => line.slice(0, line.lastIndexOf(",")))
    .join("\n");

/** One data row with a cell more than the header. */
const extraColumn = (format: Flagship) =>
  [
    SYNTHETIC[format].header,
    `${SYNTHETIC[format].rows[0]},surplus`,
    ...SYNTHETIC[format].rows.slice(1),
  ].join("\n");

interface Counts {
  readonly ready: number;
  readonly skipped: number;
  readonly published: number;
  readonly reasons: Readonly<Record<string, number>>;
}

const tally = (reasons: readonly string[]) =>
  reasons.reduce<Record<string, number>>((all, reason) => {
    all[reason] = (all[reason] ?? 0) + 1;
    return all;
  }, {});

async function cli(format: Flagship, text: string): Promise<Counts> {
  const p = await previewMigration(text, { file: "export.csv", format });
  return {
    ready: p.readyReviews,
    skipped: p.skippedRows,
    published: p.publishedReviews,
    reasons: p.skippedByReason as Record<string, number>,
  };
}

async function studio(format: Flagship, text: string): Promise<Counts> {
  const r = await checkFile(format, text, new AbortController().signal);
  return {
    ready: r.ready,
    skipped: r.skipped,
    published: r.published,
    reasons: r.skippedByReason as Record<string, number>,
  };
}

describe("one CSV, three previews", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
  const server = () =>
    createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: () => "101",
      verifyOrderMatch: async () => false,
    });

  async function serverPreview(format: Flagship, text: string): Promise<Counts> {
    const { id: tenantId } = await w.tenant();
    const { rows } = await server().previewCsv!(tenantId, IMPORT_FORMAT[format], text);
    const rejected = rows.filter((row) => row.action === "reject");
    return {
      ready: rows.length - rejected.length,
      skipped: rejected.length,
      published: rows.filter((row) => row.action === "create").length,
      reasons: tally(rejected.map((row) => row.reason)),
    };
  }

  const FILES: readonly [string, (format: Flagship) => string][] = [
    ["the bundled sample", sample],
    ["bad dates, scores and statuses", synthetic],
    ["no status column", withoutStatus],
  ];

  describe.each(["yotpo", "judgeme", "okendo"] as const)("%s", (format) => {
    it.each(FILES)("agrees on %s", async (_name, file) => {
      const text = file(format);
      const [fromCli, fromStudio, fromServer] = await Promise.all([
        cli(format, text),
        studio(format, text),
        serverPreview(format, text),
      ]);
      expect(fromStudio).toEqual(fromCli);
      expect(fromServer).toEqual(fromCli);
    });

    it("skips bad rows with the server's reason codes", async () => {
      expect(await cli(format, synthetic(format))).toEqual({
        ready: 2,
        skipped: 3,
        published: 1,
        reasons: { invalid_date: 1, invalid_rating: 2 },
      });
      expect(await cli(format, withoutStatus(format))).toMatchObject({ ready: 2, published: 0 });
    });

    it("refuses a row with more cells than the header everywhere", async () => {
      const text = extraColumn(format);
      await expect(previewMigration(text, { file: "x.csv", format })).rejects.toMatchObject({
        code: "INVALID_CSV",
        message: expect.stringContaining("csv_column_count"),
      });
      await expect(checkFile(format, text, new AbortController().signal)).rejects.toMatchObject({
        detail: { reason: "csv_column_count" },
      });
      await expect(serverPreview(format, text)).rejects.toMatchObject({
        detail: { reason: "csv_column_count" },
      });
    });
  });

  it("splits pending from held and drops the same replies as the import", async () => {
    const lint = "We will take legal action unless you remove this review.";
    const text = [
      "id,product_id,rating,body,review_date,reply,reply_is_public,status",
      "j1,101,5,Great kettle.,2026-01-02 10:00:00 UTC,Thanks for writing.,true,published",
      "j2,101,4,Waiting.,2026-01-02 10:00:00 UTC,,,pending",
      "j3,101,3,Hidden.,2026-01-02 10:00:00 UTC,,,hidden",
      `j4,101,5,Long reply.,2026-01-02 10:00:00 UTC,${"x".repeat(5001)},true,published`,
      `j5,101,4,Lint reply.,2026-01-02 10:00:00 UTC,${lint},true,published`,
      "j6,101,4,Private reply.,2026-01-02 10:00:00 UTC,Sent by email.,false,published",
    ].join("\n");
    const preview = await previewMigration(text, { file: "export.csv", format: "judgeme" });
    expect({
      published: preview.publishedReviews,
      pending: preview.breakdown.pendingReviews,
      held: preview.breakdown.heldReviews,
      heldBack: preview.heldBackReviews,
      replies: preview.replies,
      discarded: preview.breakdown.repliesDiscarded,
    }).toEqual({
      published: 4,
      pending: 1,
      held: 1,
      heldBack: 2,
      replies: { total: 2, public: 1, restricted: 1 },
      discarded: {
        total: 2,
        rows: [
          { row: 5, reason: "reply_too_long" },
          { row: 6, reason: "reply_lint" },
        ],
      },
    });

    const { id: tenantId } = await w.tenant();
    const report = (
      await server().importCsvStream(tenantId, {
        source: "judgeme_csv",
        chunks: [text],
        fileHash: "f".repeat(64),
      })
    ).reconciliationReport;
    expect(report).toMatchObject({
      published: preview.publishedReviews,
      pending: preview.breakdown.pendingReviews,
      held: preview.breakdown.heldReviews,
      repliesPublic: preview.replies.public,
      repliesPrivate: preview.replies.restricted,
      repliesDiscarded: {
        total: 2,
        // Zero-based data rows: the spreadsheet row less two.
        rows: preview.breakdown.repliesDiscarded.rows.map(({ row, reason }) => ({
          rowIndex: row - 2,
          reason,
        })),
      },
    });
  });

  it("counts Okendo buyer answers instead of warning that they do not transfer", async () => {
    const text = sample("okendo");
    const fromCli = await previewMigration(text, { file: "sample-okendo.csv", format: "okendo" });
    const fromStudio = await checkFile("okendo", text, new AbortController().signal);
    expect(fromStudio.attributes).toBe(10);
    expect(fromCli.customAttributes.map((a) => a.key)).toEqual([
      "recommended",
      "fit",
      "scent_strength",
      "skin_type",
    ]);
    expect(fromStudio.issues.extra.count).toBe(0);
  });
});

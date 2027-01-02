// Every advertised CSV format fails closed. A missing, blank or unknown status never publishes and
// never enters the timed queue unguarded, replies without a visibility column stay private unless
// a person confirms them, and a disclosure or restrictive column always holds the review.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CSV_PREVIEW_FORMATS,
  classifyCsvRecord,
  type CsvPreviewFormat,
} from "../../src/domain/csv-preview-shared.ts";
import { importReplyPermission, importedReplyShown } from "../../src/domain/csv-vendors.ts";
import { parseCsv } from "../../src/domain/import-key.ts";
import { importOutcome } from "../../src/domain/import-status.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { heldBackAs } from "../../src/domain/publication.ts";
import { createImportService, type CsvImportFormat } from "../../src/service/importers.ts";
import { createWorld, DAY, type World } from "../support/world.ts";

interface Columns {
  readonly id: string;
  readonly product: string;
  readonly rating: string;
  readonly body: string;
  readonly date: string;
  readonly status: string;
  readonly reply: string;
}

/** Each format's own column names, and the import format the admin API takes. */
const FORMATS: Readonly<Record<CsvPreviewFormat, { importFormat: CsvImportFormat } & Columns>> = {
  yotpo: {
    importFormat: "yotpo_csv",
    id: "Review ID",
    product: "Product ID",
    rating: "Review Score",
    body: "Review Content",
    date: "Review Creation Date",
    status: "Review Status",
    reply: "Comment Content",
  },
  judgeme: {
    importFormat: "judgeme_csv",
    id: "id",
    product: "product_id",
    rating: "rating",
    body: "body",
    date: "review_date",
    status: "status",
    reply: "reply",
  },
  okendo: {
    importFormat: "okendo_csv",
    id: "reviewId",
    product: "productId",
    rating: "rating",
    body: "body",
    date: "dateCreated",
    status: "status",
    reply: "reply",
  },
  powerreviews_csv: {
    importFormat: "powerreviews_csv",
    id: "review_id",
    product: "page_id",
    rating: "rating",
    body: "comments",
    date: "created_date",
    status: "status",
    reply: "merchant_response",
  },
  loox: {
    importFormat: "loox_csv",
    id: "id",
    product: "productId",
    rating: "rating",
    body: "review",
    date: "date",
    status: "status",
    reply: "reply",
  },
  junip: {
    importFormat: "junip_csv",
    id: "id",
    product: "product_id",
    rating: "rating",
    body: "body",
    date: "created_at",
    status: "state",
    reply: "reply",
  },
  klaviyo: {
    importFormat: "klaviyo_csv",
    id: "id",
    product: "product_id",
    rating: "rating",
    body: "content",
    date: "created_at",
    status: "status",
    reply: "reply",
  },
  reviewsio: {
    importFormat: "reviewsio_csv",
    id: "product_review_id",
    product: "product_id",
    rating: "rating",
    body: "review",
    date: "date_created",
    status: "status",
    reply: "reply",
  },
  trustpilot: {
    importFormat: "trustpilot_csv",
    id: "review_id",
    product: "product_id",
    rating: "rating",
    body: "text",
    date: "created_at",
    status: "status",
    reply: "reply",
  },
};
const NAMES = Object.keys(FORMATS) as CsvPreviewFormat[];

interface Row {
  readonly id: string;
  readonly body?: string;
  /** Undefined leaves the status column out of the file. */
  readonly status?: string;
  readonly reply?: string;
  readonly extra?: Readonly<Record<string, string>>;
}

function csv(format: CsvPreviewFormat, rows: readonly Row[]): string {
  const c = FORMATS[format];
  const extras = [...new Set(rows.flatMap((row) => Object.keys(row.extra ?? {})))];
  const withStatus = rows.some((row) => row.status !== undefined);
  const header = [c.id, c.product, c.rating, c.body, c.date, c.reply, ...extras];
  if (withStatus) header.push(c.status);
  const lines = rows.map((row) => {
    const cells = [
      row.id,
      "101",
      "5",
      row.body ?? `Review ${row.id} text.`,
      "2026-03-04T10:00:00Z",
      row.reply ?? "",
      ...extras.map((key) => row.extra?.[key] ?? ""),
    ];
    if (withStatus) cells.push(row.status ?? "");
    return cells.join(",");
  });
  return [header.join(","), ...lines].join("\n");
}

function read(format: CsvPreviewFormat, row: Row, options = {}) {
  const [record] = parseCsv(csv(format, [row]));
  const outcome = classifyCsvRecord(format, record!, options);
  if (outcome.kind !== "ready") throw new Error(`${format} skipped ${outcome.reason}`);
  return outcome.row;
}

const held = (mark: string) => ({ sourceStatus: mark, hold: mark });

const lands = (format: CsvPreviewFormat, value: string | undefined) =>
  importOutcome(
    read(format, { id: "r1", ...(value === undefined ? {} : { status: value }) }).sourceStatus,
  );

describe.each(NAMES)("the %s CSV format", (format) => {
  const status = (row: Row) => {
    const r = read(format, row);
    return { sourceStatus: r.sourceStatus, hold: heldBackAs(r.sourceStatus) };
  };

  it.each([
    ["an absent status column", undefined],
    ["a blank status", ""],
    ["an unknown status", "mystery_state"],
  ])("holds a review with %s offline as hidden", (_case, value) => {
    const row = read(format, { id: "r1", ...(value === undefined ? {} : { status: value }) });
    expect(row).toMatchObject({ sourceStatus: "hidden", visibilityUnconfirmed: true });
    expect(heldBackAs(row.sourceStatus)).toBe("hidden");
  });

  it.each([
    ["hidden", "hidden"],
    ["rejected", "rejected"],
    ["archived", "archived"],
    ["deleted", "hidden"],
    ["spam", "hidden"],
  ])("keeps a %s review held back as %s", (value, mark) => {
    expect(status({ id: "r1", status: value })).toEqual(held(mark));
  });

  it("publishes only an explicit approval and queues only an explicit pending label", () => {
    expect(status({ id: "r1", status: "published" })).toEqual({
      sourceStatus: "published",
      hold: null,
    });
    expect(status({ id: "r1", status: "pending" })).toEqual({
      sourceStatus: "pending",
      hold: null,
    });
  });

  it.each([
    ["archived", "true", "archived"],
    ["is_deleted", "yes", "hidden"],
    ["spam", "1", "hidden"],
    ["rejected", "TRUE", "rejected"],
    ["hidden", "maybe", "hidden"],
  ])("lets a %s=%s column outrank a published status", (column, value, mark) => {
    expect(status({ id: "r1", status: "published", extra: { [column]: value } })).toEqual(
      held(mark),
    );
    expect(status({ id: "r1", status: "pending", extra: { [column]: value } })).toEqual(held(mark));
    expect(status({ id: "r1", status: "published", extra: { [column]: "false" } })).toEqual({
      sourceStatus: "published",
      hold: null,
    });
  });

  it("holds a published review that carries a disclosure for a person", () => {
    expect(status({ id: "r1", status: "published", extra: { incentivized: "yes" } })).toEqual(
      held("hidden"),
    );
    expect(status({ id: "r1", status: "published", extra: { affiliation: "employee" } })).toEqual(
      held("hidden"),
    );
  });

  it("keeps a reply with no visibility column private unless a person confirms it", () => {
    const row = { id: "r1", status: "published", reply: "Thank you for the review." };
    expect(read(format, row).replyIsPublic).toBeUndefined();
    expect(read(format, row, { confirmPublicReplies: false }).replyIsPublic).toBeUndefined();
    expect(read(format, row, { confirmPublicReplies: true }).replyIsPublic).toBe(true);
    if (format === "yotpo") {
      const veto = { ...row, extra: { comment_public: "false" } };
      expect(read(format, veto, { confirmPublicReplies: true }).replyIsPublic).toBe(false);
    }
  });

  it("shows a reply only when the export or a person made it public, and nothing restricts it", () => {
    const row = { id: "r1", status: "published", reply: "Thank you for the review." };
    const permission = (options = {}) => importReplyPermission(read(format, row, options));
    const shown = (options = {}, scoreHeld = false, restricted = false) =>
      importedReplyShown({ permission: permission(options), held: scoreHeld, restricted });
    expect(permission()).toBe("unspecified");
    expect(shown()).toBe(false);
    expect(permission({ confirmPublicReplies: true })).toBe("public");
    expect(shown({ confirmPublicReplies: true })).toBe(true);
    expect(shown({ confirmPublicReplies: true }, true)).toBe(false);
    expect(shown({ confirmPublicReplies: true }, false, true)).toBe(false);
  });

  it("lands each status where preview, report and re-moderation say it lands", () => {
    expect(lands(format, "published")).toBe("published");
    expect(lands(format, "pending")).toBe("pending");
    for (const value of [undefined, "", "hidden", "spam", "rejected", "archived", "mystery_state"])
      expect(lands(format, value)).toBe("held");
  });
});

describe("Klaviyo's reply columns", () => {
  it("treats public_reply as public and a plain reply as unknown", () => {
    const header = "id,product_id,rating,content,created_at,status,";
    const [published] = parseCsv(
      `${header}public_reply\nk1,101,5,Great.,2026-03-04T10:00:00Z,published,Thank you.`,
    );
    const [plain] = parseCsv(
      `${header}reply\nk1,101,5,Great.,2026-03-04T10:00:00Z,published,Thank you.`,
    );
    expect(classifyCsvRecord("klaviyo", published!)).toMatchObject({
      kind: "ready",
      row: { replyBody: "Thank you.", replyIsPublic: true },
    });
    expect(classifyCsvRecord("klaviyo", plain!)).toMatchObject({
      kind: "ready",
      row: { replyBody: "Thank you.", replyIsPublic: undefined },
    });
  });
});

it("covers every format the preview engine advertises", () => {
  expect(NAMES.toSorted()).toEqual(Object.keys(CSV_PREVIEW_FORMATS).toSorted());
});

describe("a real import and deadline sweep on PostgreSQL 18", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
  const importer = () =>
    createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: () => "101",
      verifyOrderMatch: async () => false,
    });
  const upload = (tenantId: string, format: CsvPreviewFormat, text: string, confirm = false) =>
    importer().importCsvStream(tenantId, {
      source: FORMATS[format].importFormat,
      chunks: [text],
      fileHash: createHash("sha256").update(text).digest("hex"),
      confirmPublicReplies: confirm,
    });

  it.each(NAMES)(
    "%s: unconfirmed, unknown and held statuses never publish at the deadline",
    async (format) => {
      const { id: tenantId } = await w.tenant();
      await upload(tenantId, format, csv(format, [{ id: "absent", body: "No status at all." }]));
      await upload(
        tenantId,
        format,
        csv(format, [
          { id: "blank", status: "", body: "A blank status." },
          { id: "unknown", status: "mystery_state", body: "An unknown status." },
          { id: "hidden", status: "hidden", body: "A hidden review." },
          {
            id: "conflict",
            status: "published",
            body: "Published but archived.",
            extra: { archived: "true" },
          },
          {
            id: "gifted",
            status: "published",
            body: "A gifted product.",
            extra: { gifted: "yes" },
          },
          { id: "waiting", status: "pending", body: "Explicitly pending." },
          {
            id: "live",
            status: "published",
            body: "Explicitly published.",
            reply: "Thanks for writing.",
          },
        ]),
      );

      w.clock.advance(20 * DAY);
      const swept = await w.core.sweepDeadlines(tenantId);

      const { rows } = await w.pool.query<{
        body: string;
        state: string;
        heldBackAs: string | null;
      }>(
        `select v.body, r.state::text as state, r.held_back_as as "heldBackAs"
         from review r join review_revision v on v.review_id = r.id and v.n = 1
         where r.tenant_id = $1 order by v.body`,
        [tenantId],
      );
      const byBody = Object.fromEntries(rows.map((r) => [r.body, [r.state, r.heldBackAs]]));
      expect(byBody).toEqual({
        "No status at all.": ["pending", "hidden"],
        "A blank status.": ["pending", "hidden"],
        "An unknown status.": ["pending", "hidden"],
        "A hidden review.": ["pending", "hidden"],
        "Published but archived.": ["pending", "archived"],
        "A gifted product.": ["pending", "hidden"],
        // Only an explicit pending label waits for the timed deadline.
        "Explicitly pending.": ["published", null],
        "Explicitly published.": ["published", null],
      });
      expect(swept).toHaveLength(1);

      const replies = await w.pool.query<{ shown: boolean }>(
        "select shown_on_site as shown from reply where tenant_id = $1",
        [tenantId],
      );
      expect(replies.rows).toEqual([{ shown: false }]);
    },
  );

  it.each(NAMES)("%s: a confirmed reply shows on the storefront", async (format) => {
    const { id: tenantId } = await w.tenant();
    await upload(
      tenantId,
      format,
      csv(format, [{ id: "live", status: "published", reply: "Thanks for writing." }]),
      true,
    );
    const replies = await w.pool.query<{ shown: boolean }>(
      "select shown_on_site as shown from reply where tenant_id = $1",
      [tenantId],
    );
    expect(replies.rows).toEqual([{ shown: true }]);
  });
});

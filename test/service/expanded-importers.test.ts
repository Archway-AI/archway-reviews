import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IMPORT_SOURCES, type ImportSource } from "../../src/domain/import-key.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  createImportService,
  type ImportReport,
  type ImportService,
} from "../../src/service/importers.ts";
import { createWorld, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

function importerFor(w: World): ImportService {
  return createImportService({
    pool: w.pool,
    clock: w.clock,
    keyring,
    core: w.core,
    resolveProductId: ({ productId }) => (productId === "P-1" ? "prod-mug" : null),
    verifyOrderMatch: async ({ email, claims }) =>
      claims.map(({ productId }) => email === "dana@example.com" && productId === "prod-mug"),
  });
}

/** One review, written in each vendor's own export columns below. */
interface Spec {
  readonly id: string;
  readonly rating: number;
  readonly body: string;
  readonly author: string;
  readonly email: string;
  readonly date: string;
  readonly status: string;
  /** Null for a store review. */
  readonly product: string | null;
  readonly images: string;
  readonly reply: string;
  readonly verified: boolean;
}

function quote(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function toCsv(header: readonly string[], rows: readonly (readonly string[])[], eol = "\n") {
  return [header.join(","), ...rows.map((cells) => cells.map(quote).join(","))].join(eol);
}

interface Vendor {
  readonly name: string;
  readonly source: ImportSource;
  readonly run: (importer: ImportService, tenantId: string, csv: string) => Promise<ImportReport>;
  readonly csv: (specs: readonly Spec[], eol?: string) => string;
}

const VENDORS: readonly Vendor[] = [
  {
    name: "Loox",
    source: "import_loox",
    run: (i, t, csv) => i.importLooxCsv(t, csv),
    csv: (specs, eol) =>
      toCsv(
        [
          "id",
          "status",
          "rating",
          "email",
          "img",
          "nickname",
          "review",
          "date",
          "productId",
          "verified_purchase",
          "reply",
        ],
        specs.map((s) => [
          s.id,
          s.status,
          String(s.rating),
          s.email,
          s.images,
          s.author,
          s.body,
          s.date,
          s.product ?? "",
          String(s.verified),
          s.reply,
        ]),
        eol,
      ),
  },
  {
    name: "Junip",
    source: "import_junip",
    run: (i, t, csv) => i.importJunipCsv(t, csv),
    csv: (specs, eol) =>
      toCsv(
        [
          "id",
          "state",
          "rating",
          "body",
          "created_at",
          "product_id",
          "customer_name",
          "customer_email",
          "verified_buyer",
          "photo_urls",
          "merchant_reply",
          "review_type",
        ],
        specs.map((s) => [
          s.id,
          s.status,
          String(s.rating),
          s.body,
          s.date,
          s.product ?? "",
          s.author,
          s.email,
          String(s.verified),
          s.images,
          s.reply,
          s.product ? "product" : "store",
        ]),
        eol,
      ),
  },
  {
    name: "Klaviyo Reviews",
    source: "import_klaviyo",
    run: (i, t, csv) => i.importKlaviyoCsv(t, csv),
    csv: (specs, eol) =>
      toCsv(
        [
          "id",
          "status",
          "rating",
          "content",
          "author",
          "email",
          "product_id",
          "created_at",
          "verified",
          "images",
          "public_reply",
          "review_type",
        ],
        specs.map((s) => [
          s.id,
          s.status,
          String(s.rating),
          s.body,
          s.author,
          s.email,
          s.product ?? "",
          s.date,
          String(s.verified),
          s.images,
          s.reply,
          s.product ? "product" : "store",
        ]),
        eol,
      ),
  },
  {
    name: "REVIEWS.io",
    source: "import_reviewsio",
    run: (i, t, csv) => i.importReviewsIoCsv(t, csv),
    csv: (specs, eol) =>
      toCsv(
        [
          "product_review_id",
          "status",
          "rating",
          "review",
          "reviewer_name",
          "reviewer_email",
          "product_id",
          "date_created",
          "verified_buyer",
          "images",
          "company_reply",
          "review_type",
        ],
        specs.map((s) => [
          s.id,
          s.status,
          String(s.rating),
          s.body,
          s.author,
          s.email,
          s.product ?? "",
          s.date,
          s.verified ? "Yes" : "No",
          s.images,
          s.reply,
          s.product ? "product" : "company",
        ]),
        eol,
      ),
  },
];

const OK_IMAGE = "https://cdn.example.com/ok.jpg";
const HTTP_IMAGE = "http://cdn.example.com/plain-http.jpg";
const METADATA_IMAGE = "https://169.254.169.254/latest/meta-data/";

function specsFor(prefix: string): Spec[] {
  const base = {
    date: "2026-11-20T10:00:00Z",
    product: "P-1",
    images: "",
    reply: "",
    verified: false,
  };
  return [
    {
      ...base,
      id: `${prefix}-1`,
      rating: 1,
      body: "Handle snapped, very disappointed",
      author: "Dana",
      email: "dana@example.com",
      status: "approved",
      images: `${OK_IMAGE},${HTTP_IMAGE};${METADATA_IMAGE}`,
      reply: "Sorry Dana, a replacement is on its way",
      verified: true,
    },
    {
      ...base,
      id: `${prefix}-2`,
      rating: 2,
      body: "Chipped rim",
      author: "Eli",
      email: "eli@example.com",
      status: "published",
      verified: true,
    },
    {
      ...base,
      id: `${prefix}-3`,
      rating: 3,
      body: "It is fine",
      author: "Fay",
      email: "fay@example.com",
      status: "pending",
    },
    {
      ...base,
      id: `${prefix}-4`,
      rating: 4,
      body: "Nice mug",
      author: "Gus",
      email: "gus@example.com",
      status: "hidden",
    },
    {
      ...base,
      id: `${prefix}-5`,
      rating: 5,
      body: "Perfect mug",
      author: "Hana",
      email: "hana@example.com",
      status: "active",
    },
    {
      ...base,
      id: `${prefix}-store`,
      rating: 1,
      body: "Shipping took a month",
      author: "Ivy",
      email: "ivy@example.com",
      status: "published",
      product: null,
    },
    {
      ...base,
      id: `${prefix}-orphan`,
      rating: 4,
      body: "Unknown product",
      author: "Jay",
      email: "jay@example.com",
      status: "published",
      product: "P-404",
    },
  ];
}

/** The same buyer's review, under whichever vendor ID an export gives it. */
function halReview(id: string): Spec {
  return {
    id,
    rating: 2,
    body: "Lid leaks everywhere",
    author: "Hal",
    email: "hal@example.com",
    date: "2026-11-15T12:00:00Z",
    status: "published",
    product: "P-1",
    images: "",
    reply: "",
    verified: true,
  };
}

describe("W4-B service: Loox, Junip, Klaviyo Reviews and REVIEWS.io importers", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("the review_source enum holds every import source", async () => {
    const { rows } = await w.pool.query<{ label: string }>(
      `select e.enumlabel as label from pg_enum e join pg_type t on t.oid = e.enumtypid
       where t.typname = 'review_source'`,
    );
    expect(rows.map((r) => r.label)).toEqual(expect.arrayContaining([...IMPORT_SOURCES]));
  });

  it.each(VENDORS)(
    "$name: imports every star rating, moderates by source status, guards SSRF and stays idempotent",
    async (vendor) => {
      const { id: tenantId } = await w.tenant(`${vendor.source}.example.com`);
      const importer = importerFor(w);
      const specs = specsFor(vendor.source);
      const csv = vendor.csv(specs);

      const first = await vendor.run(importer, tenantId, csv);
      expect(first.source).toBe(vendor.source);
      expect(first.counts).toMatchObject({
        total: 7,
        created: 6,
        publishedOnImport: 4,
        queuedForModeration: 2,
        unmapped: 1,
        merged: 0,
        tombstoneSkipped: 0,
      });
      expect(first.unmapped).toEqual([{ rowIndex: 6, reason: "product_unmatched" }]);
      // Bad media URLs are reported and stripped; the valid HTTPS URL is kept.
      expect(first.rejectedMediaUrls).toEqual([HTTP_IMAGE, METADATA_IMAGE]);
      expect(first.rejectedMediaUrls).not.toContain(OK_IMAGE);

      // Rating-blind: 1-5 stars all land, low stars included. A vendor "verified" flag alone
      // never makes a verified buyer; only the host order match does (Dana).
      const imported = await w.pool.query<{
        author: string;
        source: string;
        subject: string;
        rating: number;
        state: string;
        verification: string;
      }>(
        `select r.author_display_name as author, r.source::text as source,
                r.subject_kind::text as subject, v.rating, r.state::text as state,
                r.app_verification_status::text as verification
         from review r join review_revision v on v.review_id = r.id and v.n = 1
         where r.tenant_id = $1 order by r.author_display_name`,
        [tenantId],
      );
      expect(imported.rows).toEqual([
        {
          author: "Dana",
          source: vendor.source,
          subject: "product",
          rating: 1,
          state: "published",
          verification: "verified_buyer",
        },
        {
          author: "Eli",
          source: vendor.source,
          subject: "product",
          rating: 2,
          state: "published",
          verification: "unverified",
        },
        {
          author: "Fay",
          source: vendor.source,
          subject: "product",
          rating: 3,
          state: "pending",
          verification: "unverified",
        },
        {
          author: "Gus",
          source: vendor.source,
          subject: "product",
          rating: 4,
          state: "pending",
          verification: "unverified",
        },
        {
          author: "Hana",
          source: vendor.source,
          subject: "product",
          rating: 5,
          state: "published",
          verification: "unverified",
        },
        {
          author: "Ivy",
          source: vendor.source,
          subject: "store",
          rating: 1,
          state: "published",
          verification: "unverified",
        },
      ]);

      const replies = await w.pool.query<{ body: string; shown: boolean }>(
        "select body, shown_on_site as shown from reply where tenant_id = $1",
        [tenantId],
      );
      // Only Klaviyo's `public_reply` column says a reply was public. Loox, Junip and REVIEWS.io
      // name no reply visibility, so their replies stay private until a person confirms them.
      expect(replies.rows).toEqual([
        {
          body: "Sorry Dana, a replacement is on its way",
          shown: vendor.source === "import_klaviyo",
        },
      ]);

      // Exact same file: refused.
      await expect(vendor.run(importer, tenantId, csv)).rejects.toMatchObject({
        code: "command_conflict",
      });

      // Same rows under a new file hash (CRLF export): merged, never duplicated.
      const replay = await vendor.run(importer, tenantId, vendor.csv(specs, "\r\n"));
      expect(replay.counts).toMatchObject({ total: 7, created: 0, merged: 6, unmapped: 1 });
      const count = await w.pool.query<{ n: number }>(
        "select count(*)::int as n from review where tenant_id = $1",
        [tenantId],
      );
      expect(count.rows[0]!.n).toBe(6);
    },
  );

  it("an erased buyer's review is never resurrected by any of the four sources", async () => {
    const { id: tenantId } = await w.tenant("tombstone-expanded.example.com");
    const importer = importerFor(w);

    const [loox] = VENDORS;
    await loox!.run(importer, tenantId, loox!.csv([halReview("hal-loox")]));
    const { rows } = await w.pool.query<{ id: string }>(
      "select id from review where tenant_id = $1 and author_display_name = 'Hal'",
      [tenantId],
    );
    const halId = rows[0]!.id;
    await w.core.eraseReview(tenantId, halId);
    const jobs = await w.core.outbox(tenantId, { open: true });
    await w.core.markOutboxDone(
      tenantId,
      jobs.map((j) => j.id),
    );
    await w.core.finalizeErasure(tenantId, halId);

    for (const vendor of VENDORS) {
      // A fresh vendor ID (import-key match) and the original Loox ID (external-ref match).
      for (const id of [`hal-${vendor.source}`, "hal-loox"]) {
        // CRLF keeps the file hash distinct from the original Loox upload.
        const report = await vendor.run(importer, tenantId, vendor.csv([halReview(id)], "\r\n"));
        expect(report.counts, `${vendor.name} ${id}`).toMatchObject({
          total: 1,
          created: 0,
          merged: 0,
          tombstoneSkipped: 1,
        });
      }
    }
    const left = await w.pool.query<{ n: number }>(
      "select count(*)::int as n from review where tenant_id = $1 and author_display_name = 'Hal'",
      [tenantId],
    );
    expect(left.rows[0]!.n).toBe(0);
  });
});

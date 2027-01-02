import type pg from "pg";
import { it, expect, onTestFinished } from "vitest";
import { createImportService, csvImportHashes } from "../../src/service/importers.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import type { RatingSnapshot } from "../../src/domain/migration-reconciliation.ts";
import { bulkFollowUp } from "../../src/service/bulk-follow-up.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { readTenantStateWithGeneration, type TenantRow } from "../../src/store/tenants.ts";
import { reviewsAppPool } from "../support/db.ts";
import { ratingFiles } from "../support/rating-files.ts";
import { createWorld, lead } from "../support/world.ts";

const vendors = [
  {
    name: "Yotpo",
    source: "yotpo_csv",
    expectedSource: "import_yotpo",
    header:
      "Review ID,Product ID,Review Score,Review Content,Review Creation Date,Reviewer Display Name,Published",
    status: "true",
  },
  {
    name: "Judge.me",
    source: "judgeme_csv",
    expectedSource: "import_judgeme",
    header: "id,product_id,rating,body,review_date,reviewer_name,curated",
    status: "ok",
  },
  {
    name: "Okendo",
    source: "okendo_csv",
    expectedSource: "import_okendo",
    header: "reviewId,productId,rating,body,dateCreated,name,status",
    status: "approved",
  },
] as const;
const scenarios = (["shopify", "commerce"] as const).flatMap((host) =>
  vendors.map((vendor) => ({ ...vendor, host })),
);
type Vendor = (typeof scenarios)[number];

const makeFile = (vendor: Vendor, start: number, count: number) => {
  const rows: string[] = [vendor.header];
  for (let i = start; i < start + count; i++) {
    const product = vendor.source === "okendo_csv" ? `shopify-${(i % 7) + 1}` : (i % 7) + 1;
    rows.push(
      `j${i},${product},${(i % 5) + 1},Test review number ${i},2026-01-02,Ava,${vendor.status}`,
    );
  }
  return rows.join("\n");
};

// Report one synthetic worker only. Excludes Postgres CPU and memory. Keep hardware-sensitive
// timings out of assertions and never emit review rows, tenant IDs or query parameters.
async function measure<T>(vendor: Vendor, phase: string, rows: number, work: () => Promise<T>) {
  const start = performance.now();
  const cpu = process.cpuUsage();
  const result = await work();
  const elapsed = performance.now() - start;
  const { user, system } = process.cpuUsage(cpu);
  console.info(
    JSON.stringify({
      source: vendor.source,
      host: vendor.host,
      phase,
      rows,
      wallMs: Math.round(elapsed),
      nodeCpuMs: Math.round((user + system) / 1000),
      rowsPerSecond: Math.round((rows * 1000) / elapsed),
      nodePeakRssKiB: process.resourceUsage().maxRSS,
    }),
  );
  return result;
}

// Join by identity first. The expected product, text and rating all depend on
// the same ordinal. Using them as independent join filters understates row counts.
async function reconcile(pool: pg.Pool, tenantId: string, vendor: Vendor, size: number) {
  const { rows } = await pool.query<{ linked: number; matched: number }>(
    `select count(*)::int as linked,
       count(*) filter (where r.source::text=$2 and r.product_id=(g.i%7+1)::text
         and v.rating=g.i%5+1 and v.body='Test review number '||g.i
         and r.state='published')::int as matched
     from generate_series(0,$3::int-1) as g(i)
     join review_external_ref f on f.tenant_id=$1 and f.source=$2 and f.source_id='j'||g.i
     join review r on r.tenant_id=f.tenant_id and r.id=f.review_id
     join review_revision v on v.tenant_id=r.tenant_id and v.review_id=r.id and v.n=r.published_revision`,
    [tenantId, vendor.expectedSource, size],
  );
  return rows[0]!;
}

function checkPinnedExport(
  vendor: Vendor,
  tenant: TenantRow,
  lifecycleGeneration: string,
  cutoffUnixMs: number,
  expected: ReadonlyMap<string, number>,
  snapshot: readonly RatingSnapshot[],
) {
  const { pinnedFile, compare } = ratingFiles(onTestFinished);
  const subjects = ["1", "2", "3", "4", "5", "6", "7"].map((id) => ({ scope: "product", id }));
  const reference = subjects.map((subject) => ({
    ...subject,
    stars: [1, 2, 3, 4, 5].map((star) => expected.get(subject.id + "/" + star)!),
  }));
  const source = pinnedFile("source", reference);
  const first = pinnedFile("inventory-a", subjects.slice(0, 3));
  const last = pinnedFile("inventory-b", subjects.slice(3));
  const candidate = pinnedFile("published", snapshot);
  const receipt = {
    schema: "archway.reviews.rating-files.v2",
    vendor: vendor.source.replace("_csv", ""),
    account: "synthetic-" + vendor.source,
    tenantId: tenant.id,
    store: tenant.shopKey,
    host: tenant.host,
    lifecycleGeneration,
    cutoffUnixMs,
    inventory: [first.sha256, last.sha256],
    source: [source.sha256],
    candidate: [candidate.sha256],
  };
  const manifest = pinnedFile("receipt", receipt);
  const pin = manifest.sha256;
  const args = [
    source.path,
    candidate.path,
    "--inventory",
    first.path,
    "--receipt",
    manifest.path,
    pin,
    "--inventory-part",
    last.path,
  ];
  const inventory = { subjects: 7, missingFromBoth: [], unexpected: [] };
  expect(compare(args, 0)).toEqual({
    matched: true,
    subjects: 7,
    differences: [],
    inventory,
    receiptSha256: pin,
  });

  // Preserve the number of reviews, but move one rating from one to two stars.
  const changed = snapshot.map((row) => {
    if (row.id !== "1") return row;
    const [one, two, ...rest] = row.stars;
    return { ...row, stars: [one! - 1, two! + 1, ...rest] };
  });
  const altered = pinnedFile("published", changed);
  compare(args, 2);
  const { sha256: updated } = pinnedFile("receipt", { ...receipt, candidate: [altered.sha256] });
  expect(compare(args.with(6, updated), 1)).toEqual({
    matched: false,
    subjects: 7,
    differences: [{ subject: "product/1", reason: "rating_delta", byStar: [-1, 1, 0, 0, 0] }],
    inventory,
    receiptSha256: updated,
  });
  console.info(
    JSON.stringify({
      source: vendor.source,
      host: tenant.host,
      phase: "pinned-ratings",
      subjects: snapshot.length,
      inventoryPages: receipt.inventory.length,
      nativeCompared: process.env.REVIEWS_TEST_NATIVE_RATINGS === "1",
    }),
  );
}

async function migrationFixture() {
  const w = await createWorld();
  const pool = await reviewsAppPool(w.pool);
  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
  const core = createReviewCore({ pool, clock: w.clock, keyring });
  const svc = createImportService({
    pool,
    core,
    clock: w.clock,
    keyring,
    resolveProductId: ({ productId }) => productId,
  });
  return { w, pool, core, svc };
}

it.each(scenarios)(
  "rolls back a failed $name slice and resumes from committed rows on $host",
  async (vendor) => {
    const { w, pool, core, svc } = await migrationFixture();
    try {
      const { id } = await core.createTenant({
        host: vendor.host,
        shopKey: "synthetic.example.com",
      });
      const csv = makeFile(vendor, 0, 5);
      const input = {
        source: vendor.source,
        ...csvImportHashes(vendor.source, csv),
        chunks: [csv],
        batchSize: 2,
      };
      const check = async (n: number) => {
        const { rows } = await w.pool.query(
          `select (select count(*)::int from review where tenant_id=$1) as reviews,
                (select count(*)::int from review_external_ref where tenant_id=$1) as refs,
                (select count(*)::int from decision where tenant_id=$1) as decisions,
                (select count(*)::int from outbox where tenant_id=$1 and cause='publish') as jobs,
                (select count(distinct (review_id,kind))::int from outbox
                 where tenant_id=$1 and cause='publish') as unique_jobs,
                (select count(*)::int from outbox
                 where tenant_id=$1 and kind='sync_rating') as rating_jobs`,
          [id],
        );
        // A new store is in migration mode: a rehearsal import writes no host rating metafield.
        expect(rows).toEqual([
          { reviews: n, refs: n, decisions: n, jobs: n * 3, unique_jobs: n * 3, rating_jobs: 0 },
        ]);
      };

      // Force the second slice to fail after the review rows and decisions have been written.
      await w.pool.query(
        "alter table outbox add constraint synthetic_fault check (product_id <> '4')",
      );
      await expect(svc.importCsvStream(id, input)).rejects.toMatchObject({
        code: "23514",
        constraint: "synthetic_fault",
      });
      expect(await svc.listImports(id)).toMatchObject([{ status: "failed", counts: null }]);
      await check(2);

      await w.pool.query("alter table outbox drop constraint synthetic_fault");
      const preview = await svc.previewCsv!(id, vendor.source, csv);
      expect(preview.rows.map((r) => r.action)).toEqual([
        "merge",
        "merge",
        "create",
        "create",
        "create",
      ]);
      const resumed = await svc.importCsvStream(id, input);
      expect(resumed.counts).toMatchObject({
        total: 5,
        merged: 2,
        created: 3,
        remoderationOpened: 0,
      });
      await expect(svc.importCsvStream(id, input)).rejects.toMatchObject({
        code: "command_conflict",
      });
      await check(5);
      expect(await reconcile(w.pool, id, vendor, 5)).toEqual({ linked: 5, matched: 5 });

      // A swapped external reference preserves the store and product histograms.
      await w.pool.query(
        `update review_external_ref f set review_id=other.review_id
         from review_external_ref other
         where f.tenant_id=$1 and f.source=$2 and f.source_id in ('j1','j2')
           and other.tenant_id=f.tenant_id and other.source=f.source
           and other.source_id=case f.source_id when 'j1' then 'j2' else 'j1' end`,
        [id, vendor.expectedSource],
      );
      expect(await reconcile(w.pool, id, vendor, 5)).toEqual({ linked: 5, matched: 3 });
    } finally {
      await pool.end();
      await w.close();
    }
  },
);

it.runIf(process.env.REVIEWS_LARGE_REHEARSAL === "1" && !process.env.TEST_DATABASE_URL)(
  "holds earlier private copies at the stream limit and refuses to evict them",
  async () => {
    const { w, pool, core, svc } = await migrationFixture();
    try {
      const vendor = scenarios.find((s) => s.source === "yotpo_csv" && s.host === "shopify")!;
      const { id } = await core.createTenant({
        host: vendor.host,
        shopKey: "private-copy.example.org",
      });
      const csv = [
        "Review ID,Product ID,Review Score,Rating,Review Content,Published,Comment Content,Comment Public",
        ...Array.from({ length: 150_000 }, (_, i) => "r" + i + ",42,5,1,Wrong,false,Private,false"),
        ...Array.from(
          { length: 500 },
          (_, i) => "r" + i + ",42,4,4,Valid " + i + ",true,Private,true",
        ),
        "last,42,1,5,Wrong,false,Private,false",
      ].join("\n");
      await measure(vendor, "reply-restriction-limit", 150_501, () =>
        expect(
          svc.importCsvStream(id, {
            source: vendor.source,
            ...csvImportHashes(vendor.source, csv),
            chunks: [csv],
          }),
        ).rejects.toMatchObject({
          code: "invalid_content",
          detail: { reason: "too_many_reply_restrictions" },
        }),
      );
      const { rows } = await w.pool.query(
        `select count(*)::int as saved, count(*) filter(where shown_on_site or emailed)::int as released
          from reply where tenant_id=$1`,
        [id],
      );
      expect(rows).toEqual([{ saved: 500, released: 0 }]);
      expect((await svc.listImports(id)).map((run) => run.status)).toEqual(["failed"]);
    } finally {
      await pool.end();
      await w.close();
    }
  },
  120_000,
);

// Opt in on a disposable Postgres instance. No customer file or provider calls.
it
  .runIf(process.env.REVIEWS_LARGE_REHEARSAL === "1" && !process.env.TEST_DATABASE_URL)
  .each(scenarios)(
  "reconciles 100,001 $name records across two overlapping exports on $host",
  async (vendor) => {
    const { w, pool, core, svc } = await migrationFixture();
    try {
      const tenant = await core.createTenant({
        host: vendor.host,
        shopKey: "synthetic.example.com",
      });
      const { id } = tenant;
      const expected = new Map<string, number>();
      for (let i = 0; i < 100001; i++) {
        const key = [(i % 7) + 1, (i % 5) + 1].join("/");
        expected.set(key, (expected.get(key) ?? 0) + 1);
      }
      for (const [start, count, overlap] of [
        [0, 50001, 0],
        [50000, 50001, 1],
      ] as const) {
        const exportText = makeFile(vendor, start, count);
        const input = {
          source: vendor.source,
          ...csvImportHashes(vendor.source, exportText),
          chunks: [exportText],
        };
        const preview = await measure(vendor, "preview", count, () =>
          svc.previewCsv!(id, input.source, exportText),
        );
        expect(preview.rows.length).toBe(count);
        expect(preview.rows.filter((r) => r.action === "merge").length).toBe(overlap);
        expect(preview.rows.filter((r) => r.action === "create").length).toBe(count - overlap);
        const run = await measure(vendor, "import", count, () => svc.importCsvStream(id, input));
        expect(run.source).toBe(vendor.expectedSource);
        expect(run.counts).toMatchObject({
          total: count,
          created: count - overlap,
          publishedOnImport: count - overlap,
          merged: overlap,
          remoderationOpened: 0,
          unmapped: 0,
        });
        await expect(svc.importCsvStream(id, input)).rejects.toMatchObject({
          code: "command_conflict",
        });
      }
      // The final window can contain thousands of rows already present. A
      // differently sized export must merge them all without changing totals.
      const overlap = makeFile(vendor, 80000, 10000);
      const replay = await measure(vendor, "overlap", 10000, () =>
        svc.importCsvStream(id, {
          source: vendor.source,
          ...csvImportHashes(vendor.source, overlap),
          chunks: [overlap],
        }),
      );
      expect(replay.counts).toMatchObject({
        created: 0,
        merged: 10000,
        unmapped: 0,
        remoderationOpened: 0,
      });
      const actual = await w.pool.query<{ key: string; n: number }>(
        "select product_id||'/'||published_rating as key,count(*)::int n from review where tenant_id=$1 and state='published' group by 1",
        [id],
      );
      expect(new Map(actual.rows.map((x) => [x.key, x.n]))).toEqual(expected);
      const checked = await measure(vendor, "reconcile", 100001, () =>
        reconcile(w.pool, id, vendor, 100001),
      );
      expect(checked).toEqual({ linked: 100001, matched: 100001 });

      // Reconcile the merchant-facing output as well as the raw publication state.
      const snapshot = await measure(vendor, "export", 100001, () =>
        core.exportReviewRatings(id, { state: "published" }),
      );
      expect(snapshot).toHaveLength(7);
      const exported = new Map<string, number>();
      for (const row of snapshot!) {
        expect(row.scope).toBe("product");
        row.stars.forEach((n, i) => exported.set([row.id, i + 1].join("/"), n));
      }
      expect(exported).toEqual(expected);
      const installation = await readTenantStateWithGeneration(w.pool, id);
      expect(installation?.state).toBe("active");
      checkPinnedExport(
        vendor,
        tenant,
        installation!.lifecycleGeneration,
        w.clock.now().getTime(),
        expected,
        snapshot!,
      );
      const oversizedIndex = await measure(vendor, "index-cap", 5001, () =>
        core.exportReviewRows(id, { state: "published" }),
      );
      expect(oversizedIndex).toBeNull();
      const oversized = await measure(vendor, "bulk-cap", 1001, () =>
        bulkFollowUp(
          pool,
          id,
          lead,
          { state: "published" },
          { action: "escalate", exclude: [] },
          w.clock.now(),
        ),
      );
      expect(oversized).toBeNull();
      const team = await w.pool.query("select 1 from review_follow_up where tenant_id=$1 limit 1", [
        id,
      ]);
      expect(team.rowCount).toBe(0);
    } finally {
      await pool.end();
      await w.close();
    }
  },
  600_000,
);

it.runIf(process.env.REVIEWS_LARGE_REHEARSAL === "1" && !process.env.TEST_DATABASE_URL)(
  "rolls back email-only restrictions with the failed slice and retries safely",
  async () => {
    const { w, pool, core, svc } = await migrationFixture();
    try {
      const vendor = scenarios.find((s) => s.source === "yotpo_csv" && s.host === "shopify")!;
      const { id } = await core.createTenant({ host: vendor.host, shopKey: "partial.example.org" });
      const size = 1001;
      const file = (restricted: boolean) =>
        [
          vendor.header + ",Comment Content,Comment Public,reply_email_only",
          ...Array.from(
            { length: size },
            (_, i) =>
              `r${i},${i < 500 ? 42 : 43},4,Review ${i},2026-01-01,Ava,true,Thanks,true,${restricted}`,
          ),
        ].join("\n");
      const receive = (csv: string) =>
        svc.importCsvStream(id, {
          source: vendor.source,
          ...csvImportHashes(vendor.source, csv),
          chunks: [csv],
          batchSize: 500,
        });
      const check = async (count: number) => {
        const { rows } = await w.pool.query(
          `select count(*)::int as replies,
             count(*) filter (where body='Thanks')::int as preserved,
             count(*) filter (where shown_on_site or emailed)::int as released,
             (select count(*)::int from import_reply_restriction where tenant_id=$1) as restrictions
           from reply where tenant_id=$1`,
          [id],
        );
        expect(rows).toEqual([
          { replies: count, preserved: count, released: 0, restrictions: count },
        ]);
      };
      const restricted = file(true);
      await w.pool.query(
        "alter table outbox add constraint synthetic_fault check (product_id <> '43')",
      );
      await expect(receive(restricted)).rejects.toMatchObject({
        code: "23514",
        constraint: "synthetic_fault",
      });
      await check(500);
      await w.pool.query("alter table outbox drop constraint synthetic_fault");
      const resumed = await measure(vendor, "email-only-resume", size, () => receive(restricted));
      expect(resumed.counts).toMatchObject({ merged: 500, created: 501 });
      await check(size);
      const changed = file(false);
      const preview = await svc.previewCsv!(id, vendor.source, changed);
      expect(preview.rows).toHaveLength(size);
      expect(preview.rows.every((r) => r.privateReply)).toBe(true);
      const reversed = await measure(vendor, "email-only-reversal", size, () => receive(changed));
      expect(reversed.counts).toMatchObject({ merged: size, created: 0 });
      await check(size);
    } finally {
      await pool.end();
      await w.close();
    }
  },
);

it.runIf(process.env.REVIEWS_LARGE_REHEARSAL === "1" && !process.env.TEST_DATABASE_URL)(
  "keeps unrelated text outside email-only preflight and measures annotated uploads",
  async () => {
    const { w, pool, core, svc } = await migrationFixture();
    try {
      const vendor = scenarios.find((s) => s.source === "yotpo_csv" && s.host === "shopify")!;
      const receive = async (phase: string, count: number, csv: string) => {
        const { id } = await core.createTenant({
          host: vendor.host,
          shopKey: phase + ".example.org",
        });
        const report = await measure(vendor, phase, count, () =>
          svc.importCsvStream(id, {
            source: vendor.source,
            ...csvImportHashes(vendor.source, csv),
            chunks: [csv],
          }),
        );
        expect(report.counts.total).toBe(count);
        return { id, report };
      };
      // A conflicting score exercises every record without writing 150,001 reviews.
      const count = 150001;
      const large =
        "Review Score,Rating,Review Content,Product ID,Unused\n" +
        "5,1,Email only,42,email_only\n".repeat(count);
      const { report } = await receive("unrelated-text", count, large);
      expect(report.counts.unmapped).toBe(count);
      const size = 1001;
      for (const [phase, fields, shown] of [
        ["no-marker", "true", size],
        ["marker-false", "true,false", size],
        ["marker-true", "false,true", 0],
        ["marker-conflict", "true,true", 0],
        ["marker-unclear", "true,unknown", 0],
        ["marker-literal", "email_only", 0],
      ] as const) {
        const csv = [
          vendor.header +
            ",Comment Content,Comment Public" +
            (fields.includes(",") ? ",reply_email_only" : ""),
          ...Array.from(
            { length: size },
            (_, i) => `r${i},42,4,Review ${i},2026-01-01,Ava,true,Thanks,${fields}`,
          ),
        ].join("\n");
        const { id } = await receive(phase, size, csv);
        const { rows } = await w.pool.query(
          "select count(*)::int as replies, count(*) filter (where shown_on_site)::int as shown, count(*) filter (where emailed)::int as sent from reply where tenant_id=$1",
          [id],
        );
        expect(rows).toEqual([{ replies: size, shown, sent: 0 }]);
      }
    } finally {
      await pool.end();
      await w.close();
    }
  },
);

it.runIf(process.env.REVIEWS_LARGE_REHEARSAL === "1" && !process.env.TEST_DATABASE_URL)(
  "keeps unrelated rows outside a deferred saved-reply plan without losing the final alias",
  async () => {
    const { w, pool, core, svc } = await migrationFixture();
    try {
      const vendor = scenarios.find((s) => s.source === "yotpo_csv" && s.host === "shopify")!;
      const header =
        "Review ID,Product ID,Review Score,Rating,Review Content,Published,Comment Content,Comment Public,Reviewer Display Name";
      const count = 150_001;
      const csv = [
        header,
        "first,42,4,4,Valid,true,Thanks,true,Sam",
        "skip,42,5,1,Wrong,false,,false,Sam\n".repeat(count - 2).trimEnd(),
        "last,42,4,4,Valid,true,,true,Sam",
      ].join("\n");
      for (const ref of ["clean", "unrelated", "last"]) {
        const { id } = await core.createTenant({
          host: vendor.host,
          shopKey: "deferred-" + ref + ".example.org",
        });
        if (ref !== "clean") {
          const veto = await svc.importYotpoCsv(
            id,
            [header, ref + ",42,5,1,Wrong,false,Thanks,false,Sam"].join("\n"),
          );
          expect(veto.counts.unmapped).toBe(1);
        }
        const report = await measure(vendor, "deferred-alias-" + ref, count, () =>
          svc.importCsvStream(id, {
            source: vendor.source,
            ...csvImportHashes(vendor.source, csv),
            chunks: [csv],
          }),
        );
        expect(report.counts).toMatchObject({
          total: count,
          created: 1,
          merged: 1,
          unmapped: count - 2,
        });
        const { rows } = await w.pool.query(
          "select shown_on_site, emailed from reply where tenant_id=$1",
          [id],
        );
        expect(rows).toEqual([{ shown_on_site: ref !== "last", emailed: false }]);
      }
      // The explicit email-only preflight retains its raw-record limit.
      const { id } = await core.createTenant({
        host: vendor.host,
        shopKey: "explicit-limit.example.org",
      });
      const marked = csv.replace("Thanks,true,Sam", "Thanks,email_only,Sam");
      await expect(
        svc.importCsvStream(id, {
          source: vendor.source,
          ...csvImportHashes(vendor.source, marked),
          chunks: [marked],
        }),
      ).rejects.toMatchObject({ code: "invalid_command" });
      expect((await w.pool.query("select 1 from reply where tenant_id=$1", [id])).rowCount).toBe(0);
    } finally {
      await pool.end();
      await w.close();
    }
  },
  120_000,
);

it.runIf(process.env.REVIEWS_LARGE_REHEARSAL === "1" && !process.env.TEST_DATABASE_URL)(
  "counts identical score vetoes once before a late source ID links",
  async () => {
    const { w, pool, core, svc } = await migrationFixture();
    try {
      const vendor = scenarios.find((s) => s.source === "yotpo_csv" && s.host === "commerce")!;
      const { id } = await core.createTenant({
        host: vendor.host,
        shopKey: "duplicate-veto.example.org",
      });
      const count = 150_501;
      // The alias is in its own final transaction, beyond 300 full batches.
      const csv = [
        "Review ID,Product ID,Review Score,Rating,Review Content,Published,Comment Content,Comment Public,Reviewer Display Name",
        "first,42,4,4,Valid,true,Thanks,true,Sam",
        "last,42,5,1,Wrong,false,Thanks,false,Sam\n".repeat(count - 2).trimEnd(),
        "last,42,4,4,Valid,true,,true,Sam",
      ].join("\n");
      const report = await measure(vendor, "duplicate-score-veto", count, () =>
        svc.importCsvStream(id, {
          source: vendor.source,
          ...csvImportHashes(vendor.source, csv),
          chunks: [csv],
        }),
      );
      expect(report.counts).toMatchObject({
        total: count,
        created: 1,
        merged: 1,
        unmapped: count - 2,
      });
      const result = await w.pool.query(
        "select shown_on_site, emailed from reply where tenant_id=$1",
        [id],
      );
      expect(result.rows).toEqual([{ shown_on_site: false, emailed: false }]);
      expect(
        (await w.pool.query("select 1 from import_reply_restriction where tenant_id=$1", [id]))
          .rowCount,
      ).toBe(1);
    } finally {
      await pool.end();
      await w.close();
    }
  },
  120_000,
);

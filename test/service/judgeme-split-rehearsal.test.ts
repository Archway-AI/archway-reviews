import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { compareReviewExports } from "../../scripts/compare-review-exports.ts";
import { createReviewsAdminClient } from "../../apps/admin/src/client.ts";
import {
  importParts,
  PART_ROWS,
  splitCsv,
  type FilePart,
} from "../../apps/admin/src/studio/views/importing/parts.ts";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { reconcileRatings } from "../../src/domain/migration-reconciliation.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead } from "../support/world.ts";

// Independent source ledger, in ascending star order. Neither the CSV parser nor
// the imported records supply the expected counts. Each file has at least two parts.
const small = {
  first: 40,
  overlap: 30,
  partRows: 20,
  hidden: 4,
  left: [5, 4, 4, 2, 4],
  right: [4, 4, 4, 4, 2],
};
const large = {
  first: 100_000,
  overlap: 2_500,
  partRows: PART_ROWS,
  hidden: 10_000,
  left: [10001, 10000, 10000, 5000, 10000],
  right: [10000, 10000, 10000, 10000, 5000],
};

const header = "id,product_id,rating,body,review_date,curated";
const midnight = Date.parse("2026-03-29T00:00:00Z");
const hidden = (i: number) => i % 20 === 3 || i % 20 === 19;

function record(i: number, source: typeof small, hide = hidden(i)) {
  const start = source.first - source.overlap;
  // A complete UTC date is exported twice. Many records share its first
  // and last millisecond. The next date introduces one new source ID.
  let date: string;
  if (i < start) date = new Date(midnight - (start - i)).toISOString();
  else if (i < start + source.overlap / 2) date = "2026-03-28T20:00:00.000-04:00";
  else if (i < source.first) date = "2026-03-29T19:59:59.999-04:00";
  else date = "2026-03-30T00:00:00.000Z";
  return `j${i},${i % 20 < 10 ? 42 : 77},${(i % 5) + 1},"Review ${i},\ncontinued",${date},${hide ? "hidden" : "ok"}`;
}

function command({ payload, part }: FilePart) {
  return { format: "judgeme" as const, payload, ...(part ? { part } : {}) };
}

async function rehearse(host: "shopify" | "commerce", source: typeof small) {
  const w = await createWorld();
  const pool = await reviewsAppPool(w.pool);
  try {
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
    const deps = { pool, clock: w.clock, keyring };
    const core = createReviewCore(deps);
    const { id } = await core.createTenant({ host, shopKey: "split.example.org" });
    const importer = createImportService({
      ...deps,
      core,
      resolveProductId: ({ productId }) => productId,
    });
    const handler = createAdminModerationHandler({
      core,
      importer,
      requests: { healthCard: vi.fn() },
      authenticate: async () => ({ tenantId: id, actor: lead }),
    });
    const client = createReviewsAdminClient({
      baseUrl: "https://reviews.example.org",
      fetchImpl: async (input, init) => handler(new Request(String(input), init)),
    });
    const { first, overlap, partRows, left, right } = source;
    const distinct = first + 1;
    const start = first - overlap;
    const checkedAt = performance.now();
    function file(from: number, of: number, final: boolean) {
      const csv = [header, ...Array.from({ length: of }, (_, k) => record(from + k, source))].join(
        "\n",
      );
      return {
        csv,
        receipt: {
          vendor: "judgeme",
          host,
          account: "synthetic-account",
          store: "split.example.org",
          windowBasis: "submittedAt",
          rows: of,
          from: final ? "2026-03-29T00:00:00Z" : "2026-03-28T00:00:00Z",
          through: final ? "2026-03-31T00:00:00Z" : "2026-03-30T00:00:00Z",
          sha256: createHash("sha256").update(csv).digest("hex"),
        },
      };
    }
    const a = file(0, first, false),
      b = file(start, overlap + 1, true);
    const preflight = await compareReviewExports(a.receipt, [Buffer.from(a.csv)], b.receipt, [
      Buffer.from(b.csv),
    ]);
    expect(preflight).toMatchObject({
      coverageVerified: false,
      needsReview: true,
      overlapHours: 24,
      unchanged: overlap,
      changed: 0,
      onlyInBaseline: start,
      onlyInFinal: 1,
      unresolvedRows: 0,
      submissionOverlap: {
        paired: overlap,
        changedTime: 0,
        missingFromBaseline: 0,
        missingFromFinal: 0,
        uncheckedRows: 0,
      },
    });
    const preflightMs = Math.round(performance.now() - checkedAt);
    const began = performance.now();
    let replayed = 0,
      batches = 0;
    for (const [csv, from, of, merged] of [
      [a.csv, 0, first, 0],
      [b.csv, start, overlap + 1, overlap],
    ] as const) {
      const parts = splitCsv(csv, partRows);
      expect(parts).toHaveLength(Math.ceil(of / partRows));
      let offset = 0;
      for (const part of parts) {
        expect(part.part).toEqual({ offset, of, rows: Math.min(of - offset, partRows) });
        const preview = await client.previewImport(command(part));
        expect(preview.rows).toHaveLength(part.rows);
        const wrong = preview.rows.filter((row, k) => {
          const index = offset + k;
          const action = index < merged ? "merge" : hidden(from + index) ? "hold" : "create";
          return row.row !== index + 1 || row.action !== action;
        });
        expect(wrong.length).toBe(0);
        offset += part.rows;
      }
      expect(offset).toBe(of);
      const progress: number[] = [];
      const report = await importParts(
        parts,
        (part) => client.runImport(command(part)),
        (done) => progress.push(done),
      );
      expect(progress).toEqual(parts.map((_, k) => Math.min((k + 1) * partRows, of)));
      const held = from === 0 ? source.hidden : 0;
      expect(report.counts).toEqual({
        total: of,
        created: of - merged,
        merged,
        publishedOnImport: of - merged - held,
        queuedForModeration: held,
        remoderationOpened: 0,
        conflictsOpened: 0,
        tombstoneSkipped: 0,
        unmapped: 0,
        conflicts: 0,
        mediaNotImported: 0,
        videosNotImported: 0,
        repliesDropped: 0,
      });
      batches += parts.length;
      for (const part of parts) {
        await expect(client.runImport(command(part))).rejects.toMatchObject({
          status: 409,
          code: "command_conflict",
          detail: { reason: "import_batch_already_completed" },
        });
        replayed += part.rows;
      }
    }
    expect(replayed).toBe(distinct + overlap);

    const importedMs = Math.round(performance.now() - began);
    // A new database can finish all 52 parts before the first statistics refresh.
    // Only the test owner gathers statistics. Reconciliation still runs as reviews_app.
    if (source === large) {
      await w.pool.query(
        "analyze review, review_revision, review_external_ref, import_batch, decision",
      );
    }
    const statisticsMs = Math.round(performance.now() - began) - importedMs;
    // Link by source ID before testing dependent fields so coincident ratings
    // or swapped dates cannot hide a lost identity. Count unlinked reviews too.
    // Each review keeps the original instant. A held revision starts its
    // moderation clock at import, even if that source instant is far earlier.
    const checked = await withTenantTransaction(pool, id, async (db) =>
      db.query(
        `with expected as (
         select i, case when i < $3 then timestamptz '2026-03-29 00:00:00+00' - ($3-i)*interval '1 millisecond'
                        when i < ($3+$2)/2 then timestamptz '2026-03-29 00:00:00+00'
                        when i < $2 then timestamptz '2026-03-29 23:59:59.999+00'
                        else timestamptz '2026-03-30 00:00:00+00' end as stamp
         from generate_series(0,$2::int) as ids(i)
       )
       select (select count(*)::int from review where tenant_id=$1) as reviews,
              (select count(*)::int from review_external_ref where tenant_id=$1) as refs,
              (select count(*)::int from import_batch where tenant_id=$1 and status='completed') as batches,
              (select sum((counts->>'total')::int)::int from import_batch where tenant_id=$1) as received,
              count(distinct f.review_id)::int as distinct_ids,
              count(*) filter (where r.submitted_at=e.stamp
                and r.source='import_judgeme' and r.product_id=case when e.i%20<10 then '42' else '77' end
                and v.rating=e.i%5+1 and v.body='Review '||e.i||','||chr(10)||'continued'
                and case when e.i%20 in (3,19)
                  then r.state='pending' and r.held_back_as='hidden' and r.published_revision is null
                       and v.submitted_at=$4::timestamptz
                  else r.state='published' and r.published_revision=v.n and r.published_rating=v.rating
                       and v.submitted_at=e.stamp end
              )::int as matched
       from expected e
       join review_external_ref f on f.tenant_id=$1 and f.source='import_judgeme' and f.source_id='j'||e.i
       join review r on r.tenant_id=f.tenant_id and r.id=f.review_id
       join review_revision v on v.tenant_id=r.tenant_id and v.review_id=r.id and v.n=r.current_revision`,
        [id, first, start, w.clock.now()],
      ),
    );
    expect(checked.rows).toEqual([
      {
        reviews: distinct,
        refs: distinct,
        batches,
        received: distinct + overlap,
        distinct_ids: distinct,
        matched: distinct,
      },
    ]);
    const expected = [
      { scope: "product", id: "42", stars: left },
      { scope: "product", id: "77", stars: [...right] },
    ];
    const snapshot = () => client.exportReviewRatings({ state: "published" });
    expect(reconcileRatings(expected, await snapshot())).toEqual({
      matched: true,
      subjects: 2,
      differences: [],
    });
    const baselineMs = Math.round(performance.now() - began);

    // A stale copy must not restore an erased boundary review. Hiding the
    // newest review needs a merchant decision, not an automatic unpublish.
    const erasedId = "j" + (first - 10);
    const erased = await withTenantTransaction(pool, id, async (db) =>
      db.query<{ id: string }>(
        "select review_id as id from review_external_ref where tenant_id=$1 and source='import_judgeme' and source_id=$2",
        [id, erasedId],
      ),
    );
    await core.eraseReview(id, erased.rows[0]!.id);
    const delta = {
      format: "judgeme" as const,
      payload: [header, record(first - 10, source), record(first, source, true)].join("\n"),
    };
    expect((await client.previewImport(delta)).rows).toMatchObject([
      { action: "skip", reason: "erased", rating: null, productId: null },
      { action: "merge", reason: "external_id" },
    ]);
    const changes = await client.runImport(delta);
    expect(changes.counts).toMatchObject({
      total: 2,
      created: 0,
      merged: 1,
      tombstoneSkipped: 1,
      remoderationOpened: 1,
      unmapped: 0,
      conflicts: 0,
    });
    await expect(client.runImport(delta)).rejects.toMatchObject({
      status: 409,
      detail: { reason: "import_batch_already_completed" },
    });
    const after = await withTenantTransaction(pool, id, async (db) =>
      db.query(
        `select f.source_id,m.source_status_after,r.state,
         (select count(*)::int from review where tenant_id=$1) as reviews,
         (select state from review where tenant_id=$1 and id=$3) as previous
       from remoderation_item m join review_external_ref f on f.tenant_id=m.tenant_id and f.review_id=m.review_id
       join review r on r.tenant_id=f.tenant_id and r.id=f.review_id
       where m.tenant_id=$1 and m.import_batch_id=$2`,
        [id, changes.batchId, erased.rows[0]!.id],
      ),
    );
    expect(after.rows).toEqual([
      {
        source_id: "j" + first,
        source_status_after: "hidden",
        state: "published",
        reviews: distinct,
        previous: "erased",
      },
    ]);
    const afterErasure = [
      expected[0],
      { scope: "product", id: "77", stars: [right[0]! - 1, ...right.slice(1)] },
    ];
    expect(reconcileRatings(afterErasure, await snapshot())).toEqual({
      matched: true,
      subjects: 2,
      differences: [],
    });
    if (source === large)
      console.info(
        JSON.stringify({
          host,
          distinct,
          hidden: source.hidden,
          batches,
          overlap,
          replayed,
          preflightMs,
          submissionOverlap: preflight.submissionOverlap,
          importedMs,
          statisticsMs,
          reconciliationMs: baselineMs - importedMs - statisticsMs,
          baselineMs,
          deltaMs: Math.round(performance.now() - began) - baselineMs,
        }),
      );
  } finally {
    await pool.end();
    await w.close();
  }
}

const hosts = ["shopify", "commerce"] as const;
it.each(hosts)(
  "accounts for a complete Judge.me UTC boundary day and a stale change on %s",
  (host) => rehearse(host, small),
);
it.runIf(process.env.REVIEWS_LARGE_REHEARSAL === "1" && !process.env.TEST_DATABASE_URL).each(hosts)(
  "reconciles 100,001 distinct Judge.me reviews across a complete UTC day overlap on %s",
  (host) => rehearse(host, large),
  600_000,
);

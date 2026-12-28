import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { splitCsv } from "../../apps/admin/src/studio/views/importing/parts.ts";
import { compareReviewExports } from "../../scripts/compare-review-exports.ts";
import { reconcileReviewLedger } from "../../scripts/reconcile-review-ledger.ts";
import { checkedLedger, type LedgerScope } from "../../scripts/review-ledger-source.ts";
import { parseOkendoCsv } from "../../src/domain/import-key.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService, csvImportHashes } from "../../src/service/importers.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { saveReplyRestrictions } from "../../src/store/import-reply-restrictions.ts";
import { withRepeatableReadTenantTransaction, withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { createWorld, type World } from "../support/world.ts";

const headers = {
  yotpo:
    "Review ID,Product ID,Review Score,Review Content,Review Status,Review Creation Date,Reviewer Display Name",
  judgeme: "id,product_id,rating,body,curated,review_date,reviewer_name",
  okendo: "reviewId,productId,rating,body,status,dateCreated,name",
};
const replyHeaders = {
  yotpo: ",Comment Content,Comment Public,Comment Date",
  judgeme: ",reply,reply_is_public,reply_date",
  okendo: ",reply,replyIsPublic,replyDateCreated",
};
const vendors = ["yotpo", "judgeme", "okendo"] as const;
const cases = vendors.flatMap((vendor) =>
  (["shopify", "commerce"] as const).map((host) => ({ host, vendor })),
);
const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const text = (id: string, body = id, status = "published", score = 4) =>
  [id, 17, score, body, status, "2026-01-01T12:00:00Z", "Private Writer"].join(",");
let world: World;
let pool: Awaited<ReturnType<typeof reviewsAppPool>>;
let core: ReturnType<typeof createReviewCore>;
let importer: ReturnType<typeof createImportService>;
beforeAll(async () => {
  world = await createWorld();
  pool = await reviewsAppPool(world.pool);
  const deps = {
    pool,
    clock: world.clock,
    keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
  };
  core = createReviewCore(deps);
  importer = createImportService({ ...deps, core, resolveProductId: ({ productId }) => productId });
});
afterAll(async () => {
  await pool.end();
  await world.close();
});

let n = 0;
async function fixture(
  vendor: LedgerScope["vendor"],
  host: LedgerScope["host"],
  first: string[],
  last: string[],
  {
    bom,
    replies,
    submissionWindows,
    header = headers[vendor],
  }: { bom?: boolean; replies?: boolean; submissionWindows?: boolean; header?: string } = {},
) {
  const store = "private-store-" + ++n;
  const { id } = await core.createTenant({ host, shopKey: store });
  const scope = { vendor, host, store, account: "private-vendor-account" };
  function file(rows: string[], later: boolean) {
    const csv = Buffer.from(
      (bom ? "\uFEFF" : "") + [header + (replies ? replyHeaders[vendor] : ""), ...rows].join("\n"),
    );
    const info = {
      ...scope,
      ...(submissionWindows && { windowBasis: "submittedAt" }),
      rows: rows.length,
      sha256: sha(csv),
      from: "2025-12-01T00:00:00Z",
      through: later ? "2026-01-04T12:00:00Z" : "2026-01-03T12:00:00Z",
    };
    return { csv, info, receipt: Buffer.from(JSON.stringify(info)) };
  }
  const a = file(first, false),
    b = file(last, true);
  const approved = await compareReviewExports(a.info, [a.csv], b.info, [b.csv], { ledger: true });
  const pin: LedgerScope = {
    ...scope,
    tenantId: id,
    lifecycleGeneration: "1",
    delivery: "whole",
    baselineReceiptSha256: sha(a.receipt),
    finalReceiptSha256: sha(b.receipt),
    comparisonSha256: sha(JSON.stringify(approved) + "\n"),
  };
  const source = `${vendor}_csv` as const;
  const receive = ({ csv }: { csv: Buffer }) =>
    importer.importCsvStream(id, {
      source,
      ...csvImportHashes(source, csv.toString()),
      chunks: [csv],
    });
  return { a, b, id, pin, receive };
}

it.each(cases)(
  "checks a pinned $vendor submission window against the $host snapshot",
  async ({ vendor, host }) => {
    const rows = [
      text("first"),
      text("second").replace("2026-01-01T12:00:00Z", "2025-12-31T19:00:00-05:00"),
    ];
    const { a, b, pin, receive } = await fixture(vendor, host, rows, rows.toReversed(), {
      submissionWindows: true,
    });
    await receive(a);
    await receive(b);
    const report = await reconcileReviewLedger(pool, pin, a, b);
    expect(report).toMatchObject({
      needsReview: false,
      coverageVerified: false,
      source: {
        submissionOverlap: {
          paired: 2,
          changedTime: 0,
          missingFromBaseline: 0,
          missingFromFinal: 0,
          uncheckedRows: 0,
        },
      },
      snapshot: { matchedFields: 2, timestampDifferences: 0 },
    });
    const withoutBasis = Buffer.from(JSON.stringify({ ...b.info, windowBasis: undefined }));
    await expect(
      reconcileReviewLedger(pool, { ...pin, finalReceiptSha256: sha(withoutBasis) }, a, {
        ...b,
        receipt: withoutBasis,
      }),
    ).rejects.toThrow("Unable to reconcile");
  },
);

const tagColumn = ",archway_private_tags_json";
function taggedRow(id: string, value: unknown) {
  const json = typeof value === "string" ? value : JSON.stringify(value);
  return text(id) + ',"' + json.replaceAll('"', '""') + '"';
}

async function insertTags(tenant: string, sourceId: string | null, tags: string[]) {
  await world.pool.query(
    `insert into review_follow_up(tenant_id,review_id,version,escalated,tags,note,history)
     select tenant_id,review_id,1,false,$3::text[],'Private team note','[]'
     from review_external_ref where tenant_id=$1 and ($2::text is null or source_id=$2)`,
    [tenant, sourceId, tags],
  );
}

it.each(cases)(
  "compares declared private tags without changing $vendor follow-ups on $host",
  async ({ vendor, host }) => {
    const valid = ["urgent-2", "café", "配送", "𐐨", "ａ"];
    const declared = taggedRow("internal-row", valid);
    const rows = [declared, taggedRow("explicit-empty", []), taggedRow("unspecified", "   ")];
    const { a, b, id, pin, receive } = await fixture(vendor, host, rows, rows.toReversed(), {
      header: headers[vendor] + tagColumn,
    });
    await receive(a);
    await receive(b);
    const counter = createQueryCounter(pool);
    const compare = () => reconcileReviewLedger(counter.pool, pin, a, b);
    const missing = await compare();
    expect(missing).toMatchObject({
      needsReview: true,
      snapshot: {
        matchedFields: 2,
        privateTagChecks: 2,
        privateTagDifferences: 1,
        unresolvedPrivateTags: 0,
      },
    });
    expect(counter.statements[0]).toBe("begin isolation level repeatable read, read only");
    expect(counter.statements).toHaveLength(8);
    const stored = async () =>
      (
        await world.pool.query(
          "select version,tags,note from review_follow_up where tenant_id=$1 order by tags",
          [id],
        )
      ).rows;
    expect(await stored()).toEqual([]);
    await insertTags(id, "internal-row", valid.toReversed());
    await insertTags(id, "unspecified", ["unrelated"]);
    const matched = await compare();
    expect(matched).toMatchObject({
      needsReview: false,
      snapshot: { matchedFields: 3, privateTagChecks: 2, privateTagDifferences: 0 },
    });
    await insertTags(id, "explicit-empty", ["private-inbox"]);
    const before = await stored();
    const changed = await compare();
    expect(changed).toMatchObject({
      needsReview: true,
      snapshot: { matchedFields: 2, privateTagChecks: 2, privateTagDifferences: 1 },
    });
    expect(await compare()).toEqual(changed);
    expect(await stored()).toEqual(before);
    expect(JSON.stringify([missing, matched, changed])).not.toMatch(
      /urgent-2|café|配送|private-inbox|unrelated|Private team note|internal-row/,
    );
  },
);

it.each(cases)(
  "holds malformed private tags and ignores ordinary $vendor tags on $host",
  async ({ vendor, host }) => {
    const invalid = [
      "not-json",
      '["ok",' + " ".repeat(4096) + '"long"]',
      "null",
      { tag: "sensitive" },
      [3],
      ["sensitive", "sensitive"],
      ["UPPER"],
      ["bad tag"],
      ["e\u0301"],
      ["a".repeat(33)],
      Array.from({ length: 13 }, (_, i) => "tag" + i),
    ];
    const rows = [...invalid, ""].map((value, i) => taggedRow("item-" + i, value) + ",ordinary");
    const { a, b, pin, receive } = await fixture(vendor, host, rows, rows.toReversed(), {
      header: headers[vendor] + tagColumn + ",tags",
    });
    await receive(a);
    await receive(b);
    const counter = createQueryCounter(pool);
    const report = await reconcileReviewLedger(counter.pool, pin, a, b);
    expect(report).toMatchObject({
      needsReview: true,
      snapshot: {
        matchedFields: 1,
        privateTagChecks: 0,
        privateTagDifferences: 0,
        unresolvedPrivateTags: invalid.length,
      },
    });
    expect(counter.statements.join(" ")).not.toContain("review_follow_up");
    expect(JSON.stringify(report)).not.toMatch(/sensitive|ordinary|not-json|item-/);
  },
);

it("uses the approved final private tags and keeps overlapping tenant IDs separate", async () => {
  const before = [taggedRow("overlap", ["former"]), taggedRow("cleared", ["historical"])];
  const after = [taggedRow("overlap", ["current"]), taggedRow("cleared", "")];
  const make = () =>
    fixture("okendo", "shopify", before, after, { header: headers.okendo + tagColumn });
  const one = await make();
  const two = await make();
  for (const store of [one, two]) {
    await store.receive(store.a);
    await store.receive(store.b);
  }
  await insertTags(one.id, "overlap", ["current"]);
  await insertTags(two.id, "overlap", ["former"]);
  const read = (store: typeof one) => reconcileReviewLedger(pool, store.pin, store.a, store.b);
  expect((await read(one)).snapshot).toMatchObject({
    privateTagChecks: 1,
    privateTagDifferences: 0,
  });
  expect(await read(two)).toMatchObject({
    needsReview: true,
    snapshot: { privateTagChecks: 1, privateTagDifferences: 1 },
  });
  expect((await read(one)).snapshot.privateTagDifferences).toBe(0);
  const tampered = Buffer.from(one.b.csv.toString().replace("current", "fiction"));
  await expect(
    reconcileReviewLedger(pool, one.pin, one.a, { ...one.b, csv: tampered }),
  ).rejects.toThrow(
    /^Unable to reconcile\. Check approved scope, receipts, comparison, bounds and offline snapshot\.$/,
  );
});

it("holds invalid stored private tags without flattening them into a valid set", async () => {
  const rows = [
    taggedRow("nested", ["first", "second"]),
    taggedRow("long", []),
    taggedRow("null", []),
  ];
  const { a, b, id, pin, receive } = await fixture("yotpo", "commerce", rows, rows.toReversed(), {
    header: headers.yotpo + tagColumn,
  });
  await receive(a);
  await receive(b);
  await world.pool.query(
    `insert into review_follow_up(tenant_id,review_id,version,escalated,tags,note,history)
     select tenant_id,review_id,1,false,
       case source_id
         when 'nested' then array[['first','second']]
         when 'long' then array[repeat('sensitive', 1000)]
         else array[null]::text[]
       end, '', '[]'
     from review_external_ref where tenant_id=$1`,
    [id],
  );
  const result = await reconcileReviewLedger(pool, pin, a, b);
  expect(result).toMatchObject({
    needsReview: true,
    snapshot: { matchedFields: 0, privateTagChecks: 3, privateTagDifferences: 3 },
  });
  expect(JSON.stringify(result)).not.toContain("sensitive");
});

it("does not attribute private tags across source aliases or erased reviews", async () => {
  const rows = [taggedRow("shared", ["team"]), taggedRow("erased", ["erase-me"])];
  const { a, b, id, pin, receive } = await fixture("judgeme", "commerce", rows, rows.toReversed(), {
    header: headers.judgeme + tagColumn,
  });
  await receive(a);
  await receive(b);
  await insertTags(id, "shared", ["team"]);
  await insertTags(id, "erased", ["erase-me"]);
  await world.pool.query(
    `insert into review_external_ref(tenant_id,review_id,source,source_id)
     select tenant_id,review_id,'import_okendo','second-source' from review_external_ref
     where tenant_id=$1 and source='import_judgeme' and source_id='shared'`,
    [id],
  );
  const erased = await world.pool.query(
    "select review_id from review_external_ref where tenant_id=$1 and source_id='erased'",
    [id],
  );
  await core.eraseReview(id, erased.rows[0].review_id);
  const result = await reconcileReviewLedger(pool, pin, a, b);
  expect(result).toMatchObject({
    needsReview: true,
    snapshot: { erased: 1, sharedTargets: 1, privateTagChecks: 0, privateTagDifferences: 0 },
  });
  expect(JSON.stringify(result)).not.toMatch(/erase-me|second-source|Private team note/);
});

it.each(cases)(
  "checks declared $vendor review languages against the $host snapshot without rewriting them",
  async ({ vendor, host }) => {
    const rows = [
      text("explicit", "Wonderful product") + ",pt-BR,pt_PT",
      text("alias", "A fine purchase") + ",,iw-IL",
      text("inferred", "This was made for my son") + ",,",
    ];
    const { a, b, id, pin, receive } = await fixture(vendor, host, rows, rows.toReversed(), {
      header: headers[vendor] + ",Review Language,locale",
    });
    await receive(a);
    await receive(b);
    const read = () => reconcileReviewLedger(pool, pin, a, b);
    const snapshot = await read();
    expect(snapshot).toMatchObject({
      needsReview: false,
      snapshot: {
        matchedFields: 3,
        languageChecks: 2,
        languageDifferences: 0,
        unresolvedLanguages: 0,
      },
    });
    const stored = await world.pool.query(
      "select language from review where tenant_id=$1 and language in ('pt','he') order by language",
      [id],
    );
    expect(stored.rows).toEqual([{ language: "he" }, { language: "pt" }]);
    await world.pool.query("update review set language=null where tenant_id=$1 and language='pt'", [
      id,
    ]);
    const drift = await read();
    expect(drift).toMatchObject({
      needsReview: true,
      snapshot: { matchedFields: 2, languageChecks: 2, languageDifferences: 1 },
    });
    expect(JSON.stringify(drift)).not.toMatch(/pt-BR|iw-IL|Wonderful product/);
    expect(await read()).toEqual(drift);
  },
);

it.each(cases)(
  "requires manual review of invalid or conflicting $vendor language fields on $host",
  async ({ vendor, host }) => {
    const rows = [
      text("invalid") + ",not a language,",
      text("conflict") + ",es-MX,en",
      text("mixed") + ",invalid,ja",
      text("incomplete") + ",en-A,ja",
      text("digit") + ",es-1,",
      text("duplicate-region") + ",en-US-US,",
    ];
    const { a, b, pin, receive } = await fixture(vendor, host, rows, rows.toReversed(), {
      header: headers[vendor] + ",language,lang",
    });
    await receive(a);
    await receive(b);
    const report = await reconcileReviewLedger(pool, pin, a, b);
    expect(report).toMatchObject({
      needsReview: true,
      snapshot: {
        matchedFields: 0,
        unresolvedLanguages: 6,
        languageChecks: 0,
        languageDifferences: 0,
      },
    });
    expect(JSON.stringify(report)).not.toContain("not a language");
  },
);

it("reconciles translated headers without dropping a held review", async () => {
  const before = [text("a", "Hola") + ",es-ES"];
  const after = [...before, text("b", "Otra", "oculta") + ",es-MX"];
  const { a, b, pin, receive } = await fixture("okendo", "commerce", before, after, {
    header:
      "ID de la reseña,ID del producto,Puntuación de la reseña,Contenido de la reseña,Estado de la reseña,Fecha de la reseña,Nombre del autor,Idioma de la reseña",
  });
  await receive(a);
  await receive(b);
  expect(await reconcileReviewLedger(pool, pin, a, b)).toMatchObject({
    needsReview: true,
    source: { unchanged: 1, onlyInFinal: 1, unresolvedRows: 1 },
    snapshot: {
      identities: 2,
      linked: 2,
      sourceHeld: 1,
      observedHeld: 1,
      languageChecks: 2,
      languageDifferences: 0,
      visibilityDifferences: 0,
    },
  });
});

it.each(cases)(
  "compares $vendor outcomes by source identity on $host without undoing holds or erasure",
  async ({ vendor, host }) => {
    const omitted = text("old-id");
    const erase = text("erased-id");
    const hidden = text("hidden-id", "Private review", "hidden");
    const first = [text("edit-id", "Original"), hidden, omitted, erase];
    const last = [hidden, text("edit-id", "Changed", "hidden", 2), erase, text("new-id")];
    const { a, b, pin, id, receive } = await fixture(vendor, host, first, last);
    await receive(a);
    const read = () => reconcileReviewLedger(pool, pin, a, b);
    const partial = await read();
    expect(partial.batches.final).toMatchObject({ missingRows: 4, matchedParts: 0 });
    expect(partial.snapshot.missing).toBe(1);
    const erased = await world.pool.query(
      "select review_id from review_external_ref where tenant_id=$1 and source_id='erased-id'",
      [id],
    );
    await core.eraseReview(id, erased.rows[0].review_id);
    await receive(b);
    const outcomes = async () =>
      (
        await world.pool.query(
          "select id,state,published_revision,held_back_as from review where tenant_id=$1 order by id",
          [id],
        )
      ).rows;
    const before = await outcomes();
    const report = await read();
    expect(report).toMatchObject({
      needsReview: true,
      coverageVerified: false,
      historicalRowOutcomesVerified: false,
      sourceAccountVerified: false,
      source: { changed: 1, onlyInBaseline: 1, onlyInFinal: 1, unchanged: 2, publishedToHeld: 1 },
      batches: {
        baseline: { matchedParts: 1, total: 4, created: 4, queuedForModeration: 1 },
        final: {
          matchedParts: 1,
          total: 4,
          created: 1,
          merged: 2,
          tombstoneSkipped: 1,
          remoderationOpened: 1,
          missingRows: 0,
        },
      },
      snapshot: {
        identities: 5,
        linked: 4,
        missing: 0,
        erased: 1,
        sourceHeld: 2,
        observedHeld: 1,
        visibilityDifferences: 1,
        ratingDifferences: 1,
        contentDifferences: 1,
        matchedFields: 3,
      },
    });
    expect(report.examples).toContainEqual({
      before: 1,
      after: 2,
      reason: "visibilityDifferences",
    });
    expect(await outcomes()).toEqual(before);
    const output = JSON.stringify(report);
    for (const value of [
      "Private Writer",
      "Original",
      "Private review",
      "edit-id",
      id,
      pin.store,
      pin.account,
      pin.comparisonSha256,
      a.info.sha256,
    ])
      expect(output).not.toContain(value);
  },
);

const withReply = (id: string, reply: string, shown: string, status = "published") =>
  [text(id, id, status), reply, shown, "2026-01-02T07:30:00Z"].join(",");

it.each([
  ...cases.map((c) => ({ ...c, stored: "17" })),
  ...cases.filter((c) => c.vendor === "okendo").map((c) => ({ ...c, stored: "shopify-17" })),
])(
  "withdraws a legacy reply rejected by current lint on $vendor and $host under $stored",
  async ({ vendor, host, stored }) => {
    const legacy = "Si cambias tu reseña te daremos un descuento.";
    const rows = ["withdraw", "other", "edited", "absent"];
    const before = rows.map(
      (ref) => withReply(ref, ref === "absent" ? "" : "Previously accepted", "yes") + ",false",
    );
    const after = rows.map(
      (ref) => withReply(ref, ref === "other" ? "Te demandaremos." : legacy, "yes") + ",true",
    );
    const { a, b, id, receive } = await fixture(vendor, host, before, after, {
      header: headers[vendor] + replyHeaders[vendor] + ",reply_email_only",
    });
    if (stored === "17") await receive(a);
    else
      await importer.importNormalizedRows(id, {
        source: "import_okendo",
        fileHash: "older-form",
        rows: parseOkendoCsv(a.csv.toString()).map((r) => ({ ...r, productId: stored })),
      });
    // Restore untouched legacy imports as they existed under the previous rules.
    const result = await world.pool.query(
      `update reply r set body=$2, edited_at=case when x.source_id='edited' then now() else null end
       from review_external_ref x where r.tenant_id=$1 and x.tenant_id=r.tenant_id
         and x.review_id=r.review_id and r.author_id='import' and r.shown_on_site`,
      [id, legacy],
    );
    expect(result.rowCount).toBe(3);
    const visible = async () =>
      (await createPublicReads(pool).productPage(id, stored, {})).reviews
        .filter((row) => row.replies.length > 0)
        .map((row) => row.body)
        .toSorted();
    expect(await visible()).toEqual(["edited", "other", "withdraw"]);
    const preview = await importer.previewCsv!(id, `${vendor}_csv`, b.csv.toString());
    expect(preview.rows.every((r) => r.privateReply && r.reason === "invalid_content")).toBe(true);
    expect(await visible()).toEqual(["edited", "other", "withdraw"]);
    const update = await receive(b);
    expect(update.counts).toMatchObject({ unmapped: 4, created: 0, merged: 0 });
    expect(await visible()).toEqual(["edited", "other"]);
    const held = await world.pool.query(
      `select 1 from import_reply_restriction
       where tenant_id=$1 and reference_digest=import_reply_reference($1,$2,'withdraw')
         and product_digest=import_reply_permission(reference_digest,$3,null,decode($4,'hex'))`,
      [id, "import_" + vendor, stored, sha(legacy)],
    );
    expect(held.rowCount).toBe(1);
    const replies = await world.pool.query("select emailed from reply where tenant_id=$1", [id]);
    expect(replies.rows).toEqual(Array.from({ length: 3 }, () => ({ emailed: false })));
  },
);

it.each(cases)(
  "requires reconciliation when distinct $vendor rows share an import key and disagree on rating on $host",
  async ({ vendor, host }) => {
    for (const scores of [
      [1, 5],
      [5, 1],
    ]) {
      const rows = scores.map((score) =>
        text("ref-" + score, "Same anonymous feedback", "published", score),
      );
      const { a, b, pin, receive } = await fixture(vendor, host, rows, rows.toReversed());
      await receive(a);
      await receive(b);
      const report = await reconcileReviewLedger(pool, pin, a, b);
      expect(report).toMatchObject({
        needsReview: true,
        snapshot: { sharedTargets: 2, ratingDifferences: 1, matchedFields: 0 },
      });
      expect(JSON.stringify(report)).not.toContain("Same anonymous feedback");
    }
  },
);

it.each(cases)(
  "reports a flagged Spanish reply and its entire $vendor row at either rating on $host",
  async ({ vendor, host }) => {
    const rows = [1, 5].flatMap((score) => [
      [
        text("flagged-" + score, "Valid review " + score, "published", score),
        "Si cambias tu reseña te daremos un descuento.",
        "yes",
        "2026-01-02T07:30:00Z",
      ].join(","),
      [
        text("safe-" + score, "Another review " + score, "published", score),
        "Gracias por tu reseña.",
        "yes",
        "2026-01-02T07:30:00Z",
      ].join(","),
    ]);
    const { a, b, pin, id, receive } = await fixture(vendor, host, rows, rows.toReversed(), {
      replies: true,
    });
    const result = await receive(a);
    expect(result.unmapped).toEqual([
      { rowIndex: 0, reason: "invalid_content" },
      { rowIndex: 2, reason: "invalid_content" },
    ]);
    const page = await createPublicReads(pool).productPage(id, "17", {});
    expect(page.reviews.map((r) => r.rating).toSorted()).toEqual([1, 5]);
    expect(page.reviews.flatMap((r) => r.replies.map((x) => x.body))).toEqual([
      "Gracias por tu reseña.",
      "Gracias por tu reseña.",
    ]);
    expect((await reconcileReviewLedger(pool, pin, a, b)).needsReview).toBe(true);
    expect(
      (await world.pool.query("select 1 from reply where tenant_id=$1 and emailed", [id])).rowCount,
    ).toBe(0);
  },
);

it.each(["shopify", "commerce"] as const)(
  "checks legacy product spellings only for the Okendo alias of a stored %s reply",
  async (host) => {
    const rows = [
      withReply("open", "Reviewed reply", "yes"),
      withReply("two", "Different reply", "yes"),
    ].map((r) => r.replace(",17,", ",shopify-17,"));
    const { a, b, pin, id, receive } = await fixture("judgeme", host, rows, rows.toReversed(), {
      replies: true,
    });
    await receive(a);
    await receive(b);
    const read = () => reconcileReviewLedger(pool, pin, a, b);
    const restrict = (
      source: string,
      sourceId: string,
      productId: string,
      variantId: string | null,
    ) =>
      withTenantTransaction(pool, id, (db) =>
        saveReplyRestrictions(db, id, [
          { source, sourceId, productId, variantId, digest: sha("Reviewed reply") },
        ]),
      );
    await restrict("import_judgeme", "open", "17", null);
    await restrict("import_okendo", "later", "18", null);
    await restrict("import_okendo", "later", "17", "different");
    await world.pool.query(
      `insert into review_external_ref(tenant_id,review_id,source,source_id)
       select tenant_id,review_id,'import_okendo','later' from review_external_ref
       where tenant_id=$1 and source='import_judgeme' and source_id='open'`,
      [id],
    );
    expect((await read()).needsReview).toBe(false);
    await restrict("import_okendo", "later", "17", null);
    const report = await read();
    expect(report).toMatchObject({
      needsReview: true,
      snapshot: { linked: 2, matchedFields: 1, restrictedPublicReplies: 1 },
    });
    expect(JSON.stringify(report)).not.toContain("Reviewed reply");
    expect(await read()).toEqual(report);
  },
);

it("holds a public import when an earlier private restriction survives under another alias", async () => {
  const rows = [
    withReply("open", "Reviewed reply", "yes"),
    withReply("two", "Different reply", "yes"),
  ];
  const { a, b, pin, id, receive } = await fixture("yotpo", "shopify", rows, rows.toReversed(), {
    replies: true,
  });
  await receive(a);
  await receive(b);
  const read = () => reconcileReviewLedger(pool, pin, a, b);
  await world.pool.query(
    `insert into review_external_ref(tenant_id,review_id,source,source_id)
     select tenant_id,review_id,'import_okendo','prior-' || source_id from review_external_ref
     where tenant_id=$1 and source='import_yotpo'`,
    [id],
  );
  const restrict = async (sourceId: string, productId: string, variantId: string | null) =>
    withTenantTransaction(pool, id, (db) =>
      saveReplyRestrictions(db, id, [
        { source: "import_okendo", sourceId, productId, variantId, digest: sha("Reviewed reply") },
      ]),
    );
  await restrict("prior-two", "17", null);
  await restrict("prior-open", "18", null);
  await restrict("prior-open", "17", "other-variant");
  expect((await read()).needsReview).toBe(false);
  await restrict("prior-open", "17", null);
  const report = await read();
  expect(report.needsReview).toBe(true);
  expect(report.snapshot).toMatchObject({
    linked: 2,
    matchedFields: 1,
    restrictedPublicReplies: 1,
    replyPermissionDifferences: 0,
    replyExposureDifferences: 0,
  });
  expect(JSON.stringify(report)).not.toContain("Reviewed reply");
  expect(await read()).toEqual(report);
});

it.each(cases)(
  "checks the imported reply on $vendor / $host without disclosing private text or repairing it",
  async ({ vendor, host }) => {
    const rows = [
      withReply("open", "  Thanks kindly  ", "yes"),
      withReply("closed", "Private answer", "no"),
    ];
    const { a, b, pin, id, receive } = await fixture(vendor, host, rows, rows.toReversed(), {
      replies: true,
    });
    await receive(a);
    await receive(b);
    const read = () => reconcileReviewLedger(pool, pin, a, b);
    expect((await read()).needsReview).toBe(false);
    const pages = createPublicReads(pool);
    const visible = async () =>
      (await pages.productPage(id, "17", {})).reviews
        .flatMap((r) => r.replies.map((x) => x.body))
        .toSorted();
    expect(await visible()).toEqual(["Thanks kindly"]);
    await world.pool.query(
      `update reply set body=case when shown_on_site then 'Replaced answer' else body end,
         posted_at=posted_at + interval '1 second', shown_on_site=true where tenant_id=$1`,
      [id],
    );
    const report = await read();
    expect(report.needsReview).toBe(true);
    expect(report.snapshot).toMatchObject({
      linked: 2,
      matchedFields: 0,
      sourceReplies: 2,
      importedReplies: 2,
      replyContentDifferences: 1,
      replyTimestampDifferences: 2,
      replyPermissionDifferences: 1,
      replyExposureDifferences: 2,
    });
    expect(await read()).toEqual(report);
    expect(await visible()).toEqual(["Private answer", "Replaced answer"]);
    for (const value of [
      "Private answer",
      "Thanks kindly",
      "Replaced answer",
      sha("Private answer"),
      id,
    ])
      expect(JSON.stringify(report)).not.toContain(value);
  },
);

it.each(vendors)(
  "checks a %s permission withdrawal separately from a held review",
  async (vendor) => {
    const first = [withReply("withdraw", "Answer", "yes"), withReply("on-hold", "Other", "yes")];
    const last = [
      withReply("withdraw", "Answer", "no"),
      withReply("on-hold", "Other", "yes", "hidden"),
    ];
    const { a, b, pin, id, receive } = await fixture(vendor, "commerce", first, last, {
      replies: true,
    });
    await receive(a);
    const read = () => reconcileReviewLedger(pool, pin, a, b);
    expect((await read()).snapshot).toMatchObject({
      replyPermissionDifferences: 1,
      replyExposureDifferences: 2,
    });
    await receive(b);
    expect((await read()).snapshot).toMatchObject({
      replyPermissionDifferences: 0,
      replyExposureDifferences: 1,
      visibilityDifferences: 1,
    });
    const page = await createPublicReads(pool).productPage(id, "17", {});
    expect(page.reviews.flatMap((x) => x.replies.map((r) => r.body))).toEqual(["Other"]);
  },
);

it("checks stored permission on a held review while excluding erased replies", async () => {
  const rows = [withReply("held", "Hidden", "?", "hidden"), withReply("erase", "Erased", "yes")];
  const { a, b, pin, receive, id } = await fixture("okendo", "commerce", rows, rows.toReversed(), {
    replies: true,
  });
  await receive(a);
  await receive(b);
  const erased = await world.pool.query(
    "select review_id from review_external_ref where tenant_id=$1 and source_id='erase'",
    [id],
  );
  await core.eraseReview(id, erased.rows[0].review_id);
  await world.pool.query(
    "update reply set shown_on_site=true where tenant_id=$1 and body='Hidden'",
    [id],
  );
  const report = await reconcileReviewLedger(pool, pin, a, b);
  expect(report.snapshot).toMatchObject({
    linked: 1,
    erased: 1,
    sourceReplies: 1,
    importedReplies: 1,
    replyPermissionDifferences: 1,
    replyExposureDifferences: 0,
  });
});

it("keeps local, duplicate, removed, and emailed replies separate from intact imports", async () => {
  const rows = ["staff", "multiple", "gone", "mail", "unknown"].map((k) =>
    withReply(k, k, k === "unknown" ? "?" : "yes"),
  );
  const next = rows
    .toReversed()
    .map((r) => (r.startsWith("gone,") ? withReply("gone", "", "") : r));
  const { a, b, pin, receive, id } = await fixture("yotpo", "shopify", rows, next, {
    replies: true,
  });
  await receive(a);
  await receive(b);
  await world.pool.query(
    `update reply set author_id='operator' where tenant_id=$1 and body='staff'`,
    [id],
  );
  await world.pool.query(
    `insert into reply(tenant_id,review_id,shown_on_site,emailed,body,author_id,posted_at)
      select tenant_id,review_id,shown_on_site,emailed,body,author_id,posted_at from reply where tenant_id=$1 and body='multiple'`,
    [id],
  );
  await world.pool.query(`update reply set emailed=true where tenant_id=$1 and body='mail'`, [id]);
  const result = await reconcileReviewLedger(pool, pin, a, b);
  expect(result).toMatchObject({
    needsReview: true,
    source: { unresolvedRows: 2 },
    snapshot: {
      matchedFields: 1,
      sourceReplies: 4,
      importedReplies: 4,
      missingReplies: 1,
      multipleReplies: 1,
      unexpectedReplies: 1,
      emailedReplies: 1,
      replyExposureDifferences: 3,
    },
  });
});

it.each(cases)(
  "checks the installation generation before reading $vendor exports on $host",
  async ({ vendor, host }) => {
    const { a, b, pin } = await fixture(vendor, host, [text("first")], [text("second")]);
    const reads = new Set<string>();
    const observe = (name: string, file: typeof a) => ({
      get receipt() {
        reads.add(name);
        return file.receipt;
      },
      get csv() {
        reads.add(name);
        return file.csv;
      },
    });
    const baseline = observe("baseline", a);
    const final = observe("final", b);
    for (const lifecycleGeneration of [
      "0",
      "01",
      "+1",
      "9223372036854775808",
      "9999999999999999999",
    ]) {
      await expect(
        reconcileReviewLedger(pool, { ...pin, lifecycleGeneration }, baseline, final),
      ).rejects.toThrow("Unable to reconcile");
      expect(reads.size).toBe(0);
    }
    const approved = { ...pin, lifecycleGeneration: "9223372036854775807" };
    const ledger = await checkedLedger(approved, baseline, final);
    expect(ledger.rows.size).toBe(2);
    expect(reads).toEqual(new Set(["baseline", "final"]));
  },
);

it("requires independently pinned files, comparison, tenant, account, host, lifecycle and application role", async () => {
  const rows = [text("private-source"), text("another")];
  const { a, b, pin, receive } = await fixture("judgeme", "commerce", rows, rows.toReversed());
  await receive(a);
  await receive(b);
  const check = (patch: Partial<LedgerScope>) =>
    reconcileReviewLedger(pool, { ...pin, ...patch }, a, b);
  expect(await check({})).toMatchObject({
    needsReview: false,
    coverageVerified: false,
    snapshot: { matchedFields: 2 },
  });
  const another = await world.tenant();
  for (const patch of [
    { tenantId: another.id },
    { host: "shopify" },
    { vendor: "yotpo" },
    { store: "different" },
    { account: "different" },
    { lifecycleGeneration: "2" },
    { comparisonSha256: "a".repeat(64) },
    { baselineReceiptSha256: sha(b.receipt) },
    { finalReceiptSha256: sha(a.receipt) },
  ] as const)
    await expect(check(patch)).rejects.toThrow("Unable to reconcile");
  await expect(reconcileReviewLedger(world.pool, pin, a, b)).rejects.toThrow("Unable to reconcile");
  await expect(reconcileReviewLedger(pool, pin, a, { ...b, csv: a.csv })).rejects.toThrow(
    "Unable to reconcile",
  );
  await expect(
    reconcileReviewLedger(pool, pin, a, { ...b, receipt: Buffer.alloc(4097) }),
  ).rejects.toThrow("Unable to reconcile");
  const ambiguous = Buffer.from('{"account":"another",' + b.receipt.toString().slice(1));
  await expect(
    reconcileReviewLedger(pool, { ...pin, finalReceiptSha256: sha(ambiguous) }, a, {
      ...b,
      receipt: ambiguous,
    }),
  ).rejects.toThrow("Unable to reconcile");
  const csv = Buffer.from([headers.judgeme, rows[0], rows[0]].join("\n"));
  const receipt = Buffer.from(JSON.stringify({ ...b.info, sha256: sha(csv) }));
  await expect(
    reconcileReviewLedger(pool, { ...pin, finalReceiptSha256: sha(receipt) }, a, { csv, receipt }),
  ).rejects.toThrow("Unable to reconcile");
  await world.pool.query("update tenant set uninstalled_at=now() where id=$1", [pin.tenantId]);
  await expect(check({})).rejects.toThrow("Unable to reconcile");
  await world.pool.query("update tenant set uninstalled_at=null where id=$1", [pin.tenantId]);
  await expect(check({})).rejects.toThrow("Unable to reconcile");
});

it.each(["shopify", "commerce"] as const)(
  "rejects a host-only uninstall on %s even with the current generation",
  async (host) => {
    const rows = [text("one"), text("two")];
    const { a, b, pin, receive } = await fixture("okendo", host, rows, rows.toReversed());
    await world.pool.query(
      `insert into host_install (tenant_id,host,shop_domain,installed_at,updated_at)
       values ($1,$2,$3,now(),now())`,
      [pin.tenantId, host, pin.store],
    );
    await receive(a);
    await receive(b);
    expect((await reconcileReviewLedger(pool, pin, a, b)).needsReview).toBe(false);
    // Exercise each signal independently while leaving the tenant installed.
    await world.pool.query(
      host === "shopify"
        ? "update host_install set install_state='uninstalled' where tenant_id=$1"
        : "update host_install set uninstalled_at=now() where tenant_id=$1",
      [pin.tenantId],
    );
    const current = await world.pool.query(
      "select lifecycle_generation,uninstalled_at from tenant where id=$1",
      [pin.tenantId],
    );
    expect(current.rows).toEqual([{ lifecycle_generation: "2", uninstalled_at: null }]);
    await expect(
      reconcileReviewLedger(pool, { ...pin, lifecycleGeneration: "2" }, a, b),
    ).rejects.toThrow("Unable to reconcile");
  },
);

it.each(vendors)("flags a retained %s hold after an explicit pending update", async (vendor) => {
  const pending = text("still-pending", "No hold", "pending");
  const { a, b, pin, receive } = await fixture(
    vendor,
    "commerce",
    [text("old", "Held", "hidden"), pending, text("unknown", "Unclear", "hidden")],
    [text("old", "Held", "pending"), pending, text("unknown", "Unclear", "uncertain")],
  );
  await receive(a);
  await receive(b);
  const report = await reconcileReviewLedger(pool, pin, a, b);
  expect(report).toMatchObject({
    needsReview: true,
    source: { unresolvedRows: 1 },
    snapshot: {
      sourceHeld: 3,
      observedHeld: 3,
      holdDifferences: 1,
      visibilityDifferences: 0,
      matchedFields: 2,
    },
  });
  expect(report.examples).toContainEqual({ before: 1, after: 1, reason: "holdDifferences" });
});

it("keeps sparse removal records visible in the gap count even if the importer omitted them", async () => {
  const { a, b, pin, receive } = await fixture(
    "judgeme",
    "shopify",
    [text("known"), text("removed")],
    [text("known"), "removed,17,,,deleted,,"],
  );
  await receive(a);
  await receive(b);
  expect(await reconcileReviewLedger(pool, pin, a, b)).toMatchObject({
    needsReview: true,
    source: { deletionLabels: 1 },
    batches: { final: { matchedParts: 1, missingRows: 1, total: 1 } },
    snapshot: { linked: 2, visibilityDifferences: 1, uncomparable: 1 },
  });
});

it("counts all missing identities without exposing raw inputs or more than 25 examples", async () => {
  const rows = Array.from({ length: 40 }, (_, i) => text("private-" + i));
  const { a, b, pin } = await fixture("yotpo", "shopify", rows, rows.toReversed());
  const other = await fixture("yotpo", "shopify", rows, rows.toReversed());
  await other.receive(other.a);
  await other.receive(other.b);
  const report = await reconcileReviewLedger(pool, pin, a, b);
  expect(report).toMatchObject({
    needsReview: true,
    snapshot: { missing: 40, linked: 0 },
    batches: { baseline: { missingRows: 40 }, final: { missingRows: 40 } },
  });
  expect(report.examples).toHaveLength(25);
  expect(JSON.stringify(report)).not.toContain("private-");
  const receipt = Buffer.from("private-receipt-bytes");
  await expect(
    reconcileReviewLedger(
      pool,
      { ...pin, baselineReceiptSha256: sha(receipt) },
      { ...a, receipt },
      b,
    ),
  ).rejects.toThrow(
    /^Unable to reconcile\. Check approved scope, receipts, comparison, bounds and offline snapshot\.$/,
  );
});

it("fails closed on contradictory counts, failed batches and missing part evidence", async () => {
  const rows = [text("one"), text("two")];
  const { a, b, pin, receive } = await fixture("okendo", "shopify", rows, rows.toReversed());
  await receive(a);
  const final = await receive(b);
  const verify = () => reconcileReviewLedger(pool, pin, a, b);
  await world.pool.query(
    'update import_batch set counts=counts||\'{"part":{"rows":2,"of":3,"offset":1}}\' where id=$1',
    [final.batchId],
  );
  expect((await verify()).batches.final).toMatchObject({ matchedParts: 0, missingRows: 2 });
  await world.pool.query("update import_batch set counts=counts||'{\"created\":2}' where id=$1", [
    final.batchId,
  ]);
  await expect(verify()).rejects.toThrow("Unable to reconcile");
  await world.pool.query("update import_batch set status='failed' where id=$1", [final.batchId]);
  expect(await verify()).toMatchObject({
    needsReview: true,
    batches: { final: { missingRows: 2 }, incompleteAttempts: 1 },
  });
});

it("accounts for a scrubbed reference using only the vendor tombstone", async () => {
  const rows = [text("private-hidden", "held", "hidden"), text("kept")];
  const { id, a, b, pin, receive } = await fixture("okendo", "commerce", rows, rows.toReversed());
  await receive(a);
  const held = await world.pool.query(
    "select id from review where tenant_id=$1 and state='pending'",
    [id],
  );
  await core.eraseReview(id, held.rows[0].id);
  await core.finalizeErasure(id, held.rows[0].id);
  const refs = await world.pool.query(
    "select source_id from review_external_ref where tenant_id=$1",
    [id],
  );
  expect(refs.rows).toEqual([{ source_id: "kept" }]);
  await receive(b);
  expect(await reconcileReviewLedger(pool, pin, a, b)).toMatchObject({
    needsReview: true,
    batches: { final: { tombstoneSkipped: 1 } },
    snapshot: { erased: 1, linked: 1, missing: 0, identities: 2, matchedFields: 1 },
  });
});

it("flags distinct references sharing a review, repeated receipts and unrelated records", async () => {
  const rows = [text("one", "Repeated"), text("two", "Repeated")];
  const { a, b, pin, receive } = await fixture("okendo", "shopify", rows, rows);
  await receive(a);
  await receive({ csv: Buffer.from(headers.okendo + "\n" + text("other")) });
  expect(await reconcileReviewLedger(pool, pin, a, b)).toMatchObject({
    needsReview: true,
    batches: { final: { reusedParts: 1 } },
    snapshot: { sharedTargets: 2, outsideLedger: 1, matchedFields: 0 },
  });
});

it.each([2, 2001])("matches Studio's BOM-prefixed upload of %i rows", async (size) => {
  const rows = Array.from({ length: size }, (_, i) => text("item-" + i));
  const { a, b, id, pin } = await fixture("judgeme", "shopify", rows, rows.toReversed(), {
    bom: true,
  });
  const source = "judgeme_csv";
  for (const input of [a, b]) {
    const decoded = await new Blob([input.csv]).text();
    expect(sha(decoded)).not.toBe(input.info.sha256);
    const parts = splitCsv(decoded);
    expect(parts).toHaveLength(size === 2 ? 1 : 2);
    for (const { payload, part } of parts)
      await importer.importCsvStream(id, {
        source,
        ...csvImportHashes(source, payload),
        chunks: [payload],
        part,
      });
  }
  expect((await reconcileReviewLedger(pool, pin, a, b)).batches.final.missingRows).toBe(size);
  const report = await reconcileReviewLedger(pool, { ...pin, delivery: "studio" }, a, b);
  expect(report.needsReview).toBe(false);
  expect(report.batches.final).toMatchObject({ matchedParts: size === 2 ? 1 : 2, missingRows: 0 });
});

it("keeps a leading BOM in direct whole-stream import hashes", async () => {
  const rows = [text("first"), text("second")];
  const { a, b, pin, receive } = await fixture("okendo", "commerce", rows, rows.toReversed(), {
    bom: true,
  });
  await receive(a);
  await receive(b);
  expect((await reconcileReviewLedger(pool, pin, a, b)).needsReview).toBe(false);
  const studio = await reconcileReviewLedger(pool, { ...pin, delivery: "studio" }, a, b);
  expect(studio.batches.final.missingRows).toBe(2);
});

type PlanNode = {
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Join Filter"?: number;
  Plans?: PlanNode[];
};

function peakNodeVisits(node: PlanNode): number {
  const rows =
    node["Actual Rows"] +
    (node["Rows Removed by Filter"] ?? 0) +
    (node["Rows Removed by Join Filter"] ?? 0);
  return Math.max(rows * node["Actual Loops"], ...(node.Plans ?? []).map(peakNodeVisits));
}

it("checks actual Studio part digests and counts, including incomplete uploads", async () => {
  const size =
    process.env.REVIEWS_LEDGER_SCALE === "1" && !process.env.TEST_DATABASE_URL ? 100001 : 2101;
  const replies = process.env.REVIEWS_LEDGER_REPLIES === "1";
  const tags = process.env.REVIEWS_LEDGER_PRIVATE_TAGS === "1" && !process.env.TEST_DATABASE_URL;
  const rows = Array.from({ length: size }, (_, i) => {
    const row = replies
      ? withReply("row-" + i, "Thanks " + i, i % 2 ? "yes" : "no")
      : text("row-" + i);
    const language = i % 2 ? ",pt_BR" : ",es-MX";
    return row + language + (tags ? ',"[""priority"",""returns""]"' : "");
  });
  const { a, b, id, pin } = await fixture("yotpo", "shopify", rows, rows.toReversed(), {
    header:
      headers.yotpo + (replies ? replyHeaders.yotpo : "") + ",language" + (tags ? tagColumn : ""),
  });
  const parts = [a, b].flatMap((f) => splitCsv(f.csv.toString()));
  const source = "yotpo_csv";
  const upload = async ({ payload, part }: (typeof parts)[number]) =>
    importer.importCsvStream(id, {
      source,
      ...csvImportHashes(source, payload),
      chunks: [payload],
      part,
    });
  const last = parts.pop()!;
  for (const part of parts) await upload(part);
  const counter = createQueryCounter(pool);
  const verify = () => reconcileReviewLedger(counter.pool, { ...pin, delivery: "studio" }, a, b);
  const partial = await verify();
  expect(partial.needsReview).toBe(true);
  expect(partial.batches.final.missingRows).toBe(last.rows);
  expect(partial.snapshot.missing).toBe(0);
  await upload(last);
  if (tags) await insertTags(id, null, ["returns", "priority"]);
  for (let run = 0; run < 3; run++) {
    counter.reset();
    const started = performance.now(),
      cpu = process.cpuUsage();
    const result = await verify();
    const ms = performance.now() - started,
      used = process.cpuUsage(cpu);
    expect(result).toMatchObject({
      needsReview: false,
      snapshot: {
        identities: size,
        matchedFields: size,
        languageChecks: size,
        privateTagChecks: tags ? size : 0,
        privateTagDifferences: 0,
        unresolvedPrivateTags: 0,
        languageDifferences: 0,
        unresolvedLanguages: 0,
        sourceReplies: replies ? size : 0,
        importedReplies: replies ? size : 0,
      },
    });
    expect(counter.statements[0]).toBe("begin isolation level repeatable read, read only");
    expect(counter.statements.length).toBe(8 + Math.floor(size / 2048));
    if (process.env.REVIEWS_LEDGER_BENCH === "1")
      console.info(
        JSON.stringify({
          size,
          replies,
          languageChecks: result.snapshot.languageChecks,
          privateTagChecks: result.snapshot.privateTagChecks,
          run,
          ms,
          statements: counter.statements.length,
          rowsPerSecond: Math.round((2000 * size) / ms),
          nodeCpuMs: (used.user + used.system) / 1000,
          nodePeakKiB: process.resourceUsage().maxRSS,
        }),
      );
  }
  // Inspect the same cursor outside the timed runs, only on the isolated fixture.
  if (process.env.TEST_DATABASE_URL) return;
  const cursor = counter.statements.find((sql) => sql.startsWith("declare ledger_refs "));
  if (!tags) expect(counter.statements.join(" ")).not.toContain("review_follow_up");
  if (!cursor) throw new Error("Missing ledger cursor");
  await withRepeatableReadTenantTransaction(pool, id, async (db) => {
    const { rows: plans } = await db.query<{
      "QUERY PLAN": [{ Plan: PlanNode; "Execution Time": number }];
    }>("explain (analyze, timing off, format json) " + cursor, [
      id,
      "import_yotpo",
      ...(tags ? [Array.from({ length: size }, (_, i) => sha("row-" + i))] : []),
    ]);
    const plan = plans[0]?.["QUERY PLAN"][0];
    if (!plan) throw new Error("Missing ledger execution plan");
    const peakVisits = peakNodeVisits(plan.Plan);
    if (process.env.REVIEWS_LEDGER_BENCH === "1")
      console.info(JSON.stringify({ size, replies, peakVisits, cursorMs: plan["Execution Time"] }));
    // Allow different plan shapes while catching one full tenant scan per review.
    expect(peakVisits).toBeGreaterThanOrEqual(size);
    expect(peakVisits).toBeLessThan(size * 8);
  });
}, 600_000);

it.each(cases)(
  "separates email-only declarations from delivery and public replies on $vendor / $host",
  async ({ vendor, host }) => {
    const first = [
      withReply("a", "Private answer", "yes") + ",false",
      withReply("b", "Restricted answer", "no") + ",true",
      withReply("c", "Allowed answer", "yes") + ",false",
    ];
    const last = [
      withReply("a", "Private answer", "yes") + ",true",
      withReply("b", "Restricted answer", "yes") + ",false",
      first[2]!,
    ];
    const { a, b, pin, id, receive } = await fixture(vendor, host, first, last, {
      header: headers[vendor] + replyHeaders[vendor] + ",reply_email_only",
    });
    const visible = async () =>
      (await createPublicReads(pool).productPage(id, "17", {})).reviews
        .flatMap((r) => r.replies.map((x) => x.body))
        .toSorted();
    await receive(a);
    expect(await visible()).toEqual(["Allowed answer", "Private answer"]);
    const preview = await importer.previewCsv!(id, `${vendor}_csv`, b.csv.toString());
    expect(preview.rows.map((row) => row.privateReply)).toEqual([true, true, false]);
    await receive(b);
    expect(await visible()).toEqual(["Allowed answer"]);
    const report = await reconcileReviewLedger(pool, pin, a, b);
    expect(report).toMatchObject({
      needsReview: true,
      source: { unresolvedRows: 2, emailOnlyRows: 1, emailOnlyConflictRows: 1 },
      snapshot: { importedReplies: 3, replyContentDifferences: 0, replyTimestampDifferences: 0 },
    });
    expect(JSON.stringify(report)).not.toMatch(/Private answer|Restricted answer|Allowed answer/);
    const sends = await world.pool.query(
      `select 1 from reply where tenant_id=$1 and emailed
       union all select 1 from reply_command where tenant_id=$1
       union all select 1 from mail_send_idempotency where tenant_id=$1`,
      [id],
    );
    expect(sends.rowCount).toBe(0);
  },
);

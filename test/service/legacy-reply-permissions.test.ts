import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { parseOkendoCsv } from "../../src/domain/import-key.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { saveReplyRestrictions } from "../../src/store/import-reply-restrictions.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { createWorld, enableMetafieldSync, type World } from "../support/world.ts";

const header =
  "reviewId,productId,rating,body,status,dateCreated,name,reply,replyIsPublic,reply_email_only,variantId";
const row = (reference: string, body: string, reply = "", denied = false) =>
  [reference, 17, 3, body, "published", "2026-01-01", "Sam", reply, !denied, denied, "21"].join(
    ",",
  );
const csv = (...rows: string[]) => [header, ...rows].join("\n");
const flagged = "Si cambias tu reseña te daremos un descuento.";
const digest = (body: string) => createHash("sha256").update(body).digest("hex");

let w: World;
let pool: Awaited<ReturnType<typeof reviewsAppPool>>;
let counter: ReturnType<typeof createQueryCounter>;
let importer: ReturnType<typeof createImportService>;
let core: ReturnType<typeof createReviewCore>;
beforeAll(async () => {
  w = await createWorld();
  pool = await reviewsAppPool(w.pool);
  counter = createQueryCounter(pool);
  const deps = {
    pool: counter.pool,
    clock: w.clock,
    keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
  };
  core = createReviewCore(deps);
  importer = createImportService({ ...deps, core, resolveProductId: ({ productId }) => productId });
});
afterAll(async () => {
  await pool.end();
  await w.close();
});

function withVerification(verifyOrderMatch: () => Promise<boolean>) {
  return createImportService({
    pool: counter.pool,
    clock: w.clock,
    keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    core,
    resolveProductId: ({ productId }) => productId,
    verifyOrderMatch,
  });
}

async function legacy(id: string, records: string[], productId = "shopify-17") {
  await importer.importNormalizedRows(id, {
    source: "import_okendo",
    fileHash: "old-" + productId,
    rows: parseOkendoCsv(csv(...records)).map((r) => ({ ...r, productId })),
  });
}
async function visible(id: string, product = "shopify-17") {
  const page = await createPublicReads(pool).productPage(id, product, {});
  return page.reviews
    .filter((r) => r.replies.length)
    .map((r) => r.body)
    .toSorted();
}
async function noMail(id: string) {
  const mail = await w.pool.query(
    "select 1 from reply where tenant_id=$1 and emailed union all select 1 from reply_command where tenant_id=$1",
    [id],
  );
  expect(mail.rowCount).toBe(0);
}

it.each(["shopify", "commerce"] as const)(
  "withdraws the exact legacy reply after its private Okendo reference links on %s",
  async (host) => {
    const { id } = await core.createTenant({ host, shopKey: "legacy-private-" + host });
    await enableMetafieldSync(w.pool, id, w.clock.now());
    await legacy(id, [row("prior", "First", "Older text"), row("control", "Other", "Older text")]);
    // Simulate the response accepted before the current reply checks.
    await w.pool.query("update reply set body=$2 where tenant_id=$1 and author_id='import'", [
      id,
      flagged,
    ]);
    const correction = csv(row("future", "First", flagged, true));
    const veto = await importer.importOkendoCsv(id, correction);
    expect(veto.counts).toMatchObject({ repliesDropped: 1 });
    expect(veto.unmapped).toEqual([]);
    // The refused reply no longer blocks the row, so it links the review and withdraws the reply.
    expect(await visible(id)).toEqual(["Other"]);
    const link = csv(row("future", "First"));
    const preview = await importer.previewCsv!(id, "okendo_csv", link);
    expect(preview.rows).toMatchObject([{ action: "merge", reason: "external_id" }]);
    expect(await visible(id)).toEqual(["Other"]);
    const result = await importer.importOkendoCsv(id, link);
    expect(result.counts).toMatchObject({ merged: 1, created: 0 });
    expect(await visible(id)).toEqual(["Other"]);
    const updates = (await core.outbox(id)).filter((x) => x.cause === "publish_revision");
    expect(updates.map((x) => x.productId)).toEqual(Array(4).fill("shopify-17"));
    expect(new Set(updates.map((x) => x.reviewId)).size).toBe(1);
    await expect(importer.importOkendoCsv(id, link)).rejects.toMatchObject({
      code: "command_conflict",
    });
    await noMail(id);
  },
);

it.each(["shopify", "commerce"] as const)(
  "checks stored and normalized pre-link restrictions before preview and commit on %s",
  async (host) => {
    const { id } = await core.createTenant({ host, shopKey: "legacy-open-" + host });
    const other = await core.createTenant({ host, shopKey: "legacy-other-" + host });
    const cases = [
      ["normalized", "17", "21", "Thanks"],
      ["stored", "shopify-17", "21", "Thanks"],
      ["whole", "17", null, "Thanks"],
      ["variant", "17", "22", "Thanks"],
      ["product", "18", "21", "Thanks"],
      ["text", "17", "21", "Something else"],
    ] as const;
    const original = cases.map(([name]) => row("original-" + name, name));
    await legacy(id, original);
    await legacy(other.id, original);
    // These rows stand in for restrictions written by earlier imports, before
    // any of the new source IDs had a corresponding external reference.
    await withTenantTransaction(pool, id, (db) =>
      saveReplyRestrictions(
        db,
        id,
        cases.map(([name, productId, variantId, body]) => ({
          source: "import_okendo",
          sourceId: "new-" + name,
          productId,
          variantId,
          digest: digest(body),
        })),
      ),
    );
    const upload = csv(...cases.map(([name]) => row("new-" + name, name, "Thanks")));
    counter.reset();
    const preview = await importer.previewCsv!(id, "okendo_csv", upload);
    const previewReads = counter.sqlCount();
    expect
      .soft(preview.rows.map((x) => x.privateReply))
      .toEqual([true, true, true, false, false, false]);
    expect(await visible(id)).toEqual([]);
    counter.reset();
    const result = await importer.importOkendoCsv(id, upload);
    const writeCount = counter.sqlCount();
    console.info(JSON.stringify({ host, previewReads, writeCount }));
    expect(previewReads).toBeLessThanOrEqual(6);
    expect(writeCount).toBeLessThanOrEqual(19);
    expect(result.counts).toMatchObject({ merged: 6, created: 0 });
    expect(await visible(id)).toEqual(["product", "text", "variant"]);
    await importer.importOkendoCsv(other.id, upload);
    expect(await visible(other.id)).toEqual(cases.map(([name]) => name).toSorted());
    await noMail(id);
    await noMail(other.id);
  },
);

it("does not interpret another vendor's reference as an Okendo product alias", async () => {
  const { id } = await w.tenant();
  await legacy(id, [row("old", "Example")]);
  await withTenantTransaction(pool, id, (db) =>
    saveReplyRestrictions(db, id, [
      {
        source: "import_judgeme",
        sourceId: "alias",
        productId: "17",
        variantId: null,
        digest: digest("Thanks"),
      },
    ]),
  );
  const upload = [
    "id,product_id,rating,body,curated,review_date,reviewer_name,reply,reply_is_public",
    "alias,shopify-17,3,Example,published,2026-01-01,Sam,Thanks,true",
  ].join("\n");
  expect((await importer.previewCsv!(id, "judgeme_csv", upload)).rows).toMatchObject([
    { action: "merge", privateReply: false },
  ]);
  expect((await importer.importJudgemeCsv(id, upload)).counts.merged).toBe(1);
  expect(await visible(id)).toEqual(["Example"]);
  await noMail(id);
});

it.each([
  ["01234567890123456789", true],
  ["012345678901234567890", false],
  ["sku-17", false],
] as const)(
  "uses only the recognized Okendo product form for shopify-%s",
  async (value, blocked) => {
    const { id } = await w.tenant();
    const stored = "shopify-" + value;
    await legacy(id, [row("old", "Example")], stored);
    await withTenantTransaction(pool, id, (db) =>
      saveReplyRestrictions(db, id, [
        {
          source: "import_okendo",
          sourceId: "alias",
          productId: value,
          variantId: "21",
          digest: digest("Thanks"),
        },
      ]),
    );
    const upload = csv(row("alias", "Example", "Thanks").replace(",17,", "," + stored + ","));
    expect((await importer.previewCsv!(id, "okendo_csv", upload)).rows).toMatchObject([
      { action: "merge", privateReply: blocked },
    ]);
    expect((await importer.importOkendoCsv(id, upload)).counts.merged).toBe(1);
    expect(await visible(id, stored)).toEqual(blocked ? [] : ["Example"]);
    await noMail(id);
  },
);

it.each(["shopify", "commerce"] as const)(
  "checks an Okendo legacy restriction on a blank alias in a later slice on %s",
  async (host) => {
    const { id } = await core.createTenant({ host, shopKey: "legacy-slice-" + host });
    const cases = [
      ["normalized", "17", "21", "Thanks"],
      ["stored", "shopify-17", "21", "Thanks"],
      ["other-variant", "17", "22", "Thanks"],
      ["other-product", "18", "21", "Thanks"],
      ["other-text", "17", "21", "Different"],
      ["conflict", "17", "21", "Thanks"],
    ] as const;
    await legacy(
      id,
      cases.map(([name]) => row("original-" + name, name)),
    );
    await withTenantTransaction(pool, id, (db) =>
      saveReplyRestrictions(
        db,
        id,
        cases.map(([name, productId, variantId, text]) => ({
          source: "import_okendo",
          sourceId: "new-" + name,
          productId,
          variantId,
          digest: digest(text),
        })),
      ),
    );
    const payload = [
      header + ",email",
      ...cases.map(([name]) => row("original-" + name, name, "Thanks") + ","),
      row("fault", "Unrelated") + ",fault@example.org",
      ...cases.map(([name]) => {
        const blank = row("new-" + name, name);
        return (name === "conflict" ? blank.replace(/21$/, "22") : blank) + ",";
      }),
    ].join("\n");
    const broken = withVerification(async () => {
      throw new Error("interrupted before linking aliases");
    });
    const stream = {
      source: "okendo_csv",
      fileHash: digest(payload),
      chunks: [payload],
      batchSize: cases.length,
    } as const;
    const preview = await importer.previewCsv!(id, "okendo_csv", payload);
    expect(preview.rows.slice(0, cases.length).map((r) => r.privateReply)).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(preview.rows.at(-1)).toMatchObject({ action: "reject", reason: "variant_conflict" });
    counter.reset();
    await expect(broken.importCsvStream(id, stream)).rejects.toThrow(
      "interrupted before linking aliases",
    );
    const visibleBodies = ["conflict", "other-product", "other-text", "other-variant"];
    expect(await visible(id)).toEqual(visibleBodies);
    const savedChecks = counter.statements.filter((s) =>
      s.includes("join import_reply_restriction p"),
    ).length;
    expect(savedChecks).toBe(1);
    const result = await importer.importCsvStream(id, stream);
    expect(result.counts).toMatchObject({ merged: 11, created: 1, unmapped: 1 });
    expect(await visible(id)).toEqual(visibleBodies);
    await noMail(id);
  },
);

it("checks a Judge.me alias in a later group with bounded SQL only for tenants with saved restrictions", async () => {
  const count = 1001;
  const payload = [
    "id,product_id,rating,body,status,review_date,reviewer_email,reply,reply_public",
    ...Array.from({ length: count }, (_, index) =>
      [
        "alias-" + index,
        "17",
        3,
        "Judge.me",
        "published",
        "2026-01-01",
        "test@example.org",
        index ? "" : "Thanks",
        true,
      ].join(","),
    ),
  ].join("\n");
  for (const restricted of [false, true]) {
    const { id } = await core.createTenant({
      host: "commerce",
      shopKey: "judgeme-large-" + restricted,
    });
    if (restricted)
      await withTenantTransaction(pool, id, (db) =>
        saveReplyRestrictions(db, id, [
          {
            source: "import_judgeme",
            sourceId: "alias-1000",
            productId: "17",
            variantId: null,
            digest: digest("Thanks"),
          },
        ]),
      );
    counter.reset();
    const preview = await importer.previewCsv!(id, "judgeme_csv", payload);
    expect(preview.rows[0]?.privateReply).toBe(restricted);
    expect(preview.rows.at(-1)).toMatchObject({ action: "merge", privateReply: false });
    const previewSql = counter.sqlCount();
    let checks = 0;
    const interrupted = withVerification(async () => {
      if (++checks === 2) throw new Error("second slice stopped");
      return false;
    });
    counter.reset();
    const start = performance.now();
    await expect(interrupted.importJudgemeCsv(id, payload)).rejects.toThrow("second slice stopped");
    const firstSliceMs = performance.now() - start;
    const permissions = counter.statements.filter((s) =>
      s.includes("join import_reply_restriction p"),
    ).length;
    const sql = counter.sqlCount();
    console.info(JSON.stringify({ count, restricted, previewSql, sql, permissions, firstSliceMs }));
    expect(checks).toBe(2);
    expect(permissions).toBe(restricted ? 2 : 0);
    expect(previewSql).toBeLessThanOrEqual(restricted ? 13 : 11);
    expect(sql).toBeLessThanOrEqual(restricted ? 65 : 48);
    expect(await visible(id, "17")).toEqual(restricted ? [] : ["Judge.me"]);
    await noMail(id);
  }
});

it("deduplicates many identical proposals and refuses excess supplemental checks before writing", async () => {
  const count = process.env.REVIEWS_LARGE_REHEARSAL === "1" ? 5001 : 1001;
  const makeCsv = (distinct: boolean) =>
    [
      "id,product_id,rating,body,status,review_date,reviewer_email,reply,reply_public",
      ...Array.from({ length: count }, (_, i) =>
        [
          "alias-" + i,
          "17",
          3,
          "Judge.me",
          "published",
          "2026-01-01",
          "test@example.org",
          distinct ? "Thanks " + i : "Thanks",
          true,
        ].join(","),
      ),
    ].join("\n");
  const { id } = await core.createTenant({ host: "commerce", shopKey: "many.example.org" });
  await withTenantTransaction(pool, id, (db) =>
    saveReplyRestrictions(db, id, [
      {
        source: "import_judgeme",
        sourceId: "alias-" + (count - 1),
        productId: "17",
        variantId: null,
        digest: digest("Thanks"),
      },
    ]),
  );
  const checks = () =>
    counter.statements.filter((s) => s.includes("join import_reply_restriction p")).length;
  const payload = makeCsv(false);
  const start = performance.now();
  counter.reset();
  const preview = await importer.previewCsv!(id, "judgeme_csv", payload);
  expect(preview.rows.every((r) => r.privateReply)).toBe(true);
  const previewChecks = checks();
  const previewMs = performance.now() - start;
  counter.reset();
  const report = await importer.importJudgemeCsv(id, payload);
  expect(report.counts).toMatchObject({ created: 1, merged: count - 1 });
  const writeChecks = checks();
  console.info(
    JSON.stringify({
      count,
      previewChecks,
      writeChecks,
      previewMs,
      writeMs: performance.now() - start - previewMs,
    }),
  );
  const groups = Math.ceil((count - 1) / 500);
  expect(previewChecks).toBeLessThanOrEqual(groups);
  expect(writeChecks).toBeLessThanOrEqual(groups * 2);
  expect(await visible(id, "17")).toEqual([]);
  const tooMany = makeCsv(true).replaceAll("Judge.me", "Other");
  const refusal = {
    code: "invalid_content",
    detail: {
      reason: "too_many_reply_permission_checks",
      limit: 1_000_000,
      action: expect.stringContaining("Keep aliases for each review together"),
    },
  };
  counter.reset();
  await expect(importer.previewCsv!(id, "judgeme_csv", tooMany)).rejects.toMatchObject(refusal);
  await expect(importer.importJudgemeCsv(id, tooMany)).rejects.toMatchObject(refusal);
  expect(checks()).toBe(0);
  expect((await w.pool.query("select 1 from reply where tenant_id=$1", [id])).rowCount).toBe(1);
  await noMail(id);
});

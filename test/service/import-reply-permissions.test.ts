import { expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService, csvImportHashes } from "../../src/service/importers.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, enableMetafieldSync } from "../support/world.ts";

const header =
  "Review ID,Product ID,Review Score,Rating,Review Content,Published,Comment Content,Comment Public,Variant ID,Reviewer Email,Review Creation Date";

const row = (id: string, product: string, reply: string, visibility = "true", variant = "") =>
  [
    id,
    product,
    5,
    visibility === "true" ? 5 : 1,
    "Original " + product,
    true,
    reply,
    visibility,
    variant,
    "test@example.org",
    "2025-01-01",
  ].join(",");

async function setup() {
  const w = await createWorld();
  const pool = await reviewsAppPool(w.pool);
  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
  const core = createReviewCore({ pool, keyring, clock: w.clock });
  const service = (verifyOrderMatch?: () => Promise<boolean>) =>
    createImportService({
      ...(verifyOrderMatch ? { verifyOrderMatch } : {}),
      pool,
      keyring,
      core,
      clock: w.clock,
      resolveProductId: ({ productId }) => productId,
    });
  const upload = (tenant: string, ...rows: string[]) =>
    service().importYotpoCsv(tenant, [header, ...rows].join("\n"));
  const reads = createPublicReads(pool);
  const close = async () => {
    await pool.end();
    await w.close();
  };
  return { w, pool, core, upload, reads, close, service };
}

it.each(["shopify", "commerce"] as const)(
  "keeps rejected private copies across files, aliases and retries on %s",
  async (host) => {
    const { w, pool, core, upload, reads, close, service } = await setup();
    try {
      const { id } = await core.createTenant({ host, shopKey: "reply.example.org" });
      await enableMetafieldSync(w.pool, id, w.clock.now());
      const other = await core.createTenant({ host, shopKey: "other.example.org" });
      const veto = [
        row("first", "41", "Thanks", "false", "21"),
        row("later", "42", "Thanks", "unclear"),
        row("new", "43", "Thanks", "false"),
        row("body", "44", "Different", "false"),
        row("variant", "45", "Thanks", "false", "22"),
        row("product", "46", "Thanks", "false"),
        row("other", "48", "Thanks", "false"),
        row("edited", "49", "Thanks", "false"),
        row("blank", "50", "Thanks", "false"),
      ];
      expect((await upload(id, ...veto)).counts).toMatchObject({
        created: 0,
        merged: 0,
        unmapped: 9,
      });
      await expect(upload(id, ...veto)).rejects.toMatchObject({ code: "command_conflict" });
      expect((await upload(id, ...veto.toReversed())).counts.unmapped).toBe(9);
      const candidate = row("first", "41", "Thanks", "true", "21");
      const preview = await service().previewCsv!(
        id,
        "yotpo_csv",
        [
          header,
          candidate,
          row("body", "44", "Thanks"),
          row("blank", "50", ""),
          row("alias", "50", "Thanks"),
        ].join("\n"),
      );
      expect(preview.rows.map((r) => r.privateReply)).toEqual([true, false, false, true]);
      expect((await core.outbox(id)).length).toBe(0);
      await upload(other.id, candidate);
      await upload(
        id,
        candidate,
        row("old", "42", ""),
        row("prev", "43", "Thanks"),
        row("body", "44", "Thanks"),
        row("variant", "45", "Thanks", "true", "23"),
        row("product", "47", "Thanks"),
        row("ref", "48", "Thanks"),
        row("initial", "49", "Thanks"),
        row("blank", "50", ""),
        row("alias", "50", "Thanks"),
      );
      const page = async (tenant: string, product: string, show: boolean) => {
        const result = await reads.productPage(tenant, product, {});
        expect(result.reviews).toHaveLength(1);
        const item = result.reviews[0]!;
        expect(
          item.replies.map((x) => x.body),
          product,
        ).toEqual(show ? ["Thanks"] : []);
        expect(await reads.review(tenant, item.id)).toEqual(item);
        return item.id;
      };
      await page(other.id, "41", true);
      const first = await page(id, "41", false);
      await page(id, "50", false);
      for (const product of ["43", "44", "45", "47", "48", "49"]) await page(id, product, true);
      await w.pool.query(
        "update reply set edited_at=now() where tenant_id=$1 and review_id in (select id from review where tenant_id=$1 and product_id='49')",
        [id],
      );
      await upload(id, row("later", "42", ""), row("new", "43", ""), row("edited", "49", ""));
      expect(
        (
          await service().previewCsv!(
            id,
            "yotpo_csv",
            [header, row("old", "42", "Thanks")].join("\n"),
          )
        ).rows[0]?.privateReply,
      ).toBe(true);
      await upload(id, row("old", "42", "Thanks"), row("prev", "43", "Thanks"));
      await page(id, "42", false);
      await page(id, "43", false);
      await page(id, "49", true);
      const jobs = (await core.outbox(id)).filter((j) => j.cause === "publish_revision");
      expect(jobs.map((j) => j.productId)).toEqual(Array(4).fill("43"));
      expect(
        (
          await w.pool.query(
            "select 1 from reply where tenant_id=$1 and emailed union all select 1 from reply_command where tenant_id=$1",
            [id],
          )
        ).rowCount,
      ).toBe(0);

      const count = async (tenant: string) =>
        withTenantTransaction(
          pool,
          tenant,
          async (db) => (await db.query("select 1 from import_reply_restriction")).rowCount,
        );
      expect(await count(id)).toBe(9);
      await withTenantTransaction(pool, id, async (db) => {
        expect((await db.query("delete from import_reply_restriction")).rowCount).toBe(0);
      });
      expect(await count(other.id)).toBe(0);
      await core.eraseReview(id, first);
      await core.markOutboxDone(
        id,
        (await core.outbox(id, { open: true })).map((j) => j.id),
      );
      await core.finalizeErasure(id, first);
      expect(await count(id)).toBe(8);
      await upload(id, veto[0]!);
      expect(await count(id)).toBe(8);
      await w.pool.query("update tenant set uninstalled_at=now() where id=$1", [id]);
      await core.requestTenantRedaction(id);
      await core.processTenantRedaction(id);
      expect(await count(id)).toBe(0);
    } finally {
      await close();
    }
  },
);

it.skipIf(!!process.env.TEST_DATABASE_URL)(
  "rolls back a failed slice and replays its complete permission check",
  async () => {
    const { w, core, upload, reads, close } = await setup();
    try {
      const { id } = await core.createTenant({ host: "shopify", shopKey: "retry.example.org" });
      const submit = () =>
        upload(id, row("r1", "41", "Thanks", "false"), row("r1", "41", "Thanks"));
      await w.pool.query("alter table outbox add constraint synthetic_fault check(false)");
      await expect(submit()).rejects.toMatchObject({
        code: "23514",
        constraint: "synthetic_fault",
      });
      expect(
        (await w.pool.query("select 1 from import_reply_restriction where tenant_id=$1", [id]))
          .rowCount,
      ).toBe(0);
      expect((await reads.productPage(id, "41", {})).reviews).toEqual([]);
      await w.pool.query("alter table outbox drop constraint synthetic_fault");
      expect((await submit()).counts).toMatchObject({ created: 1, unmapped: 1 });
      expect((await reads.productPage(id, "41", {})).reviews).toMatchObject([{ replies: [] }]);
      expect(
        (await w.pool.query("select 1 from import_reply_restriction where tenant_id=$1", [id]))
          .rowCount,
      ).toBe(1);
      await expect(submit()).rejects.toMatchObject({ code: "command_conflict" });
    } finally {
      await close();
    }
  },
);

it
  .runIf(process.env.REVIEWS_LARGE_REHEARSAL === "1" && !process.env.TEST_DATABASE_URL)
  .each([500, 5000])(
  "reconciles %i restrictions against a separate upload",
  async (count) => {
    const { w, core, upload, close } = await setup();
    try {
      const { id } = await core.createTenant({ host: "commerce", shopKey: "scale.example.org" });
      const withheld = Array.from({ length: count }, (_, i) =>
        row("r" + i, String(i + 1), "Thanks", "false"),
      );
      const matching = Array.from({ length: count }, (_, i) =>
        row("r" + i, String(i + 1), i % 2 ? "Thanks" : "New"),
      );
      const started = performance.now();
      const cpu = process.cpuUsage();
      expect((await upload(id, ...withheld)).counts).toMatchObject({ created: 0, unmapped: count });
      const saved = performance.now();
      expect((await upload(id, ...matching)).counts).toMatchObject({
        created: count,
        publishedOnImport: count,
      });
      const finished = performance.now();
      const used = process.cpuUsage(cpu);
      const { rows } = await w.pool.query(
        `select count(*)::int as total,
           count(*) filter(where emailed or shown_on_site<>(body='New'))::int as mistakes
         from reply where tenant_id=$1`,
        [id],
      );
      expect(rows).toEqual([{ total: count, mistakes: 0 }]);
      console.info(
        JSON.stringify({
          count,
          phase: "cross-file-permissions",
          writeMs: Math.round(saved - started),
          readAndImportMs: Math.round(finished - saved),
          nodeCpuMs: Math.round((used.user + used.system) / 1000),
          peakRssKiB: process.resourceUsage().maxRSS,
        }),
      );
    } finally {
      await close();
    }
  },
  120000,
);

it("rechecks privacy after another upload commits during order verification", async () => {
  const { core, upload, service, reads, close } = await setup();
  try {
    const { id } = await core.createTenant({ host: "shopify", shopKey: "concurrent.example.org" });
    let verified = false;
    const importer = service(async () => {
      const blocked = await upload(id, row("r1", "41", "Thanks", "false"));
      expect(blocked.counts.unmapped).toBe(1);
      verified = true;
      return false;
    });
    const csv = [header, row("r1", "41", "Thanks")].join("\n");
    expect((await importer.importYotpoCsv(id, csv)).counts.created).toBe(1);
    expect(verified).toBe(true);
    expect((await reads.productPage(id, "41", {})).reviews).toMatchObject([{ replies: [] }]);
  } finally {
    await close();
  }
});

it.each(["shopify", "commerce"] as const)(
  "keeps a variant restriction when the %s review has no variant in the first valid file",
  async (host) => {
    const { core, upload, reads, service, close } = await setup();
    try {
      const { id } = await core.createTenant({ host, shopKey: "variant.example.org" });
      const blocked = (n: string) => row(n, n, "Withheld", "false", "22");
      await upload(id, blocked("51"), blocked("52"), blocked("53"), blocked("55"));
      await upload(id, row("51", "51", ""), row("52", "52", ""), row("54", "54", ""));
      await upload(id, blocked("54"));
      const incoming = [
        row("51", "51", "Withheld", "true", "22"),
        row("52", "52", "Withheld"),
        row("53", "53", "Withheld", "true", "23"),
        row("54", "54", "Withheld", "true", "22"),
        row("55", "55", "Withheld"),
      ];
      const preview = await service().previewCsv!(
        id,
        "yotpo_csv",
        [header, ...incoming].join("\n"),
      );
      await upload(id, ...incoming);
      const shown = [];
      for (const product of ["51", "52", "53", "54", "55"]) {
        const page = await reads.productPage(id, product, {});
        expect(page.reviews).toHaveLength(1);
        const review = page.reviews[0]!;
        expect(await reads.review(id, review.id)).toEqual(review);
        shown.push(review.replies.map((r) => r.body));
      }
      expect(shown).toEqual([[], [], ["Withheld"], [], []]);
      expect(preview.rows.map((r) => r.privateReply)).toEqual([true, true, false, true, true]);
    } finally {
      await close();
    }
  },
);

it("forecasts an uncommitted private copy in either order without persisting the restriction", async () => {
  const { core, service, w, close } = await setup();
  try {
    const { id } = await core.createTenant({ host: "shopify", shopKey: "forecast.example.org" });
    for (const reversed of [false, true]) {
      const records = [
        row("one", "41", "Thanks", "false", "22"),
        row("one", "41", "Thanks", "true", "22"),
        row("two", "42", "Thanks", "false", "23"),
        row("two", "42", "Thanks", "true", "24"),
        row("three", "43", "Thanks", "false"),
        row("three", "43", ""),
        row("alias", "43", "Thanks"),
      ];
      if (reversed) records.reverse();
      const preview = await service().previewCsv!(id, "yotpo_csv", [header, ...records].join("\n"));
      const flags = preview.rows.map((x) => x.privateReply);
      expect(reversed ? flags.toReversed() : flags).toEqual([
        true,
        true,
        true,
        false,
        true,
        false,
        true,
      ]);
    }
    expect(
      (await w.pool.query("select 1 from import_reply_restriction where tenant_id=$1", [id]))
        .rowCount,
    ).toBe(0);
    expect((await core.outbox(id)).length).toBe(0);
  } finally {
    await close();
  }
});

it.each(["shopify", "commerce"] as const)(
  "does not borrow a blank sibling's variant to withhold an unrelated %s reply",
  async (host) => {
    const { core, upload, reads, service, close } = await setup();
    try {
      const { id } = await core.createTenant({ host, shopKey: "sibling.example.org" });
      const incoming = [
        row("one", "41", "Thanks", "false", "22"),
        row("one", "41", ""),
        row("one", "41", "Thanks", "true", "23"),
        row("two", "42", "Thanks", "false", "22"),
        row("two", "42", ""),
        row("two", "42", "Thanks", "true", "22"),
        row("three", "43", "Thanks", "false", "22"),
        row("three", "43", ""),
        row("three", "43", "Thanks", "true", "23"),
        row("three", "43", "Thanks", "true", "22"),
      ];
      const preview = await service().previewCsv!(
        id,
        "yotpo_csv",
        [header, ...incoming].join("\n"),
      );
      expect(preview.rows.map((r) => r.privateReply)).toEqual([
        true,
        false,
        false,
        true,
        false,
        true,
        true,
        false,
        true,
        true,
      ]);
      await upload(id, ...incoming);
      const page = await reads.productPage(id, "41", {});
      expect(page.reviews[0]?.replies.map((r) => r.body)).toEqual(["Thanks"]);
      for (const product of ["42", "43"]) {
        expect((await reads.productPage(id, product, {})).reviews[0]?.replies).toEqual([]);
      }
    } finally {
      await close();
    }
  },
);

it("forecasts continued visibility of a previously published unscoped reply", async () => {
  const { core, upload, reads, service, close } = await setup();
  try {
    const { id } = await core.createTenant({ host: "commerce", shopKey: "visible.example.org" });
    await upload(id, row("r", "41", "Thanks"));
    const incoming = [row("r", "41", "Thanks", "false", "22"), row("r", "41", "Thanks")];
    const preview = await service().previewCsv!(id, "yotpo_csv", [header, ...incoming].join("\n"));
    await upload(id, ...incoming);
    expect((await reads.productPage(id, "41", {})).reviews[0]?.replies.map((r) => r.body)).toEqual([
      "Thanks",
    ]);
    expect(preview.rows.map((r) => r.privateReply)).toEqual([true, false]);
  } finally {
    await close();
  }
});

it("keeps an email-only veto across aliases, preview chunks and later uploads", async () => {
  const { w, core, reads, close, service } = await setup();
  try {
    const { id } = await core.createTenant({ host: "commerce", shopKey: "private.example.org" });
    const columns = header + ",Comment Email Only";
    const open = row("first", "41", "Thanks") + ",false";
    const restriction = row("alias", "41", "Thanks") + ",true";
    const fillers = Array.from({ length: 500 }, (_, i) => row("blank" + i, "42", "") + ",false");
    const payload = (...lines: string[]) => [columns, ...lines].join("\n");
    for (const [one, two] of [
      [open, restriction],
      [restriction, open],
    ] as const) {
      const preview = await service().previewCsv!(id, "yotpo_csv", payload(one, ...fillers, two));
      expect([preview.rows[0], preview.rows.at(-1)]).toMatchObject([
        { privateReply: true },
        { privateReply: true },
      ]);
    }
    const restrictions = async () =>
      (await w.pool.query("select 1 from import_reply_restriction where tenant_id=$1", [id]))
        .rowCount;
    expect(await restrictions()).toBe(0);
    const upload = (...lines: string[]) => service().importYotpoCsv(id, payload(...lines));
    const visible = async () =>
      (await reads.productPage(id, "41", {})).reviews.flatMap((x) => x.replies.map((r) => r.body));
    await upload(open);
    await upload(row("alias", "41", "Different") + ",true");
    expect(await visible()).toEqual(["Thanks"]);
    await upload(restriction);
    expect(await visible()).toEqual([]);
    await upload(open, row("other", "42", "Thanks") + ",false");
    expect(await restrictions()).toBe(2);
    expect(await visible()).toEqual([]);
    expect((await reads.productPage(id, "42", {})).reviews[0]?.replies).toMatchObject([
      { body: "Thanks" },
    ]);
    const preview = await service().previewCsv!(id, "yotpo_csv", payload(open));
    expect(preview.rows[0]?.privateReply).toBe(true);
  } finally {
    await close();
  }
});

it.each(["whole", "stream", "single-pass", "multipart", "late-link"] as const)(
  "withholds a later email-only alias before the first commit of a %s upload",
  async (mode) => {
    const { w, core, reads, close, service } = await setup();
    try {
      const { id } = await core.createTenant({
        host: "commerce",
        shopKey: "first-commit.example.org",
      });
      const lines = [
        header + ",Comment Email Only",
        row("first", "41", "Thanks") + ",false",
        ...Array.from({ length: 499 }, (_, i) => row("blank" + i, "42", "") + ",false"),
        row("fail", "43", "") + ",false",
        row("alias", "41", "Thanks") + ",true",
      ];
      if (mode === "late-link") {
        lines[2] = row("alias", "41", "Thanks", "false") + ",true";
        lines[lines.length - 1] = row("alias", "41", "") + ",false";
      }
      const importer = service();
      const offset = mode === "multipart" ? 2000 : 0;
      const csv = lines.join("\n").replaceAll("test@example.org", offset ? "" : "test@example.org");
      if (offset) {
        const seed = [header, row("alias", "41", "").replace("test@example.org", "")].join("\n");
        await importer.importCsvStream(id, {
          source: "yotpo_csv",
          chunks: [seed],
          ...csvImportHashes("yotpo_csv", seed),
          part: { offset, rows: 1, of: offset + 1 },
        });
      }
      const preview = await importer.previewCsv!(id, "yotpo_csv", csv, offset);
      expect([
        preview.rows[0],
        mode === "late-link" ? preview.rows[1] : preview.rows.at(-1),
      ]).toMatchObject([{ privateReply: true }, { privateReply: true }]);
      const upload = () =>
        mode === "whole"
          ? importer.importYotpoCsv(id, csv)
          : importer.importCsvStream(id, {
              source: "yotpo_csv",
              ...csvImportHashes("yotpo_csv", csv),
              ...(offset && { part: { offset, rows: 502, of: offset + 502 } }),
              chunks:
                mode === "stream"
                  ? [csv]
                  : (async function* () {
                      yield csv.slice(0, 200);
                      yield csv.slice(200);
                    })(),
            });
      const verify = async () => {
        const page = await reads.productPage(id, "41", {});
        expect(page.reviews).toHaveLength(1);
        expect(page.reviews[0]?.replies).toEqual([]);
        expect((await reads.review(id, page.reviews[0]!.id))?.replies).toEqual([]);
      };
      await w.pool.query(
        "alter table outbox add constraint synthetic_fault check (product_id <> '43')",
      );
      await expect(upload()).rejects.toMatchObject({
        code: "23514",
        constraint: "synthetic_fault",
      });
      await verify();
      await w.pool.query("alter table outbox drop constraint synthetic_fault");
      await upload();
      await verify();
    } finally {
      await close();
    }
  },
);

it("withholds an email-only response with a missing ID on the same review only", async () => {
  const { core, reads, close, service } = await setup();
  try {
    const { id } = await core.createTenant({ host: "shopify", shopKey: "no-id.example.org" });
    const csv = [
      header + ",Comment Email Only",
      row("first", "41", "Thanks") + ",false",
      row("", "41", "Thanks") + ",true",
      row("other", "41", "Thanks").replace("Original", "Other") + ",false",
      row("another", "42", "Thanks") + ",false",
    ].join("\n");
    const preview = await service().previewCsv!(id, "yotpo_csv", csv);
    await service().importYotpoCsv(id, csv);
    const page = await reads.productPage(id, "41", {});
    expect(page.reviews.find((r) => r.body === "Original 41")?.replies).toEqual([]);
    expect(page.reviews.find((r) => r.body === "Other 41")?.replies).toMatchObject([
      { body: "Thanks" },
    ]);
    expect((await reads.productPage(id, "42", {})).reviews[0]?.replies).toMatchObject([
      { body: "Thanks" },
    ]);
    expect(preview.rows.map((r) => r.privateReply)).toEqual([true, true, false, false]);
  } finally {
    await close();
  }
});

it("rejects an invalid last record before any whole file review commits", async () => {
  const { core, reads, close, service } = await setup();
  try {
    const { id } = await core.createTenant({ host: "shopify", shopKey: "malformed.example.org" });
    const csv = [
      header,
      ...Array.from({ length: 500 }, (_, i) => row("r" + i, "41", "Thanks")),
      'bad,43,5,5,"unfinished',
    ].join("\n");
    await expect(service().importYotpoCsv(id, csv)).rejects.toMatchObject({
      code: "invalid_content",
    });
    expect((await reads.productPage(id, "41", {})).reviews).toEqual([]);
  } finally {
    await close();
  }
});

it("retains variant scope for email-only rows across an unscoped sibling", async () => {
  const { core, reads, close, service, upload } = await setup();
  try {
    const { id } = await core.createTenant({ host: "commerce", shopKey: "scoped.example.org" });
    await upload(id, row("published", "42", "Thanks"));
    const csv = [
      header + ",Comment Email Only",
      row("one", "41", "Thanks", "false", "22") + ",true",
      row("one", "41", "") + ",false",
      row("one", "41", "Thanks", "true", "23") + ",false",
      row("published", "42", "Thanks", "false", "22") + ",true",
      row("published", "42", "Thanks") + ",false",
      row("three", "43", "") + ",false",
      row("three", "43", "Thanks", "true", "23") + ",false",
      row("three", "43", "Thanks", "true", "22") + ",true",
    ].join("\n");
    const preview = await service().previewCsv!(id, "yotpo_csv", csv);
    await service().importYotpoCsv(id, csv);
    expect(preview.rows.map((r) => r.privateReply)).toEqual([
      true,
      false,
      false,
      true,
      false,
      false,
      false,
      true,
    ]);
    const replay = await service().previewCsv!(id, "yotpo_csv", csv);
    expect(replay.rows.map((r) => r.privateReply)).toEqual(preview.rows.map((r) => r.privateReply));
    for (const product of ["41", "42", "43"]) {
      expect((await reads.productPage(id, product, {})).reviews[0]?.replies).toMatchObject([
        { body: "Thanks" },
      ]);
    }
  } finally {
    await close();
  }
});

it.each(["shopify", "commerce"] as const)(
  "checks a saved veto on a blank alias in a later slice before exposing a %s reply",
  async (host) => {
    const { w, core, upload, reads, close, service } = await setup();
    try {
      const { id } = await core.createTenant({ host, shopKey: "blank.example.org" });
      const denied = row("blank", "50", "Thanks", "false");
      expect((await upload(id, denied)).counts.unmapped).toBe(1);
      const open = row("alias", "50", "Thanks");
      const blank = row("blank", "50", "");
      const csv = [header, open, blank].join("\n");
      const offset = 2000;
      const stream = {
        source: "yotpo_csv",
        ...csvImportHashes("yotpo_csv", csv),
        chunks: [csv],
        batchSize: 1,
        part: { offset, rows: 2, of: offset + 2 },
      } as const;
      const preview = await service().previewCsv!(id, "yotpo_csv", csv, offset);
      expect(preview.rows.map((r) => r.privateReply)).toEqual([true, false]);
      let lookups = 0;
      const interrupted = service(async () => {
        if (++lookups === 2) throw new Error("second slice interrupted");
        return false;
      });
      await expect(interrupted.importCsvStream(id, stream)).rejects.toThrow(
        "second slice interrupted",
      );
      const verify = async () => {
        const { reviews } = await reads.productPage(id, "50", {});
        expect(reviews).toHaveLength(1);
        expect(reviews[0]!.replies).toEqual([]);
        expect((await reads.review(id, reviews[0]!.id))?.replies).toEqual([]);
      };
      await verify();
      expect((await service().importCsvStream(id, stream)).counts).toMatchObject({
        created: 0,
        merged: 2,
      });
      await verify();
      await expect(service().importCsvStream(id, stream)).rejects.toMatchObject({
        code: "command_conflict",
      });
      expect(
        (
          await w.pool.query(
            "select 1 from reply where tenant_id=$1 and emailed union all select 1 from reply_command where tenant_id=$1",
            [id],
          )
        ).rowCount,
      ).toBe(0);
    } finally {
      await close();
    }
  },
);

it("checks a saved veto on a blank alias in a later preview group in either order", async () => {
  const { core, upload, close, service } = await setup();
  try {
    const { id } = await core.createTenant({ host: "commerce", shopKey: "group.example.org" });
    await upload(id, row("blank", "50", "Thanks", "false"));
    const open = row("alias", "50", "Thanks");
    const blank = row("blank", "50", "");
    const filler = Array.from({ length: 499 }, (_, i) => row("control-" + i, "60", "Thanks"));
    for (const reversed of [false, true]) {
      const lines = [open, ...filler, blank];
      if (reversed) lines.reverse();
      const preview = await service().previewCsv!(id, "yotpo_csv", [header, ...lines].join("\n"));
      expect
        .soft(preview.rows.flatMap((r, i) => (r.privateReply ? [i] : [])))
        .toEqual([reversed ? 500 : 0]);
    }
  } finally {
    await close();
  }
});

it.each([false, true])(
  "rechecks the later reference after an order lookup writes a veto, explicit email-only preflight %s",
  async (preplanned) => {
    const { core, upload, service, reads, close } = await setup();
    try {
      const { id } = await core.createTenant({ host: "commerce", shopKey: "fresh.example.org" });
      if (preplanned) await upload(id, row("unrelated", "50", "Thanks", "false"));
      const csv = (
        preplanned
          ? [
              header + ",Comment Email Only",
              row("public", "50", "Thanks") + ",false",
              row("unrelated", "60", "Other") + ",true",
              row("later", "50", "") + ",false",
            ]
          : [header, row("public", "50", "Thanks"), row("later", "50", "")]
      ).join("\n");
      let calls = 0;
      const importer = service(async () => {
        if (++calls > 1) throw new Error("interrupt after first slice");
        await upload(id, row("later", "50", "Thanks", "false"));
        return false;
      });
      await expect(
        importer.importCsvStream(id, {
          source: "yotpo_csv",
          ...csvImportHashes("yotpo_csv", csv),
          batchSize: 1,
          chunks: (async function* () {
            yield csv.slice(0, 64);
            yield csv.slice(64);
          })(),
        }),
      ).rejects.toThrow("interrupt after first slice");
      expect(calls).toBe(2);
      expect((await reads.productPage(id, "50", {})).reviews).toMatchObject([{ replies: [] }]);
    } finally {
      await close();
    }
  },
);

it.each(["shopify", "commerce"] as const)(
  "considers the same reply text on later sibling variants on %s before the first commit",
  async (host) => {
    const { core, upload, reads, close, service } = await setup();
    try {
      const { id } = await core.createTenant({ host, shopKey: "sibling-scope.example.org" });
      const cases = [
        // Product, later text and variant, withheld before link, withheld after link.
        ["50", "Thanks", "22", true, true],
        ["51", "", "22", false, true],
        ["52", "Different", "22", false, true],
        ["53", "Thanks", "23", false, false],
        ["54", "Thanks", "", true, true],
        ["55", "Thanks", "22", false, false],
      ] as const;
      await upload(id, ...cases.map(([n]) => row("blank" + n, n, "Thanks", "false", "22")));
      await upload(
        id,
        ...cases.map(([n]) => row("alias" + n, n, "", "true", n === "55" ? "23" : "")),
      );
      const csv = [
        header,
        ...cases.map(([n]) => row("alias" + n, n, "Thanks", "true", "23")),
        ...cases.map(([n, text, variant]) => row("blank" + n, n, text, "true", variant)),
      ].join("\n");
      const stream = {
        source: "yotpo_csv",
        ...csvImportHashes("yotpo_csv", csv),
        batchSize: cases.length,
        chunks: [csv],
      } as const;
      const preview = await service().previewCsv!(id, "yotpo_csv", csv);
      expect(preview.rows.slice(0, cases.length).map((r) => r.privateReply)).toEqual(
        cases.map((c) => c[3]),
      );
      // One address, so each slice makes one lookup.
      let calls = 0;
      const interrupted = service(async () => {
        if (++calls > 1) throw new Error("second slice interrupted");
        return false;
      });
      await expect(interrupted.importCsvStream(id, stream)).rejects.toThrow(
        "second slice interrupted",
      );
      const verify = async (linked: boolean) => {
        for (const [n, , , before, after] of cases) {
          const denied = linked ? after : before;
          const review = (await reads.productPage(id, n, {})).reviews[0]!;
          expect(
            review.replies.map((r) => r.body),
            n,
          ).toEqual(denied ? [] : ["Thanks"]);
          expect(await reads.review(id, review.id)).toEqual(review);
        }
      };
      await verify(false);
      expect((await service().importCsvStream(id, stream)).counts).toMatchObject({
        created: 0,
        merged: 11,
        unmapped: 1,
      });
      // Once a 22 row actually links, it can withdraw an earlier unscoped
      // imported reply. It cannot link to the existing 23-only parent.
      await verify(true);
    } finally {
      await close();
    }
  },
);

it("keeps future alias checks after a merge which did not insert a reply", async () => {
  const { core, service, upload, reads, close } = await setup();
  try {
    const { id } = await core.createTenant({ host: "shopify", shopKey: "noninsert.example.org" });
    await upload(id, row("parent", "50", "Thanks"));
    await upload(id, row("later", "50", "Thanks", "false", "22"));
    const csv = [
      header,
      row("parent", "50", "Different", "true", "23"),
      row("parent", "50", "Thanks", "true", "22"),
      row("later", "50", ""),
    ].join("\n");
    const replies = async () =>
      (await reads.productPage(id, "50", {})).reviews[0]!.replies.map((x) => x.body);
    let calls = 0;
    const interrupted = service(async () => {
      if (++calls === 2) expect(await replies()).toEqual(["Thanks"]);
      if (calls === 3) throw new Error("third slice interrupted");
      return false;
    });
    await expect(
      interrupted.importCsvStream(id, {
        source: "yotpo_csv",
        ...csvImportHashes("yotpo_csv", csv),
        batchSize: 1,
        chunks: [csv],
      }),
    ).rejects.toThrow("third slice interrupted");
    expect(await replies()).toEqual([]);
  } finally {
    await close();
  }
});

it("honors a later restriction after an insert and never restores the withdrawn reply", async () => {
  const { core, service, upload, reads, close } = await setup();
  try {
    const { id } = await core.createTenant({ host: "commerce", shopKey: "postinsert.example.org" });
    await upload(id, row("other", "50", "Thanks", "false"));
    const csv = [
      header,
      row("parent", "50", "Thanks"),
      row("later", "50", "Thanks"),
      row("parent", "50", "Thanks"),
    ].join("\n");
    const replies = async () =>
      (await reads.productPage(id, "50", {})).reviews[0]!.replies.map((x) => x.body);
    let calls = 0;
    const interleaved = service(async () => {
      if (++calls === 2) {
        expect(await replies()).toEqual(["Thanks"]);
        await upload(id, row("later", "50", "Thanks", "false"));
      }
      if (calls === 3) expect(await replies()).toEqual([]);
      return false;
    });
    const result = await interleaved.importCsvStream(id, {
      source: "yotpo_csv",
      ...csvImportHashes("yotpo_csv", csv),
      batchSize: 1,
      chunks: [csv],
    });
    expect(result.counts).toMatchObject({ created: 1, merged: 2 });
    expect(calls).toBe(3);
    expect(await replies()).toEqual([]);
  } finally {
    await close();
  }
});

it("charges repeated non-inserting checks to one upload budget", async () => {
  const { core, upload, reads, close, service } = await setup();
  try {
    const { id } = await core.createTenant({
      host: "commerce",
      shopKey: "repeat-budget.example.org",
    });
    await upload(id, row("parent", "80", "Original reply"));
    await upload(id, row("other", "80", "Thanks", "false"));
    // One distinct reply with 1,000 aliases and 1,000 effective variants.
    // The first slice fits. A second probe must not get a fresh budget.
    const csv = [
      header,
      ...Array.from({ length: 1_000 }, (_, i) =>
        row("source-" + i, "80", "Thanks", "true", String(i + 1)),
      ),
    ].join("\n");
    let calls = 0;
    const importer = service(async () => {
      if (++calls > 2) throw new Error("unexpected third probe");
      return false;
    });
    const start = performance.now();
    await expect(
      importer.importCsvStream(id, {
        source: "yotpo_csv",
        ...csvImportHashes("yotpo_csv", csv),
        batchSize: 1,
        chunks: [csv],
      }),
    ).rejects.toMatchObject({
      code: "invalid_content",
      detail: { reason: "too_many_reply_permission_checks", limit: 1_000_000 },
    });
    console.info(
      JSON.stringify({ phase: "repeat-permission-budget", calls, ms: performance.now() - start }),
    );
    expect(calls).toBe(2);
    expect((await reads.productPage(id, "80", {})).reviews[0]?.replies.map((r) => r.body)).toEqual([
      "Original reply",
    ]);
  } finally {
    await close();
  }
});

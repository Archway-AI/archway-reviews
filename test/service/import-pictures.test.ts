import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAdminClient } from "../../apps/admin/src/client.ts";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import type { AdminAuthContext } from "../../src/api/admin-profile.ts";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createRemoteMediaImporter } from "../../src/service/catalog-and-media-import.ts";
import { createImportPictures, type ImportPictures } from "../../src/service/import-pictures.ts";
import { createImportService, type CsvImportFormat } from "../../src/service/importers.ts";
import { createInMemoryMediaStorage } from "../../src/service/media-storage.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { parseOkendoCsv } from "../../src/domain/import-key.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { agent, createWorld, lead, moderator, type World } from "../support/world.ts";

/** The smallest JPEG the checks accept. The width tells one picture from another. */
const jpeg = (width: number) =>
  new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    0x00,
    0x0c,
    0x00,
    width,
    0x01,
    0x01,
    0x11,
    0x00,
    0xff,
    0xda,
    0x00,
    0x08,
    0x01,
    0x01,
    0x00,
    0x00,
    0x3f,
    0x00,
    0xab,
    0xff,
    0xd9,
  ]);

/** This suite pins the moderation path: a person approves each photo, even on a live review. */
const moderated = (inner: ImportPictures): ImportPictures => ({
  copyPictures: (tenantId, input) =>
    inner.copyPictures(tenantId, { ...input, publishApprovedMedia: false }),
});

const picture = (n: number) => `https://pictures.example.com/${n}.jpg`;
const yotpoPictureFile = (alias: number) =>
  "Review ID,Product ID,Review Score,Rating,Review Content,Published,Published Image URL\nx,42,4," +
  alias +
  ",Original,true," +
  picture(7);
const HEADER =
  "title,body,rating,review_date,reviewer_name,reviewer_email,product_id,picture_urls,curated";
const row = (body: string, pictures: readonly string[], curated = "ok", product = "p1") =>
  `T,${body},5,2026-12-01 10:00:00 UTC,Ada,${body}@example.com,${product},"${pictures.join(",")}",${curated}`;
const file = (...rows: string[]) => [HEADER, ...rows].join("\n");

const pictureRow = (product: string, variant: string, status: string) =>
  [
    "id,product_id,variant_id,rating,body,curated,picture_urls",
    `x,${product},${variant},4,Great,${status},${picture(6)}`,
  ].join("\n");

describe("pictures of imported reviews", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function setup(name: string, answer?: (n: number) => Response | Promise<Response>) {
    const { id: tenantId } = await w.tenant(name);
    const storage = createInMemoryMediaStorage();
    const fetched: number[] = [];
    const stored: string[] = [];
    const deleted: string[] = [];
    const matching = {
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      resolveProductId: ({ productId }: { productId: string | null }) =>
        productId === "unknown" ? null : productId,
    };
    const pictures = (startFetchesForMs?: number) =>
      createImportPictures({
        ...matching,
        ...(startFetchesForMs === undefined ? {} : { startFetchesForMs }),
        media: createRemoteMediaImporter({
          putMediaBlob: async (input) => {
            stored.push(input.storageKey);
            await storage.putMediaBlob(input);
          },
          resolveHostIps: async () => ["93.184.216.34"],
          fetchImpl: async (url) => {
            const n = Number(/(\d+)\.jpg$/.exec(String(url))![1]);
            fetched.push(n);
            return (await answer?.(n)) ?? new Response(jpeg(n));
          },
        }),
        deleteMediaBlob: async (key) => {
          deleted.push(key);
          await storage.deleteMediaBlob(key);
        },
      });
    const read = <T>(sql: string) =>
      withTenantTransaction(
        w.pool,
        tenantId,
        async (db) => (await db.query<T & object>(sql, [tenantId])).rows,
      );
    return {
      tenantId,
      fetched,
      stored,
      deleted,
      read,
      importYotpo: (payload: string) =>
        createImportService({ ...matching, core: w.core }).importYotpoCsv(tenantId, payload),
      import: (payload: string) =>
        createImportService({ ...matching, core: w.core }).importJudgemeCsv(tenantId, payload),
      importRows: (rows: ReturnType<typeof parseOkendoCsv>) =>
        createImportService({ ...matching, core: w.core }).importNormalizedRows(tenantId, {
          source: "import_okendo",
          fileHash: "older-form",
          rows,
        }),
      copy: (
        payload: string,
        from = 0,
        startFetchesForMs?: number,
        source: CsvImportFormat = "judgeme_csv",
        publishApprovedMedia?: boolean,
      ) =>
        pictures(startFetchesForMs).copyPictures(tenantId, {
          source,
          payload,
          from,
          ...(publishApprovedMedia === undefined ? {} : { publishApprovedMedia }),
        }),
      media: () =>
        read<{ width: number; status: string; state: string }>(
          `select m.width, m.status::text, r.state::text from review_media m
           join review r on r.id = m.review_id where m.tenant_id = $1 order by m.width`,
        ),
    };
  }

  it("holds pictures on live and waiting reviews without enqueuing publication", async () => {
    const s = await setup("pictures-state.example.com");
    const payload = file(
      row("live", [picture(1), picture(2)]),
      row("hidden", [picture(3)], "spam"),
    );
    await s.import(payload);
    const before = await s.read("select id from outbox where tenant_id = $1");

    // This test pins the moderation path: a person approves each photo.
    expect(await s.copy(payload, 0, undefined, "judgeme_csv", false)).toEqual({
      next: null,
      nextIndex: null,
      added: 3,
      refused: 0,
      failed: 0,
    });
    expect(await s.media()).toEqual([
      { width: 1, status: "pending", state: "published" },
      { width: 2, status: "pending", state: "published" },
      { width: 3, status: "pending", state: "pending" },
    ]);
    const jobs = await s.read("select id from outbox where tenant_id = $1");
    expect(jobs).toHaveLength(before.length);
    expect(jobs).toEqual(expect.arrayContaining(before));
  });

  it("adds nothing twice, and fetches again only where a picture is missing", async () => {
    let gone = true;
    const s = await setup("pictures-again.example.com", (n) =>
      n === 2 && gone ? new Response(null, { status: 404 }) : new Response(jpeg(n)),
    );
    const payload = file(row("full", [picture(1)]), row("half", [picture(2), picture(3)]));
    await s.import(payload);
    expect(await s.copy(payload)).toMatchObject({ added: 2, failed: 1 });

    gone = false;
    s.fetched.length = 0;
    expect(await s.copy(payload)).toEqual({
      next: null,
      nextIndex: null,
      added: 1,
      refused: 0,
      failed: 0,
      unverifiedRows: 1,
    });
    expect(s.fetched.toSorted()).toEqual([2, 3]);
    expect((await s.media()).map(({ width }) => width)).toEqual([1, 2, 3]);
    // The second copy of picture 3 was not needed, so its bytes are gone again.
    expect(s.deleted).toHaveLength(1);
    expect(s.stored).toHaveLength(4);
  });

  it("reports a same-size replacement as unverified without fetching or changing an existing photo", async () => {
    const s = await setup("picture-replaced.example.com");
    const original = file(row("same", [picture(1), picture(2)]));
    await s.import(original);
    expect(await s.copy(original)).toMatchObject({ added: 2 });
    s.fetched.length = 0;
    expect(await s.copy(file(row("same", [picture(1), picture(3)])))).toEqual({
      next: null,
      nextIndex: null,
      added: 0,
      refused: 0,
      failed: 0,
      unverifiedRows: 1,
    });
    expect(s.fetched).toEqual([]);
    expect((await s.media()).map((m) => m.width)).toEqual([1, 2]);
  });

  it("stops in time and says where to go on", async () => {
    const s = await setup("pictures-time.example.com");
    const payload = file(
      row("none", []),
      ...[1, 2, 3].map((n) => row(`r${n}`, [picture(n), picture(n + 10), picture(n + 20)])),
    );
    await s.import(payload);
    const first = await s.copy(payload, 0, 0);
    expect(first).toEqual({ next: 3, nextIndex: 3, added: 6, refused: 0, failed: 0 });
    expect(await s.copy(payload, first.next!, 0)).toMatchObject({ next: null, added: 3 });
    expect(await s.media()).toHaveLength(9);
  });

  it("counts what the other app refuses, what is gone and what a review cannot hold", async () => {
    const s = await setup("pictures-refused.example.com", (n) =>
      n === 1 ? new Response(null, { status: 403 }) : new Response(jpeg(n)),
    );
    const payload = file(row("many", [1, 2, 3, 4, 5, 6, 7].map(picture)));
    await s.import(payload);
    expect(await s.copy(payload)).toEqual({
      next: null,
      nextIndex: null,
      added: 4,
      refused: 1,
      failed: 2,
    });
  });

  it("counts what a review cannot hold once, also next to pictures it had before", async () => {
    const s = await setup("pictures-room.example.com");
    await s.import(file(row("full", [])));
    expect(await s.copy(file(row("full", [1, 2, 3].map(picture))))).toMatchObject({ added: 3 });

    const more = file(row("full", [4, 5, 6, 7, 8, 9].map(picture)));
    expect(await s.copy(more)).toEqual({
      next: null,
      nextIndex: null,
      added: 2,
      refused: 0,
      failed: 4,
    });
    expect(await s.copy(more)).toEqual({
      next: null,
      nextIndex: null,
      added: 0,
      refused: 0,
      failed: 1,
      unverifiedRows: 1,
    });
    expect(s.deleted).toHaveLength(3);
  });

  it("does not give a review of the store the pictures of a product it does not know", async () => {
    const s = await setup("pictures-unknown.example.com");
    await s.import(file(row("same", [], "ok", "")));
    expect(await s.copy(file(row("same", [picture(1)], "ok", "unknown")))).toMatchObject({
      added: 0,
    });
    expect(s.fetched).toEqual([]);
    expect(await s.copy(file(row("same", [picture(1)], "ok", "")))).toMatchObject({ added: 1 });
  });

  it("finds products through the catalog lookup the review import used", async () => {
    const shop = await setup("pictures-catalog.example.com");
    const catalogLookup = async (_tenantId: string, refs: readonly { handle: string | null }[]) =>
      refs.map((ref) =>
        ref.handle === "hat" ? { productId: "900", productTitle: "Hat", productUrl: null } : null,
      );
    const deps = {
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      resolveProductId: ({ productId }: { productId: string | null }) => productId,
      resolveProductRefs: catalogLookup,
    };
    const payload = [
      "id,product_handle,rating,body,review_date,reviewer_name,curated,picture_urls",
      `h1,hat,5,Fits well,2026-12-01 10:00:00 UTC,Ada,ok,${picture(1)}`,
    ].join("\n");
    await createImportService({ ...deps, core: w.core }).importJudgemeCsv(shop.tenantId, payload);
    const copied = await createImportPictures({
      ...deps,
      media: createRemoteMediaImporter({
        putMediaBlob: createInMemoryMediaStorage().putMediaBlob,
        resolveHostIps: async () => ["93.184.216.34"],
        fetchImpl: async () => new Response(jpeg(1)),
      }),
    }).copyPictures(shop.tenantId, { source: "judgeme_csv", payload });

    expect(copied).toMatchObject({ added: 1, failed: 0 });
    expect(await shop.media()).toHaveLength(1);
  });

  it("finds an Okendo review stored under the older form of its product ID", async () => {
    const shop = await setup("older-form");
    const payload = [
      "productId,name,email,body,rating,dateCreated,status,imageUrls",
      `shopify-700,Cy,cy@example.com,Older form,4,2026-09-01T12:00:00Z,published,${picture(7)}`,
    ].join("\n");
    // Without a vendor ID only the key can match it, and that was built from the prefixed form.
    await shop.importRows(
      parseOkendoCsv(payload).map((row) => ({ ...row, productId: "shopify-700", imageUrls: [] })),
    );

    const report = await shop.copy(payload, 0, undefined, "okendo_csv");

    expect(report).toMatchObject({ added: 1 });
    expect(await shop.media()).toHaveLength(1);
  });

  it("matches translated Yotpo pictures by ID and checks status before fetching", async () => {
    const shop = await setup("picture-headings");
    await shop.importYotpo(yotpoPictureFile(4));
    const header =
      "ID de la reseña,ID del producto,Puntuación de la reseña,Contenido de la reseña,Estado de la reseña,URL de imágenes";
    const translated = (status: string) => `${header}\nx,42,4,Original,${status},${picture(7)}`;
    expect(await shop.copy(translated("oculta"), 0, undefined, "yotpo_csv")).toMatchObject({
      added: 0,
    });
    expect(shop.fetched).toEqual([]);
    expect(await shop.copy(translated("published"), 0, undefined, "yotpo_csv")).toMatchObject({
      added: 1,
    });
  });

  it("blocks picture transfers from a rejected Yotpo rating conflict even for an existing public review", async () => {
    const shop = await setup("photo-score");
    await shop.importYotpo(yotpoPictureFile(4));
    const before = await shop.read("select id from outbox where tenant_id=$1 order by id");
    expect(await shop.copy(yotpoPictureFile(2), 0, undefined, "yotpo_csv")).toMatchObject({
      added: 0,
    });
    expect(shop.fetched).toEqual([]);
    expect(shop.stored).toEqual([]);
    expect(await shop.media()).toEqual([]);
    expect(await shop.read("select id from outbox where tenant_id=$1 order by id")).toEqual(before);
    expect(await shop.copy(yotpoPictureFile(4), 0, undefined, "yotpo_csv")).toMatchObject({
      added: 1,
    });
  });

  it("rechecks visibility and product and variant identity before fetching by vendor ID", async () => {
    const s = await setup("picture-identity");
    await s.import(pictureRow("42", "a", "ok"));
    for (const payload of [
      pictureRow("43", "a", "ok"),
      pictureRow("42", "b", "ok"),
      pictureRow("42", "a", "spam"),
      pictureRow("42", "a", ""),
    ]) {
      expect(await s.copy(payload)).toMatchObject({ added: 0 });
    }
    expect(s.fetched).toEqual([]);
    expect(await s.copy(pictureRow("42", "a", "ok"))).toMatchObject({ added: 1 });
  });

  it("withholds mixed visibility on a public target regardless of row order and resume offset", async () => {
    const s = await setup("picture-mixed");
    const visible = row("same", [picture(7)]);
    const held = row("same", [picture(7)], "spam");
    await s.import(file(visible));
    for (const [csv, from] of [
      [file(visible, held), 0],
      [file(held, visible), 0],
      [file(held, visible), 1],
      [file(row("same", [], ""), visible), 1],
    ] as const) {
      expect(await s.copy(csv, from)).toEqual({
        next: null,
        nextIndex: null,
        added: 0,
        refused: 0,
        failed: 0,
        withheldRows: 2 - from,
      });
      expect(s.fetched).toEqual([]);
      expect(await s.media()).toEqual([]);
    }
  });

  it("limits a visibility hold to the matching review, product and variant", async () => {
    const s = await setup("picture-mixed-identity");
    const header = "id,product_id,variant_id,rating,body,curated,picture_urls";
    const visible = `x,42,a,4,Great,ok,${picture(7)}`;
    await s.import([header, visible].join("\n"));
    const csv = [
      header,
      `x,43,a,4,Great,spam,${picture(7)}`,
      `x,42,b,4,Great,spam,${picture(7)}`,
      `y,42,a,4,Great,spam,${picture(7)}`,
      visible,
    ].join("\n");
    expect(await s.copy(csv)).toMatchObject({ added: 1 });
    expect(s.fetched).toEqual([7]);
  });

  it("discards an in-flight copy when a person publishes the waiting review", async () => {
    let reviewId = "";
    const s = await setup("picture-state-change", async (n) => {
      await w.decide(s.tenantId, reviewId, { action: "publish" }, moderator, "publish-text");
      return new Response(jpeg(n));
    });
    await s.import(file(row("waiting", [], "spam")));
    const [review] = await s.read<{ id: string }>("select id from review where tenant_id = $1");
    reviewId = review!.id;
    expect(await s.copy(file(row("waiting", [picture(6)])))).toMatchObject({ added: 0, failed: 1 });
    expect(await s.media()).toEqual([]);
    expect(s.stored).toHaveLength(1);
    expect(s.deleted).toEqual(s.stored);
  });

  it("gives an erased review no picture, also when it is erased meanwhile", async () => {
    let reviewId = "";
    const s = await setup("pictures-erased.example.com", async (n) => {
      await w.core.eraseReview(s.tenantId, reviewId);
      return new Response(jpeg(n));
    });
    const payload = file(row("gone", [picture(1)]));
    await s.import(payload);
    const [review] = await s.read<{ id: string }>("select id from review where tenant_id = $1");
    reviewId = review!.id;
    expect(await s.copy(payload)).toMatchObject({ added: 0 });
    expect(await s.media()).toEqual([]);
    expect(s.stored).toHaveLength(1);
    expect(s.deleted).toEqual(s.stored);

    s.fetched.length = 0;
    expect(await s.copy(payload)).toMatchObject({ next: null, added: 0 });
    expect(s.fetched).toEqual([]);
  });
});

const photoFormats = [
  {
    format: "yotpo",
    header:
      "Review ID,Product ID,Review Score,Review Content,Review Creation Date,Review Status,Published Image URL",
  },
  { format: "judgeme", header: "id,product_id,rating,body,review_date,curated,picture_urls" },
  { format: "okendo", header: "reviewId,productId,rating,body,dateCreated,status,imageUrls" },
] as const;

describe("CSV picture recovery through the admin API", () => {
  let w: World;
  let pool: Awaited<ReturnType<typeof reviewsAppPool>>;
  beforeAll(async () => {
    w = await createWorld();
    pool = await reviewsAppPool(w.pool);
  });
  afterAll(async () => {
    await pool.end();
    await w.close();
  });

  for (const host of ["shopify", "commerce"] as const) {
    it.each(photoFormats)(
      `recovers $format pictures on ${host} without releasing held images`,
      async ({ format, header }) => {
        const deps = {
          pool,
          clock: w.clock,
          keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
          resolveProductId: ({ productId }: { productId: string | null }) => productId,
        };
        const core = createReviewCore(deps);
        const tenant = await core.createTenant({ host, shopKey: `${host}-${format}.example.org` });
        const other = await core.createTenant({
          host,
          shopKey: `other-${host}-${format}.example.org`,
        });
        const storage = createInMemoryMediaStorage();
        const fetched: number[] = [];
        const media = createRemoteMediaImporter({
          putMediaBlob: storage.putMediaBlob,
          resolveHostIps: async () => ["93.184.216.34"],
          fetchImpl: async (url) => {
            const n = Number(/\/(\d+)\.jpg$/.exec(String(url))![1]);
            fetched.push(n);
            return n === 31 ? new Response(null, { status: 403 }) : new Response(jpeg(n));
          },
        });
        // Rebuild the handler every time. Only committed rows and stored blobs survive a retry.
        const handler = (auth: AdminAuthContext | null) =>
          createAdminModerationHandler({
            core,
            requests: { healthCard: () => Promise.reject(new Error("not used")) },
            authenticate: async () => auth,
            importer: createImportService({ ...deps, core }),
            importPictures: moderated(
              createImportPictures({
                ...deps,
                media,
                deleteMediaBlob: storage.deleteMediaBlob,
                startFetchesForMs: 0,
              }),
            ),
          });
        const owner = { tenantId: tenant.id, actor: lead };
        const client = createReviewsAdminClient({
          baseUrl: "https://reviews.example.org",
          fetchImpl: async (url, init) => handler(owner)(new Request(String(url), init)),
        });
        const post = (path: string, body: unknown, auth: AdminAuthContext | null = owner) => {
          return handler(auth)(
            new Request("https://reviews.example.org/v1/admin/" + path, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
          );
        };
        const reads = createPublicReads(pool);
        const publicHandler = createPublicReadHandler({
          pool,
          reads,
          getMediaBlob: storage.getMediaBlob,
        });
        const download = (mediaId: string, key = tenant.publicKey) =>
          publicHandler(new Request(`https://reviews.example.org/v1/${key}/media/${mediaId}`));
        const line = (id: number, status: string, photos: number[]) =>
          `review-${id},${format === "okendo" ? "shopify-" : ""}${id},4,Experience ${id},2026-11-28,${status},"${photos.map(picture).join(",")}"`;
        const pictureFile = (link: number) =>
          [
            header,
            line(41, "published", [11, 12, 13]),
            line(42, "published", [14, link, 16]),
            line(43, "hidden", [17]),
            line(44, "published", []),
          ].join("\n");
        const payload = pictureFile(31);
        const transfer = (csv: string, from = 0) =>
          client.copyImportPictures({ format, payload: csv, from });
        for (const auth of [
          null,
          { tenantId: tenant.id, actor: moderator },
          { tenantId: tenant.id, actor: agent },
        ]) {
          for (const path of ["imports", "imports/pictures"]) {
            expect((await post(path, { format, payload }, auth)).status).toBe(auth ? 403 : 401);
          }
        }
        expect(fetched).toEqual([]);
        expect(await client.runImport({ format, payload })).toMatchObject({
          counts: { created: 4, publishedOnImport: 3, queuedForModeration: 1 },
        });
        expect((await post("imports", { format, payload })).status).toBe(409);
        expect(
          await (
            await post("imports/pictures", { format, payload }, { tenantId: other.id, actor: lead })
          ).json(),
        ).toEqual({ next: null, nextIndex: null, added: 0, failed: 0, refused: 0 });
        expect(fetched).toEqual([]);
        const before = performance.now();
        const cpu = process.cpuUsage();
        const report = await transfer(payload);
        expect(report).toEqual({ next: 2, nextIndex: 2, added: 5, refused: 1, failed: 0 });
        expect(storage.listKeys()).toHaveLength(5);
        const resumed = await transfer(payload, report.next!);
        expect(resumed).toEqual({ next: null, nextIndex: null, added: 1, refused: 0, failed: 0 });
        const refreshed = pictureFile(15);
        const retry = await client.runImport({ format, payload: refreshed });
        expect(retry).toMatchObject({ counts: { merged: 4, created: 0 } });
        expect(await transfer(refreshed)).toEqual({
          unverifiedRows: 2,
          next: null,
          nextIndex: null,
          added: 1,
          refused: 0,
          failed: 0,
        });
        expect(storage.listKeys()).toHaveLength(7);
        const spent = process.cpuUsage(cpu);
        console.info(
          JSON.stringify({
            phase: "picture-recovery",
            host,
            format,
            wallMs: Math.round(performance.now() - before),
            nodeCpuMs: Math.round((spent.user + spent.system) / 1000),
            peakRssKiB: process.resourceUsage().maxRSS,
            fetches: fetched.length,
          }),
        );
        expect(fetched.toSorted()).toEqual([11, 12, 13, 14, 14, 15, 16, 16, 17, 31]);
        fetched.length = 0;
        for (const input of [
          payload,
          refreshed,
          [header, line(44, "hidden", [18]), line(44, "", [19])].join("\n"),
          [header, line(44, "published", [18]), line(44, "hidden", [19])].join("\n"),
          [header, line(44, "hidden", [19]), line(44, "published", [18])].join("\n"),
        ]) {
          expect(await transfer(input)).toEqual({
            ...(input === payload || input === refreshed
              ? { unverifiedRows: 3 }
              : { withheldRows: 2 }),
            next: null,
            nextIndex: null,
            added: 0,
            refused: 0,
            failed: 0,
          });
        }
        const resume = [header, line(44, "hidden", [19]), line(44, "published", [18])].join("\n");
        expect(await transfer(resume, 1)).toMatchObject({ withheldRows: 1, added: 0, next: null });
        expect(fetched).toEqual([]);
        const pending = [
          header,
          line(45, "hidden", []),
          line(46, "hidden", []),
          line(47, "hidden", [31]),
        ].join("\n");
        expect(await client.runImport({ format, payload: pending })).toMatchObject({
          counts: { created: 3, queuedForModeration: 3 },
        });
        expect(await transfer(pending)).toMatchObject({ added: 0, refused: 1 });
        const renewed = [header, line(47, "published", [22])].join("\n");
        expect(await client.runImport({ format, payload: renewed })).toMatchObject({
          counts: { merged: 1 },
        });
        expect(await transfer(renewed)).toMatchObject({ added: 1 });
        const mixed = [
          header,
          line(45, "published", [20]),
          line(45, "hidden", [20]),
          line(46, "hidden", [21]),
          line(46, "published", [21]),
        ].join("\n");
        expect(await transfer(mixed)).toMatchObject({ added: 2 });
        expect(await transfer(mixed)).toMatchObject({ added: 0 });
        expect(fetched.toSorted()).toEqual([20, 20, 21, 21, 22, 31]);
        fetched.length = 0;
        const photos = await withTenantTransaction(
          pool,
          tenant.id,
          async (db) =>
            (
              await db.query<{ id: string; review: string; width: number; status: string }>(
                "select id,review_id as review,width,status from review_media where tenant_id=$1 order by width",
                [tenant.id],
              )
            ).rows,
        );
        expect(photos.map((p) => p.width)).toEqual([11, 12, 13, 14, 15, 16, 17, 20, 21, 22]);
        expect((await download(photos[0]!.id, other.publicKey)).status).toBe(404);
        // A later part can be more restrictive than the part we just copied.
        // Even the first successful transfer must not expose images between parts.
        expect((await download(photos[4]!.id)).status).toBe(404);
        expect(
          (await reads.productPage(tenant.id, "42", { mediaUrlFor: (id) => id })).reviews[0]?.media,
        ).toEqual([]);
        expect(await transfer([header, line(42, "hidden", [])].join("\n"))).toMatchObject({
          added: 0,
        });
        for (const photo of photos.slice(0, 6)) {
          expect(photo.status).toBe("pending");
          expect((await download(photo.id)).status).toBe(404);
          const path = "moderation/items/" + photo.review + "/media/" + photo.id + "/decide";
          expect(
            (await post(path, { action: "restore" }, { tenantId: tenant.id, actor: moderator }))
              .status,
          ).toBe(200);
          expect((await download(photo.id)).status).toBe(200);
        }
        const purged = await withTenantTransaction(pool, tenant.id, async (db) =>
          (
            await db.query<{ keys: string[] }>(
              "select payload->'surrogateKeys' as keys from outbox where tenant_id=$1 and kind='purge_cdn'",
              [tenant.id],
            )
          ).rows.flatMap((r) => r.keys),
        );
        for (const photo of photos.slice(0, 6)) expect(purged).toContain("media:" + photo.id);
        expect(purged).not.toContain("media:" + photos[6]!.id);
        const recovered = await download(photos[4]!.id);
        expect(recovered.status).toBe(200);
        expect(new Uint8Array(await recovered.arrayBuffer())).toEqual(jpeg(15));
        expect(
          (await reads.productPage(tenant.id, "42", { mediaUrlFor: (id) => id })).reviews[0]?.media
            .map((m) => m.width)
            .toSorted(),
        ).toEqual([14, 15, 16]);
        for (const held of photos.slice(6)) {
          expect(held.status).toBe("pending");
          expect(await reads.review(tenant.id, held.review)).toBeNull();
          expect((await download(held.id)).status).toBe(404);
          const item = "moderation/items/" + held.review;
          expect(
            (
              await post(item + "/decide", {
                commandId: "publish-review-" + held.review,
                decision: { action: "publish", revision: 1 },
              })
            ).status,
          ).toBe(200);
          expect((await download(held.id)).status).toBe(404);
          expect((await reads.review(tenant.id, held.review, (id) => id))?.media).toEqual([]);
          const restore = item + "/media/" + held.id + "/decide";
          expect(
            (await post(restore, { action: "restore" }, { tenantId: other.id, actor: lead }))
              .status,
          ).toBe(404);
          expect(
            (await post(restore, { action: "restore" }, { tenantId: tenant.id, actor: agent }))
              .status,
          ).toBe(403);
          expect((await download(held.id)).status).toBe(404);
          // Approval is a separate human decision on this synthetic fixture.
          expect(
            (await post(restore, { action: "restore" }, { tenantId: tenant.id, actor: moderator }))
              .status,
          ).toBe(200);
          expect(
            (await reads.review(tenant.id, held.review, (id) => id))?.media.map((m) => m.id),
          ).toEqual([held.id]);
          expect((await download(held.id)).status).toBe(200);
        }
        expect(fetched).toEqual([]);
      },
    );
  }
});

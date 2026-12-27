import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createRemoteMediaImporter } from "../../src/service/catalog-and-media-import.ts";
import { createImportPictures } from "../../src/service/import-pictures.ts";
import { createImportService, type CsvImportFormat } from "../../src/service/importers.ts";
import { createInMemoryMediaStorage } from "../../src/service/media-storage.ts";
import { parseOkendoCsv } from "../../src/domain/import-key.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createWorld, type World } from "../support/world.ts";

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
      ) => pictures(startFetchesForMs).copyPictures(tenantId, { source, payload, from }),
      media: () =>
        read<{ width: number; status: string; state: string }>(
          `select m.width, m.status::text, r.state::text from review_media m
           join review r on r.id = m.review_id where m.tenant_id = $1 order by m.width`,
        ),
    };
  }

  it("shows them with a published review, and holds them back with a waiting one", async () => {
    const s = await setup("pictures-state.example.com");
    const payload = file(
      row("live", [picture(1), picture(2)]),
      row("hidden", [picture(3)], "spam"),
    );
    await s.import(payload);
    const before = await s.read("select id from outbox where tenant_id = $1");

    expect(await s.copy(payload)).toEqual({ next: null, added: 3, refused: 0, failed: 0 });
    expect(await s.media()).toEqual([
      { width: 1, status: "published", state: "published" },
      { width: 2, status: "published", state: "published" },
      { width: 3, status: "pending", state: "pending" },
    ]);
    const jobs = await s.read<{ kind: string }>(
      "select kind::text from outbox where tenant_id = $1 order by id",
    );
    expect(jobs.slice(before.length).map(({ kind }) => kind)).toEqual([
      "rewrite_widget_metafield",
      "sync_rating",
      "purge_cdn",
      "revalidate_storefront",
    ]);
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
    expect(await s.copy(payload)).toEqual({ next: null, added: 1, refused: 0, failed: 0 });
    expect(s.fetched.toSorted()).toEqual([2, 3]);
    expect((await s.media()).map(({ width }) => width)).toEqual([1, 2, 3]);
    // The second copy of picture 3 was not needed, so its bytes are gone again.
    expect(s.deleted).toHaveLength(1);
    expect(s.stored).toHaveLength(4);
  });

  it("stops in time and says where to go on", async () => {
    const s = await setup("pictures-time.example.com");
    const payload = file(
      row("none", []),
      ...[1, 2, 3].map((n) => row(`r${n}`, [picture(n), picture(n + 10), picture(n + 20)])),
    );
    await s.import(payload);
    const first = await s.copy(payload, 0, 0);
    expect(first).toEqual({ next: 3, added: 6, refused: 0, failed: 0 });
    expect(await s.copy(payload, first.next!, 0)).toMatchObject({ next: null, added: 3 });
    expect(await s.media()).toHaveLength(9);
  });

  it("counts what the other app refuses, what is gone and what a review cannot hold", async () => {
    const s = await setup("pictures-refused.example.com", (n) =>
      n === 1 ? new Response(null, { status: 403 }) : new Response(jpeg(n)),
    );
    const payload = file(row("many", [1, 2, 3, 4, 5, 6, 7].map(picture)));
    await s.import(payload);
    expect(await s.copy(payload)).toEqual({ next: null, added: 4, refused: 1, failed: 2 });
  });

  it("counts what a review cannot hold once, also next to pictures it had before", async () => {
    const s = await setup("pictures-room.example.com");
    await s.import(file(row("full", [])));
    expect(await s.copy(file(row("full", [1, 2, 3].map(picture))))).toMatchObject({ added: 3 });

    const more = file(row("full", [4, 5, 6, 7, 8, 9].map(picture)));
    expect(await s.copy(more)).toEqual({ next: null, added: 2, refused: 0, failed: 4 });
    expect(await s.copy(more)).toEqual({ next: null, added: 0, refused: 0, failed: 0 });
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
    const translated = (status: string) =>
      [
        "ID de la reseña,ID del producto,Puntuación de la reseña,Contenido de la reseña,Estado de la reseña,URL de imágenes",
        `x,42,4,Original,${status},${picture(7)}`,
      ].join("\n");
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
    const input = (product: string, variant: string, status: string) =>
      [
        "id,product_id,variant_id,rating,body,curated,picture_urls",
        `x,${product},${variant},4,Great,${status},${picture(6)}`,
      ].join("\n");
    await s.import(input("42", "a", "ok"));
    for (const payload of [
      input("43", "a", "ok"),
      input("42", "b", "ok"),
      input("42", "a", "spam"),
      input("42", "a", ""),
    ]) {
      expect(await s.copy(payload)).toMatchObject({ added: 0 });
    }
    expect(s.fetched).toEqual([]);
    expect(await s.copy(input("42", "a", "ok"))).toMatchObject({ added: 1 });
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

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createRemoteMediaImporter } from "../../src/service/catalog-and-media-import.ts";
import { createImportPictures } from "../../src/service/import-pictures.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createInMemoryMediaStorage } from "../../src/service/media-storage.ts";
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
const HEADER =
  "title,body,rating,review_date,reviewer_name,reviewer_email,product_id,picture_urls,curated";
const row = (body: string, pictures: readonly string[], curated = "ok") =>
  `T,${body},5,2026-12-01 10:00:00 UTC,Ada,${body}@example.com,p1,"${pictures.join(",")}",${curated}`;
const file = (...rows: string[]) => [HEADER, ...rows].join("\n");

describe("copied pictures of an already published review", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function setup(name: string) {
    const { id: tenantId } = await w.tenant(name);
    const storage = createInMemoryMediaStorage();
    const fetched: number[] = [];
    const matching = {
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      resolveProductId: ({ productId }: { productId: string | null }) => productId,
    };
    const copier = (startFetchesForMs?: number) =>
      createImportPictures({
        ...matching,
        ...(startFetchesForMs === undefined ? {} : { startFetchesForMs }),
        media: createRemoteMediaImporter({
          putMediaBlob: storage.putMediaBlob,
          resolveHostIps: async () => ["93.184.216.34"],
          fetchImpl: async (url) => {
            const n = Number(/(\d+)\.jpg$/.exec(String(url))![1]);
            fetched.push(n);
            return new Response(jpeg(n));
          },
        }),
        deleteMediaBlob: storage.deleteMediaBlob,
      });
    const read = <T extends object>(sql: string) =>
      withTenantTransaction(
        w.pool,
        tenantId,
        async (db) => (await db.query<T>(sql, [tenantId])).rows,
      );
    return {
      fetched,
      read,
      import: (payload: string) =>
        createImportService({ ...matching, core: w.core }).importJudgemeCsv(tenantId, payload),
      copy: (
        payload: string,
        options: {
          startIndex?: number;
          from?: number;
          publishApprovedMedia?: boolean;
          startFetchesForMs?: number;
        } = {},
      ) => {
        const { startFetchesForMs, ...input } = options;
        return copier(startFetchesForMs).copyPictures(tenantId, {
          source: "judgeme_csv",
          payload,
          ...input,
        });
      },
      media: () =>
        read<{ width: number; status: string; approval: boolean; state: string }>(
          `select m.width, m.status::text, m.requires_media_approval as approval, r.state::text
           from review_media m join review r on r.id = m.review_id
           where m.tenant_id = $1 order by m.width`,
        ),
      purgedKeys: async () =>
        (
          await read<{ keys: string[] }>(
            `select payload->'surrogateKeys' as keys from outbox
             where tenant_id = $1 and kind = 'purge_cdn'`,
          )
        ).flatMap(({ keys }) => keys),
    };
  }

  it("publishes the copy of a published review and queues the same refreshes as an approval", async () => {
    const s = await setup("w2a-pictures-live.example.com");
    const payload = file(row("live", [picture(1), picture(2)]));
    await s.import(payload);
    expect(await s.copy(payload)).toMatchObject({ added: 2, failed: 0 });
    expect(await s.media()).toEqual([
      { width: 1, status: "published", approval: false, state: "published" },
      { width: 2, status: "published", approval: false, state: "published" },
    ]);
    const ids = await s.read<{ id: string }>("select id from review_media where tenant_id = $1");
    const purged = await s.purgedKeys();
    for (const { id } of ids) expect(purged).toContain(`media:${id}`);
  });

  it("holds the copy for a person when publishApprovedMedia is false", async () => {
    const s = await setup("w2a-pictures-moderated.example.com");
    const payload = file(row("live", [picture(1)]));
    await s.import(payload);
    const before = await s.read("select id from outbox where tenant_id = $1");
    expect(await s.copy(payload, { publishApprovedMedia: false })).toMatchObject({ added: 1 });
    expect(await s.media()).toEqual([
      { width: 1, status: "pending", approval: true, state: "published" },
    ]);
    expect(await s.read("select id from outbox where tenant_id = $1")).toHaveLength(before.length);
  });

  it("keeps the copy of a waiting review pending, whatever the option says", async () => {
    const s = await setup("w2a-pictures-waiting.example.com");
    const payload = file(row("held", [picture(3)], "spam"));
    await s.import(payload);
    expect(await s.copy(payload, { publishApprovedMedia: true })).toMatchObject({ added: 1 });
    expect(await s.media()).toEqual([
      { width: 3, status: "pending", approval: true, state: "pending" },
    ]);
  });

  it("withholds a published review's copy when another row of the file holds it back", async () => {
    const s = await setup("w2a-pictures-mixed.example.com");
    const visible = row("same", [picture(4)]);
    await s.import(file(visible));
    expect(await s.copy(file(visible, row("same", [picture(4)], "spam")))).toMatchObject({
      added: 0,
      withheldRows: 2,
    });
    expect(await s.media()).toEqual([]);
  });

  describe("resuming a large migration", () => {
    const many = () =>
      file(...[1, 2, 3, 4, 5].map((n) => row(`r${n}`, [picture(n), picture(n + 10)])));

    it("returns nextIndex, and startIndex continues there without fetching earlier rows again", async () => {
      const s = await setup("w2a-pictures-resume.example.com");
      const payload = many();
      await s.import(payload);
      const first = await s.copy(payload, { startFetchesForMs: 0 });
      expect(first.nextIndex).toBeGreaterThan(0);
      expect(first.nextIndex).toBe(first.next);
      const done = new Set(s.fetched);
      s.fetched.length = 0;
      let at: number | null = first.nextIndex;
      for (let calls = 0; at !== null && calls < 10; calls++) {
        const report = await s.copy(payload, { startIndex: at, startFetchesForMs: 0 });
        expect(report.nextIndex === null || report.nextIndex > at).toBe(true);
        at = report.nextIndex;
      }
      expect(at).toBeNull();
      // Nothing from the first call was fetched twice, and every picture arrived.
      expect(s.fetched.filter((n) => done.has(n))).toEqual([]);
      expect((await s.media()).map(({ width }) => width)).toEqual([
        1, 2, 3, 4, 5, 11, 12, 13, 14, 15,
      ]);
    });

    it("still takes from, and startIndex wins when both come", async () => {
      const s = await setup("w2a-pictures-from.example.com");
      const payload = many();
      await s.import(payload);
      expect(await s.copy(payload, { from: 4 })).toMatchObject({ added: 2, nextIndex: null });
      expect(s.fetched.toSorted((a, b) => a - b)).toEqual([5, 15]);
      s.fetched.length = 0;
      expect(await s.copy(payload, { from: 0, startIndex: 3 })).toMatchObject({ added: 2 });
      expect(s.fetched.toSorted((a, b) => a - b)).toEqual([4, 14]);
    });

    it("says null when the rest has nothing to fetch, and refuses a bad startIndex", async () => {
      const s = await setup("w2a-pictures-done.example.com");
      const payload = many();
      await s.import(payload);
      expect(await s.copy(payload, { startIndex: 99 })).toEqual({
        next: null,
        nextIndex: null,
        added: 0,
        refused: 0,
        failed: 0,
      });
      for (const startIndex of [-1, 1.5, Number.NaN])
        await expect(s.copy(payload, { startIndex })).rejects.toMatchObject({
          code: "invalid_command",
        });
      expect(s.fetched).toEqual([]);
    });
  });
});

// Two overlapping final exports from the old app. The second changes a rating, a text, a
// visibility and a merchant reply. None of it reaches the storefront until a lead resolves it, and
// a third identical export opens nothing new.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService, type CsvImportFormat } from "../../src/service/importers.ts";
import { createRemoderationService } from "../../src/service/remoderation.ts";
import { createWorld, lead, moderator, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

interface Row {
  readonly id: string;
  readonly rating: number;
  readonly title: string;
  readonly body: string;
  readonly published: boolean;
  readonly reply: string;
}

const FIRST: readonly Row[] = [
  { id: "a", rating: 5, title: "Great kettle", body: "Boils fast.", published: true, reply: "" },
  { id: "b", rating: 4, title: "Good", body: "Pours well.", published: true, reply: "" },
  { id: "c", rating: 3, title: "Fine", body: "Does the job.", published: true, reply: "" },
  {
    id: "d",
    rating: 4,
    title: "Solid",
    body: "Sturdy handle.",
    published: true,
    reply: "Thank you for the kind words.",
  },
  { id: "e", rating: 5, title: "Love it", body: "Looks lovely.", published: true, reply: "" },
];

const SECOND: readonly Row[] = FIRST.map((row) =>
  row.id === "a"
    ? { ...row, rating: 2 }
    : row.id === "b"
      ? { ...row, body: "Pours well, but the lid rattles." }
      : row.id === "c"
        ? { ...row, published: false }
        : row.id === "d"
          ? { ...row, reply: "Thank you. A new lid is on its way." }
          : row,
);

const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;

/** Each vendor's own column names for the same five reviews. */
const VENDORS: readonly {
  readonly name: string;
  readonly format: CsvImportFormat;
  readonly csv: (rows: readonly Row[], eol?: string) => string;
}[] = [
  {
    name: "Yotpo",
    format: "yotpo_csv",
    csv: (rows, eol = "\n") =>
      [
        "Review ID,Product ID,Review Score,Review Title,Review Content,Review Creation Date,Review Status,Published,Comment Content,Comment Public",
        ...rows.map((r) =>
          [
            `ytp-${r.id}`,
            "101",
            r.rating,
            quote(r.title),
            quote(r.body),
            "2026-01-05 08:12:00 UTC",
            r.published ? "Published" : "Hidden",
            r.published ? "true" : "false",
            quote(r.reply),
            r.reply ? "true" : "",
          ].join(","),
        ),
      ].join(eol),
  },
  {
    name: "Judge.me",
    format: "judgeme_csv",
    csv: (rows, eol = "\n") =>
      [
        "id,product_id,rating,title,body,review_date,status,reply,reply_is_public",
        ...rows.map((r) =>
          [
            `jm-${r.id}`,
            "101",
            r.rating,
            quote(r.title),
            quote(r.body),
            "2026-01-05 08:12:00 UTC",
            r.published ? "published" : "hidden",
            quote(r.reply),
            r.reply ? "true" : "",
          ].join(","),
        ),
      ].join(eol),
  },
  {
    name: "Okendo",
    format: "okendo_csv",
    csv: (rows, eol = "\n") =>
      [
        "reviewId,productId,rating,title,body,dateCreated,status,reply,replyIsPublic",
        ...rows.map((r) =>
          [
            `okd-${r.id}`,
            "shopify-101",
            r.rating,
            quote(r.title),
            quote(r.body),
            "2026-01-05T08:12:00.000Z",
            r.published ? "approved" : "hidden",
            quote(r.reply),
            r.reply ? "true" : "",
          ].join(","),
        ),
      ].join(eol),
  },
];

describe("overlapping final exports", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  const importer = () =>
    createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: () => "101",
      verifyOrderMatch: async () => false,
    });
  const remoderation = () => createRemoderationService({ pool: w.pool, clock: w.clock });
  const run = (tenantId: string, format: CsvImportFormat, csv: string) =>
    importer().importCsvStream(tenantId, {
      source: format,
      chunks: [csv],
      fileHash: createHashHex(csv),
    });

  /** What the storefront and the moderator see for each source review. */
  async function live(tenantId: string) {
    const { rows } = await w.pool.query<{
      ref: string;
      state: string;
      publishedRating: number | null;
      body: string;
      heldBackAs: string | null;
      reply: string | null;
    }>(
      `select right(x.source_id, 1) as ref, r.state::text as state,
         r.published_rating as "publishedRating", v.body, r.held_back_as as "heldBackAs",
         (select p.body from reply p where p.review_id = r.id
           order by p.posted_at desc limit 1) as reply
       from review r
       join review_external_ref x on x.review_id = r.id
       join review_revision v on v.review_id = r.id
         and v.n = coalesce(r.published_revision, r.current_revision)
       where r.tenant_id = $1 order by ref`,
      [tenantId],
    );
    return Object.fromEntries(rows.map(({ ref, ...rest }) => [ref, rest]));
  }

  async function summary(tenantId: string) {
    const { rows } = await w.pool.query<{ count: number; sum: number; histogram: number[] }>(
      `select published_count as count, rating_sum as sum, histogram
       from product_rating_summary where tenant_id = $1 and product_id = '101'`,
      [tenantId],
    );
    return rows[0];
  }

  const itemCount = async (tenantId: string) =>
    (
      await w.pool.query<{ n: number }>(
        "select count(*)::int as n from remoderation_item where tenant_id = $1",
        [tenantId],
      )
    ).rows[0]!.n;

  it.each(VENDORS)("$name: opens one conflict per changed review and applies none", async (v) => {
    // Rating sync jobs go only to a store past cutover.
    const { id: tenantId } = await w.liveTenant();

    const first = await run(tenantId, v.format, v.csv(FIRST));
    expect(first.counts).toMatchObject({ created: 5, publishedOnImport: 5, remoderationOpened: 0 });
    expect(await summary(tenantId)).toEqual({ count: 5, sum: 21, histogram: [0, 0, 1, 2, 2] });
    const before = await live(tenantId);

    const second = await run(tenantId, v.format, v.csv(SECOND));
    expect(second.counts).toMatchObject({
      created: 0,
      merged: 5,
      remoderationOpened: 4,
      conflictsOpened: 4,
    });

    // Nothing the export changed is live yet.
    expect(await live(tenantId)).toEqual(before);
    expect(await summary(tenantId)).toEqual({ count: 5, sum: 21, histogram: [0, 0, 1, 2, 2] });

    const open = await remoderation().listOpen(tenantId);
    const byRef = new Map(
      open.map((item) => [
        Object.entries(before).find(([, row]) => row.body === item.review.body)?.[0],
        item,
      ]),
    );
    expect(open).toHaveLength(4);
    expect(byRef.get("a")).toMatchObject({ conflictKind: "rating", incomingRatingChanged: true });
    expect(byRef.get("b")).toMatchObject({
      conflictKind: "content",
      incomingRatingChanged: false,
      incoming: { textChanged: true, body: "Pours well, but the lid rattles." },
    });
    expect(byRef.get("c")).toMatchObject({
      conflictKind: "status",
      sourceStatusBefore: "published",
      sourceStatusAfter: "hidden",
    });
    expect(byRef.get("d")).toMatchObject({
      conflictKind: "reply",
      review: { reply: { body: "Thank you for the kind words." } },
      incoming: { reply: { body: "Thank you. A new lid is on its way." } },
    });
    expect(byRef.has("e")).toBe(false);
    // Rating-blind (16 CFR 465): no star value leaves the listing.
    expect(JSON.stringify(open)).not.toMatch(/"(?:current|incoming)?[Rr]ating"\s*:/);

    const resolve = (
      ref: string,
      resolution: "keep_existing" | "accept_incoming" | "hold_offline",
    ) => remoderation().resolve(tenantId, byRef.get(ref)!.id, resolution, lead);

    // A moderator can read the list but only a lead resolves it.
    await expect(
      remoderation().resolve(tenantId, byRef.get("a")!.id, "accept_incoming", moderator),
    ).rejects.toMatchObject({ code: "actor_not_allowed" });

    await resolve("a", "accept_incoming");
    expect((await live(tenantId)).a).toMatchObject({ state: "published", publishedRating: 2 });
    expect(await summary(tenantId)).toEqual({ count: 5, sum: 18, histogram: [0, 1, 1, 2, 1] });

    await resolve("b", "accept_incoming");
    expect((await live(tenantId)).b).toMatchObject({
      state: "published",
      body: "Pours well, but the lid rattles.",
    });

    await resolve("c", "hold_offline");
    expect((await live(tenantId)).c).toMatchObject({
      state: "unpublished",
      publishedRating: null,
      heldBackAs: "hidden",
    });
    expect(await summary(tenantId)).toEqual({ count: 4, sum: 15, histogram: [0, 1, 0, 2, 1] });

    await resolve("d", "keep_existing");
    expect((await live(tenantId)).d).toMatchObject({
      state: "published",
      reply: "Thank you for the kind words.",
    });

    await expect(resolve("d", "accept_incoming")).rejects.toMatchObject({
      code: "command_conflict",
    });
    expect(await remoderation().listOpen(tenantId)).toEqual([]);

    // The storefront, metafields and ratings hear about each change.
    const { rows: jobs } = await w.pool.query<{ cause: string; kind: string }>(
      `select distinct cause, kind from outbox where tenant_id = $1 and cause in ('publish_revision', 'unpublish')`,
      [tenantId],
    );
    expect(jobs).toEqual(
      expect.arrayContaining([
        { cause: "publish_revision", kind: "sync_rating" },
        { cause: "unpublish", kind: "sync_rating" },
        { cause: "unpublish", kind: "rewrite_widget_metafield" },
      ]),
    );

    // The same export again, under a new file hash: no review, no conflict.
    const third = await run(tenantId, v.format, v.csv(SECOND, "\r\n"));
    expect(third.counts).toMatchObject({
      created: 0,
      merged: 5,
      remoderationOpened: 0,
      conflictsOpened: 0,
    });
    expect(await itemCount(tenantId)).toBe(4);
    const { rows } = await w.pool.query<{ n: number }>(
      "select count(*)::int as n from review where tenant_id = $1",
      [tenantId],
    );
    expect(rows[0]!.n).toBe(5);
    expect(await summary(tenantId)).toEqual({ count: 4, sum: 15, histogram: [0, 1, 0, 2, 1] });
  });

  it("supersedes an open conflict with a new one when a later export changes it again", async () => {
    const v = VENDORS[1]!;
    const { id: tenantId } = await w.tenant();
    await run(tenantId, v.format, v.csv(FIRST));
    expect((await run(tenantId, v.format, v.csv(SECOND))).counts.remoderationOpened).toBe(4);
    const [first] = (await remoderation().listOpen(tenantId)).filter(
      (i) => i.conflictKind === "rating",
    );
    const later = SECOND.map((row) => (row.id === "a" ? { ...row, rating: 1 } : row));
    const again = await run(tenantId, v.format, v.csv(later));
    expect(again.counts.remoderationOpened).toBe(1);
    // The first item is history: kept as it was, and pointing at the item that replaced it.
    expect(await itemCount(tenantId)).toBe(5);
    const open = await remoderation().listOpen(tenantId);
    expect(open).toHaveLength(4);
    const [item] = open.filter((i) => i.conflictKind === "rating");
    expect(item!.id).not.toBe(first!.id);
    const { rows } = await w.pool.query<{ id: string; rating: number; supersededBy: string }>(
      `select id, incoming_rating as rating, superseded_by as "supersededBy"
       from remoderation_item where id = any($1::uuid[]) order by created_at, id`,
      [[first!.id, item!.id]],
    );
    expect(rows.find((r) => r.id === first!.id)).toMatchObject({
      rating: 2,
      supersededBy: item!.id,
    });
    expect(rows.find((r) => r.id === item!.id)).toMatchObject({ rating: 1, supersededBy: null });
    await expect(
      remoderation().resolve(tenantId, first!.id, "accept_incoming", lead),
    ).rejects.toMatchObject({
      code: "command_conflict",
      detail: { reason: "remoderation_superseded" },
    });
  });

  it("accepts an export's reply over an imported reply but never over a person's", async () => {
    const v = VENDORS[1]!;
    const replies = async (tenantId: string) =>
      (
        await w.pool.query<{ body: string; author: string }>(
          `select body, author_id as author from reply where tenant_id = $1 order by posted_at, id`,
          [tenantId],
        )
      ).rows;
    const replyItem = async (tenantId: string) =>
      (await remoderation().listOpen(tenantId)).find((item) => item.conflictKind === "reply")!;

    const { id: imported } = await w.tenant();
    await run(imported, v.format, v.csv(FIRST));
    await run(imported, v.format, v.csv(SECOND));
    await remoderation().resolve(imported, (await replyItem(imported)).id, "accept_incoming", lead);
    expect(await replies(imported)).toEqual([
      { body: "Thank you. A new lid is on its way.", author: "import" },
    ]);

    const { id: answered } = await w.tenant();
    await run(answered, v.format, v.csv(FIRST));
    await w.pool.query(
      `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at)
       select tenant_id, review_id, true, true, 'We have sent you a new lid.', 'person-lead', $2
       from reply where tenant_id = $1`,
      [answered, new Date(w.clock.now().getTime() + 60_000)],
    );
    await run(answered, v.format, v.csv(SECOND));
    await remoderation().resolve(answered, (await replyItem(answered)).id, "accept_incoming", lead);
    expect(await replies(answered)).toEqual(
      expect.arrayContaining([
        { body: "Thank you for the kind words.", author: "import" },
        { body: "We have sent you a new lid.", author: "person-lead" },
        { body: "Thank you. A new lid is on its way.", author: "import" },
      ]),
    );
    expect(await replies(answered)).toHaveLength(3);
  });

  it("resolves a batch in one transaction, or none of it", async () => {
    const v = VENDORS[2]!;
    const { id: tenantId } = await w.tenant();
    await run(tenantId, v.format, v.csv(FIRST));
    await run(tenantId, v.format, v.csv(SECOND));
    const ids = (await remoderation().listOpen(tenantId)).map((item) => item.id);
    await expect(
      remoderation().bulkResolve(
        tenantId,
        [...ids, "00000000-0000-4000-8000-000000000000"],
        "keep_existing",
        lead,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await remoderation().listOpen(tenantId)).toHaveLength(4);
    const results = await remoderation().bulkResolve(tenantId, ids, "keep_existing", lead);
    expect(results.map((r) => r.resolution)).toEqual(Array(4).fill("keep_existing"));
    expect(await remoderation().listOpen(tenantId)).toEqual([]);
  });
});

function createHashHex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

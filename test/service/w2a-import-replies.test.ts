import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  createImportService,
  csvImportHashes,
  type CsvImportFormat,
} from "../../src/service/importers.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createReplyService } from "../../src/service/replies.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { reviewsAppPool } from "../support/db.ts";
import { agent, createWorld, lead, moderator, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const judgeme = "id,product_id,rating,body,review_date,curated,reply";
const okendo = "reviewId,productId,rating,body,status,dateCreated,reply";

let w: World;
let pool: Awaited<ReturnType<typeof reviewsAppPool>>;
let importer: ReturnType<typeof createImportService>;
let replies: ReturnType<typeof createReplyService>;
let reads: ReturnType<typeof createPublicReads>;
let core: ReturnType<typeof createReviewCore>;

beforeAll(async () => {
  w = await createWorld();
  pool = await reviewsAppPool(w.pool);
  const deps = { pool, clock: w.clock, keyring };
  core = createReviewCore(deps);
  importer = createImportService({ ...deps, core, resolveProductId: ({ productId }) => productId });
  replies = createReplyService(deps);
  reads = createPublicReads(pool);
});
afterAll(async () => {
  await pool.end();
  await w.close();
});

async function store() {
  return (
    await core.createTenant({ host: "shopify", shopKey: crypto.randomUUID() + ".example.org" })
  ).id;
}

function upload(
  tenantId: string,
  source: CsvImportFormat,
  lines: readonly string[],
  confirmPublicReplies?: boolean,
) {
  const csv = lines.join("\n");
  return importer.importCsvStream(tenantId, {
    source,
    chunks: [csv],
    ...csvImportHashes(source, csv),
    ...(confirmPublicReplies === undefined ? {} : { confirmPublicReplies }),
  });
}

/** The public replies on each published review of the product, by review ID. */
async function publicReplies(tenantId: string, productId: string) {
  const { reviews } = await reads.productPage(tenantId, productId, {});
  return Object.fromEntries(reviews.map((r) => [r.id, r.replies.map((reply) => reply.body)]));
}

async function onlyReply(tenantId: string, productId: string) {
  const { reviews } = await reads.productPage(tenantId, productId, {});
  const reviewId = reviews[0]!.id;
  const [reply] = await replies.listReplies(tenantId, reviewId);
  return { reviewId, replyId: reply!.id };
}

describe("confirmPublicReplies", () => {
  it("keeps native Judge.me replies private unless a person confirms them", async () => {
    const plain = await store();
    await upload(plain, "judgeme_csv", [judgeme, "j1,41,5,Warm,2026-03-01,ok,Thanks"]);
    expect(Object.values(await publicReplies(plain, "41"))).toEqual([[]]);

    const confirmed = await store();
    await upload(confirmed, "judgeme_csv", [judgeme, "j1,41,5,Warm,2026-03-01,ok,Thanks"], true);
    expect(Object.values(await publicReplies(confirmed, "41"))).toEqual([["Thanks"]]);
  });

  it("lets a private or email-only mark veto the confirmation", async () => {
    const id = await store();
    await upload(
      id,
      "okendo_csv",
      [
        okendo + ",replyIsPublic",
        "o1,51,5,Warm,approved,2026-03-01,Open,",
        "o2,52,5,Warm,approved,2026-03-01,Closed,false",
      ],
      true,
    );
    await upload(
      id,
      "okendo_csv",
      [okendo + ",reply_email_only", "o3,53,5,Warm,approved,2026-03-01,Mailed,true"],
      true,
    );
    expect(Object.values(await publicReplies(id, "51"))).toEqual([["Open"]]);
    expect(Object.values(await publicReplies(id, "52"))).toEqual([[]]);
    expect(Object.values(await publicReplies(id, "53"))).toEqual([[]]);
  });

  it("confirms through the whole-file Judge.me and Okendo calls too", async () => {
    const id = await store();
    await importer.importOkendoCsv(id, [okendo, "o1,61,5,Warm,approved,2026-03-01,Hi"].join("\n"), {
      confirmPublicReplies: true,
    });
    await importer.importJudgemeCsv(id, [judgeme, "j1,62,5,Warm,2026-03-01,ok,Yo"].join("\n"), {
      confirmPublicReplies: true,
    });
    expect(Object.values(await publicReplies(id, "61"))).toEqual([["Hi"]]);
    expect(Object.values(await publicReplies(id, "62"))).toEqual([["Yo"]]);
  });
});

describe("showReply on an imported reply", () => {
  it("lets only a lead publish it, and repeating changes nothing", async () => {
    const id = await store();
    await upload(id, "judgeme_csv", [judgeme, "j1,71,5,Warm,2026-03-01,ok,Thanks"]);
    const { reviewId, replyId } = await onlyReply(id, "71");

    await expect(replies.showReply(id, replyId, moderator)).rejects.toMatchObject({
      code: "actor_not_allowed",
    });
    expect(await publicReplies(id, "71")).toEqual({ [reviewId]: [] });

    await expect(replies.showReply(id, replyId, lead)).resolves.toMatchObject({
      shownOnSite: true,
    });
    await expect(replies.showReply(id, replyId, lead, { reviewId })).resolves.toMatchObject({
      shownOnSite: true,
    });
    expect(await publicReplies(id, "71")).toEqual({ [reviewId]: ["Thanks"] });
  });

  it("refuses a reply the old app kept to email", async () => {
    const id = await store();
    await upload(id, "okendo_csv", [
      okendo + ",reply_email_only",
      "o1,81,5,Warm,approved,2026-03-01,Mailed only,true",
    ]);
    const { reviewId, replyId } = await onlyReply(id, "81");
    await expect(replies.showReply(id, replyId, lead)).rejects.toMatchObject({
      code: "command_conflict",
      detail: { reason: "reply_email_only" },
    });
    expect(await publicReplies(id, "81")).toEqual({ [reviewId]: [] });
  });
});

describe("hideReply", () => {
  it("takes a reply off the site for any person, and repeating changes nothing", async () => {
    const id = await store();
    await upload(id, "judgeme_csv", [judgeme, "j1,91,5,Warm,2026-03-01,ok,Thanks"], true);
    const { reviewId, replyId } = await onlyReply(id, "91");
    expect(await publicReplies(id, "91")).toEqual({ [reviewId]: ["Thanks"] });

    await expect(replies.hideReply(id, replyId, moderator, { reviewId })).resolves.toMatchObject({
      id: replyId,
      shownOnSite: false,
    });
    await expect(replies.hideReply(id, replyId, moderator)).resolves.toMatchObject({
      shownOnSite: false,
    });
    expect(await publicReplies(id, "91")).toEqual({ [reviewId]: [] });

    await expect(replies.showReply(id, replyId, lead)).resolves.toMatchObject({
      shownOnSite: true,
    });
    expect(await publicReplies(id, "91")).toEqual({ [reviewId]: ["Thanks"] });
  });

  it("refuses an agent and a reply on another review", async () => {
    const id = await store();
    await upload(id, "judgeme_csv", [judgeme, "j1,95,5,Warm,2026-03-01,ok,Thanks"], true);
    const { reviewId, replyId } = await onlyReply(id, "95");
    await expect(replies.hideReply(id, replyId, agent)).rejects.toMatchObject({
      code: "actor_not_allowed",
    });
    await expect(
      replies.hideReply(id, replyId, lead, { reviewId: crypto.randomUUID() }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await publicReplies(id, "95")).toEqual({ [reviewId]: ["Thanks"] });
  });
});

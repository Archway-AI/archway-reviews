import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import type pg from "pg";
import type { Actor } from "../domain/actor.ts";
import type { Clock } from "../domain/deadline.ts";
import type { Keyring } from "../domain/keyring.ts";
import { withTenantTransaction } from "../store/db.ts";
import { saveProductNames } from "../store/product-names.ts";
import { insertSanitizedMedia } from "../store/requests.ts";
import { createHelpfulness } from "./helpfulness.ts";
import { createQaAndAiService } from "./qa-and-ai.ts";
import { createReplyService } from "./replies.ts";
import type { ReviewCore } from "./review-core.ts";

export const DEMO_STORE_NAME = "Northwind Goods";
const STORE_URL = "https://northwind-goods.example";
const DEMO_ACTOR: Extract<Actor, { kind: "person" }> = {
  kind: "person",
  id: "demo-seed",
  role: "lead",
};

const PRODUCTS = [
  {
    id: "nw-mug",
    name: "Stoneware Pour-Over Mug",
    handle: "stoneware-pour-over-mug",
    rgb: [176, 122, 84],
  },
  {
    id: "nw-blanket",
    name: "Wool Trail Blanket",
    handle: "wool-trail-blanket",
    rgb: [84, 112, 140],
  },
  {
    id: "nw-organizer",
    name: "Cedar Desk Organizer",
    handle: "cedar-desk-organizer",
    rgb: [140, 98, 60],
  },
] as const;

interface DemoReview {
  readonly key: string;
  readonly productId: string;
  readonly author: string;
  readonly rating: 3 | 4 | 5;
  readonly title: string;
  readonly body: string;
  readonly attributes?: readonly { key: string; label: string; value: string }[];
  readonly photo?: true;
  readonly reply?: string;
  readonly helpfulVotes: number;
}

const REVIEWS: readonly DemoReview[] = [
  {
    key: "mug-1",
    productId: "nw-mug",
    author: "Maya R.",
    rating: 5,
    title: "Keeps my coffee hot through a whole meeting",
    body: "The glaze feels lovely in the hand and the handle is big enough for two fingers. I use it every morning for pour-over and it has not chipped once in two months.",
    attributes: [{ key: "size", label: "Size", value: "Just right" }],
    photo: true,
    reply:
      "Thank you, Maya. We fire each mug in small batches, so it is great to hear it holds up to daily use.",
    helpfulVotes: 4,
  },
  {
    key: "mug-2",
    productId: "nw-mug",
    author: "Jordan T.",
    rating: 4,
    title: "Beautiful, a little heavy",
    body: "Gorgeous colour and it looks great on the shelf. It is heavier than my old mug, which I like for the feel, but my partner finds it a bit much when full.",
    attributes: [{ key: "size", label: "Size", value: "Runs large" }],
    helpfulVotes: 2,
  },
  {
    key: "mug-3",
    productId: "nw-mug",
    author: "Priya S.",
    rating: 3,
    title: "Nice mug, slow delivery",
    body: "The mug itself is well made. Mine arrived a week later than the estimate and the box was dented, although nothing inside was damaged.",
    reply:
      "Thanks for telling us, Priya. We are sorry the delivery ran late, and we have passed your note to our shipping team.",
    helpfulVotes: 1,
  },
  {
    key: "blanket-1",
    productId: "nw-blanket",
    author: "Liam K.",
    rating: 5,
    title: "Came camping with us and stayed on the sofa",
    body: "Warm without being scratchy, and it folds down small enough for a backpack. The stitching on the edges looks like it will last for years.",
    attributes: [{ key: "warmth", label: "Warmth", value: "Very warm" }],
    photo: true,
    helpfulVotes: 5,
  },
  {
    key: "blanket-2",
    productId: "nw-blanket",
    author: "Ana C.",
    rating: 4,
    title: "Soft after the first wash",
    body: "A little stiff at first, then it softened up after one wash on the wool cycle. The colour stayed true. I would like it in a larger size.",
    attributes: [{ key: "warmth", label: "Warmth", value: "Warm" }],
    reply: "Thanks, Ana. A larger throw is on our list for next season.",
    helpfulVotes: 3,
  },
  {
    key: "blanket-3",
    productId: "nw-blanket",
    author: "Sam D.",
    rating: 3,
    title: "Good blanket, wool smell at first",
    body: "Well made and warm. It had a strong wool smell for the first few days, which faded after airing it out on the balcony.",
    helpfulVotes: 1,
  },
  {
    key: "organizer-1",
    productId: "nw-organizer",
    author: "Noor H.",
    rating: 5,
    title: "Finally a tidy desk",
    body: "The cedar smells great and the compartments fit my pens, cables and a phone stand. It sits flat and does not slide around.",
    photo: true,
    helpfulVotes: 2,
  },
  {
    key: "organizer-2",
    productId: "nw-organizer",
    author: "Ben W.",
    rating: 4,
    title: "Solid build, could use a drawer",
    body: "Sturdy and nicely finished. A small drawer for paper clips would make it perfect, but it has already cleared most of the clutter from my desk.",
    helpfulVotes: 0,
  },
  {
    key: "organizer-3",
    productId: "nw-organizer",
    author: "Elif Y.",
    rating: 4,
    title: "Smells lovely, slightly narrow slots",
    body: "Good quality cedar and a clean finish. The pen slots are a little narrow for my thicker markers, but everything else fits well.",
    helpfulVotes: 1,
  },
];

const QUESTIONS = [
  {
    key: "q-mug-dishwasher",
    productId: "nw-mug",
    asker: "Chris B.",
    body: "Is the stoneware pour-over mug dishwasher safe?",
    merchantAnswer:
      "Yes, it is dishwasher and microwave safe. We suggest hand washing now and then to keep the glaze looking its best.",
    shopperAnswer: {
      reviewKey: "mug-1",
      body: "I run mine through the dishwasher every day and the glaze looks the same as new.",
    },
  },
  {
    key: "q-blanket-washing",
    productId: "nw-blanket",
    asker: "Dana P.",
    body: "How should I wash the wool trail blanket?",
    merchantAnswer:
      "Use the wool cycle with cold water and a gentle detergent, then lay it flat to dry. Please avoid the tumble dryer.",
    shopperAnswer: {
      reviewKey: "blanket-2",
      body: "I washed mine on the wool cycle and dried it flat. It came out soft and kept its shape.",
    },
  },
] as const;

export interface DemoSeedDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly keyring: Keyring;
  readonly core: ReviewCore;
  /** Where demo photos are written. Without it the demo has no photos. */
  readonly putMediaBlob?: (input: {
    tenantId: string;
    storageKey: string;
    mimeType: "image/png";
    bytes: Uint8Array;
  }) => Promise<void>;
}

const uuidFrom = (...parts: string[]) => {
  const h = createHash("sha256").update(parts.join(":")).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const pngChunk = (type: string, data: Buffer) => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
};

/** A plain vertical-gradient PNG in the product's colour, so the demo needs no bundled assets. */
export function demoPhotoPng(rgb: readonly number[], size = 400): Uint8Array {
  const raw = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++) {
    const row = y * (size * 3 + 1);
    const shade = 1 - (y / size) * 0.35;
    for (let x = 0; x < size; x++)
      for (let ch = 0; ch < 3; ch++) raw[row + 1 + x * 3 + ch] = Math.round(rgb[ch]! * shade);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", header),
      pngChunk("IDAT", deflateSync(raw)),
      pngChunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

/**
 * Seeds the Northwind Goods demo through the normal services, so every row passes the same
 * checks as a real one. Each step looks for its own earlier result first, so a repeat, or a
 * rerun after a crash, adds nothing.
 */
export async function seedDemoStore(deps: DemoSeedDeps, tenantId: string): Promise<void> {
  const { pool, clock, keyring, core } = deps;
  const replies = createReplyService({ pool, clock });
  const helpfulness = createHelpfulness({ pool, clock, keyring });
  const qa = createQaAndAiService({ pool, keyring, clock });
  const run = <T>(fn: Parameters<typeof withTenantTransaction<T>>[2]) =>
    withTenantTransaction(pool, tenantId, fn);

  await run((db) =>
    saveProductNames(
      db,
      tenantId,
      PRODUCTS.map((p) => ({
        productId: p.id,
        name: p.name,
        namedAt: clock.now(),
        productUrl: `${STORE_URL}/products/${p.handle}`,
      })),
    ),
  );

  const reviewIds = new Map<string, string>();
  for (const [index, review] of REVIEWS.entries()) {
    const customerId = `demo-${review.key}`;
    const found = await run(
      async (db) =>
        (
          await db.query<{ id: string; state: string }>(
            "select id, state from review where tenant_id = $1 and author_customer_id = $2 and state <> 'erased'",
            [tenantId, customerId],
          )
        ).rows[0],
    );
    let reviewId = found?.id;
    let state = found?.state;
    if (!reviewId) {
      const submitted = await core.submitReview(tenantId, {
        subject: { kind: "product", productId: review.productId },
        content: { title: review.title, body: review.body, rating: review.rating },
        author: { customerId, displayName: review.author },
        order: { orderId: `demo-order-${1001 + index}`, lineItemId: `demo-line-${1001 + index}` },
        source: "api",
        collectionMethod: "post_fulfillment",
        verification: { status: "verified_buyer", method: "order_match", verifiedAt: clock.now() },
      });
      reviewId = submitted.reviewId;
      state = submitted.state;
    }
    if (state !== "published") {
      await core.decide(
        tenantId,
        reviewId,
        { action: "publish", revision: 1 },
        DEMO_ACTOR,
        uuidFrom("demo-publish", tenantId, review.key),
      );
    }
    reviewIds.set(review.key, reviewId);

    if (review.attributes) {
      await qa.setReviewAttributes(
        tenantId,
        reviewId,
        review.attributes.map((a) => ({
          attributeKey: a.key,
          attributeLabel: a.label,
          valueText: a.value,
        })),
      );
    }
    if (review.reply && (await replies.listReplies(tenantId, reviewId)).length === 0) {
      await replies.postReply(
        tenantId,
        reviewId,
        {
          body: review.reply,
          shownOnSite: true,
          emailed: false,
          replyId: uuidFrom("demo-reply", tenantId, review.key),
        },
        DEMO_ACTOR,
      );
    }
    for (let voter = 0; voter < review.helpfulVotes; voter++) {
      await helpfulness.vote(
        tenantId,
        reviewId,
        { ip: `198.51.100.${10 + voter}`, userAgent: "archway-demo-seed" },
        "yes",
      );
    }
    if (review.photo && deps.putMediaBlob) {
      const product = PRODUCTS.find((p) => p.id === review.productId)!;
      const bytes = demoPhotoPng(product.rgb);
      const storageKey = `media/${tenantId}/demo-${review.key}.png`;
      const attached = await run(async (db) => {
        const { rows } = await db.query(
          "select 1 from review_media where tenant_id = $1 and review_id = $2",
          [tenantId, reviewId],
        );
        return rows.length > 0;
      });
      if (!attached) {
        await deps.putMediaBlob({ tenantId, storageKey, mimeType: "image/png", bytes });
        await run((db) =>
          insertSanitizedMedia(db, {
            tenantId,
            reviewId: reviewId!,
            status: "published",
            storageKey,
            mimeType: "image/png",
            byteLength: bytes.length,
            sha256: createHash("sha256").update(bytes).digest("hex"),
            width: 400,
            height: 400,
            now: clock.now(),
          }),
        );
      }
    }
  }

  for (const q of QUESTIONS) {
    const question = await qa.submitQuestion(tenantId, {
      productId: q.productId,
      authorDisplayName: q.asker,
      body: q.body,
      submissionId: uuidFrom("demo-question", tenantId, q.key),
    });
    await qa.moderateQuestion(tenantId, question.id, "published", DEMO_ACTOR);
    const existing = await qa.listPublishedQa(tenantId, q.productId);
    const thread = existing.find((item: { id: string }) => item.id === question.id) as
      { answers?: readonly { authorKind: string }[] } | undefined;
    const has = (kind: string) => thread?.answers?.some((a) => a.authorKind === kind) ?? false;
    if (!has("merchant")) {
      await qa.answerQuestion(
        tenantId,
        question.id,
        { authorKind: "merchant", authorDisplayName: DEMO_STORE_NAME, body: q.merchantAnswer },
        DEMO_ACTOR,
      );
    }
    if (!has("verified_buyer")) {
      const buyerReview = REVIEWS.find((r) => r.key === q.shopperAnswer.reviewKey)!;
      await qa.answerQuestion(
        tenantId,
        question.id,
        {
          authorKind: "verified_buyer",
          authorDisplayName: buyerReview.author,
          body: q.shopperAnswer.body,
        },
        { kind: "person", id: `demo-${buyerReview.key}`, role: "verified_buyer" },
      );
    }
  }

  for (const product of PRODUCTS) {
    const mine = REVIEWS.filter((r) => r.productId === product.id);
    const critical = mine.filter((r) => r.rating <= 3).length;
    await qa.generateProductSummary(
      tenantId,
      product.id,
      async () => ({
        summaryText: `Buyers describe the ${product.name} as well made and pleasant to use every day. The most common caveats are small, such as weight, a first-wash break-in or delivery timing.`,
        positiveThemes: ["Quality materials", "Comfortable daily use", "Attractive finish"],
        criticalThemes: critical > 0 ? ["Delivery delays", "Needs a short break-in period"] : [],
        modelId: "archway-demo-seed",
      }),
      { kind: "system" },
    );
  }
}

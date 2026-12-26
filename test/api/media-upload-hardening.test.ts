import { CaptureMailProvider } from "@archwayai/sender-port";
import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { afterAll, assert, beforeAll, describe, expect, it } from "vitest";
import { createCollectionHandler } from "../../src/api/collection.ts";
import { ReviewError } from "../../src/domain/errors.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp, createNodeReviewsServer } from "../../src/runtime/server.ts";
import { bulkDecide } from "../../src/service/bulk-moderation.ts";
import { createCollectionService, type CollectionService } from "../../src/service/collection.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, type World } from "../support/world.ts";

function minimalJpeg(): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x0a, 0x00, 0x0a, 0x01, 0x01, 0x11, 0x00, 0xff,
    0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xab, 0xff, 0xd9,
  ]);
}

function minimalMp4(): Uint8Array {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32BE(20, 0);
  bytes.write("ftypisom", 4, "latin1");
  bytes.writeUInt32BE(0x200, 12);
  bytes.write("isom", 16, "latin1");
  bytes.writeUInt32BE(12, 20);
  bytes.write("free", 24, "latin1");
  return new Uint8Array(bytes);
}

/** A body that counts how many chunks the server pulled. */
function countingBody(chunks: readonly Uint8Array[]) {
  const state = { pulls: 0 };
  let index = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        state.pulls++;
        const next = chunks[index++];
        if (next) controller.enqueue(next);
        else controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  return { state, stream };
}

describe("media upload pipeline hardening", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function setup(
    shop: string,
    handlerOptions: Partial<Parameters<typeof createCollectionHandler>[0]> = {},
    serviceOptions: Partial<Parameters<typeof createCollectionService>[0]> = {},
    withReceipt = false,
    host: "shopify" | "commerce" = "shopify",
  ) {
    const { id: tenantId } = await w.core.createTenant({ host, shopKey: shop });
    const plan = await w.core.planProfile(tenantId, {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      requestPolicy: { enabled: true, senderName: "Shop", postalAddress: "1 Main St" },
    });
    await w.core.applyProfile(tenantId, plan.desired, plan, lead);
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: new CaptureMailProvider(),
      senderHmacSecret: "sender-secret-collect-32bytes!!!",
      appBaseUrl: "https://reviews.example.com",
    });
    const collection = createCollectionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      ...serviceOptions,
    });
    const handler = createCollectionHandler({ collection, requests, ...handlerOptions });
    const orderId = `ord-${shop}`;
    await requests.recordOrderCreated(tenantId, {
      orderId,
      customerId: `cust-${shop}`,
      email: `${shop}@example.com`,
      displayName: "Pat",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-h", productId: "prod-h", title: "Book", imageUrl: null }],
    });
    await requests.handleFulfillmentDelivered(tenantId, orderId);
    const token = requests.mintLinkForOrder(tenantId, orderId)!;
    const created = await handler(
      new Request(`https://reviews.example.com/v1/collect/${token}/submit`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(withReceipt ? { "idempotency-key": randomUUID() } : {}),
        },
        body: JSON.stringify({ productId: "prod-h", rating: 5, body: "A sturdy, beautiful book." }),
      }),
    );
    const { reviewId } = (await created.json()) as { reviewId: string };
    const upload = (
      body: ReadableStream<Uint8Array>,
      contentType = "image/jpeg",
      id = reviewId,
      ip = "198.51.100.1",
    ) =>
      new Request(`https://reviews.example.com/v1/collect/${token}/reviews/${id}/media`, {
        method: "POST",
        headers: { "content-type": contentType, "x-forwarded-for": ip },
        body,
        duplex: "half",
      } as RequestInit);
    const publish = () =>
      w.pool.query(
        "update review set state = 'published', published_revision = current_revision, published_rating = 5 where tenant_id = $1 and id = $2",
        [tenantId, reviewId],
      );
    const unpublish = () =>
      w.pool.query("update review set state = 'unpublished' where tenant_id = $1 and id = $2", [
        tenantId,
        reviewId,
      ]);
    return { tenantId, token, reviewId, handler, collection, upload, publish, unpublish };
  }

  async function returningBuyer(
    shop: string,
    options: Parameters<typeof setup>[2] = {},
    host: "shopify" | "commerce" = "shopify",
  ) {
    const fixture = await setup(shop, {}, options, true, host);
    const { token, reviewId, handler } = fixture;
    const formUrl = `https://reviews.example.com/v1/collect/${token}`;
    const reopen = async () => {
      const html = await (
        await handler(new Request(formUrl, { headers: { accept: "text/html" } }))
      ).text();
      expect(html).not.toContain(reviewId);
      return /data-media-binding="([A-Za-z0-9_-]{43})"/.exec(html)?.[1];
    };
    const attach = (binding: string, query = "productId=prod-h") => {
      const { stream, state } = countingBody([minimalJpeg()]);
      const response = handler(
        new Request(`${formUrl}/media?${query}`, {
          method: "POST",
          body: stream,
          duplex: "half",
          headers: { "content-type": "image/jpeg", "x-review-binding": binding },
        } as RequestInit),
      );
      return { state, response };
    };
    return { ...fixture, reopen, attach };
  }

  for (const host of ["shopify", "commerce"] as const) {
    it(`keeps a single pending file when the initial ${host} upload finishes after a later retry`, async () => {
      const paused = deferred(),
        resume = deferred();
      const stored: string[] = [],
        discarded: string[] = [];
      const { tenantId, reviewId, handler, upload, attach, reopen } = await returningBuyer(
        `retry-${host}`,
        {
          async putMediaBlob({ storageKey }) {
            stored.push(storageKey);
            if (stored.length === 1) {
              paused.resolve();
              await resume.promise;
            }
          },
          async deleteMediaBlob(key) {
            discarded.push(key);
          },
        },
        host,
      );
      const first = handler(upload(countingBody([minimalJpeg()]).stream));
      await paused.promise;
      try {
        const binding = await reopen();
        assert(binding);
        expect((await attach(binding).response).status).toBe(201);
      } finally {
        resume.resolve();
      }
      expect((await first).status).toBe(201);
      const media = await w.pool.query(
        "select status,storage_key from review_media where tenant_id=$1 and review_id=$2",
        [tenantId, reviewId],
      );
      expect(media.rows).toEqual([{ status: "pending", storage_key: stored[1] }]);
      expect(discarded).toEqual([stored[0]]);
    });

    it(`deduplicates an earlier ${host} submission file and requires its separate approval`, async () => {
      const { tenantId, reviewId, handler, upload, attach, reopen } = await returningBuyer(
        `earlier-${host}`,
        {},
        host,
      );
      expect((await handler(upload(countingBody([minimalJpeg()]).stream))).status).toBe(201);
      const binding = await reopen();
      assert(binding);
      expect((await attach(binding).response).status).toBe(201);
      await w.core.decide(
        tenantId,
        reviewId,
        { action: "publish", revision: 1 },
        lead,
        randomUUID(),
      );
      const after = await w.core.moderationItem(tenantId, reviewId);
      expect(after.review.media).toMatchObject([{ status: "pending" }]);
    });

    for (const mode of ["single", "bulk", "recovery"]) {
      it(`keeps later media pending when a stale ${host} ${mode} decision arrives`, async () => {
        const { tenantId, reviewId, attach, reopen } = await returningBuyer(
          `late-${host}-${mode}`,
          {},
          host,
        );
        const before = await w.core.moderationItem(tenantId, reviewId);
        expect(before.review.media ?? []).toHaveLength(0);
        const revision = before.review.pending.n;
        const binding = await reopen();
        assert(binding);
        expect((await attach(binding).response).status).toBe(201);
        if (mode === "single")
          await w.core.decide(
            tenantId,
            reviewId,
            { action: "publish", revision },
            lead,
            randomUUID(),
          );
        else {
          const result = await bulkDecide(
            w.core,
            tenantId,
            {
              action: "publish",
              commandId: randomUUID(),
              items: [{ reviewId, expectedRevision: revision }],
              ...(mode === "recovery" ? { requireNoPendingMedia: true } : {}),
            },
            lead,
          );
          if (mode === "recovery")
            expect(result.failed).toMatchObject([{ reviewId, code: "pending_media" }]);
          else expect(result.succeeded).toHaveLength(1);
        }
        const after = await w.core.moderationItem(tenantId, reviewId);
        expect(after.review.media).toMatchObject([{ status: "pending" }]);
        if (mode !== "recovery") {
          const mediaId = after.review.media![0]!.id;
          const approved = await w.core.moderateMedia(
            tenantId,
            reviewId,
            mediaId,
            { action: "restore" },
            lead,
          );
          expect(approved.status).toBe("published");
        }
      });
    }
  }

  it.each(["shopify", "commerce"] as const)(
    "reopens a signed %s review and attaches one pending file across concurrent retries without revising it",
    async (host) => {
      const app = await reviewsAppPool(w.pool);
      const stored: string[] = [];
      const discarded: string[] = [];
      const both = deferred();
      try {
        const counter = createQueryCounter(app);
        const { tenantId, reviewId, publish, reopen, attach, collection, token } =
          await returningBuyer(
            "mh-reopen-" + host,
            {
              pool: counter.pool,
              async putMediaBlob({ storageKey }) {
                stored.push(storageKey);
                if (stored.length === 2) both.resolve();
                await both.promise;
              },
              async deleteMediaBlob(key) {
                discarded.push(key);
              },
            },
            host,
          );
        await publish();
        const binding = await reopen();
        assert(binding);
        const snapshot = async () =>
          (
            await w.pool.query(
              `select r.state, r.current_revision, r.published_revision, r.incentive, v.rating, v.body,
            (select count(*) from collection_command c where c.review_id=r.id) as receipts
         from review r join review_revision v on v.review_id=r.id where r.tenant_id=$1 and r.id=$2`,
              [tenantId, reviewId],
            )
          ).rows;
        const before = await snapshot();
        expect(before).toMatchObject([
          { state: "published", current_revision: 1, rating: 5, receipts: "1" },
        ]);
        const responses = await Promise.all([attach(binding).response, attach(binding).response]);
        responses.push(await attach(binding).response);
        for (const response of responses) {
          expect(response.status).toBe(201);
          expect(await response.json()).toEqual({ attached: true });
        }
        expect(stored).toHaveLength(2);
        expect(discarded).toHaveLength(1);
        expect(await snapshot()).toEqual(before);
        const { rows } = await w.pool.query(
          "select status, storage_key from review_media where tenant_id=$1 and review_id=$2",
          [tenantId, reviewId],
        );
        expect(rows).toEqual([
          { status: "pending", storage_key: stored.find((key) => !discarded.includes(key)) },
        ]);
        expect((await w.core.moderationQueue(tenantId)).map((item) => item.review.id)).toContain(
          reviewId,
        );
        const target = { productId: "prod-h", binding };
        const check = () => collection.preflightMediaUpload(token, target, "image");
        counter.reset();
        expect(await check()).toEqual({ tenantId });
        const calls = counter.statements.length;
        expect(calls).toBeGreaterThan(0);
        expect(calls).toBeLessThanOrEqual(10);
        if (process.env.REVIEWS_LATE_MEDIA_BENCH === "1") {
          const samples: number[] = [];
          const cpu = process.cpuUsage();
          for (let n = 0; n < 100; n++) {
            counter.reset();
            const start = performance.now();
            const result = await check();
            samples.push(performance.now() - start);
            expect(result).toEqual({ tenantId });
            expect(counter.statements.length).toBe(calls);
          }
          const { user, system } = process.cpuUsage(cpu);
          const sorted = samples.toSorted((a, b) => a - b);
          console.info(
            JSON.stringify({
              host,
              operation: "laterMediaPreflight",
              calls,
              samples,
              p50Ms: sorted[49],
              p95Ms: sorted[94],
              p99Ms: sorted[98],
              checksPerSecond: 100000 / samples.reduce((sum, n) => sum + n, 0),
              nodeCpuMs: (user + system) / 1000,
              rssBytes: process.memoryUsage().rss,
            }),
          );
        }
      } finally {
        both.resolve();
        await app.end();
      }
    },
  );

  it("refuses another store, product, changed revision and withdrawn review before reading later files", async () => {
    const first = await returningBuyer("mh-original");
    const other = await returningBuyer("mh-other");
    const binding = await first.reopen();
    assert(binding);
    const refused = async (attempt: ReturnType<typeof first.attach>, status: number) => {
      expect((await attempt.response).status).toBe(status);
      expect(attempt.state.pulls).toBe(0);
    };
    await refused(other.attach(binding), 404);
    await refused(first.attach(binding, "productId=other"), 404);
    await refused(first.attach(binding, "productId=prod-h&reviewId=" + first.reviewId), 400);
    await refused(first.attach(binding, "productId=prod-h&productId=prod-h"), 400);
    await first.collection.submitByToken(
      first.token,
      { productId: "prod-h", rating: 1, body: "I changed my mind." },
      randomUUID(),
    );
    await refused(first.attach(binding), 404);
    const updated = await first.reopen();
    assert(updated && updated !== binding);
    await first.unpublish();
    expect(await first.reopen()).toBeUndefined();
    await refused(first.attach(updated), 404);
  });

  it("does not grant a later upload on a link without its own receipt or after line replacement", async () => {
    const original = await setup("mh-noreceipt");
    expect(
      (await original.collection.loadFormByToken(original.token, true)).items[0]?.mediaBinding,
    ).toBeUndefined();
    const { tenantId, reopen, attach } = await returningBuyer("mh-replaced");
    const binding = await reopen();
    assert(binding);
    await w.pool.query(
      `update review_request_order set items=jsonb_set(items,'{0,lineItemId}','"another-line"') where tenant_id=$1`,
      [tenantId],
    );
    expect(await reopen()).toBeUndefined();
    const stale = attach(binding);
    expect((await stale.response).status).toBe(404);
    expect(stale.state.pulls).toBe(0);
  });

  it("discards the new blob when a reopened invitation expires during storage", async () => {
    const stored: string[] = [],
      discarded: string[] = [];
    const { reviewId, reopen, attach } = await returningBuyer("mh-expiring", {
      async putMediaBlob({ storageKey }) {
        stored.push(storageKey);
        w.clock.advance(61 * 86_400_000);
      },
      async deleteMediaBlob(key) {
        discarded.push(key);
      },
    });
    const binding = await reopen();
    assert(binding);
    expect((await attach(binding).response).status).toBe(410);
    expect(stored).toHaveLength(1);
    expect(discarded).toEqual(stored);
    expect(
      (await w.pool.query("select 1 from review_media where review_id=$1", [reviewId])).rowCount,
    ).toBe(0);
    const stale = attach(binding);
    expect((await stale.response).status).toBe(410);
    expect(stale.state.pulls).toBe(0);
  });

  it("rejects a non-UUID reviewId without reading the body", async () => {
    const { handler, upload } = await setup("mh-baduuid");
    const { state, stream } = countingBody([minimalJpeg()]);
    const response = await handler(upload(stream, "image/jpeg", "not-a-uuid"));
    expect(response.status).toBe(400);
    expect(state.pulls).toBe(0);
  });

  it("rejects a review that does not belong to the link's order without reading the body", async () => {
    const { handler, upload } = await setup("mh-foreign");
    const { state, stream } = countingBody([minimalJpeg()]);
    const response = await handler(
      upload(stream, "image/jpeg", "123e4567-e89b-42d3-a456-426614174000"),
    );
    expect(response.status).toBe(404);
    expect(state.pulls).toBe(0);
  });

  it("stores a photo for a published review as pending media and queues the review", async () => {
    const { tenantId, reviewId, handler, upload, publish } = await setup("mh-published");
    await publish();
    const response = await handler(upload(countingBody([minimalJpeg()]).stream));
    expect(response.status).toBe(201);
    const { rows } = await w.pool.query<{ status: string }>(
      "select status from review_media where tenant_id = $1 and review_id = $2",
      [tenantId, reviewId],
    );
    expect(rows).toEqual([{ status: "pending" }]);
    const queue = await w.core.moderationQueue(tenantId);
    expect(queue.map((item) => item.review.id)).toContain(reviewId);
  });

  it("rejects an unpublished review without reading the body", async () => {
    const { handler, upload, unpublish } = await setup("mh-unpublished");
    await unpublish();
    const { state, stream } = countingBody([minimalJpeg()]);
    const response = await handler(upload(stream));
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
    expect(state.pulls).toBe(0);
  });

  it("rejects an over-quota image upload without reading the body", async () => {
    const { tenantId, reviewId, handler, upload } = await setup("mh-quota");
    for (let i = 0; i < 5; i++) {
      await w.pool.query(
        `insert into review_media (tenant_id, review_id, kind, storage_key, status)
         values ($1, $2, 'image', $3, 'pending')`,
        [tenantId, reviewId, `media/${tenantId}/q${i}.jpg`],
      );
    }
    const { state, stream } = countingBody([minimalJpeg()]);
    const response = await handler(upload(stream));
    expect(response.status).toBe(400);
    expect(state.pulls).toBe(0);
  });

  it("rate-limits uploads per IP and per link before touching the body", async () => {
    const { handler, upload } = await setup("mh-rate", {
      mediaUploadPerIpPerMinute: 2,
      mediaUploadPerLinkPerMinute: 3,
    });
    const send = async (ip: string) => {
      const { state, stream } = countingBody([minimalJpeg()]);
      const response = await handler(upload(stream, "image/jpeg", undefined, ip));
      return {
        status: response.status,
        pulls: state.pulls,
        retry: response.headers.get("retry-after"),
      };
    };
    expect((await send("198.51.100.7")).status).toBe(201);
    expect((await send("198.51.100.7")).status).toBeLessThan(500);
    const ipLimited = await send("198.51.100.7");
    expect(ipLimited.status).toBe(429);
    expect(ipLimited.pulls).toBe(0);
    expect(ipLimited.retry).not.toBeNull();
    expect((await send("198.51.100.8")).status).toBeLessThan(500);
    const linkLimited = await send("198.51.100.9");
    expect(linkLimited.status).toBe(429);
    expect(linkLimited.pulls).toBe(0);
  });

  it("sniffs a many-chunk body through a bounded header and stops early for a video", async () => {
    const { handler, upload } = await setup("mh-sniff", { canUploadVideo: async () => false });
    const mp4 = minimalMp4();
    const oneByteChunks = Array.from(mp4, (byte) => new Uint8Array([byte]));
    const video = countingBody([
      ...oneByteChunks,
      ...Array.from({ length: 5000 }, () => new Uint8Array(1)),
    ]);
    const refused = await handler(upload(video.stream, "application/octet-stream"));
    expect(refused.status).toBe(402);
    expect(video.state.pulls).toBeLessThanOrEqual(mp4.byteLength + 2);

    const noise = countingBody(Array.from({ length: 6000 }, () => new Uint8Array([0x41])));
    const unknown = await handler(upload(noise.stream, "application/octet-stream"));
    expect(unknown.status).toBe(415);
    expect(noise.state.pulls).toBeGreaterThanOrEqual(6000);
  });

  it("holds no connection or row lock during putMediaBlob, and deletes the blob when the insert is refused", async () => {
    const stored: string[] = [];
    const deleted: string[] = [];
    let held: { busy: number; lockable: boolean } | undefined;
    const hooks: {
      onPut?: () => Promise<unknown>;
      target?: { tenantId: string; reviewId: string };
    } = {};
    const { tenantId, reviewId, token, collection, unpublish } = await setup(
      "mh-orphan",
      {},
      {
        putMediaBlob: async (input) => {
          const client = await w.pool.connect();
          try {
            await client.query("begin");
            const lockable = await client
              .query("select id from review where tenant_id = $1 and id = $2 for update nowait", [
                hooks.target?.tenantId,
                hooks.target?.reviewId,
              ])
              .then(
                () => true,
                () => false,
              );
            await client.query("rollback");
            held = { busy: w.pool.totalCount - w.pool.idleCount - 1, lockable };
          } finally {
            client.release();
          }
          stored.push(input.storageKey);
          await hooks.onPut?.();
        },
        deleteMediaBlob: async (key) => {
          deleted.push(key);
        },
      },
    );
    hooks.target = { tenantId, reviewId };
    hooks.onPut = unpublish;

    await expect(collection.uploadMediaByToken(token, reviewId, minimalJpeg())).rejects.toThrow();
    expect(held).toEqual({ busy: 0, lockable: true });
    expect(stored).toHaveLength(1);
    expect(deleted).toEqual(stored);
    const rows = await w.pool.query("select 1 from review_media where review_id = $1", [reviewId]);
    expect(rows.rowCount).toBe(0);
  });

  it("queues the orphan blob for durable deletion when the immediate delete fails", async () => {
    const keys: string[] = [];
    const hooks: { onPut?: () => Promise<unknown> } = {};
    const { tenantId, reviewId, token, collection, unpublish } = await setup(
      "mh-outbox",
      {},
      {
        putMediaBlob: async (input) => {
          keys.push(input.storageKey);
          await hooks.onPut?.();
        },
        deleteMediaBlob: async () => {
          throw new Error("storage down");
        },
      },
    );
    hooks.onPut = unpublish;
    await expect(collection.uploadMediaByToken(token, reviewId, minimalJpeg())).rejects.toThrow();
    const outbox = await w.pool.query<{ storage_key: string }>(
      "select storage_key from media_deletion_outbox where tenant_id = $1",
      [tenantId],
    );
    expect(outbox.rows.map((r) => r.storage_key)).toEqual(keys);
  });
});

const secret = () => randomBytes(32).toString("base64");

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function until(condition: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("Node HTTP media upload", () => {
  const config = parseRuntimeConfig({
    DATABASE_URL: "postgresql://localhost/reviews",
    APP_BASE_URL: "https://reviews.example.org",
    KEYRING_JSON: JSON.stringify({ primary: secret() }),
    KEYRING_PRIMARY_KEY_ID: "primary",
    CHECKOUT_SIGNING_SECRET: secret(),
    SENDER_HMAC_SECRET: secret(),
  });

  async function serve(collection: Partial<CollectionService>) {
    const w = await createWorld();
    const deps = composeReviewsApp(w.pool, config, w.clock);
    const http = createNodeReviewsServer({
      ...deps,
      collection: { ...deps.collection, ...collection },
      port: 0,
      host: "127.0.0.1",
    });
    const requests: IncomingMessage[] = [];
    const flushed: { didRead: boolean; ended: boolean }[] = [];
    http.server.prependListener("request", (req, res) => {
      requests.push(req);
      const flushHeaders = res.flushHeaders.bind(res);
      res.flushHeaders = () => {
        flushed.push({ didRead: req.readableDidRead, ended: req.readableEnded });
        flushHeaders();
      };
    });
    const { port } = await http.start();
    const upload = (body: Uint8Array) =>
      fetch(`http://127.0.0.1:${port}/v1/collect/token/reviews/${randomUUID()}/media`, {
        method: "POST",
        headers: { "content-type": "image/jpeg" },
        body,
      });
    return {
      requests,
      flushed,
      upload,
      close: async () => {
        http.server.closeAllConnections();
        await http.close();
        await w.close();
      },
    };
  }

  it("reads no upload bytes while preflight is pending or when it refuses", async () => {
    const called = deferred();
    const decision = deferred();
    const body = randomBytes(4096);
    const server = await serve({
      preflightMediaUpload: async () => {
        called.resolve();
        await decision.promise;
        return { tenantId: randomUUID() };
      },
    });
    try {
      const response = server.upload(body);
      await called.promise;
      const [req] = server.requests;
      assert(req);
      await until(() => req.readableDidRead || req.readableLength >= body.length);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect({ didRead: req.readableDidRead, ended: req.readableEnded }).toEqual({
        didRead: false,
        ended: false,
      });
      decision.reject(new ReviewError("not_found"));
      expect((await response).status).toBe(404);
      expect(server.flushed).toEqual([{ didRead: false, ended: false }]);
    } finally {
      decision.reject(new ReviewError("not_found"));
      await server.close();
    }
  });

  it("streams every upload byte once preflight passes", async () => {
    const body = randomBytes(256 * 1024);
    const received: Uint8Array[] = [];
    const server = await serve({
      preflightMediaUpload: async () => ({ tenantId: randomUUID() }),
      uploadMediaByToken: async (_token, _reviewId, bytes) => {
        received.push(bytes);
        return {} as Awaited<ReturnType<CollectionService["uploadMediaByToken"]>>;
      },
    });
    try {
      expect((await server.upload(body)).status).toBe(201);
      expect(received.map((bytes) => Buffer.from(bytes).equals(body))).toEqual([true]);
    } finally {
      await server.close();
    }
  });
});

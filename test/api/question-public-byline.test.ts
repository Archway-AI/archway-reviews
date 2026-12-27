import { afterAll, beforeAll, expect, it } from "vitest";
import { createAdminQaAndAiHandler, createPublicQaAndAiHandler } from "../../src/api/qa-and-ai.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { isUuid } from "../../src/domain/uuid.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, MINUTE, moderator, type World } from "../support/world.ts";

let world: World;
let pool: Awaited<ReturnType<typeof reviewsAppPool>>;
beforeAll(async () => {
  world = await createWorld();
  pool = await reviewsAppPool(world.pool);
});
afterAll(async () => {
  await pool.end();
  await world.close();
});

const base = "https://reviews.example/v1";
const productUrl = (key: string) => `${base}/public/${key}/products/mug`;
const post = (url: string, input: unknown) =>
  new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });

it.each(["shopify", "commerce"] as const)(
  "shows only moderated %s bylines and keeps email-linked questions private across stores",
  async (host) => {
    const { clock } = world;
    const qaAndAi = createQaAndAiService({
      pool,
      clock,
      keyring: derivedKeyring(
        { "private-test-key": new Uint8Array(32).fill(7) },
        "private-test-key",
      ),
    });
    const handle = createPublicQaAndAiHandler({ pool, clock, qaAndAi });
    const store = await world.core.createTenant({ host, shopKey: `byline-${host}.example` });
    const other = await world.core.createTenant({ host, shopKey: `other-${host}.example` });
    const list = async (key: string) => {
      const response = await handle(new Request(`${productUrl(key)}/qa`));
      expect(response.status).toBe(200);
      return response.json();
    };
    const moderate = async (tenantId: string, id: string, state: "published" | "hidden") => {
      const admin = createAdminQaAndAiHandler({
        qaAndAi,
        authenticate: async () => ({ tenantId, actor: moderator }),
      });
      return admin(post(`${base}/admin/qa/questions/${id}/moderate`, { state }));
    };
    const anonymous = {
      body: "Is the mug dishwasher safe?",
      email: "private-asker@example.org",
      submissionId: "f7cd6547-a6d9-49ca-b2ca-a06354dfcd89",
    };
    const named = { body: "How tall is the mug?", authorDisplayName: "Avery" };
    const submit = async (key: string, input: typeof anonymous | typeof named) => {
      const response = await handle(post(`${productUrl(key)}/questions`, input));
      expect(response.status).toBe(201);
      const receipt = (await response.json()) as { id: string };
      expect(receipt).toEqual({
        id: expect.any(String),
        productId: "mug",
        body: input.body,
        authorDisplayName: "authorDisplayName" in input ? input.authorDisplayName : null,
        state: "pending",
        submittedAt: clock.now().toISOString(),
        publishedAt: null,
      });
      expect(isUuid(receipt.id)).toBe(true);
      expect(receipt.id).not.toBe(anonymous.submissionId);
      return receipt;
    };
    const pending = await submit(store.publicKey, anonymous);
    expect(await submit(store.publicKey, anonymous)).toEqual(pending);
    expect(await list(store.publicKey)).toEqual([]);
    expect((await moderate(other.id, pending.id, "published")).status).toBe(404);
    expect(await list(store.publicKey)).toEqual([]);

    const published = (receipt: { id: string }) => ({
      ...receipt,
      state: "published",
      publishedAt: clock.now().toISOString(),
      answers: [],
    });
    expect((await moderate(store.id, pending.id, "published")).status).toBe(200);
    const publicQuestion = published(pending);
    expect(await list(store.publicKey)).toEqual([publicQuestion]);
    expect(await list(other.publicKey)).toEqual([]);

    clock.advance(MINUTE);
    const second = await submit(store.publicKey, named);
    expect(await list(store.publicKey)).toEqual([publicQuestion]);
    expect((await moderate(store.id, second.id, "published")).status).toBe(200);
    const publicNamed = published(second);
    expect(await list(store.publicKey)).toEqual([publicNamed, publicQuestion]);
    expect((await moderate(store.id, pending.id, "hidden")).status).toBe(200);
    const retry = await handle(post(`${productUrl(store.publicKey)}/questions`, anonymous));
    expect(retry.status).toBe(201);
    expect(await retry.json()).toEqual(pending);
    expect(await list(store.publicKey)).toEqual([publicNamed]);

    const separate = await submit(other.publicKey, anonymous);
    expect(separate.id).not.toBe(pending.id);
    expect((await moderate(other.id, separate.id, "published")).status).toBe(200);
    expect(await qaAndAi.eraseQaForEmail(store.id, anonymous.email)).toBe(1);
    expect(await qaAndAi.eraseQaForEmail(store.id, anonymous.email)).toBe(0);
    expect((await handle(post(`${productUrl(store.publicKey)}/questions`, anonymous))).status).toBe(
      409,
    );
    expect(await list(store.publicKey)).toEqual([publicNamed]);
    expect(await list(other.publicKey)).toEqual([published(separate)]);
    expect(await qaAndAi.eraseQaForEmail(other.id, anonymous.email)).toBe(1);
    expect(await list(other.publicKey)).toEqual([]);
  },
);

// R5 group D: a shop that ends mid-drain gets no sibling rating-sync fan-out, an uninstalled or
// redacting shop gets no store rating summary write, and a shop that began redaction is refused
// at the Customer Accounts endpoint like an uninstalled one.
import { createHmac } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCustomerAccountReviewsHandler } from "../../src/api/customer-account.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import { createRatingSyncService } from "../../src/service/rating-sync.ts";
import { createWorld, lead, MINUTE, reviewInput, type World } from "../support/world.ts";

const ENDINGS = {
  uninstalled: "update tenant set uninstalled_at = now() where id = $1",
  redacting: "update tenant set uninstalled_at = now(), redact_requested_at = now() where id = $1",
} as const;

describe("R5 D defense-in-depth advisories", () => {
  let w: World;
  let seq = 0;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  describe("rating sync fan-out", () => {
    async function publish(tenantId: string, productId: string, stars: number) {
      seq += 1;
      w.clock.advance(MINUTE);
      const { reviewId } = await w.core.submitReview(
        tenantId,
        reviewInput({
          subject: { kind: "product", productId },
          content: {
            title: `Title ${seq}`,
            body: `Review number ${seq} of ${productId}`,
            rating: stars,
          },
          author: {
            customerId: `cust-${seq}`,
            displayName: `Shopper ${seq}`,
            email: `s${seq}@example.com`,
          },
          order: { orderId: `order-${seq}`, lineItemId: `li-${seq}` },
        }),
      );
      await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${seq}`);
    }

    /** A shop whose products A and B share a group, with only A's sync job open. */
    async function shopWithGroupAndOpenJob() {
      const { id } = await w.liveTenant();
      await publish(id, "A", 5);
      await publish(id, "B", 3);
      const groups = createProductGroupService({ pool: w.pool, clock: w.clock });
      await groups.upsertGroup(id, { groupKey: "family", scope: "sku_family", title: "family" }, [
        { productId: "A" },
        { productId: "B" },
      ]);
      await w.pool.query("update outbox set done_at = $2 where tenant_id = $1", [
        id,
        w.clock.now(),
      ]);
      await publish(id, "A", 4);
      return id;
    }

    const fanOutRows = async (tenantId: string) =>
      (
        await w.pool.query<{ n: number }>(
          `select count(*)::int as n from outbox
           where tenant_id = $1 and kind = 'sync_rating' and payload ? 'fanoutFrom'`,
          [tenantId],
        )
      ).rows[0]!.n;

    /**
     * A pool that ends the shop right after the receipt of the product sync commits, which is
     * after the host write and before the fan-out transaction starts.
     */
    function poolThatEndsShopAfterReceipt(tenantId: string): pg.Pool {
      const wrapped = new WeakSet<object>();
      return new Proxy(w.pool, {
        get(target, prop) {
          if (prop === "connect") {
            return async () => {
              const client = await target.connect();
              if (wrapped.has(client)) return client;
              wrapped.add(client);
              const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
              let receipt = false;
              (client as { query: unknown }).query = async (...args: unknown[]) => {
                const first = args[0];
                const sql =
                  typeof first === "string" ? first : ((first as { text?: string })?.text ?? "");
                if (sql.includes("insert into rating_sync_log")) receipt = true;
                const result = await query(...args);
                if (receipt && sql === "commit") {
                  receipt = false;
                  await target.query(ENDINGS.uninstalled, [tenantId]);
                }
                return result;
              };
              return client;
            };
          }
          const value = Reflect.get(target, prop, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }

    const syncOver = (pool: pg.Pool) =>
      createRatingSyncService({
        pool,
        clock: w.clock,
        core: w.core,
        ratingScope: "group_rollup",
        writeHostMetafields: async () => {},
      });

    it("queues a sibling job for an active shop", async () => {
      const id = await shopWithGroupAndOpenJob();
      await syncOver(w.pool).drainOutbox(id);
      expect(await fanOutRows(id)).toBe(1);
    });

    it("queues no sibling job when the shop ends between the product sync and the fan-out", async () => {
      const id = await shopWithGroupAndOpenJob();
      await syncOver(poolThatEndsShopAfterReceipt(id)).drainOutbox(id);

      const { rows } = await w.pool.query<{ uninstalled: boolean }>(
        "select uninstalled_at is not null as uninstalled from tenant where id = $1",
        [id],
      );
      expect(rows[0]!.uninstalled).toBe(true);
      expect(await fanOutRows(id)).toBe(0);
    });
  });

  describe("store rating summary refresh", () => {
    const cro = () =>
      createCheckoutCroService({
        pool: w.pool,
        clock: w.clock,
        core: w.core,
        tenantSecret: () => "r5-d-checkout-signing-secret-32b",
      });
    const summaryRows = async (tenantId: string) =>
      (
        await w.pool.query<{ n: number }>(
          "select count(*)::int as n from store_rating_summary where tenant_id = $1",
          [tenantId],
        )
      ).rows[0]!.n;
    async function shopWithoutSummary() {
      const { id } = await w.tenant();
      await w.pool.query("delete from store_rating_summary where tenant_id = $1", [id]);
      return id;
    }

    it("writes the summary of an active shop", async () => {
      const id = await shopWithoutSummary();
      await cro().refreshStoreSummary(id);
      expect(await summaryRows(id)).toBe(1);
    });

    it.each(Object.entries(ENDINGS))("writes no summary for a shop that is %s", async (_, end) => {
      const id = await shopWithoutSummary();
      await w.pool.query(end, [id]);
      await cro().refreshStoreSummary(id);
      expect(await summaryRows(id)).toBe(0);
    });
  });

  describe("Customer Accounts endpoint", () => {
    const SECRET = "r5-d-ca-secret";
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(8) }, "k1");
    const handler = () =>
      createCustomerAccountReviewsHandler({
        pool: w.pool,
        keyring,
        clock: w.clock,
        appBaseUrl: "https://reviews.example.com",
        shopifyClientId: "ca-client",
        shopifyClientSecret: SECRET,
      });
    const sign = (payload: Record<string, unknown>) => {
      const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const head = `${part({ alg: "HS256", typ: "JWT" })}.${part(payload)}`;
      return `${head}.${createHmac("sha256", SECRET).update(head).digest("base64url")}`;
    };
    async function installedShop() {
      const shop = `r5-d-ca-${(seq += 1)}.myshopify.com`;
      const { id } = await w.tenant(shop);
      await w.pool.query(
        `insert into host_install (tenant_id, host, shop_domain, install_state, installed_at, updated_at)
         values ($1, 'shopify', $2, 'installed', $3, $3)`,
        [id, shop, w.clock.now()],
      );
      return { id, shop };
    }
    const status = async (shop: string) => {
      const nowSec = Math.floor(w.clock.now().getTime() / 1000);
      const token = sign({
        dest: `https://${shop}`,
        aud: "ca-client",
        sub: "gid://shopify/Customer/42",
        exp: nowSec + 60,
        nbf: nowSec - 5,
      });
      const res = await handler()(
        new Request("https://reviews.example.com/v1/customer-account/orders/100/reviews", {
          headers: { authorization: `Bearer ${token}` },
        }),
      );
      return res.status;
    };

    it("lets an installed shop through to its order lookup", async () => {
      const { shop } = await installedShop();
      // The shop has no order 100, so a 404 here means the shop itself was accepted.
      expect(await status(shop)).toBe(404);
    });

    it("answers 401 for an uninstalled shop", async () => {
      const { id, shop } = await installedShop();
      await w.pool.query(ENDINGS.uninstalled, [id]);
      expect(await status(shop)).toBe(401);
    });

    it("answers 401 for a shop whose redaction was requested, though its install row is still installed", async () => {
      const { id, shop } = await installedShop();
      await w.pool.query("update tenant set redact_requested_at = now() where id = $1", [id]);
      expect(await status(shop)).toBe(401);
    });

    it("answers 401 for a redacted shop, though its install row is still installed", async () => {
      const { id, shop } = await installedShop();
      await w.pool.query("update tenant set redacted_at = now() where id = $1", [id]);
      expect(await status(shop)).toBe(401);
    });
  });
});

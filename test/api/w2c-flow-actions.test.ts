import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  createShopifyFlowActionsHandler,
  FLOW_HMAC_HEADER,
  signFlowBody,
} from "../../src/api/shopify-flow-actions.ts";
import {
  createShopifyFlowActionService,
  type ShopifyFlowActionService,
} from "../../src/service/shopify-flow-actions.ts";
import { withTenantTransaction, type Db } from "../../src/store/db.ts";
import {
  claimFlowActionRun,
  finishFlowActionRun,
  FLOW_ACTION_RUN_STALE_MS,
  listFlowActionRuns,
  releaseFlowActionRun,
} from "../../src/store/ecosystem-integrations.ts";
import { createWorld, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(3) }, "k1");

const SECRET = "flow-client-secret-for-tests";
const URL_BASE = "https://reviews.example.com/v1/shopify/flow/actions/";

describe("Shopify Flow action endpoint", () => {
  let w: World;
  let tenantId: string;
  let shop: string;
  const handleOrderFulfilled = vi.fn(async () => {});
  const summaries = vi.fn(async () => ({}) as never);
  const issueForReview = vi.fn();

  const actions = (): ShopifyFlowActionService =>
    createShopifyFlowActionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      senderHmacSecret: "flow-action-sender-hmac-secret-32-bytes",
      requests: { handleOrderFulfilled },
      incentives: { issueForReview },
      qaAndAi: { generateProductSummary: summaries },
    });

  const handler = (service: ShopifyFlowActionService = actions()) =>
    createShopifyFlowActionsHandler({
      clientSecret: SECRET,
      resolveTenant: async (domain) => (domain === shop ? tenantId : null),
      pool: w.pool,
      clock: w.clock,
      actions: service,
    });

  const call = (
    h: ReturnType<typeof handler>,
    handle: string,
    body: unknown,
    opts: { signature?: string | null; secret?: string } = {},
  ) => {
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    const signature =
      opts.signature === undefined ? signFlowBody(opts.secret ?? SECRET, raw) : opts.signature;
    return h(
      new Request(URL_BASE + handle, {
        method: "POST",
        body: raw,
        headers: signature === null ? {} : { [FLOW_HMAC_HEADER]: signature },
      }),
    );
  };
  const payload = (handle: string, properties: unknown, extra: object = {}) => ({
    shopify_domain: shop,
    action_run_id: "run-" + Math.random().toString(36).slice(2),
    handle,
    properties,
    ...extra,
  });

  beforeAll(async () => {
    w = await createWorld();
    const t = await w.tenant();
    tenantId = t.id;
    shop = (
      await w.pool.query<{ shop_key: string }>("select shop_key from tenant where id = $1", [
        tenantId,
      ])
    ).rows[0]!.shop_key;
    await withTenantTransaction(w.pool, tenantId, (db) =>
      db.query(
        `insert into review_request_order (tenant_id, order_id, created_at, updated_at)
         values ($1, '1001', now(), now())`,
        [tenantId],
      ),
    );
  });
  afterAll(() => w.close());

  it("rejects a missing, wrong or foreign signature with 401 before any database read", async () => {
    const resolveTenant = vi.fn(async () => tenantId);
    const h = createShopifyFlowActionsHandler({
      clientSecret: SECRET,
      resolveTenant,
      pool: w.pool,
      clock: w.clock,
      actions: actions(),
    });
    const body = payload("send-review-request", { order_id: "1001" });
    for (const opts of [{ signature: null }, { signature: "AAAA" }, { secret: "other" }]) {
      const res = await call(h, "send-review-request", body, opts);
      expect(res.status).toBe(401);
    }
    expect(resolveTenant).not.toHaveBeenCalled();
    expect(handleOrderFulfilled).not.toHaveBeenCalled();
  });

  it("answers 413 for an oversize body, 404 for an unknown handle and 400 for a handle mismatch", async () => {
    const h = handler();
    const big = JSON.stringify({ pad: "x".repeat(70 * 1024) });
    expect((await call(h, "send-review-request", big)).status).toBe(413);
    expect((await call(h, "delete-everything", payload("x", {}))).status).toBe(404);
    const mismatch = payload("issue-review-incentive", { order_id: "1001" });
    expect((await call(h, "send-review-request", mismatch)).status).toBe(400);
    const badShop = { ...payload("send-review-request", {}), shopify_domain: "evil.example.com" };
    expect((await call(h, "send-review-request", badShop)).status).toBe(400);
    expect((await call(h, "send-review-request", "not json")).status).toBe(400);
  });

  it("answers 404 shop_not_installed for an unknown shop", async () => {
    const res = await call(handler(), "send-review-request", {
      ...payload("send-review-request", { order_id: "1001" }),
      shopify_domain: "nobody.myshopify.com",
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "shop_not_installed" });
  });

  it("runs once per action_run_id and replays the stored result", async () => {
    handleOrderFulfilled.mockClear();
    handleOrderFulfilled.mockImplementationOnce(async () => {
      await withTenantTransaction(w.pool, tenantId, (db) =>
        db.query(
          `insert into request (tenant_id, order_id, step, state, scheduled_at)
           values ($1, '1001', 'first', 'scheduled', $2)`,
          [tenantId, w.clock.now()],
        ),
      );
    });
    const h = handler();
    const body = payload("send-review-request", { order_id: "gid://shopify/Order/1001" });
    const first = await call(h, "send-review-request", body);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ status: "completed", orderId: "1001", scheduled: true });
    const second = await call(h, "send-review-request", body);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ status: "completed", orderId: "1001" });
    expect(handleOrderFulfilled).toHaveBeenCalledTimes(1);
    expect(handleOrderFulfilled).toHaveBeenCalledWith(tenantId, "1001");
  });

  it("answers 422 for a rejected action and replays the rejection", async () => {
    handleOrderFulfilled.mockClear();
    const h = handler();
    const body = payload("send-review-request", { order_id: "9999" });
    const first = await call(h, "send-review-request", body);
    expect(first.status).toBe(422);
    expect(await first.json()).toEqual({ status: "rejected", reason: "order_not_found" });
    const replay = await call(h, "send-review-request", body);
    expect(replay.status).toBe(422);
    expect(handleOrderFulfilled).not.toHaveBeenCalled();
    const bad = await call(
      h,
      "send-review-request",
      payload("send-review-request", { order_id: "abc" }),
    );
    expect(await bad.json()).toEqual({ status: "rejected", reason: "invalid_order_id" });
  });

  it("releases the claim on an unexpected error so the retry runs again", async () => {
    handleOrderFulfilled.mockClear();
    handleOrderFulfilled.mockRejectedValueOnce(new Error("boom"));
    const h = handler();
    const body = payload("send-review-request", { order_id: "1001" });
    expect((await call(h, "send-review-request", body)).status).toBe(500);
    const retry = await call(h, "send-review-request", body);
    expect(retry.status).toBe(200);
    expect(handleOrderFulfilled).toHaveBeenCalledTimes(2);
    const runs = await withTenantTransaction(w.pool, tenantId, (db) =>
      listFlowActionRuns(db, tenantId, 100),
    );
    expect(runs.filter((r) => r.actionRunId === body.action_run_id)).toHaveLength(1);
  });

  it("answers 503 while a run is in progress and reclaims a stale running claim", async () => {
    handleOrderFulfilled.mockClear();
    const h = handler();
    const body = payload("send-review-request", { order_id: "1001" });
    // A claim left behind by a process that died before the action finished.
    await withTenantTransaction(w.pool, tenantId, (db) =>
      claimFlowActionRun(db, tenantId, body.action_run_id, "send-review-request", w.clock.now()),
    );
    const busy = await call(h, "send-review-request", body);
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBe("30");
    expect(handleOrderFulfilled).not.toHaveBeenCalled();

    w.clock.advance(FLOW_ACTION_RUN_STALE_MS + 1_000);
    const retry = await call(h, "send-review-request", body);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ status: "completed", orderId: "1001" });
    expect(handleOrderFulfilled).toHaveBeenCalledTimes(1);
  });

  it("never lets a run that outlived its claim drop the run that reclaimed it", async () => {
    handleOrderFulfilled.mockClear();
    let failStale: (error: Error) => void = () => {};
    handleOrderFulfilled.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          failStale = reject;
        }),
    );
    const h = handler();
    const body = payload("send-review-request", { order_id: "1001" });
    const stale = call(h, "send-review-request", body);
    while (handleOrderFulfilled.mock.calls.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    w.clock.advance(FLOW_ACTION_RUN_STALE_MS + 1_000);
    const reclaimed = await call(h, "send-review-request", body);
    expect(reclaimed.status).toBe(200);
    failStale(new Error("timed out"));
    expect((await stale).status).toBe(500);

    // Flow retries once more: the completed run replays instead of running a third time.
    const replay = await call(h, "send-review-request", body);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ status: "completed", orderId: "1001" });
    expect(handleOrderFulfilled).toHaveBeenCalledTimes(2);
  });

  it("finishes or releases a run only under the claim that is still current", async () => {
    const tx = <T>(fn: (db: Db) => Promise<T>) => withTenantTransaction(w.pool, tenantId, fn);
    const runId = "run-fence-" + Math.random().toString(36).slice(2);
    const first = await tx((db) =>
      claimFlowActionRun(db, tenantId, runId, "send-review-request", w.clock.now()),
    );
    w.clock.advance(FLOW_ACTION_RUN_STALE_MS + 1_000);
    const second = await tx((db) =>
      claimFlowActionRun(db, tenantId, runId, "send-review-request", w.clock.now()),
    );
    if (first.kind !== "claimed" || second.kind !== "claimed") throw new Error("not claimed");

    const result = { orderId: "1001", scheduled: true };
    expect(
      await tx((db) =>
        finishFlowActionRun(db, tenantId, runId, second.claimedAt, "completed", result),
      ),
    ).toBe(true);
    expect(
      await tx((db) =>
        finishFlowActionRun(db, tenantId, runId, first.claimedAt, "rejected", { reason: "x" }),
      ),
    ).toBe(false);
    expect(await tx((db) => releaseFlowActionRun(db, tenantId, runId, first.claimedAt))).toBe(
      false,
    );
    const runs = await tx((db) => listFlowActionRuns(db, tenantId, 200));
    expect(runs.find((run) => run.actionRunId === runId)).toMatchObject({
      status: "completed",
      result,
    });
  });

  it("runs nothing for a shop that was uninstalled after it resolved", async () => {
    handleOrderFulfilled.mockClear();
    const other = await w.tenant();
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      other.id,
      w.clock.now(),
    ]);
    const h = createShopifyFlowActionsHandler({
      clientSecret: SECRET,
      resolveTenant: async () => other.id,
      pool: w.pool,
      clock: w.clock,
      actions: actions(),
    });
    const body = payload("send-review-request", { order_id: "1001" });
    const res = await call(h, "send-review-request", body);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "shop_not_installed" });
    expect(handleOrderFulfilled).not.toHaveBeenCalled();
    const runs = await withTenantTransaction(w.pool, other.id, (db) =>
      listFlowActionRuns(db, other.id, 100),
    );
    expect(runs).toEqual([]);
  });

  it("answers refresh-ai-summary without waiting for the model", async () => {
    let release: () => void = () => {};
    const slow = vi.fn(
      () => new Promise<never>((resolve) => (release = () => resolve({} as never))),
    );
    const service = createShopifyFlowActionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      senderHmacSecret: "flow-action-sender-hmac-secret-32-bytes",
      requests: { handleOrderFulfilled },
      incentives: { issueForReview },
      qaAndAi: { generateProductSummary: slow },
      summarizeProvider: async () => {
        throw new Error("unused");
      },
    });
    const res = await call(
      handler(service),
      "refresh-ai-summary",
      payload("refresh-ai-summary", { product_id: "gid://shopify/Product/55" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "accepted", productId: "55" });
    expect(slow).toHaveBeenCalledWith("" + tenantId, "55", expect.any(Function), {
      kind: "system",
    });
    release();
  });
});

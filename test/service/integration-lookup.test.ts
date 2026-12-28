import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  createIntegrationDeliveryService,
  INTEGRATION_LEASE_MS,
} from "../../src/service/integration-delivery.ts";
import { createDispatchLookup } from "../../src/service/pinned-https.ts";
import {
  createBillingService,
  createMemoryBillingProvider,
  createOutboundWebhookService,
} from "../../src/service/webhooks-and-billing.ts";
import { createWorld, lead, MINUTE, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(9) }, "k1");
const address = ["93.184.216.34"];
const settings = { syncProfileAttributes: false };

it("forgets answers, failures and timeouts before another wave in the same batch", async () => {
  vi.useFakeTimers();
  try {
    const host = "test.example.com";
    let finishLate: ((ips: readonly string[]) => void) | undefined;
    const resolver = vi
      .fn<() => Promise<readonly string[]>>()
      .mockResolvedValueOnce(address)
      .mockRejectedValueOnce(new Error("temporary"))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishLate = resolve;
          }),
      )
      .mockResolvedValueOnce(["93.184.216.35"]);
    const lookup = createDispatchLookup(resolver, 10);
    expect(await Promise.all([lookup(host), lookup(host)])).toEqual([address, address]);
    await expect(lookup(host)).rejects.toThrow("temporary");
    const expired = expect(lookup(host)).rejects.toThrow("timeout");
    await vi.advanceTimersByTimeAsync(10);
    await expired;
    finishLate?.(address);
    expect(await lookup(host)).toEqual(["93.184.216.35"]);
    expect(resolver).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

describe("delivery while resolving the destination", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function queued() {
    const { id } = await w.tenant();
    const calls: string[] = [];
    const service = (resolveHostIps: () => Promise<readonly string[]>, timeoutMs = 10000) =>
      createIntegrationDeliveryService({
        pool: w.pool,
        keyring,
        clock: w.clock,
        senderHmacSecret: "integration-lookup-tests-only",
        timeoutMs,
        resolveHostIps,
        transportImpl: async ({ pinnedIp }) => {
          calls.push(pinnedIp);
          return { status: 202 };
        },
      });
    const normal = service(async () => address);
    await normal.saveConnector(
      id,
      "klaviyo",
      { enabled: true, settings, credential: "synthetic-key-0001" },
      lead,
    );
    const { rows } = await w.pool.query<{ id: string }>(
      `insert into product_question (tenant_id, product_id, body, state, submitted_at)
       values ($1, 'mug', 'What size?', 'pending', $2) returning id`,
      [id, w.clock.now()],
    );
    await normal.enqueueForEvent(id, {
      kind: "question.submitted",
      questionId: rows[0]!.id,
      productId: "mug",
      email: "asker@example.com",
    });
    return { id, calls, normal, service };
  }

  it("does not dispatch after another worker took over the expired lease during lookup", async () => {
    const { id, calls, service, normal } = await queued();
    const stale = service(async () => {
      w.clock.advance(INTEGRATION_LEASE_MS + 1);
      await normal.dispatchDue(id);
      return ["93.184.216.35"];
    });
    await stale.dispatchDue(id);
    expect(calls).toEqual(address);
    expect(await normal.listDeliveries(id, {}, lead)).toMatchObject([
      { status: "delivered", attempts: 1 },
    ]);
  });

  it("shows retry eligibility only outside a claim, including after an expired claim is released", async () => {
    const { id, calls, normal, service } = await queued();
    const log = () => normal.listDeliveries(id, {}, lead);
    expect(await log()).toMatchObject([{ status: "pending", attempts: 0, retryAt: null }]);

    const unavailable = service(async () => {
      throw new Error("temporary");
    });
    const retryAt = new Date(w.clock.now().getTime() + MINUTE);
    expect(await unavailable.dispatchDue(id)).toMatchObject({ retried: 1 });
    expect(await log()).toMatchObject([{ status: "pending", attempts: 1, retryAt }]);
    w.clock.advance(MINUTE + 1);
    expect(await log()).toMatchObject([{ retryAt }]);

    let claimed: Awaited<ReturnType<typeof log>> | undefined;
    const stalled = service(async () => {
      claimed = await log();
      w.clock.advance(INTEGRATION_LEASE_MS + 1);
      return address;
    });
    await stalled.dispatchDue(id, { limit: 1 });
    expect(claimed).toMatchObject([{ status: "pending", attempts: 1, retryAt: null }]);
    expect(calls).toEqual([]);
    expect(await log()).toMatchObject([{ status: "pending", attempts: 1, retryAt: w.clock.now() }]);
    expect(await normal.dispatchDue(id)).toMatchObject({ delivered: 1 });
    expect(await log()).toMatchObject([{ status: "delivered", attempts: 2, retryAt: null }]);
    expect(calls).toEqual(address);
  });

  it("withholds an event if the merchant disconnects before lookup finishes", async () => {
    const { id, calls, service, normal } = await queued();
    const stale = service(async () => {
      await normal.saveConnector(id, "klaviyo", { enabled: false, settings }, lead);
      return address;
    });
    await stale.dispatchDue(id);
    expect(calls).toEqual([]);
    expect(await normal.listDeliveries(id, {}, lead)).toMatchObject([
      { status: "pending", attempts: 0 },
    ]);
    expect(await normal.dispatchDue(id)).toMatchObject({ skipped: 1 });
  });

  it("puts a stalled connector lookup on backoff and ignores late completion", async () => {
    const { id, calls, service, normal } = await queued();
    let late: Promise<readonly string[]> | undefined;
    const slow = service(() => {
      late = delay(150, address);
      return late;
    }, 15);
    const report = await slow.dispatchDue(id);
    await late;
    expect(calls).toEqual([]);
    expect(report).toMatchObject({ retried: 1 });
    expect(await normal.listDeliveries(id, {}, lead)).toMatchObject([
      { status: "pending", lastError: "timeout", attempts: 1 },
    ]);
    expect(await normal.dispatchDue(id)).toMatchObject({ claimed: 0 });
    w.clock.advance(MINUTE + 1);
    expect(await normal.dispatchDue(id)).toMatchObject({ delivered: 1 });
    expect(calls).toEqual(address);
  });

  it("cancels a pending connection test after a merchant updates the connector", async () => {
    const { id, calls, service, normal } = await queued();
    const stale = service(async () => {
      await normal.saveConnector(
        id,
        "klaviyo",
        { enabled: true, settings, credential: "replacement-synthetic-0002" },
        lead,
      );
      return address;
    });
    const result = await stale.testConnection(id, "klaviyo", lead);
    expect(calls).toEqual([]);
    expect(result).toEqual({
      ok: false,
      statusCode: null,
      error: "connector_changed",
      shadow: false,
    });
    expect(await normal.testConnection(id, "klaviyo", lead)).toMatchObject({ ok: true });
    expect(calls).toEqual(address);
  });

  it("revokes a connection test across an uninstall and reinstall", async () => {
    const { id, calls, service } = await queued();
    const stale = service(async () => {
      for (const stamp of [w.clock.now(), null]) {
        await w.pool.query("update tenant set uninstalled_at=$2 where id=$1", [id, stamp]);
      }
      return address;
    });
    expect(await stale.testConnection(id, "klaviyo", lead)).toMatchObject({
      ok: false,
      error: "connector_changed",
    });
    expect(calls).toEqual([]);
  });

  it("gives webhook lookups a deadline and preserves independent host pins", async () => {
    const { id } = await w.tenant();
    const billing = createBillingService({
      pool: w.pool,
      clock: w.clock,
      provider: createMemoryBillingProvider(),
    });
    await billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "ACTIVE" });
    const calls: string[] = [];
    const hooks = createOutboundWebhookService({
      pool: w.pool,
      keyring,
      clock: w.clock,
      timeoutMs: 15,
      resolveHostIps: async (host) =>
        host === "slow.example.com" ? delay(150, address) : ["93.184.216.35"],
      transportImpl: async (req) => {
        calls.push(req.url.hostname + " " + req.pinnedIp);
        return { status: 200 };
      },
    });
    for (const host of ["slow", "ready"])
      await hooks.createEndpoint(
        id,
        { url: "https://" + host + ".example.com/hooks", topics: ["review.published"] },
        lead,
      );
    await hooks.enqueueEvent(id, { eventId: "sample", topic: "review.published", payload: {} });
    expect(await hooks.dispatchDueDeliveries(id)).toMatchObject({ delivered: 1, retried: 1 });
    expect(calls).toEqual(["ready.example.com 93.184.216.35"]);
  });
});

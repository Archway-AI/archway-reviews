// A delivery claimed for a shop that then ends is not prepared: the sealed address is not
// decrypted and no handler sees it. A dispatch that dies on an unexpected error gives its claim
// back, so the row is due again at once and does not sit under a dead lease.
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  createIntegrationDeliveryService,
  type IntegrationDeliveryService,
} from "../../src/service/integration-delivery.ts";
import type { DeliveryContext, DeliveryHandler } from "../../src/service/integration-handlers.ts";
import type { PinnedHttpsRequest } from "../../src/service/pinned-https.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const SENDER_SECRET = "r4-e-test-sender-hmac";
const ASKER = "asker@example.com";

describe("integration delivery and the shop lifecycle", () => {
  let w: World;
  let armClockFailure = false;
  const sent: PinnedHttpsRequest[] = [];
  const seen: DeliveryContext[] = [];
  let behaviour: "crash" | "record" = "record";

  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  const handler: DeliveryHandler = async (ctx) => {
    seen.push(ctx);
    // The clock fails on its next read, which is the check right before the send.
    if (behaviour === "crash") armClockFailure = true;
    return {
      kind: "send",
      call: {
        url: "https://a.klaviyo.com/api/events",
        method: "POST",
        headers: {},
        body: "{}",
      },
    };
  };

  function serviceFor(pool: pg.Pool = w.pool): IntegrationDeliveryService {
    return createIntegrationDeliveryService({
      pool,
      clock: {
        now() {
          if (armClockFailure) {
            armClockFailure = false;
            throw new Error("synthetic crash before the send");
          }
          return w.clock.now();
        },
      },
      keyring,
      senderHmacSecret: SENDER_SECRET,
      resolveHostIps: async () => ["93.184.216.34"],
      transportImpl: async (req) => {
        sent.push(req);
        return { status: 202 };
      },
      handlers: { "klaviyo.event": handler },
    });
  }

  /** A shop with a Klaviyo connector and one queued delivery that carries a sealed address. */
  async function shopWithQueuedDelivery(svc: IntegrationDeliveryService) {
    const { id } = await w.tenant();
    await svc.saveConnector(
      id,
      "klaviyo",
      {
        enabled: true,
        settings: { syncProfileAttributes: false },
        credential: "klaviyo-test-key-0001",
      },
      lead,
    );
    const { rows } = await w.pool.query<{ id: string }>(
      `insert into product_question (tenant_id, product_id, body, state, submitted_at)
       values ($1, 'prod-1', 'Is it dishwasher safe?', 'pending', $2) returning id`,
      [id, w.clock.now()],
    );
    await svc.enqueueForEvent(id, {
      kind: "question.submitted",
      questionId: rows[0]!.id,
      productId: "prod-1",
      email: ASKER,
    });
    return id;
  }

  const delivery = async (tenantId: string) =>
    (
      await w.pool.query<{
        status: string;
        lastError: string | null;
        sealed: string | null;
        leaseUntil: Date | null;
        nextAttemptAt: Date;
      }>(
        `select status, last_error as "lastError", subject_email_enc as sealed,
                lease_until as "leaseUntil", next_attempt_at as "nextAttemptAt"
         from integration_delivery where tenant_id = $1`,
        [tenantId],
      )
    ).rows[0]!;

  describe.each([
    ["uninstalled", "uninstalled_at = $2"],
    ["redacting", "uninstalled_at = $2, redact_requested_at = $2"],
  ])("a shop that is %s between the claim and the preparation", (_, assignment) => {
    it("decrypts no address, calls no handler, sends nothing and scrubs the row", async () => {
      behaviour = "record";
      sent.length = 0;
      seen.length = 0;
      const svc = serviceFor();
      const tenantId = await shopWithQueuedDelivery(svc);
      expect((await delivery(tenantId)).sealed).not.toBeNull();

      // The shop ends after the claim's transaction and before the preparation's.
      let transactions = 0;
      const racing = serviceFor(
        new Proxy(w.pool, {
          get(target, property) {
            if (property !== "connect") {
              const value = Reflect.get(target, property);
              return typeof value === "function" ? value.bind(target) : value;
            }
            return async () => {
              if ((transactions += 1) === 2) {
                await w.pool.query(`update tenant set ${assignment} where id = $1`, [
                  tenantId,
                  w.clock.now(),
                ]);
              }
              return target.connect();
            };
          },
        }),
      );
      await racing.dispatchDue(tenantId);

      expect(seen.map((ctx) => ctx.subjectEmail)).toEqual([]);
      expect(sent).toEqual([]);
      expect(await delivery(tenantId)).toMatchObject({
        status: "skipped",
        lastError: "tenant_lifecycle_changed",
        sealed: null,
        leaseUntil: null,
      });
    });
  });

  it("still decrypts the address and sends for an active shop", async () => {
    behaviour = "record";
    sent.length = 0;
    seen.length = 0;
    const svc = serviceFor();
    const tenantId = await shopWithQueuedDelivery(svc);

    expect(await svc.dispatchDue(tenantId)).toMatchObject({ delivered: 1 });

    expect(seen.map((ctx) => ctx.subjectEmail)).toEqual([ASKER]);
    expect(sent).toHaveLength(1);
  });

  it("gives the claim back when an attempt dies unexpectedly, so the row is due again at once", async () => {
    behaviour = "crash";
    sent.length = 0;
    seen.length = 0;
    const svc = serviceFor();
    const tenantId = await shopWithQueuedDelivery(svc);

    await expect(svc.dispatchDue(tenantId)).rejects.toThrow("synthetic crash before the send");

    expect(sent).toEqual([]);
    const held = await delivery(tenantId);
    expect(held.status).toBe("pending");
    expect(held.leaseUntil).toBeNull();
    expect(held.nextAttemptAt.getTime()).toBeLessThanOrEqual(w.clock.now().getTime());

    behaviour = "record";
    expect(await svc.dispatchDue(tenantId)).toMatchObject({ claimed: 1, delivered: 1 });
    expect(sent).toHaveLength(1);
  });
});

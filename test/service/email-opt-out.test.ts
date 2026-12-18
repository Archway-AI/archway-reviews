import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { receiveEmailOptOut } from "../../src/service/email-opt-out.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { applyCustomerConsentUpdate } from "../../src/store/requests.ts";
import { createWorld } from "../support/world.ts";

it("applies only one opt-out per tenant and event across concurrent delivery and lost acknowledgement", async () => {
  const w = await createWorld();
  try {
    const first = { tenantId: (await w.tenant()).id, workspaceId: randomUUID() };
    const second = { tenantId: (await w.tenant()).id, workspaceId: randomUUID() };
    const customerId = randomUUID();
    const event = {
      schema: "archway.email.opt_out.v1",
      eventId: randomUUID(),
      workspaceId: first.workspaceId,
      customerId,
    };
    for (const { tenantId } of [first, second]) {
      await withTenantTransaction(w.pool, tenantId, async (db) => {
        await db.query(
          `insert into review_request_order
            (tenant_id, order_id, customer_id, has_marketing_consent, created_at, updated_at)
           values ($1, 'order', $2, true, now(), now())`,
          [tenantId, customerId],
        );
      });
    }
    const state = (tenantId: string) =>
      withTenantTransaction(w.pool, tenantId, async (db) => {
        const { rows } = await db.query(
          `select has_marketing_consent as consent,
          (select count(*)::int from email_opt_out_inbox where tenant_id=$1) as receipts,
          (select count(*)::int from suppression where tenant_id=$1 and reason='host_consent') as suppressed
         from review_request_order where tenant_id=$1 and customer_id=$2`,
          [tenantId, customerId],
        );
        return rows[0];
      });
    const receive = (payload: unknown) => receiveEmailOptOut(w.pool, first, payload, w.clock);
    await expect(receiveEmailOptOut(w.pool, second, event)).rejects.toMatchObject({
      code: "invalid_reference",
    });
    await expect(receive({ ...event, tenantId: second.tenantId })).rejects.toMatchObject({
      code: "invalid_reference",
    });
    await expect(receive({ ...event, customerId: randomUUID() })).rejects.toMatchObject({
      code: "not_found",
    });
    const empty = { consent: true, receipts: 0, suppressed: 0 };
    expect(await state(first.tenantId)).toEqual(empty);
    const concurrent = await Promise.all([receive(event), receive(event)]);
    expect(concurrent.toSorted()).toEqual(["applied", "duplicate"]);
    await expect(receive(event)).resolves.toBe("duplicate");
    await expect(receive({ ...event, customerId: randomUUID() })).rejects.toMatchObject({
      code: "command_conflict",
    });
    const optedOut = { consent: false, receipts: 1, suppressed: 1 };
    expect(await state(first.tenantId)).toEqual(optedOut);
    expect(await state(second.tenantId)).toEqual(empty);
    await expect(
      receiveEmailOptOut(w.pool, second, { ...event, workspaceId: second.workspaceId }),
    ).resolves.toBe("applied");
    expect(await state(second.tenantId)).toEqual(optedOut);

    // A retry of the old event must not undo a later host opt-in.
    w.clock.advance(1000);
    await withTenantTransaction(w.pool, first.tenantId, (db) =>
      applyCustomerConsentUpdate(
        db,
        first.tenantId,
        customerId,
        true,
        w.clock.now(),
        w.clock.now(),
      ),
    );
    await expect(receive(event)).resolves.toBe("duplicate");
    expect(await state(first.tenantId)).toEqual({ ...empty, receipts: 1 });
  } finally {
    await w.close();
  }
});

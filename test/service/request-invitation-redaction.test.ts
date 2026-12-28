import { deriveWorkspaceEmailHmac } from "@archwayai/sender-port";
import { afterEach, beforeEach, expect, it } from "vitest";
import { emailHmac } from "../../src/domain/email.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const senderHmacSecret = "S".repeat(32);
const original = "old@example.org";
let world: World;
let app: Awaited<ReturnType<typeof reviewsAppPool>>;
let requests: ReturnType<typeof createRequestService>;

beforeEach(async () => {
  world = await createWorld();
  app = await reviewsAppPool(world.pool, 1);
  requests = createRequestService({
    pool: app,
    clock: world.clock,
    core: world.core,
    keyring,
    appBaseUrl: "https://reviews.example.org",
    senderHmacSecret,
  });
});

afterEach(async () => {
  await app.end();
  await world.close();
});

async function receipt(tenant: string, key: string, email: string) {
  await world.pool.query(
    `insert into mail_send_idempotency (tenant_id, scoped_key, record) values ($1, $2, $3)`,
    [
      tenant,
      key,
      {
        workspaceId: tenant,
        state: "completed",
        recipientEmailHmac: deriveWorkspaceEmailHmac(senderHmacSecret, tenant, email),
        result: {
          ok: true,
          status: "sent",
          ...(key.endsWith(":first") ? { invitationProductIds: ["product-A"] } : {}),
        },
      },
    ],
  );
}

async function sent(
  tenant: string,
  order: string,
  email: string,
  step: "first" | "reminder" = "first",
) {
  const { rows } = await world.pool.query<{ id: string }>(
    `insert into request
       (tenant_id, order_id, step, state, sent_at, email_hmac, email_key_id, provider_message_id)
     values ($1, $2, $3, 'sent', $4, $5, 'k1', $6) returning id`,
    [
      tenant,
      order,
      step,
      world.clock.now(),
      emailHmac(keyring, tenant, email).hmac,
      `${order}-${step}`,
    ],
  );
  const key = `${tenant}:reviews:${rows[0]!.id}:${step}`;
  await receipt(tenant, key, email);
  return key;
}

async function keys(tenant: string) {
  const { rows } = await world.pool.query<{ scoped_key: string }>(
    "select scoped_key from mail_send_idempotency where tenant_id = $1",
    [tenant],
  );
  return rows.map((row) => row.scoped_key).toSorted();
}

it("erases only the exact invitation receipts after a recipient change and plaintext expiry", async () => {
  const { id } = await world.tenant();
  const { id: other } = await world.core.createTenant({
    host: "commerce",
    shopKey: "other.example.org",
  });
  await world.pool.query(
    `insert into review_request_order
       (tenant_id, order_id, customer_id, email_hmac, email_key_id, created_at, updated_at)
     values ($1, 'changed', 'buyer', $2, 'k1', $3, $3)`,
    [id, emailHmac(keyring, id, "new@example.org").hmac, world.clock.now()],
  );
  const first = await sent(id, "changed", original);
  await sent(id, "changed", original, "reminder");
  // Force the reminder to be reachable only through the customer's order.
  await world.pool.query(
    `update request set email_hmac = null, email_key_id = null
     where tenant_id = $1 and order_id = 'changed' and step = 'reminder'`,
    [id],
  );
  const unrelated = await sent(id, "unrelated", "another@example.org");
  const neighbor = await sent(other, "changed", original);
  const wrongStep = first.replace(/:first$/, ":reminder");
  const wrongNamespace = first.replace(":reviews:", ":reply:");
  await receipt(id, wrongStep, original);
  await receipt(id, wrongNamespace, original);
  await receipt(other, first, original);

  const result = await requests.handleCustomerRedact(id, "buyer", null);
  expect(result.discoveredEmails).toEqual([]);
  expect(result.scrubbedOrderIds).toEqual(["changed"]);
  expect(await keys(id)).toEqual([unrelated, wrongStep, wrongNamespace].toSorted());
  expect(await keys(other)).toEqual([neighbor, first].toSorted());
  const { rows } = await world.pool.query(
    `select tenant_id, order_id, email_hmac, email_key_id, provider_message_id from request
     where email_hmac is not null or email_key_id is not null or provider_message_id is not null`,
  );
  expect(rows).toHaveLength(2);
  expect(rows).toContainEqual({
    tenant_id: id,
    order_id: "unrelated",
    email_hmac: emailHmac(keyring, id, "another@example.org").hmac,
    email_key_id: "k1",
    provider_message_id: "unrelated-first",
  });
  expect(rows).toContainEqual({
    tenant_id: other,
    order_id: "changed",
    email_hmac: emailHmac(keyring, other, original).hmac,
    email_key_id: "k1",
    provider_message_id: "changed-first",
  });
});

it("erases a receipt found by request HMAC alone and rolls back atomically before a retry", async () => {
  const { id } = await world.tenant();
  const key = await sent(id, "expired", original);
  const scope = { emailHmacs: [emailHmac(keyring, id, original)] };
  await expect(
    requests.handleCustomerRedact(id, "buyer", null, [], {
      ...scope,
      async onOrdersScrubbed(db, orders) {
        expect(orders).toEqual([]);
        const receipts = await db.query(
          "select 1 from mail_send_idempotency where tenant_id = $1",
          [id],
        );
        expect(receipts.rows).toEqual([]);
        throw new Error("abort the scrub");
      },
    }),
  ).rejects.toThrow("abort the scrub");
  expect(await keys(id)).toEqual([key]);

  const result = await requests.handleCustomerRedact(id, "buyer", null, [], scope);
  expect(result.scrubbedOrderIds).toEqual([]);
  expect(result.discoveredEmails).toEqual([]);
  expect(await keys(id)).toEqual([]);
  const { rows } = await world.pool.query(
    "select email_hmac, email_key_id, provider_message_id from request where tenant_id = $1",
    [id],
  );
  expect(rows).toEqual([{ email_hmac: null, email_key_id: null, provider_message_id: null }]);
  await requests.handleCustomerRedact(id, "buyer", null, [], scope);
  expect(await keys(id)).toEqual([]);
});

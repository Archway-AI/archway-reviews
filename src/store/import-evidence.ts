import { emailHmacsForAllKeys, isSingleEmailAddress } from "../domain/email.ts";
import type { Keyring } from "../domain/keyring.ts";
import type { Db } from "./db.ts";

interface PurchaseClaim<T> {
  item: T;
  productId: string | null;
  email: string | null;
  writtenAt: string | null;
  orderId?: string | null | undefined;
}

/**
 * Confirm vendor claims against current order identities in a single tenant transaction.
 * Historical email bindings are for erasure only. Never treat them as proof of purchase.
 * Missing dates, store reviews and orders without fulfillment evidence abstain.
 */
export async function confirmImportPurchases<T>(
  db: Db,
  tenantId: string,
  keyring: Keyring,
  claims: readonly PurchaseClaim<T>[],
  now: Date,
): Promise<Set<T>> {
  return (await importPurchaseEvidence(db, tenantId, keyring, claims, now)).confirmed;
}

/**
 * `evidenced`: claims whose address has a stored, fulfilled order for the product. `confirmed`:
 * those whose order was fulfilled by the review date, as `confirmImportPurchases` answers. A
 * merchant's one-off request (`manual:`) is not an order, so it is never evidence.
 */
export async function importPurchaseEvidence<T>(
  db: Db,
  tenantId: string,
  keyring: Keyring,
  claims: readonly PurchaseClaim<T>[],
  now: Date,
): Promise<{ evidenced: Set<T>; confirmed: Set<T> }> {
  const candidates = claims.flatMap(({ productId, email, writtenAt, orderId }, i) => {
    if (!productId || !email || !isSingleEmailAddress(email)) return [];
    return emailHmacsForAllKeys(keyring, tenantId, email).map(({ hmac, keyId }) => ({
      i,
      hmac,
      keyId,
      productId,
      writtenAt,
      orderId: orderId ?? null,
    }));
  });
  if (!candidates.length) return { evidenced: new Set(), confirmed: new Set() };
  const { rows } = await db.query<{ i: number; confirmed: boolean }>(
    `select q.i, bool_or(q.written_at <= $8 and least(o.fulfilled_at,o.delivered_at) <= q.written_at)
       is true as confirmed
     from unnest($2::integer[], $3::text[], $4::text[], $5::text[], $6::timestamptz[], $7::text[])
       as q(i, email_hmac, key_id, product_id, written_at, order_id)
     join review_request_order o on o.tenant_id=$1 and o.email_hmac=q.email_hmac
       and o.email_key_id=q.key_id and (q.order_id is null or o.order_id=q.order_id)
     where not o.is_test_order and o.cancelled_at is null and o.revoked_at is null
       and o.order_id not like 'manual:%'
       and least(o.fulfilled_at,o.delivered_at) is not null
       and o.items @> jsonb_build_array(jsonb_build_object('productId',q.product_id))
     group by q.i`,
    [
      tenantId,
      candidates.map((x) => x.i),
      candidates.map((x) => x.hmac),
      candidates.map((x) => x.keyId),
      candidates.map((x) => x.productId),
      candidates.map((x) => x.writtenAt),
      candidates.map((x) => x.orderId),
      now,
    ],
  );
  return {
    evidenced: new Set(rows.map(({ i }) => claims[i]!.item)),
    confirmed: new Set(rows.filter((row) => row.confirmed).map(({ i }) => claims[i]!.item)),
  };
}

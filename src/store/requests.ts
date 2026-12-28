import type { CollectionLinkIdentityBinding } from "../domain/collection-link.ts";
import { emailHmacsForAllKeys } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import { decryptTenantText, type Keyring } from "../domain/keyring.ts";
import type { RequestExitReason, RequestState, RequestStep } from "../domain/request.ts";
import { isUuid } from "../domain/uuid.ts";
import type { Db } from "./db.ts";
import { lockTenantRedactionGateShared, lockTenantState } from "./tenants.ts";

export interface OrderLineItemMeta {
  readonly quantity?: number | null;
  readonly variantId?: string;
  readonly lineItemId: string;
  readonly productId: string;
  readonly title: string;
  readonly imageUrl: string | null;
}

export interface ReviewRequestOrderRow {
  readonly rowVersion: string;
  readonly tenantId: string;
  readonly orderId: string;
  readonly customerId: string | null;
  readonly emailHmac: string | null;
  readonly emailKeyId: string | null;
  readonly retainedEmailHmacs: readonly string[];
  readonly recipientEmailEnc: string | null;
  readonly recipientEmailEncKeyId: string | null;
  readonly authorDisplayName: string | null;
  readonly hasMarketingConsent: boolean;
  /** Encrypted like the email, and cleared when the SMS flow ends (migration 0040). */
  readonly recipientPhoneEnc: string | null;
  readonly recipientPhoneEncKeyId: string | null;
  readonly hasSmsConsent: boolean;
  readonly isTestOrder: boolean;
  readonly cancelledAt: Date | null;
  readonly fulfilledAt: Date | null;
  readonly deliveredAt: Date | null;
  /** Set when `customers/redact` revokes every collection link for this order (migration 0009). */
  readonly revokedAt: Date | null;
  readonly items: readonly OrderLineItemMeta[];
}

export interface RequestRow {
  readonly id: string;
  readonly tenantId: string;
  readonly orderId: string;
  readonly lineItemIds: readonly string[];
  readonly policyVersion: number | null;
  readonly step: RequestStep;
  readonly state: RequestState;
  readonly exitReason: RequestExitReason | null;
  readonly scheduledAt: Date | null;
  readonly sentAt: Date | null;
  readonly deliveredAt: Date | null;
  readonly openedAt: Date | null;
  readonly clickedAt: Date | null;
  readonly submittedAt: Date | null;
  readonly bouncedAt: Date | null;
  readonly emailHmac: string | null;
  readonly emailKeyId: string | null;
  readonly providerMessageId: string | null;
}

// Before a first order exists there is no row to lock. Serialize its creation
// with consent and erasure for this customer, always before taking order locks.
export async function lockCustomerConsent(
  db: Pick<Db, "query">,
  tenantId: string,
  customerId: string,
) {
  await db.query(
    "select pg_advisory_xact_lock(hashtextextended('reviews.consent:' || $1::uuid::text || ':' || $2::text, 0))",
    [tenantId, customerId],
  );
}

/**
 * Locks customer consent (Level 1, when `customerId` is provided), serializes same-order writers
 * via a per-order advisory lock (Level 1.5, covering absent rows before `INSERT ... ON CONFLICT`),
 * and locks any existing `review_request_order` row `FOR UPDATE` (Level 2) before
 * `upsertRequestOrder`, following the global lock order
 * `tenant -> tenant_redaction_gate -> lockCustomerConsent -> reviews.order -> review_request_order`.
 */
export async function lockExistingRequestOrderForUpsert(
  db: Pick<Db, "query">,
  tenantId: string,
  orderId: string,
  customerId: string | null,
): Promise<
  | {
      readonly orderId: string;
      readonly customerId: string | null;
      readonly emailHmac: string | null;
      readonly emailKeyId: string | null;
      readonly retainedEmailHmacs: readonly string[];
      readonly recipientEmailEnc: string | null;
      readonly recipientEmailEncKeyId: string | null;
      readonly hasMarketingConsent: boolean;
      readonly hasSmsConsent: boolean;
      readonly revokedAt: Date | null;
      readonly triggeredItems: readonly OrderLineItemMeta[] | null;
    }
  | undefined
> {
  if (customerId) await lockCustomerConsent(db, tenantId, customerId);
  await db.query(
    "select pg_advisory_xact_lock(hashtextextended('reviews.order:' || $1::uuid::text || ':' || $2::text, 0))",
    [tenantId, orderId],
  );
  const { rows } = await db.query<{
    orderId: string;
    customerId: string | null;
    emailHmac: string | null;
    emailKeyId: string | null;
    retainedEmailHmacs: string[];
    recipientEmailEnc: string | null;
    recipientEmailEncKeyId: string | null;
    hasMarketingConsent: boolean;
    hasSmsConsent: boolean;
    revokedAt: Date | null;
    triggeredItems: OrderLineItemMeta[] | null;
  }>(
    `select
       order_id as "orderId",
       customer_id as "customerId",
       email_hmac as "emailHmac",
       email_key_id as "emailKeyId",
       retained_email_hmacs as "retainedEmailHmacs",
       recipient_email_enc as "recipientEmailEnc",
       recipient_email_enc_key_id as "recipientEmailEncKeyId",
       has_marketing_consent as "hasMarketingConsent",
       has_sms_consent as "hasSmsConsent",
       revoked_at as "revokedAt",
       case when delivered_at is not null or fulfilled_at is not null then items end as "triggeredItems"
     from review_request_order
     where tenant_id = $1 and order_id = $2
     for update`,
    [tenantId, orderId],
  );
  return rows[0];
}

/**
 * Only the insert stores a phone. A replay keeps the stored phone while it still carries SMS
 * consent and clears it otherwise, so a phone the SMS flow or a withdrawal cleared never returns.
 */
export type OrderIdentityUpdateMode =
  "merge" | "preserve_identity" | "preserve_and_revoke" | "update_same_customer_email" | "replace";

export async function upsertRequestOrder(
  db: Pick<Db, "query">,
  input: {
    readonly tenantId: string;
    readonly orderId: string;
    readonly customerId: string | null;
    readonly emailHmac: string | null;
    readonly emailKeyId: string | null;
    readonly retainedEmailHmacs?: readonly string[];
    readonly recipientEmailEnc: string | null;
    readonly recipientEmailEncKeyId: string | null;
    readonly authorDisplayName: string | null;
    readonly hasMarketingConsent: boolean;
    readonly recipientPhoneEnc?: string | null;
    readonly recipientPhoneEncKeyId?: string | null;
    readonly hasSmsConsent?: boolean;
    readonly isTestOrder: boolean;
    readonly items: readonly OrderLineItemMeta[];
    readonly incompleteShipment?: boolean;
    readonly fulfillmentSnapshot?: boolean;
    readonly now: Date;
    /**
     * When true (customer/email is already erasure-locked under GDPR redaction), do not overwrite
     * an existing unrevoked order's stored email identity so an overlapping `orders/paid` update
     * cannot destroy prior linkage before redaction scrubs the order.
     */
    readonly preserveExistingEmail?: boolean;
    /**
     * Explicit identity-transition mode on conflict (`FINAL16-P1-01`):
     * - `"merge"`: positively linked update (same customer or same email, zero conflict) — safe to
     *   fill missing complementary fields and union `retained_email_hmacs`.
     * - `"preserve_identity"`: disjoint partial replay (e.g. guest order + ID-only replay, or
     *   ID-only order + email-only replay) with no active erasure lock/job — keep all existing
     *   identity & consent columns strictly untouched without revoking the order.
     * - `"preserve_and_revoke"`: erasure-locked or open-job conflict — keep all existing identity
     *   columns strictly untouched, fail closed on consent, and set `revoked_at`.
     * - `"update_same_customer_email"`: confirmed same-customer email change (`sameCustomerId &&
     *   emailsDiffer`, neither side locked/redacting, `FINAL18-P1-01`) — switch primary email and
     *   ciphertext to the customer's new address while UNIONing `retained_email_hmacs` so prior
     *   email erasure linkage is preserved and keeping SMS withdrawal monotonic.
     * - `"replace"`: non-preserved different-customer explicit identity conflict (neither side
     *   locked/redacting) — atomically replace all identity columns with `EXCLUDED.*` (zero
     *   cross-identity `COALESCE`).
     */
    readonly identityUpdateMode?: OrderIdentityUpdateMode;
  },
): Promise<string | null> {
  if (input.customerId) await lockCustomerConsent(db, input.tenantId, input.customerId);
  const identityMode: OrderIdentityUpdateMode =
    input.identityUpdateMode ?? (input.preserveExistingEmail ? "preserve_and_revoke" : "merge");
  const retainedHmacs = [
    ...new Set(
      [...(input.retainedEmailHmacs ?? []), ...(input.emailHmac ? [input.emailHmac] : [])].filter(
        (h): h is string => typeof h === "string" && h.length > 0,
      ),
    ),
  ];
  const { rows } = await db.query<{ rowVersion: string }>(
    `insert into review_request_order (
       tenant_id, order_id, customer_id, email_hmac, email_key_id, retained_email_hmacs,
       recipient_email_enc, recipient_email_enc_key_id, author_display_name,
       has_marketing_consent, is_test_order, items, created_at, updated_at,
       recipient_phone_enc, recipient_phone_enc_key_id, has_sms_consent
     ) values ($1, $2, $3, $4, $5, $17::text[], $6, $7, $8, $9, $10, $11::jsonb, $12, $12, $13, $14, $15)
     on conflict (tenant_id, order_id) do update set
       -- Only the initial INSERT stores a phone (FINAL17-P1-02): a replay never re-stores an
       -- incoming phone after SMS consent withdrawal or flow completion, and a different-customer
       -- replace never leaks the previous customer's stored phone to the new customer.
       recipient_phone_enc = case
         when $16 = 'preserve_and_revoke' then null
         when $16 = 'preserve_identity' then review_request_order.recipient_phone_enc
         when $16 = 'replace' and (
           review_request_order.customer_id is null
           or review_request_order.customer_id is distinct from excluded.customer_id
         ) then null
         when review_request_order.has_sms_consent and excluded.has_sms_consent
           then review_request_order.recipient_phone_enc
       end,
       recipient_phone_enc_key_id = case
         when $16 = 'preserve_and_revoke' then null
         when $16 = 'preserve_identity' then review_request_order.recipient_phone_enc_key_id
         when $16 = 'replace' and (
           review_request_order.customer_id is null
           or review_request_order.customer_id is distinct from excluded.customer_id
         ) then null
         when review_request_order.has_sms_consent and excluded.has_sms_consent
           then review_request_order.recipient_phone_enc_key_id
       end,
       has_sms_consent = case
         when $16 = 'preserve_and_revoke' then false
         when $16 = 'preserve_identity' then review_request_order.has_sms_consent
         when $16 = 'replace' and (
           review_request_order.customer_id is null
           or review_request_order.customer_id is distinct from excluded.customer_id
         ) then false
         else review_request_order.has_sms_consent and excluded.has_sms_consent
       end,
       -- FINAL12-P1-04 / FINAL16-P1-01:
       -- - preserve_* modes keep ALL existing identity columns strictly untouched.
       -- - replace mode atomically replaces ALL identity columns with EXCLUDED.* (zero COALESCE).
       -- - merge mode (positively linked) fills missing complementary fields safely.
       customer_id = case
         when $16 in ('preserve_and_revoke', 'preserve_identity')
           then review_request_order.customer_id
         when $16 = 'replace'
           then excluded.customer_id
         else coalesce(excluded.customer_id, review_request_order.customer_id)
       end,
       email_hmac = case
         when $16 in ('preserve_and_revoke', 'preserve_identity')
           then review_request_order.email_hmac
         when $16 in ('replace', 'update_same_customer_email')
           then excluded.email_hmac
         else coalesce(excluded.email_hmac, review_request_order.email_hmac)
       end,
       email_key_id = case
         when $16 in ('preserve_and_revoke', 'preserve_identity')
           then review_request_order.email_key_id
         when $16 in ('replace', 'update_same_customer_email')
           then excluded.email_key_id
         when excluded.email_hmac is not null then excluded.email_key_id
         else review_request_order.email_key_id
       end,
       -- FINAL12-P1-01 / FINAL16-P1-01 / FINAL18-P1-01 / FINAL19-P1-01:
       -- - preserve_* modes keep existing retained_email_hmacs untouched.
       -- - different-customer replace ALWAYS replaces retained_email_hmacs unconditionally with
       --   excluded.retained_email_hmacs (never unions a previous customer's historical hashes
       --   even when incoming email overlaps one of the previous customer's addresses).
       -- - same-email overlap OR confirmed same-customer email change (update_same_customer_email)
       --   UNIONs retained_email_hmacs so prior-email & retired-key erasure linkage is never lost.
       retained_email_hmacs = case
         when $16 in ('preserve_and_revoke', 'preserve_identity')
           then review_request_order.retained_email_hmacs
         when $16 = 'replace'
           then excluded.retained_email_hmacs
         when excluded.email_hmac is null
           then review_request_order.retained_email_hmacs
         when $16 = 'update_same_customer_email'
           or review_request_order.email_hmac = excluded.email_hmac
           or review_request_order.email_hmac = any(excluded.retained_email_hmacs)
           or excluded.email_hmac = any(review_request_order.retained_email_hmacs)
           or review_request_order.retained_email_hmacs && excluded.retained_email_hmacs
           then array(
             select distinct elem
             from unnest(
               review_request_order.retained_email_hmacs
               || excluded.retained_email_hmacs
               || case
                    when review_request_order.email_hmac is not null
                      then array[review_request_order.email_hmac]
                    else '{}'::text[]
                  end
               || array[excluded.email_hmac]
             ) as elem
             where elem is not null and elem <> ''
             order by elem
           )
         else excluded.retained_email_hmacs
       end,
       recipient_email_enc = case
         when $16 in ('preserve_and_revoke', 'preserve_identity')
           then review_request_order.recipient_email_enc
         when $16 in ('replace', 'update_same_customer_email')
           then excluded.recipient_email_enc
         when excluded.email_hmac is not null then excluded.recipient_email_enc
         else review_request_order.recipient_email_enc
       end,
       recipient_email_enc_key_id = case
         when $16 in ('preserve_and_revoke', 'preserve_identity')
           then review_request_order.recipient_email_enc_key_id
         when $16 in ('replace', 'update_same_customer_email')
           then excluded.recipient_email_enc_key_id
         when excluded.email_hmac is not null then excluded.recipient_email_enc_key_id
         else review_request_order.recipient_email_enc_key_id
       end,
       author_display_name = case
         when $16 in ('preserve_and_revoke', 'preserve_identity')
           then review_request_order.author_display_name
         when $16 = 'replace'
           then excluded.author_display_name
         else coalesce(excluded.author_display_name, review_request_order.author_display_name)
       end,
       has_marketing_consent = case
         when $16 = 'preserve_and_revoke' then false
         when $16 = 'preserve_identity' then review_request_order.has_marketing_consent
         -- A fulfillment snapshot may withdraw consent, never restore it.
         when $19 then review_request_order.has_marketing_consent and excluded.has_marketing_consent
         else excluded.has_marketing_consent
       end,
       revoked_at = case
         when $16 = 'preserve_and_revoke'
           then coalesce(review_request_order.revoked_at, excluded.updated_at)
         else review_request_order.revoked_at
       end,
       is_test_order = review_request_order.is_test_order or excluded.is_test_order,
       items = case
         when jsonb_array_length(excluded.items) > 0 then excluded.items
         -- A supplied list with no usable lines invalidates coverage for the whole order.
         when $18 and jsonb_array_length(review_request_order.items) > 0
           then jsonb_set(review_request_order.items, '{0,quantity}', 'null'::jsonb)
         else review_request_order.items
       end,
       updated_at = excluded.updated_at
     where review_request_order.revoked_at is null
     returning xmin::text as "rowVersion"`,
    [
      input.tenantId,
      input.orderId,
      input.customerId,
      input.emailHmac,
      input.emailKeyId,
      input.recipientEmailEnc,
      input.recipientEmailEncKeyId,
      input.authorDisplayName,
      input.hasMarketingConsent,
      input.isTestOrder,
      JSON.stringify(input.items),
      input.now,
      input.hasSmsConsent ? (input.recipientPhoneEnc ?? null) : null,
      input.hasSmsConsent ? (input.recipientPhoneEncKeyId ?? null) : null,
      input.hasSmsConsent ?? false,
      identityMode,
      retainedHmacs,
      input.incompleteShipment ?? false,
      input.fulfillmentSnapshot ?? false,
    ],
  );
  return rows[0]?.rowVersion ?? null;
}

export async function readRequestOrder(
  db: Pick<Db, "query">,
  tenantId: string,
  orderId: string,
  lock?: "share" | "update",
): Promise<ReviewRequestOrderRow | undefined> {
  const lockClause = lock === "update" ? " for update" : lock === "share" ? " for share" : "";
  const { rows } = await db.query<ReviewRequestOrderRow>(
    `select
       xmin::text as "rowVersion",
       tenant_id as "tenantId",
       order_id as "orderId",
       customer_id as "customerId",
       email_hmac as "emailHmac",
       email_key_id as "emailKeyId",
       retained_email_hmacs as "retainedEmailHmacs",
       recipient_email_enc as "recipientEmailEnc",
       recipient_email_enc_key_id as "recipientEmailEncKeyId",
       author_display_name as "authorDisplayName",
       has_marketing_consent as "hasMarketingConsent",
       recipient_phone_enc as "recipientPhoneEnc",
       recipient_phone_enc_key_id as "recipientPhoneEncKeyId",
       has_sms_consent as "hasSmsConsent",
       is_test_order as "isTestOrder",
       cancelled_at as "cancelledAt",
       fulfilled_at as "fulfilledAt",
       delivered_at as "deliveredAt",
       revoked_at as "revokedAt",
       items
     from review_request_order
     where tenant_id = $1 and order_id = $2${lockClause}`,
    [tenantId, orderId],
  );
  return rows[0];
}

function orderHasEmailHmac(order: ReviewRequestOrderRow, hmac: string): boolean {
  return order.emailHmac === hmac || order.retainedEmailHmacs.includes(hmac);
}

/**
 * Loads the live order for a verified collection-link token and enforces that previously issued
 * collection authority has not been invalidated by order ownership replacement (`FINAL18-P1-02`,
 * `FINAL19-P1-02`, `FINAL19-P1-03`):
 * 1. If the signed token carries a cryptographic `boundIdentity` (`customerId` / `emailHmac` at
 *    mint time), the live order must still belong to that customer and/or retain that email HMAC
 *    (and an empty `{ customerId: null, emailHmac: null }` binding requires a persisted `request`).
 * 2. Legacy unbound tokens (no `boundIdentity`) fail closed unless backed by a persisted,
 *    non-invalidated `request` row matching `(tenant_id, requestId, orderId)` with a non-null
 *    `email_hmac` that still belongs to the live order.
 * 3. Whenever a persisted `request` row exists for `claims.requestId`, it must belong to
 *    `claims.orderId`, must not have been invalidated (`not_requested` + `suppressed`, or
 *    `sent`/`submitted`/`bounced`/`complained` with detached `email_hmac = null`), and any stored
 *    `request.email_hmac` must still belong to the live order.
 */
export async function readAuthorizedOrderForToken(
  db: Pick<Db, "query">,
  claims: {
    readonly tenantId: string;
    readonly requestId: string;
    readonly orderId: string;
    readonly boundIdentity?: CollectionLinkIdentityBinding;
  },
  lock?: "share",
): Promise<ReviewRequestOrderRow> {
  const order = await readRequestOrder(db, claims.tenantId, claims.orderId, lock);
  if (!order || order.revokedAt !== null || order.cancelledAt !== null || order.isTestOrder) {
    throw new ReviewError("not_found");
  }
  const req = isUuid(claims.requestId)
    ? await findRequestById(db, claims.tenantId, claims.requestId)
    : undefined;
  if (claims.boundIdentity) {
    const { customerId, emailHmac } = claims.boundIdentity;
    if (customerId === null && emailHmac === null && !req) {
      throw new ReviewError("not_found");
    }
    if (customerId !== null && order.customerId !== customerId) {
      throw new ReviewError("not_found");
    }
    if (emailHmac !== null && !orderHasEmailHmac(order, emailHmac)) {
      throw new ReviewError("not_found");
    }
  } else if (!req || req.emailHmac === null) {
    throw new ReviewError("not_found");
  }
  if (req) {
    if (req.orderId !== claims.orderId) {
      throw new ReviewError("not_found");
    }
    if (req.state === "not_requested" && req.exitReason === "suppressed") {
      throw new ReviewError("not_found");
    }
    if (
      (req.state === "sent" ||
        req.state === "submitted" ||
        req.state === "bounced" ||
        req.state === "complained") &&
      req.emailHmac === null
    ) {
      throw new ReviewError("not_found");
    }
    if (req.emailHmac !== null && !orderHasEmailHmac(order, req.emailHmac)) {
      throw new ReviewError("not_found");
    }
  }
  return order;
}

export async function markOrderTimestamp(
  db: Pick<Db, "query">,
  tenantId: string,
  orderId: string,
  column: "cancelled_at" | "fulfilled_at" | "delivered_at",
  at: Date,
): Promise<void> {
  switch (column) {
    case "cancelled_at":
      await db.query(
        `update review_request_order set cancelled_at = coalesce(cancelled_at, $3), updated_at = $3
         where tenant_id = $1 and order_id = $2`,
        [tenantId, orderId, at],
      );
      return;
    case "fulfilled_at":
      await db.query(
        `update review_request_order set fulfilled_at = coalesce(fulfilled_at, $3), updated_at = $3
         where tenant_id = $1 and order_id = $2`,
        [tenantId, orderId, at],
      );
      return;
    case "delivered_at":
      await db.query(
        `update review_request_order set delivered_at = coalesce(delivered_at, $3), updated_at = $3
         where tenant_id = $1 and order_id = $2`,
        [tenantId, orderId, at],
      );
      return;
  }
}

async function lockCustomerOrders(db: Db, tenantId: string, customerId: string) {
  const { rows } = await db.query<{ revoked: boolean; installed: boolean }>(
    `select o.revoked_at is not null as revoked, t.uninstalled_at is null as installed
     from review_request_order o join tenant t on t.id=o.tenant_id
     where o.tenant_id=$1 and o.customer_id=$2
     order by o.order_id for update of o`,
    [tenantId, customerId],
  );
  return rows;
}

export async function applyCustomerConsentUpdate(
  db: Db,
  tenantId: string,
  customerId: string,
  subscribed: boolean,
  now: Date,
  consentAt: Date | null,
  source: "host" | "relay" | "bound_relay" = "host",
): Promise<void> {
  // Take the same locks for both sources before reading withdrawals. A separate
  // statement after the wait sees the winning transaction's committed suppression.
  await lockCustomerConsent(db, tenantId, customerId);
  const orders = await lockCustomerOrders(db, tenantId, customerId);
  if (source !== "host") {
    if (!orders.length && source !== "bound_relay") throw new ReviewError("not_found");
    if (orders.length && !orders.some((order) => order.installed && !order.revoked)) {
      throw new ReviewError("not_found");
    }
    const erased = await db.query(
      "select 1 from suppression where tenant_id=$1 and customer_id=$2 and erasure_locked limit 1",
      [tenantId, customerId],
    );
    if (erased.rowCount) return;
  }
  if (subscribed) {
    if (
      !consentAt ||
      !Number.isFinite(consentAt.getTime()) ||
      consentAt > now ||
      orders.some((order) => order.revoked || !order.installed)
    ) {
      return;
    }
    const blocked = await db.query(
      `select 1 from suppression
       where tenant_id=$1 and customer_id=$2 and reason='host_consent'
         and (erasure_locked or at >= $3) limit 1`,
      [tenantId, customerId, consentAt],
    );
    if (blocked.rowCount) return;
    await clearHostConsentSuppressions(db, tenantId, customerId, consentAt);
  } else {
    await insertLegacySuppression(db, {
      tenantId,
      emailHmac: null,
      emailKeyId: null,
      customerId,
      reason: "host_consent",
      at: now,
    });
  }
  await updateCustomerConsentOnOrders(db, tenantId, customerId, subscribed, now);
}

/**
 * A customer withdrew SMS consent: no order of theirs may be texted, so every one loses its SMS
 * consent and its stored phone. Takes the customer consent lock that order intake takes.
 */
export async function withdrawCustomerSmsConsent(
  db: Pick<Db, "query">,
  tenantId: string,
  customerId: string,
  now: Date,
): Promise<void> {
  await lockCustomerConsent(db, tenantId, customerId);
  await db.query(
    `update review_request_order
     set has_sms_consent = false, recipient_phone_enc = null, recipient_phone_enc_key_id = null,
         updated_at = $3
     where tenant_id = $1 and customer_id = $2`,
    [tenantId, customerId, now],
  );
}

async function updateCustomerConsentOnOrders(
  db: Pick<Db, "query">,
  tenantId: string,
  customerId: string,
  subscribed: boolean,
  now: Date,
): Promise<void> {
  await db.query(
    `update review_request_order set has_marketing_consent = $3, updated_at = $4
     where tenant_id = $1 and customer_id = $2`,
    [tenantId, customerId, subscribed, now],
  );
}

export interface RedactionTargetRow {
  readonly orderId: string;
  readonly emailHmac: string | null;
  readonly emailKeyId: string | null;
  readonly retainedEmailHmacs: readonly string[];
  readonly recipientEmailEnc: string | null;
  readonly recipientEmailEncKeyId: string | null;
}

/**
 * Marks every order row for a redacted customer (and any explicitly listed order) as revoked, and
 * returns the still-encrypted recipient emails so the caller can erase email-only reviews and
 * tombstone the addresses BEFORE the rows are scrubbed.
 */
export async function revokeRequestOrdersForRedaction(
  db: Pick<Db, "query">,
  tenantId: string,
  customerId: string,
  orderIds: readonly string[],
  now: Date,
): Promise<RedactionTargetRow[]> {
  await lockCustomerConsent(db, tenantId, customerId);
  const { rows } = await db.query<RedactionTargetRow>(
    `update review_request_order
     set revoked_at = coalesce(revoked_at, $4), updated_at = $4
     where tenant_id = $1 and (customer_id = $2 or order_id = any($3::text[]))
     returning
       order_id as "orderId",
       email_hmac as "emailHmac",
       email_key_id as "emailKeyId",
       retained_email_hmacs as "retainedEmailHmacs",
       recipient_email_enc as "recipientEmailEnc",
       recipient_email_enc_key_id as "recipientEmailEncKeyId"`,
    [tenantId, customerId, [...orderIds], now],
  );
  return rows;
}

/** Longer than the 60 days a review link works, because submitting through it reads the address. */
const RECIPIENT_EMAIL_KEEP_DAYS = 90;
/** Limit for an order that never ships, whose request would otherwise wait for ever. */
const RECIPIENT_EMAIL_MAX_DAYS = 365;

/**
 * Deletes stored buyer addresses and phones that no review request needs any more, and returns how many orders it
 * cleared. They go 90 days after the order's last email (or after the order, when none was sent) once no email is
 * due, and always after 365 days. The keyed hash stays: suppression and the repeat-request check use it.
 */
export async function clearExpiredRecipientEmails(
  db: Db,
  tenantId: string,
  now: Date,
  limit: number,
  keyring?: Keyring,
): Promise<number> {
  // Strict global lock DAG (matching `scrubExpiredRecipients`):
  // Level 0:   tenant (FOR SHARE via lockTenantState)
  // Level 0.5: tenant_redaction_gate (SHARED — serializes cleanly against L0.5 EXCLUSIVE redaction)
  // Level 2:   review_request_order (ORDER BY order_id ASC LIMIT $4 FOR UPDATE SKIP LOCKED)
  const state = await lockTenantState(db, tenantId);
  if (!state || state === "redacting") return 0;
  await lockTenantRedactionGateShared(db, tenantId);

  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);
  const keepBefore = daysAgo(RECIPIENT_EMAIL_KEEP_DAYS);
  const maxBefore = daysAgo(RECIPIENT_EMAIL_MAX_DAYS);
  const heldKeyIds = keyring
    ? [...new Set([keyring.currentKeyId(tenantId), ...keyring.keyIds()])]
    : [];

  if (!keyring || heldKeyIds.length <= 1) {
    const { rowCount } = await db.query(
      `with candidates as materialized (
         select o.order_id
         from review_request_order o
         where o.tenant_id = $1
           and (o.recipient_email_enc is not null or o.recipient_phone_enc is not null)
           and (
             o.created_at < $3
             or (
               o.created_at < $2
               and (
                 o.fulfilled_at is not null or o.delivered_at is not null
                 or o.cancelled_at is not null or o.revoked_at is not null
               )
               and not exists (
                 select 1 from request r
                 where r.tenant_id = o.tenant_id and r.order_id = o.order_id
                   and (r.state in ('waiting_for_trigger', 'scheduled') or r.sent_at >= $2)
               )
             )
           )
         order by o.order_id asc
         limit $4
         for update skip locked
       )
       update review_request_order as o
       set recipient_email_enc = null, recipient_email_enc_key_id = null,
           recipient_phone_enc = null, recipient_phone_enc_key_id = null,
           retained_email_hmacs = case
             when o.email_hmac is not null and not (o.email_hmac = any(o.retained_email_hmacs))
               then array_append(o.retained_email_hmacs, o.email_hmac)
             else o.retained_email_hmacs
           end
       from candidates c
       where o.tenant_id = $1 and o.order_id = c.order_id`,
      [tenantId, keepBefore, maxBefore, limit],
    );
    return rowCount ?? 0;
  }

  const { rows: candidates } = await db.query<{
    orderId: string;
    emailHmac: string | null;
    retainedEmailHmacs: string[];
    recipientEmailEnc: string | null;
    recipientEmailEncKeyId: string | null;
  }>(
    `select
       o.order_id as "orderId",
       o.email_hmac as "emailHmac",
       o.retained_email_hmacs as "retainedEmailHmacs",
       o.recipient_email_enc as "recipientEmailEnc",
       o.recipient_email_enc_key_id as "recipientEmailEncKeyId"
     from review_request_order o
     where o.tenant_id = $1
       and (o.recipient_email_enc is not null or o.recipient_phone_enc is not null)
       and (
         o.created_at < $3
         or (
           o.created_at < $2
           and (
             o.fulfilled_at is not null or o.delivered_at is not null
             or o.cancelled_at is not null or o.revoked_at is not null
           )
           and not exists (
             select 1 from request r
             where r.tenant_id = o.tenant_id and r.order_id = o.order_id
               and (r.state in ('waiting_for_trigger', 'scheduled') or r.sent_at >= $2)
           )
         )
       )
     order by o.order_id asc
     limit $4
     for update skip locked`,
    [tenantId, keepBefore, maxBefore, limit],
  );
  if (candidates.length === 0) return 0;

  const orderIds: string[] = [];
  const hmacsJson: string[] = [];
  for (const row of candidates) {
    const merged = new Set<string>(
      (row.retainedEmailHmacs ?? []).filter(
        (h): h is string => typeof h === "string" && h.length > 0,
      ),
    );
    if (row.emailHmac) merged.add(row.emailHmac);
    if (row.recipientEmailEnc && row.recipientEmailEncKeyId) {
      try {
        const plain = decryptTenantText(
          keyring,
          tenantId,
          "order_pii",
          row.recipientEmailEncKeyId,
          row.recipientEmailEnc,
        )
          .trim()
          .toLowerCase();
        if (plain) {
          for (const derived of emailHmacsForAllKeys(keyring, tenantId, plain)) {
            merged.add(derived.hmac);
          }
        }
      } catch {
        // Ciphertext unreadable under current keyring: retain existing HMACs.
      }
    }
    orderIds.push(row.orderId);
    hmacsJson.push(JSON.stringify([...merged]));
  }
  const { rowCount } = await db.query(
    `update review_request_order as o
     set recipient_email_enc = null,
         recipient_email_enc_key_id = null,
         recipient_phone_enc = null,
         recipient_phone_enc_key_id = null,
         retained_email_hmacs = coalesce(
           (select array_agg(elem) from jsonb_array_elements_text(u.hmacs_json) as elem),
           '{}'::text[]
         )
     from unnest($2::text[], $3::jsonb[]) as u(order_id, hmacs_json)
     where o.tenant_id = $1 and o.order_id = u.order_id`,
    [tenantId, orderIds, hmacsJson],
  );
  return rowCount ?? 0;
}

export async function distinctEmailKeyIdsForRequests(
  db: Pick<Db, "query">,
  tenantId: string,
): Promise<string[]> {
  const { rows } = await db.query<{ keyId: string }>(
    `select distinct email_key_id as "keyId" from review_request_order
       where tenant_id = $1 and email_key_id is not null
     union
     select distinct email_key_id as "keyId" from request
       where tenant_id = $1 and email_key_id is not null`,
    [tenantId],
  );
  return rows.map((r) => r.keyId);
}

export async function captureRedactionTargetsInTx(
  db: Pick<Db, "query">,
  tenantId: string,
  customerId: string,
  input: { readonly orderIds: readonly string[]; readonly emailHmacs: readonly string[] },
): Promise<{
  readonly orders: readonly RedactionTargetRow[];
  readonly requestHmacs: readonly {
    readonly emailHmac: string;
    readonly emailKeyId: string | null;
  }[];
}> {
  await lockCustomerConsent(db, tenantId, customerId);
  const { rows: orders } = await db.query<RedactionTargetRow>(
    `select
       order_id as "orderId",
       email_hmac as "emailHmac",
       email_key_id as "emailKeyId",
       retained_email_hmacs as "retainedEmailHmacs",
       recipient_email_enc as "recipientEmailEnc",
       recipient_email_enc_key_id as "recipientEmailEncKeyId"
     from review_request_order
     where tenant_id = $1
       and (
         customer_id = $2
         or order_id = any($3::text[])
         or email_hmac = any($4::text[])
         or retained_email_hmacs && $4::text[]
       )
     order by order_id asc
     for update`,
    [tenantId, customerId, [...input.orderIds], [...input.emailHmacs]],
  );
  const allOrderIds = [...new Set([...input.orderIds, ...orders.map((row) => row.orderId)])];
  const { rows: requestHmacs } =
    allOrderIds.length > 0 || input.emailHmacs.length > 0
      ? await db.query<{ emailHmac: string; emailKeyId: string | null }>(
          `select email_hmac as "emailHmac", email_key_id as "emailKeyId"
           from request
           where tenant_id = $1
             and email_hmac is not null
             and (
               order_id = any($2::text[])
               or email_hmac = any($3::text[])
             )
           order by id asc
           for update`,
          [tenantId, allOrderIds, [...input.emailHmacs]],
        )
      : { rows: [] };
  return { orders, requestHmacs };
}

export async function scrubRequestOrdersForCustomer(
  db: Pick<Db, "query">,
  tenantId: string,
  customerId: string,
  now: Date,
  extra: {
    readonly orderIds?: readonly string[];
    readonly emailHmacs?: readonly string[];
    /**
     * When provided, restricts the scrub UPDATE strictly to rows already locked `FOR UPDATE` in
     * deterministic `order_id ASC` order by `captureRedactionTargetsInTx`, guaranteeing we never
     * scrub an uncaptured late order or acquire an out-of-order row lock.
     */
    readonly onlyOrderIds?: readonly string[];
  } = {},
): Promise<string[]> {
  await lockCustomerConsent(db, tenantId, customerId);
  if (extra.onlyOrderIds !== undefined) {
    if (extra.onlyOrderIds.length === 0) return [];
    const { rows } = await db.query<{ orderId: string }>(
      `update review_request_order
       set customer_id = null,
           email_hmac = null,
           email_key_id = null,
           retained_email_hmacs = '{}'::text[],
           recipient_email_enc = null,
           recipient_email_enc_key_id = null,
           recipient_phone_enc = null,
           recipient_phone_enc_key_id = null,
           has_sms_consent = false,
           author_display_name = null,
           has_marketing_consent = false,
           revoked_at = coalesce(revoked_at, $2),
           updated_at = $2
       where tenant_id = $1 and order_id = any($3::text[])
       returning order_id as "orderId"`,
      [tenantId, now, [...extra.onlyOrderIds]],
    );
    return rows.map((r) => r.orderId);
  }
  const { rows } = await db.query<{ orderId: string; emailHmac: string | null }>(
    `update review_request_order
     set customer_id = null,
         email_hmac = null,
         email_key_id = null,
         retained_email_hmacs = '{}'::text[],
         recipient_email_enc = null,
         recipient_email_enc_key_id = null,
         recipient_phone_enc = null,
         recipient_phone_enc_key_id = null,
         has_sms_consent = false,
         author_display_name = null,
         has_marketing_consent = false,
         revoked_at = coalesce(revoked_at, $3),
         updated_at = $3
     where tenant_id = $1
       and (
         customer_id = $2
         or order_id = any($4::text[])
         or email_hmac = any($5::text[])
         or retained_email_hmacs && $5::text[]
       )
     returning order_id as "orderId", email_hmac as "emailHmac"`,
    [tenantId, customerId, now, [...(extra.orderIds ?? [])], [...(extra.emailHmacs ?? [])]],
  );
  return rows.map((r) => r.orderId);
}

export async function scrubRequestsForRedaction(
  db: Pick<Db, "query">,
  tenantId: string,
  input: { readonly orderIds: readonly string[]; readonly emailHmacs: readonly string[] },
): Promise<void> {
  if (input.orderIds.length === 0 && input.emailHmacs.length === 0) return;
  // The sender hashes recipients separately. After an address change or retention expiry,
  // the request key can be the only remaining link to its invitation receipt.
  await db.query(
    `with scrubbed as (
       update request
       set email_hmac = null,
           email_key_id = null,
           provider_message_id = null
       where tenant_id = $1
         and (
           order_id = any($2::text[])
           or email_hmac = any($3::text[])
         )
       returning tenant_id, id, step
     )
     delete from mail_send_idempotency s using scrubbed r
     where s.tenant_id = $1
       and s.tenant_id = r.tenant_id
       and s.scoped_key = r.tenant_id::text || ':reviews:' || r.id::text || ':' || r.step::text`,
    [tenantId, [...input.orderIds], [...input.emailHmacs]],
  );
}

/**
 * Clears only the `host_consent` opt-out rows a consent webhook wrote for this customer (customer-keyed,
 * no email hash), so a buyer can opt back in. Never touches `unsubscribe`, `bounce`, or `complaint`
 * rows, the `mail_suppression_v2` store, or the redact-written rows of an erased customer.
 */
async function clearHostConsentSuppressions(
  db: Pick<Db, "query">,
  tenantId: string,
  customerId: string,
  consentAt: Date,
): Promise<number> {
  const { rowCount } = await db.query(
    `delete from suppression s
     where s.tenant_id = $1
       and s.customer_id = $2
       and s.reason = 'host_consent'
       and s.at < $3
       and s.email_hmac is null
       and not s.erasure_locked
       and not exists (
         select 1 from review_request_order o
         where o.tenant_id = s.tenant_id and o.customer_id = s.customer_id and o.revoked_at is not null
       )`,
    [tenantId, customerId, consentAt],
  );
  return rowCount ?? 0;
}

/** Persists `app/uninstalled` on the tenant row and on the host install, if any. */
export async function markTenantUninstalled(
  db: Pick<Db, "query">,
  tenantId: string,
  now: Date,
): Promise<void> {
  await db.query("update tenant set uninstalled_at = coalesce(uninstalled_at, $2) where id = $1", [
    tenantId,
    now,
  ]);
  await db.query(
    `update host_install
     set install_state = 'uninstalled', uninstalled_at = coalesce(uninstalled_at, $2), updated_at = $2
     where tenant_id = $1`,
    [tenantId, now],
  );
}

export async function cancelOpenRequestsForTenant(
  db: Pick<Db, "query">,
  tenantId: string,
  exitReason: RequestExitReason,
): Promise<number> {
  const { rowCount } = await db.query(
    `update request set state = 'not_requested', exit_reason = $2
     where tenant_id = $1 and state in ('waiting_for_trigger', 'scheduled')`,
    [tenantId, exitReason],
  );
  return rowCount ?? 0;
}

/**
 * Claims the per-buyer dedup window for a first request by stamping `sent_at` while the caller
 * holds the buyer advisory lock; a concurrent worker for another order then sees it. A request
 * that already left the open states is never stamped.
 */
export async function claimRequestSend(
  db: Pick<Db, "query">,
  tenantId: string,
  requestId: string,
  at: Date,
): Promise<void> {
  await db.query(
    `update request set sent_at = coalesce(sent_at, $3)
     where tenant_id = $1 and id = $2 and state in ('scheduled', 'waiting_for_trigger')`,
    [tenantId, requestId, at],
  );
}

/** Refusal clears the claim and any provisional submission without changing a confirmed send. */
export async function releaseRequestSendClaim(
  db: Pick<Db, "query">,
  tenantId: string,
  requestId: string,
): Promise<void> {
  await db.query(
    `update request set sent_at = null, submitted_at = null
     where tenant_id = $1 and id = $2 and state in ('scheduled', 'waiting_for_trigger', 'not_requested')`,
    [tenantId, requestId],
  );
}

export async function findRequestByOrderStep(
  db: Pick<Db, "query">,
  tenantId: string,
  orderId: string,
  step: RequestStep,
): Promise<RequestRow | undefined> {
  const { rows } = await db.query<RequestRow>(
    `select
       id, tenant_id as "tenantId", order_id as "orderId", line_item_ids as "lineItemIds",
       policy_version as "policyVersion", step, state, exit_reason as "exitReason",
       scheduled_at as "scheduledAt", sent_at as "sentAt", delivered_at as "deliveredAt",
       opened_at as "openedAt", clicked_at as "clickedAt", submitted_at as "submittedAt",
       bounced_at as "bouncedAt", email_hmac as "emailHmac", email_key_id as "emailKeyId",
       provider_message_id as "providerMessageId"
     from request
     where tenant_id = $1 and order_id = $2 and step = $3`,
    [tenantId, orderId, step],
  );
  return rows[0];
}

export async function findRequestById(
  db: Pick<Db, "query">,
  tenantId: string,
  requestId: string,
  lock?: "update",
): Promise<RequestRow | undefined> {
  const { rows } = await db.query<RequestRow>(
    `select
       id, tenant_id as "tenantId", order_id as "orderId", line_item_ids as "lineItemIds",
       policy_version as "policyVersion", step, state, exit_reason as "exitReason",
       scheduled_at as "scheduledAt", sent_at as "sentAt", delivered_at as "deliveredAt",
       opened_at as "openedAt", clicked_at as "clickedAt", submitted_at as "submittedAt",
       bounced_at as "bouncedAt", email_hmac as "emailHmac", email_key_id as "emailKeyId",
       provider_message_id as "providerMessageId"
     from request
     where tenant_id = $1 and id = $2${lock === "update" ? " for update" : ""}`,
    [tenantId, requestId],
  );
  return rows[0];
}

export async function insertRequestRow(
  db: Pick<Db, "query">,
  input: {
    readonly tenantId: string;
    readonly orderId: string;
    readonly lineItemIds: readonly string[];
    readonly policyVersion: number | null;
    readonly step: RequestStep;
    readonly state: RequestState;
    readonly exitReason: RequestExitReason | null;
    readonly scheduledAt: Date | null;
    readonly emailHmac: string | null;
    readonly emailKeyId: string | null;
  },
): Promise<RequestRow> {
  const { rows } = await db.query<RequestRow>(
    `insert into request (
       tenant_id, order_id, line_item_ids, policy_version, step, state, exit_reason,
       scheduled_at, email_hmac, email_key_id
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (tenant_id, order_id, step) do nothing
     returning
       id, tenant_id as "tenantId", order_id as "orderId", line_item_ids as "lineItemIds",
       policy_version as "policyVersion", step, state, exit_reason as "exitReason",
       scheduled_at as "scheduledAt", sent_at as "sentAt", delivered_at as "deliveredAt",
       opened_at as "openedAt", clicked_at as "clickedAt", submitted_at as "submittedAt",
       bounced_at as "bouncedAt", email_hmac as "emailHmac", email_key_id as "emailKeyId",
       provider_message_id as "providerMessageId"`,
    [
      input.tenantId,
      input.orderId,
      input.lineItemIds,
      input.policyVersion,
      input.step,
      input.state,
      input.exitReason,
      input.scheduledAt,
      input.emailHmac,
      input.emailKeyId,
    ],
  );
  if (rows[0]) return rows[0];
  return (await findRequestByOrderStep(db, input.tenantId, input.orderId, input.step))!;
}

export async function updateRequestState(
  db: Pick<Db, "query">,
  input: {
    readonly tenantId: string;
    readonly requestId: string;
    readonly state: RequestState;
    readonly exitReason: RequestExitReason | null;
    readonly scheduledAt?: Date | null;
    readonly sentAt?: Date | null;
    readonly submittedAt?: Date | null;
    readonly bouncedAt?: Date | null;
    readonly providerMessageId?: string | null;
  },
): Promise<void> {
  await db.query(
    `update request
     set state = $3,
         exit_reason = $4,
         scheduled_at = coalesce($5, scheduled_at),
         sent_at = coalesce($6, sent_at),
         submitted_at = coalesce($7, submitted_at),
         bounced_at = coalesce($8, bounced_at),
         provider_message_id = coalesce($9, provider_message_id)
     where tenant_id = $1 and id = $2`,
    [
      input.tenantId,
      input.requestId,
      input.state,
      input.exitReason,
      input.scheduledAt ?? null,
      input.sentAt ?? null,
      input.submittedAt ?? null,
      input.bouncedAt ?? null,
      input.providerMessageId ?? null,
    ],
  );
}

export type RequestEngagement = "delivered" | "opened" | "clicked";

const ENGAGEMENT_COLUMN: Readonly<Record<RequestEngagement, string>> = {
  delivered: "delivered_at",
  opened: "opened_at",
  clicked: "clicked_at",
};

/** Stamps the first request of an order. The first stamp wins; repeats change nothing. */
export async function markRequestEngagement(
  db: Pick<Db, "query">,
  tenantId: string,
  orderId: string,
  kind: RequestEngagement,
  at: Date,
): Promise<void> {
  const column = ENGAGEMENT_COLUMN[kind];
  await db.query(
    `update request set ${column} = $3
     where tenant_id = $1 and order_id = $2 and step = 'first' and ${column} is null`,
    [tenantId, orderId, at],
  );
}

/**
 * Stamps the request whose email the provider reported on, at any step, and returns whether one
 * matched. Analytics only: no step waits for an open or a click.
 */
export async function markRequestEngagementByMessageId(
  db: Pick<Db, "query">,
  tenantId: string,
  providerMessageId: string,
  kind: RequestEngagement,
  at: Date,
): Promise<boolean> {
  const column = ENGAGEMENT_COLUMN[kind];
  const { rowCount } = await db.query(
    `update request set ${column} = coalesce(${column}, $3)
     where tenant_id = $1 and provider_message_id = $2`,
    [tenantId, providerMessageId, at],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Message IDs have a non-unique tenant index. Refuse ambiguity before filtering
 * on the recipient or prior bounces. Only SES has a unique transport label.
 * A legacy Resend receipt cannot distinguish direct sends from other adapters.
 */
export async function markRequestBounceByMessageId(
  db: Pick<Db, "query">,
  tenantId: string,
  provider: "resend" | "ses_tenant",
  providerMessageId: string,
  recipientHash: string,
  at: Date,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `with matches as (
       select id from request where tenant_id=$1 and provider_message_id=$2 limit 2
     )
     update request r set bounced_at=$5
     from matches m, mail_send_idempotency s
     where (select count(*) from matches)=1 and r.id=m.id
       and r.tenant_id=$1 and r.provider_message_id=$2 and r.bounced_at is null
       and r.sent_at is not null and r.email_hmac is not null
       and s.tenant_id=r.tenant_id
       and s.scoped_key=r.tenant_id::text || ':reviews:' || r.id::text || ':' || r.step::text
       and s.record @> '{"state":"completed","result":{"ok":true,"status":"sent"}}'
       and s.record->>'workspaceId'=r.tenant_id::text
       and s.record->>'recipientEmailHmac'=$4
       and s.record->>'provider'=$3 and s.record#>>'{result,provider}'=$3
       and s.record#>>'{result,providerMessageId}'=$2
       and ($3='ses_tenant' or s.record#>>'{result,invitationAdapter}'=$3)`,
    [tenantId, providerMessageId, provider, recipientHash, at],
  );
  return rowCount === 1;
}

export async function listRequestsForOrder(
  db: Pick<Db, "query">,
  tenantId: string,
  orderId: string,
): Promise<RequestRow[]> {
  const { rows } = await db.query<RequestRow>(
    `select
       id, tenant_id as "tenantId", order_id as "orderId", line_item_ids as "lineItemIds",
       policy_version as "policyVersion", step, state, exit_reason as "exitReason",
       scheduled_at as "scheduledAt", sent_at as "sentAt", delivered_at as "deliveredAt",
       opened_at as "openedAt", clicked_at as "clickedAt", submitted_at as "submittedAt",
       bounced_at as "bouncedAt", email_hmac as "emailHmac", email_key_id as "emailKeyId",
       provider_message_id as "providerMessageId"
     from request
     where tenant_id = $1 and order_id = $2
     order by step`,
    [tenantId, orderId],
  );
  return rows;
}

export async function hasRecentSentRequest(
  db: Pick<Db, "query">,
  tenantId: string,
  emailHmac: string,
  since: Date,
  excludeOrderId: string,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `select 1 from request
     where tenant_id = $1
       and email_hmac = $2
       and order_id <> $4
       and sent_at is not null
       and sent_at >= $3
     limit 1`,
    [tenantId, emailHmac, since, excludeOrderId],
  );
  return (rowCount ?? 0) > 0;
}

/** A signed-link review can cover any product on this order, including one beyond the invitation cap. */
export async function hasOrderReviewForInvitation(
  db: Pick<Db, "query">,
  tenantId: string,
  orderId: string,
  productIds: readonly string[],
): Promise<boolean> {
  const { rowCount } = await db.query(
    `select 1 from review where tenant_id=$1 and order_id=$2 and state <> 'erased'
       and product_id is not null
       and (verification_method='signed_link' or product_id = any($3::text[]))
     limit 1`,
    [tenantId, orderId, productIds],
  );
  return (rowCount ?? 0) > 0;
}

export async function hasExistingReviewForProducts(
  db: Pick<Db, "query">,
  tenantId: string,
  emailHmac: string | null,
  customerId: string | null,
  productIds: readonly string[],
): Promise<boolean> {
  if (productIds.length === 0 || (!emailHmac && !customerId)) return false;
  const { rowCount } = await db.query(
    `select 1 from review
     where tenant_id = $1
       and state <> 'erased'
       and product_id = any($2::text[])
       and (
         ($3::text is not null and author_email_hmac = $3)
         or ($4::text is not null and author_customer_id = $4)
       )
     limit 1`,
    [tenantId, productIds, emailHmac, customerId],
  );
  return (rowCount ?? 0) > 0;
}

export async function insertLegacySuppression(
  db: Pick<Db, "query">,
  input: {
    readonly tenantId: string;
    readonly emailHmac: string | null;
    readonly emailKeyId: string | null;
    readonly customerId: string | null;
    readonly reason: "unsubscribe" | "bounce" | "complaint" | "host_consent";
    readonly at: Date;
    readonly erasureLocked?: boolean;
  },
): Promise<void> {
  if (!input.emailHmac && !input.customerId) return;
  await db.query(
    `insert into suppression (tenant_id, email_hmac, email_key_id, customer_id, reason, at, erasure_locked)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      input.tenantId,
      input.emailHmac,
      input.emailKeyId,
      input.customerId,
      input.reason,
      input.at,
      input.erasureLocked ?? false,
    ],
  );
}

/** An address can be unsubscribed before it has a suppression row to lock. */
export async function lockInvitationAddress(db: Db, tenantId: string, senderHash: string) {
  await db.query(
    "select pg_advisory_xact_lock(hashtextextended($1::uuid::text || ':invitation-address:' || $2, 0))",
    [tenantId, senderHash],
  );
}

/**
 * Checks both suppression stores on the caller's own connection (never a second pool client):
 * the legacy `suppression` table by keyring email HMAC or customer, and `mail_suppression_v2` by
 * the keyring HMAC or, when given, the sender-port workspace HMAC it is keyed by.
 */
export async function isSuppressedInDb(
  db: Pick<Db, "query">,
  tenantId: string,
  emailHmac: string | readonly string[] | null,
  customerId: string | null,
  senderEmailHmac?: string | null,
): Promise<boolean> {
  const emailHmacs = [
    ...new Set(
      (Array.isArray(emailHmac) ? emailHmac : emailHmac ? [emailHmac] : []).filter(
        (h): h is string => typeof h === "string" && h.length > 0,
      ),
    ),
  ];
  if (emailHmacs.length === 0 && !customerId && !senderEmailHmac) return false;
  const legacy = await db.query(
    `select 1 from suppression
     where tenant_id = $1
       and (
         (cardinality($2::text[]) > 0 and email_hmac = any($2::text[]))
         or ($3::text is not null and customer_id = $3)
       )
     limit 1`,
    [tenantId, emailHmacs, customerId],
  );
  if ((legacy.rowCount ?? 0) > 0) return true;
  const hashes = [...new Set([...emailHmacs, ...(senderEmailHmac ? [senderEmailHmac] : [])])];
  if (hashes.length === 0) return false;
  const v2 = await db.query(
    `select 1 from mail_suppression_v2 where tenant_id = $1 and email_hmac = any($2::text[]) limit 1`,
    [tenantId, hashes],
  );
  return (v2.rowCount ?? 0) > 0;
}

export async function cancelOpenRequestsForEmailOrCustomer(
  db: Pick<Db, "query">,
  tenantId: string,
  emailHmac: string | null,
  customerId: string | null,
  exitReason: RequestExitReason,
): Promise<number> {
  const { rowCount } = await db.query(
    `update request r
     set state = 'not_requested', exit_reason = $4
     where r.tenant_id = $1
       and r.state in ('waiting_for_trigger', 'scheduled')
       and (
         ($2::text is not null and r.email_hmac = $2)
         or ($3::text is not null and exists (
           select 1 from review_request_order o
           where o.tenant_id = r.tenant_id and o.order_id = r.order_id and o.customer_id = $3
         ))
       )`,
    [tenantId, emailHmac, customerId, exitReason],
  );
  return rowCount ?? 0;
}

export async function incrementCollectionSubmitRate(
  db: Pick<Db, "query">,
  input: {
    readonly tenantId: string;
    readonly requestId: string;
    readonly productId: string;
    readonly dayUtc: string;
    readonly maxPerDay: number;
  },
): Promise<{ readonly allowed: boolean; readonly count: number }> {
  const { rows } = await db.query<{ submit_count: number }>(
    `insert into collection_submit_rate (tenant_id, request_id, product_id, day_utc, submit_count)
     values ($1, $2, $3, $4::date, 1)
     on conflict (tenant_id, request_id, product_id, day_utc) do update
       set submit_count = collection_submit_rate.submit_count + 1
       where collection_submit_rate.submit_count < $5
     returning submit_count`,
    [input.tenantId, input.requestId, input.productId, input.dayUtc, input.maxPerDay],
  );
  if (!rows[0]) {
    return { allowed: false, count: input.maxPerDay };
  }
  return { allowed: true, count: rows[0].submit_count };
}

export async function findReviewByOrderAndProduct(
  db: Pick<Db, "query">,
  tenantId: string,
  orderId: string,
  productId: string,
): Promise<
  { readonly id: string; readonly state: string; readonly variantId: string | null } | undefined
> {
  const { rows } = await db.query<{ id: string; state: string; variantId: string | null }>(
    `select id, state, variant_id as "variantId" from review
     where tenant_id = $1 and order_id = $2 and product_id = $3 and state <> 'erased'
     order by created_at asc
     limit 1`,
    [tenantId, orderId, productId],
  );
  return rows[0];
}

interface OrderProductReview {
  readonly id: string;
  readonly state: string;
  readonly variantId: string | null;
  readonly offerRef: string | null;
  readonly awardBlocked: boolean;
}

export async function findReviewsByOrderAndProducts(
  db: Pick<Db, "query">,
  tenantId: string,
  orderId: string,
  productIds: readonly string[],
): Promise<ReadonlyMap<string, OrderProductReview>> {
  if (productIds.length === 0) return new Map();
  const uniqueIds = [...new Set(productIds)];
  const { rows } = await db.query<OrderProductReview & { productId: string }>(
    `select distinct on (product_id) product_id as "productId", id, state, variant_id as "variantId",
       incentive ->> 'offerRef' as "offerRef",
       (incentive ? 'awardBlocked' or exists (
          select 1 from incentive_issuance i where i.tenant_id=r.tenant_id and i.review_id=r.id
       )) as "awardBlocked"
     from review r
     where tenant_id = $1 and order_id = $2 and product_id = any($3::text[]) and state <> 'erased'
     order by product_id, created_at asc`,
    [tenantId, orderId, uniqueIds],
  );
  return new Map(rows.map(({ productId, ...review }) => [productId, review]));
}

export async function countMediaForReview(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
  kind?: "image" | "video",
): Promise<number> {
  const { rows } = kind
    ? await db.query<{ n: string }>(
        "select count(*)::text as n from review_media where tenant_id = $1 and review_id = $2 and kind = $3",
        [tenantId, reviewId, kind],
      )
    : await db.query<{ n: string }>(
        "select count(*)::text as n from review_media where tenant_id = $1 and review_id = $2",
        [tenantId, reviewId],
      );
  return Number(rows[0]?.n ?? 0);
}

export async function insertSanitizedMedia(
  db: Pick<Db, "query">,
  input: {
    readonly tenantId: string;
    readonly reviewId: string;
    readonly kind?: "image" | "video";
    readonly status?: "pending" | "published";
    readonly requiresMediaApproval?: boolean;
    readonly storageKey: string;
    readonly mimeType: string;
    readonly byteLength: number;
    readonly sha256: string;
    readonly width: number | null;
    readonly height: number | null;
    readonly now: Date;
  },
): Promise<{ readonly mediaId: string; readonly storageKey: string }> {
  const kind = input.kind ?? "image";
  const media = await db.query<{ id: string }>(
    `insert into review_media (tenant_id, review_id, kind, storage_key, status, width, height, requires_media_approval)
     values ($1, $2, $3, $4, $7, $5, $6, $8)
     returning id`,
    [
      input.tenantId,
      input.reviewId,
      kind,
      input.storageKey,
      input.width,
      input.height,
      input.requiresMediaApproval ? "pending" : (input.status ?? "pending"),
      input.requiresMediaApproval ?? false,
    ],
  );
  const mediaId = media.rows[0]!.id;
  await db.query(
    `insert into review_media_blob (tenant_id, media_id, storage_key, mime_type, byte_length, sha256, created_at)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      input.tenantId,
      mediaId,
      input.storageKey,
      input.mimeType,
      input.byteLength,
      input.sha256,
      input.now,
    ],
  );
  return { mediaId, storageKey: input.storageKey };
}

export async function readRequestHealth(
  db: Pick<Db, "query">,
  tenantId: string,
): Promise<{
  readonly byState: Record<string, number>;
  readonly byExitReason: Record<string, number>;
}> {
  const stateRows = await db.query<{ state: string; n: string }>(
    "select state::text, count(*)::text as n from request where tenant_id = $1 group by state",
    [tenantId],
  );
  const exitRows = await db.query<{ reason: string; n: string }>(
    `select exit_reason::text as reason, count(*)::text as n
     from request
     where tenant_id = $1 and exit_reason is not null
     group by exit_reason`,
    [tenantId],
  );
  const byState: Record<string, number> = {};
  for (const r of stateRows.rows) byState[r.state] = Number(r.n);
  const byExitReason: Record<string, number> = {};
  for (const r of exitRows.rows) byExitReason[r.reason] = Number(r.n);
  return { byState, byExitReason };
}

export async function findTenantIdByHostShop(
  db: Pick<Db, "query">,
  host: "shopify" | "commerce",
  shopDomain: string,
): Promise<string | undefined> {
  const normalized = shopDomain.trim().toLowerCase();
  const { rows } = await db.query<{ id: string }>(
    `select id from tenant where host = $1 and lower(shop_key) = $2 limit 1`,
    [host, normalized],
  );
  return rows[0]?.id;
}

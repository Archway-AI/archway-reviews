import {
  SHOPIFY_DEPLOYMENT,
  createWebhookReceiver,
  parseTenantKey,
  sameTenant,
  type DeliveryLog,
  type HostAdapter,
  type ReplayLedger,
  type ShopDomain,
  type ShopLifecycleEvent,
  type ShopLifecycleRefused,
  type TenantKey,
  type TokenCustody,
  type TopicHandler,
  type WebhookReceiver,
} from "@archwayai/host-kit";
import { deriveWorkspaceEmailHmac } from "@archwayai/sender-port";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type pg from "pg";
import { mapShopifySubscriptionStatus } from "../domain/billing.ts";
import type { Clock } from "../domain/deadline.ts";
import { emailHmac, emailHmacsForAllKeys } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import { decryptTenantText, type Keyring } from "../domain/keyring.ts";
import { isRecord } from "../domain/policy.ts";
import { normalizePhoneE164, phoneHmac, type E164Phone } from "../domain/sms.ts";
import { canonicalUuid, isUuid } from "../domain/uuid.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import {
  claimPendingEventsForOrder,
  countExhaustedPendingOrderEvents,
  listOpenPendingOrderIds,
  markPendingEventReconciled,
  recordPendingEventAttempt,
  recordPendingHostOrderEvent,
  type PendingOrderAction,
  type PendingOrderTopic,
} from "../store/pending-order-events.ts";
import { findTenantIdByHostShop } from "../store/requests.ts";
import { deletePreRedactionGrant } from "../store/token-custody.ts";
import { executeCustomerRedaction } from "./customer-redaction.ts";
import { fetchShopifyOrderForLedger, type LedgerOrderLookup } from "./historical-order-backfill.ts";
import type { AttributionService } from "./attribution.ts";
import type { CheckoutCroService } from "./checkout-cro.ts";
import {
  DEFAULT_ADMIN_API_VERSION,
  postAdminGraphql,
  type ResolveShopSession,
} from "./host-rating-adapters.ts";
import type { IncentiveService } from "./incentives.ts";
import type { SamplingService } from "./sampling.ts";
import {
  extractCheckoutAttribution,
  extractDeliveredShipment,
  extractOrderCreatedInput,
  isCancelledOrderPayload,
  extractOrderFulfillment,
  canRememberCancellation,
  isOrderPayload,
  recordReviewAttribution,
  removeReviewAttribution,
} from "./order-webhook-payload.ts";
import type { QaAndAiService } from "./qa-and-ai.ts";
import type { RatingSyncService } from "./rating-sync.ts";
import type { RequestService } from "./requests.ts";
import type { ReviewCore } from "./review-core.ts";
import type { VideoProcessingService } from "./video-processing.ts";
import { planFromShopifySubscriptionName, type BillingService } from "./webhooks-and-billing.ts";

const CUSTOMER_CONSENT_QUERY = `query ArchwayCustomerConsent($id: ID!) {
  customer(id: $id) {
    id
    defaultEmailAddress { marketingState marketingUpdatedAt }
  }
}`;

interface CustomerConsentPayload {
  readonly customer?: {
    readonly id: string;
    readonly defaultEmailAddress?: {
      readonly marketingState?: string | null;
      readonly marketingUpdatedAt?: string | null;
    } | null;
  } | null;
}

const ORDER_OWNERSHIP_QUERY = `query ArchwayOrderOwnership($id: ID!) {
  order(id: $id) { id }
}`;

interface OrderOwnershipPayload {
  readonly order?: { readonly id?: string | null } | null;
}

const ACTIVE_SUBSCRIPTIONS_QUERY = `query ArchwayVerifyActiveSubscriptions {
  currentAppInstallation {
    activeSubscriptions {
      id
      name
      status
      test
      currentPeriodEnd
    }
  }
}`;

interface ActiveSubscriptionsPayload {
  readonly currentAppInstallation?: {
    readonly activeSubscriptions?: readonly {
      readonly id?: string | null;
      readonly name?: string | null;
      readonly status?: string | null;
      readonly test?: boolean | null;
      readonly currentPeriodEnd?: string | null;
    }[];
  } | null;
}

export interface HostWebhookBridgeDeps {
  readonly host: HostAdapter;
  readonly pool: pg.Pool;
  readonly core: ReviewCore;
  readonly requests: RequestService;
  readonly cro: CheckoutCroService;
  /** Review-influenced revenue attribution for `orders/create`. Its failure never fails the webhook. */
  readonly attribution?: Pick<AttributionService, "recordOrder" | "removeOrders">;
  readonly qaAndAi?: Pick<QaAndAiService, "eraseQaForEmail" | "eraseQaForCustomer"> &
    Partial<Pick<QaAndAiService, "eraseQaForEmailHmacs">>;
  readonly incentives?: Pick<IncentiveService, "eraseForReview">;
  /** Deletes the sampling roster rows of a redacted customer's addresses. */
  readonly sampling?: Pick<SamplingService, "eraseForEmails">;
  readonly videoProcessing?: Pick<
    VideoProcessingService,
    "eraseVideoAssetsForReview" | "drainPendingVideoCleanups"
  >;
  readonly ratingSync?: Pick<RatingSyncService, "drainOutbox">;
  readonly billing?: Pick<BillingService, "recordSubscriptionUpdate">;
  readonly resolveShopSession?: ResolveShopSession;
  /** Replaces the Admin API order lookup that binds a Shopify order delivery to its shop. */
  readonly confirmOrderOwnership?: (tenantId: string, orderId: string) => Promise<boolean>;
  readonly billingTestMode?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly apiVersion?: string;
  readonly custody: Pick<TokenCustody, "get"> & Partial<Pick<TokenCustody, "delete">>;
  /** Optional resolver returning the canonical OAuth `TenantKey` persisted for this tenant. */
  readonly resolveTenantKey?: (tenantId: string, shop: ShopDomain) => Promise<TenantKey | null>;
  readonly clock: Clock;
  /** Durable in production (`src/store/webhook-ledger.ts`). The kit's memory adapters are for tests. */
  readonly deliveries: DeliveryLog;
  readonly replays: ReplayLedger;
  readonly onShopLifecycle?: (event: ShopLifecycleEvent) => Promise<void>;
  readonly onLifecycleRefused?: (refused: ShopLifecycleRefused) => Promise<void>;
  /**
   * Receives every compiled `customers/data_request` export, to store or send it. Its failure fails
   * the delivery, so the host sends it again.
   */
  readonly onDataRequest?: (
    dataExport: CustomerDataExport,
    /** The payload email's current-key HMAC, for the export store to delete the export by. */
    owner: { readonly emailHmac: string | null },
  ) => Promise<void>;
  /** Matches the payload email against stored email HMACs. Without it only customer ids match. */
  readonly keyring?: Keyring;
  /** Matches the customer's mail and SMS opt-outs, which are keyed by sender hashes. */
  readonly senderHmacSecret?: string;
  /** One JSON audit line per data request, with counts only. Defaults to `console.info`. */
  readonly log?: (line: string) => void;
}

/** One review the customer wrote, with its latest revision and the merchant's replies. */
export interface ExportedReview {
  readonly id: string;
  readonly productId: string | null;
  readonly orderId: string | null;
  readonly state: string;
  readonly authorDisplayName: string | null;
  readonly title: string | null;
  readonly body: string | null;
  readonly rating: number | null;
  readonly submittedAt: Date;
  readonly publishedAt: Date | null;
  readonly replies: readonly { readonly body: string; readonly postedAt: string }[];
}

export interface ExportedQuestion {
  readonly id: string;
  readonly productId: string;
  readonly authorDisplayName: string | null;
  readonly body: string;
  readonly state: string;
  readonly submittedAt: Date;
  readonly answers: readonly {
    readonly authorKind: string;
    readonly body: string;
    readonly createdAt: string;
  }[];
}

export interface ExportedAnswer {
  readonly id: string;
  readonly questionId: string;
  readonly productId: string;
  readonly body: string;
  readonly state: string;
  readonly createdAt: Date;
}

export interface ExportedSamplingRecipient {
  readonly id: string;
  readonly campaignName: string;
  readonly productId: string;
  readonly status: string;
  readonly orderReference: string | null;
  readonly enrolledAt: Date;
  readonly shippedAt: Date | null;
  readonly invitedAt: Date | null;
  readonly submittedAt: Date | null;
  readonly optedOutAt: Date | null;
  readonly reviewId: string | null;
}

export interface ExportedReviewRequest {
  readonly orderId: string;
  readonly step: string;
  readonly state: string;
  readonly exitReason: string | null;
  readonly scheduledAt: Date | null;
  readonly sentAt: Date | null;
  readonly submittedAt: Date | null;
}

export interface ExportedOptOut {
  readonly channel: "email" | "sms";
  readonly reason: string;
  readonly at: Date;
}

/** An order the app stored to ask for a review. Contact details stay sealed and are left out. */
export interface ExportedOrder {
  readonly orderId: string;
  readonly authorDisplayName: string | null;
  readonly hasMarketingConsent: boolean;
  readonly hasSmsConsent: boolean;
  readonly items: unknown;
  readonly createdAt: Date;
  readonly fulfilledAt: Date | null;
  readonly deliveredAt: Date | null;
  readonly cancelledAt: Date | null;
}

export interface ExportedMedia {
  readonly id: string;
  readonly reviewId: string;
  readonly kind: string;
  readonly status: string;
  readonly width: number | null;
  readonly height: number | null;
}

export interface ExportedIncentive {
  readonly reviewId: string;
  readonly rewardType: string;
  readonly rewardValue: number;
  readonly currencyCode: string | null;
  readonly couponCode: string | null;
  readonly state: string;
  readonly issuedAt: Date;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
}

/** Everything the app holds about one customer, for a `customers/data_request`. */
export interface CustomerDataExport {
  readonly tenantId: string;
  readonly customerId: string;
  readonly dataRequestId?: string;
  readonly reviews: readonly ExportedReview[];
  readonly media: readonly ExportedMedia[];
  readonly incentives: readonly ExportedIncentive[];
  readonly questions: readonly ExportedQuestion[];
  readonly answers: readonly ExportedAnswer[];
  readonly sampling: readonly ExportedSamplingRecipient[];
  readonly orders: readonly ExportedOrder[];
  readonly reviewRequests: readonly ExportedReviewRequest[];
  readonly optOuts: readonly ExportedOptOut[];
}

function decryptOrderPii(
  keyring: Keyring,
  tenantId: string,
  keyId: string | null,
  ciphertext: string | null,
): string | null {
  if (!keyId || !ciphertext) return null;
  try {
    return decryptTenantText(keyring, tenantId, "order_pii", keyId, ciphertext);
  } catch {
    return null;
  }
}

/**
 * Compiles a customer's data inside one tenant transaction. A customer is matched by id, by the
 * orders the host names, and by email: keyring HMACs of the payload email plus every HMAC already
 * stored on the customer's own reviews and orders. Mail and SMS opt-outs are keyed by sender
 * hashes, so they are matched through the payload email and the addresses sealed on the orders.
 */
export async function compileCustomerDataExport(
  deps: {
    readonly pool: pg.Pool;
    readonly keyring?: Keyring | undefined;
    readonly senderHmacSecret?: string | undefined;
  },
  input: {
    readonly tenantId: string;
    readonly customerId: string;
    readonly dataRequestId?: string | undefined;
    readonly ordersRequested: readonly string[];
    readonly email: string | null;
  },
): Promise<CustomerDataExport> {
  const { tenantId, customerId, email } = input;
  const { keyring, senderHmacSecret } = deps;
  const payloadHmacs =
    email && keyring
      ? emailHmacsForAllKeys(keyring, tenantId, email).map((entry) => entry.hmac)
      : [];
  return withTenantTransaction(deps.pool, tenantId, async (db) => {
    const owned = await db.query<{
      orderId: string;
      emailHmacs: string[];
      emailEnc: string | null;
      emailEncKeyId: string | null;
      phoneEnc: string | null;
      phoneEncKeyId: string | null;
    }>(
      `select order_id as "orderId",
              array_remove(retained_email_hmacs || email_hmac, null) as "emailHmacs",
              recipient_email_enc as "emailEnc", recipient_email_enc_key_id as "emailEncKeyId",
              recipient_phone_enc as "phoneEnc", recipient_phone_enc_key_id as "phoneEncKeyId"
       from review_request_order
       where tenant_id = $1
         and (customer_id = $2 or order_id = any($3) or email_hmac = any($4)
              or retained_email_hmacs && $4::text[])`,
      [tenantId, customerId, input.ordersRequested, payloadHmacs],
    );
    const ownReviewHmacs = await db.query<{ hmac: string }>(
      `select distinct author_email_hmac as hmac from review
       where tenant_id = $1 and author_customer_id = $2 and author_email_hmac is not null`,
      [tenantId, customerId],
    );
    const orderIds = [
      ...new Set([...input.ordersRequested, ...owned.rows.map((row) => row.orderId)]),
    ];
    const hmacs = [
      ...new Set([
        ...payloadHmacs,
        ...owned.rows.flatMap((row) => row.emailHmacs),
        ...ownReviewHmacs.rows.map((row) => row.hmac),
      ]),
    ];
    const emails = new Set(email ? [email.trim().toLowerCase()] : []);
    const phones = new Set<E164Phone>();
    if (keyring && senderHmacSecret) {
      for (const row of owned.rows) {
        const sealedEmail = decryptOrderPii(keyring, tenantId, row.emailEncKeyId, row.emailEnc);
        if (sealedEmail) emails.add(sealedEmail.trim().toLowerCase());
        const sealedPhone = decryptOrderPii(keyring, tenantId, row.phoneEncKeyId, row.phoneEnc);
        const phone = sealedPhone ? normalizePhoneE164(sealedPhone) : null;
        if (phone) phones.add(phone);
      }
    }
    const senderEmailHashes = senderHmacSecret
      ? [...emails].map((addr) => deriveWorkspaceEmailHmac(senderHmacSecret, tenantId, addr))
      : [];
    const phoneHashes = senderHmacSecret
      ? [...phones].map((phone) => phoneHmac(senderHmacSecret, tenantId, phone))
      : [];

    const reviews = await db.query<ExportedReview>(
      `select r.id, r.product_id as "productId", r.order_id as "orderId", r.state::text as state,
              r.author_display_name as "authorDisplayName", v.title, v.body, v.rating,
              r.submitted_at as "submittedAt", r.published_at as "publishedAt",
              coalesce((select jsonb_agg(jsonb_build_object('body', p.body, 'postedAt', p.posted_at)
                                         order by p.posted_at, p.id)
                        from reply p where p.tenant_id = r.tenant_id and p.review_id = r.id),
                       '[]') as replies
       from review r
       left join review_revision v
         on v.tenant_id = r.tenant_id and v.review_id = r.id and v.n = r.current_revision
       where r.tenant_id = $1
         and (r.author_customer_id = $2 or r.author_email_hmac = any($3) or r.order_id = any($4))
       order by r.submitted_at, r.id`,
      [tenantId, customerId, hmacs, orderIds],
    );
    const orders = await db.query<ExportedOrder>(
      `select order_id as "orderId", author_display_name as "authorDisplayName",
              has_marketing_consent as "hasMarketingConsent", has_sms_consent as "hasSmsConsent",
              items, created_at as "createdAt", fulfilled_at as "fulfilledAt",
              delivered_at as "deliveredAt", cancelled_at as "cancelledAt"
       from review_request_order
       where tenant_id = $1 and order_id = any($2)
       order by created_at, order_id`,
      [tenantId, orderIds],
    );
    const reviewIds = reviews.rows.map((row) => row.id);
    const media = await db.query<ExportedMedia>(
      `select id, review_id as "reviewId", kind::text as kind, status::text as status, width, height
       from review_media
       where tenant_id = $1 and review_id = any($2::uuid[])
       order by review_id, id`,
      [tenantId, reviewIds],
    );
    const incentives = await db.query<ExportedIncentive>(
      `select review_id as "reviewId", reward_type as "rewardType", reward_value as "rewardValue",
              currency_code as "currencyCode", coupon_code as "couponCode", state,
              issued_at as "issuedAt", expires_at as "expiresAt", revoked_at as "revokedAt"
       from incentive_issuance
       where tenant_id = $1 and review_id = any($2::uuid[])
       order by issued_at, id`,
      [tenantId, reviewIds],
    );
    const questions = await db.query<ExportedQuestion>(
      `select q.id, q.product_id as "productId", q.author_display_name as "authorDisplayName",
              q.body, q.state, q.submitted_at as "submittedAt",
              coalesce((select jsonb_agg(jsonb_build_object('authorKind', a.author_kind,
                                         'body', a.body, 'createdAt', a.created_at)
                                         order by a.created_at, a.id)
                        from product_answer a
                        where a.tenant_id = q.tenant_id and a.question_id = q.id
                          and a.state <> 'erased'),
                       '[]') as answers
       from product_question q
       where q.tenant_id = $1 and q.author_email_hmac = any($2)
       order by q.submitted_at, q.id`,
      [tenantId, hmacs],
    );
    const answers = await db.query<ExportedAnswer>(
      `select a.id, a.question_id as "questionId", q.product_id as "productId", a.body, a.state,
              a.created_at as "createdAt"
       from product_answer a
       join product_question q on q.tenant_id = a.tenant_id and q.id = a.question_id
       where a.tenant_id = $1 and a.author_kind = 'verified_buyer' and a.author_id = $2
       order by a.created_at, a.id`,
      [tenantId, customerId],
    );
    const sampling = await db.query<ExportedSamplingRecipient>(
      `select s.id, c.name as "campaignName", s.product_id as "productId", s.status,
              s.order_reference as "orderReference", s.enrolled_at as "enrolledAt",
              s.shipped_at as "shippedAt", s.invited_at as "invitedAt",
              s.submitted_at as "submittedAt", s.opted_out_at as "optedOutAt",
              s.review_id as "reviewId"
       from sampling_recipient s
       join sampling_campaign c on c.tenant_id = s.tenant_id and c.id = s.campaign_id
       where s.tenant_id = $1 and (s.email_hmac = any($2) or s.retained_email_hmacs && $2::text[])
       order by s.enrolled_at, s.id`,
      [tenantId, hmacs],
    );
    const reviewRequests = await db.query<ExportedReviewRequest>(
      `select order_id as "orderId", step::text as step, state::text as state,
              exit_reason::text as "exitReason", scheduled_at as "scheduledAt",
              sent_at as "sentAt", submitted_at as "submittedAt"
       from request
       where tenant_id = $1 and (email_hmac = any($2) or order_id = any($3))
       order by scheduled_at nulls last, id`,
      [tenantId, hmacs, orderIds],
    );
    const optOuts = await db.query<ExportedOptOut>(
      `select 'email' as channel, reason::text as reason, at from suppression
       where tenant_id = $1 and (customer_id = $2 or email_hmac = any($3))
       union all
       select 'email', reason, suppressed_at from mail_suppression_v2
       where tenant_id = $1 and email_hmac = any($3 || $4::text[])
       union all
       select 'sms', reason, suppressed_at from sms_suppression
       where tenant_id = $1 and phone_hmac = any($5)
       order by at`,
      [tenantId, customerId, hmacs, senderEmailHashes, phoneHashes],
    );
    return {
      tenantId,
      customerId,
      ...(input.dataRequestId ? { dataRequestId: input.dataRequestId } : {}),
      reviews: reviews.rows,
      media: media.rows,
      incentives: incentives.rows,
      questions: questions.rows,
      answers: answers.rows,
      sampling: sampling.rows,
      orders: orders.rows,
      reviewRequests: reviewRequests.rows,
      optOuts: optOuts.rows,
    };
  });
}

/**
 * A delivery the bridge cannot act on yet. The receiver answers 503 with `code` as the detail, so
 * the host sends it again later.
 */
export class RetryableWebhookError extends Error {
  override readonly name = "RetryableWebhookError";
  readonly code: RetryableWebhookCode;
  constructor(code: RetryableWebhookCode) {
    super(code);
    this.code = code;
  }
}

const RETRYABLE_WEBHOOK_CODES = [
  "host_status_unknown",
  "tenant_not_uninstalled",
  "billing_session_unavailable",
  "order_session_unavailable",
] as const;
type RetryableWebhookCode = (typeof RETRYABLE_WEBHOOK_CODES)[number];

const isRetryableWebhookCode = (detail: string | undefined) =>
  RETRYABLE_WEBHOOK_CODES.some((code) => code === detail);

const isTenantInactive = (error: unknown) =>
  error instanceof ReviewError &&
  error.code === "illegal_transition" &&
  isRecord(error.detail) &&
  error.detail.reason === "tenant_inactive";

function ignoringInactiveTenant<E>(handler: (event: E) => Promise<void>) {
  return async (event: E) => {
    try {
      await handler(event);
    } catch (error) {
      if (!isTenantInactive(error)) throw error;
    }
  };
}

interface DeliveryScope {
  readonly payloadEmail: string | null;
  tenant?: {
    readonly id: string;
    /** Names this tenant alone in the delivery log and the replay ledger. */
    readonly key: TenantKey;
    /** The key token custody holds the tenant's OAuth grant under. */
    readonly custodyKey: TenantKey;
  };
}

function parseJsonObject(rawBody: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(rawBody);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function consentTimestamp(value: unknown): Date | null {
  // Date.parse alone accepts local times and normalizes impossible dates.
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value,
    )
  ) {
    return null;
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const day = value.slice(0, 10);
  return new Date(day).toISOString().startsWith(day) ? date : null;
}

function deriveHostTenantKey(host: HostAdapter, tenantId: string): TenantKey {
  if (host.id === "commerce") {
    const res = parseTenantKey({
      kind: "stopgap",
      host: "commerce",
      deployment: host.deployment,
      clientId: tenantId,
    });
    if (!res.ok) throw new Error(`invalid commerce tenant key: ${res.error}`);
    return res.value;
  }
  const digest = createHash("sha256").update(tenantId, "utf8").digest();
  const numericId = String((digest.readBigUInt64BE(0) % 9_000_000_000_000_000n) + 1_000_000n);
  const res = parseTenantKey({
    kind: "shop",
    host: "shopify",
    deployment: SHOPIFY_DEPLOYMENT,
    shopId: numericId,
  });
  if (!res.ok) throw new Error(`invalid shopify tenant key: ${res.error}`);
  return res.value;
}

export interface PendingOrderEventReconcilerDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly requests: Pick<
    RequestService,
    | "recordOrderCreated"
    | "handleOrderFulfilled"
    | "handleOrderCancelled"
    | "handleFulfillmentDelivered"
  >;
  readonly attribution?: Pick<AttributionService, "removeOrders">;
  /** Reads an order the host never delivered `orders/create` for. Without it they stay buffered. */
  readonly resolveShopSession?: ResolveShopSession;
  readonly apiVersion?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface ReconcileSummary {
  readonly ordersRecovered: number;
  readonly eventsReplayed: number;
  /** Events out of retries: only their order's `orders/create` can still replay them. */
  readonly eventsExhausted: number;
}

const ORDERS_RECONCILED_PER_TICK = 25;

/**
 * Applies order webhooks that arrived before their order. `replay` runs once the order is
 * recorded, oldest event first, so a cancellation that came first still stops the request.
 * `reconcilePendingOrderEvents` is the worker's pass: it reads each still-missing order from the
 * Shopify Admin API, records it, and replays. Each step is idempotent, so a crash only repeats it.
 */
export function createPendingOrderEventReconciler(deps: PendingOrderEventReconcilerDeps) {
  const apiVersion = deps.apiVersion ?? DEFAULT_ADMIN_API_VERSION;
  const tx = <T>(tenantId: string, fn: (db: Db) => Promise<T>) =>
    withTenantTransaction(deps.pool, tenantId, fn);

  async function apply(tenantId: string, orderId: string, action: PendingOrderAction) {
    switch (action.kind) {
      case "fulfilled":
        return deps.requests.handleOrderFulfilled(tenantId, orderId);
      case "cancelled":
        await deps.requests.handleOrderCancelled(tenantId, orderId, { rememberIfMissing: false });
        return removeReviewAttribution(deps.attribution, tenantId, orderId);
      case "delivered":
        return deps.requests.handleFulfillmentDelivered(
          tenantId,
          orderId,
          new Map(action.quantities),
        );
    }
  }

  async function replay(tenantId: string, orderId: string): Promise<number> {
    const events = await tx(tenantId, (db) =>
      claimPendingEventsForOrder(db, tenantId, orderId, deps.clock.now()),
    );
    let replayed = 0;
    for (const event of events) {
      try {
        await apply(tenantId, orderId, event.action);
      } catch (error) {
        const code = error instanceof Error ? error.name : "error";
        await tx(tenantId, (db) => recordPendingEventAttempt(db, tenantId, orderId, code));
        throw error;
      }
      await tx(tenantId, (db) =>
        markPendingEventReconciled(db, tenantId, event.id, deps.clock.now()),
      );
      replayed++;
    }
    return replayed;
  }

  async function orderRecorded(tenantId: string, orderId: string): Promise<boolean> {
    const { rowCount } = await tx(tenantId, (db) =>
      db.query(`select 1 from review_request_order where tenant_id = $1 and order_id = $2`, [
        tenantId,
        orderId,
      ]),
    );
    return (rowCount ?? 0) > 0;
  }

  async function reconcilePendingOrderEvents(tenantId: string): Promise<ReconcileSummary> {
    const orderIds = await tx(tenantId, (db) =>
      listOpenPendingOrderIds(db, tenantId, deps.clock.now(), ORDERS_RECONCILED_PER_TICK),
    );
    let ordersRecovered = 0;
    let eventsReplayed = 0;
    const failed = (orderId: string, code: string) =>
      tx(tenantId, (db) => recordPendingEventAttempt(db, tenantId, orderId, code));
    for (const orderId of orderIds) {
      if (!(await orderRecorded(tenantId, orderId))) {
        const session = await deps.resolveShopSession?.(tenantId).catch(() => null);
        if (!session) {
          await failed(orderId, "order_session_unavailable");
          continue;
        }
        let found: LedgerOrderLookup;
        try {
          found = await fetchShopifyOrderForLedger(
            { session, apiVersion, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) },
            orderId,
          );
        } catch {
          await failed(orderId, "order_lookup_failed");
          continue;
        }
        if (found.kind === "missing") {
          await failed(orderId, "order_not_found");
          continue;
        }
        if (found.kind === "cancelled" || found.kind === "not_evidence") {
          // Shopify verified the cancellation, so it is remembered before the events it answers
          // are closed: a stale `orders/create` later records the order already cancelled.
          if (found.kind === "cancelled") {
            try {
              await deps.requests.handleOrderCancelled(tenantId, orderId, {
                rememberIfMissing: true,
                cancelledAt: found.cancelledAt,
              });
            } catch {
              await failed(orderId, "order_cancel_not_recorded");
              continue;
            }
          }
          const events = await tx(tenantId, (db) =>
            claimPendingEventsForOrder(db, tenantId, orderId, deps.clock.now()),
          );
          for (const event of events)
            await tx(tenantId, (db) =>
              markPendingEventReconciled(db, tenantId, event.id, deps.clock.now()),
            );
          continue;
        }
        if ((await deps.requests.recordOrderCreated(tenantId, found.input)) === null) {
          await failed(orderId, "order_not_recorded");
          continue;
        }
        ordersRecovered++;
      }
      try {
        eventsReplayed += await replay(tenantId, orderId);
      } catch {
        // Counted on the events; the next pass tries again.
      }
    }
    const eventsExhausted = await tx(tenantId, (db) =>
      countExhaustedPendingOrderEvents(db, tenantId, deps.clock.now()),
    );
    return { ordersRecovered, eventsReplayed, eventsExhausted };
  }

  return { replay, reconcilePendingOrderEvents };
}

/**
 * Dual-host webhook bridge powered by `@archwayai/host-kit`.
 * Handles Shopify and Archway Commerce webhooks identically:
 * - `orders/create` (stores order request context + attributes Checkout CRO experiments)
 * - `orders/fulfilled` (schedules fallback review request)
 * - `orders/cancelled` (exits open requests with `order_cancelled`)
 * - `fulfillments/update` (acts ONLY on `shipment_status === 'delivered'`, idempotent)
 * - `fulfillment_events/create` (Shopify delivered trigger)
 * - `customers_email_marketing_consent/update` (updates marketing consent)
 * - `customers_marketing_consent/update` (an SMS consent withdrawal clears SMS consent and phones)
 * - `customers/redact` (revokes links, erases customer + order-email reviews, scrubs order PII,
 *   writes tombstone suppressions)
 * - `customers/data_request` (compiles the customer's reviews, Q&A, sampling, requests and
 *   opt-outs, hands the export to `onDataRequest` and logs an audit line with counts)
 * - `app/uninstalled` (persists the uninstall, cancels queued requests and deletes the held
 *   token, only when the host answers `not_live` for it) & `shop/redact` (never for a `live`
 *   shop). An `unknown` host answer for a tenant not yet recorded as uninstalled is answered 503,
 *   so the host retries.
 *   Both then delegate to the host lifecycle handler.
 */
export function createHostWebhookBridge(
  deps: HostWebhookBridgeDeps,
): WebhookReceiver &
  Pick<ReturnType<typeof createPendingOrderEventReconciler>, "reconcilePendingOrderEvents"> {
  const hostKind = deps.host.id === "commerce" ? "commerce" : "shopify";
  const pending = createPendingOrderEventReconciler(deps);
  function hostCustomerId(id: string): string {
    return hostKind === "commerce" && isUuid(id) ? canonicalUuid(id) : id;
  }

  const deliveryScope = new AsyncLocalStorage<DeliveryScope>();
  const fetchImpl: typeof fetch = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  const apiVersion = deps.apiVersion ?? DEFAULT_ADMIN_API_VERSION;
  const log = deps.log ?? ((line: string) => console.info(line));

  async function redactShopTenant(tenantId: string, tenant: TenantKey): Promise<void> {
    const accepted = await deps.core.requestTenantRedaction(tenantId);
    if (!accepted) throw new RetryableWebhookError("tenant_not_uninstalled");
    const { videoProcessing, custody, ratingSync } = deps;
    const deleteGrant = custody.delete?.bind(custody);
    await deps.core.processTenantRedaction(tenantId, {
      ...(deleteGrant
        ? {
            deleteHostGrant: () =>
              deletePreRedactionGrant(
                { pool: deps.pool, custody: { get: (g) => custody.get(g), delete: deleteGrant } },
                tenantId,
                { tenant, app: "reviews" },
              ),
          }
        : {}),
      onReviewErased: async (reviewId) => {
        await deps.incentives?.eraseForReview(tenantId, reviewId);
        await videoProcessing?.eraseVideoAssetsForReview(tenantId, reviewId);
      },
      ...(videoProcessing
        ? { drainVideoCleanups: () => videoProcessing.drainPendingVideoCleanups(tenantId) }
        : {}),
      ...(ratingSync
        ? {
            drainCacheInvalidations: async () => {
              await ratingSync.drainOutbox(tenantId, { onlyCacheInvalidations: true });
            },
          }
        : {}),
    });
  }

  function resolvedTenant(tenantKey: TenantKey) {
    const resolved = deliveryScope.getStore()?.tenant;
    if (!resolved || !sameTenant(resolved.key, tenantKey)) {
      throw new Error("unmapped host tenant key");
    }
    return resolved;
  }

  const resolveReviewsTenantId = (tenantKey: TenantKey) => resolvedTenant(tenantKey).id;

  async function tenantIsUninstalled(tenantId: string): Promise<boolean> {
    return withTenantTransaction(deps.pool, tenantId, async (db) => {
      const { rows } = await db.query<{ uninstalled: boolean }>(
        "select uninstalled_at is not null as uninstalled from tenant where id = $1",
        [tenantId],
      );
      return rows[0]?.uninstalled === true;
    });
  }

  async function shopifyTenantKey(tenantId: string): Promise<TenantKey | null> {
    const deployment = await withTenantTransaction(deps.pool, tenantId, async (db) => {
      const { rows } = await db.query<{ deployment: string }>(
        `select deployment from host_install where tenant_id = $1 and host = 'shopify' limit 1`,
        [tenantId],
      );
      return rows[0]?.deployment;
    });
    if (!deployment) return null;
    const parsed = parseTenantKey({
      kind: "shop",
      host: "shopify",
      deployment: SHOPIFY_DEPLOYMENT,
      shopId: deployment,
    });
    return parsed.ok ? parsed.value : null;
  }

  /**
   * Shopify signs the body but not the shop header, and a header-only host proof does not bind the
   * payload to a shop. A new order is acted on only after the resolved tenant's own host confirms
   * it. Later order events only touch orders already recorded for the tenant, and Shopify order
   * ids are global, so a recorded row is the binding and needs no Admin API call (which would also
   * miss orders older than the `read_orders` 60-day window). Without a wired session resolver
   * (unit wiring) new Shopify orders pass unchecked.
   */
  async function orderBelongsToTenant(
    event: { readonly claimed: { readonly proof: string } },
    tenantId: string,
    orderId: string,
    stage: "new" | "recorded" = "new",
  ): Promise<boolean> {
    if (hostKind !== "shopify") return event.claimed.proof === "signature";
    if (stage === "recorded") {
      const { rowCount } = await withTenantTransaction(deps.pool, tenantId, (db) =>
        db.query(`select 1 from review_request_order where tenant_id = $1 and order_id = $2`, [
          tenantId,
          orderId,
        ]),
      );
      return (rowCount ?? 0) > 0;
    }
    if (deps.confirmOrderOwnership) return deps.confirmOrderOwnership(tenantId, orderId);
    if (!deps.resolveShopSession) return true;
    if (!/^[1-9]\d*$/.test(orderId)) return false;
    const session = await deps.resolveShopSession(tenantId);
    if (!session) throw new RetryableWebhookError("order_session_unavailable");
    const id = `gid://shopify/Order/${orderId}`;
    const data = await postAdminGraphql<OrderOwnershipPayload>(
      fetchImpl,
      session,
      apiVersion,
      ORDER_OWNERSHIP_QUERY,
      { id },
    );
    return data.order?.id === id;
  }

  function shipmentHandler(
    topic: "fulfillments/update" | "fulfillment_events/create",
  ): TopicHandler {
    return async (event) => {
      const body = parseJsonObject(event.rawBody);
      const shipment = body && extractDeliveredShipment(topic, body);
      if (!shipment) return;
      const tenantId = resolveReviewsTenantId(event.claimed.tenant);
      const { orderId, quantities } = shipment;
      if (!(await orderBelongsToTenant(event, tenantId, orderId, "recorded"))) {
        await bufferUnrecorded(event, tenantId, orderId, topic, {
          kind: "delivered",
          quantities: [...quantities],
        });
        return;
      }
      await deps.requests.handleFulfillmentDelivered(tenantId, orderId, quantities);
    };
  }

  /**
   * Whether the host confirms a not-yet-recorded order is this tenant's: `unknown` when it cannot
   * be asked now (no session, an outage). Only a confirmed `false` lets an event be dropped.
   */
  async function newOrderOwnership(
    event: { readonly claimed: { readonly proof: string } },
    tenantId: string,
    orderId: string,
  ): Promise<boolean | "unknown"> {
    try {
      return await orderBelongsToTenant(event, tenantId, orderId, "new");
    } catch {
      return "unknown";
    }
  }

  /**
   * A Shopify order event for an order not recorded yet: Shopify does not order its deliveries.
   * Unless Shopify confirms the order is another shop's, the event waits in
   * `pending_host_order_event` until `orders/create` or the worker's reconcile pass records it.
   * Commerce signs its deliveries in order, so its events are dropped as before.
   */
  async function bufferUnrecorded(
    event: Parameters<TopicHandler>[0],
    tenantId: string,
    orderId: string,
    topic: PendingOrderTopic,
    action: PendingOrderAction,
    ownership?: boolean | "unknown",
  ): Promise<void> {
    if (hostKind !== "shopify") return;
    if ((ownership ?? (await newOrderOwnership(event, tenantId, orderId))) === false) return;
    await withTenantTransaction(deps.pool, tenantId, (db) =>
      recordPendingHostOrderEvent(db, {
        tenantId,
        orderId,
        topic,
        eventKey: event.eventId ?? event.webhookId,
        action,
        receivedAt: event.receivedAt,
      }),
    );
  }

  const receiver = createWebhookReceiver({
    host: deps.host,
    app: "reviews",
    custody: {
      get: (grant) =>
        deps.custody.get({ ...grant, tenant: resolvedTenant(grant.tenant).custodyKey }),
    },
    deliveries: deps.deliveries,
    replays: deps.replays,
    now: () => deps.clock.now(),
    tenants: async ({ shop }) => {
      const scope = deliveryScope.getStore();
      if (!scope) throw new Error("webhook delivery scope is missing");
      const tenantId = await findTenantIdByHostShop(deps.pool, hostKind, shop);
      if (!tenantId) return undefined;
      const oauthKey =
        (await deps.resolveTenantKey?.(tenantId, shop)) ??
        (hostKind === "shopify" ? await shopifyTenantKey(tenantId) : null);
      const derivedKey = deriveHostTenantKey(deps.host, tenantId);
      const key = hostKind === "commerce" ? derivedKey : (oauthKey ?? derivedKey);
      scope.tenant = { id: tenantId, key, custodyKey: oauthKey ?? key };
      return key;
    },
    erase: async (req) => {
      const customerId = hostCustomerId(req.customerId);
      const tenantId = resolveReviewsTenantId(req.tenant);
      if (req.kind === "customer_redact") {
        await executeCustomerRedaction(deps, {
          tenantId,
          customerId,
          email: deliveryScope.getStore()?.payloadEmail ?? null,
          ordersToRedact: req.ordersToRedact,
        });
      } else {
        const email = deliveryScope.getStore()?.payloadEmail;
        const dataExport = await compileCustomerDataExport(deps, {
          tenantId,
          customerId,
          dataRequestId: req.dataRequestId,
          ordersRequested: req.ordersRequested,
          email: email ?? null,
        });
        await deps.onDataRequest?.(dataExport, {
          emailHmac: email && deps.keyring ? emailHmac(deps.keyring, tenantId, email).hmac : null,
        });
        log(
          JSON.stringify({
            event: "customers_data_request.compiled",
            tenantId,
            dataRequestId: req.dataRequestId ?? null,
            delivered: deps.onDataRequest !== undefined,
            counts: {
              reviews: dataExport.reviews.length,
              questions: dataExport.questions.length,
              answers: dataExport.answers.length,
              sampling: dataExport.sampling.length,
              reviewRequests: dataExport.reviewRequests.length,
              optOuts: dataExport.optOuts.length,
            },
          }),
        );
      }
    },
    onShopLifecycle: async (event) => {
      const { id: tenantId, custodyKey } = resolvedTenant(event.tenant);
      const hostStatus = event.hostAnswer.status;
      if (hostStatus === "unknown" && !(await tenantIsUninstalled(tenantId))) {
        throw new RetryableWebhookError("host_status_unknown");
      }
      if (event.topic === "app/uninstalled") {
        if (hostStatus === "not_live") {
          await deps.requests.handleAppUninstalled(tenantId);
          // The host refused this token, so a reinstall must never reuse it. A later grant stays.
          if (event.tokenHeld)
            await deps.custody.delete?.(
              { tenant: custodyKey, app: "reviews" },
              { grantId: event.grantId },
            );
        }
      } else if (hostStatus !== "live") {
        await redactShopTenant(tenantId, custodyKey);
      }
      await deps.onShopLifecycle?.({ ...event, tenant: custodyKey });
    },
    onLifecycleRefused: async (refused) => {
      await deps.onLifecycleRefused?.({
        ...refused,
        tenant: resolvedTenant(refused.tenant).custodyKey,
      });
    },
    topics: {
      "orders/create": ignoringInactiveTenant(async (event) => {
        const tenantId = resolveReviewsTenantId(event.claimed.tenant);
        const body = parseJsonObject(event.rawBody);
        if (!body || !isOrderPayload(body)) return;
        const orderInput = extractOrderCreatedInput(body, hostCustomerId);
        if (!(await orderBelongsToTenant(event, tenantId, orderInput.orderId))) return;
        const recorded = await deps.requests.recordOrderCreated(tenantId, orderInput);
        if (recorded !== null) await pending.replay(tenantId, orderInput.orderId);
        if (orderInput.cancelled) {
          await removeReviewAttribution(deps.attribution, tenantId, orderInput.orderId);
          return;
        }
        const attribution = extractCheckoutAttribution(body, orderInput.orderId);
        if (attribution) {
          await deps.cro.recordOrderAttribution(tenantId, attribution);
        }
        await recordReviewAttribution(deps.attribution, tenantId, body, orderInput.orderId);
      }),

      "orders/fulfilled": async (event) => {
        const tenantId = resolveReviewsTenantId(event.claimed.tenant);
        const body = parseJsonObject(event.rawBody);
        if (!body) return;
        const fulfillment = extractOrderFulfillment(body, hostCustomerId);
        if (!fulfillment) return;
        const { orderId, cancelled, fulfilled, snapshot } = fulfillment;
        if (!(await orderBelongsToTenant(event, tenantId, orderId, "recorded"))) {
          if (hostKind !== "shopify" || (!cancelled && !fulfilled)) return;
          // A full order snapshot Shopify confirms is this shop's records the order here.
          const owned =
            snapshot && !cancelled ? await newOrderOwnership(event, tenantId, orderId) : undefined;
          if (!snapshot || owned !== true) {
            await bufferUnrecorded(
              event,
              tenantId,
              orderId,
              "orders/fulfilled",
              { kind: cancelled ? "cancelled" : "fulfilled" },
              owned,
            );
            return;
          }
          const version = await deps.requests.recordOrderCreated(tenantId, snapshot);
          if (version === null) return;
          await pending.replay(tenantId, orderId);
          await deps.requests.handleOrderFulfilled(tenantId, orderId);
          return;
        }
        if (cancelled) {
          await deps.requests.handleOrderCancelled(tenantId, orderId, {
            rememberIfMissing: hostKind === "commerce" && canRememberCancellation(body),
          });
          await removeReviewAttribution(deps.attribution, tenantId, orderId);
          return;
        }
        const version = snapshot
          ? await deps.requests.recordOrderCreated(tenantId, snapshot)
          : undefined;
        if (fulfilled) await deps.requests.handleOrderFulfilled(tenantId, orderId, version);
      },

      "orders/cancelled": async (event) => {
        const tenantId = resolveReviewsTenantId(event.claimed.tenant);
        const body = parseJsonObject(event.rawBody);
        if (!body || !isCancelledOrderPayload(body)) return;
        const orderId = String(body.id);
        if (!(await orderBelongsToTenant(event, tenantId, orderId, "recorded"))) {
          await bufferUnrecorded(event, tenantId, orderId, "orders/cancelled", {
            kind: "cancelled",
          });
          return;
        }
        await deps.requests.handleOrderCancelled(tenantId, orderId, {
          rememberIfMissing: hostKind === "commerce" && canRememberCancellation(body),
        });
        await removeReviewAttribution(deps.attribution, tenantId, orderId);
      },

      "fulfillments/update": shipmentHandler("fulfillments/update"),
      "fulfillment_events/create": shipmentHandler("fulfillment_events/create"),

      "customers_email_marketing_consent/update": async (event) => {
        const tenantId = resolveReviewsTenantId(event.claimed.tenant);
        const body = parseJsonObject(event.rawBody);
        if (!body) return;
        const rawId = body.customer_id;
        if (typeof rawId !== "string" && !Number.isSafeInteger(rawId)) return;
        const customerId = hostCustomerId(String(rawId));
        if (!customerId) return;
        const consent = isRecord(body.email_marketing_consent)
          ? body.email_marketing_consent
          : body;
        if (typeof consent.state !== "string") return;
        const subscribed = consent.state === "subscribed";
        let updatedAt = consent.consent_updated_at;
        // Shopify signs the body but not the shop header. Treat it only as
        // a request to verify this exact customer through the tenant's session.
        if (hostKind === "shopify") {
          if (!/^[1-9]\d*$/.test(customerId)) return;
          const session = await deps.resolveShopSession?.(tenantId);
          if (!session) throw new Error("Customer consent verification unavailable");
          const id = `gid://shopify/Customer/${customerId}`;
          const { customer } = await postAdminGraphql<CustomerConsentPayload>(
            fetchImpl,
            session,
            apiVersion,
            CUSTOMER_CONSENT_QUERY,
            { id },
          );
          const email = customer?.defaultEmailAddress;
          if (customer?.id !== id) return;
          if (!email?.marketingState) {
            if (!subscribed) throw new Error("Customer withdrawal verification unavailable");
            return;
          }
          if ((email.marketingState === "SUBSCRIBED") !== subscribed) return;
          updatedAt = email.marketingUpdatedAt;
        } else if (event.claimed.proof !== "signature") {
          return;
        }
        await deps.requests.handleCustomerConsentUpdate(
          tenantId,
          customerId,
          subscribed,
          consentTimestamp(updatedAt),
        );
      },

      // Shopify's SMS consent topic. Only a withdrawal is acted on, and a withdrawal only takes
      // texts away, so it needs no Admin read: a body replayed under another shop's header names a
      // customer that shop does not have (Shopify customer ids are global). An opt-in never
      // restores a phone; only a new order stores one.
      "customers_marketing_consent/update": async (event) => {
        const tenantId = resolveReviewsTenantId(event.claimed.tenant);
        const body = parseJsonObject(event.rawBody);
        if (!body || !isRecord(body.sms_marketing_consent)) return;
        const state = body.sms_marketing_consent.state;
        if (typeof state !== "string" || state === "subscribed") return;
        const rawId = body.customer_id ?? body.id;
        if (typeof rawId !== "string" && !Number.isSafeInteger(rawId)) return;
        const customerId = hostCustomerId(String(rawId));
        if (!customerId) return;
        await deps.requests.handleCustomerSmsConsentWithdrawn(tenantId, customerId);
      },

      "app_subscriptions/update": async (event) => {
        if (!deps.billing) return;
        const tenantId = resolveReviewsTenantId(event.claimed.tenant);
        const body = parseJsonObject(event.rawBody);
        const sub = body && isRecord(body.app_subscription) ? body.app_subscription : null;
        if (!sub || typeof sub.status !== "string" || typeof sub.name !== "string") return;
        if (sub.test === true && deps.billingTestMode !== true) return;
        const parsedPlan = planFromShopifySubscriptionName(sub.name);
        if (!parsedPlan) return;
        let status = mapShopifySubscriptionStatus(sub.status);
        let planTier = parsedPlan.planTier;
        let billingInterval = parsedPlan.billingInterval;
        let externalSubscriptionId =
          typeof sub.admin_graphql_api_id === "string" && sub.admin_graphql_api_id.trim()
            ? sub.admin_graphql_api_id.trim()
            : null;
        let currentPeriodEnd =
          typeof sub.current_period_end === "string" &&
          !Number.isNaN(Date.parse(sub.current_period_end))
            ? new Date(sub.current_period_end)
            : null;

        if (status === "pending") return;
        if (hostKind === "commerce") {
          if (event.claimed.proof !== "signature") return;
        } else {
          if (!deps.resolveShopSession) return;
          const session = await deps.resolveShopSession(tenantId);
          if (!session) throw new RetryableWebhookError("billing_session_unavailable");
          const data = await postAdminGraphql<ActiveSubscriptionsPayload>(
            fetchImpl,
            session,
            apiVersion,
            ACTIVE_SUBSCRIPTIONS_QUERY,
            {},
          );
          const activeSubs = data.currentAppInstallation?.activeSubscriptions ?? [];
          const claimedId = externalSubscriptionId;
          const matched = activeSubs.find((entry) =>
            claimedId === null ? entry.name === sub.name : entry.id === claimedId,
          );
          if (matched) {
            if (matched.test === true && deps.billingTestMode !== true) return;
            const verifiedPlan = matched.name
              ? planFromShopifySubscriptionName(matched.name)
              : null;
            if (!verifiedPlan || typeof matched.id !== "string" || !matched.status) return;
            planTier = verifiedPlan.planTier;
            billingInterval = verifiedPlan.billingInterval;
            status = mapShopifySubscriptionStatus(matched.status);
            externalSubscriptionId = matched.id;
            currentPeriodEnd =
              typeof matched.currentPeriodEnd === "string" &&
              !Number.isNaN(Date.parse(matched.currentPeriodEnd))
                ? new Date(matched.currentPeriodEnd)
                : null;
            if (status === "pending") return;
          } else if ((status !== "cancelled" && status !== "frozen") || claimedId === null) {
            return;
          }
        }

        await deps.billing.recordSubscriptionUpdate(tenantId, {
          host: hostKind,
          planTier,
          billingInterval,
          status,
          externalSubscriptionId,
          currentPeriodEnd,
        });
      },
    },
  });

  return {
    reconcilePendingOrderEvents: pending.reconcilePendingOrderEvents,
    async receive(input) {
      const rawText =
        typeof input.rawBody === "string"
          ? input.rawBody
          : new TextDecoder("utf-8").decode(input.rawBody);
      const parsed = parseJsonObject(rawText);
      const customer = parsed && isRecord(parsed.customer) ? parsed.customer : null;
      const email =
        typeof customer?.email === "string" && customer.email.trim().length > 0
          ? customer.email.trim()
          : null;
      const response = await deliveryScope.run({ payloadEmail: email }, () =>
        receiver.receive(input),
      );
      return response.outcome === "handler_failed" && isRetryableWebhookCode(response.detail)
        ? { ...response, status: 503 }
        : response;
    },
  };
}

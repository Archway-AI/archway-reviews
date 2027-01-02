import { requestDelay, requestItems } from "../domain/request-preview.ts";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  CaptureMailProvider,
  InMemoryTenantDeliverabilityStore,
  UnifiedSenderService,
  deriveWorkspaceEmailHmac,
  deriveWorkspaceHmacKey,
  mintUnsubscribeToken,
  verifyUnsubscribeToken,
  type CanonicalMessagingEvent,
  type FeedbackDedupeStore,
  type MailProviderDispatch,
  type SendIdempotencyStore,
  type SuppressionReason,
  type SuppressionRecord,
  type SuppressionStore,
} from "@archwayai/sender-port";
import { PostgresWorkflowRunner } from "@archwayai/workflow-kit";
import type pg from "pg";
import { invitationDispatch, type InvitationBilling } from "./invitation-dispatch.ts";
import { createOptOutImporter } from "./opt-out-import.ts";
import { couponDispatch } from "./coupon-dispatch.ts";
import { samplingDispatch, type SamplingDispatchFence } from "./sampling-dispatch.ts";
import { acceptsArchwayContext, archwayContextHeaders } from "./mail-providers.ts";
import { allowsCapability } from "../domain/billing.ts";
import { mintCollectionLinkToken } from "../domain/collection-link.ts";
import type { Clock } from "../domain/deadline.ts";
import {
  emailHmac,
  emailHmacsForAllKeys,
  emailHmacsForKeys,
  isSingleEmailAddress,
} from "../domain/email.ts";
import { renderReviewRequestEmail } from "../domain/email-template.ts";
import { isRatingGatedCopy } from "../domain/incentive-disclosure.ts";
import { invitationOffer, isProgramOfferable } from "../domain/incentives.ts";
import { decryptTenantText, encryptTenantText, type Keyring } from "../domain/keyring.ts";
import {
  REQUEST_STEPS,
  nextRequestStep,
  requestStepEnabled,
  requestTransition,
  type RequestExitReason,
  type RequestStep,
} from "../domain/request.ts";
import { DEFAULT_REQUEST_POLICY, type RequestPolicyConfig } from "../domain/reviews-profile.ts";
import { isUuid } from "../domain/uuid.ts";
import { removeCheckoutOrders } from "../store/checkout-cro.ts";
import { withTenantTransaction, workflowSqlClient, type Db } from "../store/db.ts";
import { stopTenantIntegrationDeliveries } from "../store/ecosystem-integrations.ts";
import { getProgram } from "../store/incentives.ts";
import { activeProfileRevision, activeRequestPolicy } from "../store/profiles.ts";
import {
  cancelOpenRequestsForEmailOrCustomer,
  cancelOpenRequestsForTenant,
  captureRedactionTargetsInTx,
  claimRequestSend,
  distinctEmailKeyIdsForRequests,
  findRequestById,
  findRequestByOrderStep,
  hasExistingReviewForProducts,
  hasRecentSentRequest,
  insertLegacySuppression,
  insertRequestRow,
  isSuppressedInDb,
  lockCustomerConsent,
  lockExistingRequestOrderForUpsert,
  lockInvitationAddress,
  listRequestsForOrder,
  markOrderTimestamp,
  markRequestBounceByMessageId,
  markRequestEngagement,
  markRequestEngagementByMessageId,
  markTenantUninstalled,
  readRequestHealth,
  readRequestOrder,
  releaseRequestSendClaim,
  revokeRequestOrdersForRedaction,
  scrubRequestOrdersForCustomer,
  scrubRequestsForRedaction,
  applyCustomerConsentUpdate,
  updateRequestState,
  upsertRequestOrder,
  withdrawCustomerSmsConsent,
  type OrderLineItemMeta,
  type RequestEngagement,
  type RequestRow,
  type ReviewRequestOrderRow,
} from "../store/requests.ts";
import {
  assertTenantActive,
  lockTenantLifecycle,
  lockTenantRedactionGateExclusive,
  lockTenantRedactionGateShared,
  lockTenantState,
} from "../store/tenants.ts";
import type { ReviewCore } from "./review-core.ts";
import { createPgFeedbackDedupeStore, createPgSendIdempotencyStore } from "./sender-stores.ts";
import { createShadowSinkMailProvider } from "./shadow-fence.ts";
import {
  CaptureSmsProvider,
  createShadowSinkSmsProvider,
  type SmsProvider,
} from "./sms-providers.ts";
import { registerSmsRequestWorkflow, smsIdempotencyKey } from "./sms-requests.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";
import { normalizePhoneE164 } from "../domain/sms.ts";
import { resolveSmsSettings } from "../domain/sms-settings.ts";
import { clearOrderPhone, deleteSmsSendsForOrders } from "../store/sms.ts";

const WORKFLOW_SEND_REVIEW_REQUEST = "reviews.send_request";

const DAY_MS = 86_400_000;
const MAX_CACHED_ORDER_REQUESTS = 4096;

const SUPPRESSION_SEVERITY: Readonly<Record<SuppressionReason, number>> = {
  erased_tombstone: 3,
  hard_bounce: 2,
  invalid_email: 2,
  spam_complaint: 1,
  unsubscribe: 1,
  soft_bounce_threshold: 1,
  manual_suppressed: 1,
};

function createPgSuppressionStore(pool: pg.Pool): SuppressionStore {
  return {
    async get(workspaceId, hash) {
      if (!isUuid(workspaceId)) return null;
      return withTenantTransaction(pool, workspaceId, async (db) => {
        const { rows } = await db.query<{
          reason: SuppressionReason;
          source: string;
          suppressed_at: Date;
        }>(
          `select reason, source, suppressed_at
           from mail_suppression_v2
           where tenant_id = $1 and email_hmac = $2`,
          [workspaceId, hash],
        );
        const row = rows[0];
        if (!row) return null;
        return {
          workspaceId,
          emailHmac: hash,
          reason: row.reason,
          source: row.source,
          suppressedAt: row.suppressed_at.toISOString(),
        };
      });
    },
    async putIfMoreSevere(record: SuppressionRecord) {
      if (!isUuid(record.workspaceId)) return false;
      const severity = SUPPRESSION_SEVERITY[record.reason] ?? 1;
      return withTenantTransaction(pool, record.workspaceId, async (db) => {
        // Tenant row before the address lock, as shop/redact takes it. Once shop/redact begins it
        // erases suppressions, so a late write would bring one back. An uninstall keeps them.
        const state = await lockTenantState(db, record.workspaceId);
        if (!state || state === "redacting") return false;
        await lockInvitationAddress(db, record.workspaceId, record.emailHmac);
        const { rowCount } = await db.query(
          `insert into mail_suppression_v2 (tenant_id, email_hmac, reason, severity, source, suppressed_at)
           values ($1, $2, $3, $4, $5, $6)
           on conflict (tenant_id, email_hmac) do update set
             reason = excluded.reason,
             severity = excluded.severity,
             source = excluded.source,
             suppressed_at = excluded.suppressed_at
           where mail_suppression_v2.reason <> 'erased_tombstone'
             and excluded.severity >= mail_suppression_v2.severity
             -- Within marketing suppressions, complaints outrank opt-outs and both outrank holds.
             and (mail_suppression_v2.reason not in ('unsubscribe', 'spam_complaint')
                  or excluded.severity > mail_suppression_v2.severity
                  or (mail_suppression_v2.reason = 'unsubscribe' and excluded.reason = 'spam_complaint'))`,
          [
            record.workspaceId,
            record.emailHmac,
            record.reason,
            severity,
            record.source,
            new Date(record.suppressedAt),
          ],
        );
        return (rowCount ?? 0) > 0;
      });
    },
  };
}

function shipmentCoversOrder(
  items: readonly OrderLineItemMeta[],
  quantities: ReadonlyMap<string, number>,
): boolean {
  // A shipment without lines can only establish delivery of a single unit.
  if (quantities.size === 0) {
    return items.length === 1 && items[0]!.quantity === 1;
  }
  return (
    quantities.size === items.length &&
    new Set(items.map((item) => item.lineItemId)).size === items.length &&
    items.every(
      ({ lineItemId, quantity }) => quantity != null && quantities.get(lineItemId) === quantity,
    )
  );
}

export interface OrderCreatedInput {
  readonly incompleteShipment?: true;
  readonly fulfillmentSnapshot?: {
    readonly emailConsentProvided: boolean;
    readonly smsConsentProvided: boolean;
  };
  /** Positive cancellation evidence only. An older active snapshot never reopens the order. */
  readonly cancelled?: true;
  readonly orderId: string;
  readonly customerId?: string | null;
  readonly email?: string | null;
  readonly displayName?: string | null;
  readonly hasMarketingConsent: boolean;
  /** Raw host phone. Stored only encrypted, only with SMS consent, and only if it normalizes. */
  readonly phone?: string | null;
  /** Explicit SMS marketing consent. Email consent never stands in for it. */
  readonly hasSmsConsent?: boolean;
  readonly isTestOrder: boolean;
  readonly items: readonly OrderLineItemMeta[];
}

export interface RequestServiceDeps extends InvitationBilling {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly keyring: Keyring;
  readonly core: Pick<ReviewCore, "exportProfile">;
  readonly mailProvider?: MailProviderDispatch;
  readonly transactionalMailProvider?: MailProviderDispatch;
  readonly expectedSenderAdapter?: RequestPolicyConfig["senderAdapter"];
  /** Bypass tenant `senderAdapter` equality check (used by Shadow Mode / `MAIL_PROVIDER=shadow_sink`). */
  readonly bypassSenderAdapterCheck?: boolean;
  readonly shadowMode?: boolean;
  readonly shadowSinkUrl?: string;
  readonly shadowFetch?: typeof fetch;
  readonly shadowLog?: (line: string) => void;
  readonly idempotencyStore?: SendIdempotencyStore;
  readonly feedbackDedupeStore?: FeedbackDedupeStore;
  readonly senderHmacSecret: string;
  readonly appBaseUrl: string;
  readonly onMessagingEvent?: (event: CanonicalMessagingEvent) => void | Promise<void>;
  /** SMS transport. Default: in-memory capture. Shadow Mode always uses the shadow sink. */
  readonly smsProvider?: SmsProvider;
  /** Bypass the tenant `sms.provider` equality check (`SMS_PROVIDER=shadow_sink`). */
  readonly bypassSmsProviderCheck?: boolean;
  /** `TWILIO_SENDER_BINDINGS_JSON`: which sender numbers each tenant may use on Twilio. */
  readonly twilioSenderBindings?: ReadonlyMap<string, ReadonlySet<string>>;
  /** `DEFAULT_SENDER_DOMAIN`. Defaults to `UNCONFIGURED_SENDER_DOMAIN`. */
  readonly defaultSenderDomain?: string;
}

export interface KeyedEmailHmac {
  readonly hmac: string;
  readonly keyId: string | null;
}

/** The keyed email HMACs stored on a customer redaction job, skipping malformed entries. */
function extractHmacs(raw: unknown): KeyedEmailHmac[] {
  const out: KeyedEmailHmac[] = [];
  if (!Array.isArray(raw)) return out;
  for (const entry of raw) {
    if (
      entry &&
      typeof entry === "object" &&
      typeof (entry as { hmac?: unknown }).hmac === "string"
    ) {
      const rawKey = (entry as { keyId?: unknown }).keyId;
      out.push({
        hmac: (entry as { hmac: string }).hmac,
        keyId: typeof rawKey === "string" ? rawKey : null,
      });
    }
  }
  return out;
}

export interface CustomerRedactionJobScope {
  readonly jobId: string;
  readonly revision: number;
  readonly emails: readonly string[];
  readonly emailHmacs: readonly KeyedEmailHmac[];
  readonly orderIds: readonly string[];
  readonly reviewIds: readonly string[];
}

export interface CustomerRedactionJobUpdateResult {
  readonly jobId: string;
  readonly revision: number;
  readonly matchedExpectedRevision: boolean;
  readonly reopened: boolean;
  readonly discoveredEmails?: readonly string[];
  readonly discoveredEmailHmacs?: readonly KeyedEmailHmac[];
  readonly discoveredOrderIds?: readonly string[];
}

export type CustomerRedactionJobCompletionResult =
  | { readonly completed: true }
  | { readonly completed: false; readonly openJob: CustomerRedactionJobScope };

/**
 * The sender domain when neither the tenant's request policy nor `DEFAULT_SENDER_DOMAIN` names one.
 * The reserved `.invalid` name (RFC 6761) can never deliver or impersonate a real sender. The
 * runtime config refuses a live `MAIL_PROVIDER` without `DEFAULT_SENDER_DOMAIN`, so only shadow
 * and test senders ever see it.
 */
export const UNCONFIGURED_SENDER_DOMAIN = "sender-domain-not-configured.invalid";

export type RequestSender = UnifiedSenderService & {
  /** `DEFAULT_SENDER_DOMAIN`, for tenants whose request policy names no `senderDomain`. */
  readonly defaultSenderDomain: string;
  readonly forCouponDispatch: (expiresAt: Date) => UnifiedSenderService;
  readonly forSamplingDispatch: (fence: SamplingDispatchFence) => UnifiedSenderService;
};

export interface RequestService {
  readonly runner: PostgresWorkflowRunner;
  readonly sender: RequestSender;
  readonly importOptOuts: ReturnType<typeof createOptOutImporter>;
  /** The PostgreSQL row version is valid only for an immediate fulfillment check. */
  recordOrderCreated(tenantId: string, input: OrderCreatedInput): Promise<string | null>;
  /** Omit quantities for a trusted order-wide delivery. A sparse host event passes an empty map. */
  handleFulfillmentDelivered(
    tenantId: string,
    orderId: string,
    quantities?: ReadonlyMap<string, number>,
  ): Promise<void>;
  /** `sendNow` skips the policy delay: the first request is due on the next worker tick. */
  handleOrderFulfilled(
    tenantId: string,
    orderId: string,
    expectedVersion?: string | null,
    options?: { readonly sendNow?: boolean },
  ): Promise<void>;
  /** The send workflow's sender check: `false` when the policy names a sender this server lacks. */
  senderConfigured(policy: RequestPolicyConfig): boolean;
  /**
   * The send workflow's recipient suppression check, on the caller's transaction: every keyring
   * HMAC of the address, the customer, and the sender's workspace hash `mail_suppression_v2` uses.
   */
  isRecipientSuppressed(
    db: Db,
    tenantId: string,
    recipient: { readonly emailHmac: string | null; readonly customerId: string | null },
    email: string,
  ): Promise<boolean>;
  /**
   * `rememberIfMissing` records a verified cancellation for an order not yet recorded, at
   * `cancelledAt` (default now), so a later `orders/create` for it schedules nothing.
   */
  handleOrderCancelled(
    tenantId: string,
    orderId: string,
    options?: { readonly rememberIfMissing: boolean; readonly cancelledAt?: Date },
  ): Promise<void>;
  handleCustomerConsentUpdate(
    tenantId: string,
    customerId: string,
    subscribed: boolean,
    consentAt: Date | null,
  ): Promise<void>;
  /** Clears SMS consent and the stored phone on every order of this customer. */
  handleCustomerSmsConsentWithdrawn(tenantId: string, customerId: string): Promise<void>;
  /**
   * Revokes every collection link for a redacted customer's orders (and any listed order) and
   * recovers the recipient emails and key-versioned HMACs before `handleCustomerRedact` scrubs
   * them, so email-only reviews, Q&A, sampling rosters, and suppressions can still be erased even
   * after contact ciphertext retention expires.
   */
  recoverRedactionTargets(
    tenantId: string,
    customerId: string,
    orderIds?: readonly string[],
  ): Promise<{
    readonly emails: readonly string[];
    readonly emailHmacs: readonly string[];
    readonly keyedEmailHmacs: readonly KeyedEmailHmac[];
    readonly orderIds: readonly string[];
  }>;
  /**
   * Persists (or merges into an existing open) tenant-scoped `customer_redaction_job` BEFORE
   * source records are scrubbed, encrypting plaintext emails under the tenant keyring and keeping
   * key-versioned HMACs, order IDs, and review IDs durable across mid-redaction crashes.
   */
  beginCustomerRedactionJob(
    tenantId: string,
    input: {
      readonly customerId: string;
      readonly emails: readonly string[];
      readonly emailHmacs: readonly KeyedEmailHmac[];
      readonly orderIds: readonly string[];
      readonly reviewIds: readonly string[];
    },
  ): Promise<CustomerRedactionJobScope>;
  /**
   * Unions newly discovered emails, orders, reviews, or email HMACs into an open redaction job.
   * Increments `revision` if any identifier was added and reports whether the DB revision matched
   * `expectedRevision` before this update so concurrent scope enlargements are never lost.
   */
  updateCustomerRedactionJob(
    tenantId: string,
    jobId: string,
    patch: {
      readonly customerId?: string;
      readonly emails?: readonly string[];
      readonly orderIds?: readonly string[];
      readonly reviewIds?: readonly string[];
      readonly emailHmacs?: readonly KeyedEmailHmac[];
      readonly forceBumpRevision?: boolean;
    },
    expectedRevision?: number,
  ): Promise<CustomerRedactionJobUpdateResult | null>;
  /**
   * Transaction-scoped atomic merge-or-reopen for `customer_redaction_job`. When `patch.customerId`
   * is supplied and `jobId` was already completed by an overlapping invocation, establishes (or
   * merges into) a live open recovery job INSIDE the caller's transaction without releasing source
   * locks or rolling back newly captured identities.
   */
  mergeCustomerRedactionJobInTx?(
    db: Db,
    tenantId: string,
    jobId: string,
    patch: {
      readonly customerId?: string;
      readonly emails?: readonly string[];
      readonly orderIds?: readonly string[];
      readonly reviewIds?: readonly string[];
      readonly emailHmacs?: readonly KeyedEmailHmac[];
      readonly forceBumpRevision?: boolean;
    },
    expectedRevision?: number,
  ): Promise<CustomerRedactionJobUpdateResult | null>;
  /**
   * Atomically completes and scrubs the redaction job (including `customer_id = null`) ONLY when
   * its DB `revision` matches `expectedRevision`. If another invocation concurrently enlarged the
   * open job, returns `{ completed: false, openJob }` with the full merged scope so the caller can
   * process the newly merged identifiers before retrying completion.
   */
  completeCustomerRedactionJob(
    tenantId: string,
    jobId: string,
    expectedRevision?: number,
  ): Promise<CustomerRedactionJobCompletionResult>;
  /**
   * `onOrdersScrubbed` runs inside the scrub transaction with every scrubbed order id. Cleanup
   * keyed by those ids commits with the scrub or not at all, so a retry never loses them.
   * `emailHmacs` propagates recovered post-retention hashes even when plaintext emails are absent.
   */
  handleCustomerRedact(
    tenantId: string,
    customerId: string,
    email?: string | readonly string[] | null,
    orderIds?: readonly string[],
    options?: {
      readonly onOrdersScrubbed?: (db: Db, orderIds: readonly string[]) => Promise<void>;
      readonly emailHmacs?: readonly (string | KeyedEmailHmac)[];
      /**
       * Open `customer_redaction_job` to atomically update (or reopen inside this same transaction
       * if concurrently completed) with any late-arriving order/request emails and HMACs captured
       * BEFORE source rows are cleared.
       */
      readonly jobId?: string | null;
      readonly expectedJobRevision?: number | undefined;
      /** Known review IDs to preserve if a closed recovery job must be atomically reopened. */
      readonly reviewIds?: readonly string[];
    },
  ): Promise<{
    /** Every order scrubbed: the listed ones, the customer's, and guest orders matched by email. */
    readonly scrubbedOrderIds: readonly string[];
    /** Full plaintext email union discovered before scrub (including late-arriving orders). */
    readonly discoveredEmails?: readonly string[];
    /** Full key-versioned email HMAC union discovered before scrub (including late orders). */
    readonly discoveredEmailHmacs?: readonly KeyedEmailHmac[];
    /** Revision CAS status if `options.jobId` was updated inside the scrub transaction. */
    readonly jobUpdate?: CustomerRedactionJobUpdateResult | null;
  }>;
  /** Persists `app/uninstalled` and cancels every pending or scheduled request for the tenant. */
  handleAppUninstalled(tenantId: string): Promise<void>;
  recordEngagement(tenantId: string, orderId: string, kind: RequestEngagement): Promise<void>;
  /**
   * Records a provider delivery, open or click event against the request email it names, at any
   * step. Returns false when no request of this tenant carries that provider message id.
   */
  recordEngagementByMessageId(
    tenantId: string,
    providerMessageId: string,
    kind: RequestEngagement,
  ): Promise<boolean>;
  /** First observed bounce, only for a matching provider send. Does not change delivery policy. */
  recordBounceByMessageId(
    tenantId: string,
    provider: "resend" | "ses_tenant",
    providerMessageId: string,
    recipient: string,
  ): Promise<boolean>;
  handleOneClickUnsubscribe(
    token: string,
  ): Promise<
    | { readonly ok: true; readonly tenantId: string }
    | { readonly ok: false; readonly error: string }
  >;
  processDueJobs(workerId: string, maxRuns?: number): Promise<number>;
  mintLinkForOrder(tenantId: string, orderId: string): string | null;
  healthCard(tenantId: string): Promise<{
    readonly byState: Record<string, number>;
    readonly byExitReason: Record<string, number>;
  }>;
}

// Updating sender details must preserve delivery counts, pauses and feedback deduplication.
class RequestDeliverability extends InMemoryTenantDeliverabilityStore {
  private readonly addresses = new Map<string, string>();

  setPostalAddress(tenantId: string, address: string | null | undefined) {
    if (address?.trim()) this.addresses.set(tenantId, address.trim());
    else this.addresses.delete(tenantId);
  }

  override async getStats(tenantId: string) {
    const stats = await super.getStats(tenantId);
    const address = this.addresses.get(tenantId);
    return address ? { ...stats, physicalPostalAddress: address } : stats;
  }
}

export async function readPolicy(
  db: Db,
  tenantId: string,
): Promise<{ readonly version: number | null; readonly config: RequestPolicyConfig }> {
  const policy = await activeRequestPolicy(db, tenantId);
  if (policy) return policy;
  const profile = await activeProfileRevision(db, tenantId);
  return { version: null, config: profile?.profile.requestPolicy ?? DEFAULT_REQUEST_POLICY };
}

function sameShipmentLine(prior: OrderLineItemMeta, item: OrderLineItemMeta) {
  return (
    prior.lineItemId === item.lineItemId &&
    prior.quantity === item.quantity &&
    prior.productId === item.productId &&
    prior.variantId === item.variantId
  );
}

function sameShipmentItems(
  previous: readonly OrderLineItemMeta[],
  incoming: readonly OrderLineItemMeta[],
) {
  if (previous.length !== incoming.length) return false;
  // Legacy variants may share the product ID as a fallback line ID. Only
  // accept those retries in order. Reordering requires unique line IDs.
  if (incoming.every((item, index) => sameShipmentLine(previous[index]!, item))) return true;
  const lines = new Map(previous.map((item) => [item.lineItemId, item]));
  return incoming.every((item) => {
    const prior = lines.get(item.lineItemId);
    return prior !== undefined && lines.delete(item.lineItemId) && sameShipmentLine(prior, item);
  });
}

async function cancelOrderInTransaction(db: Db, tenantId: string, orderId: string, now: Date) {
  await markOrderTimestamp(db, tenantId, orderId, "cancelled_at", now);
  await removeCheckoutOrders(db, tenantId, [orderId], "cancelled", now);
  await clearOrderPhone(db, tenantId, orderId);
  await db.query(
    `update request set state = 'not_requested', exit_reason = 'order_cancelled'
     where tenant_id = $1 and order_id = $2 and state in ('waiting_for_trigger','scheduled')`,
    [tenantId, orderId],
  );
}

export function createRequestService(deps: RequestServiceDeps): RequestService {
  const { pool, clock, keyring, senderHmacSecret, appBaseUrl, getEntitlements } = deps;
  if (deps.getEntitlementsInTx && !getEntitlements)
    throw new Error("Request plan checks require getEntitlements for quotas and coupon offers");
  const shadowMail = deps.shadowMode
    ? createShadowSinkMailProvider({
        ...(deps.shadowSinkUrl ? { sinkUrl: deps.shadowSinkUrl } : {}),
        ...(deps.shadowFetch ? { fetchImpl: deps.shadowFetch } : {}),
        ...(deps.shadowLog ? { log: deps.shadowLog } : {}),
      })
    : undefined;
  const mailProvider = shadowMail ?? deps.mailProvider ?? new CaptureMailProvider();
  const transactionalMailProvider = shadowMail ?? deps.transactionalMailProvider ?? mailProvider;
  const expectedSenderAdapter = deps.expectedSenderAdapter ?? mailProvider.provider;
  const bypassSenderAdapterCheck = Boolean(deps.shadowMode || deps.bypassSenderAdapterCheck);
  const senderConfigured = (policy: RequestPolicyConfig) =>
    bypassSenderAdapterCheck || policy.senderAdapter === expectedSenderAdapter;
  const isRecipientSuppressed: RequestService["isRecipientSuppressed"] = (
    db,
    tenantId,
    recipient,
    email,
  ) =>
    isSuppressedInDb(
      db,
      tenantId,
      [
        ...new Set([
          ...(recipient.emailHmac ? [recipient.emailHmac] : []),
          ...emailHmacsForAllKeys(keyring, tenantId, email).map((entry) => entry.hmac),
        ]),
      ],
      recipient.customerId,
      deriveWorkspaceEmailHmac(senderHmacSecret, tenantId, email),
    );
  const suppressions = createPgSuppressionStore(pool);
  const deliverability = new RequestDeliverability({
    now: () => clock.now().getTime(),
  });
  const senderOptions = {
    hmacSecret: senderHmacSecret,
    suppressions,
    deliverability,
    marketingProvider: mailProvider,
    transactionalProvider: transactionalMailProvider,
    idempotencyStore: deps.idempotencyStore ?? createPgSendIdempotencyStore(pool, clock),
    feedbackDedupeStore: deps.feedbackDedupeStore ?? createPgFeedbackDedupeStore(pool, clock),
    defaultUnsubscribeBaseUrl: `${trimTrailingSlashes(appBaseUrl)}/v1/unsubscribe`,
    now: () => clock.now().getTime(),
    ...(deps.onMessagingEvent ? { onEvent: deps.onMessagingEvent } : {}),
  };
  const defaultSenderDomain = deps.defaultSenderDomain ?? UNCONFIGURED_SENDER_DOMAIN;
  const sender: RequestSender = Object.assign(new UnifiedSenderService(senderOptions), {
    defaultSenderDomain,
    forCouponDispatch(expiresAt: Date) {
      return new UnifiedSenderService({
        ...senderOptions,
        ...couponDispatch(
          clock,
          expiresAt,
          transactionalMailProvider,
          senderOptions.idempotencyStore,
        ),
      });
    },
    forSamplingDispatch(fence: SamplingDispatchFence) {
      return new UnifiedSenderService({
        ...senderOptions,
        ...samplingDispatch(pool, fence, transactionalMailProvider, senderOptions.idempotencyStore),
      });
    },
  });

  const runner = new PostgresWorkflowRunner({
    sql: workflowSqlClient(pool),
    now: () => clock.now(),
    leaseRenewalIntervalMs: 0,
  });

  const billing: InvitationBilling = {
    ...(getEntitlements ? { getEntitlements } : {}),
    ...(deps.getEntitlementsInTx ? { getEntitlementsInTx: deps.getEntitlementsInTx } : {}),
    ...(deps.canOfferProgram ? { canOfferProgram: deps.canOfferProgram } : {}),
  };
  const sms = registerSmsRequestWorkflow({
    billing,
    pool,
    clock,
    keyring,
    runner,
    provider: deps.shadowMode
      ? createShadowSinkSmsProvider({
          ...(deps.shadowSinkUrl ? { sinkUrl: deps.shadowSinkUrl } : {}),
          ...(deps.shadowFetch ? { fetchImpl: deps.shadowFetch } : {}),
          ...(deps.shadowLog ? { log: deps.shadowLog } : {}),
          hmacSecret: senderHmacSecret,
        })
      : (deps.smsProvider ?? new CaptureSmsProvider()),
    bypassProviderCheck: Boolean(deps.shadowMode || deps.bypassSmsProviderCheck),
    senderHmacSecret,
    appBaseUrl,
    ...(deps.twilioSenderBindings ? { twilioSenderBindings: deps.twilioSenderBindings } : {}),
  });

  interface CachedOrderFirstRequest {
    readonly requestId: string;
    readonly customerId: string | null;
    readonly emailHmac: string | null;
  }
  const orderFirstRequestId = new Map<string, CachedOrderFirstRequest>();
  function cacheOrderFirstRequestId(key: string, value: CachedOrderFirstRequest): void {
    if (orderFirstRequestId.has(key)) orderFirstRequestId.delete(key);
    else if (orderFirstRequestId.size >= MAX_CACHED_ORDER_REQUESTS) {
      const oldest = orderFirstRequestId.keys().next().value;
      if (oldest !== undefined) orderFirstRequestId.delete(oldest);
    }
    orderFirstRequestId.set(key, value);
  }

  function loadPolicy(tenantId: string) {
    return withTenantTransaction(pool, tenantId, (db) => readPolicy(db, tenantId));
  }

  // A retry may observe the committed send and reminder before the runner
  // has checkpointed record_send_result. Only resume that exact reminder.
  async function recoverScheduledReminder(
    db: Db,
    order: ReviewRequestOrderRow,
    parent: RequestRow,
    plannedNextStep: RequestStep,
  ) {
    const { tenantId, orderId } = order;
    if (
      !parent.sentAt ||
      parent.submittedAt ||
      parent.bouncedAt ||
      !parent.emailHmac ||
      !parent.emailKeyId ||
      order.cancelledAt ||
      order.revokedAt ||
      order.isTestOrder ||
      !order.emailHmac ||
      !order.emailKeyId ||
      !order.recipientEmailEnc ||
      !order.recipientEmailEncKeyId
    )
      return null;
    const { config } = await readPolicy(db, tenantId);
    const next = nextRequestStep(parent.step, config.reminders);
    if (
      !next ||
      next !== plannedNextStep ||
      !requestStepEnabled(config, next) ||
      (!bypassSenderAdapterCheck && config.senderAdapter !== expectedSenderAdapter) ||
      (config.consentMode === "subscribed_only" && !order.hasMarketingConsent)
    )
      return null;
    const rows = await listRequestsForOrder(db, tenantId, orderId);
    const first = rows.find((row) => row.step === "first");
    const child = rows.find((row) => row.step === next);
    if (
      first?.state !== "sent" ||
      first.emailHmac !== parent.emailHmac ||
      first.emailKeyId !== parent.emailKeyId ||
      child?.state !== "scheduled" ||
      !(child.scheduledAt instanceof Date) ||
      !(child.scheduledAt > parent.sentAt) ||
      !isDeepStrictEqual(child.lineItemIds, parent.lineItemIds) ||
      child.emailHmac !== parent.emailHmac ||
      child.emailKeyId !== parent.emailKeyId ||
      child.sentAt ||
      child.submittedAt ||
      child.providerMessageId !== null
    )
      return null;

    // Retained hashes can identify a previous address for erasure. Check
    // the current address under the original key, including after rotation.
    let email: string;
    try {
      email = decryptTenantText(
        keyring,
        tenantId,
        "order_pii",
        order.recipientEmailEncKeyId,
        order.recipientEmailEnc,
      );
    } catch {
      return null;
    }
    const hashes = new Map(
      emailHmacsForAllKeys(keyring, tenantId, email).map(({ keyId, hmac }) => [keyId, hmac]),
    );
    if (
      hashes.get(parent.emailKeyId) !== parent.emailHmac ||
      hashes.get(order.emailKeyId) !== order.emailHmac
    )
      return null;
    const items = requestItems(config, order.items);
    if (
      !items.length ||
      (await isSuppressedInDb(
        db,
        tenantId,
        [...hashes.values()],
        order.customerId,
        deriveWorkspaceEmailHmac(senderHmacSecret, tenantId, email),
      )) ||
      (await hasExistingReviewForProducts(
        db,
        tenantId,
        order.emailHmac,
        order.customerId,
        items.map(({ productId }) => productId),
      ))
    )
      return null;
    return {
      reminderRequestId: child.id,
      reminderStep: next,
      reminderAtIso: child.scheduledAt.toISOString(),
    };
  }

  async function scheduleOrderRequest(
    tenantId: string,
    orderId: string,
    trigger:
      | { basis: "delivered"; quantities: ReadonlyMap<string, number> | undefined }
      | { basis: "fulfilled"; expectedVersion: string | null | undefined; sendNow: boolean },
  ): Promise<void> {
    const { basis } = trigger;
    const now = clock.now();
    const { version, config } = await loadPolicy(tenantId);
    const delayDays =
      trigger.basis === "fulfilled" && trigger.sendNow ? 0 : requestDelay(config, basis);
    const sendAt = new Date(now.getTime() + delayDays * DAY_MS);

    const scheduled = await withTenantTransaction(pool, tenantId, async (db) => {
      // Strict global lock DAG:
      // Level 0:   tenant (FOR SHARE)
      // Level 0.5: tenant_redaction_gate (SHARED)
      // Level 2:   review_request_order (FOR UPDATE — acquired BEFORE reading order identity and
      //            retained through request insertion so a concurrent `recordOrderCreated`
      //            different-customer replacement can never race between read and insert)
      // Level 3:   request (INSERT / UPDATE)
      if ((await lockTenantLifecycle(db, tenantId)) !== "active") return null;
      await lockTenantRedactionGateShared(db, tenantId);
      const order = await readRequestOrder(db, tenantId, orderId, "update");
      if (!order) return null;
      if (trigger.basis === "delivered") {
        if (trigger.quantities && !shipmentCoversOrder(order.items, trigger.quantities))
          return null;
      } else if (
        trigger.expectedVersion !== undefined &&
        trigger.expectedVersion !== order.rowVersion
      ) {
        // A newer snapshot arrived after the full one. Only that writer can prove fulfillment now.
        return null;
      }

      await markOrderTimestamp(
        db,
        tenantId,
        orderId,
        basis === "delivered" ? "delivered_at" : "fulfilled_at",
        now,
      );
      if (order.cancelledAt !== null) return null;
      // A phone no SMS flow will use is not kept, not even encrypted.
      const smsWanted = sms.wants(config, order);
      if (!smsWanted) await clearOrderPhone(db, tenantId, orderId);

      let req = await findRequestByOrderStep(db, tenantId, orderId, "first");
      if (!req) {
        const created = requestTransition("none", "create_waiting");
        if (!created.ok) throw new Error("request machine refused create_waiting");
        req = await insertRequestRow(db, {
          tenantId,
          orderId,
          lineItemIds: requestItems(config, order.items).map((i) => i.lineItemId),
          policyVersion: version,
          step: "first",
          state: created.to,
          exitReason: null,
          scheduledAt: null,
          emailHmac: order.emailHmac,
          emailKeyId: order.emailKeyId,
        });
      }
      cacheOrderFirstRequestId(`${tenantId}:${orderId}`, {
        requestId: req.id,
        customerId: order.customerId,
        emailHmac: order.emailHmac,
      });

      if (req.state === "scheduled" && req.scheduledAt !== null) {
        return { requestId: req.id, sendAt: req.scheduledAt, smsWanted };
      }
      if (req.state !== "waiting_for_trigger") return null;

      const step = requestTransition(req.state, "trigger_seen");
      if (!step.ok) return null;
      await updateRequestState(db, {
        tenantId,
        requestId: req.id,
        state: step.to,
        exitReason: null,
        scheduledAt: sendAt,
      });
      return { requestId: req.id, sendAt, smsWanted };
    });

    if (!scheduled) return;
    await runner.start({
      workspaceId: tenantId,
      workflowName: WORKFLOW_SEND_REVIEW_REQUEST,
      idempotencyKey: `req:${scheduled.requestId}:first`,
      input: {
        tenantId,
        orderId,
        requestId: scheduled.requestId,
        step: "first",
      },
      runAt: scheduled.sendAt,
    });
    if (scheduled.smsWanted) await sms.startFirst(tenantId, orderId, scheduled.sendAt);
  }

  runner.register<{
    tenantId: string;
    orderId: string;
    requestId: string;
    step: RequestStep;
  }>(WORKFLOW_SEND_REVIEW_REQUEST, async (input, ctx) => {
    const { tenantId, orderId, requestId, step } = input;
    const now = clock.now();
    const { config: policy, version: policyVersion } = await loadPolicy(tenantId);

    const evaluation = await ctx.step("evaluate_eligibility", async () => {
      // Before the transaction: the resolver may use its own pool connection.
      const entitlements =
        step === "first" && getEntitlements ? await getEntitlements(tenantId) : undefined;
      return withTenantTransaction(pool, tenantId, async (db) => {
        // Strict global lock DAG: Level 0 (tenant) -> Level 0.5 (SHARED gate) ->
        // Level 2 (review_request_order FOR SHARE) -> Level 3 (request).
        const lifecycle = await lockTenantLifecycle(db, tenantId);
        await lockTenantRedactionGateShared(db, tenantId);
        const order = await readRequestOrder(db, tenantId, orderId, "share");
        if (!order) return { action: "skip" as const };
        const req = await findRequestById(db, tenantId, requestId);
        if (!req || (req.state !== "scheduled" && req.state !== "waiting_for_trigger")) {
          return { action: "skip" as const };
        }

        const failWith = async (reason: RequestExitReason) => {
          const next = requestTransition(req.state, "eligibility_failed");
          if (next.ok) {
            await updateRequestState(db, {
              tenantId,
              requestId,
              state: next.to,
              exitReason: reason,
            });
          }
          return { action: "exit" as const, reason };
        };

        if (lifecycle !== "active") return failWith("paused");
        if (order.isTestOrder) return failWith("test_order");
        if (!requestStepEnabled(policy, step)) return failWith("paused");
        if (entitlements) {
          if (!entitlements.active) return failWith("paused");
          if (entitlements.monthlyOrderLimit !== null) {
            const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
            const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
            const usage = await db.query<{ n: number }>(
              `select count(*)::int as n from request
               where tenant_id = $1 and step = 'first' and sent_at >= $2 and sent_at < $3`,
              [tenantId, monthStart, nextMonth],
            );
            if ((usage.rows[0]?.n ?? 0) >= entitlements.monthlyOrderLimit) {
              return failWith("paused");
            }
          }
        }
        if (!senderConfigured(policy)) return failWith("paused");
        if (order.cancelledAt !== null) return failWith("order_cancelled");
        if (order.revokedAt !== null) return failWith("suppressed");
        if (!order.recipientEmailEnc || !order.recipientEmailEncKeyId || !order.emailHmac) {
          return failWith("no_email");
        }

        const eligibleItems = requestItems(policy, order.items);
        if (eligibleItems.length === 0) return failWith("product_excluded");

        if (policy.consentMode === "subscribed_only" && !order.hasMarketingConsent) {
          return failWith("no_consent");
        }

        // Check the legacy table and the @archwayai/sender-port suppression rows on THIS
        // transaction's client: a second pool connection here deadlocks a `max: 1` pool.
        const plainEmail = decryptTenantText(
          keyring,
          tenantId,
          "order_pii",
          order.recipientEmailEncKeyId,
          order.recipientEmailEnc,
        );
        if (await isRecipientSuppressed(db, tenantId, order, plainEmail)) {
          return failWith("suppressed");
        }

        const alreadyReviewed = await hasExistingReviewForProducts(
          db,
          tenantId,
          order.emailHmac,
          order.customerId,
          eligibleItems.map((i) => i.productId),
        );
        if (alreadyReviewed) return failWith("already_reviewed");

        if (step === "first") {
          await db.query(
            "select pg_advisory_xact_lock(hashtextextended($1::text || ':buyer:' || $2, 0))",
            [tenantId, order.emailHmac],
          );
          const dedupSince = new Date(now.getTime() - policy.dedupWindowDays * DAY_MS);
          const recent = await hasRecentSentRequest(
            db,
            tenantId,
            order.emailHmac,
            dedupSince,
            orderId,
          );
          if (recent) return failWith("recent_request");
          await claimRequestSend(db, tenantId, requestId, now);
        } else {
          // A reminder goes to every buyer who has not reviewed and can still be mailed. Opens
          // and clicks are never required: privacy proxies (Apple MPP) hide or fake them.
          const earlier = (await listRequestsForOrder(db, tenantId, orderId)).filter(
            (row) => REQUEST_STEPS.indexOf(row.step) < REQUEST_STEPS.indexOf(step),
          );
          if (!earlier.some((row) => row.step === "first")) return failWith("already_reviewed");
          if (earlier.some((row) => row.state === "submitted")) return failWith("already_reviewed");
          if (earlier.some((row) => row.state === "bounced" || row.state === "complained")) {
            return failWith("suppressed");
          }
        }

        return { action: "send" as const, itemCount: eligibleItems.length };
      });
    });

    if (evaluation.action !== "send") return evaluation;

    const sendOutcome = await ctx.step(
      "dispatch_mail",
      async () => {
        // A resumed workflow may reuse eligibility decided before the merchant changed the policy.
        if (
          !requestStepEnabled(policy, step) ||
          (!bypassSenderAdapterCheck && policy.senderAdapter !== expectedSenderAdapter)
        ) {
          return { ok: false as const, reason: "paused" as RequestExitReason };
        }
        const loaded = await withTenantTransaction(pool, tenantId, async (db) => {
          // Strict global lock DAG: Level 0 (tenant) -> Level 0.5 (SHARED gate) ->
          // Level 2 (review_request_order FOR SHARE) -> Level 3 (request read).
          if ((await lockTenantLifecycle(db, tenantId)) !== "active") return "paused" as const;
          await lockTenantRedactionGateShared(db, tenantId);
          const order = await readRequestOrder(db, tenantId, orderId, "share");
          const firstReq = await findRequestByOrderStep(db, tenantId, orderId, "first");
          // A delayed order update can restore stale consent after a customer-keyed opt-out.
          if (order && (await isSuppressedInDb(db, tenantId, order.emailHmac, order.customerId))) {
            if (policy.consentMode === "subscribed_only" && !order.hasMarketingConsent) {
              return "no_consent" as const;
            }
            return "suppressed" as const;
          }
          if (
            !order ||
            order.revokedAt !== null ||
            !order.recipientEmailEnc ||
            !order.recipientEmailEncKeyId
          ) {
            return "no_email" as const;
          }
          if (order.cancelledAt !== null) return "order_cancelled" as const;
          if (order.isTestOrder) return "test_order" as const;
          if (firstReq?.state === "submitted") return "already_reviewed" as const;
          const items = requestItems(policy, order.items);
          if (!items.length) return "product_excluded" as const;
          const toEmail = decryptTenantText(
            keyring,
            tenantId,
            "order_pii",
            order.recipientEmailEncKeyId,
            order.recipientEmailEnc,
          );
          const allKeyHmacs = [
            ...new Set([
              ...(order.emailHmac ? [order.emailHmac] : []),
              ...emailHmacsForAllKeys(keyring, tenantId, toEmail).map((entry) => entry.hmac),
            ]),
          ];
          if (
            await isSuppressedInDb(
              db,
              tenantId,
              allKeyHmacs,
              order.customerId,
              deriveWorkspaceEmailHmac(senderHmacSecret, tenantId, toEmail),
            )
          ) {
            if (policy.consentMode === "subscribed_only" && !order.hasMarketingConsent) {
              return "no_consent" as const;
            }
            return "suppressed" as const;
          }
          return {
            order,
            firstReq,
            items,
            toEmail,
            allKeyHmacs,
            program: await getProgram(db, tenantId),
            locale: (await activeProfileRevision(db, tenantId))?.profile.widgets.defaultLocale,
          };
        });
        if (typeof loaded === "string") {
          return { ok: false as const, reason: loaded };
        }
        const { order, firstReq, items, toEmail, allKeyHmacs, program, locale } = loaded;
        if (!isSingleEmailAddress(toEmail)) {
          return { ok: false as const, reason: "no_email" as RequestExitReason };
        }

        if (
          !firstReq?.emailHmac ||
          !firstReq.emailKeyId ||
          emailHmac(keyring, tenantId, toEmail, firstReq.emailKeyId).hmac !== firstReq.emailHmac
        ) {
          return { ok: false as const, reason: "suppressed" as RequestExitReason };
        }
        const firstRequestId = firstReq.id;
        deliverability.setPostalAddress(tenantId, policy.postalAddress);

        const nowSec = Math.floor(now.getTime() / 1000);
        const offered =
          isProgramOfferable(program) &&
          allowsCapability(await getEntitlements?.(tenantId), "incentiveCoupons") &&
          (!deps.canOfferProgram || (await deps.canOfferProgram(tenantId, program)))
            ? program
            : null;
        const offer = offered ? invitationOffer(offered) : null;
        const linkToken = mintCollectionLinkToken(
          keyring,
          {
            tenantId,
            requestId: firstRequestId,
            offer,
            orderId,
            boundIdentity: {
              customerId: order.customerId,
              emailHmac: order.emailHmac,
            },
          },
          nowSec,
        );
        // The links carry the email's language, so the form and unsubscribe page match the email.
        const langQuery = locale ? `lang=${locale}` : "";
        const collectUrl = `${trimTrailingSlashes(appBaseUrl)}/v1/collect/${linkToken}${langQuery && `?${langQuery}`}`;

        const workspaceKey = deriveWorkspaceHmacKey(senderHmacSecret, tenantId);
        const senderEmailHash = deriveWorkspaceEmailHmac(senderHmacSecret, tenantId, toEmail);
        const unsubscribeToken = mintUnsubscribeToken(
          { workspaceId: tenantId, emailHmac: senderEmailHash, nowSec },
          workspaceKey,
        );

        const fromDomain = policy.senderDomain ?? defaultSenderDomain;
        const rawFromName = policy.senderName ?? "Store Reviews";
        const fromName = isRatingGatedCopy(rawFromName) ? "Store Reviews" : rawFromName;
        const email = renderReviewRequestEmail({
          template: policy.emailTemplate,
          step,
          storeName: fromName,
          collectUrl,
          items,
          incentiveDisclosure: offered?.disclosureText ?? null,
          incentiveRewardType: offered?.rewardType ?? null,
          incentiveFacts: offered
            ? {
                rewardType: offered.rewardType,
                rewardValue: offered.rewardValue,
                currencyCode: offered.currencyCode,
                minOrderCents: offered.minOrderCents,
                requireMedia: offered.requireMedia,
              }
            : null,
          postalAddress: policy.postalAddress,
          unsubscribeUrl: `${trimTrailingSlashes(appBaseUrl)}/v1/unsubscribe/one-click?token=${encodeURIComponent(unsubscribeToken)}${langQuery && `&${langQuery}`}`,
          ...(locale ? { locale } : {}),
        });
        const invitationSender = new UnifiedSenderService({
          ...senderOptions,
          ...invitationDispatch(
            pool,
            order,
            {
              policy,
              offer,
              billing,
              requestId,
              policyVersion,
              plannedNextStep: nextRequestStep(step, policy.reminders),
              items,
              senderAdapter: bypassSenderAdapterCheck ? null : policy.senderAdapter,
            },
            senderEmailHash,
            mailProvider,
            senderOptions.idempotencyStore,
            allKeyHmacs,
          ),
        });
        const result = await invitationSender.send({
          idempotencyKey: `reviews:${requestId}:${step}`,
          workspaceId: tenantId,
          tenantKey: tenantId,
          stream: "reviews_request",
          ...(order.customerId ? { recipientProfileId: order.customerId } : {}),
          toEmail,
          fromName,
          fromEmail: `reviews@${fromDomain}`,
          subject: email.subject,
          html: email.html,
          text: email.text,
          ...(acceptsArchwayContext(mailProvider)
            ? {
                headers: archwayContextHeaders("review_requested", {
                  collect_url: collectUrl,
                  order_id: orderId,
                  step,
                }),
              }
            : {}),
          unsubscribeToken,
          unsubscribeBaseUrl: `${trimTrailingSlashes(appBaseUrl)}/v1/unsubscribe`,
          hasMarketingConsent:
            policy.consentMode === "existing_customer_optout" ? true : order.hasMarketingConsent,
          consentScope: "marketing",
          metadata: { sourceApp: "reviews" },
        });

        if (result.ok && (result.status === "sent" || result.status === "queued")) {
          return {
            ok: true as const,
            providerMessageId: result.providerMessageId ?? result.deliveryId,
            plannedNextStep:
              "invitationNextStep" in result &&
              (result.invitationNextStep === "reminder" ||
                result.invitationNextStep === "reminder_2")
                ? result.invitationNextStep
                : null,
          };
        }
        if (result.status === "paused_deliverability") {
          return { ok: false as const, reason: "paused" as RequestExitReason };
        }
        if (
          result.status === "rejected" &&
          "requestExitReason" in result &&
          result.requestExitReason === "already_reviewed"
        ) {
          return { ok: false as const, reason: "already_reviewed" as const };
        }
        const mappedReason: RequestExitReason =
          result.suppressReason === "missing_consent"
            ? "no_consent"
            : result.suppressReason === "unsubscribe" ||
                result.suppressReason === "hard_bounce" ||
                result.suppressReason === "spam_complaint" ||
                result.suppressReason === "erased_tombstone"
              ? "suppressed"
              : "send_failed";
        return { ok: false as const, reason: mappedReason };
      },
      { sideEffect: true },
    );

    // Compute this outside record_send_result. Old runs can replay its saved
    // child and date without executing any of the scheduling checks below.
    const successor = nextRequestStep(step, REQUEST_STEPS.length - 1);
    const nextStep = sendOutcome.ok && sendOutcome.plannedNextStep === successor ? successor : null;
    const reminderToSchedule = await ctx.step("record_send_result", async () => {
      return withTenantTransaction(pool, tenantId, async (db) => {
        // Strict global lock DAG: Level 0 (tenant) -> Level 0.5 (SHARED gate) ->
        // Level 2 (review_request_order FOR SHARE) -> Level 3 (request update + reminder insert).
        // Serializes against concurrent `recordOrderCreated` replacement so a reminder row can
        // never be inserted with a replaced customer's stale `email_hmac`.
        const state = await lockTenantState(db, tenantId);
        if (!state || state === "redacting") return null;
        await lockTenantRedactionGateShared(db, tenantId);
        const order = await readRequestOrder(db, tenantId, orderId, "share");
        if (!sendOutcome.ok && step === "first") {
          await releaseRequestSendClaim(db, tenantId, requestId);
        }
        // Serialize the sender result with signed-link submissions. A buyer may
        // already have used the invitation while the provider was responding.
        const req = await findRequestById(db, tenantId, requestId, "update");
        if (req?.state === "not_requested" && req.submittedAt !== null) {
          // Cancellation or suppression won during dispatch. The provider
          // accepted the message, so retain its buyer deduplication window.
          await db.query(
            "update request set submitted_at = null where tenant_id = $1 and id = $2 and state = 'not_requested'",
            [tenantId, requestId],
          );
        }
        if (req?.state === "sent") {
          if (
            state !== "active" ||
            !order ||
            req.orderId !== orderId ||
            req.step !== step ||
            sendOutcome.ok !== true ||
            !req.providerMessageId ||
            req.providerMessageId !== sendOutcome.providerMessageId ||
            !nextStep
          )
            return null;
          return recoverScheduledReminder(db, order, req, nextStep);
        }
        if (!req || req.state !== "scheduled") return null;

        if (!sendOutcome.ok) {
          const next = requestTransition(req.state, "sender_refused");
          if (next.ok) {
            await updateRequestState(db, {
              tenantId,
              requestId,
              state: next.to,
              exitReason: sendOutcome.reason,
            });
          }
          return null;
        }

        const sent = requestTransition(req.state, "sender_accepted");
        if (!sent.ok) return null;
        const early =
          req.step === "first" &&
          req.sentAt !== null &&
          req.submittedAt !== null &&
          req.submittedAt >= req.sentAt;
        const next = early ? requestTransition(sent.to, "review_submitted") : sent;
        if (!next.ok) return null;
        await updateRequestState(db, {
          tenantId,
          requestId,
          state: next.to,
          exitReason: null,
          sentAt: early ? req.sentAt : now,
          providerMessageId: sendOutcome.providerMessageId,
        });
        if (next.to === "submitted") return null;

        // Only the exact successor authorized at dispatch may continue. An
        // older workflow receipt has no proof of the original reminder cap.
        if (!nextStep) return null;
        const remStart = requestTransition("none", "create_reminder");
        const orderStillMatchesRequest =
          order !== undefined &&
          order.revokedAt === null &&
          order.cancelledAt === null &&
          req.emailHmac !== null &&
          (order.emailHmac === req.emailHmac || order.retainedEmailHmacs.includes(req.emailHmac));
        if (state === "active" && remStart.ok && orderStillMatchesRequest) {
          // The provider may have acknowledged after the merchant changed the
          // sequence. Check the next step under the tenant lock before creating it.
          const current = await readPolicy(db, tenantId);
          if (!requestStepEnabled(current.config, nextStep)) return null;
          const reminderAt = new Date(now.getTime() + current.config.reminderDelayDays * DAY_MS);
          const remRow = await insertRequestRow(db, {
            tenantId,
            orderId,
            lineItemIds: req.lineItemIds,
            policyVersion: current.version,
            step: nextStep,
            state: remStart.to,
            exitReason: null,
            scheduledAt: reminderAt,
            emailHmac: req.emailHmac,
            emailKeyId: req.emailKeyId,
          });
          return {
            reminderRequestId: remRow.id,
            reminderStep: nextStep,
            reminderAtIso: reminderAt.toISOString(),
          };
        }
        return null;
      });
    });

    if (!sendOutcome.ok) return { action: "exit" as const, reason: sendOutcome.reason };

    if (nextStep && reminderToSchedule?.reminderStep === nextStep) {
      await runner.start({
        workspaceId: tenantId,
        workflowName: WORKFLOW_SEND_REVIEW_REQUEST,
        idempotencyKey: `req:${reminderToSchedule.reminderRequestId}:${reminderToSchedule.reminderStep}`,
        input: {
          tenantId,
          orderId,
          requestId: reminderToSchedule.reminderRequestId,
          step: reminderToSchedule.reminderStep,
        },
        runAt: new Date(reminderToSchedule.reminderAtIso),
      });
    }

    return { action: "sent" as const };
  });

  /**
   * Atomically merges newly discovered emails, keyed HMACs, order IDs, and review IDs into an open
   * `customer_redaction_job` inside the caller's transaction.
   *
   * If `jobId` was already completed by an overlapping invocation AND `patch.customerId` is
   * provided, atomically merges into any other open job for `(tenantId, customerId)` or inserts a
   * brand-new open `customer_redaction_job` INSIDE THIS SAME TRANSACTION — preserving all upstream
   * `FOR UPDATE` row locks on newly captured orders/reviews with zero rollback-to-reopen window
   * (FINAL2-P1-01).
   */
  async function mergeCustomerRedactionJobInTx(
    db: Db,
    tenantId: string,
    jobId: string,
    patch: {
      readonly customerId?: string;
      readonly emails?: readonly string[];
      readonly orderIds?: readonly string[];
      readonly reviewIds?: readonly string[];
      readonly emailHmacs?: readonly KeyedEmailHmac[];
      readonly forceBumpRevision?: boolean;
    },
    now: Date,
    expectedRevision?: number,
  ): Promise<CustomerRedactionJobUpdateResult | null> {
    if (!isUuid(tenantId) || !isUuid(jobId)) return null;
    if (patch.customerId) {
      await db.query(
        "select pg_advisory_xact_lock(hashtextextended($1::text || ':customer_redact_job:' || $2, 0))",
        [tenantId, patch.customerId],
      );
    }

    type OpenJobRow = {
      id: string;
      revision: number;
      emailsEnc: string | null;
      emailsEncKeyId: string | null;
      emailHmacs: unknown;
      orderIds: string[];
      reviewIds: string[];
    };

    const { rows } = await db.query<OpenJobRow>(
      `select id, revision, emails_enc as "emailsEnc", emails_enc_key_id as "emailsEncKeyId",
         email_hmacs as "emailHmacs", order_ids as "orderIds", review_ids as "reviewIds"
       from customer_redaction_job
       where tenant_id = $1 and id = $2 and completed_at is null
       for update`,
      [tenantId, jobId],
    );
    const current = rows[0];
    if (current) {
      const matchedExpectedRevision =
        expectedRevision === undefined || current.revision === expectedRevision;

      const existingEmails = new Set<string>();
      if (current.emailsEnc && current.emailsEncKeyId) {
        try {
          const parsed: unknown = JSON.parse(
            decryptTenantText(
              keyring,
              tenantId,
              "order_pii",
              current.emailsEncKeyId,
              current.emailsEnc,
            ),
          );
          if (Array.isArray(parsed)) {
            for (const addr of parsed) {
              if (typeof addr === "string" && addr.trim()) {
                existingEmails.add(addr.trim().toLowerCase());
              }
            }
          }
        } catch {
          // Key unavailable: keep existing ciphertext unless new emails expand it.
        }
      }

      const hmacMap = new Map<string, string | null>();
      const addHmac = (hmac: string, keyId: string | null) => {
        const clean = hmac.trim();
        if (!clean) return false;
        const existing = hmacMap.get(clean);
        if (existing === undefined || (existing === null && keyId !== null)) {
          hmacMap.set(clean, keyId);
          return true;
        }
        return false;
      };
      if (Array.isArray(current.emailHmacs)) {
        for (const entry of current.emailHmacs) {
          if (
            entry &&
            typeof entry === "object" &&
            typeof (entry as { hmac?: unknown }).hmac === "string"
          ) {
            const rawKey = (entry as { keyId?: unknown }).keyId;
            addHmac((entry as { hmac: string }).hmac, typeof rawKey === "string" ? rawKey : null);
          }
        }
      }

      let changed = false;
      let emailsChanged = false;
      for (const addr of patch.emails ?? []) {
        const normalized = addr.trim().toLowerCase();
        if (normalized && !existingEmails.has(normalized)) {
          existingEmails.add(normalized);
          changed = true;
          emailsChanged = true;
        }
      }
      for (const entry of patch.emailHmacs ?? []) {
        if (addHmac(entry.hmac, entry.keyId)) changed = true;
      }
      const existingOrders = new Set(current.orderIds ?? []);
      for (const orderId of patch.orderIds ?? []) {
        if (orderId && !existingOrders.has(orderId)) {
          existingOrders.add(orderId);
          changed = true;
        }
      }
      const existingReviews = new Set(current.reviewIds ?? []);
      for (const reviewId of patch.reviewIds ?? []) {
        if (isUuid(reviewId) && !existingReviews.has(reviewId)) {
          existingReviews.add(reviewId);
          changed = true;
        }
      }
      if (!changed && !patch.forceBumpRevision) {
        return {
          jobId: current.id,
          revision: current.revision,
          matchedExpectedRevision,
          reopened: false,
        };
      }

      const nextRevision = current.revision + 1;
      const mergedHmacs = [...hmacMap.entries()].map(([hmac, keyId]) => ({ hmac, keyId }));
      const encrypted = emailsChanged
        ? encryptTenantText(keyring, tenantId, "order_pii", JSON.stringify([...existingEmails]))
        : null;

      await db.query(
        `update customer_redaction_job
         set revision = $3,
             emails_enc = coalesce($4, emails_enc),
             emails_enc_key_id = coalesce($5, emails_enc_key_id),
             email_hmacs = $6::jsonb,
             order_ids = $7::text[],
             review_ids = $8::uuid[],
             updated_at = $9
         where tenant_id = $1 and id = $2 and completed_at is null`,
        [
          tenantId,
          current.id,
          nextRevision,
          encrypted?.ciphertext ?? null,
          encrypted?.keyId ?? null,
          JSON.stringify(mergedHmacs),
          [...existingOrders],
          [...existingReviews],
          now,
        ],
      );
      return {
        jobId: current.id,
        revision: nextRevision,
        matchedExpectedRevision,
        reopened: false,
      };
    }

    // Original `jobId` was already completed by an overlapping invocation. Without `customerId` we
    // cannot establish a replacement job; with `customerId`, atomically merge into any existing
    // open job or insert a brand-new open job inside this same transaction!
    if (!patch.customerId) return null;

    const { rows: openJobs } = await db.query<OpenJobRow>(
      `select id, revision, emails_enc as "emailsEnc", emails_enc_key_id as "emailsEncKeyId",
         email_hmacs as "emailHmacs", order_ids as "orderIds", review_ids as "reviewIds"
       from customer_redaction_job
       where tenant_id = $1 and customer_id = $2 and completed_at is null
       order by created_at asc, id asc
       for update`,
      [tenantId, patch.customerId],
    );

    const emails = new Set<string>(
      (patch.emails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean),
    );
    const hmacMap = new Map<string, string | null>();
    const addHmac = (hmac: string, keyId: string | null) => {
      const clean = hmac.trim();
      if (!clean) return;
      const existing = hmacMap.get(clean);
      if (existing === undefined || (existing === null && keyId !== null)) {
        hmacMap.set(clean, keyId);
      }
    };
    for (const entry of patch.emailHmacs ?? []) addHmac(entry.hmac, entry.keyId);
    const orderIds = new Set<string>((patch.orderIds ?? []).filter(Boolean));
    const reviewIds = new Set<string>((patch.reviewIds ?? []).filter((id) => isUuid(id)));

    for (const job of openJobs) {
      if (job.emailsEnc && job.emailsEncKeyId) {
        try {
          const parsed: unknown = JSON.parse(
            decryptTenantText(keyring, tenantId, "order_pii", job.emailsEncKeyId, job.emailsEnc),
          );
          if (Array.isArray(parsed)) {
            for (const addr of parsed) {
              if (typeof addr === "string" && addr.trim()) {
                emails.add(addr.trim().toLowerCase());
              }
            }
          }
        } catch {
          // Key unavailable: still preserve HMACs, orders, and reviews.
        }
      }
      if (Array.isArray(job.emailHmacs)) {
        for (const entry of job.emailHmacs) {
          if (
            entry &&
            typeof entry === "object" &&
            typeof (entry as { hmac?: unknown }).hmac === "string"
          ) {
            const rawKey = (entry as { keyId?: unknown }).keyId;
            addHmac((entry as { hmac: string }).hmac, typeof rawKey === "string" ? rawKey : null);
          }
        }
      }
      for (const orderId of job.orderIds ?? []) {
        if (orderId) orderIds.add(orderId);
      }
      for (const reviewId of job.reviewIds ?? []) {
        if (isUuid(reviewId)) reviewIds.add(reviewId);
      }
    }

    const mergedEmails = [...emails];
    const mergedHmacs: KeyedEmailHmac[] = [...hmacMap.entries()].map(([hmac, keyId]) => ({
      hmac,
      keyId,
    }));
    const mergedOrders = [...orderIds];
    const mergedReviews = [...reviewIds];
    const encrypted =
      mergedEmails.length > 0
        ? encryptTenantText(keyring, tenantId, "order_pii", JSON.stringify(mergedEmails))
        : null;

    const existingJob = openJobs[0];
    if (existingJob) {
      const nextRevision = existingJob.revision + 1;
      await db.query(
        `update customer_redaction_job
         set revision = $3,
             emails_enc = $4,
             emails_enc_key_id = $5,
             email_hmacs = $6::jsonb,
             order_ids = $7::text[],
             review_ids = $8::uuid[],
             updated_at = $9
         where tenant_id = $1 and id = $2 and completed_at is null`,
        [
          tenantId,
          existingJob.id,
          nextRevision,
          encrypted?.ciphertext ?? null,
          encrypted?.keyId ?? null,
          JSON.stringify(mergedHmacs),
          mergedOrders,
          mergedReviews,
          now,
        ],
      );
      if (openJobs.length > 1) {
        const extraIds = openJobs.slice(1).map((job) => job.id);
        await db.query(
          `delete from customer_redaction_job where tenant_id = $1 and id = any($2::uuid[])`,
          [tenantId, extraIds],
        );
      }
      return {
        jobId: existingJob.id,
        revision: nextRevision,
        matchedExpectedRevision: false,
        reopened: true,
      };
    }

    const newJobId = randomUUID();
    await db.query(
      `insert into customer_redaction_job
         (id, tenant_id, customer_id, revision, emails_enc, emails_enc_key_id, email_hmacs,
          order_ids, review_ids, created_at, updated_at)
       values ($1, $2, $3, 1, $4, $5, $6::jsonb, $7::text[], $8::uuid[], $9, $9)`,
      [
        newJobId,
        tenantId,
        patch.customerId,
        encrypted?.ciphertext ?? null,
        encrypted?.keyId ?? null,
        JSON.stringify(mergedHmacs),
        mergedOrders,
        mergedReviews,
        now,
      ],
    );
    return {
      jobId: newJobId,
      revision: 1,
      matchedExpectedRevision: true,
      reopened: true,
    };
  }

  /**
   * Locks customer consent and all matching order/request rows inside the caller's transaction
   * (fixed-point transitive expansion up to 4 passes), decrypting any readable `recipient_email_enc`
   * and collecting every keyed HMAC, logical order ID scope, and the exact `lockedOrderIds` whose
   * `review_request_order` rows were locked `FOR UPDATE` in `order_id ASC` order.
   * Preserves lock order: `tenant -> lockCustomerConsent -> review_request_order -> request`.
   */
  async function captureCustomerOrderTargetsInTx(
    db: Db,
    tenantId: string,
    customerId: string,
    initialEmails: readonly string[],
    initialOrderIds: readonly string[],
    initialEmailHmacs: readonly (string | KeyedEmailHmac)[],
  ): Promise<{
    readonly allEmails: readonly string[];
    readonly hashes: readonly KeyedEmailHmac[];
    readonly capturedOrderIds: readonly string[];
    readonly lockedOrderIds: readonly string[];
  }> {
    const storedKeys = await distinctEmailKeyIdsForRequests(db, tenantId);
    const heldKeyIds = [...new Set([keyring.currentKeyId(tenantId), ...keyring.keyIds()])];
    const keyIds = [...new Set([...heldKeyIds, ...storedKeys])];

    const emailSet = new Set<string>();
    const hashesByHmac = new Map<string, string | null>();
    const addKeyedHmac = (hmac: string | null | undefined, keyId: string | null | undefined) => {
      const clean = hmac?.trim();
      if (!clean) return;
      const normalizedKey = keyId ?? null;
      const existing = hashesByHmac.get(clean);
      if (existing === undefined || (existing === null && normalizedKey !== null)) {
        hashesByHmac.set(clean, normalizedKey);
      }
    };
    const addEmail = (address: string) => {
      const clean = address.trim().toLowerCase();
      if (!clean) return;
      emailSet.add(clean);
      for (const keyId of keyIds) {
        try {
          const h = emailHmac(keyring, tenantId, clean, keyId);
          addKeyedHmac(h.hmac, h.keyId);
        } catch {
          // Stored key id no longer held by keyring: skip.
        }
      }
    };
    for (const address of initialEmails) addEmail(address);
    for (const entry of initialEmailHmacs) {
      addKeyedHmac(
        typeof entry === "string" ? entry : entry.hmac,
        typeof entry === "string" ? null : entry.keyId,
      );
    }

    const orderIdSet = new Set<string>(initialOrderIds.filter(Boolean));
    const lockedOrderIdSet = new Set<string>();
    let scannedEncryptedOrdersForRotation = false;
    for (let pass = 0; pass < 4; pass++) {
      const prevOrders = orderIdSet.size;
      const prevLocked = lockedOrderIdSet.size;
      const prevHmacs = hashesByHmac.size;
      const captured = await captureRedactionTargetsInTx(db, tenantId, customerId, {
        orderIds: [...orderIdSet],
        emailHmacs: [...hashesByHmac.keys()],
      });
      for (const row of captured.orders) {
        orderIdSet.add(row.orderId);
        lockedOrderIdSet.add(row.orderId);
        addKeyedHmac(row.emailHmac, row.emailKeyId);
        for (const retained of row.retainedEmailHmacs ?? []) {
          addKeyedHmac(retained, null);
        }
        if (row.recipientEmailEnc && row.recipientEmailEncKeyId) {
          try {
            const decrypted = decryptTenantText(
              keyring,
              tenantId,
              "order_pii",
              row.recipientEmailEncKeyId,
              row.recipientEmailEnc,
            );
            addEmail(decrypted);
          } catch {
            // Ciphertext unreadable under current keyring: keyed HMAC is still preserved.
          }
        }
      }
      for (const req of captured.requestHmacs) {
        addKeyedHmac(req.emailHmac, req.emailKeyId);
      }
      // When key rotation is active and we have at least one HMAC (e.g. a post-retention `k1`
      // hash without plaintext email), reconcile any existing encrypted order rows (including
      // revoked orders retaining residual encrypted recipient data from `preserveExistingEmail`,
      // FINAL11-P1-01) stored under a rotated key (`k2`) before locking them in `order_id ASC`
      // order on the next pass (zero locks taken during this scan; caller holds L0.5 EXCLUSIVE).
      if (heldKeyIds.length > 1 && hashesByHmac.size > 0 && !scannedEncryptedOrdersForRotation) {
        scannedEncryptedOrdersForRotation = true;
        type EncOrderRow = {
          orderId: string;
          emailHmac: string | null;
          emailKeyId: string | null;
          recipientEmailEnc: string;
          recipientEmailEncKeyId: string;
        };
        let cursor: string | null = null;
        for (;;) {
          const encOrders: readonly EncOrderRow[] = (
            await db.query<EncOrderRow>(
              `select
                 order_id as "orderId",
                 email_hmac as "emailHmac",
                 email_key_id as "emailKeyId",
                 recipient_email_enc as "recipientEmailEnc",
                 recipient_email_enc_key_id as "recipientEmailEncKeyId"
               from review_request_order
               where tenant_id = $1
                 and recipient_email_enc is not null
                 and recipient_email_enc_key_id is not null
                 and ($2::text is null or order_id > $2::text)
               order by order_id asc
               limit 500`,
              [tenantId, cursor],
            )
          ).rows;
          if (encOrders.length === 0) break;
          cursor = encOrders[encOrders.length - 1]!.orderId;
          for (const row of encOrders) {
            if (lockedOrderIdSet.has(row.orderId)) continue;
            let decrypted: string;
            try {
              decrypted = decryptTenantText(
                keyring,
                tenantId,
                "order_pii",
                row.recipientEmailEncKeyId,
                row.recipientEmailEnc,
              )
                .trim()
                .toLowerCase();
            } catch {
              continue;
            }
            if (!decrypted) continue;
            const derivedAll = emailHmacsForAllKeys(keyring, tenantId, decrypted);
            if (derivedAll.some((entry) => hashesByHmac.has(entry.hmac))) {
              orderIdSet.add(row.orderId);
              addKeyedHmac(row.emailHmac, row.emailKeyId);
              addEmail(decrypted);
            }
          }
          if (encOrders.length < 500) break;
        }
      }
      if (
        orderIdSet.size === prevOrders &&
        lockedOrderIdSet.size === prevLocked &&
        hashesByHmac.size === prevHmacs
      ) {
        break;
      }
    }

    return {
      allEmails: [...emailSet],
      hashes: [...hashesByHmac.entries()].map(([hmac, keyId]) => ({ hmac, keyId })),
      capturedOrderIds: [...orderIdSet],
      lockedOrderIds: [...lockedOrderIdSet],
    };
  }

  return {
    runner,
    sender,
    importOptOuts: createOptOutImporter(deps),

    async recordOrderCreated(tenantId, input) {
      const now = clock.now();
      const email =
        input.email && isSingleEmailAddress(input.email.trim()) ? input.email.trim() : null;
      const hashed = email ? emailHmac(keyring, tenantId, email) : undefined;
      const incomingAllKeyedHmacs = email ? emailHmacsForAllKeys(keyring, tenantId, email) : [];
      const encrypted = email
        ? encryptTenantText(keyring, tenantId, "order_pii", email.toLowerCase())
        : undefined;
      const hasSmsConsent = input.hasSmsConsent === true;
      const phone = hasSmsConsent && input.phone ? normalizePhoneE164(input.phone) : null;

      return withTenantTransaction(pool, tenantId, async (db) => {
        // Strict global lock DAG:
        // Level 0:   tenant (FOR SHARE via assertTenantActive)
        // Level 0.5: tenant_redaction_gate (SHARED — 100% concurrent across normal writers;
        //            blocks all EXCLUSIVE redaction transactions until this write commits)
        // Level 1:   lockCustomerConsent (when input.customerId is present)
        // Level 2:   review_request_order(order_id) (FOR UPDATE) + upsert
        // Level 3:   request(order_id) (when failing closed for delivery on preserved identity)
        // Level 4-5: advisory(:customer_redact_job:) (customer_id ASC) -> customer_redaction_job
        await assertTenantActive(db, tenantId);
        await lockTenantRedactionGateShared(db, tenantId);

        const existing = await lockExistingRequestOrderForUpsert(
          db,
          tenantId,
          input.orderId,
          input.customerId ?? null,
        );
        // Profile writers take FOR UPDATE on the tenant. Read the policy after our
        // FOR SHARE wait, in the same transaction. Only an initial insert can store a phone.
        const phoneEnc =
          !existing &&
          phone &&
          resolveSmsSettings((await readPolicy(db, tenantId)).config.sms).enabled
            ? encryptTenantText(keyring, tenantId, "order_pii", phone)
            : undefined;
        let priorEmail: string | null = null;
        if (existing?.recipientEmailEnc && existing.recipientEmailEncKeyId) {
          try {
            const decrypted = decryptTenantText(
              keyring,
              tenantId,
              "order_pii",
              existing.recipientEmailEncKeyId,
              existing.recipientEmailEnc,
            )
              .trim()
              .toLowerCase();
            if (decrypted) priorEmail = decrypted;
          } catch {
            // Ciphertext unreadable under current keyring: keyed HMAC is still preserved.
          }
        }
        const existingAllKeyedHmacs = priorEmail
          ? emailHmacsForAllKeys(keyring, tenantId, priorEmail)
          : [];
        const existingHmacSet = new Set<string>(
          [
            existing?.emailHmac,
            ...(existing?.retainedEmailHmacs ?? []),
            ...existingAllKeyedHmacs.map((entry) => entry.hmac),
          ].filter((h): h is string => typeof h === "string" && h.length > 0),
        );
        const incomingHmacSet = new Set<string>(
          [hashed?.hmac, ...incomingAllKeyedHmacs.map((entry) => entry.hmac)].filter(
            (h): h is string => typeof h === "string" && h.length > 0,
          ),
        );
        const effectiveCustomerId = input.customerId ?? existing?.customerId ?? null;
        const sameCustomerId =
          existing !== undefined &&
          existing.customerId !== null &&
          input.customerId != null &&
          existing.customerId === input.customerId;
        const sameEmail =
          existing !== undefined && [...incomingHmacSet].some((h) => existingHmacSet.has(h));
        const customerIdsConflict =
          existing !== undefined &&
          existing.customerId !== null &&
          input.customerId != null &&
          existing.customerId !== input.customerId;
        const emailsDiffer =
          existing !== undefined &&
          existingHmacSet.size > 0 &&
          incomingHmacSet.size > 0 &&
          !sameEmail;
        // FINAL15-P1-02: require positive identity linkage (`sameCustomerId || sameEmail` with no
        // conflict) before treating an incoming update as linked to an existing order's identity.
        // Incomplete/disjoint transitions (e.g. guest order `{customerId: null, email: A}` +
        // customer-ID-only replay `{customerId: B, email: null}`, or customer-ID-only order +
        // email-only replay) are treated as unlinked and protected whenever either side has an
        // erasure lock or an open redaction job.
        const incomingPositivelyLinked =
          existing !== undefined &&
          !customerIdsConflict &&
          !emailsDiffer &&
          (sameCustomerId || sameEmail);
        const hasExistingIdentity =
          existing !== undefined && (existing.customerId !== null || existingHmacSet.size > 0);
        const hasIncomingIdentity = input.customerId != null || incomingHmacSet.size > 0;
        const identitiesUnlinkedOrDiffer =
          existing !== undefined &&
          hasExistingIdentity &&
          hasIncomingIdentity &&
          !incomingPositivelyLinked;

        let existingLocked = false;
        let incomingLocked = false;
        let existingHasOpenJob = false;
        let incomingHasOpenJob = false;
        let preserveExistingEmail = false;
        if (existing && existing.revokedAt === null && identitiesUnlinkedOrDiffer) {
          // If either the existing order identity or the differing/unlinked incoming identity
          // carries an `erasure_locked` GDPR tombstone OR an active open `customer_redaction_job`,
          // preserve ALL of the existing order's identity columns untouched and fail closed for
          // delivery (FINAL4-P1-01 / FINAL12-P1-04 / FINAL13-P1-02 / FINAL14-P1-01 / FINAL15-P1-02).
          const existingHmacList = [...existingHmacSet];
          const incomingHmacList = [...incomingHmacSet];
          const locked = await db.query<{
            existingLocked: boolean;
            incomingLocked: boolean;
            existingHasOpenJob: boolean;
            incomingHasOpenJob: boolean;
          }>(
            `select
               exists (
                 select 1 from suppression
                 where tenant_id = $1
                   and erasure_locked = true
                   and (
                     ($2::text is not null and customer_id = $2)
                     or (cardinality($3::text[]) > 0 and email_hmac = any($3::text[]))
                   )
               ) as "existingLocked",
               exists (
                 select 1 from suppression
                 where tenant_id = $1
                   and erasure_locked = true
                   and (
                     ($4::text is not null and customer_id = $4)
                     or (cardinality($5::text[]) > 0 and email_hmac = any($5::text[]))
                   )
               ) as "incomingLocked",
               exists (
                 select 1 from customer_redaction_job
                 where tenant_id = $1
                   and completed_at is null
                   and (
                     ($2::text is not null and customer_id = $2)
                     or $6 = any(order_ids)
                     or (
                       cardinality($3::text[]) > 0
                       and jsonb_typeof(email_hmacs) = 'array'
                       and exists (
                         select 1
                         from jsonb_array_elements(email_hmacs) as elem
                         where elem->>'hmac' = any($3::text[])
                       )
                     )
                   )
               ) as "existingHasOpenJob",
               exists (
                 select 1 from customer_redaction_job
                 where tenant_id = $1
                   and completed_at is null
                   and (
                     ($4::text is not null and customer_id = $4)
                     or (
                       cardinality($5::text[]) > 0
                       and jsonb_typeof(email_hmacs) = 'array'
                       and exists (
                         select 1
                         from jsonb_array_elements(email_hmacs) as elem
                         where elem->>'hmac' = any($5::text[])
                       )
                     )
                   )
               ) as "incomingHasOpenJob"`,
            [
              tenantId,
              existing.customerId,
              existingHmacList,
              input.customerId ?? null,
              incomingHmacList,
              input.orderId,
            ],
          );
          existingLocked = locked.rows[0]?.existingLocked === true;
          incomingLocked = locked.rows[0]?.incomingLocked === true;
          existingHasOpenJob = locked.rows[0]?.existingHasOpenJob === true;
          incomingHasOpenJob = locked.rows[0]?.incomingHasOpenJob === true;
          if (existingLocked || incomingLocked || existingHasOpenJob || incomingHasOpenJob) {
            preserveExistingEmail = true;
          }
        }
        // FINAL13-P1-02 / FINAL14-P1-01 / FINAL15-P1-01 / FINAL15-P1-02 / FINAL16-P1-01 /
        // FINAL18-P1-01:
        // Classify the order-identity transition strictly so unrelated identities can NEVER be
        // fused into a mixed row while confirmed same-customer email updates preserve erasure
        // linkage across the customer's prior and new email addresses:
        // - `preserve_and_revoke`: erasure lock or open deletion job applies to an unlinked/differing
        //   replay -> preserve existing identity untouched, fail closed on consent, and revoke.
        // - `preserve_identity`: disjoint partial replay (e.g. guest order + ID-only replay, or
        //   ID-only order + email-only replay) or order already holding a review by a different
        //   author, with no active lock/job -> preserve existing identity & consent untouched.
        // - `update_same_customer_email`: confirmed same-customer email change (`sameCustomerId &&
        //   emailsDiffer`, neither side locked/redacting) -> update active email/ciphertext to the
        //   new address, UNION `retained_email_hmacs` to preserve prior-address erasure linkage,
        //   keep historical `request.email_hmac`, and keep SMS withdrawal monotonic.
        // - `replace`: non-preserved different-customer explicit conflict (`!sameCustomerId &&
        //   (customerIdsConflict || emailsDiffer)`) with no active lock/job -> atomically replace
        //   all identity columns with EXCLUDED.*, cancel/detach historical `request` rows, and
        //   invalidate previously issued collection links for this order.
        // - `merge`: positively linked update (same customerId or same email, zero conflict) or
        //   single-sided identity -> safely fill missing complementary fields and union retained hashes.
        const isConfirmedSameCustomerEmailChange = sameCustomerId && emailsDiffer;
        const isDifferentCustomerConflict =
          !sameCustomerId && (customerIdsConflict || emailsDiffer);
        let existingOrderHasDifferentAuthorReview = false;
        if (isDifferentCustomerConflict && !preserveExistingEmail && existing?.revokedAt === null) {
          // If an unscrubbed review is already attached to this `order_id` for a different author,
          // never reassign the order to the incoming identity (otherwise a later redaction of the
          // incoming identity would erase that review via `order_id` and absorb the original author's
          // email HMAC into the incoming customer's redaction job).
          const incomingHmacList = [...incomingHmacSet];
          const reviewCheck = await db.query<{ exists: boolean }>(
            `select exists(
               select 1 from review
               where tenant_id = $1
                 and order_id = $2
                 and scrubbed_at is null
                 and (
                   (author_customer_id is not null and ($3::text is null or author_customer_id <> $3::text))
                   or (
                     author_customer_id is null
                     and author_email_hmac is not null
                     and (cardinality($4::text[]) = 0 or not (author_email_hmac = any($4::text[])))
                   )
                 )
             ) as "exists"`,
            [tenantId, input.orderId, input.customerId ?? null, incomingHmacList],
          );
          existingOrderHasDifferentAuthorReview = reviewCheck.rows[0]?.exists === true;
        }
        const isDisjointPartialReplay =
          (identitiesUnlinkedOrDiffer &&
            !isConfirmedSameCustomerEmailChange &&
            !isDifferentCustomerConflict) ||
          existingOrderHasDifferentAuthorReview;
        const identityUpdateMode = preserveExistingEmail
          ? "preserve_and_revoke"
          : isDisjointPartialReplay
            ? "preserve_identity"
            : isConfirmedSameCustomerEmailChange
              ? "update_same_customer_email"
              : isDifferentCustomerConflict
                ? "replace"
                : "merge";
        const incomingIdentityRejected =
          existing !== undefined &&
          !incomingPositivelyLinked &&
          (existing.revokedAt !== null ||
            (identitiesUnlinkedOrDiffer && (preserveExistingEmail || isDisjointPartialReplay)));
        const upsertRetainedHmacs =
          identityUpdateMode === "update_same_customer_email"
            ? [
                ...new Set([
                  ...incomingAllKeyedHmacs.map((entry) => entry.hmac),
                  ...existingAllKeyedHmacs.map((entry) => entry.hmac),
                ]),
              ]
            : incomingAllKeyedHmacs.map((entry) => entry.hmac);
        // A sparse fulfillment describes the existing order. Never transfer its consent
        // to a replacement customer or to a different address, even a historical one.
        let emailConsent = input.hasMarketingConsent;
        let smsConsent = hasSmsConsent;
        if (existing && input.fulfillmentSnapshot) {
          const sameRecipient = !hasIncomingIdentity || incomingPositivelyLinked;
          emailConsent =
            sameRecipient &&
            (!email || email.toLowerCase() === priorEmail) &&
            (input.fulfillmentSnapshot.emailConsentProvided
              ? emailConsent
              : existing.hasMarketingConsent);
          smsConsent =
            sameRecipient &&
            (input.fulfillmentSnapshot.smsConsentProvided ? smsConsent : existing.hasSmsConsent);
        }
        const rowVersion = await upsertRequestOrder(db, {
          tenantId,
          orderId: input.orderId,
          customerId: input.customerId ?? null,
          emailHmac: hashed?.hmac ?? null,
          emailKeyId: hashed?.keyId ?? null,
          retainedEmailHmacs: upsertRetainedHmacs,
          recipientEmailEnc: encrypted?.ciphertext ?? null,
          recipientEmailEncKeyId: encrypted?.keyId ?? null,
          authorDisplayName: input.displayName ?? null,
          hasMarketingConsent: emailConsent,
          recipientPhoneEnc: phoneEnc?.ciphertext ?? null,
          recipientPhoneEncKeyId: phoneEnc?.keyId ?? null,
          hasSmsConsent: smsConsent,
          isTestOrder: input.isTestOrder,
          items: input.items,
          incompleteShipment: input.incompleteShipment ?? false,
          fulfillmentSnapshot: input.fulfillmentSnapshot !== undefined,
          now,
          preserveExistingEmail,
          identityUpdateMode,
        });
        if (preserveExistingEmail) {
          // Fail closed for any already-open review request on this order too.
          await db.query(
            `update request set state = 'not_requested', exit_reason = 'suppressed'
             where tenant_id = $1 and order_id = $2
               and state in ('waiting_for_trigger', 'scheduled')`,
            [tenantId, input.orderId],
          );
        } else if (identityUpdateMode === "replace" && existing?.revokedAt === null) {
          // FINAL17-P1-01 / FINAL18-P1-02 / FINAL19-P1-02: on EVERY explicit non-preserved
          // different-customer replacement (including matching-email customer-ID conflicts!),
          // unconditionally invalidate ALL prior `request` rows on this `order_id` (cancelling
          // any open unsent requests and detaching `email_hmac` on all rows) at Level 3 so:
          // 1. A subsequent redaction of the new order owner can NEVER absorb the replaced
          //    customer's HMAC via the reused `order_id`.
          // 2. Every previously delivered collection link bound to those `request` rows is
          //    permanently invalidated (even across matching-email replacements or replays back).
          await db.query(
            `update request
             set
               state = case
                 when state in ('waiting_for_trigger', 'scheduled') then 'not_requested'::request_state
                 else state
               end,
               exit_reason = case
                 when state in ('waiting_for_trigger', 'scheduled', 'not_requested') then 'suppressed'::request_exit_reason
                 else exit_reason
               end,
               scheduled_at = case
                 when state in ('waiting_for_trigger', 'scheduled') then null
                 else scheduled_at
               end,
               email_hmac = null,
               email_key_id = null
             where tenant_id = $1
               and order_id = $2`,
            [tenantId, input.orderId],
          );
        }

        // A schedule is tied to the items that were delivered or fulfilled. Do not
        // send its invitation or reminder for a later revision of the order.
        if (
          !input.cancelled &&
          existing?.triggeredItems &&
          (input.incompleteShipment ||
            (input.items.length > 0 && !sameShipmentItems(existing.triggeredItems, input.items)))
        ) {
          await clearOrderPhone(db, tenantId, input.orderId);
          await db.query(
            `update request set state = 'not_requested', exit_reason = 'paused', scheduled_at = null
             where tenant_id = $1 and order_id = $2 and state in ('waiting_for_trigger','scheduled')`,
            [tenantId, input.orderId],
          );
        }

        // A create, paid or fulfilled snapshot can carry the only cancellation we receive.
        // Commit the marker with the order so no concurrent trigger can see it as eligible.
        if (input.cancelled) await cancelOrderInTransaction(db, tenantId, input.orderId, now);

        // Terminal leaf (Level 4-5): while we hold SHARED on `tenant_redaction_gate`, no
        // `completeCustomerRedactionJob` (EXCLUSIVE) can close an open job mid-transaction.
        // FINAL15-P1-01: a fully scrubbed revoked order (`revoked_at IS NOT NULL`, no customer_id,
        // no email_hmac/retained hashes) rejected `upsertRequestOrder` (`WHERE revoked_at IS NULL`)
        // and carries zero remaining identity — skip replay-driven job expansion unconditionally,
        // independently of `identitiesUnlinkedOrDiffer`!
        const skipNoopScrubbedOrder =
          existing !== undefined &&
          existing.revokedAt !== null &&
          existing.customerId === null &&
          existingHmacSet.size === 0;
        if (!skipNoopScrubbedOrder) {
          const openJobCustomerId = incomingIdentityRejected
            ? (existing?.customerId ?? null)
            : effectiveCustomerId;
          const existingMatchCustomerId = existing?.customerId ?? null;
          const existingMatchHmacs = [...existingHmacSet];
          const incomingMatchCustomerId = incomingIdentityRejected
            ? null
            : (input.customerId ?? null);
          const incomingMatchHmacs = incomingIdentityRejected ? [] : [...incomingHmacSet];
          const matchHmacs = incomingIdentityRejected
            ? existingMatchHmacs
            : [...new Set([...existingMatchHmacs, ...incomingMatchHmacs])];
          const { rows: openJobs } = await db.query<{
            id: string;
            customerId: string | null;
            matchedExisting: boolean;
            matchedIncoming: boolean;
          }>(
            `select
               id,
               customer_id as "customerId",
               (
                 ($7::text is not null and customer_id = $7)
                 or $3 = any(order_ids)
                 or (
                   cardinality($8::text[]) > 0
                   and jsonb_typeof(email_hmacs) = 'array'
                   and exists (
                     select 1
                     from jsonb_array_elements(email_hmacs) as elem
                     where elem->>'hmac' = any($8::text[])
                   )
                 )
               ) as "matchedExisting",
               (
                 ($5::text is not null and customer_id = $5)
                 or (
                   cardinality($6::text[]) > 0
                   and jsonb_typeof(email_hmacs) = 'array'
                   and exists (
                     select 1
                     from jsonb_array_elements(email_hmacs) as elem
                     where elem->>'hmac' = any($6::text[])
                   )
                 )
               ) as "matchedIncoming"
             from customer_redaction_job
             where tenant_id = $1
               and completed_at is null
               and (
                 ($2::text is not null and customer_id = $2)
                 or $3 = any(order_ids)
                 or (
                   cardinality($4::text[]) > 0
                   and jsonb_typeof(email_hmacs) = 'array'
                   and exists (
                     select 1
                     from jsonb_array_elements(email_hmacs) as elem
                     where elem->>'hmac' = any($4::text[])
                   )
                 )
               )
             order by id asc`,
            [
              tenantId,
              openJobCustomerId,
              input.orderId,
              matchHmacs,
              incomingMatchCustomerId,
              incomingMatchHmacs,
              existingMatchCustomerId,
              existingMatchHmacs,
            ],
          );

          if (openJobs.length > 0) {
            const existingJobEmails: string[] = [];
            const existingJobHmacs: KeyedEmailHmac[] = [];
            if (existing?.emailHmac) {
              existingJobHmacs.push({ hmac: existing.emailHmac, keyId: existing.emailKeyId });
            }
            for (const retained of existing?.retainedEmailHmacs ?? []) {
              if (retained) existingJobHmacs.push({ hmac: retained, keyId: null });
            }
            for (const entry of existingAllKeyedHmacs) {
              existingJobHmacs.push({ hmac: entry.hmac, keyId: entry.keyId });
            }
            if (priorEmail) existingJobEmails.push(priorEmail);

            const incomingJobEmails: string[] = [];
            const incomingJobHmacs: KeyedEmailHmac[] = [];
            if (!incomingIdentityRejected) {
              if (email) incomingJobEmails.push(email.toLowerCase());
              if (hashed) incomingJobHmacs.push({ hmac: hashed.hmac, keyId: hashed.keyId });
              for (const entry of incomingAllKeyedHmacs) {
                incomingJobHmacs.push({ hmac: entry.hmac, keyId: entry.keyId });
              }
            }

            const advisoryCustomers = [
              ...new Set(
                openJobs
                  .map((job) => job.customerId)
                  .filter((cid): cid is string => typeof cid === "string" && cid.length > 0),
              ),
            ].toSorted();
            for (const advisoryCustomerId of advisoryCustomers) {
              await db.query(
                "select pg_advisory_xact_lock(hashtextextended($1::text || ':customer_redact_job:' || $2, 0))",
                [tenantId, advisoryCustomerId],
              );
            }
            for (const openJob of openJobs) {
              // Strictly isolate unlinked/differing identities per matched job:
              // - When `incomingIdentityRejected` is true, only `existing`-matched jobs were
              //   fetched and only `existing`'s identity is merged.
              // - On any unlinked/differing update, a job matching only `existing` gets only
              //   `existing` and a job matching only `incoming` never absorbs `existing` or
              //   `input.orderId` without positive identity linkage.
              const includeExisting =
                incomingIdentityRejected || !identitiesUnlinkedOrDiffer || openJob.matchedExisting;
              const includeIncoming =
                !incomingIdentityRejected &&
                (!identitiesUnlinkedOrDiffer || openJob.matchedIncoming);
              await mergeCustomerRedactionJobInTx(
                db,
                tenantId,
                openJob.id,
                {
                  emails: [
                    ...(includeExisting ? existingJobEmails : []),
                    ...(includeIncoming ? incomingJobEmails : []),
                  ],
                  emailHmacs: [
                    ...(includeExisting ? existingJobHmacs : []),
                    ...(includeIncoming ? incomingJobHmacs : []),
                  ],
                  orderIds: includeExisting || !identitiesUnlinkedOrDiffer ? [input.orderId] : [],
                  forceBumpRevision: true,
                },
                now,
              );
            }
          }
        }
        return rowVersion;
      });
    },

    handleFulfillmentDelivered: (tenantId, orderId, quantities) =>
      scheduleOrderRequest(tenantId, orderId, { basis: "delivered", quantities }),

    handleOrderFulfilled: (tenantId, orderId, expectedVersion, options) =>
      scheduleOrderRequest(tenantId, orderId, {
        basis: "fulfilled",
        expectedVersion,
        sendNow: options?.sendNow === true,
      }),

    senderConfigured,
    isRecipientSuppressed,

    async handleOrderCancelled(tenantId, orderId, options) {
      const now = clock.now();
      await withTenantTransaction(pool, tenantId, async (db) => {
        const state = await lockTenantState(db, tenantId);
        await lockTenantRedactionGateShared(db, tenantId);
        // A verified cancellation can arrive first. Keep only the order key and timestamp.
        // The unique key serializes a concurrent create, whose upsert preserves cancelled_at.
        if (state === "active" && options?.rememberIfMissing) {
          await db.query(
            `insert into review_request_order (tenant_id, order_id, cancelled_at, created_at, updated_at)
             values ($1, $2, $3, $4, $4) on conflict (tenant_id, order_id) do nothing`,
            [tenantId, orderId, options.cancelledAt ?? now, now],
          );
        }
        await cancelOrderInTransaction(db, tenantId, orderId, now);
      });
    },

    async handleCustomerConsentUpdate(tenantId, customerId, subscribed, consentAt) {
      const now = clock.now();
      await withTenantTransaction(pool, tenantId, async (db) => {
        const state = await lockTenantState(db, tenantId);
        if (state !== "active" && !(state === "uninstalled" && !subscribed)) return;
        await lockTenantRedactionGateShared(db, tenantId);
        await applyCustomerConsentUpdate(db, tenantId, customerId, subscribed, now, consentAt);
      });
    },

    async handleCustomerSmsConsentWithdrawn(tenantId, customerId) {
      const now = clock.now();
      await withTenantTransaction(pool, tenantId, async (db) => {
        const state = await lockTenantState(db, tenantId);
        if (state !== "active" && state !== "uninstalled") return;
        await lockTenantRedactionGateShared(db, tenantId);
        await withdrawCustomerSmsConsent(db, tenantId, customerId, now);
      });
    },

    async recoverRedactionTargets(tenantId, customerId, orderIds = []) {
      const now = clock.now();
      const { rows, requestHmacs } = await withTenantTransaction(pool, tenantId, async (db) => {
        await lockTenantState(db, tenantId);
        await lockTenantRedactionGateExclusive(db, tenantId);
        const orderRows = await revokeRequestOrdersForRedaction(
          db,
          tenantId,
          customerId,
          orderIds,
          now,
        );
        const matchedOrders = [...new Set([...orderIds, ...orderRows.map((row) => row.orderId)])];
        const reqRows =
          matchedOrders.length > 0
            ? (
                await db.query<{ emailHmac: string; emailKeyId: string | null }>(
                  `select distinct email_hmac as "emailHmac", email_key_id as "emailKeyId"
                   from request
                   where tenant_id = $1 and order_id = any($2::text[]) and email_hmac is not null`,
                  [tenantId, matchedOrders],
                )
              ).rows
            : [];
        return { rows: orderRows, requestHmacs: reqRows };
      });
      const emails = new Set<string>();
      const keyedHmacs = new Map<string, string | null>();
      const addHmac = (hmac: string | null | undefined, keyId: string | null | undefined) => {
        if (!hmac) return;
        const normalizedKey = keyId ?? null;
        const existing = keyedHmacs.get(hmac);
        if (existing === undefined || (existing === null && normalizedKey !== null)) {
          keyedHmacs.set(hmac, normalizedKey);
        }
      };
      for (const row of rows) {
        addHmac(row.emailHmac, row.emailKeyId);
        for (const retained of row.retainedEmailHmacs ?? []) {
          addHmac(retained, null);
        }
        if (row.recipientEmailEnc && row.recipientEmailEncKeyId) {
          try {
            const decrypted = decryptTenantText(
              keyring,
              tenantId,
              "order_pii",
              row.recipientEmailEncKeyId,
              row.recipientEmailEnc,
            )
              .trim()
              .toLowerCase();
            if (decrypted) emails.add(decrypted);
          } catch {
            // Retired/unreadable key: keyed + retained HMACs are still preserved (FINAL12-P1-03).
          }
        }
      }
      for (const req of requestHmacs) {
        addHmac(req.emailHmac, req.emailKeyId);
      }
      const keyedEmailHmacs = [...keyedHmacs.entries()].map(([hmac, keyId]) => ({ hmac, keyId }));
      return {
        emails: [...emails],
        emailHmacs: keyedEmailHmacs.map((entry) => entry.hmac),
        keyedEmailHmacs,
        orderIds: [...new Set(rows.map((row) => row.orderId))],
      };
    },

    async beginCustomerRedactionJob(tenantId, input) {
      const now = clock.now();
      return withTenantTransaction(pool, tenantId, async (db) => {
        // Strict global lock DAG:
        // Level 0:   tenant (FOR SHARE)
        // Level 0.5: tenant_redaction_gate (EXCLUSIVE — serializes against concurrent writers and
        //            other redactions so no uncommitted guest order is invisible and no multi-pass
        //            capture can cycle against another redaction)
        // Level 1-3: lockCustomerConsent -> review_request_order (FOR UPDATE, order_id ASC) ->
        //            revoke collection links + capture orders/requests + read unscrubbed reviews
        // Level 4-5: advisory(:customer_redact_job:) -> customer_redaction_job (FOR UPDATE)
        await lockTenantState(db, tenantId);
        await lockTenantRedactionGateExclusive(db, tenantId);

        // Pre-query unscrubbed reviews (plain SELECT, zero locks) BEFORE locking any
        // `review_request_order` rows so all discovered order IDs are locked in ONE sorted
        // `order_id ASC FOR UPDATE` pass (never acquiring a lower order_id after a higher one).
        const { rows: reviewKeys } = await db.query<{ keyId: string }>(
          `select distinct author_email_key_id as "keyId" from review
           where tenant_id = $1 and author_email_key_id is not null`,
          [tenantId],
        );
        const reviewKeyIds = reviewKeys.map(({ keyId }) => keyId);
        const queryUnscrubbedReviews = async (
          emailsToMatch: readonly string[],
          hmacsToMatch: readonly KeyedEmailHmac[],
          ordersToMatch: readonly string[],
        ) => {
          const searchHmacs = [
            ...new Set([
              ...emailsToMatch.flatMap((addr) =>
                emailHmacsForKeys(keyring, tenantId, addr, reviewKeyIds).map((h) => h.hmac),
              ),
              ...hmacsToMatch.map((entry) => entry.hmac),
            ]),
          ];
          const { rows } = await db.query<{
            id: string;
            orderId: string | null;
            emailHmac: string | null;
            emailKeyId: string | null;
          }>(
            `select id, order_id as "orderId", author_email_hmac as "emailHmac",
               author_email_key_id as "emailKeyId"
             from review
             where tenant_id = $1
               and scrubbed_at is null
               and (
                 author_customer_id = $2
                 or order_id = any($3::text[])
                 or author_email_hmac = any($4::text[])
               )`,
            [tenantId, input.customerId, [...ordersToMatch], searchHmacs],
          );
          return rows;
        };

        const initialReviewRows = await queryUnscrubbedReviews(
          input.emails,
          input.emailHmacs,
          input.orderIds,
        );
        const seedOrderIds = new Set<string>(input.orderIds.filter(Boolean));
        const seedHmacMap = new Map<string, string | null>();
        const addSeedHmac = (hmac: string | null | undefined, keyId: string | null | undefined) => {
          const clean = hmac?.trim();
          if (!clean) return;
          const normalizedKey = keyId ?? null;
          const existing = seedHmacMap.get(clean);
          if (existing === undefined || (existing === null && normalizedKey !== null)) {
            seedHmacMap.set(clean, normalizedKey);
          }
        };
        for (const entry of input.emailHmacs) addSeedHmac(entry.hmac, entry.keyId);
        const reviewIds = new Set<string>(input.reviewIds.filter((id) => isUuid(id)));
        for (const row of initialReviewRows) {
          reviewIds.add(row.id);
          if (row.orderId) seedOrderIds.add(row.orderId);
          addSeedHmac(row.emailHmac, row.emailKeyId);
        }

        const captured = await captureCustomerOrderTargetsInTx(
          db,
          tenantId,
          input.customerId,
          input.emails,
          [...seedOrderIds],
          [...seedHmacMap.entries()].map(([hmac, keyId]) => ({ hmac, keyId })),
        );
        if (captured.lockedOrderIds.length > 0) {
          await db.query(
            `update review_request_order
             set revoked_at = coalesce(revoked_at, $2), updated_at = $2
             where tenant_id = $1 and order_id = any($3::text[])`,
            [tenantId, now, [...captured.lockedOrderIds]],
          );
        }

        // Plain read-only pass on `review` using newly recovered order emails/HMACs (zero locks;
        // any newly discovered order IDs are persisted into the job and scrubbed in Pass 1).
        const followUpReviewRows = await queryUnscrubbedReviews(
          captured.allEmails,
          captured.hashes,
          captured.capturedOrderIds,
        );
        const extraOrderIds = new Set<string>(captured.capturedOrderIds);
        const extraHmacs = new Map<string, string | null>(
          captured.hashes.map((entry) => [entry.hmac, entry.keyId]),
        );
        for (const row of followUpReviewRows) {
          reviewIds.add(row.id);
          if (row.orderId) extraOrderIds.add(row.orderId);
          if (row.emailHmac) {
            const existingKey = extraHmacs.get(row.emailHmac);
            if (existingKey === undefined || (existingKey === null && row.emailKeyId !== null)) {
              extraHmacs.set(row.emailHmac, row.emailKeyId);
            }
          }
        }

        // Terminal leaf (Level 4-5): serialize open-job merges per (tenantId, customerId).
        await db.query(
          "select pg_advisory_xact_lock(hashtextextended($1::text || ':customer_redact_job:' || $2, 0))",
          [tenantId, input.customerId],
        );
        const { rows: openJobs } = await db.query<{
          id: string;
          revision: number;
          emailsEnc: string | null;
          emailsEncKeyId: string | null;
          emailHmacs: unknown;
          orderIds: string[];
          reviewIds: string[];
        }>(
          `select id, revision, emails_enc as "emailsEnc", emails_enc_key_id as "emailsEncKeyId",
             email_hmacs as "emailHmacs", order_ids as "orderIds", review_ids as "reviewIds"
           from customer_redaction_job
           where tenant_id = $1 and customer_id = $2 and completed_at is null
           order by created_at asc, id asc
           for update`,
          [tenantId, input.customerId],
        );

        const emails = new Set<string>(
          captured.allEmails.map((e) => e.trim().toLowerCase()).filter(Boolean),
        );
        const hmacMap = new Map<string, string | null>();
        const addHmac = (hmac: string, keyId: string | null) => {
          const clean = hmac.trim();
          if (!clean) return;
          const existing = hmacMap.get(clean);
          if (existing === undefined || (existing === null && keyId !== null)) {
            hmacMap.set(clean, keyId);
          }
        };
        for (const [hmac, keyId] of extraHmacs) addHmac(hmac, keyId);
        const orderIds = new Set<string>([...extraOrderIds].filter(Boolean));

        for (const job of openJobs) {
          if (job.emailsEnc && job.emailsEncKeyId) {
            try {
              const parsed: unknown = JSON.parse(
                decryptTenantText(
                  keyring,
                  tenantId,
                  "order_pii",
                  job.emailsEncKeyId,
                  job.emailsEnc,
                ),
              );
              if (Array.isArray(parsed)) {
                for (const addr of parsed) {
                  if (typeof addr === "string" && addr.trim()) {
                    emails.add(addr.trim().toLowerCase());
                  }
                }
              }
            } catch {
              // Key unavailable or corrupted payload: still preserve HMACs, orders, and reviews.
            }
          }
          if (Array.isArray(job.emailHmacs)) {
            for (const entry of job.emailHmacs) {
              if (
                entry &&
                typeof entry === "object" &&
                typeof (entry as { hmac?: unknown }).hmac === "string"
              ) {
                const rawKey = (entry as { keyId?: unknown }).keyId;
                addHmac(
                  (entry as { hmac: string }).hmac,
                  typeof rawKey === "string" ? rawKey : null,
                );
              }
            }
          }
          for (const orderId of job.orderIds ?? []) {
            if (orderId) orderIds.add(orderId);
          }
          for (const reviewId of job.reviewIds ?? []) {
            if (isUuid(reviewId)) reviewIds.add(reviewId);
          }
        }

        const mergedEmails = [...emails];
        const mergedHmacs: KeyedEmailHmac[] = [...hmacMap.entries()].map(([hmac, keyId]) => ({
          hmac,
          keyId,
        }));
        const mergedOrders = [...orderIds];
        const mergedReviews = [...reviewIds];
        const encrypted =
          mergedEmails.length > 0
            ? encryptTenantText(keyring, tenantId, "order_pii", JSON.stringify(mergedEmails))
            : null;

        const existingJob = openJobs[0];
        let jobId: string;
        let revision: number;
        if (existingJob) {
          jobId = existingJob.id;
          revision = existingJob.revision + 1;
          await db.query(
            `update customer_redaction_job
             set revision = $3,
                 emails_enc = $4,
                 emails_enc_key_id = $5,
                 email_hmacs = $6::jsonb,
                 order_ids = $7::text[],
                 review_ids = $8::uuid[],
                 updated_at = $9
             where tenant_id = $1 and id = $2`,
            [
              tenantId,
              jobId,
              revision,
              encrypted?.ciphertext ?? null,
              encrypted?.keyId ?? null,
              JSON.stringify(mergedHmacs),
              mergedOrders,
              mergedReviews,
              now,
            ],
          );
          if (openJobs.length > 1) {
            const extraIds = openJobs.slice(1).map((job) => job.id);
            await db.query(
              `delete from customer_redaction_job where tenant_id = $1 and id = any($2::uuid[])`,
              [tenantId, extraIds],
            );
          }
        } else {
          jobId = randomUUID();
          revision = 1;
          await db.query(
            `insert into customer_redaction_job
               (id, tenant_id, customer_id, revision, emails_enc, emails_enc_key_id, email_hmacs,
                order_ids, review_ids, created_at, updated_at)
             values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::text[], $9::uuid[], $10, $10)`,
            [
              jobId,
              tenantId,
              input.customerId,
              revision,
              encrypted?.ciphertext ?? null,
              encrypted?.keyId ?? null,
              JSON.stringify(mergedHmacs),
              mergedOrders,
              mergedReviews,
              now,
            ],
          );
        }

        return {
          jobId,
          revision,
          emails: mergedEmails,
          emailHmacs: mergedHmacs,
          orderIds: mergedOrders,
          reviewIds: mergedReviews,
        };
      });
    },

    async updateCustomerRedactionJob(tenantId, jobId, patch, expectedRevision) {
      if (!isUuid(tenantId) || !isUuid(jobId)) return null;
      const now = clock.now();
      return withTenantTransaction(pool, tenantId, async (db) => {
        await lockTenantState(db, tenantId);
        await lockTenantRedactionGateExclusive(db, tenantId);
        let mergedPatch = patch;
        let discoveredEmails: readonly string[] | undefined;
        let discoveredEmailHmacs: readonly KeyedEmailHmac[] | undefined;
        let discoveredOrderIds: readonly string[] | undefined;
        if (patch.customerId) {
          // Capture any late-arriving unrevoked order/request targets atomically BEFORE merging
          // or reopening the redaction job so an overlapping `orders/paid` update after reopening
          // commits can never destroy Order B's email identity.
          const captured = await captureCustomerOrderTargetsInTx(
            db,
            tenantId,
            patch.customerId,
            patch.emails ?? [],
            patch.orderIds ?? [],
            patch.emailHmacs ?? [],
          );
          discoveredEmails = captured.allEmails;
          discoveredEmailHmacs = captured.hashes;
          discoveredOrderIds = captured.capturedOrderIds;
          mergedPatch = {
            ...patch,
            emails: captured.allEmails,
            emailHmacs: captured.hashes,
            orderIds: captured.capturedOrderIds,
          };
        }
        const result = await mergeCustomerRedactionJobInTx(
          db,
          tenantId,
          jobId,
          mergedPatch,
          now,
          expectedRevision,
        );
        if (!result) return null;
        return {
          ...result,
          ...(discoveredEmails ? { discoveredEmails } : {}),
          ...(discoveredEmailHmacs ? { discoveredEmailHmacs } : {}),
          ...(discoveredOrderIds ? { discoveredOrderIds } : {}),
        };
      });
    },

    mergeCustomerRedactionJobInTx(db, tenantId, jobId, patch, expectedRevision) {
      return mergeCustomerRedactionJobInTx(
        db,
        tenantId,
        jobId,
        patch,
        clock.now(),
        expectedRevision,
      );
    },

    async completeCustomerRedactionJob(tenantId, jobId, expectedRevision) {
      if (!isUuid(tenantId) || !isUuid(jobId)) return { completed: true };
      const now = clock.now();
      return withTenantTransaction(pool, tenantId, async (db) => {
        // Strict global lock DAG:
        // Level 0:   tenant (FOR SHARE)
        // Level 0.5: tenant_redaction_gate (EXCLUSIVE — guarantees every in-flight SHARED writer
        //            has committed its rows & merged any newly discovered emails/revision bumps
        //            BEFORE we inspect unrevoked orders or close the job)
        // Level 1:   lockCustomerConsent (when open job has customer_id)
        // Level 2:   review_request_order (revoked_at IS NULL, ORDER BY order_id ASC FOR UPDATE)
        // Level 4:   advisory(:customer_redact_job:) (when open job has customer_id)
        // Level 5:   customer_redaction_job (FOR UPDATE)
        await lockTenantState(db, tenantId);
        await lockTenantRedactionGateExclusive(db, tenantId);

        // Non-locking snapshot first so Level 1-2 checks run strictly BEFORE Level 4-5.
        const { rows: snapRows } = await db.query<{
          customerId: string | null;
          emailHmacs: unknown;
          orderIds: string[];
        }>(
          `select customer_id as "customerId", email_hmacs as "emailHmacs", order_ids as "orderIds"
           from customer_redaction_job
           where tenant_id = $1 and id = $2 and completed_at is null`,
          [tenantId, jobId],
        );
        const snap = snapRows[0];
        if (!snap) return { completed: true };

        const snapHmacStrings = extractHmacs(snap.emailHmacs).map((entry) => entry.hmac);
        const snapOrderIds = (snap.orderIds ?? []).filter(Boolean);
        if (snap.customerId) {
          await lockCustomerConsent(db, tenantId, snap.customerId);
        }
        const { rows: unrevokedAtL2 } = await db.query<{ orderId: string }>(
          `select order_id as "orderId"
           from review_request_order
           where tenant_id = $1
             and (
               revoked_at is null
               or email_hmac is not null
               or recipient_email_enc is not null
               or cardinality(retained_email_hmacs) > 0
             )
             and (
               ($2::text is not null and customer_id = $2)
               or order_id = any($3::text[])
               or email_hmac = any($4::text[])
               or retained_email_hmacs && $4::text[]
             )
           order by order_id asc
           for update`,
          [tenantId, snap.customerId, snapOrderIds, snapHmacStrings],
        );

        if (snap.customerId) {
          await db.query(
            "select pg_advisory_xact_lock(hashtextextended($1::text || ':customer_redact_job:' || $2, 0))",
            [tenantId, snap.customerId],
          );
        }

        const { rows } = await db.query<{
          id: string;
          customerId: string | null;
          revision: number;
          emailsEnc: string | null;
          emailsEncKeyId: string | null;
          emailHmacs: unknown;
          orderIds: string[];
          reviewIds: string[];
        }>(
          `select id, customer_id as "customerId", revision,
             emails_enc as "emailsEnc", emails_enc_key_id as "emailsEncKeyId",
             email_hmacs as "emailHmacs", order_ids as "orderIds", review_ids as "reviewIds"
           from customer_redaction_job
           where tenant_id = $1 and id = $2 and completed_at is null
           for update`,
          [tenantId, jobId],
        );
        const current = rows[0];
        if (!current) return { completed: true };

        const currentHmacs = extractHmacs(current.emailHmacs);
        const currentHmacStrings = currentHmacs.map((e) => e.hmac);
        const currentOrderIds = [...new Set((current.orderIds ?? []).filter(Boolean))];
        const currentReviewIds = [...new Set((current.reviewIds ?? []).filter((id) => isUuid(id)))];

        // Plain post-L5 re-checks (zero new locks, under L0.5 EXCLUSIVE): refuse completion if
        // any unscrubbed matching order OR any un-erased matching review exists.
        let unrevokedOrders = unrevokedAtL2.map((r) => r.orderId);
        if (unrevokedOrders.length === 0) {
          const { rows: lateUnrevoked } = await db.query<{ orderId: string }>(
            `select order_id as "orderId"
             from review_request_order
             where tenant_id = $1
               and (
                 revoked_at is null
                 or email_hmac is not null
                 or recipient_email_enc is not null
                 or cardinality(retained_email_hmacs) > 0
               )
               and (
                 ($2::text is not null and customer_id = $2)
                 or order_id = any($3::text[])
                 or email_hmac = any($4::text[])
                 or retained_email_hmacs && $4::text[]
               )
             limit 1`,
            [tenantId, current.customerId, currentOrderIds, currentHmacStrings],
          );
          unrevokedOrders = lateUnrevoked.map((r) => r.orderId);
        }

        const { rows: unerasedReviews } = await db.query<{ id: string }>(
          `select id
           from review
           where tenant_id = $1
             and state <> 'erased'
             and (
               ($2::text is not null and author_customer_id = $2)
               or order_id = any($3::text[])
               or author_email_hmac = any($4::text[])
               or id = any($5::uuid[])
             )
           limit 1`,
          [tenantId, current.customerId, currentOrderIds, currentHmacStrings, currentReviewIds],
        );

        if (
          (expectedRevision !== undefined && current.revision !== expectedRevision) ||
          unrevokedOrders.length > 0 ||
          unerasedReviews.length > 0
        ) {
          const emails: string[] = [];
          if (current.emailsEnc && current.emailsEncKeyId) {
            try {
              const parsed: unknown = JSON.parse(
                decryptTenantText(
                  keyring,
                  tenantId,
                  "order_pii",
                  current.emailsEncKeyId,
                  current.emailsEnc,
                ),
              );
              if (Array.isArray(parsed)) {
                for (const addr of parsed) {
                  if (typeof addr === "string" && addr.trim()) {
                    emails.push(addr.trim().toLowerCase());
                  }
                }
              }
            } catch {
              // Key unavailable: still propagate HMACs, orders, and reviews.
            }
          }
          return {
            completed: false,
            openJob: {
              jobId: current.id,
              revision: current.revision,
              emails: [...new Set(emails)],
              emailHmacs: currentHmacs,
              orderIds: [...new Set([...currentOrderIds, ...unrevokedOrders])],
              reviewIds: [...new Set([...currentReviewIds, ...unerasedReviews.map((r) => r.id)])],
            },
          };
        }

        await db.query(
          `update customer_redaction_job
           set customer_id = null,
               emails_enc = null,
               emails_enc_key_id = null,
               email_hmacs = '[]'::jsonb,
               order_ids = '{}'::text[],
               review_ids = '{}'::uuid[],
               completed_at = $3,
               updated_at = $3
           where tenant_id = $1 and id = $2 and completed_at is null and revision = $4`,
          [tenantId, jobId, now, current.revision],
        );
        return { completed: true };
      });
    },

    async handleCustomerRedact(tenantId, customerId, email, orderIds = [], options = {}) {
      const now = clock.now();
      const raw: readonly (string | null | undefined)[] =
        typeof email === "string" || email === null || email === undefined ? [email] : email;
      const initialEmails = [
        ...new Set(raw.filter((e): e is string => !!e).map((e) => e.trim().toLowerCase())),
      ];
      const txResult = await withTenantTransaction(pool, tenantId, async (db) => {
        // Strict global lock DAG:
        // Level 0:   tenant (FOR SHARE)
        // Level 0.5: tenant_redaction_gate (EXCLUSIVE)
        // Level 1-2: lockCustomerConsent -> review_request_order (FOR UPDATE, order_id ASC)
        // Level 3:   request (FOR UPDATE, id ASC) + order scrub (strictly on lockedOrderIds) +
        //            suppressions + onOrdersScrubbed
        // Level 4-5: advisory(:customer_redact_job:) -> customer_redaction_job (FOR UPDATE)
        const state = await lockTenantState(db, tenantId);
        await lockTenantRedactionGateExclusive(db, tenantId);

        const { allEmails, hashes, capturedOrderIds, lockedOrderIds } =
          await captureCustomerOrderTargetsInTx(
            db,
            tenantId,
            customerId,
            initialEmails,
            orderIds,
            options.emailHmacs ?? [],
          );
        const allHmacs = hashes.map((h) => h.hmac);
        const senderEmailHashes = allEmails.map((e) =>
          deriveWorkspaceEmailHmac(senderHmacSecret, tenantId, e),
        );

        await cancelOpenRequestsForEmailOrCustomer(db, tenantId, null, customerId, "suppressed");
        for (const hashed of hashes) {
          await cancelOpenRequestsForEmailOrCustomer(db, tenantId, hashed.hmac, null, "suppressed");
        }
        const scrubbedOrderIds = await scrubRequestOrdersForCustomer(
          db,
          tenantId,
          customerId,
          now,
          {
            onlyOrderIds: lockedOrderIds,
          },
        );
        const allOrderIds = [...new Set([...capturedOrderIds, ...scrubbedOrderIds])];
        if (allOrderIds.length > 0) {
          await db.query(
            `update request set state = 'not_requested', exit_reason = 'suppressed'
             where tenant_id = $1 and order_id = any($2::text[])
               and state in ('waiting_for_trigger', 'scheduled')`,
            [tenantId, allOrderIds],
          );
        }
        await scrubRequestsForRedaction(db, tenantId, {
          orderIds: allOrderIds,
          emailHmacs: allHmacs,
        });
        await deleteSmsSendsForOrders(
          db,
          tenantId,
          allOrderIds.flatMap((id) => [
            smsIdempotencyKey(id, "first"),
            smsIdempotencyKey(id, "reminder"),
          ]),
        );
        if (allOrderIds.length > 0) {
          await db.query(
            `delete from workflow_runs
             where workspace_id = $1::text and input_json->>'orderId' = any($2::text[])`,
            [tenantId, allOrderIds],
          );
        }
        if (senderEmailHashes.length > 0 || customerId) {
          await db.query(
            `delete from mail_send_idempotency
             where tenant_id = $1
               and (
                 record->>'recipientEmailHmac' = any($2::text[])
                 or record->'eventTemplate'->>'recipientEmailHmac' = any($2::text[])
                 or ($3::text is not null and record->'eventTemplate'->>'recipientProfileId' = $3)
                 or ($3::text is not null and record->'pendingEvent'->'identity'->>'user_id' = $3)
               )`,
            [tenantId, senderEmailHashes, customerId || null],
          );
          await db.query(
            `delete from mail_feedback_dedupe
             where tenant_id = $1
               and (
                 case when dedupe_key is json array then dedupe_key::jsonb->>5 end = any($2::text[])
                 or ($3::text is not null
                     and record->'result'->'event'->'identity'->>'user_id' = $3)
               )`,
            [tenantId, senderEmailHashes, customerId || null],
          );
        }

        // Once shop/redact begins it erases suppressions, so a late write would bring one back.
        if (state && state !== "redacting") {
          if (hashes.length === 0) {
            await insertLegacySuppression(db, {
              tenantId,
              emailHmac: null,
              emailKeyId: null,
              customerId,
              reason: "host_consent",
              at: now,
              erasureLocked: true,
            });
          }
          for (const hashed of hashes) {
            await insertLegacySuppression(db, {
              tenantId,
              emailHmac: hashed.hmac,
              emailKeyId: hashed.keyId,
              customerId,
              reason: "host_consent",
              at: now,
              erasureLocked: true,
            });
          }
        }
        await options.onOrdersScrubbed?.(db, allOrderIds);

        // Terminal leaf (Level 4-5): persist the full captured scope to `customer_redaction_job`
        // atomically in this SAME transaction right before COMMIT (zero locks taken afterward).
        let jobUpdate: CustomerRedactionJobUpdateResult | null = null;
        if (options.jobId) {
          jobUpdate = await mergeCustomerRedactionJobInTx(
            db,
            tenantId,
            options.jobId,
            {
              customerId,
              emails: allEmails,
              emailHmacs: hashes,
              orderIds: allOrderIds,
              ...(options.reviewIds ? { reviewIds: options.reviewIds } : {}),
            },
            now,
            options.expectedJobRevision,
          );
        }
        return {
          scrubbedOrderIds: allOrderIds,
          discoveredEmails: allEmails,
          discoveredEmailHmacs: hashes,
          jobUpdate,
        };
      });
      for (const address of txResult.discoveredEmails) {
        await sender.recordSuppression({
          workspaceId: tenantId,
          email: address,
          reason: "erased_tombstone",
          source: "customers/redact",
          profileId: customerId,
          occurredAt: now.toISOString(),
        });
      }
      return txResult;
    },

    async handleAppUninstalled(tenantId) {
      const now = clock.now();
      await withTenantTransaction(pool, tenantId, async (db) => {
        await markTenantUninstalled(db, tenantId, now);
        await cancelOpenRequestsForTenant(db, tenantId, "paused");
        // Queued Klaviyo, helpdesk and loyalty sends stop with the install.
        await stopTenantIntegrationDeliveries(db, tenantId, now, "tenant_uninstalled");
      });
    },

    async recordEngagement(tenantId, orderId, kind) {
      await withTenantTransaction(pool, tenantId, (db) =>
        markRequestEngagement(db, tenantId, orderId, kind, clock.now()),
      );
    },

    async recordEngagementByMessageId(tenantId, providerMessageId, kind) {
      if (!isUuid(tenantId) || !providerMessageId.trim()) return false;
      return withTenantTransaction(pool, tenantId, async (db) => {
        // Tenant row first, as shop/redact takes it before it deletes these request rows.
        const state = await lockTenantState(db, tenantId);
        if (!state || state === "redacting") return false;
        return markRequestEngagementByMessageId(db, tenantId, providerMessageId, kind, clock.now());
      });
    },

    async recordBounceByMessageId(tenantId, provider, providerMessageId, recipient) {
      if (!isUuid(tenantId) || !providerMessageId.trim() || !isSingleEmailAddress(recipient))
        return false;
      const recipientHash = deriveWorkspaceEmailHmac(senderHmacSecret, tenantId, recipient);
      return withTenantTransaction(pool, tenantId, async (db) => {
        if ((await lockTenantState(db, tenantId)) !== "active") return false;
        await lockTenantRedactionGateShared(db, tenantId);
        return markRequestBounceByMessageId(
          db,
          tenantId,
          provider,
          providerMessageId,
          recipientHash,
          clock.now(),
        );
      });
    },

    async handleOneClickUnsubscribe(token) {
      const parts = token.split(".");
      if (parts.length !== 2 || !parts[0]) return { ok: false, error: "malformed_token" };
      let workspaceId: string;
      try {
        const claims = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as {
          w?: unknown;
        };
        if (typeof claims.w !== "string" || !isUuid(claims.w)) {
          return { ok: false, error: "invalid_claims" };
        }
        workspaceId = claims.w;
      } catch {
        return { ok: false, error: "malformed_token" };
      }

      const wsKey = deriveWorkspaceHmacKey(senderHmacSecret, workspaceId);
      const verified = verifyUnsubscribeToken(
        token,
        wsKey,
        Math.floor(clock.now().getTime() / 1000),
      );
      if (!verified.ok) return { ok: false, error: verified.error };

      const now = clock.now();
      await suppressions.putIfMoreSevere({
        workspaceId,
        emailHmac: verified.emailHmac,
        reason: "unsubscribe",
        source: "rfc8058_one_click",
        suppressedAt: now.toISOString(),
      });
      return { ok: true, tenantId: workspaceId };
    },

    async processDueJobs(workerId, maxRuns = 50) {
      await runner.reclaimExpiredLeases();
      let processed = 0;
      while (processed < maxRuns) {
        const run = await runner.claimAndProcessOne(workerId);
        if (!run) break;
        processed++;
      }
      return processed;
    },

    mintLinkForOrder(tenantId, orderId) {
      const cached = orderFirstRequestId.get(`${tenantId}:${orderId}`);
      if (!cached) return null;
      return mintCollectionLinkToken(
        keyring,
        {
          tenantId,
          requestId: cached.requestId,
          orderId,
          boundIdentity: {
            customerId: cached.customerId,
            emailHmac: cached.emailHmac,
          },
        },
        Math.floor(clock.now().getTime() / 1000),
      );
    },

    healthCard: (tenantId) =>
      withTenantTransaction(pool, tenantId, (db) => readRequestHealth(db, tenantId)),
  };
}

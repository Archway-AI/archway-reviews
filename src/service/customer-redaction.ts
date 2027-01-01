import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import { emailHmacsForAllKeys } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import type { Keyring } from "../domain/keyring.ts";
import { isUuid } from "../domain/uuid.ts";
import { removeCheckoutOrders } from "../store/checkout-cro.ts";
import { deleteDataRequestExportsForCustomer } from "../store/data-request-exports.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import {
  deleteFlowDeliveriesForCustomerRedaction,
  hasActiveFlowDeliveryForCustomerRedaction,
} from "../store/shopify-flow-deliveries.ts";
import { lockTenantState } from "../store/tenants.ts";
import { scrubDeliveriesForErasure } from "../store/webhooks-and-billing.ts";
import type { CheckoutCroService } from "./checkout-cro.ts";
import type { IncentiveService } from "./incentives.ts";
import { eraseReviewAttribution } from "./order-webhook-payload.ts";
import type { QaAndAiService } from "./qa-and-ai.ts";
import type {
  CustomerRedactionJobUpdateResult,
  KeyedEmailHmac,
  RequestService,
} from "./requests.ts";
import type {
  CapturedReviewIdentity,
  EraseReviewsForRedactionOptions,
  ReviewCore,
} from "./review-core.ts";
import type { SamplingService } from "./sampling.ts";
import type { VideoProcessingService } from "./video-processing.ts";

export interface CustomerRedactionDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly core: ReviewCore;
  readonly requests: RequestService;
  readonly cro: CheckoutCroService;
  readonly qaAndAi?: Pick<QaAndAiService, "eraseQaForEmail" | "eraseQaForCustomer"> &
    Partial<Pick<QaAndAiService, "eraseQaForEmailHmacs">>;
  readonly incentives?: Pick<IncentiveService, "eraseForReview">;
  readonly sampling?: Pick<SamplingService, "eraseForEmails">;
  readonly videoProcessing?: Pick<
    VideoProcessingService,
    "eraseVideoAssetsForReview" | "drainPendingVideoCleanups"
  >;
  /** Hashes the customer's plain emails to find data request exports saved under them. */
  readonly keyring?: Keyring;
}

export interface CustomerRedactionInput {
  readonly tenantId: string;
  readonly customerId: string;
  readonly email?: string | null | undefined;
  readonly ordersToRedact?: readonly string[];
}

function mergeKeyedHmacs(
  ...groups: readonly (readonly KeyedEmailHmac[] | undefined)[]
): KeyedEmailHmac[] {
  const byHmac = new Map<string, string | null>();
  for (const group of groups) {
    if (!group) continue;
    for (const entry of group) {
      const hmac = entry.hmac.trim();
      if (!hmac) continue;
      const existing = byHmac.get(hmac);
      if (existing === undefined || (existing === null && entry.keyId !== null)) {
        byHmac.set(hmac, entry.keyId);
      }
    }
  }
  return [...byHmac.entries()].map(([hmac, keyId]) => ({ hmac, keyId }));
}

/**
 * Shared durable `customers/redact` orchestrator used by both the Shopify Shell Bridge and the
 * Host Webhook Bridge.
 *
 * 1. Recovers plaintext emails, key-versioned HMACs, order IDs, and review IDs from request,
 *    order, and review tables BEFORE scrubbing any source linkage, and merges them with any open
 *    `customer_redaction_job` from an earlier interrupted attempt.
 * 2. Persists the merged scope to `customer_redaction_job` BEFORE `handleCustomerRedact` scrubs
 *    source rows, so a crash after the request scrub cannot lose email/HMAC linkage on retry.
 * 3. Propagates BOTH plaintext emails AND recovered HMACs to requests, suppressions, reviews,
 *    Q&A, and sampling rosters (`deleteRecipientsByEmailHmac`), even when contact ciphertext has
 *    already expired under 90-day retention.
 * 4. Marks the durable job complete (and clears its PII) ONLY after every phase succeeds.
 */
export async function executeCustomerRedaction(
  deps: CustomerRedactionDeps,
  input: CustomerRedactionInput,
): Promise<{ readonly erasedReviews: number }> {
  const { tenantId, customerId } = input;
  const incomingOrders = input.ordersToRedact ?? [];
  const payloadEmail = input.email?.trim().toLowerCase();

  let jobId: string | null = null;
  let expectedRevision: number | undefined;
  let emails: Set<string>;
  let emailHmacs: readonly KeyedEmailHmac[];
  let orderIds: string[];
  let knownReviewIds: Set<string>;

  if (deps.requests.beginCustomerRedactionJob) {
    // Establish the durable open `customer_redaction_job` ATOMICALLY in the same transaction as
    // initial link revocation and order/request/review target recovery (P1-02): zero pre-job gap
    // where concurrent `orders/create` + `orders/paid` can overwrite an order's email unnoticed.
    const persisted = await deps.requests.beginCustomerRedactionJob(tenantId, {
      customerId,
      emails: payloadEmail ? [payloadEmail] : [],
      emailHmacs: [],
      orderIds: incomingOrders,
      reviewIds: [],
    });
    jobId = persisted.jobId;
    expectedRevision = persisted.revision;
    emails = new Set(persisted.emails);
    emailHmacs = persisted.emailHmacs;
    orderIds = [...persisted.orderIds];
    knownReviewIds = new Set<string>(persisted.reviewIds);
  } else {
    // Fallback for minimal test doubles that omit `beginCustomerRedactionJob`.
    const targets = await deps.requests.recoverRedactionTargets(
      tenantId,
      customerId,
      incomingOrders,
    );
    const initialOrders = [...new Set([...incomingOrders, ...targets.orderIds])];
    const initialEmails = new Set(targets.emails.map((entry) => entry.trim().toLowerCase()));
    if (payloadEmail) initialEmails.add(payloadEmail);
    const recoveredOrderHmacs: readonly KeyedEmailHmac[] =
      targets.keyedEmailHmacs ?? (targets.emailHmacs ?? []).map((hmac) => ({ hmac, keyId: null }));
    const reviewTargets = await deps.core.recoverReviewRedactionTargets?.(
      tenantId,
      customerId,
      [...initialEmails],
      recoveredOrderHmacs.map((entry) => entry.hmac),
      initialOrders,
    );
    emails = initialEmails;
    emailHmacs = mergeKeyedHmacs(recoveredOrderHmacs, reviewTargets?.emailHmacs);
    orderIds = [...new Set([...initialOrders, ...(reviewTargets?.orderIds ?? [])])];
    knownReviewIds = new Set<string>(reviewTargets?.reviewIds ?? []);
  }

  const applyJobUpdate = (update: CustomerRedactionJobUpdateResult | null | undefined) => {
    if (!update) return;
    if (update.reopened) {
      jobId = update.jobId;
      // Brand-new reopened job (`matchedExpectedRevision === true`) holds solely our scope at
      // revision 1. Merged into another worker's pre-existing open job (`false`): force a CAS
      // re-read (`0`) so we also process any identifiers that worker placed in that job.
      expectedRevision = update.matchedExpectedRevision ? update.revision : 0;
    } else if (update.matchedExpectedRevision) {
      // Only adopt the updated revision when no concurrent worker enlarged the job between
      // snapshot and update; otherwise keep `expectedRevision` stale so completion CAS detects the
      // concurrent scope enlargement and forces another pass over the full merged scope.
      expectedRevision = update.revision;
    }
  };

  const totalErasedReviewIds = new Set<string>();
  const MAX_JOB_PASSES = 12;

  for (let pass = 0; pass < MAX_JOB_PASSES; pass++) {
    let reopenedAfterHandle = false;
    const scrubOrderRecords = async (
      db: Db,
      redactedOrderIds: readonly string[],
      reviewIds: readonly string[] = [],
    ) => {
      // Tenant row before the delivery rows; `eraseReviewAttribution` locks it too.
      await lockTenantState(db, tenantId);
      await scrubDeliveriesForErasure(
        db,
        tenantId,
        { reviewIds, customerId, orderIds: redactedOrderIds },
        deps.clock.now(),
      );
      // Every Shopify Flow delivery naming the customer, an order or a review, in any status, after
      // any send gate that holds one. The log records a delivery a sender still held: one past its
      // gate decided to send before this redaction and may be sending now.
      const flowSubjects = { customerIds: [customerId], orderIds: redactedOrderIds, reviewIds };
      if (
        await hasActiveFlowDeliveryForCustomerRedaction(
          db,
          tenantId,
          flowSubjects,
          deps.clock.now(),
        )
      ) {
        console.warn(JSON.stringify({ event: "shopify_flow.erased_while_leased", tenantId }));
      }
      await deleteFlowDeliveriesForCustomerRedaction(db, tenantId, flowSubjects);
      if (redactedOrderIds.length === 0) return;
      await eraseReviewAttribution(db, tenantId, redactedOrderIds, deps.clock.now());
      await removeCheckoutOrders(db, tenantId, redactedOrderIds, "erased", deps.clock.now());
      await db.query(
        `delete from pending_host_order_event
         where tenant_id = $1 and order_id = any($2::text[])`,
        [tenantId, [...redactedOrderIds]],
      );
    };

    const handleResult = await deps.requests.handleCustomerRedact(
      tenantId,
      customerId,
      [...emails],
      orderIds,
      {
        onOrdersScrubbed: scrubOrderRecords,
        emailHmacs,
        jobId,
        expectedJobRevision: expectedRevision,
        reviewIds: [...knownReviewIds],
      },
    );
    // Merge any late-arriving order/request emails & HMACs atomically captured inside
    // `handleCustomerRedact` BEFORE source rows were scrubbed (FINAL-P1-01 / FINAL2-P1-01).
    for (const discoveredEmail of handleResult.discoveredEmails ?? []) {
      const clean = discoveredEmail.trim().toLowerCase();
      if (clean) emails.add(clean);
    }
    if (handleResult.discoveredEmailHmacs && handleResult.discoveredEmailHmacs.length > 0) {
      emailHmacs = mergeKeyedHmacs(emailHmacs, handleResult.discoveredEmailHmacs);
    }
    applyJobUpdate(handleResult.jobUpdate);

    const activeEmailHmacStrings = emailHmacs.map((entry) => entry.hmac);
    const redactedOrderIds = [
      ...new Set([
        ...orderIds,
        ...handleResult.scrubbedOrderIds,
        ...(await deps.core.redactionOrderIds(
          tenantId,
          customerId,
          [...emails],
          activeEmailHmacStrings,
        )),
      ]),
    ];

    const erasedReviewIds = new Set<string>();
    const capturedReviews: CapturedReviewIdentity[] = [];
    let pendingJobUpdate: CustomerRedactionJobUpdateResult | null = null;
    const reviewCaptureHooks: EraseReviewsForRedactionOptions = {
      ...(jobId && deps.requests.mergeCustomerRedactionJobInTx
        ? {
            onCapturedInTx: async (db: Db, captured: CapturedReviewIdentity) => {
              pendingJobUpdate = null;
              const mergedHmacs = captured.emailHmac
                ? mergeKeyedHmacs(emailHmacs, [
                    { hmac: captured.emailHmac, keyId: captured.emailKeyId },
                  ])
                : emailHmacs;
              const mergedOrders = captured.orderId
                ? [...new Set([...redactedOrderIds, captured.orderId])]
                : redactedOrderIds;
              const mergedReviews = [
                ...new Set([...knownReviewIds, ...erasedReviewIds, captured.id]),
              ];
              pendingJobUpdate = await deps.requests.mergeCustomerRedactionJobInTx!(
                db,
                tenantId,
                jobId!,
                {
                  customerId,
                  emails: [...emails],
                  emailHmacs: mergedHmacs,
                  orderIds: mergedOrders,
                  reviewIds: mergedReviews,
                },
                expectedRevision,
              );
            },
          }
        : {}),
      onCaptured: (captured) => {
        if (pendingJobUpdate?.reopened) reopenedAfterHandle = true;
        applyJobUpdate(pendingJobUpdate);
        pendingJobUpdate = null;
        capturedReviews.push(captured);
      },
    };

    for (const id of await deps.core.eraseReviewsForCustomer(
      tenantId,
      customerId,
      reviewCaptureHooks,
    )) {
      erasedReviewIds.add(id);
    }
    await deps.qaAndAi?.eraseQaForCustomer(tenantId, customerId);
    for (const addr of emails) {
      for (const id of await deps.core.eraseReviewsForEmail(tenantId, addr, reviewCaptureHooks)) {
        erasedReviewIds.add(id);
      }
      await deps.qaAndAi?.eraseQaForEmail(tenantId, addr);
    }
    if (activeEmailHmacStrings.length > 0) {
      for (const id of (await deps.core.eraseReviewsForEmailHmacs?.(
        tenantId,
        activeEmailHmacStrings,
        reviewCaptureHooks,
      )) ?? []) {
        erasedReviewIds.add(id);
      }
      await deps.qaAndAi?.eraseQaForEmailHmacs?.(tenantId, activeEmailHmacStrings);
    }
    for (const id of await deps.core.eraseReviewsForOrders(
      tenantId,
      redactedOrderIds,
      reviewCaptureHooks,
    )) {
      erasedReviewIds.add(id);
    }
    for (const id of knownReviewIds) {
      if (erasedReviewIds.has(id)) continue;
      try {
        await deps.core.eraseReview(tenantId, id, reviewCaptureHooks);
        erasedReviewIds.add(id);
      } catch (error) {
        if (
          error instanceof ReviewError &&
          (error.code === "not_found" || error.code === "illegal_transition")
        ) {
          continue;
        }
        throw error;
      }
    }
    for (const id of erasedReviewIds) totalErasedReviewIds.add(id);

    // Capture-before-finalize for reviews: union identities captured atomically inside
    // `eraseReviewsFor*` with any already-erased unscrubbed reviews so a late-arriving review
    // carrying a newly seen email HMAC or order ID is persisted and erased across requests,
    // suppressions, Q&A, and sampling even if a background worker finalizes the review immediately.
    const lateReviewTargets = await deps.core.recoverReviewRedactionTargets?.(
      tenantId,
      customerId,
      [...emails],
      activeEmailHmacStrings,
      redactedOrderIds,
    );
    const capturedHmacs: KeyedEmailHmac[] = capturedReviews
      .filter((r): r is CapturedReviewIdentity & { readonly emailHmac: string } =>
        Boolean(r.emailHmac),
      )
      .map((r) => ({ hmac: r.emailHmac, keyId: r.emailKeyId }));
    const capturedOrders = capturedReviews
      .map((r) => r.orderId)
      .filter((orderId): orderId is string => Boolean(orderId));

    const knownHmacSet = new Set(activeEmailHmacStrings);
    const lateHmacs = mergeKeyedHmacs(capturedHmacs, lateReviewTargets?.emailHmacs).filter(
      (entry) => !knownHmacSet.has(entry.hmac),
    );
    const knownOrderSet = new Set(redactedOrderIds);
    const lateOrders = [
      ...new Set([...capturedOrders, ...(lateReviewTargets?.orderIds ?? [])]),
    ].filter((orderId) => !knownOrderSet.has(orderId));
    const allReviewIds = [
      ...new Set([
        ...knownReviewIds,
        ...erasedReviewIds,
        ...capturedReviews.map((r) => r.id),
        ...(lateReviewTargets?.reviewIds ?? []),
      ]),
    ];

    if (lateHmacs.length > 0 || lateOrders.length > 0) {
      emailHmacs = mergeKeyedHmacs(emailHmacs, lateHmacs);
      orderIds = [...new Set([...redactedOrderIds, ...lateOrders])];
      knownReviewIds = new Set(allReviewIds);
      if (jobId && deps.requests.updateCustomerRedactionJob) {
        const updated = await deps.requests.updateCustomerRedactionJob(
          tenantId,
          jobId,
          {
            customerId,
            emails: [...emails],
            emailHmacs,
            orderIds,
            reviewIds: allReviewIds,
          },
          expectedRevision,
        );
        for (const addr of updated?.discoveredEmails ?? []) {
          const clean = addr.trim().toLowerCase();
          if (clean) emails.add(clean);
        }
        if (updated?.discoveredEmailHmacs && updated.discoveredEmailHmacs.length > 0) {
          emailHmacs = mergeKeyedHmacs(emailHmacs, updated.discoveredEmailHmacs);
        }
        if (updated?.discoveredOrderIds && updated.discoveredOrderIds.length > 0) {
          orderIds = [...new Set([...orderIds, ...updated.discoveredOrderIds])];
        }
        applyJobUpdate(updated);
      }
      // Run another full pass with the enlarged scope across requests, suppressions, Q&A, and sampling!
      continue;
    }

    if (jobId && deps.requests.updateCustomerRedactionJob) {
      const updated = await deps.requests.updateCustomerRedactionJob(
        tenantId,
        jobId,
        {
          customerId,
          emails: [...emails],
          emailHmacs,
          orderIds: redactedOrderIds,
          reviewIds: allReviewIds,
        },
        expectedRevision,
      );
      if (updated?.reopened) reopenedAfterHandle = true;
      for (const addr of updated?.discoveredEmails ?? []) {
        const clean = addr.trim().toLowerCase();
        if (clean && !emails.has(clean)) {
          emails.add(clean);
          reopenedAfterHandle = true;
        }
      }
      if (updated?.discoveredEmailHmacs && updated.discoveredEmailHmacs.length > 0) {
        const prevCount = emailHmacs.length;
        emailHmacs = mergeKeyedHmacs(emailHmacs, updated.discoveredEmailHmacs);
        if (emailHmacs.length > prevCount) reopenedAfterHandle = true;
      }
      if (updated?.discoveredOrderIds && updated.discoveredOrderIds.length > 0) {
        for (const oid of updated.discoveredOrderIds) {
          if (oid && !knownOrderSet.has(oid)) {
            redactedOrderIds.push(oid);
            knownOrderSet.add(oid);
            reopenedAfterHandle = true;
          }
        }
      }
      applyJobUpdate(updated);
    }
    if (reopenedAfterHandle) {
      // An overlapping invocation closed our shared job (or a late-arriving order appeared) AFTER
      // `handleCustomerRedact` ran. Re-run from `handleCustomerRedact` under the active job so
      // every newly captured email, HMAC, and order is scrubbed and erased across reviews, Q&A,
      // suppressions, and sampling before this job completes.
      orderIds = redactedOrderIds;
      knownReviewIds = new Set(allReviewIds);
      continue;
    }

    let pendingSamplingJobUpdate: CustomerRedactionJobUpdateResult | null = null;
    let samplingJobReopened = false;
    let samplingDiscoveredNew = false;
    let samplingPersistedInTx = false;
    let discoveredSamplingEmails: readonly string[] = [];
    let discoveredSamplingHmacs: readonly KeyedEmailHmac[] = [];
    let discoveredSamplingReviewIds: readonly string[] = [];
    let discoveredSamplingOrderIds: readonly string[] = [];
    const hasNewSamplingIdentity = (discovered: {
      readonly emails: readonly string[];
      readonly emailHmacs: readonly KeyedEmailHmac[];
      readonly reviewIds?: readonly string[];
      readonly orderIds?: readonly string[];
    }) =>
      discovered.emails.some((e) => !emails.has(e)) ||
      discovered.emailHmacs.some((h) => !knownHmacSet.has(h.hmac)) ||
      (discovered.reviewIds ?? []).some(
        (id) => isUuid(id) && !knownReviewIds.has(id) && !erasedReviewIds.has(id),
      ) ||
      (discovered.orderIds ?? []).some((oid) => Boolean(oid) && !knownOrderSet.has(oid));
    await deps.sampling?.eraseForEmails(tenantId, [...emails], activeEmailHmacStrings, {
      ...(jobId && deps.requests.mergeCustomerRedactionJobInTx
        ? {
            onDiscoveredInTx: async (db, discovered) => {
              if (!hasNewSamplingIdentity(discovered)) return;
              samplingPersistedInTx = true;
              const mergedEmails = [...new Set([...emails, ...discovered.emails])];
              const mergedHmacs = mergeKeyedHmacs(emailHmacs, discovered.emailHmacs);
              const mergedOrders = [
                ...new Set([...redactedOrderIds, ...(discovered.orderIds ?? [])]),
              ];
              const mergedReviews = [
                ...new Set([
                  ...allReviewIds,
                  ...(discovered.reviewIds ?? []).filter((id) => isUuid(id)),
                ]),
              ];
              pendingSamplingJobUpdate = await deps.requests.mergeCustomerRedactionJobInTx!(
                db,
                tenantId,
                jobId!,
                {
                  customerId,
                  emails: mergedEmails,
                  emailHmacs: mergedHmacs,
                  orderIds: mergedOrders,
                  reviewIds: mergedReviews,
                },
                expectedRevision,
              );
            },
          }
        : {}),
      onDiscovered: (discovered) => {
        if (pendingSamplingJobUpdate?.reopened) samplingJobReopened = true;
        applyJobUpdate(pendingSamplingJobUpdate);
        pendingSamplingJobUpdate = null;
        discoveredSamplingEmails = discovered.emails;
        discoveredSamplingHmacs = discovered.emailHmacs;
        discoveredSamplingReviewIds = discovered.reviewIds ?? [];
        discoveredSamplingOrderIds = discovered.orderIds ?? [];
        if (hasNewSamplingIdentity(discovered)) {
          samplingDiscoveredNew = true;
        }
      },
    });
    if (samplingDiscoveredNew || samplingJobReopened) {
      for (const addr of discoveredSamplingEmails) {
        const clean = addr.trim().toLowerCase();
        if (clean) emails.add(clean);
      }
      if (discoveredSamplingHmacs.length > 0) {
        emailHmacs = mergeKeyedHmacs(emailHmacs, discoveredSamplingHmacs);
      }
      orderIds = [...new Set([...redactedOrderIds, ...discoveredSamplingOrderIds])];
      knownReviewIds = new Set([
        ...allReviewIds,
        ...discoveredSamplingReviewIds.filter((id) => isUuid(id)),
      ]);
      if (!samplingPersistedInTx && jobId && deps.requests.updateCustomerRedactionJob) {
        const updated = await deps.requests.updateCustomerRedactionJob(
          tenantId,
          jobId,
          {
            customerId,
            emails: [...emails],
            emailHmacs,
            orderIds,
            reviewIds: [...knownReviewIds],
          },
          expectedRevision,
        );
        applyJobUpdate(updated);
      }
      // Run another full pass so newly recovered plaintext emails, rotated-key HMACs, and
      // linked sampling review IDs from `sampling_recipient` write `erasure_locked` /
      // `erased_tombstone` suppressions and erase rotated orders, reviews, and Q&A
      // (FINAL10-P1-02 / FINAL11-P1-02).
      continue;
    }
    for (const reviewId of allReviewIds) {
      await deps.incentives?.eraseForReview(tenantId, reviewId);
      await deps.videoProcessing?.eraseVideoAssetsForReview(tenantId, reviewId);
    }
    if (allReviewIds.length > 0) {
      await deps.videoProcessing?.drainPendingVideoCleanups(tenantId).catch(() => {});
    }
    const { keyring } = deps;
    const exportHmacs = [
      ...emailHmacs.map((entry) => entry.hmac),
      ...(keyring
        ? [...emails].flatMap((addr) =>
            emailHmacsForAllKeys(keyring, tenantId, addr).map((entry) => entry.hmac),
          )
        : []),
    ];
    await withTenantTransaction(deps.pool, tenantId, async (db) => {
      await scrubOrderRecords(db, redactedOrderIds, allReviewIds);
      await deleteDataRequestExportsForCustomer(db, tenantId, customerId, exportHmacs);
    });
    if (allReviewIds.length > 0) {
      await deps.core.finalizePendingErasures(tenantId, Math.max(100, allReviewIds.length), {
        reviewIds: allReviewIds,
      });
    }

    if (!jobId) {
      return { erasedReviews: totalErasedReviewIds.size };
    }
    const completion = await deps.requests.completeCustomerRedactionJob?.(
      tenantId,
      jobId,
      expectedRevision,
    );
    if (!completion || completion.completed) {
      return { erasedReviews: totalErasedReviewIds.size };
    }
    // Another invocation concurrently enlarged the shared open job: loop over the full merged
    // scope at its new revision until CAS completion succeeds.
    expectedRevision = completion.openJob.revision;
    emails = new Set(completion.openJob.emails);
    emailHmacs = completion.openJob.emailHmacs;
    orderIds = [...completion.openJob.orderIds];
    knownReviewIds = new Set(completion.openJob.reviewIds);
  }

  throw new Error("customer_redaction_job_contended");
}

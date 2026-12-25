import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { lockTenantState } from "../store/tenants.ts";
import { scrubDeliveriesForErasure } from "../store/webhooks-and-billing.ts";
import type { CheckoutCroService } from "./checkout-cro.ts";
import type { IncentiveService } from "./incentives.ts";
import { eraseReviewAttribution } from "./order-webhook-payload.ts";
import type { QaAndAiService } from "./qa-and-ai.ts";
import {
  CustomerRedactionJobClosedError,
  type KeyedEmailHmac,
  type RequestService,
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

  const targets = await deps.requests.recoverRedactionTargets(tenantId, customerId, incomingOrders);
  const initialOrders = [...new Set([...incomingOrders, ...targets.orderIds])];
  const initialEmails = new Set(targets.emails.map((entry) => entry.trim().toLowerCase()));
  const payloadEmail = input.email?.trim().toLowerCase();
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

  const preScrubOrders = [...new Set([...initialOrders, ...(reviewTargets?.orderIds ?? [])])];
  const preScrubReviews = [...new Set(reviewTargets?.reviewIds ?? [])];
  const preScrubHmacs = mergeKeyedHmacs(recoveredOrderHmacs, reviewTargets?.emailHmacs);

  const persisted = await deps.requests.beginCustomerRedactionJob?.(tenantId, {
    customerId,
    emails: [...initialEmails],
    emailHmacs: preScrubHmacs,
    orderIds: preScrubOrders,
    reviewIds: preScrubReviews,
  });

  let jobId = persisted?.jobId ?? null;
  let expectedRevision = persisted?.revision;
  let emails = new Set(persisted ? persisted.emails : initialEmails);
  let emailHmacs = persisted ? persisted.emailHmacs : preScrubHmacs;
  let orderIds = persisted ? [...persisted.orderIds] : preScrubOrders;
  let knownReviewIds = new Set<string>(persisted ? persisted.reviewIds : preScrubReviews);

  async function reopenClosedJob(
    currentOrderIds: readonly string[],
    currentReviewIds: readonly string[],
  ): Promise<boolean> {
    const reopened = await deps.requests.beginCustomerRedactionJob?.(tenantId, {
      customerId,
      emails: [...emails],
      emailHmacs,
      orderIds: currentOrderIds,
      reviewIds: currentReviewIds,
    });
    if (!reopened) return false;
    jobId = reopened.jobId;
    expectedRevision = reopened.revision;
    emails = new Set(reopened.emails);
    emailHmacs = reopened.emailHmacs;
    orderIds = [...reopened.orderIds];
    knownReviewIds = new Set(reopened.reviewIds);
    return true;
  }

  const totalErasedReviewIds = new Set<string>();
  const MAX_JOB_PASSES = 12;

  for (let pass = 0; pass < MAX_JOB_PASSES; pass++) {
    let deletedCro = false;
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
      if (redactedOrderIds.length === 0) return;
      await eraseReviewAttribution(db, tenantId, redactedOrderIds, deps.clock.now());
      const delAttr = await db.query<{ cartToken: string | null }>(
        `delete from checkout_cro_order_attribution
         where tenant_id = $1 and order_id = any($2::text[])
         returning cart_token as "cartToken"`,
        [tenantId, [...redactedOrderIds]],
      );
      const cartTokens = [
        ...new Set(delAttr.rows.map((r) => r.cartToken).filter((t): t is string => Boolean(t))),
      ];
      if (cartTokens.length > 0) {
        await db.query(
          `delete from checkout_cro_exposure
           where tenant_id = $1 and cart_token = any($2::text[])`,
          [tenantId, cartTokens],
        );
      }
      deletedCro ||= (delAttr.rowCount ?? 0) > 0;
    };

    let handleResult: Awaited<ReturnType<RequestService["handleCustomerRedact"]>>;
    try {
      handleResult = await deps.requests.handleCustomerRedact(
        tenantId,
        customerId,
        [...emails],
        orderIds,
        {
          onOrdersScrubbed: scrubOrderRecords,
          emailHmacs,
          jobId,
          expectedJobRevision: expectedRevision,
        },
      );
    } catch (error) {
      if (
        error instanceof CustomerRedactionJobClosedError &&
        (await reopenClosedJob(orderIds, [...knownReviewIds]))
      ) {
        continue;
      }
      throw error;
    }
    // Merge any late-arriving order/request emails & HMACs atomically captured inside
    // `handleCustomerRedact` BEFORE source rows were scrubbed (FINAL-P1-01).
    for (const discoveredEmail of handleResult.discoveredEmails ?? []) {
      const clean = discoveredEmail.trim().toLowerCase();
      if (clean) emails.add(clean);
    }
    if (handleResult.discoveredEmailHmacs && handleResult.discoveredEmailHmacs.length > 0) {
      emailHmacs = mergeKeyedHmacs(emailHmacs, handleResult.discoveredEmailHmacs);
    }
    if (handleResult.jobUpdate?.matchedExpectedRevision) {
      expectedRevision = handleResult.jobUpdate.revision;
    }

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
    let pendingRevisionUpdate: number | null = null;
    const reviewCaptureHooks: EraseReviewsForRedactionOptions = {
      ...(jobId && deps.requests.mergeCustomerRedactionJobInTx
        ? {
            onCapturedInTx: async (db: Db, captured: CapturedReviewIdentity) => {
              pendingRevisionUpdate = null;
              const updated = await deps.requests.mergeCustomerRedactionJobInTx!(
                db,
                tenantId,
                jobId!,
                {
                  reviewIds: [captured.id],
                  orderIds: captured.orderId ? [captured.orderId] : [],
                  emailHmacs: captured.emailHmac
                    ? [{ hmac: captured.emailHmac, keyId: captured.emailKeyId }]
                    : [],
                },
                expectedRevision,
              );
              if (!updated) {
                throw new CustomerRedactionJobClosedError(jobId!);
              }
              if (updated.matchedExpectedRevision) {
                pendingRevisionUpdate = updated.revision;
              }
            },
          }
        : {}),
      onCaptured: (captured) => {
        if (pendingRevisionUpdate !== null) {
          expectedRevision = pendingRevisionUpdate;
          pendingRevisionUpdate = null;
        }
        capturedReviews.push(captured);
      },
    };

    try {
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
    } catch (error) {
      if (error instanceof CustomerRedactionJobClosedError) {
        const mergedOrders = [
          ...new Set([
            ...redactedOrderIds,
            ...capturedReviews.map((r) => r.orderId).filter((o): o is string => Boolean(o)),
          ]),
        ];
        const mergedReviews = [
          ...new Set([...knownReviewIds, ...erasedReviewIds, ...capturedReviews.map((r) => r.id)]),
        ];
        emailHmacs = mergeKeyedHmacs(
          emailHmacs,
          capturedReviews
            .filter((r): r is CapturedReviewIdentity & { readonly emailHmac: string } =>
              Boolean(r.emailHmac),
            )
            .map((r) => ({ hmac: r.emailHmac, keyId: r.emailKeyId })),
        );
        if (await reopenClosedJob(mergedOrders, mergedReviews)) {
          continue;
        }
      }
      throw error;
    }
    for (const id of erasedReviewIds) totalErasedReviewIds.add(id);

    // Capture-before-finalize for reviews: union identities captured atomically inside
    // `eraseReviewsFor*` with any already-erased unscrubbed reviews so a late-arriving review
    // carrying a newly seen email HMAC or order ID is persisted and erased across requests,
    // suppressions, Q&A, and sampling BEFORE its linkage is scrubbed.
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
            emails: [...emails],
            emailHmacs,
            orderIds,
            reviewIds: allReviewIds,
          },
          expectedRevision,
        );
        if (updated === null) {
          await reopenClosedJob(orderIds, allReviewIds);
        } else if (updated.matchedExpectedRevision) {
          expectedRevision = updated.revision;
        }
      }
      // Run another full pass with the enlarged scope BEFORE finalizing & scrubbing review linkage!
      continue;
    }

    if (jobId && deps.requests.updateCustomerRedactionJob) {
      const updated = await deps.requests.updateCustomerRedactionJob(
        tenantId,
        jobId,
        {
          emails: [...emails],
          emailHmacs,
          orderIds: redactedOrderIds,
          reviewIds: allReviewIds,
        },
        expectedRevision,
      );
      if (updated === null) {
        if (await reopenClosedJob(redactedOrderIds, allReviewIds)) {
          continue;
        }
      } else if (updated.matchedExpectedRevision) {
        // Only adopt the updated revision when no concurrent worker enlarged the job between
        // snapshot and update; otherwise keep `expectedRevision` stale so completion CAS detects
        // the concurrent scope enlargement and forces another pass over the full merged scope.
        expectedRevision = updated.revision;
      }
    }

    await deps.sampling?.eraseForEmails(tenantId, [...emails], activeEmailHmacStrings);
    for (const reviewId of allReviewIds) {
      await deps.incentives?.eraseForReview(tenantId, reviewId);
      await deps.videoProcessing?.eraseVideoAssetsForReview(tenantId, reviewId);
    }
    if (allReviewIds.length > 0) {
      await deps.videoProcessing?.drainPendingVideoCleanups(tenantId).catch(() => {});
    }
    await withTenantTransaction(deps.pool, tenantId, (db) =>
      scrubOrderRecords(db, redactedOrderIds, allReviewIds),
    );
    if (deletedCro) {
      await deps.cro.refreshDailyRollups(tenantId);
    }
    if (allReviewIds.length > 0) {
      await deps.core.finalizePendingErasures(tenantId, Math.max(100, allReviewIds.length), {
        reviewIds: allReviewIds,
        allowWhileRedactionJobOpen: true,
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

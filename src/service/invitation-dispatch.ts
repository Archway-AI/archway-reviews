import { isDeepStrictEqual } from "node:util";
import type {
  MailProviderDispatch,
  SendEmailResult,
  SendIdempotencyStore,
} from "@archwayai/sender-port";
import type pg from "pg";
import {
  allowsCapability,
  type GetEntitlements,
  type TenantEntitlements,
} from "../domain/billing.ts";
import { invitationOffer, type InvitationOffer } from "../domain/incentives.ts";
import { getProgram } from "../store/incentives.ts";
import { isTenantInactiveError } from "../domain/errors.ts";
import type { RequestStep } from "../domain/request.ts";
import { requestItems } from "../domain/request-preview.ts";
import type { RequestPolicyConfig } from "../domain/reviews-profile.ts";
import { isSafeKey } from "../domain/safe-key.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import {
  isSuppressedInDb,
  lockInvitationAddress,
  type OrderLineItemMeta,
  type ReviewRequestOrderRow,
} from "../store/requests.ts";
import { lockTenantLifecycle } from "../store/tenants.ts";
import { InvitationDispatchRemovedError } from "./sender-stores.ts";

export interface InvitationBilling {
  /** First-order quota and custom resolvers that can require a separate connection. */
  readonly getEntitlements?: GetEntitlements;
  /** Runtime billing reads the locked plan on the current dispatch transaction. */
  readonly getEntitlementsInTx?: (db: Db, tenantId: string) => Promise<TenantEntitlements>;
}

// A standalone resolver can need its own connection. Runtime instead reads
// the plan on the locked dispatch transaction, even with a one-client pool.
export async function invitationPlanReader(billing: InvitationBilling, tenantId: string) {
  const { getEntitlements, getEntitlementsInTx } = billing;
  if (getEntitlementsInTx) return (db: Db) => getEntitlementsInTx(db, tenantId);
  const plan = await getEntitlements?.(tenantId);
  return () => plan;
}

/** One invitation attempt. Support replies and other simultaneous sends never share this decision. */
export function invitationDispatch(
  pool: pg.Pool,
  order: ReviewRequestOrderRow,
  invitation: {
    requestId: string;
    step: RequestStep;
    policy: RequestPolicyConfig;
    offer: InvitationOffer | null;
    billing: InvitationBilling;
    senderAdapter: RequestPolicyConfig["senderAdapter"] | null;
    policyVersion: number | null;
    plannedNextStep: RequestStep | null;
    items: readonly OrderLineItemMeta[];
  },
  senderHash: string,
  provider: MailProviderDispatch,
  store: SendIdempotencyStore,
  suppressionEmailHmacs?: readonly string[],
): { marketingProvider: MailProviderDispatch; idempotencyStore: SendIdempotencyStore } {
  const { tenantId, orderId, customerId, emailHmac } = order;
  const productIds = invitation.items.map((item) => item.productId);
  const recipientEmailHmacs = suppressionEmailHmacs?.length
    ? suppressionEmailHmacs
    : emailHmac
      ? [emailHmac]
      : [];
  let blocked: "missing_consent" | "unsubscribe" | "paused" | "already_reviewed" | undefined;
  const withheld = new Error("Invitation withheld before provider dispatch");
  // A replayed sender receipt cannot inherit a more permissive policy.
  // Bind the next step to this provider call in both persisted and live results.
  let dispatched = false;
  function withPlan(result: SendEmailResult, target: "receipt" | "workflow") {
    if (!dispatched || !result.ok || (result.status !== "sent" && result.status !== "queued"))
      return result;
    const planned = { ...result, invitationNextStep: invitation.plannedNextStep };
    if (target === "workflow") return planned;

    // Only these adapters carry the rendered product links. Klaviyo sends an
    // event and shares Resend's transport label. A bypassed adapter is null.
    const adapter = invitation.senderAdapter;
    const rendered =
      (result.provider === "resend" && (adapter === "resend" || adapter === "campaigns")) ||
      (result.provider === "ses_tenant" && adapter === "ses_tenant");
    if (invitation.step === "first" && rendered && result.provider === provider.provider) {
      // The adapter is known even when the selected IDs cannot be retained.
      const routed = { ...planned, invitationAdapter: adapter };
      const safeSelection =
        productIds.length > 0 &&
        productIds.length <= 7 &&
        productIds.every((id) => typeof id === "string" && isSafeKey(id)) &&
        new Set(productIds).size === productIds.length;
      return safeSelection ? { ...routed, invitationProductIds: productIds } : routed;
    }
    // Preserve adapter evidence for bounce attribution, including reminders.
    return result.status === "sent" && result.provider === "resend"
      ? { ...planned, invitationAdapter: adapter }
      : planned;
  }

  return {
    marketingProvider: {
      provider: provider.provider,
      async sendRaw(payload) {
        const readPlan = await invitationPlanReader(invitation.billing, tenantId);
        const started = await withTenantTransaction(pool, tenantId, async (db) => {
          // Tenant row first: an uninstall or shop/redact locks it before this order row.
          if ((await lockTenantLifecycle(db, tenantId)) !== "active") {
            return { reason: "paused" } as const;
          }
          // A consent change updates this order before the receiver acknowledges it.
          // Read suppressions in a fresh statement after waiting for any earlier writer.
          // Reload lines only if a writer changed this row since rendering. A containment
          // check misses reordered products and a new line displacing one at the cap.
          const { rows } = await db.query<{
            consent: boolean;
            current: boolean;
            changedItems: OrderLineItemMeta[] | null;
          }>(
            `select has_marketing_consent as consent,
                    case when xmin::text = $5 then null else items end as "changedItems",
                    cancelled_at is null and not is_test_order
                    and (select version from request_policy where tenant_id=$1
                         order by version desc limit 1) is not distinct from $6::int as current
             from review_request_order
             where tenant_id=$1 and order_id=$2 and revoked_at is null
               and customer_id is not distinct from $3 and email_hmac=$4
             for update`,
            [tenantId, orderId, customerId, emailHmac, order.rowVersion, invitation.policyVersion],
          );
          if (!rows[0]) return { reason: "unsubscribe" } as const;
          if (invitation.policy.consentMode === "subscribed_only" && !rows[0].consent)
            return { reason: "missing_consent" } as const;
          if (!rows[0].current) return { reason: "paused" } as const;
          const { changedItems } = rows[0];
          if (
            changedItems &&
            !isDeepStrictEqual(requestItems(invitation.policy, changedItems), invitation.items)
          ) {
            return { reason: "paused" } as const;
          }
          await lockInvitationAddress(db, tenantId, senderHash);
          // Both invitation channels lock the order and recipient before the plan.
          const plan = await readPlan(db);
          if (plan && !plan.active) return { reason: "paused" } as const;
          if (invitation.offer) {
            if (!allowsCapability(plan, "incentiveCoupons")) return { reason: "paused" } as const;
            const current = await getProgram(db, tenantId, "share");
            if (!current?.enabled || invitationOffer(current).ref !== invitation.offer.ref)
              return { reason: "paused" } as const;
          }
          if (await isSuppressedInDb(db, tenantId, recipientEmailHmacs, customerId, senderHash)) {
            return { reason: "unsubscribe" } as const;
          }
          // Eligibility can be replayed. Recheck after lock waits and the sender claim.
          // A signed link can collect a review for this order outside the invitation
          // cap. For other orders only match the buyer and the rendered products.
          // An order revision can also withdraw this specific step after eligibility.
          const reviewed = await db.query<{ withheld: boolean }>(
            `select state='not_requested' as withheld from request where tenant_id=$1 and order_id=$2
                and ((step='first' and state='submitted') or
                     (id=$6 and state='not_requested' and exit_reason='paused'))
             union all
             select false from review where tenant_id=$1 and order_id=$2 and state <> 'erased'
                and verification_method='signed_link' and product_id is not null
             union all
             select false from review where tenant_id=$1 and state <> 'erased'
                and product_id = any($3::text[])
                and (author_customer_id = $4 or author_email_hmac = any($5::text[]))
             limit 1`,
            [tenantId, orderId, productIds, customerId, recipientEmailHmacs, invitation.requestId],
          );
          if (reviewed.rows[0]?.withheld) return { reason: "paused" } as const;
          if (reviewed.rows.length) return { reason: "already_reviewed" } as const;
          // Start delivery while holding the row, but release it before waiting for the network.
          const delivery = provider.sendRaw(payload);
          dispatched = true;
          void delivery.catch(() => {}); // A fast rejection may precede COMMIT.
          return { delivery };
        });
        if ("reason" in started) {
          blocked = started.reason;
          throw withheld;
        }
        return started.delivery;
      },
    },
    idempotencyStore: {
      runOnce(key, run) {
        return store.runOnce(key, async (ctx) => {
          let deliveryId: string | undefined;
          try {
            const outcome = await run({
              ...ctx,
              async markDispatchStarted(params) {
                await ctx.markDispatchStarted(params);
                deliveryId = params.deliveryId;
              },
              recordResult(result, options) {
                return ctx.recordResult(withPlan(result, "receipt"), options);
              },
              async markDispatchUnknown() {
                // sender-port treats every provider exception as ambiguous. Only this local
                // refusal is conclusive. Preserve its normal recovery for all other failures.
                if (!blocked) await ctx.markDispatchUnknown();
              },
            });
            return withPlan(outcome, "workflow");
          } catch (error) {
            // Either shop or customer erasure can invalidate the request
            // between rendering and claiming. No delivery may start or retry.
            const removed = error instanceof InvitationDispatchRemovedError;
            if (!deliveryId && (removed || isTenantInactiveError(error))) {
              return {
                ok: false,
                deliveryId: removed ? "invitation_removed" : "tenant_inactive",
                provider: provider.provider,
                status: "paused_deliverability",
              };
            }
            if (error !== withheld || !blocked || !deliveryId) throw error;
            // A product already reviewed is a local refusal, never a recipient suppression.
            // Keep its reason with the receipt so a replay reports the same request exit.
            const receipt = { ok: false, deliveryId, provider: provider.provider };
            let result: SendEmailResult & { requestExitReason?: "already_reviewed" };
            if (blocked === "already_reviewed") {
              result = { ...receipt, status: "rejected", requestExitReason: blocked };
            } else if (blocked === "paused") {
              result = { ...receipt, status: "paused_deliverability" };
            } else {
              result = { ...receipt, status: "suppressed", suppressReason: blocked };
            }
            await ctx.recordResult(result, {
              countsForDeliverability: false,
              sentRecorded: true,
              eventPublished: true,
            });
            return result;
          }
        });
      },
    },
  };
}

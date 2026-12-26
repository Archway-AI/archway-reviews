import type {
  MailProviderDispatch,
  SendEmailResult,
  SendIdempotencyStore,
} from "@archwayai/sender-port";
import type pg from "pg";
import { isTenantInactiveError } from "../domain/errors.ts";
import { withTenantTransaction } from "../store/db.ts";
import {
  isSuppressedInDb,
  lockInvitationAddress,
  type OrderLineItemMeta,
  type ReviewRequestOrderRow,
} from "../store/requests.ts";
import { lockTenantLifecycle } from "../store/tenants.ts";

/** One invitation attempt. Support replies and other simultaneous sends never share this decision. */
export function invitationDispatch(
  pool: pg.Pool,
  order: ReviewRequestOrderRow,
  invitation: {
    requiresConsent: boolean;
    policyVersion: number | null;
    items: readonly OrderLineItemMeta[];
  },
  senderHash: string,
  provider: MailProviderDispatch,
  store: SendIdempotencyStore,
  suppressionEmailHmacs?: readonly string[],
): { marketingProvider: MailProviderDispatch; idempotencyStore: SendIdempotencyStore } {
  const { tenantId, orderId, customerId, emailHmac } = order;
  const suppressionHmacs =
    suppressionEmailHmacs && suppressionEmailHmacs.length > 0 ? suppressionEmailHmacs : emailHmac;
  let blocked: "missing_consent" | "unsubscribe" | "paused" | undefined;
  const withheld = new Error("Invitation withheld before provider dispatch");

  return {
    marketingProvider: {
      provider: provider.provider,
      async sendRaw(payload) {
        const started = await withTenantTransaction(pool, tenantId, async (db) => {
          // Tenant row first: an uninstall or shop/redact locks it before this order row.
          if ((await lockTenantLifecycle(db, tenantId)) !== "active") {
            return { reason: "paused" } as const;
          }
          // A consent change updates this order before the receiver acknowledges it.
          // Read suppressions in a fresh statement after waiting for any earlier writer.
          // The merchant can edit the policy and the host can replace order lines while the
          // sender claims the message. Compare only the lines in this invitation (at most seven).
          const { rows } = await db.query<{ consent: boolean; current: boolean }>(
            `select has_marketing_consent as consent,
                    cancelled_at is null and not is_test_order
                    and items @> $5::jsonb
                    and (select version from request_policy where tenant_id=$1
                         order by version desc limit 1) is not distinct from $6::int
                    and not exists (select 1 from request where tenant_id=$1 and order_id=$2
                                    and step='first' and state='submitted') as current
             from review_request_order
             where tenant_id=$1 and order_id=$2 and revoked_at is null
               and customer_id is not distinct from $3 and email_hmac=$4
             for update`,
            [
              tenantId,
              orderId,
              customerId,
              emailHmac,
              JSON.stringify(invitation.items),
              invitation.policyVersion,
            ],
          );
          if (!rows[0]) return { reason: "unsubscribe" } as const;
          if (invitation.requiresConsent && !rows[0].consent)
            return { reason: "missing_consent" } as const;
          if (!rows[0].current) return { reason: "paused" } as const;
          await lockInvitationAddress(db, tenantId, senderHash);
          if (await isSuppressedInDb(db, tenantId, suppressionHmacs, customerId, senderHash)) {
            return { reason: "unsubscribe" } as const;
          }
          // Start delivery while holding the row, but release it before waiting for the network.
          const delivery = provider.sendRaw(payload);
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
            return await run({
              ...ctx,
              async markDispatchStarted(params) {
                await ctx.markDispatchStarted(params);
                deliveryId = params.deliveryId;
              },
              async markDispatchUnknown() {
                // sender-port treats every provider exception as ambiguous. Only this local
                // refusal is conclusive. Preserve its normal recovery for all other failures.
                if (!blocked) await ctx.markDispatchUnknown();
              },
            });
          } catch (error) {
            // The store refused the claim: shop/redact has begun. Nothing was sent and nothing is
            // recorded, since shop/redact erases these rows.
            if (!deliveryId && isTenantInactiveError(error)) {
              return {
                ok: false,
                deliveryId: "tenant_inactive",
                provider: provider.provider,
                status: "paused_deliverability",
              };
            }
            if (error !== withheld || !blocked || !deliveryId) throw error;
            // sender-port has no suppress reason for an ended shop. Its paused status is the
            // request's "paused" exit.
            const result: SendEmailResult =
              blocked === "paused"
                ? {
                    ok: false,
                    deliveryId,
                    provider: provider.provider,
                    status: "paused_deliverability",
                  }
                : {
                    ok: false,
                    deliveryId,
                    provider: provider.provider,
                    status: "suppressed",
                    suppressReason: blocked,
                  };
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

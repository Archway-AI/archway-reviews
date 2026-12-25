import type {
  MailProviderDispatch,
  SendEmailResult,
  SendIdempotencyStore,
} from "@archwayai/sender-port";
import type pg from "pg";
import { isTenantInactiveError } from "../domain/errors.ts";
import { DEFAULT_REQUEST_POLICY } from "../domain/reviews-profile.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { activeProfileRevision, activeRequestPolicy } from "../store/profiles.ts";
import { isSuppressedInDb, lockInvitationAddress } from "../store/requests.ts";
import { optOutRecipient, revalidateClaimedRecipient } from "../store/sampling.ts";
import { lockTenantState } from "../store/tenants.ts";

export interface SamplingDispatchFence {
  readonly tenantId: string;
  readonly campaignId: string;
  readonly recipientId: string;
  readonly claimToken: string;
  readonly emailHmac: string | readonly string[] | null;
  readonly senderHash: string;
  readonly now: Date;
  readonly expectedSenderAdapter?: string;
}

async function resolveTenantSenderAdapterInTx(db: Db, tenantId: string): Promise<string> {
  const rp = await activeRequestPolicy(db, tenantId);
  if (rp) return rp.config.senderAdapter;
  const prof = await activeProfileRevision(db, tenantId);
  return prof?.profile.requestPolicy.senderAdapter ?? DEFAULT_REQUEST_POLICY.senderAdapter;
}

/**
 * Per-recipient sampling dispatch fence mirroring `invitationDispatch`: immediately before the
 * underlying mail provider transport is invoked (after any async prerequisite or idempotency
 * lookup), atomically acquires `tenant (for share) -> sampling_campaign (for share) ->
 * sampling_recipient (for update) -> address advisory lock`, re-verifies tenant active state,
 * sender-adapter match, campaign active state, `shipped` status, `claim_token` ownership, and
 * DB suppressions, and starts `provider.sendRaw(payload)` while holding those locks.
 *
 * A concurrent opt-out, campaign cancellation, customer erasure, or shop uninstall/redaction
 * cannot commit before dispatch begins without aborting the send cleanly before transport.
 */
export function samplingDispatch(
  pool: pg.Pool,
  fence: SamplingDispatchFence,
  provider: MailProviderDispatch,
  store: SendIdempotencyStore,
): { transactionalProvider: MailProviderDispatch; idempotencyStore: SendIdempotencyStore } {
  const {
    tenantId,
    campaignId,
    recipientId,
    claimToken,
    emailHmac,
    senderHash,
    now,
    expectedSenderAdapter,
  } = fence;
  let blocked: "tenant_inactive" | "capture_blocked" | "stale" | "suppressed" | undefined;
  const withheld = new Error("Sampling invite withheld before provider dispatch");

  return {
    transactionalProvider: {
      provider: provider.provider,
      async sendRaw(payload) {
        const started = await withTenantTransaction(pool, tenantId, async (db) => {
          // Lock order matches optOut, transition, eraseForEmails, and shop/redact:
          // tenant -> sampling_campaign -> sampling_recipient -> address advisory lock.
          if ((await lockTenantState(db, tenantId)) !== "active") {
            return { reason: "tenant_inactive" } as const;
          }
          if (expectedSenderAdapter !== undefined) {
            const actualAdapter = await resolveTenantSenderAdapterInTx(db, tenantId);
            if (actualAdapter !== expectedSenderAdapter) {
              return { reason: "capture_blocked" } as const;
            }
          }
          const valid = await revalidateClaimedRecipient(db, tenantId, recipientId, claimToken);
          if (!valid) {
            return { reason: "stale" } as const;
          }
          await lockInvitationAddress(db, tenantId, senderHash);
          if (await isSuppressedInDb(db, tenantId, emailHmac, null, senderHash)) {
            await optOutRecipient(db, tenantId, campaignId, recipientId, now);
            return { reason: "suppressed" } as const;
          }
          // Start provider transport while holding the campaign and recipient locks, then commit
          // immediately so locks are never held across network I/O.
          const delivery = provider.sendRaw(payload);
          void delivery.catch(() => {});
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
                if (!blocked) await ctx.markDispatchUnknown();
              },
            });
          } catch (error) {
            if (!deliveryId && isTenantInactiveError(error)) {
              return {
                ok: false,
                deliveryId: "tenant_inactive",
                provider: provider.provider,
                status: "paused_deliverability",
              };
            }
            if (error !== withheld || !blocked || !deliveryId) throw error;
            if (
              blocked === "tenant_inactive" ||
              blocked === "capture_blocked" ||
              blocked === "stale"
            ) {
              // Provider transport was never invoked; remove the in-flight `dispatching` marker so
              // no stale or erased-subject row lingers in `mail_send_idempotency` and future
              // adapter/reinstall retries are not blocked by `ActiveDispatchInFlightError`.
              await withTenantTransaction(pool, tenantId, async (db) => {
                await lockTenantState(db, tenantId);
                await db.query(
                  `delete from mail_send_idempotency
                   where tenant_id = $1 and scoped_key = $2 and record->>'state' = 'dispatching'`,
                  [tenantId, key],
                );
              }).catch(() => {});
              if (blocked === "tenant_inactive") {
                return {
                  ok: false,
                  deliveryId: "tenant_inactive",
                  provider: provider.provider,
                  status: "paused_deliverability",
                };
              }
              if (blocked === "capture_blocked") {
                return {
                  ok: false,
                  deliveryId: "capture_blocked",
                  provider: provider.provider,
                  status: "rejected",
                };
              }
              return {
                ok: false,
                deliveryId: "sampling_stale",
                provider: provider.provider,
                status: "rejected",
              };
            }
            const result: SendEmailResult = {
              ok: false,
              deliveryId,
              provider: provider.provider,
              status: "suppressed",
              suppressReason: "unsubscribe",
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

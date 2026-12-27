import type {
  MailProviderDispatch,
  SendEmailResult,
  SendIdempotencyStore,
} from "@archwayai/sender-port";
import type { Clock } from "../domain/deadline.ts";

/** One coupon email. Keep the sender's suppression and claim checks, then check the cutoff at transport. */
export function couponDispatch(
  clock: Clock,
  expiresAt: Date,
  provider: MailProviderDispatch,
  store: SendIdempotencyStore,
): { transactionalProvider: MailProviderDispatch; idempotencyStore: SendIdempotencyStore } {
  const withheld = new Error("Coupon expired before dispatch");
  let expired = false;
  return {
    transactionalProvider: {
      provider: provider.provider,
      async sendRaw(payload) {
        if (expiresAt > clock.now()) return provider.sendRaw(payload);
        expired = true;
        throw withheld;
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
                // The provider can still fail after accepting a live coupon. Preserve that ambiguity.
                if (!expired) await ctx.markDispatchUnknown();
              },
            });
          } catch (error) {
            if (error !== withheld || !deliveryId) throw error;
            const result: SendEmailResult & { couponExpired: true } = {
              ok: false,
              deliveryId,
              provider: provider.provider,
              status: "rejected",
              couponExpired: true,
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

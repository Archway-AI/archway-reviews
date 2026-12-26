import { randomUUID } from "node:crypto";
import { CaptureMailProvider } from "@archwayai/sender-port";
import { expect, it, vi } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { createPgSendIdempotencyStore } from "../../src/service/sender-stores.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, DAY, lead } from "../support/world.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.each([
  { host: "shopify", at: "provider" },
  { host: "commerce", at: "provider" },
  { host: "shopify", at: "cancellation" },
  { host: "shopify", at: "claim" },
  { host: "commerce", at: "claim" },
] as const)(
  "reconciles an early signed-link review on $host while waiting at the $at",
  async ({ host, at }) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool, 2);
    const resume = deferred<void>();
    let running: Promise<number> | undefined;
    try {
      const { id } = await w.core.createTenant({ host, shopKey: "request.example.com" });
      const profile = {
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        requestPolicy: {
          enabled: true,
          delayDays: 0,
          reminders: 2,
          maxProductsPerRequest: 1,
          reminderDelayDays: 3,
          consentMode: "subscribed_only",
          senderName: "Example Shop",
          postalAddress: "1 Example Street",
          senderAdapter: "capture",
        },
      };
      await w.core.applyProfile(id, profile, await w.core.planProfile(id, profile), lead);
      const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
      const deps = {
        pool,
        clock: w.clock,
        keyring,
        core: createReviewCore({ pool, clock: w.clock, keyring }),
      };
      const capture = new CaptureMailProvider();
      const received = deferred<string>();
      const store = createPgSendIdempotencyStore(pool, w.clock);
      const requests = createRequestService({
        ...deps,
        idempotencyStore: store,
        mailProvider: capture,
        appBaseUrl: "https://localhost",
        senderHmacSecret: "S".repeat(32),
      });
      const collection = createCollectionService(deps);
      const orderId = "in-flight";
      const rows = async () =>
        (
          await w.pool.query(
            "select state, step, submitted_at, sent_at, provider_message_id from request where tenant_id=$1 and order_id=$2 order by step",
            [id, orderId],
          )
        ).rows;
      await requests.recordOrderCreated(id, {
        orderId,
        customerId: "buyer",
        email: "buyer@example.com",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [
          { lineItemId: "one", productId: "socks", title: "Socks", imageUrl: null },
          { lineItemId: "two", productId: "boots", title: "Boots", imageUrl: null },
        ],
      });
      await requests.handleFulfillmentDelivered(id, orderId);
      if (at !== "claim") {
        const send = capture.sendRaw.bind(capture);
        vi.spyOn(capture, "sendRaw").mockImplementationOnce(async (payload) => {
          const result = await send(payload);
          received.resolve(/\/v1\/collect\/([^"?]+)/.exec(payload.html)?.[1] ?? "");
          await resume.promise;
          return result;
        });
      } else {
        // An existing signed link wins before provider dispatch. The final
        // eligibility check must still refuse the invitation as already reviewed.
        const runOnce = store.runOnce.bind(store);
        vi.spyOn(store, "runOnce").mockImplementationOnce((key, run) =>
          runOnce(key, (context) =>
            run({
              ...context,
              async markDispatchStarted(params) {
                await context.markDispatchStarted(params);
                received.resolve(requests.mintLinkForOrder(id, orderId) ?? "");
                await resume.promise;
              },
            }),
          ),
        );
      }
      const sentAt = w.clock.now();
      running = requests.processDueJobs("request-race", 1);
      const token = await Promise.race([received.promise, running.then(() => "")]);
      expect(token.length).toBeGreaterThan(0);
      expect(await rows()).toMatchObject([
        { state: "scheduled", step: "first", submitted_at: null, sent_at: sentAt },
      ]);
      w.clock.advance(1000);
      const submittedAt = w.clock.now();
      const commandId = randomUUID();
      const review = { productId: "boots", rating: 5, body: "Very comfortable." };
      await collection.submitByToken(token, review, commandId);
      expect(await collection.hasSubmissionReceipt(token, "boots", commandId)).toBe(true);
      w.clock.advance(1000);
      await collection.submitByToken(token, review, randomUUID());
      expect(await rows()).toMatchObject([
        { state: "scheduled", step: "first", submitted_at: submittedAt, sent_at: sentAt },
      ]);
      if (at === "cancellation") await requests.handleOrderCancelled(id, orderId);
      resume.resolve();
      await running;
      if (at === "provider") {
        expect(await rows()).toEqual([
          {
            state: "submitted",
            step: "first",
            sent_at: sentAt,
            submitted_at: submittedAt,
            provider_message_id: capture.sent[0]!.providerMessageId,
          },
        ]);
      } else if (at === "cancellation") {
        expect(await rows()).toEqual([
          {
            state: "not_requested",
            step: "first",
            sent_at: sentAt,
            submitted_at: null,
            provider_message_id: null,
          },
        ]);
        await expect(
          collection.hasSubmissionReceipt(token, "boots", commandId),
        ).rejects.toMatchObject({ code: "not_found" });
      } else {
        expect(await rows()).toEqual([
          {
            state: "not_requested",
            step: "first",
            sent_at: null,
            submitted_at: null,
            provider_message_id: null,
          },
        ]);
        expect(
          (await w.pool.query("select exit_reason from request where tenant_id=$1", [id])).rows,
        ).toEqual([{ exit_reason: "already_reviewed" }]);
      }
      if (at !== "cancellation")
        expect(await collection.hasSubmissionReceipt(token, "boots", commandId)).toBe(true);
      w.clock.advance(10 * DAY);
      await requests.processDueJobs("reminders");
      expect(capture.sent).toHaveLength(at === "claim" ? 0 : 1);
    } finally {
      resume.resolve();
      await running;
      await pool.end();
      await w.close();
    }
  },
);

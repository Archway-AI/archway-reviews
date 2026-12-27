import type { CaptureMailProvider } from "@archwayai/sender-port";
import { expect } from "vitest";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import type { RequestService } from "../../src/service/requests.ts";
import type { CaptureSmsProvider } from "../../src/service/sms-providers.ts";
import { DAY, lead, type World } from "./world.ts";

const email = (id: number) => `order-${id}@example.com`;
const phone = (id: number) => `+12025550${id}`;
const withdrawSms = (id: number) => ({ id, sms_marketing_consent: { state: "unsubscribed" } });

export async function checkFulfillmentConsent(
  world: World,
  tenantId: string,
  requests: RequestService,
  mail: CaptureMailProvider,
  sms: CaptureSmsProvider,
  deliver: (topic: string, body: Record<string, unknown>) => Promise<void>,
) {
  // The default test clock is inside quiet hours for several North American zones.
  world.clock.set("2026-12-01T20:00:00.000Z");
  const profile = {
    schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
    requestPolicy: {
      enabled: true,
      delayBasis: "delivered",
      delayDays: 7,
      fallbackDays: 14,
      reminders: 0,
      consentMode: "subscribed_only",
      senderName: "Test Store",
      senderDomain: "mail.test-store.example.com",
      postalAddress: "100 Main St, Austin, TX 78701",
      senderAdapter: "capture",
      sms: { enabled: true, provider: "capture" },
    },
  };
  await world.core.applyProfile(
    tenantId,
    profile,
    await world.core.planProfile(tenantId, profile),
    lead,
  );
  const line_items = [{ id: 100, product_id: 42 }];
  for (const id of [601, 602, 603, 604, 605, 606]) {
    await deliver("orders/create", {
      id,
      email: email(id),
      buyer_accepts_marketing: true,
      line_items,
      customer: { id, phone: phone(id), sms_marketing_consent: { state: "subscribed" } },
    });
  }
  await deliver("orders/create", {
    id: 607,
    email: email(607),
    buyer_accepts_marketing: false,
    customer: { id: 607, phone: phone(607), sms_marketing_consent: { state: "unsubscribed" } },
    line_items,
  });
  const fulfill = (id: number, change: Record<string, unknown> = {}) =>
    deliver("orders/fulfilled", { id, fulfillment_status: "fulfilled", ...change });

  await fulfill(601, { fulfillment_status: "partial", customer: withdrawSms(601) });
  await fulfill(601);
  await fulfill(602, { customer: withdrawSms(602) });
  await fulfill(603, { line_items });
  await fulfill(604, { buyer_accepts_marketing: false, customer: { id: 604 } });
  await fulfill(605, {
    line_items,
    email: email(705),
    buyer_accepts_marketing: true,
    customer: { id: 705 },
  });
  await fulfill(606);
  await fulfill(606, { fulfillment_status: "partial", customer: withdrawSms(606) });
  await fulfill(607, { line_items, customer: { id: 607 } });

  const { rows } = await world.pool.query(
    `select order_id, has_marketing_consent as email, has_sms_consent as sms,
            recipient_phone_enc is not null as phone
     from review_request_order where tenant_id=$1 order by order_id`,
    [tenantId],
  );
  expect.soft(rows).toEqual([
    { order_id: "601", email: true, sms: false, phone: false },
    { order_id: "602", email: true, sms: false, phone: false },
    { order_id: "603", email: true, sms: true, phone: true },
    { order_id: "604", email: false, sms: true, phone: true },
    { order_id: "605", email: false, sms: false, phone: false },
    { order_id: "606", email: true, sms: false, phone: false },
    { order_id: "607", email: false, sms: false, phone: false },
  ]);
  world.clock.advance(14 * DAY);
  await requests.processDueJobs("consent");
  expect.soft(mail.sent.map((m) => m.toEmail).toSorted()).toEqual([601, 602, 603, 606].map(email));
  expect(sms.sent.map((m) => m.to).toSorted()).toEqual([603, 604].map(phone));
}

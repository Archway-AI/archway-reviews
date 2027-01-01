// A merchant can ask one customer for a review by hand. It goes through the normal request path,
// so opt-outs, suppression, consent and dedup still decide, and a repeat never sends twice.
import { CaptureMailProvider, deriveWorkspaceEmailHmac } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emailHmac } from "../../src/domain/email.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createManualReviewRequester } from "../../src/service/historical-order-backfill.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createWorld, DAY, lead, moderator, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const senderHmacSecret = "sender-hmac-secret-32bytes-test!";

describe("one-off review requests", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function shop(
    consentMode: "subscribed_only" | "existing_customer_optout",
    options: { serverSender?: "capture" | "resend" } = {},
  ) {
    const { id } = await w.tenant();
    const proposal = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      requestPolicy: {
        enabled: true,
        delayBasis: "fulfilled",
        delayDays: 2,
        fallbackDays: 2,
        reminders: 0,
        reminderDelayDays: 7,
        dedupWindowDays: 1,
        consentMode,
        excludedProductIds: [],
        senderName: "Test Store",
        senderDomain: "mail.test-store.example.com",
        postalAddress: "100 Main St, Austin, TX 78701",
        senderAdapter: "capture",
      },
    };
    const plan = await w.core.planProfile(id, proposal);
    await w.core.applyProfile(id, proposal, plan, lead);
    const mail = new CaptureMailProvider();
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: mail,
      senderHmacSecret,
      appBaseUrl: "https://reviews.example.com",
      ...(options.serverSender ? { expectedSenderAdapter: options.serverSender } : {}),
    });
    const requester = createManualReviewRequester({
      pool: w.pool,
      clock: w.clock,
      requests,
      keyring,
    });
    const sendDue = async () => {
      w.clock.advance(2 * DAY);
      await requests.processDueJobs("worker-1");
    };
    // Due jobs of every tenant share one queue, so count only this test's recipients.
    const mailedTo = (...emails: string[]) =>
      mail.sent.filter((m) => emails.includes(m.toEmail)).map((m) => m.toEmail);
    return { id, mailedTo, requester, requests, sendDue };
  }

  async function suppress(tenantId: string, email: string, reason: "unsubscribe" | "bounce") {
    const { hmac, keyId } = emailHmac(keyring, tenantId, email);
    await w.pool.query(
      `insert into suppression (tenant_id, email_hmac, email_key_id, reason, at)
       values ($1, $2, $3, $4, $5)`,
      [tenantId, hmac, keyId, reason, w.clock.now()],
    );
  }

  it("queues one request, answers a repeat with duplicate, and sends exactly once", async () => {
    const { id, mailedTo, requester, sendDue } = await shop("existing_customer_optout");
    const body = { to: "Ada@Example.com", productId: "gid://shopify/Product/101" };

    const first = await requester.request(id, body, lead);
    expect(first).toEqual({ requestId: expect.any(String), status: "queued", queued: true });
    expect(first.requestId).not.toBe("");

    expect(await requester.request(id, { ...body, to: "ada@example.com" }, lead)).toEqual({
      requestId: first.requestId,
      status: "duplicate",
      queued: false,
    });

    await sendDue();
    expect(mailedTo("ada@example.com")).toEqual(["ada@example.com"]);
    expect(await requester.request(id, body, lead)).toMatchObject({ status: "duplicate" });
    await sendDue();
    expect(mailedTo("ada@example.com")).toHaveLength(1);
  });

  it("treats each order number as its own request, with or without Shopify's #", async () => {
    const { id, requester } = await shop("existing_customer_optout");
    const base = { to: "bo@example.com", productId: "101" };
    const a = await requester.request(id, { ...base, orderId: "#1001" }, lead);
    const b = await requester.request(id, { ...base, orderId: "1002" }, lead);
    expect(a.queued && b.queued).toBe(true);
    expect(a.requestId).not.toBe(b.requestId);
    expect(await requester.request(id, { ...base, orderId: "1001" }, lead)).toMatchObject({
      requestId: a.requestId,
      status: "duplicate",
    });
  });

  it("reports opted-out and suppressed recipients and never mails them", async () => {
    const { id, mailedTo, requester, sendDue } = await shop("existing_customer_optout");
    await suppress(id, "out@example.com", "unsubscribe");
    await suppress(id, "bounced@example.com", "bounce");

    const optedOut = await requester.request(id, { to: "out@example.com", productId: "101" }, lead);
    expect(optedOut).toEqual({ requestId: expect.any(String), status: "opted_out", queued: false });
    expect(optedOut.requestId).not.toBe("");
    expect(
      await requester.request(id, { to: "bounced@example.com", productId: "101" }, lead),
    ).toMatchObject({ status: "suppressed", queued: false });

    await sendDue();
    expect(mailedTo("out@example.com", "bounced@example.com")).toEqual([]);
  });

  it("does not invent marketing consent: subscribed-only shops answer no_consent", async () => {
    const { id, mailedTo, requester, sendDue } = await shop("subscribed_only");
    expect(
      await requester.request(id, { to: "cy@example.com", productId: "101" }, lead),
    ).toMatchObject({ status: "no_consent", queued: false });
    await sendDue();
    expect(mailedTo("cy@example.com")).toEqual([]);
  });

  it("is due at once: the next worker run sends it, with no policy delay", async () => {
    const { id, mailedTo, requester, requests } = await shop("existing_customer_optout");
    expect(
      await requester.request(id, { to: "now@example.com", productId: "101" }, lead),
    ).toMatchObject({ status: "queued", queued: true });
    await requests.processDueJobs("worker-1");
    expect(mailedTo("now@example.com")).toEqual(["now@example.com"]);
  });

  it("answers mail_not_configured when the shop's sender is not the one this server sends with", async () => {
    const { id, mailedTo, requester, sendDue } = await shop("existing_customer_optout", {
      serverSender: "resend",
    });
    expect(
      await requester.request(id, { to: "ed@example.com", productId: "101" }, lead),
    ).toMatchObject({ status: "mail_not_configured", queued: false });
    await sendDue();
    expect(mailedTo("ed@example.com")).toEqual([]);
  });

  it("answers suppressed for a sender-keyed suppression, as the send-time check does", async () => {
    const { id, mailedTo, requester, sendDue } = await shop("existing_customer_optout");
    await w.pool.query(
      `insert into mail_suppression_v2 (tenant_id, email_hmac, reason, severity, source, suppressed_at)
       values ($1, $2, 'complaint', 3, 'provider', $3)`,
      [id, deriveWorkspaceEmailHmac(senderHmacSecret, id, "fay@example.com"), w.clock.now()],
    );
    expect(
      await requester.request(id, { to: "fay@example.com", productId: "101" }, lead),
    ).toMatchObject({ status: "suppressed", queued: false });
    await sendDue();
    expect(mailedTo("fay@example.com")).toEqual([]);
  });

  it("refuses non-leads and bad bodies", async () => {
    const { id, requester } = await shop("existing_customer_optout");
    await expect(
      requester.request(id, { to: "a@example.com", productId: "101" }, moderator),
    ).rejects.toMatchObject({ code: "actor_not_allowed" });
    for (const body of [
      null,
      { to: "a@example.com" },
      { productId: "101" },
      { to: "a@example.com, b@example.com", productId: "101" },
      { to: "not-an-email", productId: "101" },
      { to: "a@example.com", productId: "has space" },
      { to: "a@example.com", productId: "101", orderId: "bad id" },
      { to: "a@example.com", productId: "101", orderId: 7 },
      { to: "a@example.com", productId: "101", cc: "b@example.com" },
    ]) {
      await expect(requester.request(id, body, lead)).rejects.toMatchObject({
        code: "invalid_command",
      });
    }
  });

  it("never counts a one-off request as a purchase for imported reviews", async () => {
    const { id, requester, sendDue } = await shop("existing_customer_optout");
    await requester.request(id, { to: "dee@example.com", productId: "101" }, lead);
    await sendDue();

    // The default import check ignores it, for a review written after the request went out.
    const writtenAt = new Date(w.clock.now().getTime() - DAY).toISOString();
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: ({ productId }) => productId,
    });
    await importer.importJudgemeCsv(
      id,
      [
        "title,body,rating,review_date,reviewer_name,reviewer_email,product_id,verified",
        `Nice,Claims a purchase,5,${writtenAt.slice(0, 19).replace("T", " ")} UTC,Dee,dee@example.com,101,verified-buyer`,
      ].join("\n"),
    );
    const { rows } = await w.pool.query<{ status: string }>(
      "select app_verification_status::text as status from review where tenant_id = $1",
      [id],
    );
    expect(rows).toEqual([{ status: "unverified" }]);
  });

  it("cannot be built without a keyring", () => {
    expect(() =>
      createManualReviewRequester({
        pool: w.pool,
        clock: w.clock,
        requests: {
          recordOrderCreated: async () => null,
          handleOrderFulfilled: async () => {},
          senderConfigured: () => true,
          isRecipientSuppressed: async () => false,
        },
      }),
    ).toThrow();
  });
});

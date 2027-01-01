// An emailed reply goes out under the tenant's own sender. A deployment default fills the gaps,
// so a self-hosted install never sends as the hosted Archway domain.
import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createReplyService, type ReplyServiceDeps } from "../../src/service/replies.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

class FromCapture extends CaptureMailProvider {
  readonly from: { name: string; email: string }[] = [];
  override async sendRaw(payload: Parameters<CaptureMailProvider["sendRaw"]>[0]) {
    this.from.push({ name: payload.fromName, email: payload.fromEmail });
    return super.sendRaw(payload);
  }
}

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const senderHmacSecret = "reply-sender-secret-32bytes!!!!!";

describe("emailed reply sender identity", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function sendReply(
    shop: string,
    policy: { senderName?: string; senderDomain?: string },
    defaults: Pick<ReplyServiceDeps, "defaultSenderDomain" | "defaultSupportEmail">,
  ) {
    const { id: tenantId } = await w.tenant(shop);
    if (Object.keys(policy).length > 0) {
      const proposal = {
        schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
        requestPolicy: { enabled: false, senderAdapter: "capture", ...policy },
      };
      await w.core.applyProfile(
        tenantId,
        proposal,
        await w.core.planProfile(tenantId, proposal),
        lead,
      );
    }
    const capture = new FromCapture();
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: capture,
      senderHmacSecret,
      appBaseUrl: "https://reviews.example.com",
    });
    const replies = createReplyService({
      pool: w.pool,
      clock: w.clock,
      sender: requests.sender,
      keyring,
      senderHmacSecret,
      ...defaults,
    });
    const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${shop}`);
    await replies.postReply(
      tenantId,
      reviewId,
      {
        body: "We sent a replacement.",
        shownOnSite: false,
        emailed: true,
        recipientEmail: "sam@example.com",
      },
      moderator,
    );
    return capture.from;
  }

  it("uses the tenant's sender name and domain over every deployment default", async () => {
    expect(
      await sendReply(
        "sender-tenant.example.com",
        { senderName: "Demo Shop", senderDomain: "mail.demo.example" },
        {
          defaultSenderDomain: "mail.selfhost.example",
          defaultSupportEmail: "help@selfhost.example",
        },
      ),
    ).toEqual([{ name: "Demo Shop", email: "support@mail.demo.example" }]);
  });

  it("falls back to DEFAULT_SUPPORT_EMAIL, then DEFAULT_SENDER_DOMAIN", async () => {
    expect(
      await sendReply(
        "sender-support.example.com",
        { senderName: "Demo Shop" },
        {
          defaultSenderDomain: "mail.selfhost.example",
          defaultSupportEmail: "help@selfhost.example",
        },
      ),
    ).toEqual([{ name: "Demo Shop", email: "help@selfhost.example" }]);
    expect(
      await sendReply(
        "sender-domain.example.com",
        {},
        { defaultSenderDomain: "mail.selfhost.example" },
      ),
    ).toEqual([{ name: "Store Support", email: "support@mail.selfhost.example" }]);
  });

  it("never sends as a real domain when nothing is configured", async () => {
    expect(await sendReply("sender-legacy.example.com", {}, {})).toEqual([
      { name: "Store Support", email: "support@sender-domain-not-configured.invalid" },
    ]);
  });
});

import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { FREE_PRODUCT_DISCLOSURE_TEXT } from "../../src/domain/sampling.ts";
import { mintSamplingToken } from "../../src/domain/sampling-link.ts";
import {
  createIncentiveService,
  createMemoryCouponProvider,
} from "../../src/service/incentives.ts";
import { samplingWorkerDeps } from "../../src/runtime/server.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createSamplingService, type SamplingService } from "../../src/service/sampling.ts";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const SENDER_SECRET = "sampling-sender-secret-32bytes!!";
const BASE_URL = "https://reviews.example.com";

class HtmlCapture extends CaptureMailProvider {
  readonly htmls: string[] = [];
  override async sendRaw(payload: Parameters<CaptureMailProvider["sendRaw"]>[0]) {
    this.htmls.push(payload.html);
    return super.sendRaw(payload);
  }
}

let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.close();
});

async function setup(
  wrapCore: (core: World["core"], tenantId: string) => World["core"] = (core) => core,
) {
  const { id: tenantId } = await w.tenant();
  const proposal = {
    schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
    requestPolicy: {
      enabled: true,
      delayBasis: "delivered",
      delayDays: 7,
      fallbackDays: 14,
      reminders: 0,
      reminderDelayDays: 7,
      dedupWindowDays: 7,
      consentMode: "subscribed_only",
      senderName: "Sample Store",
      senderDomain: "mail.sample-store.example.com",
      postalAddress: "100 Main St, Austin, TX 78701",
      senderAdapter: "capture",
    },
  };
  await w.core.applyProfile(tenantId, proposal, await w.core.planProfile(tenantId, proposal), lead);
  const mail = new HtmlCapture();
  const requests = createRequestService({
    pool: w.pool,
    clock: w.clock,
    keyring,
    core: w.core,
    mailProvider: mail,
    senderHmacSecret: SENDER_SECRET,
    appBaseUrl: BASE_URL,
  });
  const sampling: SamplingService = createSamplingService({
    pool: w.pool,
    clock: w.clock,
    keyring,
    core: wrapCore(w.core, tenantId),
    sender: requests.sender,
    appBaseUrl: BASE_URL,
    senderHmacSecret: SENDER_SECRET,
  });
  return { tenantId, mail, sampling };
}

async function activeCampaign(
  sampling: SamplingService,
  tenantId: string,
  delay = 3,
  productIds: readonly string[] = ["prod-s"],
) {
  const campaign = await sampling.createCampaign(tenantId, {
    name: "Seeding",
    productIds,
    disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
    inviteDelayDays: delay,
  });
  return sampling.transition(tenantId, campaign.id, "activate");
}

function linkFrom(html: string): string {
  const match = /\/v1\/sample\/([A-Za-z0-9_.-]+)/.exec(html);
  if (!match) throw new Error("no sampling link in the invitation");
  return match[1] as string;
}

async function enrollAndShip(
  sampling: SamplingService,
  tenantId: string,
  campaignId: string,
  emails: readonly string[],
) {
  await sampling.enrollRecipients(
    tenantId,
    campaignId,
    emails.map((email) => ({ email, productId: "prod-s" })),
  );
  const roster = await sampling.listRecipients(tenantId, campaignId);
  await sampling.markShipped(
    tenantId,
    campaignId,
    roster.map((r) => r.id),
  );
  return roster;
}

describe("sampling campaigns", () => {
  it("moves through the lifecycle and refuses illegal moves", async () => {
    const { tenantId, sampling } = await setup();
    const campaign = await sampling.createCampaign(tenantId, {
      name: "Life",
      productIds: ["prod-s"],
      disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
      inviteDelayDays: 5,
    });
    expect(campaign.status).toBe("draft");
    await expect(sampling.transition(tenantId, campaign.id, "complete")).rejects.toMatchObject({
      code: "illegal_transition",
    });
    expect((await sampling.transition(tenantId, campaign.id, "activate")).status).toBe("active");
    expect((await sampling.transition(tenantId, campaign.id, "complete")).status).toBe("completed");
    await expect(sampling.transition(tenantId, campaign.id, "activate")).rejects.toMatchObject({
      code: "illegal_transition",
    });
  });

  it("refuses a rating gate in the campaign body", async () => {
    const { tenantId, sampling } = await setup();
    await expect(
      sampling.createCampaign(tenantId, {
        name: "Gate",
        productIds: ["prod-s"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 5,
        minRating: 4,
      }),
    ).rejects.toMatchObject({ code: "unknown_field" });
  });

  it("stores recipient addresses encrypted and never lists them", async () => {
    const { tenantId, sampling } = await setup();
    const campaign = await activeCampaign(sampling, tenantId);
    const result = await sampling.enrollRecipients(tenantId, campaign.id, [
      { email: "Pat@Example.com", productId: "prod-s" },
      { email: "pat@example.com", productId: "prod-s" },
    ]);
    expect(result).toEqual({ enrolled: 1, duplicates: 0, duplicatesInBatch: 1 });
    const again = await sampling.enrollRecipients(tenantId, campaign.id, [
      { email: "pat@example.com", productId: "prod-s" },
    ]);
    expect(again).toMatchObject({ enrolled: 0, duplicates: 1 });

    const { rows } = await w.pool.query<{ email_enc: Buffer; email_hmac: string }>(
      "select email_enc, email_hmac from sampling_recipient where tenant_id = $1",
      [tenantId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.email_enc.toString("utf8")).not.toContain("pat@example.com");
    expect(rows[0]?.email_hmac).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(await sampling.listRecipients(tenantId, campaign.id))).not.toContain(
      "pat@",
    );
  });

  it("refuses 501 recipients in one batch and a product outside the campaign", async () => {
    const { tenantId, sampling } = await setup();
    const campaign = await activeCampaign(sampling, tenantId);
    const rows = Array.from({ length: 501 }, (_, n) => ({
      email: `u${n}@example.com`,
      productId: "prod-s",
    }));
    await expect(sampling.enrollRecipients(tenantId, campaign.id, rows)).rejects.toMatchObject({
      code: "invalid_command",
    });
    await expect(
      sampling.enrollRecipients(tenantId, campaign.id, [
        { email: "a@example.com", productId: "elsewhere" },
      ]),
    ).rejects.toMatchObject({ code: "invalid_command" });
    expect(await sampling.listRecipients(tenantId, campaign.id)).toHaveLength(0);
  });
});

describe("sampling invitations", () => {
  it("sends the signed link only to shipped recipients and only after the delay", async () => {
    const { tenantId, sampling, mail } = await setup();
    const campaign = await activeCampaign(sampling, tenantId, 3);
    await sampling.enrollRecipients(tenantId, campaign.id, [
      { email: "waiting@example.com", productId: "prod-s" },
    ]);
    const waitingIds = new Set(
      (await sampling.listRecipients(tenantId, campaign.id)).map((r) => r.id),
    );
    await sampling.enrollRecipients(tenantId, campaign.id, [
      { email: "shipped@example.com", productId: "prod-s" },
    ]);
    const shippedRow = (await sampling.listRecipients(tenantId, campaign.id)).find(
      (r) => !waitingIds.has(r.id),
    );
    expect(await sampling.dispatchDueInvites(tenantId)).toMatchObject({ claimed: 0 });

    await sampling.markShipped(tenantId, campaign.id, [shippedRow!.id]);
    w.clock.advance(2 * DAY);
    expect(await sampling.dispatchDueInvites(tenantId)).toMatchObject({ claimed: 0, invited: 0 });
    expect(mail.sent).toHaveLength(0);

    w.clock.advance(2 * DAY);
    expect(await sampling.dispatchDueInvites(tenantId)).toMatchObject({ claimed: 1, invited: 1 });
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]?.toEmail).toBe("shipped@example.com");
    expect(mail.htmls[0]).toContain(FREE_PRODUCT_DISCLOSURE_TEXT);
    expect(mail.htmls[0]).toContain(`${BASE_URL}/v1/sample/`);

    // The same recipient is not mailed twice.
    w.clock.advance(DAY);
    expect(await sampling.dispatchDueInvites(tenantId)).toMatchObject({ claimed: 0 });
    expect(mail.sent).toHaveLength(1);
  });

  it("stops inviting a recipient who opted out", async () => {
    const { tenantId, sampling, mail } = await setup();
    const campaign = await activeCampaign(sampling, tenantId, 1);
    const [row] = await enrollAndShip(sampling, tenantId, campaign.id, ["out@example.com"]);
    await sampling.optOut(tenantId, campaign.id, row!.id);
    w.clock.advance(2 * DAY);
    expect(await sampling.dispatchDueInvites(tenantId)).toMatchObject({ claimed: 0 });
    expect(mail.sent).toHaveLength(0);
  });

  it("replaces a historical rating-gated campaign disclosure with FREE_PRODUCT_DISCLOSURE_TEXT on invite send and form load", async () => {
    const { tenantId, sampling, mail } = await setup();
    const campaign = await activeCampaign(sampling, tenantId, 1);
    const legacyBad =
      "Received free product in exchange for an honest review. Give us at least a 4 for a coupon.";
    await w.pool.query(
      "update sampling_campaign set disclosure_text = $2 where tenant_id = $1 and id = $3",
      [tenantId, legacyBad, campaign.id],
    );
    await enrollAndShip(sampling, tenantId, campaign.id, ["legacy@example.com"]);
    w.clock.advance(2 * DAY);
    expect(await sampling.dispatchDueInvites(tenantId)).toMatchObject({ invited: 1 });
    expect(mail.htmls[0]).not.toContain("at least a 4");
    expect(mail.htmls[0]).toContain(FREE_PRODUCT_DISCLOSURE_TEXT);
    const token = linkFrom(mail.htmls[0] as string);
    const form = await sampling.loadSampleForm(token);
    expect(form.disclosureText).toBe(FREE_PRODUCT_DISCLOSURE_TEXT);
  });

  it("refuses to dispatch or accept historical unsubmittable productIds (R27-05)", async () => {
    const { tenantId, sampling, mail } = await setup();
    const campaign = await activeCampaign(sampling, tenantId, 1);
    const [badShipped, badInvited] = await enrollAndShip(sampling, tenantId, campaign.id, [
      "bad-shipped@example.com",
      "bad-invited@example.com",
    ]);
    const legacyBadProductId = "Blue Mug";
    await w.pool.query(
      "update sampling_recipient set product_id = $2 where tenant_id = $1 and id = $3",
      [tenantId, legacyBadProductId, badShipped!.id],
    );
    await w.pool.query(
      "update sampling_recipient set product_id = $2, status = 'invited', invited_at = $4 where tenant_id = $1 and id = $3",
      [tenantId, "x".repeat(129), badInvited!.id, w.clock.now()],
    );

    // Due historical row with an invalid productId fails permanently with zero mail sent.
    w.clock.advance(2 * DAY);
    expect(await sampling.dispatchDueInvites(tenantId)).toMatchObject({
      claimed: 1,
      invited: 0,
      failed: 1,
    });
    expect(mail.sent).toHaveLength(0);
    const { rows: failedRows } = await w.pool.query<{
      last_invite_error: string | null;
      invite_due_at: Date | null;
    }>(
      "select last_invite_error, invite_due_at from sampling_recipient where tenant_id = $1 and id = $2",
      [tenantId, badShipped!.id],
    );
    expect(failedRows[0]).toEqual({ last_invite_error: "invalid_product_id", invite_due_at: null });

    // Pre-existing signed token for a 129-char historical productId rejects on both form load and submit.
    const longToken = mintSamplingToken(
      keyring,
      {
        tenantId,
        campaignId: campaign.id,
        recipientId: badInvited!.id,
        productId: "x".repeat(129),
      },
      Math.floor(w.clock.now().getTime() / 1000),
    );
    await expect(sampling.loadSampleForm(longToken)).rejects.toMatchObject({
      code: "illegal_transition",
      detail: { reason: "invalid_product_id" },
    });
    await expect(
      sampling.submitSample(longToken, { rating: 5, body: "Great item" }),
    ).rejects.toMatchObject({
      code: "illegal_transition",
      detail: { reason: "invalid_product_id" },
    });
  });
});

describe("sampling submissions", () => {
  async function invited(
    tenantId: string,
    sampling: SamplingService,
    mail: HtmlCapture,
    email: string,
  ) {
    const campaign = await activeCampaign(sampling, tenantId, 1);
    await enrollAndShip(sampling, tenantId, campaign.id, [email]);
    w.clock.advance(2 * DAY);
    await sampling.dispatchDueInvites(tenantId);
    return { campaign, token: linkFrom(mail.htmls[mail.htmls.length - 1] as string) };
  }

  it("stores every rating as a verified free-product review", async () => {
    const { tenantId, sampling, mail } = await setup();
    const campaign = await activeCampaign(sampling, tenantId, 1);
    await enrollAndShip(sampling, tenantId, campaign.id, ["one@example.com", "five@example.com"]);
    w.clock.advance(2 * DAY);
    expect(await sampling.dispatchDueInvites(tenantId)).toMatchObject({ invited: 2 });
    const tokens = mail.htmls.map(linkFrom);
    const ratings = [1, 5];
    const created: string[] = [];
    for (const [index, token] of tokens.entries()) {
      const form = await sampling.loadSampleForm(token);
      expect(form.disclosureText).toBe(FREE_PRODUCT_DISCLOSURE_TEXT);
      const result = await sampling.submitSample(token, {
        rating: ratings[index] as number,
        body: `Honest opinion number ${index}.`,
      });
      expect(result.created).toBe(true);
      created.push(result.reviewId);
    }
    const { rows } = await w.pool.query<{
      source: string;
      incentive: unknown;
      status: string;
      id: string;
    }>(
      `select id, source, incentive, app_verification_status as status
       from review where tenant_id = $1 order by submitted_at`,
      [tenantId],
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.source).toBe("sampling");
      expect(row.incentive).toEqual({ kind: "free_product", disclosed: true });
      expect(row.status).toBe("verified_reviewer");
    }
    expect(rows.map((r) => r.id).toSorted()).toEqual(created.toSorted());

    // Both reviews wait for a decision, so the average stays empty until a person decides.
    expect((await sampling.getCampaign(tenantId, campaign.id)).metrics).toMatchObject({
      invited: 2,
      submitted: 2,
      completionRate: 1,
      averageRating: null,
    });
    for (const [index, reviewId] of created.entries()) {
      await w.decide(tenantId, reviewId, { action: "publish" }, lead, `s-pub-${index}`);
    }
    const metrics = (await sampling.getCampaign(tenantId, campaign.id)).metrics;
    expect(metrics).toMatchObject({
      invited: 2,
      submitted: 2,
      completionRate: 1,
      averageRating: 3,
      averageRatingUse: "display_only",
    });
  });

  it("averages only the published revision of published reviews (16 CFR 465.7)", async () => {
    const { tenantId, sampling, mail } = await setup();
    const campaign = await activeCampaign(sampling, tenantId, 1);
    await enrollAndShip(sampling, tenantId, campaign.id, [
      "pub@example.com",
      "rej@example.com",
      "wait@example.com",
    ]);
    w.clock.advance(2 * DAY);
    expect(await sampling.dispatchDueInvites(tenantId)).toMatchObject({ invited: 3 });
    const [publishToken, rejectToken, pendingToken] = mail.htmls.map(linkFrom) as [
      string,
      string,
      string,
    ];
    const average = async () =>
      (await sampling.getCampaign(tenantId, campaign.id)).metrics.averageRating;

    const published = await sampling.submitSample(publishToken, {
      rating: 4,
      body: "Honest words about it.",
    });
    const rejected = await sampling.submitSample(rejectToken, {
      rating: 1,
      body: "Honest words, but off topic.",
    });
    await sampling.submitSample(pendingToken, { rating: 1, body: "Honest words, still waiting." });
    expect(await average()).toBeNull();

    await w.decide(tenantId, published.reviewId, { action: "publish" }, lead, "s-avg-pub");
    await w.decide(
      tenantId,
      rejected.reviewId,
      { action: "reject", reason: "unrelated", evidence: { kind: "span", quote: "Honest" } },
      lead,
      "s-avg-rej",
    );
    // The rejected review and the pending one never count.
    expect(await average()).toBe(4);

    // A pending revision of a published review does not move the average either.
    await sampling.submitSample(publishToken, { rating: 1, body: "Changed my mind about it." });
    expect(await average()).toBe(4);
  });

  it("revises the same review when the link is used twice", async () => {
    const { tenantId, sampling, mail } = await setup();
    const { token } = await invited(tenantId, sampling, mail, "twice@example.com");
    const first = await sampling.submitSample(token, { rating: 2, body: "First thoughts here." });
    const second = await sampling.submitSample(token, { rating: 4, body: "Second thoughts here." });
    expect(second.reviewId).toBe(first.reviewId);
    expect(second.created).toBe(false);
    const { rows } = await w.pool.query("select 1 from review where tenant_id = $1", [tenantId]);
    expect(rows).toHaveLength(1);
  });

  it("refuses a forged link, an expired link and a link for a cancelled campaign", async () => {
    const { tenantId, sampling, mail } = await setup();
    const { campaign, token } = await invited(tenantId, sampling, mail, "gone@example.com");
    await expect(sampling.loadSampleForm("not-a-token")).rejects.toMatchObject({
      code: "actor_not_allowed",
    });
    const [body, sig] = token.split(".") as [string, string];
    const forgedSig = `${sig[0] === "A" ? "B" : "A"}${sig.slice(1)}`;
    await expect(sampling.loadSampleForm(`${body}.${forgedSig}`)).rejects.toMatchObject({
      code: "actor_not_allowed",
    });
    const [row] = await sampling.listRecipients(tenantId, campaign.id);
    const expired = mintSamplingToken(
      keyring,
      {
        tenantId,
        campaignId: campaign.id,
        recipientId: row!.id,
        productId: "prod-s",
        ttlSec: 60,
      },
      Math.floor(w.clock.now().getTime() / 1000) - 3600,
    );
    await expect(sampling.loadSampleForm(expired)).rejects.toMatchObject({
      code: "stale_revision",
    });

    await sampling.transition(tenantId, campaign.id, "cancel");
    await expect(
      sampling.submitSample(token, { rating: 5, body: "Too late to count." }),
    ).rejects.toMatchObject({ code: "illegal_transition" });
  });

  it("never issues a coupon for a free-product review", async () => {
    const { tenantId, sampling, mail } = await setup();
    const incentives = createIncentiveService({
      pool: w.pool,
      clock: w.clock,
      couponProvider: createMemoryCouponProvider(),
    });
    await incentives.upsertProgram(
      tenantId,
      {
        enabled: true,
        rewardType: "percentage_off",
        rewardValue: 10,
        currencyCode: null,
        minOrderCents: null,
        codePrefix: "THANKS",
        expiresInDays: 14,
        requireMedia: false,
        disclosureText: "Reviewer received a thank-you coupon.",
      },
      lead,
    );
    const { token } = await invited(tenantId, sampling, mail, "coupon@example.com");
    const { reviewId } = await sampling.submitSample(token, {
      rating: 5,
      body: "Lovely, and I know it was free.",
    });
    expect(await incentives.issueForReview(tenantId, reviewId)).toEqual({
      issued: false,
      reason: "free_product_review",
    });
    const { rows } = await w.pool.query("select 1 from incentive_issuance where tenant_id = $1", [
      tenantId,
    ]);
    expect(rows).toHaveLength(0);
  });
});

describe("sampling on a tenant that is not active", () => {
  const makeInactive: Record<"uninstalled" | "redacting", (tenantId: string) => Promise<void>> = {
    uninstalled: async (tenantId) => {
      await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
        tenantId,
        w.clock.now(),
      ]);
    },
    redacting: async (tenantId) => {
      await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
        tenantId,
        w.clock.now(),
      ]);
      expect(await w.core.requestTenantRedaction(tenantId)).toBe(true);
    },
  };

  it("mails nothing when the tenant uninstalls between the claim and the send", async () => {
    let uninstallOnExport = false;
    // `exportProfile` runs after the claim and before the first send: the uninstall lands there.
    const { tenantId, sampling, mail } = await setup(
      (core, id) =>
        new Proxy(core, {
          get(target, prop, receiver) {
            if (prop !== "exportProfile") return Reflect.get(target, prop, receiver);
            return async (t: string) => {
              if (uninstallOnExport) await makeInactive.uninstalled(id);
              return target.exportProfile(t);
            };
          },
        }),
    );
    const campaign = await activeCampaign(sampling, tenantId, 1);
    await enrollAndShip(sampling, tenantId, campaign.id, ["late@example.com", "later@example.com"]);
    w.clock.advance(2 * DAY);
    uninstallOnExport = true;
    expect(await sampling.dispatchDueInvites(tenantId)).toEqual({
      claimed: 2,
      invited: 0,
      failed: 0,
      suppressed: 0,
    });
    expect(mail.sent).toHaveLength(0);
  });

  it.each(["uninstalled", "redacting"] as const)(
    "refuses every campaign change and the sample link when the tenant is %s",
    async (state) => {
      const { tenantId, sampling, mail } = await setup();
      const draft = await sampling.createCampaign(tenantId, {
        name: "Draft",
        productIds: ["prod-s"],
        disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
        inviteDelayDays: 1,
      });
      const campaign = await activeCampaign(sampling, tenantId, 1);
      const [row] = await enrollAndShip(sampling, tenantId, campaign.id, ["gone@example.com"]);
      w.clock.advance(2 * DAY);
      expect(await sampling.dispatchDueInvites(tenantId)).toMatchObject({ invited: 1 });
      const token = linkFrom(mail.htmls[0] as string);

      await makeInactive[state](tenantId);
      const inactive = { code: "illegal_transition", detail: { reason: "tenant_inactive" } };

      await expect(
        sampling.updateCampaign(tenantId, draft.id, { name: "Renamed" }),
      ).rejects.toMatchObject(inactive);
      await expect(sampling.transition(tenantId, draft.id, "activate")).rejects.toMatchObject(
        inactive,
      );
      await expect(sampling.transition(tenantId, draft.id, "cancel")).rejects.toMatchObject(
        inactive,
      );
      await expect(sampling.transition(tenantId, campaign.id, "complete")).rejects.toMatchObject(
        inactive,
      );
      await expect(sampling.optOut(tenantId, campaign.id, row!.id)).rejects.toMatchObject(inactive);
      await expect(sampling.loadSampleForm(token)).rejects.toMatchObject(inactive);
      await expect(
        sampling.submitSample(token, { rating: 3, body: "Written after the uninstall." }),
      ).rejects.toMatchObject(inactive);

      const { rows } = await w.pool.query<{ name: string; status: string }>(
        "select name, status from sampling_campaign where tenant_id = $1 order by created_at, id",
        [tenantId],
      );
      expect(rows.map((r) => r.status).toSorted()).toEqual(["active", "draft"]);
      expect(rows.map((r) => r.name)).not.toContain("Renamed");
      const recipient = await w.pool.query<{ status: string }>(
        "select status from sampling_recipient where tenant_id = $1",
        [tenantId],
      );
      expect(recipient.rows[0]?.status).toBe("invited");
      const reviews = await w.pool.query("select 1 from review where tenant_id = $1", [tenantId]);
      expect(reviews.rows).toHaveLength(0);
    },
  );

  it.each(["uninstalled", "redacting"] as const)(
    "refuses the campaign list, a campaign and its roster when the tenant is %s",
    async (state) => {
      const { tenantId, sampling } = await setup();
      const campaign = await activeCampaign(sampling, tenantId, 1);
      await enrollAndShip(sampling, tenantId, campaign.id, ["listed@example.com"]);
      expect(await sampling.listCampaigns(tenantId)).toHaveLength(1);
      expect((await sampling.getCampaign(tenantId, campaign.id)).id).toBe(campaign.id);
      expect(await sampling.listRecipients(tenantId, campaign.id)).toHaveLength(1);

      await makeInactive[state](tenantId);
      const inactive = { code: "illegal_transition", detail: { reason: "tenant_inactive" } };
      await expect(sampling.listCampaigns(tenantId)).rejects.toMatchObject(inactive);
      await expect(sampling.getCampaign(tenantId, campaign.id)).rejects.toMatchObject(inactive);
      await expect(sampling.listRecipients(tenantId, campaign.id)).rejects.toMatchObject(inactive);
    },
  );
});

describe("sampling retention, isolation and erasure", () => {
  it("cascades both tables from the tenant row, like the other Wave 1 and 2 tables", async () => {
    const { rows } = await w.pool.query<{ table: string; onDelete: string }>(
      `select c.conrelid::regclass::text as table, c.confdeltype::text as "onDelete"
       from pg_constraint c
       where c.contype = 'f' and c.confrelid = 'public.tenant'::regclass
         and c.conrelid in ('public.sampling_campaign'::regclass, 'public.sampling_recipient'::regclass)
       order by 1`,
    );
    expect(rows).toEqual([
      { table: "sampling_campaign", onDelete: "c" },
      { table: "sampling_recipient", onDelete: "c" },
    ]);
  });

  it("scrubs the address at 90 days and deletes the row at 365 days", async () => {
    const { tenantId, sampling } = await setup();
    const campaign = await activeCampaign(sampling, tenantId, 1);
    await enrollAndShip(sampling, tenantId, campaign.id, ["old@example.com"]);
    const state = () =>
      w.pool.query<{ email_enc: Buffer | null; email_scrubbed_at: Date | null }>(
        "select email_enc, email_scrubbed_at from sampling_recipient where tenant_id = $1",
        [tenantId],
      );

    w.clock.advance(80 * DAY);
    expect(await sampling.scrubExpiredRecipients(tenantId)).toEqual({ scrubbed: 0, deleted: 0 });
    expect((await state()).rows[0]?.email_enc).not.toBeNull();

    w.clock.advance(11 * DAY);
    expect(await sampling.scrubExpiredRecipients(tenantId)).toMatchObject({
      scrubbed: 1,
      deleted: 0,
    });
    const scrubbed = (await state()).rows[0];
    expect(scrubbed?.email_enc).toBeNull();
    expect(scrubbed?.email_scrubbed_at).not.toBeNull();
    expect((await sampling.listRecipients(tenantId, campaign.id))[0]?.emailScrubbed).toBe(true);

    w.clock.advance(280 * DAY);
    expect(await sampling.scrubExpiredRecipients(tenantId)).toMatchObject({ deleted: 1 });
    expect((await state()).rows).toHaveLength(0);
  });

  it("keeps a late-shipped address until its invite goes out", async () => {
    const { tenantId, sampling, mail } = await setup();
    const campaign = await activeCampaign(sampling, tenantId, 60);
    await sampling.enrollRecipients(tenantId, campaign.id, [
      { email: "late@example.com", productId: "prod-s" },
    ]);
    w.clock.advance(40 * DAY);
    const [row] = await sampling.listRecipients(tenantId, campaign.id);
    await sampling.markShipped(tenantId, campaign.id, [row!.id]);

    // Day 100: 100 days after enrollment but only 60 after shipping.
    w.clock.advance(60 * DAY);
    expect(await sampling.scrubExpiredRecipients(tenantId)).toMatchObject({ scrubbed: 0 });
    expect(await sampling.dispatchDueInvites(tenantId)).toMatchObject({ invited: 1 });
    expect(mail.sent[0]?.toEmail).toBe("late@example.com");
  });

  it("refuses to ship a recipient whose address was scrubbed", async () => {
    const { tenantId, sampling } = await setup();
    const campaign = await activeCampaign(sampling, tenantId, 1);
    await sampling.enrollRecipients(tenantId, campaign.id, [
      { email: "never-shipped@example.com", productId: "prod-s" },
    ]);
    w.clock.advance(91 * DAY);
    expect(await sampling.scrubExpiredRecipients(tenantId)).toMatchObject({ scrubbed: 1 });
    const [row] = await sampling.listRecipients(tenantId, campaign.id);
    expect(await sampling.markShipped(tenantId, campaign.id, [row!.id])).toEqual({
      shipped: 0,
      skipped: 1,
    });
  });

  it("keeps one tenant's campaigns and roster out of another's reads", async () => {
    const a = await setup();
    const b = await setup();
    const campaign = await activeCampaign(a.sampling, a.tenantId);
    await enrollAndShip(a.sampling, a.tenantId, campaign.id, ["iso@example.com"]);

    expect(await b.sampling.listCampaigns(b.tenantId)).toEqual([]);
    await expect(b.sampling.getCampaign(b.tenantId, campaign.id)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(b.sampling.listRecipients(b.tenantId, campaign.id)).rejects.toMatchObject({
      code: "not_found",
    });

    const app = await reviewsAppPool(w.pool);
    try {
      const own = await withTenantTransaction(app, a.tenantId, (db) =>
        db.query("select 1 from sampling_recipient"),
      );
      expect(own.rows).toHaveLength(1);
      const other = await withTenantTransaction(app, b.tenantId, async (db) => ({
        recipients: await db.query("select 1 from sampling_recipient"),
        campaigns: await db.query("select 1 from sampling_campaign"),
      }));
      expect(other.recipients.rows).toHaveLength(0);
      expect(other.campaigns.rows).toHaveLength(0);
      const unscoped = await app.query("select 1 from sampling_recipient");
      expect(unscoped.rows).toHaveLength(0);
    } finally {
      await app.end();
    }
  });

  it("erases a customer's roster rows by address and leaves the others", async () => {
    const { tenantId, sampling } = await setup();
    const campaign = await activeCampaign(sampling, tenantId);
    await enrollAndShip(sampling, tenantId, campaign.id, ["erase@example.com", "keep@example.com"]);
    expect(await sampling.eraseForEmails(tenantId, ["Erase@Example.com"])).toBe(1);
    expect(await sampling.listRecipients(tenantId, campaign.id)).toHaveLength(1);
  });

  it("removes campaigns and roster rows when the shop is redacted", async () => {
    const gone = await setup();
    const kept = await setup();
    for (const t of [gone, kept]) {
      const campaign = await activeCampaign(t.sampling, t.tenantId);
      await enrollAndShip(t.sampling, t.tenantId, campaign.id, ["shop@example.com"]);
    }
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      gone.tenantId,
      w.clock.now(),
    ]);
    expect(await w.core.requestTenantRedaction(gone.tenantId)).toBe(true);
    for (let attempt = 0; attempt < 5; attempt++) {
      const open = await w.core.outbox(gone.tenantId, { open: true });
      await w.core.markOutboxDone(
        gone.tenantId,
        open.map((job) => job.id),
      );
      const result = await w.core.processTenantRedaction(gone.tenantId, {
        drainCacheInvalidations: async () => {},
      });
      if (result.completed) break;
    }
    const count = async (table: string, tenantId: string) =>
      (await w.pool.query(`select 1 from ${table} where tenant_id = $1`, [tenantId])).rows.length;
    expect(await count("sampling_recipient", gone.tenantId)).toBe(0);
    expect(await count("sampling_campaign", gone.tenantId)).toBe(0);
    expect(await count("sampling_recipient", kept.tenantId)).toBe(1);
    expect(await count("sampling_campaign", kept.tenantId)).toBe(1);
  });
});

// Last in the file: the worker moves the shared clock a year and visits every tenant.
describe("sampling retention in the worker", () => {
  it("scrubs at 90 days and deletes at 365 days when mail is not configured", async () => {
    const { tenantId, sampling, mail } = await setup();
    const campaign = await activeCampaign(sampling, tenantId, 1);
    await enrollAndShip(sampling, tenantId, campaign.id, ["no-mail@example.com"]);
    const worker = createReviewsWorkerRunner({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      cro: { refreshDailyRollups: async () => ({ upsertedRows: 0 }) },
      requests: null,
      tickBudgetMs: 0,
      ...samplingWorkerDeps(sampling, false),
    });
    const roster = async () =>
      (
        await w.pool.query<{ email_enc: Buffer | null }>(
          "select email_enc from sampling_recipient where tenant_id = $1",
          [tenantId],
        )
      ).rows;

    w.clock.advance(91 * DAY);
    const first = await worker.runTick();
    expect(first.samplingInvitesSent).toBeUndefined();
    expect(mail.sent).toHaveLength(0);
    expect(await roster()).toHaveLength(1);
    expect((await roster())[0]?.email_enc).toBeNull();

    w.clock.advance(275 * DAY);
    await worker.runTick();
    expect(await roster()).toHaveLength(0);
  });
});

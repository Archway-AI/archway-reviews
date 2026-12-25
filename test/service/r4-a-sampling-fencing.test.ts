// A sampling invite for a shop that has ended decrypts no buyer address and changes no roster row.
// A klaviyo_event deployment gets the invite as an event its flow can send. The roster's erasure
// and retention lock the tenant row before any roster row, as shop/redact does.
import { CaptureMailProvider, type MailProviderDispatch } from "@archwayai/sender-port";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring, encryptTenantText, type Keyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { FREE_PRODUCT_DISCLOSURE_TEXT } from "../../src/domain/sampling.ts";
import {
  acceptsArchwayContext,
  createKlaviyoEventMailProvider,
} from "../../src/service/mail-providers.ts";
import type { PinnedHttpsRequest } from "../../src/service/pinned-https.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createSamplingService, type SamplingService } from "../../src/service/sampling.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

const SENDER_SECRET = "r4-a-sampling-sender-32-bytes!!!";
const BASE_URL = "https://reviews.example.com";

/** A keyring that counts how often the key that opens buyer addresses is asked for. */
function countingKeyring() {
  const inner = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
  const counter = { addressKeys: 0 };
  const keyring: Keyring = {
    ...inner,
    tenantKey(tenantId, keyId, purpose, options) {
      if (purpose === "sampling_pii") counter.addressKeys++;
      return inner.tenantKey(tenantId, keyId, purpose, options);
    },
  };
  return { keyring, counter };
}

async function waitForLockWaiter(pool: pg.Pool): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt++) {
    const { rows } = await pool.query<{ n: number }>(
      `select count(*)::int as n from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`,
    );
    if (rows[0]!.n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("no backend ever waited on a lock");
}

let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(() => w.close());

async function setup(
  options: {
    readonly mailProvider?: MailProviderDispatch;
    readonly contextHeaders?: boolean;
    readonly wrapCore?: (core: World["core"], tenantId: string) => World["core"];
  } = {},
) {
  const { id: tenantId } = await w.tenant();
  const proposal = {
    schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
    requestPolicy: {
      enabled: true,
      consentMode: "subscribed_only",
      senderName: "Sample Store",
      senderDomain: "mail.sample-store.example.com",
      postalAddress: "100 Main St, Austin, TX 78701",
      senderAdapter: "capture",
    },
  } as const;
  await w.core.applyProfile(tenantId, proposal, await w.core.planProfile(tenantId, proposal), lead);
  const { keyring, counter } = countingKeyring();
  const mail = options.mailProvider ?? new CaptureMailProvider();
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
    core: options.wrapCore ? options.wrapCore(w.core, tenantId) : w.core,
    sender: requests.sender,
    appBaseUrl: BASE_URL,
    senderHmacSecret: SENDER_SECRET,
    ...(options.contextHeaders !== undefined ? { contextHeaders: options.contextHeaders } : {}),
  });
  return { tenantId, sampling, keyring, counter };
}

/** One shipped recipient whose invite is due now. */
async function dueRecipient(sampling: SamplingService, tenantId: string, email: string) {
  const draft = await sampling.createCampaign(tenantId, {
    name: "Seeding",
    productIds: ["prod-s"],
    disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
    inviteDelayDays: 1,
  });
  const campaign = await sampling.transition(tenantId, draft.id, "activate");
  await sampling.enrollRecipients(tenantId, campaign.id, [{ email, productId: "prod-s" }]);
  const [row] = await sampling.listRecipients(tenantId, campaign.id);
  await sampling.markShipped(tenantId, campaign.id, [row!.id]);
  w.clock.advance(2 * DAY);
  return { campaignId: campaign.id, recipientId: row!.id };
}

const rosterRow = async (tenantId: string) =>
  (
    await w.pool.query<{
      status: string;
      inviteAttempts: number;
      lastInviteError: string | null;
      inviteDueAt: Date | null;
    }>(
      `select status, invite_attempts as "inviteAttempts", last_invite_error as "lastInviteError",
         invite_due_at as "inviteDueAt"
       from sampling_recipient where tenant_id = $1`,
      [tenantId],
    )
  ).rows;

const endShop: Record<"uninstalled" | "redacting", (tenantId: string) => Promise<void>> = {
  uninstalled: async (tenantId) => {
    await w.pool.query("update tenant set uninstalled_at = now() where id = $1", [tenantId]);
  },
  redacting: async (tenantId) => {
    await w.pool.query("update tenant set uninstalled_at = now() where id = $1", [tenantId]);
    expect(await w.core.requestTenantRedaction(tenantId)).toBe(true);
  },
};

/** `exportProfile` runs after the claim and before the first send: the shop ends there. */
const endShopAfterClaim =
  (state: keyof typeof endShop, armed: { on: boolean }) => (core: World["core"], id: string) =>
    new Proxy(core, {
      get(target, prop, receiver) {
        if (prop !== "exportProfile") return Reflect.get(target, prop, receiver);
        return async (tenantId: string) => {
          const profile = await target.exportProfile(tenantId);
          if (armed.on) await endShop[state](id);
          return profile;
        };
      },
    });

describe("a sampling invite for a shop that ends between the claim and the send", () => {
  it.each(["uninstalled", "redacting"] as const)(
    "never decrypts the buyer address when the shop is %s",
    async (state) => {
      const armed = { on: false };
      const t = await setup({ wrapCore: endShopAfterClaim(state, armed) });
      await dueRecipient(t.sampling, t.tenantId, "ended@example.com");
      armed.on = true;
      t.counter.addressKeys = 0;

      expect(await t.sampling.dispatchDueInvites(t.tenantId)).toEqual({
        claimed: 1,
        invited: 0,
        failed: 0,
        suppressed: 0,
      });
      expect(t.counter.addressKeys).toBe(0);
      expect(await rosterRow(t.tenantId)).toEqual([
        expect.objectContaining({ status: "shipped", inviteAttempts: 0, lastInviteError: null }),
      ]);
    },
  );

  it("leaves an address that cannot be mailed untouched, so nothing is failed for an ended shop", async () => {
    const armed = { on: false };
    const t = await setup({ wrapCore: endShopAfterClaim("uninstalled", armed) });
    const { recipientId } = await dueRecipient(t.sampling, t.tenantId, "fine@example.com");
    const broken = encryptTenantText(t.keyring, t.tenantId, "sampling_pii", "not an address");
    await w.pool.query(
      "update sampling_recipient set email_enc = $3, email_enc_key_id = $4 where tenant_id = $1 and id = $2",
      [t.tenantId, recipientId, broken.ciphertext, broken.keyId],
    );
    armed.on = true;

    expect(await t.sampling.dispatchDueInvites(t.tenantId)).toEqual({
      claimed: 1,
      invited: 0,
      failed: 0,
      suppressed: 0,
    });
    const [row] = await rosterRow(t.tenantId);
    expect(row).toMatchObject({ status: "shipped", inviteAttempts: 0, lastInviteError: null });
    // Still due: the claim's lease runs out and nothing stopped the invite.
    expect(row?.inviteDueAt).not.toBeNull();
  });
});

describe("MAIL_PROVIDER=klaviyo_event", () => {
  it("records a sampling invite as an Archway Review Sampling Invited event, with no address in its properties", async () => {
    const calls: PinnedHttpsRequest[] = [];
    const klaviyo = createKlaviyoEventMailProvider({
      apiKey: "pk_test_klaviyo_key",
      transport: async (request) => {
        calls.push(request);
        return { status: 202 };
      },
      resolveHostIps: async () => ["93.184.216.34"],
    });
    const t = await setup({
      mailProvider: klaviyo,
      contextHeaders: acceptsArchwayContext(klaviyo),
    });
    const { campaignId, recipientId } = await dueRecipient(
      t.sampling,
      t.tenantId,
      "taster@example.com",
    );

    expect(await t.sampling.dispatchDueInvites(t.tenantId)).toMatchObject({ invited: 1 });
    expect(calls).toHaveLength(1);
    const attributes = (JSON.parse(calls[0]!.body) as { data: { attributes: any } }).data
      .attributes;
    expect(attributes.metric.data.attributes.name).toBe("Archway Review Sampling Invited");
    expect(attributes.profile.data.attributes.email).toBe("taster@example.com");
    expect(attributes.properties).toMatchObject({
      sample_url: expect.stringMatching(/^https:\/\/reviews\.example\.com\/v1\/sample\/[\w.-]+$/),
      campaign_id: campaignId,
      recipient_id: recipientId,
      product_id: "prod-s",
      disclosure_text: FREE_PRODUCT_DISCLOSURE_TEXT,
      from_name: "Sample Store",
      source_app: "reviews",
    });
    expect(JSON.stringify(attributes.properties)).not.toContain("taster@");
  });
});

/**
 * Holds the tenant row as shop/redact does, starts `run`, and once it waits, takes the roster row
 * without waiting. That only succeeds when `run` is queued on the tenant row.
 */
async function holdTenantThenTakeRecipient(
  tenantId: string,
  recipientId: string,
  run: () => Promise<unknown>,
): Promise<unknown> {
  const holder = await w.pool.connect();
  let running: Promise<unknown> | undefined;
  try {
    await holder.query("begin");
    await holder.query("select 1 from tenant where id = $1 for update", [tenantId]);
    running = run();
    await waitForLockWaiter(w.pool);
    await holder.query(
      "select 1 from sampling_recipient where tenant_id = $1 and id = $2 for update nowait",
      [tenantId, recipientId],
    );
    await holder.query("commit");
  } finally {
    await holder.query("rollback").catch(() => {});
    holder.release();
  }
  return running;
}

describe("sampling roster erasure and retention lock order", () => {
  it("eraseForEmails waits on the tenant row before it deletes a roster row", async () => {
    const t = await setup();
    const { recipientId } = await dueRecipient(t.sampling, t.tenantId, "erase@example.com");
    const erased = await holdTenantThenTakeRecipient(t.tenantId, recipientId, () =>
      t.sampling.eraseForEmails(t.tenantId, ["erase@example.com"]),
    );
    expect(erased).toBe(1);
    expect(await rosterRow(t.tenantId)).toEqual([]);
  });

  it("scrubExpiredRecipients waits on the tenant row before it scrubs a roster row", async () => {
    const t = await setup();
    const { recipientId } = await dueRecipient(t.sampling, t.tenantId, "old@example.com");
    w.clock.advance(91 * DAY);
    const scrubbed = await holdTenantThenTakeRecipient(t.tenantId, recipientId, () =>
      t.sampling.scrubExpiredRecipients(t.tenantId),
    );
    expect(scrubbed).toEqual({ scrubbed: 1, deleted: 0 });
    const { rows } = await w.pool.query<{ emailEnc: string | null }>(
      `select email_enc as "emailEnc" from sampling_recipient where tenant_id = $1`,
      [t.tenantId],
    );
    expect(rows).toEqual([{ emailEnc: null }]);
  });

  it("eraseForEmails still erases an uninstalled shop's roster rows", async () => {
    const t = await setup();
    await dueRecipient(t.sampling, t.tenantId, "gone@example.com");
    await endShop.uninstalled(t.tenantId);
    expect(await t.sampling.eraseForEmails(t.tenantId, ["Gone@Example.com"])).toBe(1);
    expect(await rosterRow(t.tenantId)).toEqual([]);
  });

  it("eraseForEmails answers 0 for a tenant id that is not a UUID", async () => {
    const t = await setup();
    await expect(t.sampling.eraseForEmails("not-a-uuid", ["a@example.com"])).resolves.toBe(0);
  });
});

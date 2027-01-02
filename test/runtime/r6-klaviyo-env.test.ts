// R6: the MAIL_PROVIDER=klaviyo_event config path, end to end. parseRuntimeConfig reads the env,
// composeReviewsApp builds the Klaviyo event provider from it, and a sampling invite reaches
// Klaviyo as an "Archway Review Sampling Invited" event. Only the network leg is replaced: DNS
// answers one public address for Klaviyo's host, and node:https records the request it is handed
// instead of opening a socket. Nothing leaves the machine.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { INTEGRATION_CREDENTIAL_PURPOSE } from "../../src/domain/ecosystem-integrations.ts";
import { encryptTenantText } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { FREE_PRODUCT_DISCLOSURE_TEXT } from "../../src/domain/sampling.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { upsertConnector } from "../../src/store/ecosystem-integrations.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

const network = vi.hoisted(() => {
  interface Sent {
    readonly hostname: string;
    readonly port: number;
    readonly path: string;
    readonly method: string;
    readonly connectsTo: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
  }
  type Lookup = (
    host: string,
    options: Record<string, unknown>,
    callback: (error: Error | null, address: string) => void,
  ) => void;
  interface Options {
    readonly hostname: string;
    readonly port: number;
    readonly path: string;
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly lookup: Lookup;
  }
  const sent: Sent[] = [];
  const lookups: string[] = [];
  /** Stands in for `https.request`: records the request and answers 202, as Klaviyo does. */
  function request(options: Options, onResponse: (res: object) => void) {
    const req = {
      on: () => req,
      destroy: () => {},
      end(body?: string) {
        options.lookup(options.hostname, {}, (_error, address) => {
          sent.push({
            hostname: options.hostname,
            port: options.port,
            path: options.path,
            method: options.method,
            connectsTo: address,
            headers: options.headers,
            body: body ?? "",
          });
        });
        queueMicrotask(() => onResponse({ statusCode: 202, destroy: () => {} }));
      },
    };
    return req;
  }
  async function lookup(hostname: string) {
    lookups.push(hostname);
    if (hostname !== "a.klaviyo.com") throw new Error(`no DNS in this test: ${hostname}`);
    return [{ address: "93.184.216.34", family: 4 }];
  }
  return { sent, lookups, request, lookup };
});

vi.mock("node:https", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:https")>();
  return { ...actual, default: { ...actual, request: network.request }, request: network.request };
});

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, default: { ...actual, lookup: network.lookup }, lookup: network.lookup };
});

/** An obviously fake key. The config rejects only empty and `REPLACE_WITH_` / `CHANGE_ME` values. */
const FAKE_KLAVIYO_KEY = "pk_r6_fake_klaviyo_key_not_real";
const secret32 = () => randomBytes(32).toString("base64");

function klaviyoEnv(): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: "postgresql://localhost/reviews",
    APP_BASE_URL: "https://reviews.example.org",
    KEYRING_JSON: JSON.stringify({ k1: secret32() }),
    KEYRING_PRIMARY_KEY_ID: "k1",
    CHECKOUT_SIGNING_SECRET: secret32(),
    SENDER_HMAC_SECRET: secret32(),
    DEFAULT_SENDER_DOMAIN: "reviews.example.org",
    MAIL_PROVIDER: "klaviyo_event",
    KLAVIYO_API_KEY: FAKE_KLAVIYO_KEY,
  };
}

type App = ReturnType<typeof composeReviewsApp>;

async function shopWithAdapter(app: App, w: World, senderAdapter: string) {
  const { id } = await w.tenant();
  const proposal = {
    schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
    requestPolicy: {
      enabled: true,
      consentMode: "subscribed_only",
      senderName: "Sample Store",
      senderDomain: "mail.sample-store.example.com",
      postalAddress: "100 Main St, Austin, TX 78701",
      senderAdapter,
    },
  };
  await app.core.applyProfile(id, proposal, await app.core.planProfile(id, proposal), lead);
  return id;
}

/** One shipped recipient whose invite is due now. */
async function dueInvite(app: App, w: World, tenantId: string, email: string) {
  const draft = await app.sampling.createCampaign(tenantId, {
    name: "Seeding",
    productIds: ["prod-s"],
    disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
    inviteDelayDays: 1,
  });
  const campaign = await app.sampling.transition(tenantId, draft.id, "activate");
  await app.sampling.enrollRecipients(tenantId, campaign.id, [{ email, productId: "prod-s" }]);
  const [row] = await app.sampling.listRecipients(tenantId, campaign.id);
  await app.sampling.markShipped(tenantId, campaign.id, [row!.id]);
  w.clock.advance(2 * DAY);
  return { campaignId: campaign.id, recipientId: row!.id };
}

/** The shop's own Klaviyo account, as Studio's integrations screen saves it. */
async function connectKlaviyo(app: App, w: World, tenantId: string, apiKey: string) {
  await withTenantTransaction(w.pool, tenantId, (db) =>
    upsertConnector(
      db,
      tenantId,
      {
        kind: "klaviyo",
        enabled: true,
        settings: { syncProfileAttributes: false },
        credential: {
          action: "replace",
          sealed: encryptTenantText(app.keyring, tenantId, INTEGRATION_CREDENTIAL_PURPOSE, apiKey),
          secretRef: null,
        },
      },
      w.clock.now(),
    ),
  );
}

async function roster(w: World, tenantId: string) {
  const { rows } = await w.pool.query<{ status: string; error: string | null }>(
    `select status, last_invite_error as error from sampling_recipient where tenant_id = $1`,
    [tenantId],
  );
  return rows;
}

describe("MAIL_PROVIDER=klaviyo_event through parseRuntimeConfig and composeReviewsApp", () => {
  let w: World;
  let app: App;
  beforeAll(async () => {
    w = await createWorld();
    const config = parseRuntimeConfig(klaviyoEnv());
    expect(config.mail).toEqual({ provider: "klaviyo_event", apiKey: FAKE_KLAVIYO_KEY });
    app = composeReviewsApp(w.pool, config, w.clock);
  });
  afterAll(() => w.close());

  it("sends a klaviyo_event shop's sampling invite to Klaviyo as an Archway Review Sampling Invited event", async () => {
    const tenantId = await shopWithAdapter(app, w, "klaviyo_event");
    const { campaignId, recipientId } = await dueInvite(app, w, tenantId, "taster@example.com");
    network.sent.length = 0;

    // A thrown "Message has no Klaviyo event" would count as failed and leave last_invite_error.
    expect(await app.sampling.dispatchDueInvites(tenantId)).toEqual({
      claimed: 1,
      invited: 1,
      failed: 0,
      suppressed: 0,
    });
    expect(await roster(w, tenantId)).toEqual([{ status: "invited", error: null }]);

    expect(network.sent).toHaveLength(1);
    const [call] = network.sent;
    expect(call).toMatchObject({
      hostname: "a.klaviyo.com",
      port: 443,
      path: "/api/events/",
      method: "POST",
      connectsTo: "93.184.216.34",
    });
    expect(call!.headers.authorization).toBe(`Klaviyo-API-Key ${FAKE_KLAVIYO_KEY}`);
    expect(call!.headers.revision).toEqual(expect.any(String));
    const { attributes } = (JSON.parse(call!.body) as { data: { attributes: Record<string, any> } })
      .data;
    expect(attributes.metric.data.attributes.name).toBe("Archway Review Sampling Invited");
    expect(attributes.profile.data.attributes.email).toBe("taster@example.com");
    expect(attributes.properties).toMatchObject({
      sample_url: expect.stringMatching(/^https:\/\/reviews\.example\.org\/v1\/sample\/[\w.-]+$/),
      campaign_id: campaignId,
      recipient_id: recipientId,
      product_id: "prod-s",
      disclosure_text: FREE_PRODUCT_DISCLOSURE_TEXT,
      source_app: "reviews",
    });
    expect(JSON.stringify(attributes.properties)).not.toContain("taster@");
  });

  it("holds back the invite of a shop whose sender adapter is not klaviyo_event on this deployment", async () => {
    // The config path sets the expected adapter to "klaviyo_event". An injected provider would be
    // matched against its own name, which is "resend" for the Klaviyo provider.
    const tenantId = await shopWithAdapter(app, w, "resend");
    await dueInvite(app, w, tenantId, "held@example.com");
    network.sent.length = 0;

    expect(await app.sampling.dispatchDueInvites(tenantId)).toMatchObject({
      invited: 0,
      failed: 0,
    });
    expect(network.sent).toEqual([]);
    expect(await roster(w, tenantId)).toEqual([{ status: "shipped", error: null }]);
  });

  it("sends a shop's event with its own Klaviyo key when it connected one", async () => {
    const tenantId = await shopWithAdapter(app, w, "klaviyo_event");
    await connectKlaviyo(app, w, tenantId, "pk_r6_shop_own_key");
    await dueInvite(app, w, tenantId, "own@example.com");
    network.sent.length = 0;

    expect(await app.sampling.dispatchDueInvites(tenantId)).toMatchObject({ invited: 1 });
    expect(network.sent.map((call) => call.headers.authorization)).toEqual([
      "Klaviyo-API-Key pk_r6_shop_own_key",
    ]);
  });

  it("resolved no host but Klaviyo's", () => {
    expect(new Set(network.lookups)).toEqual(new Set(["a.klaviyo.com"]));
  });
});

describe("MAIL_PROVIDER=klaviyo_event without a deployment-wide KLAVIYO_API_KEY", () => {
  let w: World;
  let app: App;
  beforeAll(async () => {
    w = await createWorld();
    const { KLAVIYO_API_KEY: _fallback, ...env } = klaviyoEnv();
    app = composeReviewsApp(w.pool, parseRuntimeConfig(env), w.clock);
  });
  afterAll(() => w.close());

  it("sends only for shops with their own key and sends nothing for the others", async () => {
    const connected = await shopWithAdapter(app, w, "klaviyo_event");
    await connectKlaviyo(app, w, connected, "pk_r6_connected_key");
    await dueInvite(app, w, connected, "connected@example.com");
    const unconnected = await shopWithAdapter(app, w, "klaviyo_event");
    await dueInvite(app, w, unconnected, "unconnected@example.com");
    network.sent.length = 0;

    expect(await app.sampling.dispatchDueInvites(connected)).toMatchObject({ invited: 1 });
    expect(await app.sampling.dispatchDueInvites(unconnected)).toMatchObject({
      invited: 0,
      failed: 1,
    });
    expect(network.sent.map((call) => call.headers.authorization)).toEqual([
      "Klaviyo-API-Key pk_r6_connected_key",
    ]);
  });
});

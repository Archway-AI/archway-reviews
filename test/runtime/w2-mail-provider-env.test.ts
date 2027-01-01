// MAIL_PROVIDER=postmark and MAIL_PROVIDER=smtp, end to end: parseRuntimeConfig reads the env,
// composeReviewsApp builds the provider, and a sampling invite reaches it. Postmark's network leg
// is replaced as in r6-klaviyo-env: DNS answers one public address and node:https records the
// request. SMTP talks to a plaintext server on 127.0.0.1 inside this test.
import { randomBytes } from "node:crypto";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { FREE_PRODUCT_DISCLOSURE_TEXT } from "../../src/domain/sampling.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

const network = vi.hoisted(() => {
  interface Options {
    readonly hostname: string;
    readonly path: string;
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
  }
  const sent: (Options & { body: string })[] = [];
  const lookups: string[] = [];
  /** Stands in for `https.request`: records the request and answers 200, as Postmark does. */
  function request(options: Options, onResponse: (res: object) => void) {
    const req = {
      on: () => req,
      destroy: () => {},
      end(body?: string) {
        sent.push({ ...options, body: body ?? "" });
        queueMicrotask(() => onResponse({ statusCode: 200, destroy: () => {} }));
      },
    };
    return req;
  }
  async function lookup(hostname: string) {
    lookups.push(hostname);
    if (hostname !== "api.postmarkapp.com") throw new Error(`no DNS in this test: ${hostname}`);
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

const secret32 = () => randomBytes(32).toString("base64");
const FAKE_POSTMARK_TOKEN = "pm-w2-fake-server-token-not-real";

function baseEnv(): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: "postgresql://localhost/reviews",
    APP_BASE_URL: "https://reviews.example.org",
    KEYRING_JSON: JSON.stringify({ k1: secret32() }),
    KEYRING_PRIMARY_KEY_ID: "k1",
    CHECKOUT_SIGNING_SECRET: secret32(),
    SENDER_HMAC_SECRET: secret32(),
    DEFAULT_SENDER_DOMAIN: "reviews.example.org",
  };
}
const mailOf = (env: NodeJS.ProcessEnv) => parseRuntimeConfig({ ...baseEnv(), ...env }).mail;
const failure = (env: NodeJS.ProcessEnv) => () => parseRuntimeConfig({ ...baseEnv(), ...env });

describe("MAIL_PROVIDER=postmark config", () => {
  it("reads the server token", () => {
    expect(
      mailOf({ MAIL_PROVIDER: "postmark", POSTMARK_SERVER_TOKEN: FAKE_POSTMARK_TOKEN }),
    ).toEqual({ provider: "postmark", serverToken: FAKE_POSTMARK_TOKEN });
  });

  it("refuses a missing or placeholder token, and the token under another provider", () => {
    expect(failure({ MAIL_PROVIDER: "postmark" })).toThrow("POSTMARK_SERVER_TOKEN");
    expect(
      failure({ MAIL_PROVIDER: "postmark", POSTMARK_SERVER_TOKEN: "REPLACE_WITH_TOKEN" }),
    ).toThrow("POSTMARK_SERVER_TOKEN");
    expect(
      failure({
        MAIL_PROVIDER: "resend",
        RESEND_API_KEY: "re_fake",
        POSTMARK_SERVER_TOKEN: FAKE_POSTMARK_TOKEN,
      }),
    ).toThrow("unexpected POSTMARK_SERVER_TOKEN");
  });
});

const smtp = (env: NodeJS.ProcessEnv = {}) =>
  mailOf({ MAIL_PROVIDER: "smtp", SMTP_HOST: "smtp.example.com", ...env });

describe("MAIL_PROVIDER=smtp config", () => {
  it("defaults to STARTTLS on 587 and public hosts only", () => {
    expect(smtp()).toEqual({
      provider: "smtp",
      host: "smtp.example.com",
      port: 587,
      secure: "starttls",
      allowPrivateHost: false,
    });
  });

  it("reads TLS mode, port, credentials and the private host switch", () => {
    expect(smtp({ SMTP_SECURE: "true", SMTP_USER: "relay", SMTP_PASS: "pass-1" })).toEqual({
      provider: "smtp",
      host: "smtp.example.com",
      port: 465,
      secure: "smtps",
      username: "relay",
      password: "pass-1",
      allowPrivateHost: false,
    });
    expect(
      smtp({ SMTP_PORT: "2525", SMTP_REQUIRE_TLS: "false", SMTP_ALLOW_PRIVATE_HOST: "true" }),
    ).toMatchObject({ port: 2525, secure: "none", allowPrivateHost: true });
  });

  it("refuses a missing or malformed host", () => {
    expect(failure({ MAIL_PROVIDER: "smtp" })).toThrow("SMTP_HOST");
    expect(failure({ MAIL_PROVIDER: "smtp", SMTP_HOST: "smtp.example.com/x" })).toThrow(
      "SMTP_HOST",
    );
  });

  it("refuses a bad port or boolean", () => {
    const env = { MAIL_PROVIDER: "smtp", SMTP_HOST: "smtp.example.com" };
    for (const port of ["0", "65536", "25.5", "abc", ""])
      expect(failure({ ...env, SMTP_PORT: port }), port).toThrow("SMTP_PORT");
    for (const name of ["SMTP_SECURE", "SMTP_REQUIRE_TLS", "SMTP_ALLOW_PRIVATE_HOST"])
      for (const value of ["yes", "1", "TRUE"])
        expect(failure({ ...env, [name]: value }), `${name}=${value}`).toThrow(name);
  });

  it("refuses half the credentials, and credentials without TLS", () => {
    const env = { MAIL_PROVIDER: "smtp", SMTP_HOST: "smtp.example.com" };
    expect(failure({ ...env, SMTP_USER: "relay" })).toThrow("SMTP_USER");
    expect(failure({ ...env, SMTP_PASS: "pass-1" })).toThrow("SMTP_USER");
    expect(
      failure({ ...env, SMTP_USER: "relay", SMTP_PASS: "pass-1", SMTP_REQUIRE_TLS: "false" }),
    ).toThrow("SMTP_REQUIRE_TLS");
  });
});

describe("MAIL_PROVIDER=klaviyo_event config", () => {
  it("takes KLAVIYO_API_KEY as an optional fallback", () => {
    expect(mailOf({ MAIL_PROVIDER: "klaviyo_event" })).toEqual({ provider: "klaviyo_event" });
    expect(failure({ MAIL_PROVIDER: "klaviyo_event", KLAVIYO_API_KEY: "CHANGE_ME" })).toThrow(
      "KLAVIYO_API_KEY",
    );
  });
});

type App = ReturnType<typeof composeReviewsApp>;

/** A shop whose requests go through this deployment's provider. Postmark and SMTP are "resend". */
async function dueInvite(app: App, w: World, email: string) {
  const { id: tenantId } = await w.tenant();
  const proposal = {
    schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
    requestPolicy: {
      enabled: true,
      consentMode: "subscribed_only",
      senderName: "Sample Store",
      senderDomain: "mail.sample-store.example.com",
      postalAddress: "100 Main St, Austin, TX 78701",
      senderAdapter: "resend",
    },
  };
  await app.core.applyProfile(
    tenantId,
    proposal,
    await app.core.planProfile(tenantId, proposal),
    lead,
  );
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
  return tenantId;
}

describe("composed providers send a sampling invite", () => {
  let w: World;
  let smtpServer: Server;
  const sockets = new Set<Socket>();
  const smtpCommands: string[] = [];
  const smtpData: string[] = [];

  beforeAll(async () => {
    w = await createWorld();
    smtpServer = createServer((socket) => {
      sockets.add(socket);
      let buffer = "";
      let inData = false;
      socket.on("error", () => {});
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let end: number;
        while ((end = buffer.indexOf("\r\n")) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (inData) {
            if (line === ".") {
              inData = false;
              socket.write("250 2.0.0 queued\r\n");
            } else smtpData.push(line);
            continue;
          }
          smtpCommands.push(line);
          const verb = line.split(" ")[0]!.toUpperCase();
          if (verb === "EHLO") socket.write("250-test.local\r\n250 8BITMIME\r\n");
          else if (verb === "DATA") {
            inData = true;
            socket.write("354 go ahead\r\n");
          } else if (verb === "QUIT") socket.end("221 bye\r\n");
          else socket.write("250 ok\r\n");
        }
      });
      socket.write("220 test.local ESMTP\r\n");
    });
    await new Promise<void>((resolve) => smtpServer.listen(0, "127.0.0.1", resolve));
  });
  afterAll(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => smtpServer?.close(resolve));
    await w?.close();
  });

  it("posts a Postmark email with the server token", async () => {
    const config = parseRuntimeConfig({
      ...baseEnv(),
      MAIL_PROVIDER: "postmark",
      POSTMARK_SERVER_TOKEN: FAKE_POSTMARK_TOKEN,
    });
    const app = composeReviewsApp(w.pool, config, w.clock);
    const tenantId = await dueInvite(app, w, "taster@example.com");
    network.sent.length = 0;

    expect(await app.sampling.dispatchDueInvites(tenantId)).toMatchObject({
      invited: 1,
      failed: 0,
    });
    expect(network.sent).toHaveLength(1);
    const [call] = network.sent;
    expect(call).toMatchObject({ hostname: "api.postmarkapp.com", path: "/email", method: "POST" });
    expect(call!.headers["x-postmark-server-token"]).toBe(FAKE_POSTMARK_TOKEN);
    expect(JSON.parse(call!.body)).toMatchObject({ To: "taster@example.com" });
    expect(new Set(network.lookups)).toEqual(new Set(["api.postmarkapp.com"]));
  });

  it("delivers an SMTP message to the configured relay", async () => {
    const config = parseRuntimeConfig({
      ...baseEnv(),
      MAIL_PROVIDER: "smtp",
      SMTP_HOST: "127.0.0.1",
      SMTP_PORT: String((smtpServer.address() as AddressInfo).port),
      SMTP_REQUIRE_TLS: "false",
      SMTP_ALLOW_PRIVATE_HOST: "true",
    });
    const app = composeReviewsApp(w.pool, config, w.clock);
    const tenantId = await dueInvite(app, w, "relay-taster@example.com");

    expect(await app.sampling.dispatchDueInvites(tenantId)).toMatchObject({
      invited: 1,
      failed: 0,
    });
    expect(smtpCommands).toContain("RCPT TO:<relay-taster@example.com>");
    expect(smtpData.some((line) => /^To: .*relay-taster@example\.com/i.test(line))).toBe(true);
  });
});

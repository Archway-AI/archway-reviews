// PUT /v1/admin/sms/credentials: a lead stores the store's own Twilio account. The token is sealed
// at rest and never sent back.
import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import type { Actor } from "../../src/domain/actor.ts";

type Caller = Extract<Actor, { kind: "person" | "agent" }>;
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { readTenantSmsCredential } from "../../src/store/sms.ts";
import { agent, createWorld, lead, moderator, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const adminSecret = randomSecret();
const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: APP,
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
  ADMIN_HMAC_SECRET: adminSecret,
});
const PATH = "/v1/admin/sms/credentials";
const credential = {
  accountSid: `AC${"b".repeat(32)}`,
  authToken: "fedcba9876543210fedcba9876543210",
  senderNumbers: ["+15550003333", "+15550004444"],
};

describe(`PUT ${PATH}`, () => {
  let w: World;
  let app: ReturnType<typeof createReviewsAppHandler>;
  beforeAll(async () => {
    w = await createWorld();
    app = createReviewsAppHandler(composeReviewsApp(w.pool, config, w.clock));
  });
  afterAll(() => w.close());

  function put(tenantId: string, body: unknown, actor: Caller = lead) {
    const rawBody = JSON.stringify(body);
    const timestamp = Math.floor(w.clock.now().getTime() / 1000);
    const role = actor.kind === "agent" ? "agent" : actor.role;
    return app(
      new Request(`${APP}${PATH}`, {
        method: "PUT",
        body: rawBody,
        headers: {
          "content-type": "application/json",
          "x-archway-timestamp": String(timestamp),
          "x-archway-tenant": tenantId,
          "x-archway-actor": actor.id,
          "x-archway-actor-kind": actor.kind,
          "x-archway-role": role,
          "x-archway-admin-signature": signAdminS2SRequest({
            secret: adminSecret,
            timestamp,
            method: "PUT",
            pathnameAndQuery: PATH,
            rawBody,
            tenantId,
            actorId: actor.id,
            ...(actor.kind === "agent"
              ? { actorKind: "agent" as const, role: "agent" as const }
              : { actorKind: "person" as const, role: actor.role as "lead" | "moderator" }),
          }),
        },
      }),
    );
  }
  const stored = (tenantId: string) =>
    withTenantTransaction(w.pool, tenantId, (db) =>
      readTenantSmsCredential(db, config.keyring, tenantId),
    );

  it("stores the account for the lead's store and never echoes the token", async () => {
    const { id } = await w.tenant();
    const response = await put(id, credential);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(credential.authToken);
    expect(JSON.parse(text)).toEqual({
      provider: "twilio",
      accountSid: credential.accountSid,
      senderNumbers: credential.senderNumbers,
    });
    expect(await stored(id)).toEqual({ provider: "twilio", ...credential });

    const rotated = { ...credential, authToken: "0".repeat(32), senderNumbers: ["+15550005555"] };
    expect((await put(id, rotated)).status).toBe(200);
    expect(await stored(id)).toEqual({ provider: "twilio", ...rotated });
  });

  it.each([
    { name: "a moderator", actor: moderator },
    { name: "an agent", actor: agent },
  ])("refuses $name", async ({ actor }) => {
    const { id } = await w.tenant();
    expect((await put(id, credential, actor)).status).toBe(403);
    expect(await stored(id)).toBeUndefined();
  });

  it.each([
    { name: "a malformed SID", body: { ...credential, accountSid: "AC123" } },
    { name: "a malformed token", body: { ...credential, authToken: "short" } },
    { name: "no sender number", body: { ...credential, senderNumbers: [] } },
    { name: "a number not in E.164", body: { ...credential, senderNumbers: ["5550003333"] } },
    { name: "an unknown field", body: { ...credential, rating: 5 } },
    { name: "no body", body: null },
  ])("refuses $name with 400 and stores nothing", async ({ body }) => {
    const { id } = await w.tenant();
    const response = await put(id, body);
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(credential.authToken);
    expect(await stored(id)).toBeUndefined();
  });
});

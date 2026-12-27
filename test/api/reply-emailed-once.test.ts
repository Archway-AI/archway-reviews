import { randomSecret } from "@archwayai/host-kit/testing";
import { CaptureMailProvider } from "@archwayai/sender-port";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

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

/** A mail provider that lets a test act before and after it accepts an email. */
class Mail extends CaptureMailProvider {
  whileSending: () => Promise<void> = async () => {};
  onceAccepted: () => Promise<void> = async () => {};
  override async sendRaw(payload: Parameters<CaptureMailProvider["sendRaw"]>[0]) {
    await this.whileSending();
    const sent = await super.sendRaw(payload);
    await this.onceAccepted();
    return sent;
  }
}

describe("a reply that is emailed while an import holds the review", () => {
  const mail = new Mail();
  let w: World;
  let impatient: pg.Pool;
  let app: (request: Request) => Promise<Response>;
  let tenant: { id: string; publicKey: string };
  let reviewId: string;

  beforeAll(async () => {
    w = await createWorld();
    impatient = new pg.Pool({ ...w.pool.options, lock_timeout: 200, max: 4 });
    const deps = composeReviewsApp(impatient, config, w.clock, { mailProvider: mail });
    app = createReviewsAppHandler(deps);
    tenant = await w.tenant();
    ({ reviewId } = await deps.core.submitReview(tenant.id, reviewInput()));
    await deps.core.decide(
      tenant.id,
      reviewId,
      { action: "publish", revision: 1 },
      lead,
      "publish-reply-once",
    );
  });
  afterAll(async () => {
    await impatient.end();
    await w.close();
  });

  function admin(method: "GET" | "POST" | "PATCH", route: string, body?: unknown) {
    const path = `/v1/admin/${route}`;
    const rawBody = body === undefined ? "" : JSON.stringify(body);
    const timestamp = Math.floor(w.clock.now().getTime() / 1000);
    const who = {
      tenantId: tenant.id,
      actorId: "person-lead",
      actorKind: "person",
      role: "lead",
    } as const;
    const signature = signAdminS2SRequest({
      secret: adminSecret,
      timestamp,
      method,
      pathnameAndQuery: path,
      rawBody,
      ...who,
    });
    return app(
      new Request(APP + path, {
        method,
        ...(body === undefined ? {} : { body: rawBody }),
        headers: {
          "content-type": "application/json",
          "x-archway-timestamp": String(timestamp),
          "x-archway-tenant": tenant.id,
          "x-archway-actor": who.actorId,
          "x-archway-actor-kind": who.actorKind,
          "x-archway-role": who.role,
          "x-archway-admin-signature": signature,
        },
      }),
    );
  }

  const storefrontReplies = async () => {
    const response = await app(new Request(`${APP}/v1/${tenant.publicKey}/reviews/${reviewId}`));
    const { review } = (await response.json()) as { review: { replies: { body: string }[] } };
    return review.replies.map((reply) => reply.body);
  };

  it("emails the buyer once, says the reply is not on the site, then shows it without email", async () => {
    const body = "Thanks for telling us, Sam.";
    const command = {
      commandId: randomUUID(),
      body,
      shownOnSite: true,
      emailed: true,
      recipientEmail: "sam@example.com",
    };
    const importer = await w.pool.connect();
    let posted: Response;
    try {
      mail.whileSending = async () => {
        await importer.query("begin");
        await importer.query("select 1 from review where id = $1 for update", [reviewId]);
      };
      posted = await admin("POST", `reviews/${reviewId}/replies`, command);
    } finally {
      mail.whileSending = async () => {};
      await importer.query("rollback");
      importer.release();
    }

    expect(posted.status).toBe(201);
    const reply = (await posted.json()) as { id: string };
    expect(reply).toMatchObject({
      emailed: true,
      shownOnSite: false,
      notice: expect.stringContaining("may not be on your site"),
    });
    expect(reply).not.toHaveProperty("emailUnconfirmed", true);
    const saved = await w.pool.query(
      `select c.email_status, s.record->>'state' as state
       from reply_command c join mail_send_idempotency s
         on s.tenant_id=c.tenant_id and s.scoped_key=c.tenant_id || ':reply:' || c.reply_id || ':' || c.review_id
       where c.tenant_id=$1 and c.command_id=$2`,
      [tenant.id, command.commandId],
    );
    expect(saved.rows).toEqual([{ email_status: "accepted", state: "completed" }]);
    expect(mail.sent).toHaveLength(1);
    const retry = await admin("POST", `reviews/${reviewId}/replies`, command);
    expect(retry.status).toBe(409);
    expect(mail.sent).toHaveLength(1);
    const listed = await admin("GET", `reviews/${reviewId}/replies`);
    expect(await listed.json()).toMatchObject({
      total: 1,
      items: [{ id: reply.id, emailed: true, shownOnSite: false }],
    });
    expect(await storefrontReplies()).toEqual([]);

    const route = `reviews/${reviewId}/replies/${reply.id}`;
    const shown = await admin("PATCH", route, { shownOnSite: true });
    expect(shown.status).toBe(200);
    expect(await shown.json()).toMatchObject({ id: reply.id, emailed: true, shownOnSite: true });
    expect(await storefrontReplies()).toEqual([body]);
    expect((await admin("PATCH", route, { shownOnSite: true })).status).toBe(200);
    expect(await storefrontReplies()).toEqual([body]);
    expect(mail.sent).toHaveLength(1);
  });

  const replyIds = async () => {
    const listed = await admin("GET", `reviews/${reviewId}/replies`);
    const { items } = (await listed.json()) as { items: { id: string }[] };
    return items.map((item) => item.id);
  };

  const emailReply = (shownOnSite: boolean) =>
    admin("POST", `reviews/${reviewId}/replies`, {
      body: "We are sending a new one.",
      shownOnSite,
      emailed: true,
      recipientEmail: "sam@example.com",
    });

  it.each([true, false])(
    "keeps a reply the mail service accepted when recording the email fails (show on site: %s)",
    async (shownOnSite) => {
      const sent = mail.sent.length;
      const holder = await w.pool.connect();
      let posted: Response;
      try {
        // The store's row is locked as soon as the mail service has the email.
        mail.onceAccepted = async () => {
          await holder.query("begin");
          await holder.query("select 1 from tenant where id = $1 for update", [tenant.id]);
        };
        posted = await emailReply(shownOnSite);
      } finally {
        mail.onceAccepted = async () => {};
        await holder.query("rollback");
        holder.release();
      }

      expect(posted.status).toBe(201);
      const reply = (await posted.json()) as { id: string };
      expect(reply).toMatchObject({ emailed: true, shownOnSite: false });
      expect(await replyIds()).toContain(reply.id);
      expect(mail.sent).toHaveLength(sent + 1);
    },
  );

  it("withdraws a reply the mail service refuses", async () => {
    const before = await replyIds();
    const sent = mail.sent.length;
    let posted: Response;
    try {
      mail.whileSending = async () => {
        throw new Error("Mail delivery failed (422)");
      };
      posted = await emailReply(true);
    } finally {
      mail.whileSending = async () => {};
    }

    expect(posted.ok).toBe(false);
    expect(await replyIds()).toEqual(before);
    expect(mail.sent).toHaveLength(sent);
  });
});

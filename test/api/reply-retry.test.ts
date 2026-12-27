import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createResendMailProvider } from "../../src/service/mail-providers.ts";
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

const accept = async () => Response.json({ id: `mail-${randomUUID()}` });
const refuse = async () => Response.json({ message: "no" }, { status: 422 });

/** What reached the mail service, and what it answers. */
const mailService = {
  emails: [] as string[],
  keys: [] as (string | null)[],
  answer: accept as () => Promise<Response>,
};
const resend = createResendMailProvider({
  apiKey: randomSecret(),
  fetchImpl: async (_url, init) => {
    mailService.emails.push((JSON.parse(String(init?.body)) as { text: string }).text);
    mailService.keys.push(new Headers(init?.headers).get("idempotency-key"));
    return mailService.answer();
  },
});
// A new store's sender is "capture", so the real provider goes by that name here.
const mailProvider = { ...resend, provider: "capture" as const };

interface Reply {
  readonly id: string;
  readonly emailed: boolean;
  readonly shownOnSite: boolean;
  readonly notice?: string;
  readonly emailUnconfirmed?: boolean;
}

const answer = async (response: Response) => (await response.json()) as Reply;

/** Holds back the answer to the next email. Any email after it is answered at once. */
function holdAnswer() {
  let release!: () => void;
  let arrived!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const reached = new Promise<void>((resolve) => (arrived = resolve));
  const then = mailService.answer;
  mailService.answer = async () => {
    mailService.answer = then;
    arrived();
    await released;
    return then();
  };
  return { reached, release };
}

describe("a reply that is sent again", () => {
  let w: World;
  let impatient: pg.Pool;
  let app: (request: Request) => Promise<Response>;
  let otherReplica: (request: Request) => Promise<Response>;
  let store: { id: string };
  let reviewId: string;

  async function publishedReview(tenantId: string, orderId: string = randomUUID()) {
    const deps = composeReviewsApp(impatient, config, w.clock, { mailProvider });
    const review = await deps.core.submitReview(
      tenantId,
      reviewInput({ order: { orderId, lineItemId: "li-1" } }),
    );
    const publish = { action: "publish", revision: 1 } as const;
    await deps.core.decide(tenantId, review.reviewId, publish, lead, randomUUID());
    return review.reviewId;
  }

  beforeAll(async () => {
    w = await createWorld();
    impatient = new pg.Pool({ ...w.pool.options, lock_timeout: 2000, max: 8 });
    const compose = () =>
      createReviewsAppHandler(composeReviewsApp(impatient, config, w.clock, { mailProvider }));
    app = compose();
    otherReplica = compose();
  });
  beforeEach(async () => {
    mailService.emails = [];
    mailService.keys = [];
    mailService.answer = accept;
    store = await w.tenant();
    reviewId = await publishedReview(store.id);
  });
  afterAll(async () => {
    await impatient.end();
    await w.close();
  });

  function admin(
    method: "GET" | "POST",
    route: string,
    body?: unknown,
    { handler = app, tenantId = store.id } = {},
  ) {
    const path = `/v1/admin/${route}`;
    const rawBody = body === undefined ? "" : JSON.stringify(body);
    const timestamp = Math.floor(w.clock.now().getTime() / 1000);
    const who = { tenantId, actorId: "person-lead", actorKind: "person", role: "lead" } as const;
    const signature = signAdminS2SRequest({
      secret: adminSecret,
      timestamp,
      method,
      pathnameAndQuery: path,
      rawBody,
      ...who,
    });
    return handler(
      new Request(APP + path, {
        method,
        ...(body === undefined ? {} : { body: rawBody }),
        headers: {
          "content-type": "application/json",
          "x-archway-timestamp": String(timestamp),
          "x-archway-tenant": tenantId,
          "x-archway-actor": who.actorId,
          "x-archway-actor-kind": who.actorKind,
          "x-archway-role": who.role,
          "x-archway-admin-signature": signature,
        },
      }),
    );
  }

  const TEXT = "We are sending a new one.";
  const post = (
    replyId: string | undefined,
    changes: Record<string, unknown> = {},
    to: { handler?: typeof app; tenantId?: string; reviewId?: string } = {},
  ) =>
    admin(
      "POST",
      `reviews/${to.reviewId ?? reviewId}/replies`,
      {
        body: TEXT,
        shownOnSite: false,
        emailed: true,
        recipientEmail: "sam@example.com",
        ...(replyId === undefined ? {} : { replyId }),
        ...changes,
      },
      to,
    );
  const listed = async (of = reviewId, tenantId = store.id) => {
    const response = await admin("GET", `reviews/${of}/replies`, undefined, { tenantId });
    return ((await response.json()) as { items: (Reply & { body: string })[] }).items;
  };

  /** Both calls now wait for the mail service, and none for the database. */
  async function databaseQuiet() {
    for (let quiet = 0; quiet < 10;) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      quiet = impatient.idleCount === impatient.totalCount ? quiet + 1 : 0;
    }
  }

  /** Runs a call whose email gets an answer that we then cannot record. */
  async function unrecorded(call: () => Promise<Response>) {
    const holder = await w.pool.connect();
    const mail = holdAnswer();
    try {
      const response = call();
      await mail.reached;
      await holder.query("begin");
      await holder.query("select 1 from tenant where id = $1 for update", [store.id]);
      mail.release();
      return await response;
    } finally {
      await holder.query("rollback");
      holder.release();
    }
  }

  async function changeMailService() {
    const { core } = composeReviewsApp(impatient, config, w.clock, { mailProvider });
    const { profile, version } = await core.exportProfile(store.id);
    const requestPolicy = { ...profile.requestPolicy, senderAdapter: "resend" as const };
    const proposal = { ...profile, requestPolicy };
    const { planHash } = await core.planProfile(store.id, proposal);
    const expected = { tenantId: store.id, baseVersion: version, planHash };
    await core.applyProfile(store.id, proposal, expected, lead);
  }

  it.each([
    ["never comes", () => Promise.reject(new DOMException("timed out", "TimeoutError"))],
    ["is a 500", async () => new Response("oops", { status: 500 })],
    ["names no email", async () => Response.json({ status: "ok" })],
  ])("emails the buyer once when the mail service's answer %s", async (_name, lost) => {
    const id = randomUUID();
    mailService.answer = lost;
    const first = await post(id, { shownOnSite: true });
    mailService.answer = accept;
    const second = await post(id, { shownOnSite: true });

    expect(mailService.emails).toEqual([TEXT]);
    for (const response of [first, second]) {
      expect(response.status).toBe(201);
      const reply = await answer(response);
      expect(reply).toMatchObject({
        id,
        emailed: true,
        shownOnSite: false,
        emailUnconfirmed: true,
        notice: expect.stringContaining("may have arrived"),
      });
      expect(reply.notice).not.toContain("The email was sent");
    }
    expect(await listed()).toEqual([
      expect.objectContaining({
        id,
        body: TEXT,
        shownOnSite: false,
        emailUnconfirmed: true,
        emailStatus: "unconfirmed",
      }),
    ]);
  });

  it("answers a repeat with the kept reply after the caller stopped waiting", async () => {
    const id = randomUUID();
    const mail = holdAnswer();
    const abandoned = post(id);
    await mail.reached;
    const repeat = post(id);
    mail.release();

    await abandoned;
    const reply = await answer(await repeat);
    expect(reply).toMatchObject({ id, emailed: true });
    expect(reply).not.toHaveProperty("notice");
    expect(await answer(await post(id.toUpperCase()))).toEqual(reply);
    expect(mailService.emails).toEqual([TEXT]);
    expect(await listed()).toEqual([expect.objectContaining({ id })]);
    expect((await listed())[0]).not.toHaveProperty("emailUnconfirmed");
  });

  it("emails once when two calls arrive at the same moment", async () => {
    const id = randomUUID();
    const both = await Promise.all([post(id), post(id)]);

    expect(both.map((response) => response.status)).toEqual([201, 201]);
    expect(mailService.emails).toEqual([TEXT]);
    expect(await listed()).toHaveLength(1);
  });

  it("rejects edited text on an unconfirmed command and preserves the private original", async () => {
    const replyId = randomUUID();
    const commandId = randomUUID();
    mailService.answer = async () => {
      throw new DOMException("timed out", "TimeoutError");
    };
    expect(await answer(await post(replyId, { commandId }))).toMatchObject({
      emailUnconfirmed: true,
      shownOnSite: false,
    });
    mailService.answer = accept;
    const body = "A separate private message.";
    const conflict = await post(randomUUID(), { commandId, body });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      error: "command_conflict",
      detail: { reason: "reply_already_attempted" },
    });
    expect(mailService.emails).toEqual([TEXT]);
    expect(await listed()).toHaveLength(1);

    const fresh = randomUUID();
    expect((await post(fresh, { commandId: randomUUID(), body })).status).toBe(201);
    expect(mailService.emails).toEqual([TEXT, body]);
    expect(await listed()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: replyId, emailStatus: "unconfirmed", shownOnSite: false }),
        expect.objectContaining({ id: fresh, emailStatus: "accepted", shownOnSite: false }),
      ]),
    );
  });

  it("recovers only the original Studio command and reply pair", async () => {
    const replyId = randomUUID();
    const commandId = randomUUID();
    const first = await post(replyId, { commandId });
    expect(first.status).toBe(201);
    expect(await answer(await post(replyId, { commandId }))).toEqual(await answer(first));
    expect((await post(replyId)).status).toBe(409);
    expect((await post(replyId, { commandId: randomUUID() })).status).toBe(409);
    expect((await post(randomUUID(), { commandId })).status).toBe(409);
    expect((await post(undefined, { commandId })).status).toBe(409);
    expect(mailService.emails).toEqual([TEXT]);
    expect(await listed()).toHaveLength(1);
  });

  it("emails once when a repeat reaches another replica while the first still runs", async () => {
    const id = randomUUID();
    const mail = holdAnswer();
    const first = post(id);
    await mail.reached;
    const second = await post(id, {}, { handler: otherReplica });
    mail.release();

    expect(second.status).toBe(201);
    expect(await answer(second)).toMatchObject({ id, emailUnconfirmed: true });
    expect((await first).status).toBe(201);
    expect(mailService.emails).toEqual([TEXT]);
    // The first call got its answer meanwhile, so the email is no longer in doubt.
    expect(await listed()).toHaveLength(1);
    expect((await listed())[0]).not.toHaveProperty("emailUnconfirmed");
  });

  it.each([
    ["same", "accepts"],
    ["same", "refuses"],
    ["different", "accepts"],
    ["different", "refuses"],
  ] as const)(
    "isolates a reused reply ID on the %s replica when the provider later %s the erased reply",
    async (replica, outcome) => {
      const id = randomUUID();
      const commandId = randomUUID();
      mailService.answer = outcome === "refuses" ? refuse : accept;
      const mail = holdAnswer();
      const first = post(id, { commandId, shownOnSite: true });
      await mail.reached;
      const replacement = { commandId, body: "We credited your order." };
      const destination = {
        handler: replica === "same" ? app : otherReplica,
        reviewId: await publishedReview(store.id),
      };
      let second: Promise<Response>;
      try {
        await w.core.eraseReview(store.id, reviewId);
        const jobs = await w.core.outbox(store.id, { open: true });
        await w.core.markOutboxDone(
          store.id,
          jobs.map((job) => job.id),
        );
        await w.core.finalizeErasure(store.id, reviewId);
        mailService.answer = async () => Response.json({ id: "replacement-delivery" });
        second = post(id, replacement, destination);
        // Require an independent, completed delivery before letting the stale response arrive.
        await expect.poll(() => mailService.emails.length, { timeout: 5000 }).toBe(2);
        await second;
      } finally {
        mail.release();
      }
      const [original, current] = await Promise.all([first, second]);
      expect(original.status).toBe(outcome === "refuses" ? 400 : 201);
      expect(mailService.emails).toEqual([TEXT, replacement.body]);
      expect(mailService.keys).toEqual([
        `${store.id}:reply:${id}:${reviewId}`,
        `${store.id}:reply:${id}:${destination.reviewId}`,
      ]);
      expect(current.status).toBe(201);
      expect(await listed(destination.reviewId)).toMatchObject([
        { id, body: replacement.body, shownOnSite: false, emailStatus: "accepted" },
      ]);
      const result = await w.pool.query(
        `select record->'result'->>'providerMessageId' as delivery
         from mail_send_idempotency where tenant_id=$1`,
        [store.id],
      );
      expect(result.rows).toEqual([{ delivery: "replacement-delivery" }]);
      expect((await post(id, replacement, destination)).status).toBe(201);
      expect(mailService.emails).toEqual([TEXT, replacement.body]);
    },
  );

  it.each(["completed", "dispatching"] as const)(
    "reads a %s legacy email without starting a fresh delivery",
    async (state) => {
      const id = randomUUID();
      if (state === "dispatching")
        mailService.answer = async () => new Response(null, { status: 500 });
      expect((await post(id)).status).toBe(201);
      const legacy = `${store.id}:reply:${id}`;
      const moved = await w.pool.query(
        `update mail_send_idempotency set scoped_key=$3, record=jsonb_set(record,'{state}',to_jsonb($4::text))
         where tenant_id=$1 and scoped_key=$2`,
        [store.id, `${legacy}:${reviewId}`, legacy, state],
      );
      expect(moved.rowCount).toBe(1);
      mailService.answer = accept;
      const retry = await post(id, { shownOnSite: true });
      expect(retry.status).toBe(201);
      expect(await answer(retry)).toMatchObject(
        state === "completed"
          ? { id, shownOnSite: true }
          : { id, shownOnSite: false, emailUnconfirmed: true },
      );
      expect(mailService.emails).toEqual([TEXT]);
    },
  );

  it("gives both of two calls the reply when an accepted email cannot be recorded", async () => {
    const id = randomUUID();
    const holder = await w.pool.connect();
    const mail = holdAnswer();
    try {
      const first = post(id);
      await mail.reached;
      const second = post(id);
      await databaseQuiet();
      await holder.query("begin");
      await holder.query("select 1 from tenant where id = $1 for update", [store.id]);
      mail.release();
      const both = await Promise.all([first, second]);
      expect(both.map((response) => response.status)).toEqual([201, 201]);
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    expect(mailService.emails).toEqual([TEXT]);
    // Without our record of the email, the list cannot say that it went out.
    expect(await listed()).toEqual([expect.objectContaining({ id, emailUnconfirmed: true })]);
  });

  it("withdraws a reply the mail service refuses, and a corrected one is sent", async () => {
    const id = randomUUID();
    mailService.answer = refuse;
    const refused = await post(id);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ detail: { reason: "reply_not_delivered" } });
    expect(await listed()).toEqual([]);

    // The refusal may not have reached the caller. Nothing was sent, and the repeat must say so.
    mailService.answer = accept;
    const repeat = await post(id);
    expect(repeat.status).toBe(400);
    expect(await repeat.json()).toMatchObject({ detail: { reason: "reply_not_delivered" } });
    expect(await listed()).toEqual([]);

    const corrected = await post(randomUUID(), { body: "A corrected answer." });
    expect(corrected.status).toBe(201);
    expect(mailService.emails).toEqual([TEXT, "A corrected answer."]);
    expect((await listed()).map((reply) => reply.body)).toEqual(["A corrected answer."]);
  });

  it("puts a reply on the site when a repeat asks for it, without another email", async () => {
    const id = randomUUID();
    expect(await answer(await post(id))).toMatchObject({ shownOnSite: false });
    expect(await answer(await post(id, { shownOnSite: true }))).toMatchObject({
      id,
      shownOnSite: true,
    });
    expect(await answer(await post(id))).toMatchObject({ shownOnSite: true });
    expect(mailService.emails).toEqual([TEXT]);
  });

  it("refuses the same id with other content", async () => {
    const id = randomUUID();
    // Both addresses belong to the buyer: one wrote the review, the other placed the order.
    const orderId = randomUUID();
    const deps = composeReviewsApp(impatient, config, w.clock, { mailProvider });
    await deps.requests.recordOrderCreated(store.id, {
      orderId,
      email: "sam.work@example.com",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [{ lineItemId: "li-1", productId: "prod-1", title: "Mug", imageUrl: null }],
    });
    const on = { reviewId: await publishedReview(store.id, orderId) };
    expect((await post(id, {}, on)).status).toBe(201);

    for (const changes of [
      { body: "Something else." },
      { recipientEmail: "sam.work@example.com" },
      { emailed: false, shownOnSite: true },
    ]) {
      const response = await post(id, changes, on);
      expect(response.status).toBe(409);
    }
    expect(mailService.emails).toEqual([TEXT]);
    expect(await listed(on.reviewId)).toEqual([
      expect.objectContaining({ id, body: TEXT, emailed: true, shownOnSite: false }),
    ]);
  });

  it("tells nothing about an id that another store or another review uses", async () => {
    const id = randomUUID();
    expect((await post(id)).status).toBe(201);
    const changed = await post(id, { body: "Something else." });
    const told = await changed.text();
    expect(changed.status).toBe(409);
    expect(told).not.toContain(id);

    const otherReview = await publishedReview(store.id);
    const otherStore = (await w.tenant()).id;
    const theirReview = await publishedReview(otherStore);
    for (const to of [{ reviewId: otherReview }, { reviewId: theirReview, tenantId: otherStore }]) {
      const response = await post(id, {}, to);
      expect(response.status).toBe(409);
      expect(await response.text()).toBe(told);
      expect(await listed(to.reviewId, to.tenantId)).toEqual([]);
    }
    expect(mailService.emails).toEqual([TEXT]);
    expect(await listed()).toEqual([expect.objectContaining({ id, body: TEXT })]);
  });

  it("keeps an emailed reply that is sent again after the store changed its mail service", async () => {
    const id = randomUUID();
    expect((await post(id)).status).toBe(201);
    await changeMailService();

    expect((await post(randomUUID())).status).toBe(400);
    expect(await answer(await post(id))).toMatchObject({ id, emailed: true });
    expect(await listed()).toEqual([expect.objectContaining({ id })]);
    expect(mailService.emails).toEqual([TEXT]);
  });

  it("keeps it too when our record of that email could not be saved", async () => {
    const id = randomUUID();
    expect((await unrecorded(() => post(id))).status).toBe(201);
    await changeMailService();

    const repeat = await post(id);
    expect(repeat.status).toBe(201);
    expect(await answer(repeat)).toMatchObject({ id, emailUnconfirmed: true });
    expect(await listed()).toEqual([expect.objectContaining({ id })]);
    expect(mailService.emails).toEqual([TEXT]);
  });

  it("says again that nothing was sent when the refusal could not be recorded", async () => {
    const id = randomUUID();
    mailService.answer = refuse;
    expect((await unrecorded(() => post(id, { shownOnSite: true }))).status).toBe(400);

    mailService.answer = accept;
    const repeat = await post(id, { shownOnSite: true });
    expect(repeat.status).toBe(400);
    expect(await repeat.json()).toMatchObject({ detail: { reason: "reply_not_delivered" } });
    expect(await listed()).toEqual([]);
  });

  it("withdraws a reply when the mail service cannot be reached, and a new try is sent", async () => {
    const cause = Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
    mailService.answer = () => Promise.reject(new TypeError("fetch failed", { cause }));
    expect((await post(randomUUID(), { shownOnSite: true })).status).toBe(400);
    expect(await listed()).toEqual([]);

    mailService.answer = accept;
    const id = randomUUID();
    expect((await post(id, { shownOnSite: true })).status).toBe(201);
    expect(await listed()).toEqual([expect.objectContaining({ id, shownOnSite: true })]);
  });

  it("emails once when an MCP client sends the same reply again", async () => {
    const id = randomUUID();
    const { billing, mcp } = composeReviewsApp(impatient, config, w.clock, { mailProvider });
    await billing.recordSubscriptionUpdate(store.id, { planTier: "scale", status: "active" });
    const replyWith = (replyId: unknown) =>
      mcp.callTool({ tenantId: store.id, actor: lead }, "reviews_reply_post", {
        reviewId,
        replyId,
        body: TEXT,
        shownOnSite: false,
        emailed: true,
        recipientEmail: "sam@example.com",
      });
    expect(await replyWith(id)).toMatchObject({ id, emailed: true });
    expect(await replyWith(id)).toMatchObject({ id, emailed: true });
    await expect(replyWith("reply-1")).rejects.toMatchObject({ code: "invalid_command" });
    expect(mailService.emails).toEqual([TEXT]);
    expect(await listed()).toHaveLength(1);
  });

  it("keeps one reply when a reply without an email is sent again", async () => {
    const id = randomUUID();
    const onSite = { emailed: false, shownOnSite: true, recipientEmail: undefined };
    const first = await post(id, onSite);
    expect(first.status).toBe(201);
    expect(await answer(await post(id, onSite))).toEqual(await answer(first));
    expect(await listed()).toHaveLength(1);
    expect(mailService.emails).toEqual([]);
  });

  it("treats every call without an id as a new reply, and refuses an id that is no UUID", async () => {
    expect((await post(undefined)).status).toBe(201);
    expect((await post(undefined)).status).toBe(201);
    expect(mailService.emails).toEqual([TEXT, TEXT]);
    expect(await listed()).toHaveLength(2);

    for (const replyId of ["reply-1", 7, null, [randomUUID()]]) {
      expect((await post(undefined, { replyId })).status).toBe(400);
    }
    expect(mailService.emails).toHaveLength(2);
  });
});

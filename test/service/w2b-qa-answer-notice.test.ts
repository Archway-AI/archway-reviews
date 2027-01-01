import type { SendEmailRequest, SendEmailResult } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emailHmac } from "../../src/domain/email.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { ASKER_EMAIL_RETENTION_MS, createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createWorld, moderator, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const productId = "prod-1";
const asker = "Asker@Example.com";
const merchantAnswer = (body: string) => ({ authorKind: "merchant" as const, body });

function fakeSender(outcome: () => SendEmailResult | Promise<SendEmailResult>) {
  const sent: SendEmailRequest[] = [];
  return {
    sent,
    sender: {
      async send(request: SendEmailRequest) {
        sent.push(request);
        return outcome();
      },
    },
  };
}

const delivered = (): SendEmailResult => ({
  ok: true,
  deliveryId: "delivery-1",
  provider: "capture",
  status: "sent",
});

async function publishedQuestion(
  qa: ReturnType<typeof createQaAndAiService>,
  tenantId: string,
  body = "Does it fit a travel cup holder?",
) {
  const question = await qa.submitQuestion(tenantId, { productId, body, email: asker });
  await qa.moderateQuestion(tenantId, question.id, "published", moderator);
  return question;
}

describe("Q&A answer notice to the asker", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function sealed(questionId: string) {
    const { rows } = await w.pool.query<{
      ciphertext: Buffer | null;
      keyId: string | null;
      expiresAt: Date | null;
    }>(
      `select asker_email_ciphertext as ciphertext, asker_email_key_id as "keyId",
         asker_email_expires_at as "expiresAt"
       from product_question where id = $1`,
      [questionId],
    );
    return rows[0]!;
  }

  const cleared = { ciphertext: null, keyId: null, expiresAt: null };

  it("seals the address for 30 days and emails it once when a merchant answer is published", async () => {
    const { id } = await w.tenant();
    await w.pool.query(
      `insert into product_name (tenant_id, product_id, name, named_at) values ($1, $2, $3, $4)`,
      [id, productId, "Travel Mug <Large>", w.clock.now()],
    );
    const mail = fakeSender(delivered);
    const qa = createQaAndAiService({
      pool: w.pool,
      keyring,
      clock: w.clock,
      sender: mail.sender,
    });
    const question = await publishedQuestion(qa, id);
    const stored = await sealed(question.id);
    expect(stored.ciphertext).not.toBeNull();
    expect(stored.keyId).toBe("k1");
    expect(stored.expiresAt?.getTime()).toBe(w.clock.now().getTime() + ASKER_EMAIL_RETENTION_MS);
    const { rows } = await w.pool.query("select * from product_question where id = $1", [
      question.id,
    ]);
    expect(JSON.stringify(rows[0]).toLowerCase()).not.toContain("asker@example.com");
    expect(stored.ciphertext!.toString("latin1").toLowerCase()).not.toContain("asker@example.com");

    await qa.answerQuestion(
      id,
      question.id,
      merchantAnswer("Yes, it fits most holders."),
      moderator,
    );
    expect(mail.sent).toHaveLength(1);
    const [email] = mail.sent;
    expect(email).toMatchObject({
      toEmail: asker,
      workspaceId: id,
      stream: "transactional",
      subject: "Your question was answered",
    });
    expect(email!.text).toContain("Does it fit a travel cup holder?");
    expect(email!.text).toContain("Yes, it fits most holders.");
    expect(email!.text).toContain("Travel Mug <Large>");
    expect(email!.html).toContain("Travel Mug &lt;Large&gt;");
    expect(await sealed(question.id)).toEqual(cleared);

    await qa.answerQuestion(id, question.id, merchantAnswer("Also fits car doors."), moderator);
    expect(mail.sent).toHaveLength(1);
  });

  it("drops an expired address without emailing it", async () => {
    const { id } = await w.tenant();
    const mail = fakeSender(delivered);
    const qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock, sender: mail.sender });
    const question = await publishedQuestion(qa, id);
    w.clock.advance(ASKER_EMAIL_RETENTION_MS);
    await qa.answerQuestion(id, question.id, merchantAnswer("Yes, it fits."), moderator);
    expect(mail.sent).toEqual([]);
    expect(await sealed(question.id)).toEqual(cleared);
  });

  it("purges addresses past 30 days for questions nobody answered", async () => {
    const { id } = await w.tenant();
    const qa = createQaAndAiService({
      pool: w.pool,
      keyring,
      clock: w.clock,
      sender: fakeSender(delivered).sender,
    });
    const old = await publishedQuestion(qa, id);
    w.clock.advance(ASKER_EMAIL_RETENTION_MS - 60_000);
    const recent = await publishedQuestion(qa, id, "Is the lid dishwasher safe?");
    expect(await qa.purgeExpiredAskerEmails(id)).toBe(0);
    w.clock.advance(60_000);
    expect(await qa.purgeExpiredAskerEmails(id)).toBe(1);
    expect(await sealed(old.id)).toEqual(cleared);
    expect((await sealed(recent.id)).ciphertext).not.toBeNull();
  });

  it("keeps the address after a failed send, never fails the answer, and retries on the next publish", async () => {
    const { id } = await w.tenant();
    let fail = true;
    const mail = fakeSender(() => {
      if (fail) throw new Error("provider down");
      return delivered();
    });
    const qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock, sender: mail.sender });
    const question = await publishedQuestion(qa, id);
    const first = await qa.answerQuestion(id, question.id, merchantAnswer("Yes."), moderator);
    expect(first.body).toBe("Yes.");
    expect(mail.sent).toHaveLength(1);
    expect((await sealed(question.id)).ciphertext).not.toBeNull();

    fail = false;
    await qa.updateAnswer(id, first.id, { state: "hidden" }, moderator);
    await qa.updateAnswer(id, first.id, { state: "published" }, moderator);
    expect(mail.sent).toHaveLength(2);
    expect(mail.sent[1]?.idempotencyKey).toBe(mail.sent[0]?.idempotencyKey);
    expect(await sealed(question.id)).toEqual(cleared);
  });

  it("does not keep the address of an asker who opted out of email", async () => {
    const { id } = await w.tenant();
    const { hmac, keyId } = emailHmac(keyring, id, asker);
    await w.pool.query(
      `insert into suppression (tenant_id, email_hmac, email_key_id, reason, at)
       values ($1, $2, $3, 'unsubscribe', $4)`,
      [id, hmac, keyId, w.clock.now()],
    );
    const mail = fakeSender(delivered);
    const qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock, sender: mail.sender });
    const question = await publishedQuestion(qa, id);
    expect(await sealed(question.id)).toEqual(cleared);
    await qa.answerQuestion(id, question.id, merchantAnswer("Yes."), moderator);
    expect(mail.sent).toEqual([]);
  });

  it("keeps no address when no sender is configured", async () => {
    const { id } = await w.tenant();
    const qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock });
    const question = await publishedQuestion(qa, id);
    expect(await sealed(question.id)).toEqual(cleared);
  });

  it("erases the sealed address with the asker's questions", async () => {
    const { id } = await w.tenant();
    const mail = fakeSender(delivered);
    const qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock, sender: mail.sender });
    const byEmail = await publishedQuestion(qa, id);
    const byHmac = await publishedQuestion(qa, id, "Is the lid dishwasher safe?");
    expect(await qa.eraseQaForEmail(id, " ASKER@example.com ")).toBe(2);
    expect(await sealed(byEmail.id)).toEqual(cleared);
    expect(await sealed(byHmac.id)).toEqual(cleared);

    const again = await publishedQuestion(qa, id, "Does it come in blue?");
    expect(
      await qa.eraseQaForEmailHmacs(id, [emailHmac(keyring, id, asker).hmac]),
    ).toBeGreaterThanOrEqual(1);
    expect(await sealed(again.id)).toEqual(cleared);
    expect(mail.sent).toEqual([]);
  });
});
